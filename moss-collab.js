/**
 * MOSS workspace collaboration bridge (v1).
 *
 * The browser remains the only source of truth. The host keeps an in-memory
 * command queue and bounded, short-lived, undispatched correction plans. It asks for a snapshot or
 * sends a validated edit command, and the browser returns an acknowledged
 * result. No full workspace state is continuously mirrored to disk or memory.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'

export const MOSS_COLLAB_POLL_MS = 350
export const MOSS_COLLAB_TTL_MS = 4500
export const MOSS_COLLAB_COMMAND_TIMEOUT_MS = 12000
const COMMAND_KEEP_MS = 60000
const REPAIR_TTL_MS = 120000
const REPAIR_MAX_BYTES = 512 * 1024
const REPAIR_MAX_PLANS = 4
const REPAIR_MAX_TRIES = 5
const REPAIR_MAX_FIELDS = 16
const GEOMETRY_KEYS = ['x', 'y', 'width', 'height', 'rotation']
const MAX_WAIT_MS = 180000
const WAIT_SCHEMA = { type: 'integer', minimum: 0, maximum: MAX_WAIT_MS, description: `等成图传 ${MAX_WAIT_MS}；0 立即返回。超时只按原 generation.id 查，勿重提。` }
const PATCH_SETTINGS = ['steps', 'cfg', 'seed', 'seedMode', 'sampler', 'scheduler', 'unet', 'clip', 'vae']
const MAX_STAGE_BYTES = 64 * 1024 * 1024
const STAGE_CACHE_DIR = join(homedir(), '.dsh', 'comfy-enhance', 'moss-agent-cache')

const READ_PARTS = [
  'stage',
  'canvas',
  'prompt.summary',
  'prompt.negative',
  'prompt.boxes',
  'prompt.geometry',
  'prompt.preset',
  'prompt.outline',
  'prompt.blocks',
  'prompt.search',
  'settings.generation',
  'settings.assistant',
  'prompts',
  'settings',
  'all',
]
const isReadTag = value => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)
const SETTING_KEYS = ['steps', 'cfg', 'sampler', 'scheduler', 'seed', 'seedMode', 'unet', 'clip', 'vae', 'loras']

function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  // Marks an expected, model-actionable tool failure. Unexpected runtime
  // exceptions keep propagating to DSH as real execution failures.
  error.toolError = true
  return error
}

const RETRYABLE_TOOL_ERRORS = new Set([
  'NO_ACTIVE_COLLAB', 'COLLAB_OFFLINE', 'COLLAB_CLOSED', 'COMMAND_NOT_DELIVERED',
  'WRITE_NOT_AUTHORIZED', 'GENERATION_NOT_AUTHORIZED', 'READ_REVOKED', 'PERMISSION_REVOKED',
  'GENERATION_REVOKED', 'BINDING_CHANGED', 'AI_BUSY', 'USER_EDITING', 'GENERATION_BUSY',
  'CANCEL_FAILED',
])

/** Keep expected tool failures readable to the model as data, including code. */
function structuredToolFailure(error) {
  const envelope = {
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      retryable: RETRYABLE_TOOL_ERRORS.has(error.code),
    },
    capturedAt: Date.now(),
  }
  if (isObject(error.details)) envelope.error.details = error.details
  return envelope
}

/**
 * DSH validates a tool's raw execute() value BEFORE output.render runs. Its
 * lossless-JSON contract rejects nested undefined, non-finite numbers and -0.
 * Normalize only at the tool boundary; values such as NaN/Infinity become
 * null, -0 becomes 0, bigint becomes a decimal string and undefined object
 * properties are omitted (undefined array items become null), exactly as JSON
 * transport does. The workbench state itself is never modified here.
 */
export function toLosslessJson(value) {
  const text = JSON.stringify(value, (_key, item) => {
    if (typeof item === 'bigint') return item.toString()
    if (typeof item === 'number' && !Number.isFinite(item)) return null
    if (Object.is(item, -0)) return 0
    return item
  })
  return text === undefined ? null : JSON.parse(text)
}

/** Bounded, JSON-safe diagnostics for an unexpected tool return value. */
function describeRawValue(value) {
  if (value === undefined) return { kind: 'undefined' }
  if (value === null) return { kind: 'null' }
  if (Array.isArray(value)) {
    return { kind: 'array', length: value.length, keys: Object.keys(value).slice(0, 20) }
  }
  if (typeof value !== 'object') {
    let preview = ''
    try { preview = String(value).slice(0, 300) } catch { preview = '[unprintable]' }
    return { kind: typeof value, preview }
  }
  let keys = []
  let preview = ''
  let prototype = ''
  try { keys = Object.keys(value).slice(0, 30) } catch { keys = ['[unreadable]'] }
  try { prototype = Object.prototype.toString.call(value).slice(0, 80) } catch { prototype = '[unreadable]' }
  try { preview = JSON.stringify(value).slice(0, 600) } catch (error) { preview = '[unserializable: ' + String((error && error.message) || error).slice(0, 120) + ']' }
  return { kind: 'object', prototype, keys, preview }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeGeneration(value) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= 0 ? number : String(value || '')
}

/**
 * Create the in-memory coordinator. Exported for deterministic tests; one
 * instance is created per plugin host process.
 */
export function createMossCollabBridge(options = {}) {
  const pollTtlMs = Number(options.pollTtlMs) > 0 ? Number(options.pollTtlMs) : MOSS_COLLAB_TTL_MS
  const commandTimeoutMs =
    Number(options.commandTimeoutMs) > 0 ? Number(options.commandTimeoutMs) : MOSS_COLLAB_COMMAND_TIMEOUT_MS
  let active = null
  let sequence = 0
  const commands = new Map()
  const now = () => Date.now()

  // The workbench session tag is shared. A correction belongs to the calling
  // DSH agent, never to the tag, and cannot outlive this write binding.
  const repairs = new Map()
  function forgetRepair(owner) {
    const old = repairs.get(owner)
    if (old) clearTimeout(old.timer)
    repairs.delete(owner)
  }
  function clearRepairs() {
    for (const owner of repairs.keys()) forgetRepair(owner)
  }
  function writable(instanceId) {
    return activeLive(now()) && active.canWrite && active.instanceId === instanceId
  }
  function holdRepair(owner, args, issues, previous) {
    if (typeof owner !== 'string' || !owner || !writable(args.instanceId)) return null
    const expiresAt = previous?.expiresAt ?? now() + REPAIR_TTL_MS
    const remaining = previous ? previous.remaining - 1 : REPAIR_MAX_TRIES
    const json = JSON.stringify(args)
    if (remaining <= 0 || expiresAt <= now() || Buffer.byteLength(json) > REPAIR_MAX_BYTES) return null
    forgetRepair(owner)
    if (repairs.size >= REPAIR_MAX_PLANS) forgetRepair(repairs.keys().next().value)
    const repairId = 'repair-' + randomUUID()
    const timer = setTimeout(() => forgetRepair(owner), expiresAt - now())
    timer.unref?.()
    repairs.set(owner, { repairId, expiresAt, remaining, issues, json, timer, instanceId: args.instanceId })
    return { repairId, expiresAt, remaining }
  }
  function takeRepair(owner, id, paths) {
    const entry = repairs.get(owner)
    if (!entry || entry.repairId !== id || !id) throw codedError('REPAIR_UNAVAILABLE', '纠错计划不存在、已使用或已失效，请重新核对工作台。')
    if (!writable(entry.instanceId) || entry.expiresAt <= now()) {
      forgetRepair(owner)
      throw codedError('REPAIR_UNAVAILABLE', '纠错已过期或工作台已断开，请重新核对工作台。')
    }
    if (paths.some(path => !entry.issues.some(issue => issue.path === path))) {
      throw codedError('INVALID_REPAIR', '仅可修正本次 errors 列出的字段，未提交。')
    }
    // Consume synchronously before dispatch, including on an uncertain ACK.
    forgetRepair(owner)
    return entry
  }

  function clearWaiter(command) {
    if (!command.waiter) return
    clearTimeout(command.waiter.timer)
    if (command.waiter.signal && command.waiter.onAbort) {
      try {
        command.waiter.signal.removeEventListener('abort', command.waiter.onAbort)
      } catch {
        // The signal already belonged to a finished call.
      }
    }
    command.waiter = null
  }

  function failCommand(command, code, message) {
    clearWaiter(command)
    if (command.status !== 'done' && command.status !== 'failed') command.status = 'failed'
    command.waiter = null
    command.error = { code, message }
  }

  function rejectWaiter(command, code, message) {
    const waiter = command.waiter
    clearWaiter(command)
    if (waiter) {
      const error = codedError(code, message)
      waiter.reject(error)
    }
    command.waiter = null
  }

  function invalidateCommands(reason, filter = () => true) {
    for (const command of commands.values()) {
      if (command.status === 'done' || command.status === 'failed' || command.status === 'unknown') continue
      if (!filter(command)) continue
      const waiter = command.waiter
      clearWaiter(command)
      command.status = 'failed'
      command.error = { code: reason, message: failureMessage(reason, command.kind) }
      command.finishedAt = now()
      if (waiter) waiter.reject(codedError(reason, command.error.message))
    }
  }

  function failureMessage(code, kind) {
    if (code === 'COLLAB_CLOSED') return '用户已关闭 MOSS 工作台的 Agent 协作，命令未继续执行。'
    if (code === 'BINDING_CHANGED') return '工作流或工作台加载状态已改变，旧命令已取消。'
    if (code === 'PERMISSION_REVOKED') return '用户已撤回工作台的 Agent 修改权限，命令已取消。'
    if (code === 'READ_REVOKED') return '用户已撤回工作台的 Agent 读取权限，命令已取消。'
    if (code === 'GENERATION_REVOKED') return '用户已关闭工作台的 Agent 生图权限，生成命令已取消。'
    if (code === 'COLLAB_OFFLINE') return 'MOSS 工作台页面已断开连接（可能已刷新、休眠或关闭）。'
    return kind === 'read' ? '读取未完成。' : '修改未执行。'
  }

  function activeLive(at) {
    return Boolean(active && at - active.lastSeen <= pollTtlMs)
  }

  /** Browser heartbeat + command pickup. Browser is the authority for execution. */
  function poll(input = {}) {
    const at = now()
    const instanceId = typeof input.instanceId === 'string' ? input.instanceId.trim() : ''
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    const workflowFile = typeof input.workflowFile === 'string' ? input.workflowFile : ''
    const loadGeneration = typeof input.loadGeneration === 'string' ? input.loadGeneration : String(input.loadGeneration || '')
    if (!instanceId || !sessionId) return { ok: false, code: 'BAD_BINDING', error: '缺少工作台连接标识' }
    const ackIds = []
    // Acknowledge completed work first. The browser may have applied a command
    // just before the user revoked permission or switched workflow; the tool
    // must receive that real outcome rather than a misleading "not executed".
    if (Array.isArray(input.completed)) {
      for (const item of input.completed.slice(0, 50)) {
        if (!item || typeof item.id !== 'string') continue
        const command = commands.get(item.id)
        if (!command || command.instanceId !== instanceId) continue
        if (command.status === 'pending') {
          // A result arriving before delivery is not trusted as a fresh reply.
          continue
        }
        if (command.status !== 'done' && command.status !== 'failed') {
          const waiter = command.waiter
          clearWaiter(command)
          command.status = item.ok === true ? 'done' : 'failed'
          command.result = item.ok === true ? item.result : undefined
          command.error = item.ok === true
            ? null
            : {
                code: String((item.error && item.error.code) || 'BROWSER_ERROR'),
                message: String((item.error && item.error.message) || '工作台拒绝了命令'),
              }
          command.finishedAt = at
          if (waiter) {
            if (item.ok === true) waiter.resolve(command.result)
            else waiter.reject(codedError(command.error.code, command.error.message))
          }
        }
        ackIds.push(item.id)
      }
    }
    if (!activeLive(at) && active) {
      clearRepairs()
      active = null
      invalidateCommands('COLLAB_OFFLINE')
    }
    if (active && active.instanceId !== instanceId) {
      return {
        ok: false,
        code: 'ANOTHER_WORKBENCH',
        error: '另一个标签页正在使用 Agent 协作；请先在那里关闭，或等待旧页面超时。',
      }
    }
    const canRead = input.canRead === true || input.canWrite === true
    const canWrite = input.canWrite === true
    const canGenerate = canWrite && input.canGenerate === true
    const previous = active
    const bindingChanged =
      previous &&
      (previous.workflowFile !== workflowFile ||
        previous.sessionId !== sessionId ||
        previous.loadGeneration !== loadGeneration)
    if (bindingChanged || !canWrite || previous?.canGenerate !== canGenerate) clearRepairs()
    if (bindingChanged) {
      invalidateCommands('BINDING_CHANGED')
    } else if (previous && previous.canWrite && !canWrite) {
      invalidateCommands('PERMISSION_REVOKED', (command) => command.kind !== 'read')
    }
    if (previous && previous.canRead && !canRead) {
      invalidateCommands('READ_REVOKED')
    }
    if (previous && previous.canGenerate && !canGenerate) {
      invalidateCommands('GENERATION_REVOKED', (command) =>
        command.kind === 'generate' || command.kind === 'generation_status' || command.kind === 'cancel_generation' || command.kind === 'generation_lookup')
    }
    active = {
      instanceId,
      sessionId,
      workflowFile,
      loadGeneration,
      canRead,
      canWrite,
      canGenerate,
      connectedAt: previous && !bindingChanged ? previous.connectedAt : at,
      lastSeen: at,
    }

    const deliver = []
    for (const command of commands.values()) {
      if (command.status !== 'pending') continue
      if (
        command.instanceId !== instanceId ||
        command.sessionId !== sessionId ||
        command.workflowFile !== workflowFile ||
        command.loadGeneration !== loadGeneration
      ) continue
      command.status = 'delivered'
      command.deliveredAt = at
      deliver.push({
        id: command.id,
        instanceId: command.instanceId,
        sessionId: command.sessionId,
        workflowFile: command.workflowFile,
        loadGeneration: command.loadGeneration,
        kind: command.kind,
        args: command.args,
      })
    }

    for (const [id, command] of commands) {
      if (at - command.createdAt > COMMAND_KEEP_MS) commands.delete(id)
    }
    return {
      ok: true,
      commands: deliver,
      ackIds,
      canRead,
      canWrite,
      canGenerate,
      serverTime: at,
    }
  }

  function unregister(input = {}) {
    const instanceId = typeof input.instanceId === 'string' ? input.instanceId.trim() : ''
    if (active && active.instanceId === instanceId) {
      clearRepairs()
      invalidateCommands('COLLAB_CLOSED')
      active = null
    }
    return { ok: true }
  }

  /** Queue a read or edit and wait for the browser's ACK. */
  function dispatch(kind, args, agent, execOptions = {}) {
    const at = now()
    if (!active || !activeLive(at) || !active.canRead) {
      return Promise.reject(
        codedError(
          'NO_ACTIVE_COLLAB',
          'MOSS 工作台当前没有开启 Agent 读取权限，或工作台页面不在线。请用户打开 MOSS Image 工作台右侧的「Agent 协作」，开启读取/可读写权限。',
        ),
      )
    }
    const generationKind = kind === 'generate' || kind === 'generation_status' || kind === 'cancel_generation' || kind === 'generation_lookup'
    if (generationKind && !active.canGenerate) {
      return Promise.reject(
        codedError(
          'GENERATION_NOT_AUTHORIZED',
          'MOSS 工作台当前没有开启 Agent 生图权限。请用户在工作台右侧「Agent 协作」保持「可读写」，并打开「允许 Agent 生图」后再试。',
        ),
      )
    }
    if (kind !== 'read' && !generationKind && !active.canWrite) {
      return Promise.reject(
        codedError(
          'WRITE_NOT_AUTHORIZED',
          'MOSS 工作台当前只允许读取，没有修改权限。请用户在「Agent 协作」中切换到「可读写」并先读取最新版本。',
        ),
      )
    }
    const command = {
      id: `moss-cmd-${++sequence}-${at.toString(36)}`,
      kind,
      args: isObject(args) ? args : {},
      instanceId: active.instanceId,
      sessionId: active.sessionId,
      workflowFile: active.workflowFile,
      loadGeneration: active.loadGeneration,
      status: 'pending',
      createdAt: at,
    }
    commands.set(command.id, command)
    const signal = execOptions.signal
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal: null, onAbort: null, timer: null }
      command.waiter = waiter
      waiter.timer = setTimeout(() => {
        if (command.status === 'pending') {
          command.status = 'failed'
          command.error = {
            code: 'COMMAND_NOT_DELIVERED',
            message: 'MOSS 工作台没有按时收到命令；可能未打开、已刷新或页面休眠。没有证据表明修改已经发生。',
          }
          rejectWaiter(command, command.error.code, command.error.message)
        } else if (command.status === 'delivered') {
          command.status = 'unknown'
          command.error = {
            code: 'RESULT_UNKNOWN',
            message: '命令已送达工作台，但未在时限内收到结果。请重新读取当前状态核对；不要盲目重放修改。',
          }
          rejectWaiter(command, command.error.code, command.error.message)
        }
      }, commandTimeoutMs)
      if (signal) {
        if (signal.aborted) {
          command.status = 'failed'
          rejectWaiter(command, 'TOOL_CANCELLED', '工具调用已取消，命令未继续等待。')
          return
        }
        waiter.signal = signal
        waiter.onAbort = () => {
          if (command.status === 'pending') {
            command.status = 'failed'
            rejectWaiter(command, 'TOOL_CANCELLED', '工具调用已取消，命令尚未送达工作台。')
          } else if (command.status === 'delivered') {
            command.status = 'unknown'
            rejectWaiter(command, 'RESULT_UNKNOWN', '工具调用已取消，但命令可能已送达工作台；请重新读取核对。')
          }
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
    })
  }

  function dispose() {
    clearRepairs()
    if (active) {
      invalidateCommands('COLLAB_CLOSED')
      active = null
    }
  }

  return { poll, unregister, dispatch, dispose, holdRepair, takeRepair, forgetRepair }
}

function checkBox(box, index, group, issues) {
  const label = group + '[' + index + ']'
  const geometry = group === 'geometry'
  const updating = group === 'update' || geometry
  // Only validator-selected fields can be corrected. Never parse caller paths,
  // and never let a correction retarget an index or change the operation.
  const invalid = (field, message, details = {}) => {
    const path = label + '.' + field
    if (!issues) throw codedError('INVALID_ARGS', path + ' ' + message)
    issues.push({ group, index, field, path, code: 'INVALID_BOX_FIELD', message, ...details })
  }
  if (!isObject(box)) throw codedError('INVALID_ARGS', label + ' 必须是对象。')
  const allowed = geometry ? ['index', ...GEOMETRY_KEYS] : ['kind', ...GEOMETRY_KEYS, 'desc', 'text', 'palette', ...(updating ? ['index'] : [])]
  const unknown = Object.keys(box).find(key => !allowed.includes(key))
  if (unknown !== undefined) {
    const hint = /^[A-Za-z_][A-Za-z_0-9]{0,40}$/.test(unknown) ? '.' + unknown : ''
    throw codedError('INVALID_ARGS', label + hint + ' 包含未知字段。仅允许 ' + allowed.join('/') + '。')
  }
  if (updating && (!Number.isSafeInteger(box.index) || box.index < 1)) throw codedError('INVALID_ARGS', label + '.index 必须是正整数（与 prompt.boxes 返回的 index 一致，从 1 开始）。')
  const validKind = ['object', 'character', 'text'].includes(box.kind)
  if (!geometry && !validKind) invalid('kind', '只能是 object、character 或 text。')
  const coordinates = {}
  for (const key of GEOMETRY_KEYS) {
    if (geometry && !Object.hasOwn(box, key)) continue
    const v = box[key]
    const min = key === 'rotation' ? -360 : key === 'width' || key === 'height' ? 16 : 0
    const max = key === 'rotation' ? 360 : 100000
    if (!Number.isSafeInteger(v) || v < min || v > max) invalid(key, `必须是 ${min}–${max} 的整数。`)
    coordinates[key] = v
  }
  if (geometry) {
    if (!Object.keys(coordinates).length) throw codedError('INVALID_ARGS', label + ' 至少要提供一个几何字段。')
    // Carry a sparse update inside the existing array. Old browsers reject
    // its missing kind, rather than dropping geometry and writing other edits.
    return { index: box.index, geometry: coordinates }
  }
  for (const key of ['desc', 'text']) {
    if (typeof box[key] !== 'string' || box[key].length > 20000) invalid(key, '必须是最多 20000 字符的字符串。')
    else if (key === 'text' && validKind && box.kind !== 'text' && box.text !== '') invalid('text', '非文字框必须为空字符串，描述放 desc。')
  }
  if (Array.isArray(box.palette) && box.palette.length > 5) {
    invalid('palette', '最多 5 项，请明确选择保留的颜色。', { code: 'TOO_MANY_COLORS', actual: box.palette.length, maximum: 5 })
  } else if (!Array.isArray(box.palette) || box.palette.some((item) => typeof item !== 'string' || item.length > 100)) {
    invalid('palette', '必须是最多 5 个字符串的数组，每项最多 100 字符。')
  }
  // Invalid candidates are never dispatched. Keep validating other fields
  // without assuming malformed palette or coordinate values are iterable.
  const copy = { kind: box.kind, ...coordinates, desc: box.desc, text: box.text, palette: Array.isArray(box.palette) ? [...box.palette] : [] }
  if (updating) copy.index = box.index
  return copy
}

function checkDelta(args, issues, normalize = box => box) {
  for (const key of ['add', 'update', 'remove']) {
    if (!Array.isArray(args[key])) throw codedError('INVALID_ARGS', key + ' 必须是数组；无操作时传 []。')
    if (args[key].length > 50) throw codedError('INVALID_ARGS', key + ' 一次最多 50 项。')
  }
  const add = Array.from(args.add, (box, i) => checkBox(normalize(box, 'add'), i, 'add', issues))
  const update = Array.from(args.update, (box, i) => checkBox(normalize(box, 'update'), i, 'update', issues))
  const remove = Array.from(args.remove, (value, i) => {
    if (!Number.isSafeInteger(value) || value < 1) throw codedError('INVALID_ARGS', 'remove[' + i + '] 必须是正整数（按原画框编号，从 1 开始）。')
    return value
  })
  const occupied = new Set([...update.map(item => item.index), ...remove])
  for (const [i, box] of (args.geometry || []).entries()) {
    const item = checkBox(box, i, 'geometry', issues)
    if (occupied.has(item.index)) throw codedError('INVALID_BOX', 'geometry[' + i + '] 与其他操作重复使用原索引 ' + item.index + '。')
    occupied.add(item.index)
    update.push(item)
  }
  if (!add.length && !update.length && !remove.length) throw codedError('INVALID_ARGS', '至少要提供一个画框操作。')
  return { add, update, remove }
}

/** Validate the lightweight tool arguments before sending them to the browser. */
// Reuse the single-operation validators. No subcommand is dispatched here:
// the browser will check the entire plan against one live revision before writing.
function validateWorkspacePatch(args, ignoredFields = {}) {
  const { instanceId, expectedRevision, edits = [], add = [], update = [], remove = [], settings = [], settingsVersion = '' } = args
  const { boxesMode = 'patch', boxes = [], geometry = [] } = args
  const issues = []
  if (!Array.isArray(geometry) || geometry.length > 50) throw codedError('INVALID_ARGS', 'geometry 必须是最多 50 项的数组。')
  if (typeof instanceId !== 'string' || !instanceId || typeof expectedRevision !== 'string' || !expectedRevision || expectedRevision.length > 200) {
    throw codedError('INVALID_ARGS', '需要当前 instanceId 和 expectedRevision。')
  }
  if (![edits, add, update, remove, settings].every(Array.isArray) || settings.length > PATCH_SETTINGS.length) {
    throw codedError('INVALID_ARGS', 'edits/add/update/remove/settings 必须是数组，设置项不可重复。')
  }
  const plan = { instanceId, expectedRevision }
  // Merge only. Work on a copy: the execution arguments are frozen. Anything
  // not matched here still reaches the strict validator, including index > 0.
  function normalize(box, group) {
    if (!isObject(box)) return box
    const clean = { ...box }
    const omit = key => {
      delete clean[key]
      ignoredFields[key] = (ignoredFields[key] || 0) + 1
    }
    if (group !== 'update' && clean.index === 0) omit('index')
    if (clean.x_note === '') omit('x_note')
    if (clean.palette_provided === true && Array.isArray(clean.palette)) omit('palette_provided')
    return clean
  }
  if (edits.length) plan.edits = validateAgentArgs('edit_prompt', { instanceId, expectedRevision, edits }).edits
  if (!['patch', 'replace_all'].includes(boxesMode) || !Array.isArray(boxes)) {
    throw codedError('INVALID_ARGS', 'boxesMode 只能是 patch 或 replace_all，boxes 必须是数组。')
  }
  const deltaCount = add.length + update.length + remove.length + geometry.length
  if (boxesMode === 'replace_all') {
    if (deltaCount || !boxes.length || boxes.length > 200) {
      throw codedError('INVALID_ARGS', '整套换框须用 boxes 给出 1–200 个最终画框，add/update/geometry/remove 必须为空。')
    }
    // Distinct wire shape: an older workbench cannot mistake a replacement
    // for an append, and no existing indices or synthetic removals are sent.
    plan.boxes = { replaceAll: Array.from(boxes, (box, i) => checkBox(normalize(box, 'boxes'), i, 'boxes', issues)) }
  } else if (boxes.length) {
    throw codedError('INVALID_ARGS', '只有明确替换所有旧框时，才可传 boxes 并指定 boxesMode: "replace_all"。')
  } else if (deltaCount) {
    plan.boxes = checkDelta({ add, update, remove, geometry }, issues, normalize)
  }
  if (settings.length) {
    const changes = {}
    for (const item of settings) {
      if (!isObject(item) || !PATCH_SETTINGS.includes(item.key) || Object.hasOwn(changes, item.key) || typeof item.value !== 'string') {
        throw codedError('INVALID_SETTING', '设置必须是唯一的 key 和字符串 value。')
      }
      const { key, value } = item
      if (['steps', 'cfg', 'seed'].includes(key)) {
        if (!/^\d+(?:\.\d+)?$/.test(value)) throw codedError('INVALID_SETTING', key + ' 需要十进制数。')
        changes[key] = Number(value)
      } else changes[key] = value
    }
    plan.changes = validateAgentArgs('update_settings', { instanceId, expectedVersion: settingsVersion, changes }).changes
    plan.settingsVersion = settingsVersion
  }
  if (issues.length) {
    const error = codedError('INVALID_ARGS', issues[0].path + ' ' + issues[0].message)
    error.boxIssues = issues
    throw error
  }
  if (!plan.edits && !plan.boxes && !plan.changes) throw codedError('INVALID_ARGS', '至少要有一项修改。')
  return plan
}

export function validateAgentArgs(kind, args) {
  if (!isObject(args)) throw codedError('INVALID_ARGS', '工具参数必须是对象。')
  if (kind === 'apply_patch') return validateWorkspacePatch(args)
  if (kind === 'read') {
    if (!Array.isArray(args.parts) || args.parts.length === 0) {
      throw codedError('INVALID_ARGS', 'parts 必须是非空数组。')
    }
    if (args.parts.length > 20) throw codedError('INVALID_ARGS', 'parts 一次最多读取 20 项。')
    for (const part of args.parts) {
      if (typeof part !== 'string' || !READ_PARTS.includes(part)) {
        throw codedError('INVALID_ARGS', '不支持的读取项：' + String(part) + '。可用值：' + READ_PARTS.join('、'))
      }
    }
    if (args.parts.includes('prompt.search')) {
      if (typeof args.query !== 'string' || !args.query.trim()) {
        throw codedError('INVALID_ARGS', '读取 prompt.search 时必须提供非空 query。')
      }
      if (args.query.length > 500) throw codedError('INVALID_ARGS', 'query 太长（最多 500 字符）。')
    }
    if (args.parts.includes('prompt.blocks')) {
      if (!Array.isArray(args.blockKeys) || args.blockKeys.length === 0 || args.blockKeys.length > 20) {
        throw codedError('INVALID_ARGS', '读取 prompt.blocks 时，blockKeys 应为 1–20 个来自 prompt.outline 的段标识（如 summary:1）。')
      }
      if (args.blockKeys.some((key) => typeof key !== 'string' || !/^(summary|negative):\d+$/.test(key))) {
        throw codedError('INVALID_ARGS', 'blockKeys 格式只能是 summary:1 或 negative:2；请先读取 prompt.outline。')
      }
    }
    const { boxIndices = [], known = [] } = args
    if (!Array.isArray(boxIndices) || boxIndices.length > 200 || boxIndices.some(i => !Number.isInteger(i) || i < 1 || i > 200)
      || (boxIndices.length && !args.parts.some(p => ['prompt.boxes', 'prompt.geometry', 'prompts', 'all'].includes(p)))) {
      throw codedError('INVALID_ARGS', 'boxIndices 仅用于读取画框，传 1–200 的索引数组；[] 取全部。')
    }
    // A copied section name is a cache miss, never a selector or proof of freshness.
    if (!Array.isArray(known) || known.length > 20 || known.some(tag => !isReadTag(tag) && !READ_PARTS.includes(tag))) {
      throw codedError('INVALID_ARGS', 'known 首次传 []；复读最多传 20 个 tags 值（24 位小写十六进制），不传分区名或版本号。')
    }
    // Filtering and diffing are presentation-only. Never pass hints to the board.
    const clean = { parts: [...args.parts] }
    if (args.parts.includes('prompt.search')) clean.query = args.query
    if (args.parts.includes('prompt.blocks')) clean.blockKeys = [...args.blockKeys]
    return clean
  }
  if (kind === 'edit_prompt') {
    if (typeof args.instanceId !== 'string' || !args.instanceId) {
      throw codedError('INVALID_ARGS', 'edit_prompt 需要提供由 moss_workbench_read 返回的 instanceId。')
    }
    if (!Array.isArray(args.edits) || args.edits.length === 0 || args.edits.length > 20) {
      throw codedError('INVALID_ARGS', 'edits 应为 1–20 项替换操作。')
    }
    const { expectedRevision } = args
    if (expectedRevision !== undefined && (typeof expectedRevision !== 'string' || expectedRevision.length > 200)) {
      throw codedError('INVALID_ARGS', 'expectedRevision 应为工作台版本。')
    }
    for (const edit of args.edits) {
      if (!isObject(edit)) throw codedError('INVALID_ARGS', '每项 edit 必须是对象。')
      if (edit.field !== 'summary' && edit.field !== 'negative') {
        throw codedError('INVALID_ARGS', 'edits 只允许修改 summary（整图描述）或 negative（负面词）正文。')
      }
      if (typeof edit.expectedVersion !== 'string' || !edit.expectedVersion) {
        throw codedError('INVALID_ARGS', '每项 edit 必须带 expectedVersion（来自对应字段的读取结果）。')
      }
      if (typeof edit.newText !== 'string') throw codedError('INVALID_ARGS', 'newText 必须是字符串。')
      if (edit.newText.length > 200000) throw codedError('INVALID_ARGS', 'newText 过长（最多 200000 字符）。')
      if (edit.operation === 'replace_all') {
        if (!expectedRevision?.trim()) throw codedError('INVALID_ARGS', '整段替换必须同时提供顶层 expectedRevision 和字段 expectedVersion。')
        if ((edit.oldText !== undefined && edit.oldText !== '') || !edit.newText.trim()) {
          throw codedError('INVALID_ARGS', '整段替换请省略 oldText 或传空串，newText 需为非空完整正文。')
        }
        if (args.edits.filter(item => item?.field === edit.field).length !== 1) {
          throw codedError('EDIT_OVERLAP', '整段替换不能与同一字段的其他操作混用。')
        }
      } else {
        if (edit.operation !== undefined && edit.operation !== 'replace') throw codedError('INVALID_ARGS', 'operation 必须是 replace 或 replace_all。')
        if (typeof edit.oldText !== 'string' || !edit.oldText.length) throw codedError('INVALID_ARGS', '局部替换需要唯一的非空 oldText。')
        if (edit.newText === edit.oldText) throw codedError('INVALID_ARGS', 'newText 与 oldText 相同，没有修改可提交。')
      }
    }
    return { instanceId: args.instanceId, ...(expectedRevision ? { expectedRevision } : {}), edits: args.edits.map(edit => ({ ...edit })) }
  }
  if (kind === 'update_settings') {
    if (typeof args.instanceId !== 'string' || !args.instanceId) {
      throw codedError('INVALID_ARGS', 'update_settings 需要提供由 moss_workbench_read 返回的 instanceId。')
    }
    if (typeof args.expectedVersion !== 'string' || !args.expectedVersion) {
      throw codedError('INVALID_ARGS', 'update_settings 需要 expectedVersion（来自 settings.generation 的 version）。')
    }
    if (!isObject(args.changes)) throw codedError('INVALID_ARGS', 'changes 必须是对象。')
    const keys = Object.keys(args.changes)
    if (keys.length === 0 || keys.length > 10) throw codedError('INVALID_ARGS', 'changes 必须有 1–10 个允许的生成设置字段。')
    for (const key of keys) {
      if (!SETTING_KEYS.includes(key)) {
        throw codedError('INVALID_ARGS', '只允许调整 steps、cfg、sampler、scheduler、seedMode、seed、unet、clip、vae、loras；固定词预设或接口设置不可写。')
      }
    }
    const changes = { ...args.changes }
    if ('steps' in changes && (!Number.isInteger(changes.steps) || changes.steps < 1 || changes.steps > 100)) {
      throw codedError('INVALID_SETTING', 'steps 必须是 1–100 的整数。')
    }
    if ('cfg' in changes && (typeof changes.cfg !== 'number' || !Number.isFinite(changes.cfg) || changes.cfg < 0 || changes.cfg > 30)) {
      throw codedError('INVALID_SETTING', 'cfg 必须是 0–30 之间的数字。')
    }
    if ('sampler' in changes && (typeof changes.sampler !== 'string' || !changes.sampler.trim() || changes.sampler.length > 200)) {
      throw codedError('INVALID_SETTING', 'sampler 必须是非空字符串。')
    }
    if ('scheduler' in changes && (typeof changes.scheduler !== 'string' || !changes.scheduler.trim() || changes.scheduler.length > 200)) {
      throw codedError('INVALID_SETTING', 'scheduler 必须是非空字符串。')
    }
    if ('seedMode' in changes && changes.seedMode !== 'fixed' && changes.seedMode !== 'random') {
      throw codedError('INVALID_SETTING', "seedMode 只能是 'fixed' 或 'random'。")
    }
    if ('seed' in changes && (!Number.isSafeInteger(changes.seed) || changes.seed < 0 || changes.seed > 9007199254740991)) {
      throw codedError('INVALID_SETTING', 'seed 必须是非负安全整数。')
    }
    for (const key of ['unet', 'clip', 'vae']) {
      if (key in changes && (typeof changes[key] !== 'string' || !changes[key].trim() || changes[key].length > 1000)) {
        throw codedError('INVALID_SETTING', key + ' 必须是非空模型文件名。')
      }
      if (key in changes) changes[key] = changes[key].trim()
    }
    if ('loras' in changes) {
      if (!Array.isArray(changes.loras) || changes.loras.length > 4) {
        throw codedError('INVALID_SETTING', 'loras 必须是最多 4 项的数组。')
      }
      changes.loras = changes.loras.map((item, index) => {
        if (!isObject(item)) throw codedError('INVALID_SETTING', 'loras[' + index + '] 必须是 { name, strength } 对象。')
        if (typeof item.name !== 'string' || !item.name.trim() || item.name.length > 1000) throw codedError('INVALID_SETTING', 'loras[' + index + '].name 必须是非空 LoRA 文件名。')
        if (typeof item.strength !== 'number' || !Number.isFinite(item.strength) || item.strength < 0 || item.strength > 2) throw codedError('INVALID_SETTING', 'loras[' + index + '].strength 必须是 0–2 之间的数字。')
        return { name: item.name.trim(), strength: item.strength }
      })
    }
    return { instanceId: args.instanceId, expectedVersion: args.expectedVersion, changes }
  }
  if (kind === 'update_canvas') {
    if (typeof args.instanceId !== 'string' || !args.instanceId) {
      throw codedError('INVALID_ARGS', 'update_canvas 需要提供由 moss_workbench_read 返回的 instanceId。')
    }
    if (typeof args.expectedRevision !== 'string' || !args.expectedRevision || args.expectedRevision.length > 200) {
      throw codedError('INVALID_ARGS', 'update_canvas 需要 expectedRevision（来自 moss_workbench_read 顶层 revision）。')
    }
    const clean = { instanceId: args.instanceId, expectedRevision: args.expectedRevision }
    if (args.ratio !== undefined) {
      if (typeof args.ratio !== 'string' || !/^\d+:\d+$/.test(args.ratio) || args.ratio.length > 30) {
        throw codedError('INVALID_ARGS', 'ratio 必须是纯比例标识，如 "2:3"（不要附中文/英文显示名）；先用 moss_workbench_read({parts:["canvas"]}) 查看 availableRatios。')
      }
      clean.ratio = args.ratio
    }
    if (args.megapixels !== undefined) {
      if (typeof args.megapixels !== 'number' || !Number.isFinite(args.megapixels) || args.megapixels < 0.1 || args.megapixels > 16) {
        throw codedError('INVALID_ARGS', 'megapixels 必须是 0.1–16 之间的数字（百万像素；与工作台界面 MP 输入一致）。')
      }
      clean.megapixels = args.megapixels
    }
    if (clean.ratio === undefined && clean.megapixels === undefined) {
      throw codedError('INVALID_ARGS', '至少要提供 ratio 或 megapixels 之一；两者都省略不会修改画布。')
    }
    return clean
  }
  if (kind === 'update_boxes') {
    if (args.boxesMode !== undefined || args.boxes !== undefined || args.geometry !== undefined) throw codedError('INVALID_ARGS', '整套换框或仅改几何请用 moss_workbench_apply_patch。')
    if (typeof args.instanceId !== 'string' || !args.instanceId) throw codedError('INVALID_ARGS', 'update_boxes 需要 moss_workbench_read 返回的 instanceId。')
    if (typeof args.expectedRevision !== 'string' || !args.expectedRevision || args.expectedRevision.length > 200) {
      throw codedError('INVALID_ARGS', 'update_boxes 需要 expectedRevision；画框索引与坐标都以该 revision 的读取结果为准。')
    }
    return { instanceId: args.instanceId, expectedRevision: args.expectedRevision, ...checkDelta(args) }
  }
  if (kind === 'generate') {
    const mode = args.mode === undefined ? 'revision' : args.mode
    if (mode !== 'revision' && mode !== 'current') throw codedError('INVALID_ARGS', "mode 只能是 'revision' 或 'current'；省略默认 revision。")
    if (typeof args.requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(args.requestId)) {
      throw codedError('INVALID_ARGS', 'requestId 必须是 8–128 位幂等键，只含字母、数字和 . _ : -；一次生意的重试必须复用同一个值。')
    }
    const waitMs = args.waitMs === undefined ? 0 : args.waitMs
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) {
      throw codedError('INVALID_ARGS', `waitMs 必须是 0–${MAX_WAIT_MS} 的整数，省略或 0 立即返回。`)
    }
    if (mode === 'current') {
      if (args.instanceId !== undefined && (typeof args.instanceId !== 'string' || !args.instanceId)) {
        throw codedError('INVALID_ARGS', 'current 模式省略 instanceId 即可使用当前唯一绑定的工作台；若提供则必须是非空字符串。')
      }
      if (args.expectedRevision !== undefined) {
        throw codedError('INVALID_ARGS', 'current 模式不接受 expectedRevision；它会在工作台执行时原子捕获当前状态。若已有 revision 或刚编辑完，请改用默认的 revision 模式。')
      }
      return {
        mode,
        ...(args.instanceId === undefined ? {} : { instanceId: args.instanceId }),
        requestId: args.requestId,
        waitMs,
      }
    }
    if (typeof args.instanceId !== 'string' || !args.instanceId) {
      throw codedError('INVALID_ARGS', 'revision 模式需要提供由 moss_workbench_read 返回的 instanceId；只有 current 原样生成模式可以省略它。')
    }
    if (typeof args.expectedRevision !== 'string' || !args.expectedRevision || args.expectedRevision.length > 200) {
      throw codedError('INVALID_ARGS', 'revision 模式需要当前画板的 expectedRevision；不能使用旧的提交版本。')
    }
    return { mode, instanceId: args.instanceId, requestId: args.requestId, expectedRevision: args.expectedRevision, waitMs }
  }
  if (kind === 'generation_status' || kind === 'cancel_generation') {
    if (typeof args.instanceId !== 'string' || !args.instanceId) {
      throw codedError('INVALID_ARGS', kind + ' 需要提供 moss_workbench_read 返回的 instanceId。')
    }
    if (typeof args.generationId !== 'string' || !/^gen-[A-Za-z0-9._-]{6,100}$/.test(args.generationId)) {
      throw codedError('INVALID_ARGS', 'generationId 必须来自 moss_workbench_generate 的回执。')
    }
    const clean = { instanceId: args.instanceId, generationId: args.generationId }
    if (kind === 'generation_status') {
      const waitMs = args.waitMs === undefined ? 20000 : args.waitMs
      if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) {
        throw codedError('INVALID_ARGS', `waitMs 必须是 0–${MAX_WAIT_MS} 的整数。`)
      }
      clean.waitMs = waitMs
    }
    return clean
  }
  throw codedError('INVALID_ARGS', '未知的协作命令：' + String(kind))
}

async function materializeStage(baseUrl, stage, cacheDir = STAGE_CACHE_DIR) {
  const source = stage && typeof stage.source === 'string' && stage.source ? stage.source : 'unknown'
  const base = { present: Boolean(stage && stage.present), source, jobId: stage && stage.jobId ? String(stage.jobId) : '', generatedAt: stage && stage.generatedAt ? Number(stage.generatedAt) : null }
  if (!base.present || !stage || !stage.referenceUrl) {
    return { ...base, available: false, reason: '舞台上当前没有可读取的图片。' }
  }
  const rawUrl = String(stage.referenceUrl)
  let target = null
  let originalPath = null
  try {
    if (rawUrl.startsWith('blob:') || rawUrl.startsWith('data:')) {
      return { ...base, available: false, reason: '舞台图只存在于当前浏览器（blob/data），第一版无法生成宿主本地路径。' }
    }
    const baseOrigin = new URL(baseUrl).origin
    const resolved = new URL(rawUrl, baseUrl + '/')
    if (resolved.origin !== baseOrigin) {
      return { ...base, available: false, reason: '舞台图地址不属于当前 ComfyUI；为避免越权读取任意地址，未下载。' }
    }
    if (resolved.pathname.endsWith('/view')) {
      target = new URL('/view' + resolved.search, baseOrigin)
      if (source === 'generated') {
        originalPath = await resolveComfyOutputPath(baseUrl, {
          filename: resolved.searchParams.get('filename') || '',
          subfolder: resolved.searchParams.get('subfolder') || '',
          type: resolved.searchParams.get('type') || 'output',
        })
      }
    } else {
      return { ...base, available: false, reason: '舞台图片来源不是可核验的 ComfyUI 输出地址。' }
    }
  } catch {
    return { ...base, available: false, reason: '舞台图地址无法解析。' }
  }
  let response = null
  try {
    response = await fetch(target, { signal: AbortSignal.timeout(15000) })
    if (!response.ok) return { ...base, available: false, reason: '读取舞台图失败：ComfyUI HTTP ' + response.status }
    const declared = Number(response.headers.get('content-length') || 0)
    if (declared > MAX_STAGE_BYTES) return { ...base, available: false, reason: '舞台图超过 64MB，未复制。' }
    const bytes = Buffer.from(await response.arrayBuffer())
    if (!bytes.length) return { ...base, available: false, reason: '舞台图内容为空。' }
    if (bytes.length > MAX_STAGE_BYTES) return { ...base, available: false, reason: '舞台图超过 64MB，未复制。' }
    const mime = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    const ext = mime === 'image/jpeg' || mime === 'image/jpg' ? '.jpg' : mime === 'image/webp' ? '.webp' : mime === 'image/gif' ? '.gif' : '.png'
    const digest = createHash('sha256').update(bytes).digest('hex')
    const imagePath = join(cacheDir, 'stage-' + digest.slice(0, 20) + ext)
    await mkdir(cacheDir, { recursive: true })
    await writeFile(imagePath, bytes)
    return {
      ...base,
      available: true,
      imagePath,
      originalPath,
      originalPathNote: 'originalPath 是 ComfyUI output 里的原始文件（可能为空，例如文件已被移动）；imagePath 是供 read_image 使用的本地校验快照。',
      mime: mime || 'image/png',
      bytes: bytes.length,
      hash: digest.slice(0, 20),
      note: '这是舞台当前显示图片的本地快照，不包含画框、参考层不透明度等界面叠层；需要查看时调用 read_image(imagePath)。',
    }
  } catch (error) {
    return { ...base, available: false, reason: '读取舞台图失败：' + String((error && error.message) || error) }
  }
}

async function resolveComfyOutputDir(baseUrl) {
  const response = await fetch(`${baseUrl}/system_stats`, { signal: AbortSignal.timeout(10000) })
  if (!response.ok) throw new Error('system_stats HTTP ' + response.status)
  const stats = await response.json()
  const argv = (stats && stats.system && stats.system.argv) || []
  const mainPy = argv.find((entry) => typeof entry === 'string' && /main\.py$/i.test(entry))
  if (!mainPy) throw new Error('无法从 ComfyUI system_stats 推导输出目录')
  return join(dirname(mainPy), 'output')
}

async function resolveComfyOutputPath(baseUrl, image) {
  try {
    const filename = typeof image.filename === 'string' ? image.filename : ''
    const subfolder = typeof image.subfolder === 'string' ? image.subfolder : ''
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) return null
    if ((image.type || 'output') !== 'output') return null
    const outputDir = await resolveComfyOutputDir(baseUrl)
    const candidate = resolve(outputDir, subfolder, filename)
    const rel = relative(resolve(outputDir), candidate)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
    const info = await stat(candidate)
    return info.isFile() ? candidate : null
  } catch {
    return null
  }
}

/**
 * Turn the browser's completed generation snapshot into a useful file receipt.
 * The original ComfyUI output path is authoritative; the cached snapshot is
 * what read_image should open. Never expose a guessed path as if it exists.
 */
async function enrichGeneration(baseUrl, result, cacheDir = STAGE_CACHE_DIR) {
  const generation = result && result.generation
  if (!generation || generation.status !== 'done' || !generation.promptId) return result
  if (generation.output && generation.output.filename) return result
  let image = null
  let historyError = ''
  for (let attempt = 0; attempt < 3 && !image; attempt++) {
    try {
      const response = await fetch(`${baseUrl}/history/${encodeURIComponent(generation.promptId)}`, { signal: AbortSignal.timeout(10000) })
      if (response.ok) {
        const history = await response.json()
        const entry = history && (history[generation.promptId] || Object.values(history)[0])
        for (const node of Object.values((entry && entry.outputs) || {})) {
          const images = Array.isArray(node && node.images) ? node.images : []
          const hit = images.find((item) => item && item.type === 'output' && item.filename) || images.find((item) => item && item.filename)
          if (hit) { image = hit; break }
        }
      } else {
        historyError = 'history HTTP ' + response.status
      }
    } catch (error) {
      historyError = String((error && error.message) || error)
    }
    if (!image) await new Promise((done) => setTimeout(done, 250))
  }
  if (!image) {
    return { ...result, generation: { ...generation, output: { available: false, reason: 'ComfyUI 尚未返回输出文件记录' + (historyError ? '：' + historyError : '') } } }
  }
  const filename = String(image.filename || '')
  const subfolder = String(image.subfolder || '')
  const type = String(image.type || 'output')
  const path = await resolveComfyOutputPath(baseUrl, { filename, subfolder, type })
  const ref = '/plugin/comfy-status/view?filename=' + encodeURIComponent(filename)
    + '&subfolder=' + encodeURIComponent(subfolder) + '&type=' + encodeURIComponent(type)
  const snapshot = await materializeStage(baseUrl, {
    present: true,
    source: 'generated',
    jobId: generation.promptId,
    generatedAt: generation.completedAt || generation.createdAt,
    referenceUrl: ref,
  }, cacheDir)
  return {
    ...result,
    generation: {
      ...generation,
      output: {
        available: Boolean(snapshot.available),
        filename,
        subfolder,
        type,
        path,
        imagePath: snapshot.imagePath || null,
        mime: snapshot.mime || '',
        bytes: snapshot.bytes || 0,
        hash: snapshot.hash || '',
        url: generation.imageUrl || '',
        note: 'path 是 ComfyUI output 里的原始落盘文件，可直接向用户报告；imagePath 是宿主校验后缓存的舞台图，用 read_image(imagePath) 看图。',
      },
    },
  }
}

// Keep execute() lossless for programmatic callers. Only the model-facing text
// projection is shortened. No cache or persisted copy of the user's draft.
function pick(value, keys) {
  return Object.fromEntries(keys.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]))
}

function projectRead(value, args) {
  const out = { ...value }
  const selected = new Set(args.boxIndices || [])
  for (const part of ['prompt.boxes', 'prompt.geometry']) {
    if (!selected.size || !Array.isArray(value[part])) continue
    out.boxCount = value[part].length
    out[part] = value[part].filter(box => selected.has(box.index))
    out.missingBoxIndices = [...selected].filter(i => !out[part].some(box => box.index === i))
  }
  if (args.responseMode === 'full') return out
  delete out.boxesNote
  delete out.capturedAt
  const tags = {}
  const unchanged = []
  const hints = args.known || []
  const known = new Set(hints.filter(isReadTag))
  if (hints.some(key => READ_PARTS.includes(key))) {
    out.knownHint = '已忽略 known 中的分区名，不必重读。复读用 tags 的值；首次或缺原内容传 []。'
  }
  for (const part of value.parts || []) {
    const raw = out[part]
    if (raw == null || part === 'stage') continue
    // Include the workbench identity, requested slice and raw data, even when
    // the compact projection omits metadata. A revision alone cannot detect
    // option changes or distinguish different queries and box selections.
    const tag = createHash('sha256').update(JSON.stringify([
      value.instanceId, value.workflowFile, value.loadGeneration, part,
      part === 'prompt.boxes' || part === 'prompt.geometry' ? [[...selected], out.boxCount] : null, raw,
    ])).digest('hex').slice(0, 24)
    tags[part] = tag
    if (known.has(tag)) {
      delete out[part]
      unchanged.push(part)
      continue
    }
    if (part === 'prompt.boxes' && Array.isArray(raw)) {
      out[part] = raw.map(box => box.kind === 'text' ? box : { ...box, text: '' })
    } else if (part === 'prompt.summary' || part === 'prompt.negative') {
      const { effectiveText, ...field } = raw
      if (typeof effectiveText === 'string' && effectiveText !== raw.text) {
        // Never hide a stale or divergent effective prompt behind a success flag.
        if (raw.presetApplied && raw.text && effectiveText.startsWith(raw.text)) field.effectiveSuffix = effectiveText.slice(raw.text.length)
        else field.effectiveText = effectiveText
      }
      out[part] = field
    } else if (part === 'canvas') {
      out[part] = pick(raw, ['width', 'height', 'ratio', 'megapixels', 'multiple', 'availableRatios', 'boxCount', 'guideCount'])
    } else if (part === 'settings.generation') {
      out[part] = { ...pick(raw, ['version', 'models', 'sampling']), ...(raw.available ? { availableOmitted: true } : { available: null }) }
    }
  }
  if (Object.keys(tags).length) out.tags = tags
  if (unchanged.length) out.unchanged = unchanged
  return out
}

function projectReceipt(name, args, value) {
  if (!isObject(value) || value.ok === false || value.error || value.verified === false) return value
  if (name === 'moss_workbench_read') return projectRead(value, args)
  if (args.responseMode === 'full') return value
  if (isObject(value.generation)) {
    const g = value.generation
    if (g.error || g.status === 'error') return value
    const generation = pick(g, ['id', 'instanceId', 'requestId', 'promptId', 'mode', 'status', 'message', 'progress', 'percent',
      'elapsedMs', 'seedMode', 'requestedSeed', 'resolvedSeed', 'reproducible', 'width', 'height', 'sampling',
      'warning', 'note', 'stageUpdated', 'cancelledBy'])
    if (g.submission) generation.submission = pick(g.submission, ['revision', 'inputHash', 'boxCount'])
    if (g.output) generation.output = pick(g.output, ['available', 'reason', 'path', 'imagePath', 'filename', 'hash', 'error', 'warning'])
    return { ...pick(value, ['ok', 'workspace', 'warning', 'waitTimedOut', 'connectionLost', 'progressNote', 'recoveredReceipt',
      'idempotentReplay', 'cancelled', 'alreadyTerminal', 'message', 'note']), generation }
  }
  if (value.verified !== true || value.verification?.allPassed !== true) return value
  const receipt = pick(value, ['instanceId', 'revision', 'version', 'fieldVersions', 'changed', 'skipped', 'skipReason', 'normalized', 'summary', 'changes',
    'verified', 'warning', 'generated', 'scope', 'settingsVersion', 'boxCount', 'fields', 'appliedEdits', 'ok'])
  receipt.verification = { allPassed: true }
  if (value.persistence) receipt.persistence = pick(value.persistence, ['draftSaved', 'persisted'])
  if (Array.isArray(value.applied)) receipt.appliedEdits = value.applied.length
  else if (typeof value.applied === 'boolean') receipt.applied = value.applied
  if (value.canvas) receipt.canvas = pick(value.canvas, ['width', 'height', 'ratio', 'megapixels', 'multiple', 'boxCount', 'guideCount', 'layoutRescaled'])
  if (value.sampling && value.changed) {
    receipt.changes = pick({ ...value.sampling, ...value.models }, value.changed)
  }
  return receipt
}

/** Register the DSH tools in the current (host) plugin scope. */
export function registerMossAgentTools(ctx, bridge, options = {}) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') return 0
  const baseUrl = String(options.baseUrl || 'http://127.0.0.1:8188').replace(/\/+$/, '')
  const cacheDir = options.cacheDir || STAGE_CACHE_DIR
  const make = (name, description, parameters, execute) => ({
    name,
    description,
    parameters: { ...parameters, properties: { ...parameters.properties,
      responseMode: { type: 'string', enum: ['compact', 'full'], default: 'compact' },
    } },
    // Allow room for the submit ACK, long wait and output materialization.
    ...(parameters.properties.waitMs ? { timeoutMs: MAX_WAIT_MS + 120000 } : {}),
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        return [{ type: 'text', text: JSON.stringify(projectReceipt(name, args || {}, value)) }]
      },
    },
    async execute(args, exec) {
      let raw
      try {
        if (args?.responseMode !== undefined && !['compact', 'full'].includes(args.responseMode)) {
          throw codedError('INVALID_ARGS', 'responseMode 必须是 compact 或 full。')
        }
        raw = await execute(args, exec)
      } catch (error) {
        if (error && error.toolError === true && error.code !== 'TOOL_CANCELLED') {
          return toLosslessJson(structuredToolFailure(error))
        }
        throw error
      }
      const normalized = toLosslessJson(raw)
      if (normalized !== null && typeof normalized === 'object' && !Array.isArray(normalized)) return normalized
      const received = describeRawValue(raw)
      const normalizedKind = normalized === null ? 'null' : Array.isArray(normalized) ? 'array' : typeof normalized
      console.error('[dsh-comfy-enhance] 工具回执不是对象：' + name + ' raw=' + JSON.stringify(received).slice(0, 1000) + ' normalized=' + normalizedKind)
      return {
        ok: false,
        error: {
          code: 'NON_OBJECT_TOOL_RESULT',
          message: '工具已执行，但宿主没有收到预期的对象回执（原始 ' + received.kind + '，规范化后 ' + normalizedKind + '）。请先读取当前状态或用 generation_status 核对，不要盲目重试。',
          details: { received, normalizedKind },
        },
        capturedAt: Date.now(),
      }
    },
  })
  // Only pre-dispatch box validation can issue a handle. Never turn a browser
  // error, version conflict, timeout or lost receipt into a replayable write.
  const merge = async (args, exec, previous) => {
    const owner = exec?.agent?.id
    if (exec?.signal?.aborted) throw codedError('TOOL_CANCELLED', '工具调用已取消。')
    if (!isObject(args)) throw codedError('INVALID_ARGS', '工具参数必须是对象。')
    if (!previous) bridge.forgetRepair?.(owner)
    const ignoredFields = {}
    let clean
    try {
      clean = validateWorkspacePatch(args, ignoredFields)
    } catch (error) {
      const issues = error?.boxIssues
      if (!issues) throw error
      const errors = issues.slice(0, REPAIR_MAX_FIELDS)
      const handle = bridge.holdRepair?.(owner, args, errors, previous)
      const result = { ...structuredToolFailure(error), applied: false, errors }
      if (issues.length > errors.length) result.omittedErrors = issues.length - errors.length
      if (handle) {
        Object.assign(result, handle)
        result.next = '用 moss_workbench_repair_patch 传 repairId 和' +
          (errors.length > 1 ? ' fixes:[{path,valueJson}] 一次修多处' : '原样 path、valueJson') + '，勿重发整批。'
      }
      return result
    }
    const result = await bridge.dispatch('apply_patch', clean, exec?.agent, { signal: exec?.signal })
    if (!isObject(result)) return result
    return { ...result, capturedAt: Date.now(),
      ...(Object.keys(ignoredFields).length ? { normalized: { ignoredFields } } : {}) }
  }
  const parseFix = fix => {
    if (!isObject(fix) || Object.keys(fix).some(k => k !== 'path' && k !== 'valueJson') ||
        typeof fix.path !== 'string' || !fix.path || typeof fix.valueJson !== 'string' || fix.valueJson.length > 120002) {
      throw codedError('INVALID_REPAIR', '每处纠错只提供原样 path 和单个字段的 valueJson。')
    }
    let value
    try { value = JSON.parse(fix.valueJson) } catch {
      throw codedError('INVALID_REPAIR', 'valueJson 必须是单个合法 JSON 值；未提交，可更正格式后沿用该 ID。')
    }
    if (!(typeof value === 'string' || Number.isSafeInteger(value) ||
        (Array.isArray(value) && value.every(item => typeof item === 'string')))) {
      throw codedError('INVALID_REPAIR', '仅可传入字符串、整数或颜色字符串数组。')
    }
    return { path: fix.path, value }
  }
  const repair = async (args, exec) => {
    if (!isObject(args) || Object.keys(args).some(key => !['repairId', 'path', 'valueJson', 'fixes', 'responseMode'].includes(key)) ||
        typeof args.repairId !== 'string' || (args.fixes !== undefined && !Array.isArray(args.fixes))) {
      throw codedError('INVALID_REPAIR', '仅接受 repairId、单处 path/valueJson 或批量 fixes 及可选 responseMode。')
    }
    if (exec?.signal?.aborted) throw codedError('TOOL_CANCELLED', '工具调用已取消。')
    const { path, valueJson, fixes = [] } = args
    if (fixes.length > REPAIR_MAX_FIELDS || (fixes.length && [path, valueJson].some(v => v !== undefined && v !== ''))) {
      throw codedError('INVALID_REPAIR', `一次最多 ${REPAIR_MAX_FIELDS} 处；不要混用 fixes 和单处修正。`)
    }
    const corrections = Array.from(fixes.length ? fixes : [{ path, valueJson }], parseFix)
    const paths = corrections.map(item => item.path)
    if (new Set(paths).size !== paths.length) throw codedError('INVALID_REPAIR', '同一路径只可修正一次。')
    // Check every path before consuming the ticket. Only server-selected keys
    // address the original plan; never evaluate or split a model-provided path.
    const entry = bridge.takeRepair(exec?.agent?.id, args.repairId, paths)
    const original = JSON.parse(entry.json)
    for (const fix of corrections) {
      const { group, index, field } = entry.issues.find(issue => issue.path === fix.path)
      original[group][index][field] = fix.value
    }
    return merge(original, exec, entry)
  }
  const execFor = (kind) => async (args, exec) => {
    const statusRequestedAt = Date.now()
    const validated = validateAgentArgs(kind, args)
    const clean = {
      read: validated,
      edit_prompt: validated,
      update_settings: {
        instanceId: validated.instanceId,
        expectedVersion: validated.expectedVersion,
        changes: validated.changes,
      },
      update_canvas: {
        instanceId: validated.instanceId,
        expectedRevision: validated.expectedRevision,
        ...(validated.ratio === undefined ? {} : { ratio: validated.ratio }),
        ...(validated.megapixels === undefined ? {} : { megapixels: validated.megapixels }),
      },
      update_boxes: validated,
      generate: {
        mode: validated.mode,
        ...(validated.instanceId === undefined ? {} : { instanceId: validated.instanceId }),
        requestId: validated.requestId,
        ...(validated.expectedRevision === undefined ? {} : { expectedRevision: validated.expectedRevision }),
      },
      generation_status: {
        instanceId: validated.instanceId,
        generationId: validated.generationId,
      },
      cancel_generation: {
        instanceId: validated.instanceId,
        generationId: validated.generationId,
      },
    }[kind]
    let result = await bridge.dispatch(kind, clean, exec && exec.agent, { signal: exec && exec.signal })
    if (kind === 'generate' && !(isObject(result) && result.ok === true && isObject(result.generation) && typeof result.generation.id === 'string')) {
      // The browser registers a generation before submitting it. If the first
      // reply got lost/mangled in transport, recover the SAME task by requestId
      // with a read-only lookup. Never call generate again for this recovery.
      const initial = describeRawValue(result)
      try {
        const recovered = await bridge.dispatch('generation_lookup', {
          instanceId: clean.instanceId,
          requestId: clean.requestId,
        }, exec && exec.agent, { signal: exec && exec.signal })
        if (isObject(recovered) && recovered.ok === true && isObject(recovered.generation) && typeof recovered.generation.id === 'string') {
          result = toLosslessJson({ ...recovered, recoveredReceipt: true, receiptRecovery: { initial } })
        } else {
          return {
            ok: false,
            error: {
              code: 'NON_OBJECT_TOOL_RESULT',
              message: '生图请求已发送，但首次回执异常，且按 requestId 的只读恢复也没有找到任务。请先读取舞台或相册核对，不要自动重复提交。',
              details: { initial, lookup: describeRawValue(recovered) },
            },
            capturedAt: Date.now(),
          }
        }
      } catch (error) {
        return {
          ok: false,
          error: {
            code: 'NON_OBJECT_TOOL_RESULT',
            message: '生图请求已发送，但首次回执异常，只读恢复也失败：' + String((error && error.message) || error).slice(0, 300),
            details: { initial, lookupErrorCode: String((error && error.code) || ''), lookupErrorMessage: String((error && error.message) || error).slice(0, 300) },
          },
          capturedAt: Date.now(),
        }
      }
    }
    if (kind === 'read' && result?.ok === true && clean.parts.includes('prompt.geometry') && !Array.isArray(result['prompt.geometry'])) {
      throw codedError('GEOMETRY_UNAVAILABLE', '当前页面未返回几何布局，并非空画板。请刷新工作台，或按需改读 prompt.boxes。')
    }
    if (kind === 'read' && result && result.stage) {
      result = { ...result, stage: await materializeStage(baseUrl, result.stage, cacheDir) }
    }
    if (kind === 'generate' && result && result.ok === true && result.generation && result.generation.id && validated.waitMs > 0) {
      const waitStartedAt = Date.now()
      return await waitForGeneration({
        validated: {
          ...validated,
          instanceId: validated.instanceId || result.generation.instanceId,
          generationId: result.generation.id,
        },
        exec,
        initial: result,
        statusRequestedAt,
        waitStartedAt,
      })
    }
    if (result && typeof result === 'object' && !Array.isArray(result)) result = { ...result, capturedAt: Date.now() }
    return result
  }
  const wait = (ms, signal) => new Promise((resolveWait, rejectWait) => {
    if (signal && signal.aborted) { rejectWait(codedError('TOOL_CANCELLED', '工具调用已取消。')); return }
    const timer = setTimeout(() => { cleanup(); resolveWait() }, ms)
    const onAbort = () => { cleanup(); rejectWait(codedError('TOOL_CANCELLED', '工具调用已取消。')) }
    const cleanup = () => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
  const makeTimed = (statusRequestedAt, waitStartedAt) => (value, waitEndedAt, cacheReadyAt = null) => {
    const capturedAt = Date.now()
    const baseline = cacheReadyAt === null ? waitEndedAt : cacheReadyAt
    return {
      ...value,
      statusRequestedAt,
      waitStartedAt,
      waitEndedAt,
      cacheReadyAt,
      capturedAt,
      timingBreakdown: {
        requestToWaitStartMs: waitStartedAt - statusRequestedAt,
        waitMs: waitEndedAt - waitStartedAt,
        cacheMs: cacheReadyAt === null ? null : cacheReadyAt - waitEndedAt,
        captureLagMs: capturedAt - baseline,
      },
    }
  }
  /**
   * Host-side long wait shared by generate(waitMs) and generation_status.
   * Each poll is a short browser command; the browser loop is never blocked.
   */
  const waitForGeneration = async (options) => {
    const { validated, exec, initial = null, statusRequestedAt, waitStartedAt } = options
    const signal = exec && exec.signal
    const format = makeTimed(statusRequestedAt, waitStartedAt)
    const flags = initial ? pick(initial, ['idempotentReplay', 'recoveredReceipt', 'receiptRecovery']) : {}
    const timed = (result, ...timing) => format({ ...flags, ...result }, ...timing)
    const deadline = waitStartedAt + validated.waitMs
    let lastKnown = initial
    let cursor = initial
    let needFetch = !initial
    for (;;) {
      if (needFetch) {
        try {
          cursor = await bridge.dispatch('generation_status', {
            instanceId: validated.instanceId,
            generationId: validated.generationId,
          }, exec && exec.agent, { signal })
          if (!cursor?.generation || cursor.generation.id !== validated.generationId ||
              (cursor.generation.instanceId && cursor.generation.instanceId !== validated.instanceId)) {
            throw codedError('STATUS_MISMATCH', '未拿到同一任务的状态，请核对原 generationId，不要重新提交。')
          }
          lastKnown = cursor
        } catch (error) {
          if (signal?.aborted) throw codedError('TOOL_CANCELLED', '停止等待，未自动取消或重复提交生图。')
          if (lastKnown && ['NO_ACTIVE_COLLAB', 'COLLAB_CLOSED', 'COLLAB_OFFLINE', 'COMMAND_NOT_DELIVERED', 'RESULT_UNKNOWN', 'STATUS_MISMATCH'].includes(error?.code)) {
            return timed({ ...lastKnown, connectionLost: true, progressNote: '等待期间与工作台的连接中断；以下是最后收到的进度，不代表任务已停止。' }, Date.now())
          }
          throw error
        }
      } else {
        needFetch = true
      }
      const generation = cursor && cursor.generation
      const observedAt = Date.now()
      if (!generation) return timed(cursor, observedAt)
      if (generation.status === 'done') {
        const waitEndedAt = Date.now()
        const enriched = await enrichGeneration(baseUrl, cursor, cacheDir)
        const cacheReadyAt = Date.now()
        return timed(enriched, waitEndedAt, cacheReadyAt)
      }
      if (generation.status === 'error' || generation.status === 'cancelled') return timed(cursor, observedAt)
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { ...timed(cursor, observedAt), waitTimedOut: true }
      // The workbench keeps displaying live progress. Back off host queries
      // during longer jobs without delaying cancellation or missing the deadline.
      const interval = observedAt - waitStartedAt < 5000 ? 400 : 1200
      await wait(Math.min(interval, remaining), signal)
      if (Date.now() >= deadline) return { ...timed(lastKnown, Date.now()), waitTimedOut: true }
      cursor = null
      needFetch = true
    }
  }
  const generationStatus = async (args, exec) => {
    const statusRequestedAt = Date.now()
    const validated = validateAgentArgs('generation_status', args)
    const waitStartedAt = Date.now()
    return await waitForGeneration({ validated, exec, statusRequestedAt, waitStartedAt })
  }
  const generationStatusHandler = generationStatus

  const definitions = [
    make(
      'moss_workbench_read',
      '只读已授权画板，取 instanceId、revision、字段版本。混改用 moss_workbench_apply_patch。effectiveSuffix 是追加预设；完整 effectiveText 和模型候选用 full。stage 图用 read_image。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['parts'],
        properties: {
          parts: {
            type: 'array',
            minItems: 1,
            maxItems: 20,
            items: { type: 'string', enum: READ_PARTS },
            description: '整套重排：canvas、prompt.outline，按需加 settings.generation，不读旧框。沿用布局才取 prompt.geometry。',
          },
          query: { type: 'string', description: '仅 prompt.search 使用：要查找的原文片段（大小写不敏感，最多返回 20 个命中及上下文）。' },
          boxIndices: { type: 'array', maxItems: 200, items: { type: 'integer', minimum: 1, maximum: 200 }, description: 'prompt.boxes / prompt.geometry 的原索引，[] 取全部。' },
          known: { type: 'array', maxItems: 20, items: { type: 'string' }, description: '该区首次或缺原内容传 []。compact 复读传 tags 的 24 位值，非分区名；命中见 unchanged。' },
          blockKeys: {
            type: 'array',
            items: { type: 'string' },
            description: '仅 prompt.blocks 使用：来自 prompt.outline 的临时段标识，如 summary:1、negative:2；文档变化后需重新读 outline。',
          },
        },
      },
      execFor('read'),
    ),
    make(
      'moss_workbench_edit_prompt',
      '仅改正文，需可读写。兼改种子、框或采样用 moss_workbench_apply_patch。过期、编辑中或重叠全拒。可撤销；核对 verified、revision、persistence。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['instanceId', 'edits'],
        properties: {
          instanceId: { type: 'string', description: '当前工作台实例 ID。' },
          expectedRevision: { type: 'string', description: '整段替换必填当前画板 revision；仅局部替换可留空。' },
          edits: {
            type: 'array',
            minItems: 1,
            maxItems: 20,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['field', 'expectedVersion', 'newText'],
              properties: {
                field: { type: 'string', enum: ['summary', 'negative'] },
                expectedVersion: { type: 'string', description: '对应正文的 version，亦可取自 prompt.outline。' },
                operation: { type: 'string', enum: ['replace', 'replace_all'], description: '默认 replace 局部替换。确需重写整个字段才用 replace_all，须顶层 expectedRevision，同字段不得混用。' },
                oldText: { type: 'string', description: '局部必填唯一原文片段；整段省略或空串，不复述旧文。' },
                newText: { type: 'string', description: '新片段或整段非空正文，勿附固定词。' },
              },
            },
          },
        },
      },
      execFor('edit_prompt'),
    ),
    make(
      'moss_workbench_update_settings',
      '只改全局偏好，需可读写，影响其他工作流。种子等与正文/框同改用 moss_workbench_apply_patch，LoRA 除外。取 settings.generation.version，候选看 full 的 available。随机设 seed 同传 fixed。不生图。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['instanceId', 'expectedVersion', 'changes'],
        properties: {
          instanceId: { type: 'string', description: '当前工作台实例 ID。' },
          expectedVersion: { type: 'string', description: '当前设置版本，生图后可取自可复用回执的 settingsVersion。' },
          changes: {
            type: 'object',
            additionalProperties: false,
            description: '要更改的生成设置，至少一项；未给出的字段保持原值。模型和 LoRA 名必须来自 settings.generation.available；loras 是完整有序数组，最多 4 项，空数组清空。',
            properties: {
              steps: { type: 'integer', minimum: 1, maximum: 100 },
              cfg: { type: 'number', minimum: 0, maximum: 30 },
              sampler: { type: 'string' },
              scheduler: { type: 'string' },
              seedMode: { type: 'string', enum: ['fixed', 'random'] },
              seed: { type: 'integer', minimum: 0 },
              unet: { type: 'string', description: '必须来自 settings.generation.available.unet。' },
              clip: { type: 'string', description: '必须来自 settings.generation.available.clip。' },
              vae: { type: 'string', description: '必须来自 settings.generation.available.vae。' },
              loras: {
                type: 'array',
                maxItems: 4,
                description: '完整有序的 LoRA 列表，替换当前列表；每项强度必须在 0–2。',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['name', 'strength'],
                  properties: {
                    name: { type: 'string' },
                    strength: { type: 'number', minimum: 0, maximum: 2 },
                  },
                },
              },
            },
          },
        },
      },
      execFor('update_settings'),
    ),
    make(
      'moss_workbench_update_canvas',
      '仅按明确要求，在可读写工作台改比例或 MP，等比缩放画框和辅助线。先读 canvas；版本过期拒写。改后要操作画框须按新尺寸重读坐标。不自动生图。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['instanceId', 'expectedRevision'],
        properties: {
          instanceId: { type: 'string', description: '最近一次 moss_workbench_read 返回的当前工作台 instanceId。' },
          expectedRevision: { type: 'string', description: '最近一次 moss_workbench_read 返回的 revision；读取后画板被修改则拒绝。' },
          ratio: { type: 'string', description: '可选，画幅比例标签如 "2:3"；必须来自 canvas.availableRatios。' },
          megapixels: { type: 'number', minimum: 0.1, maximum: 16, description: '可选，目标百万像素（MP），与工作台界面一致；实际宽高由工作流网格 multiple 取整。' },
        },
      },
      execFor('update_canvas'),
    ),
    make(
      'moss_workbench_update_boxes',
      '可读写时增删或完整更新局部框。只动几何、整套换框或还改正文、设置用 moss_workbench_apply_patch。按同版原索引操作。非文字框填 desc、text 留空。可撤销，不生图。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['instanceId', 'expectedRevision', 'add', 'update', 'remove'],
        properties: {
          instanceId: { type: 'string', description: '当前工作台实例 ID。' },
          expectedRevision: { type: 'string', description: '最新画板 revision，非 submission.revision。' },
          add: {
            type: 'array', maxItems: 50,
            description: '追加新框，不带 index；无新增传 []。palette 最多 5 项。',
            items: {
              type: 'object', additionalProperties: false,
              required: ['kind', 'x', 'y', 'width', 'height', 'desc', 'text', 'rotation', 'palette'],
              properties: {
                kind: { type: 'string', enum: ['object', 'character', 'text'] },
                x: { type: 'integer', minimum: 0 }, y: { type: 'integer', minimum: 0 },
                width: { type: 'integer', minimum: 16 }, height: { type: 'integer', minimum: 16 },
                desc: { type: 'string' }, text: { type: 'string' }, rotation: { type: 'integer', minimum: -360, maximum: 360 },
                palette: { type: 'array', maxItems: 5, items: { type: 'string' } },
              },
            },
          },
          update: {
            type: 'array', maxItems: 50,
            description: '仅替换已有框，index 为原索引（从 1 起）；新增用 add。',
            items: {
              type: 'object', additionalProperties: false,
              required: ['index', 'kind', 'x', 'y', 'width', 'height', 'desc', 'text', 'rotation', 'palette'],
              properties: {
                index: { type: 'integer', minimum: 1 },
                kind: { type: 'string', enum: ['object', 'character', 'text'] },
                x: { type: 'integer', minimum: 0 }, y: { type: 'integer', minimum: 0 },
                width: { type: 'integer', minimum: 16 }, height: { type: 'integer', minimum: 16 },
                desc: { type: 'string' }, text: { type: 'string' }, rotation: { type: 'integer', minimum: -360, maximum: 360 },
                palette: { type: 'array', maxItems: 5, items: { type: 'string' } },
              },
            },
          },
          remove: { type: 'array', maxItems: 50, description: '按读取回执的 index（从 1 开始）删除；没有删除传 []。', items: { type: 'integer', minimum: 1 } },
        },
      },
      execFor('update_boxes'),
    ),
    make(
      'moss_workbench_generate',
      '用户明确要求且允许 Agent 生图时，用 read 或 verified 的最新 revision 提交一次。原样重抽优先 generate_current。随机种子看 resolvedSeed。不确定复用原 requestId；运行中按 generation.id 查。done 后 read_image(generation.output.imagePath) 验图；仅 workspace.reusable=true 可沿用 workspace.revision，否则重读。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['requestId'],
        properties: {
          mode: { type: 'string', enum: ['revision', 'current'], description: '默认 revision 要求 instanceId 和 expectedRevision；current 仅原样再抽，禁传 expectedRevision。' },
          instanceId: { type: 'string' },
          requestId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$', description: '新任务才换幂等键。' },
          expectedRevision: { type: 'string' },
          waitMs: WAIT_SCHEMA,
        },
      },
      execFor('generate'),
    ),
    make(
      'moss_workbench_generate_current',
      '仅用户明确要求原样重抽且允许 Agent 生图时用；刚修改用 generate。不确定复用原 requestId，超时查同一任务。done 后 read_image 验图；仅 workspace.reusable=true 可沿用 workspace.revision。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['requestId', 'waitMs'],
        properties: {
          requestId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$', description: '本次原样生成的新幂等键（8–128 位）；结果不确定重试必须复用同一个值。' },
          waitMs: WAIT_SCHEMA,
        },
      },
      (args, exec) => execFor('generate')({ mode: 'current', requestId: args.requestId, waitMs: args.waitMs }, exec),
    ),
    make(
      'moss_workbench_generation_status',
      '需允许 Agent 生图。按原 instanceId 与 generation.id 等待；断线或超时不重发。done 后 read_image(generation.output.imagePath) 验图，output.path 为落盘路径。仅 workspace.reusable=true 可沿用 workspace.revision。full 含计时。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['instanceId', 'generationId'],
        properties: {
          instanceId: { type: 'string', description: 'moss_workbench_generate 使用的工作台 instanceId。' },
          generationId: { type: 'string', pattern: '^gen-[A-Za-z0-9._-]{6,100}$', description: 'moss_workbench_generate 返回的 generationId。' },
          waitMs: WAIT_SCHEMA,
        },
      },
      generationStatusHandler,
    ),
    make(
      'moss_workbench_cancel_generation',
      '仅用户要求停止且允许 Agent 生图时，取消指定队列任务或中断运行；不会删除成图。不确定时先查原任务状态。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['instanceId', 'generationId'],
        properties: {
          instanceId: { type: 'string', description: 'moss_workbench_generate 使用的工作台 instanceId。' },
          generationId: { type: 'string', pattern: '^gen-[A-Za-z0-9._-]{6,100}$', description: '要取消的 generationId。' },
        },
      },
      execFor('cancel_generation'),
    ),
  ]
  const props = name => definitions.find(tool => tool.name === 'moss_workbench_' + name).parameters.properties
  const { instanceId, expectedRevision, add, update, remove } = props('update_boxes')
  definitions.push(make(
    'moss_workbench_apply_patch',
    '可读写：移框、整套换框或混改。正文和种子同批传 edits、settingsVersion、settings。空操作 []。LoRA、画布另改。冲突全拒，一次撤销，不生图。repairId 用 moss_workbench_repair_patch；verified 后用新 revision。',
    {
      type: 'object', additionalProperties: false, required: ['instanceId', 'expectedRevision'],
      properties: {
        instanceId, expectedRevision, edits: { ...props('edit_prompt').edits, minItems: 0 }, add, update, remove,
        geometry: { type: 'array', maxItems: 50,
          description: '仅改几何：index 从 1 起，只填变化的绝对值，如 {"index":5,"y":230}。不重写描述，不与 update/remove 重号。',
          items: { type: 'object', additionalProperties: false, required: ['index'], minProperties: 2,
            properties: Object.fromEntries(['index', ...GEOMETRY_KEYS].map(k => [k, update.items.properties[k]])) } },
        boxesMode: { type: 'string', enum: ['patch', 'replace_all'], default: 'patch',
          description: '默认 patch 局部增删改。明确整套重做才用 replace_all，未列旧框将移除，add/update/geometry/remove 须空。' },
        boxes: { type: 'array', maxItems: 200, items: add.items,
          description: '整套替换：按最终顺序给出全部 1–200 框，不带 index；非文字框 text 留空。局部改传 []。' },
        settingsVersion: { type: 'string', description: '改全局设置才填 settings.generation.version 或可复用的 workspace.settingsVersion。' },
        settings: {
          type: 'array', maxItems: PATCH_SETTINGS.length,
          description: '只列改动，值用字符串，数字用十进制。随机转指定种子同传 seedMode=fixed 和 seed。候选看 full 的 available。同值记入 skipped。',
          items: { type: 'object', additionalProperties: false, required: ['key', 'value'], properties: {
            key: { type: 'string', enum: PATCH_SETTINGS }, value: { type: 'string' },
          } },
        },
      },
    },
    (args, exec) => merge(args, exec),
  ))
  const fixProps = {
    path: { type: 'string', description: '照抄 errors 中的 path。' },
    valueJson: { type: 'string', maxLength: 120002, description: '单字段 JSON 字符串，如 ["#112233"]、120 或 "文字"。' },
  }
  definitions.push(make(
    'moss_workbench_repair_patch',
    '只修本会话最新未提交合并请求的报错字段。沿用原版本，整批重验并写入，不生图。2 分钟内最多 5 次；失效或结果不明先重读。',
    {
      type: 'object', additionalProperties: false, required: ['repairId'],
      properties: {
        repairId: { type: 'string', description: '最新失败回执的 repairId。' }, ...fixProps,
        fixes: { type: 'array', maxItems: REPAIR_MAX_FIELDS, description: '多处一起修，顶层 path/valueJson 留空。单处可沿用顶层两项。',
          items: { type: 'object', required: ['path', 'valueJson'], additionalProperties: false, properties: fixProps } },
      },
    },
    repair,
  ))
  let count = 0
  for (const definition of definitions) {
    try {
      ctx.tools.register(definition)
      count++
    } catch (error) {
      console.error('[dsh-comfy-enhance] MOSS Agent 工具注册失败：' + definition.name, error)
    }
  }
  return count
}
