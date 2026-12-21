/**
 * Host half of the merged ComfyUI enhance bundle.
 *
 * The browser never talks to ComfyUI directly: the Web GUI may be opened from a
 * different machine (or over Tailscale), where 127.0.0.1 is the *viewer's*
 * loopback, not the engine's. This half proxies the ComfyUI HTTP API on the
 * harness origin so the sidebar sees the engine that actually runs the jobs.
 *
 * The bounding-box canvas routes live in `./canvas-host.js` and are mounted from
 * the same apply, under their own `/plugin/comfy-canvas` prefix.
 */

import { apply as applyCanvasHost, sanitizeSaveSubdir } from './canvas-host.js'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { readdir, stat, readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'

const DEFAULT_URL = 'http://127.0.0.1:8188'
const UPSTREAM_TIMEOUT_MS = 3000
const CACHE_MS = 700
const ALBUM_LIMIT = 24
const ALBUM_CACHE_MS = 2000
const PREFIX = '/plugin/comfy-status'

export const inject = ['webServer', 'llm', 'agentDefaultModel', 'tools']

/** Fetch JSON with a hard timeout; surfaces HTTP and network failures alike. */
async function getJSON(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`)
  return res.json()
}

async function isFile(path) {
  try {
    const info = await stat(path)
    return info.isFile()
  } catch {
    return false
  }
}

/**
 * Start the local ComfyUI (绘世 layout) with its bundled python.
 *
 * The 绘世 launcher is a GUI, so launching `python main.py` directly is the only
 * way to bring the server up from here. The configured dir may be the launcher
 * root (with a ComfyUI/ subfolder) or the folder that holds main.py.
 */
async function launchComfy(dir, baseUrl) {
  // Already up? Starting a second instance would only die on the busy port.
  try {
    const probe = await fetch(`${baseUrl}/system_stats`, { signal: AbortSignal.timeout(2500) })
    if (probe.ok) return { ok: true, message: 'ComfyUI 已经在运行' }
  } catch {
    // Not running: launch it below.
  }
  const candidates = []
  if (typeof dir === 'string' && dir.trim()) candidates.push(dir.trim())
  if (candidates.length === 0) {
    return { ok: false, error: '还没有设置 ComfyUI 安装目录：点「选择目录」或到插件设置里填写后再启动' }
  }
  let found = null
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate)
      if (!info.isDirectory()) continue
    } catch {
      continue
    }
    if (await isFile(join(candidate, 'main.py'))) {
      found = { root: dirname(candidate), comfyDir: candidate }
      break
    }
    const nested = join(candidate, 'ComfyUI')
    if (await isFile(join(nested, 'main.py'))) {
      found = { root: candidate, comfyDir: nested }
      break
    }
  }
  if (!found) {
    return { ok: false, error: '没有找到 ComfyUI，请在插件设置里填写安装路径（绘世安装根目录或含 main.py 的目录）' }
  }
  let python = null
  for (const candidate of [join(found.root, 'python', 'python.exe'), join(found.comfyDir, 'python', 'python.exe')]) {
    if (await isFile(candidate)) {
      python = candidate
      break
    }
  }
  if (!python) {
    return { ok: false, error: '没有找到 ComfyUI 自带的 python，请用绘世启动器手动启动' }
  }
  let port = '8188'
  try {
    port = new URL(baseUrl).port || '8188'
  } catch {
    // Keep the default port.
  }
  let child = null
  try {
    // Absolute main.py so sys.argv[0] lets the workflow-dir resolver find the install.
    child = spawn(python, [join(found.comfyDir, 'main.py'), '--listen', '127.0.0.1', '--port', port], {
      cwd: found.comfyDir,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
  } catch (error) {
    return { ok: false, error: '启动进程失败：' + String((error && error.message) || error) }
  }
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    if (stderr.length < 4000) stderr += String(chunk)
  })
  child.unref()
  // A fast exit means the launch failed (bad env, missing deps, busy port).
  await new Promise((resolve) => setTimeout(resolve, 2500))
  if (child.exitCode !== null && child.exitCode !== 0) {
    const detail = stderr.trim() ? '：' + stderr.trim().slice(0, 300) : ''
    return { ok: false, error: '启动失败（进程已退出）' + detail }
  }
  return { ok: true, message: '已请求启动 ComfyUI，请稍候刷新状态', dir: found.comfyDir }
}

/** Native folder picker (Windows WinForms) for the ComfyUI install dir. */
function pickDirectory() {
  return new Promise((resolve) => {
    let child = null
    try {
      child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-STA',
          '-Command',
          'Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = "选择 ComfyUI 安装目录"; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      )
    } catch {
      resolve('')
      return
    }
    let out = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Ignore.
      }
      resolve(out.trim())
    }, 180000)
    child.stdout.on('data', (chunk) => {
      out += String(chunk)
    })
    child.on('close', () => {
      clearTimeout(timer)
      resolve(out.trim())
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve('')
    })
  })
}

/** Run a console command and collect its stdout (bounded wait). */
function runCommand(command, args) {
  return new Promise((resolve) => {
    let output = ''
    let child = null
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      resolve('')
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Ignore.
      }
      resolve(output)
    }, 20000)
    child.stdout.on('data', (chunk) => {
      output += String(chunk)
    })
    child.on('close', () => {
      clearTimeout(timer)
      resolve(output)
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve('')
    })
  })
}

/** Stop the python process listening on the ComfyUI port (never a random one). */
async function stopComfy(baseUrl) {
  let port = '8188'
  try {
    port = new URL(baseUrl).port || '8188'
  } catch {
    // Keep the default port.
  }
  const netstat = await runCommand('netstat', ['-ano'])
  const pids = new Set()
  for (const line of netstat.split(/\r?\n/)) {
    if (!/LISTENING/i.test(line) || line.indexOf(':' + port) < 0) continue
    const parts = line.trim().split(/\s+/)
    const pid = parts[parts.length - 1]
    if (pid && /^\d+$/.test(pid) && pid !== '0') pids.add(pid)
  }
  if (pids.size === 0) return { ok: false, error: '没有找到监听端口 ' + port + ' 的进程' }
  const stopped = []
  for (const pid of pids) {
    const info = await runCommand('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'])
    if (!/python/i.test(info)) continue
    await runCommand('taskkill', ['/PID', pid, '/F'])
    stopped.push(pid)
  }
  if (stopped.length === 0) return { ok: false, error: '端口被非 python 进程占用，未停止（请手动关闭）' }
  return { ok: true, message: '已停止 ComfyUI（PID ' + stopped.join(', ') + '）' }
}

/** ComfyUI's own output directory, derived from the running instance's argv. */
async function resolveOutputDir(baseUrl) {
  const stats = await getJSON(`${baseUrl}/system_stats`)
  const argv = (stats && stats.system && stats.system.argv) || []
  const mainPy = argv.find((entry) => typeof entry === 'string' && /main\.py$/i.test(entry))
  if (!mainPy) throw new Error('cannot derive the ComfyUI root from system_stats.argv')
  return join(dirname(mainPy), 'output')
}

/** Text chunks of a PNG (ComfyUI stores the API prompt in `tEXt:prompt`). */
function readPngText(buffer) {
  const result = {}
  let offset = 8
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    if (type === 'tEXt') {
      const data = buffer.subarray(dataStart, dataStart + length)
      const separator = data.indexOf(0)
      if (separator > 0) {
        const key = data.toString('latin1', 0, separator)
        const value = data.toString('latin1', separator + 1)
        result[key] = value
      }
    } else if (type === 'IEND') {
      break
    }
    offset = dataStart + length + 4
  }
  return result
}

/** 像素尺寸直接读 IHDR：工作流里的 width/height 是「请求值」，不等于落盘尺寸。 */
function readPngSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null
  if (buffer.readUInt32BE(0) !== 0x89504e47) return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/** Summarized generation parameters of one output file, when it carries them. */
async function readOutputMetaFile(filePath) {
  const buffer = await readFile(filePath)
  const text = readPngText(buffer)
  const pixelSize = readPngSize(buffer)
  let prompt = null
  if (typeof text.prompt === 'string') {
    try {
      prompt = JSON.parse(text.prompt)
    } catch {
      prompt = null
    }
  }
  if (!prompt) return pixelSize ? { size: pixelSize } : null
  const summary = summarizeWorkflow(prompt)
  // 真实尺寸以 PNG 头为准；工作流里的 latent 尺寸只是请求值。
  if (pixelSize) summary.size = pixelSize
  return summary
}

async function readOutputMeta(dir, filename) {
  return readOutputMetaFile(join(dir, filename))
}

/** Pick the discrete accelerator, not an integrated part with a larger pool. */
function pickDevice(devices) {
  const list = Array.isArray(devices) ? devices : []
  const cuda = list.find((d) => d && d.type === 'cuda')
  if (cuda) return cuda
  return list.reduce(
    (best, d) => ((d && d.vram_total) || 0) > ((best && best.vram_total) || 0) ? d : best,
    list[0],
  )
}

/** Fold one history entry's messages into start/end timestamps and its outputs. */
function summarizeEntry(promptId, entry) {
  const messages = (entry && entry.status && entry.status.messages) || []
  const stamp = (name) => {
    const hit = messages.find((m) => Array.isArray(m) && m[0] === name)
    return hit && hit[1] ? hit[1].timestamp : undefined
  }
  const startedAt = stamp('execution_start')
  const endedAt = stamp('execution_success') ?? stamp('execution_error')
  const images = []
  const outputs = (entry && entry.outputs) || {}
  for (const node of Object.values(outputs)) {
    const list = (node && node.images) || []
    for (const img of list) {
      if (!img || !img.filename) continue
      images.push({
        filename: img.filename,
        subfolder: img.subfolder || '',
        type: img.type || 'output',
      })
    }
  }
  return {
    promptId,
    status: (entry && entry.status && entry.status.status_str) || 'unknown',
    completed: Boolean(entry && entry.status && entry.status.completed),
    startedAt: startedAt || 0,
    endedAt: endedAt || 0,
    durationMs: startedAt && endedAt ? Math.max(0, endedAt - startedAt) : 0,
    images,
  }
}

/** Newest completed-or-failed prompt in the history map. */
function latestHistory(history) {
  const entries = Object.entries(history || {}).map(([id, e]) => summarizeEntry(id, e))
  if (entries.length === 0) return null
  entries.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
  return entries[0]
}

async function buildSnapshot(baseUrl) {
  const [stats, queue, history] = await Promise.all([
    getJSON(`${baseUrl}/system_stats`),
    getJSON(`${baseUrl}/queue`),
    getJSON(`${baseUrl}/history?max_items=8`),
  ])

  const device = pickDevice(stats && stats.devices)
  const running = Array.isArray(queue && queue.queue_running) ? queue.queue_running : []
  const pending = Array.isArray(queue && queue.queue_pending) ? queue.queue_pending : []
  const system = (stats && stats.system) || {}

  return {
    up: true,
    url: baseUrl,
    at: Date.now(),
    version: system.comfyui_version || '',
    python: system.python_version || '',
    torch: system.pytorch_version || '',
    engine: {
      os: system.os || '',
      ramTotal: system.ram_total || 0,
      ramFree: system.ram_free || 0,
    },
    device: device
      ? {
          name: device.name || '',
          type: device.type || '',
          vramTotal: device.vram_total || 0,
          vramFree: device.vram_free || 0,
        }
      : null,
    queue: {
      running: running.length,
      pending: pending.length,
      runningIds: running.map((item) => (Array.isArray(item) ? String(item[1] || '') : '')).filter(Boolean),
      pendingIds: pending.map((item) => (Array.isArray(item) ? String(item[1] || '') : '')).filter(Boolean),
    },
    last: latestHistory(history),
  }
}

/** Model-file inputs, mapped to the role printed beside them in the album. */
const MODEL_INPUTS = {
  unet_name: 'UNET',
  ckpt_name: 'Checkpoint',
  clip_name: 'CLIP',
  vae_name: 'VAE',
  lora_name: 'LoRA',
  control_net_name: 'ControlNet',
  style_model_name: 'Style',
  model_name: 'Model',
}

/** Read a wiring reference such as `["4", 0]` down to its node id. */
function nodeRef(input) {
  if (!Array.isArray(input) || input.length === 0) return null
  const id = input[0]
  return typeof id === 'string' || typeof id === 'number' ? String(id) : null
}

/**
 * Input names that hold prompt text on the nodes that carry it.
 *
 * Concatenate/text nodes name their sides `string_a` / `string_b` (or
 * `text_g` / `text_l` on SDXL encoders), which is why a fixed `inputs.text`
 * lookup missed every wired prompt.
 */
const TEXT_INPUT_PATTERN = /^(text|string|prompt|value|wildcard_text|populated_text|text_[a-z]|string_[a-z])$/

/**
 * Read the text behind one encoder's inputs.
 *
 * A prompt is often wired instead of typed: `CLIPTextEncode.text` then holds a
 * reference like `["22", 0]` pointing at a `StringConcatenate`, whose own sides
 * may be references again. Following them is what turns the raw reference into
 * the sentence the user actually wrote.
 * @param nodes - the API prompt graph.
 * @param inputs - the encoder's inputs (or any node's).
 * @param depth - recursion guard for reference cycles.
 * @returns the joined text, or an empty string when nothing readable is wired.
 */
function textOfNodeInputs(nodes, inputs, depth = 0) {
  if (!inputs || typeof inputs !== 'object' || depth > 8) return ''
  // Concatenate nodes join their sides with their own `delimiter` widget; using
  // a space there would print the seam differently from what the encoder saw.
  const joiner = typeof inputs.delimiter === 'string' ? inputs.delimiter : ' '
  const parts = []
  for (const [key, value] of Object.entries(inputs)) {
    if (!TEXT_INPUT_PATTERN.test(key)) continue
    if (typeof value === 'string') {
      if (value.trim()) parts.push(value)
      continue
    }
    const id = nodeRef(value)
    const node = id !== null ? nodes[id] : undefined
    if (!node || !node.inputs) continue
    const text = textOfNodeInputs(nodes, node.inputs, depth + 1)
    if (text.trim()) parts.push(text)
  }
  return parts.join(joiner)
}

/**
 * Make one CLIPTextEncode `text` readable.
 *
 * Structured prompts (MOSS-Image writes JSON: `summary.caption` plus per-object
 * `items`/`bbox`) would be unreadable pasted raw, so the caption becomes the
 * body and the original string is kept for an explicit "raw JSON" disclosure.
 */
function readPromptText(raw) {
  if (typeof raw !== 'string') {
    if (raw == null) return null
    // An array here is a wiring reference that could not be followed; printing
    // it would show `["22",0]` where the prompt belongs.
    if (Array.isArray(raw)) return null
    const json = JSON.stringify(raw)
    return { text: json, structured: true, raw: json }
  }
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return { text: raw, structured: false, raw }
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object') {
      const caption = parsed.summary && typeof parsed.summary.caption === 'string'
        ? parsed.summary.caption.trim()
        : ''
      return { text: caption || raw, structured: true, raw }
    }
  } catch {
    // Text that merely begins with a brace stays plain text.
  }
  return { text: raw, structured: false, raw }
}

/** Pull models, sampler settings, both prompts and the sampling size out of one API prompt. */
export function summarizeWorkflow(nodes) {
  const models = []
  const seen = new Set()
  let samplerNode = null
  let latent = null
  let layout = null
  let resolution = null

  for (const [id, node] of Object.entries(nodes || {})) {
    if (!node || typeof node !== 'object') continue
    const inputs = node.inputs || {}
    for (const [key, role] of Object.entries(MODEL_INPUTS)) {
      const value = inputs[key]
      if (typeof value !== 'string' || value.length === 0) continue
      const marker = `${role}\u0000${value}`
      if (seen.has(marker)) continue
      seen.add(marker)
      const entry = { role, name: value }
      // LoRA strength is what makes a weight meaningful: 0.8 and 0.3 are
      // different pictures. Loaders use strength_model / strength_clip, and some
      // custom nodes a single strength.
      if (role === 'LoRA') {
        const modelStrength = typeof inputs.strength_model === 'number'
          ? inputs.strength_model
          : (typeof inputs.strength === 'number' ? inputs.strength : null)
        const clipStrength = typeof inputs.strength_clip === 'number' ? inputs.strength_clip : null
        if (modelStrength !== null) entry.strength = modelStrength
        if (clipStrength !== null && clipStrength !== modelStrength) entry.strengthClip = clipStrength
      }
      models.push(entry)
    }
    if (samplerNode === null && 'steps' in inputs && ('cfg' in inputs || 'sampler_name' in inputs)) {
      samplerNode = { id, inputs }
    }
    if (latent === null && typeof inputs.width === 'number' && typeof inputs.height === 'number') {
      latent = { width: inputs.width, height: inputs.height }
    }
    // The MOSS layout prompt carries the whole board (summary + boxes); the
    // resolution selector carries how the canvas was sized.
    if (layout === null && node.class_type === 'MOSSImageLayoutPrompt' && typeof inputs.text === 'string') {
      try {
        const parsed = JSON.parse(inputs.text)
        if (parsed && typeof parsed === 'object') layout = parsed
      } catch {
        // Not JSON: no board to import from this picture.
      }
    }
    if (resolution === null && node.class_type === 'ResolutionSelector') {
      resolution = {
        ratio: typeof inputs.ratio === 'string' ? inputs.ratio : null,
        megapixels: typeof inputs.megapixels === 'number' ? inputs.megapixels : null,
        multiple: typeof inputs.multiple === 'number' ? inputs.multiple : null,
      }
    }
  }

  const result = { models, sampler: null, positive: null, negative: null, size: latent, layout, resolution }
  if (samplerNode === null) return result

  const inputs = samplerNode.inputs
  result.sampler = {
    name: typeof inputs.sampler_name === 'string' ? inputs.sampler_name : '',
    scheduler: typeof inputs.scheduler === 'string' ? inputs.scheduler : '',
    steps: typeof inputs.steps === 'number' ? inputs.steps : null,
    cfg: typeof inputs.cfg === 'number' ? inputs.cfg : null,
    seed: typeof inputs.seed === 'number'
      ? inputs.seed
      : (typeof inputs.noise_seed === 'number' ? inputs.noise_seed : null),
    denoise: typeof inputs.denoise === 'number' ? inputs.denoise : null,
  }

  const readSide = (ref) => {
    const target = nodeRef(ref)
    const node = target !== null ? nodes[target] : undefined
    if (!node || !node.inputs) return null
    const text = textOfNodeInputs(nodes, node.inputs)
    return text ? readPromptText(text) : null
  }
  result.positive = readSide(inputs.positive)
  result.negative = readSide(inputs.negative)

  // Graphs may route conditioning through intermediary nodes; fall back to the
  // first two text encoders so the album never shows an empty prompt block.
  if (result.positive === null || result.negative === null) {
    const texts = []
    for (const node of Object.values(nodes || {})) {
      const nodeInputs = node && node.inputs
      if (!nodeInputs || !('text' in nodeInputs)) continue
      const text = textOfNodeInputs(nodes, { text: nodeInputs.text })
      if (text.trim()) texts.push(readPromptText(text))
    }
    if (result.positive === null && texts.length > 0) result.positive = texts[0]
    if (result.negative === null && texts.length > 1) result.negative = texts[1]
  }

  return result
}

/**
 * Resolve the sampler and the two text-encoder nodes in an API prompt graph.
 *
 * Regenerating edits text in place, so the node ids matter. Graphs that route
 * conditioning through intermediate nodes fall back to the first two text
 * encoders, matching what summarizeWorkflow reports.
 */
function resolvePromptNodes(nodes) {
  let samplerId = null
  for (const [id, node] of Object.entries(nodes || {})) {
    const inputs = node && node.inputs
    if (!inputs) continue
    if ('steps' in inputs && ('cfg' in inputs || 'sampler_name' in inputs)) {
      samplerId = id
      break
    }
  }
  const sampler = samplerId !== null ? nodes[samplerId] : null
  const textNodes = []
  for (const [id, node] of Object.entries(nodes || {})) {
    if (node && node.inputs && typeof node.inputs.text === 'string') textNodes.push(id)
  }
  const isText = (id) =>
    id !== null && id !== undefined && nodes[id] && nodes[id].inputs && typeof nodes[id].inputs.text === 'string'
  const positiveRef = sampler ? nodeRef(sampler.inputs.positive) : null
  const negativeRef = sampler ? nodeRef(sampler.inputs.negative) : null
  const positiveId = isText(positiveRef) ? positiveRef : (textNodes[0] || null)
  const negativeId = isText(negativeRef) ? negativeRef : (textNodes.find((id) => id !== positiveId) || null)
  return { samplerId, positiveId, negativeId }
}

/**
 * Re-submit one history prompt with edited prompts, optionally on a fresh seed.
 *
 * The graph is cloned before touching it: the history entry is shared with the
 * album cache, and mutating it would corrupt every later read of that record.
 */
async function regeneratePrompt(baseUrl, body) {
  const promptId = body && typeof body.promptId === 'string' ? body.promptId : ''
  if (!promptId) throw new Error('缺少 promptId')

  const res = await fetch(`${baseUrl}/history/${encodeURIComponent(promptId)}`, {
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`ComfyUI 返回 ${res.status}`)
  const history = await res.json()
  const entry = history && history[promptId]
  if (!entry) throw new Error('这条记录已不在 ComfyUI 历史里，可能被清理了')

  const source = Array.isArray(entry.prompt) ? entry.prompt[2] : entry.prompt
  if (!source || typeof source !== 'object') throw new Error('无法读取原始工作流')

  const graph = JSON.parse(JSON.stringify(source))
  const target = resolvePromptNodes(graph)
  if (!target.positiveId) throw new Error('这套工作流里找不到文本编码节点')

  if (typeof body.positive === 'string') graph[target.positiveId].inputs.text = body.positive
  if (typeof body.negative === 'string' && target.negativeId) graph[target.negativeId].inputs.text = body.negative

  if (target.samplerId !== null) {
    const inputs = graph[target.samplerId].inputs
    // Only write keys the node actually has: KSampler uses sampler_name/steps,
    // other sampler nodes may expose a different field set.
    const write = (key, value) => {
      if (key in inputs) inputs[key] = value
    }
    if (typeof body.sampler === 'string' && body.sampler) write('sampler_name', body.sampler)
    if (typeof body.scheduler === 'string' && body.scheduler) write('scheduler', body.scheduler)
    if (typeof body.steps === 'number' && Number.isFinite(body.steps)) {
      write('steps', Math.max(1, Math.round(body.steps)))
    }
    if (typeof body.cfg === 'number' && Number.isFinite(body.cfg)) write('cfg', body.cfg)
    if (body.seed === 'random') {
      const next = Math.floor(Math.random() * 1125899906842624)
      if ('seed' in inputs) inputs.seed = next
      else if ('noise_seed' in inputs) inputs.noise_seed = next
    }
  }

  const clientId = 'dsh-' + Math.random().toString(36).slice(2) + Date.now().toString(36)
  const submit = await fetch(`${baseUrl}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: graph, client_id: clientId }),
    signal: AbortSignal.timeout(15000),
  })
  const payload = await submit.json().catch(() => null)
  if (!submit.ok) {
    const detail = payload && payload.error
      ? (typeof payload.error === 'string' ? payload.error : JSON.stringify(payload.error))
      : `HTTP ${submit.status}`
    throw new Error('ComfyUI 拒绝了这个任务：' + detail)
  }
  return {
    ok: true,
    promptId: (payload && payload.prompt_id) || '',
    number: payload && payload.number,
  }
}

/**
 * The sampler and scheduler choices ComfyUI advertises for its KSampler node.
 *
 * Reading them from the engine instead of hardcoding means a custom node pack
 * (or a newer ComfyUI) never offers a value the server would reject.
 */
async function samplerOptions(baseUrl) {
  const info = await getJSON(`${baseUrl}/object_info/KSampler`)
  const required = (info && info.KSampler && info.KSampler.input && info.KSampler.input.required) || {}
  const list = (key) =>
    Array.isArray(required[key]) && Array.isArray(required[key][0]) ? required[key][0].map(String) : []
  return { samplers: list('sampler_name'), schedulers: list('scheduler') }
}

/** Read and parse a small JSON request body. */
function readJson(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 2000000) req.destroy()
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'))
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

/**
 * Stop one job: drop it from the pending queue, or interrupt the running one.
 *
 * /interrupt has no job argument — it stops whatever is executing — so it is
 * only called when the queue says the running job is the one being cancelled.
 */
async function cancelPrompt(baseUrl, body) {
  const promptId = body && typeof body.promptId === 'string' ? body.promptId : ''
  if (!promptId) throw new Error('缺少 promptId')

  const queue = await getJSON(`${baseUrl}/queue`)
  const ids = (list) =>
    (Array.isArray(list) ? list : [])
      .map((item) => (Array.isArray(item) ? String(item[1] || '') : ''))
      .filter(Boolean)
  const running = ids(queue && queue.queue_running)
  const pending = ids(queue && queue.queue_pending)

  const removed = []
  if (pending.indexOf(promptId) >= 0) {
    const res = await fetch(`${baseUrl}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delete: [promptId] }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`删除排队任务失败：HTTP ${res.status}`)
    removed.push('pending')
  }
  if (running.indexOf(promptId) >= 0) {
    const res = await fetch(`${baseUrl}/interrupt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`中断任务失败：HTTP ${res.status}`)
    removed.push('running')
  }
  return { ok: true, removed }
}

/** One history entry as an album card: its outputs plus everything the detail panel shows. */
function albumItem(promptId, entry) {
  const summary = summarizeEntry(promptId, entry)
  const nodes = Array.isArray(entry && entry.prompt) ? entry.prompt[2] : entry && entry.prompt
  const workflow = summarizeWorkflow(nodes)

  const images = []
  const outputs = (entry && entry.outputs) || {}
  for (const node of Object.values(outputs)) {
    for (const img of (node && node.images) || []) {
      if (!img || !img.filename) continue
      const meta = img.metadata || {}
      const subfolder = img.subfolder || ''
      const type = img.type || 'output'
      images.push({
        filename: img.filename,
        subfolder,
        type,
        width: typeof meta.width === 'number' ? meta.width : null,
        height: typeof meta.height === 'number' ? meta.height : null,
        url: `${PREFIX}/view?filename=${encodeURIComponent(img.filename)}`
          + `&subfolder=${encodeURIComponent(subfolder)}`
          + `&type=${encodeURIComponent(type)}`,
      })
    }
  }

  return { id: promptId, ...summary, images, meta: workflow }
}

/**
 * Collapse history entries whose image URL is identical. ComfyUI can retain
 * several prompt ids that point at the same output filename; keeping the first
 * (newest-first input) preserves metadata for the file actually on disk and
 * gives every gallery row a unique URL.
 */
export function dedupeAlbumItems(items) {
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || !Array.isArray(item.images)) continue
    const images = []
    for (const image of item.images) {
      const url = image && typeof image.url === 'string' ? image.url : ''
      if (!url || seen.has(url)) continue
      seen.add(url)
      images.push(image)
    }
    if (images.length > 0) out.push(Object.assign({}, item, { images }))
  }
  return out
}

/** Newest-first gallery of history entries that produced an image, plus whatever is running now. */
async function buildAlbum(baseUrl) {
  const [history, queue] = await Promise.all([
    getJSON(`${baseUrl}/history?max_items=${ALBUM_LIMIT}`),
    getJSON(`${baseUrl}/queue`).catch(() => null),
  ])

  const sorted = Object.entries(history || {})
    .map(([id, entry]) => albumItem(id, entry))
    .filter((item) => item.images.length > 0)
    .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
  const items = dedupeAlbumItems(sorted)

  // A running prompt is queued as [number, prompt_id, prompt, extra_data, outputs];
  // the same node graph the history carries, so the same extraction applies.
  const running = []
  for (const entry of Array.isArray(queue && queue.queue_running) ? queue.queue_running : []) {
    if (!Array.isArray(entry) || entry.length < 3) continue
    const promptId = String(entry[1] || '')
    running.push({
      id: promptId,
      promptId,
      startedAt: Number(entry[0]) || 0,
      meta: summarizeWorkflow(entry[2]),
    })
  }

  return { up: true, at: Date.now(), count: items.length, items, running }
}

/** Serve the proxy route and the aggregated snapshot. */
function createHandler(baseUrl) {
  let cache = { at: 0, value: null }
  let inflight = null

  async function snapshot() {
    const now = Date.now()
    if (cache.value && now - cache.at < CACHE_MS) return cache.value
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const value = await buildSnapshot(baseUrl)
        cache = { at: Date.now(), value }
        return value
      } catch (error) {
        const value = {
          up: false,
          url: baseUrl,
          at: Date.now(),
          error: String((error && error.message) || error),
          queue: { running: 0, pending: 0, runningIds: [], pendingIds: [] },
          device: null,
          last: null,
        }
        // Cache the failure briefly too: a wedged engine must not be hammered
        // once per browser poll.
        cache = { at: Date.now(), value }
        return value
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  let albumCache = { at: 0, value: null }
  let albumInflight = null

  let optionsCache = { at: 0, value: null }
  const OPTIONS_CACHE_MS = 300000

  async function options() {
    if (optionsCache.value && Date.now() - optionsCache.at < OPTIONS_CACHE_MS) return optionsCache.value
    const value = await samplerOptions(baseUrl)
    optionsCache = { at: Date.now(), value }
    return value
  }

  async function album() {
    if (albumCache.value && Date.now() - albumCache.at < ALBUM_CACHE_MS) return albumCache.value
    if (albumInflight) return albumInflight
    albumInflight = (async () => {
      try {
        const value = await buildAlbum(baseUrl)
        albumCache = { at: Date.now(), value }
        return value
      } catch (error) {
        const value = {
          up: false,
          at: Date.now(),
          error: String((error && error.message) || error),
          count: 0,
          items: [],
        }
        albumCache = { at: Date.now(), value }
        return value
      } finally {
        albumInflight = null
      }
    })()
    return albumInflight
  }

  /** Stream one ComfyUI output image through the harness origin. */
  async function proxyImage(req, res) {
    const query = new URL(req.url || '/', 'http://localhost').searchParams
    const filename = query.get('filename')
    if (!filename) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('filename is required')
      return
    }
    const target = new URL(`${baseUrl}/view`)
    // `preview` lets ComfyUI render a downscaled variant (webp) for grids; without
    // it the browser decodes the full-size PNG for every thumbnail.
    for (const key of ['filename', 'subfolder', 'type', 'preview']) {
      const value = query.get(key)
      if (value !== null) target.searchParams.set(key, value)
    }
    try {
      const upstream = await fetch(target, { signal: AbortSignal.timeout(20000) })
      if (!upstream.ok) {
        res.writeHead(upstream.status, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(`ComfyUI responded ${upstream.status}`)
        return
      }
      const body = Buffer.from(await upstream.arrayBuffer())
      res.writeHead(200, {
        'content-type': upstream.headers.get('content-type') || 'image/png',
        'content-length': String(body.length),
        // Output files are immutable once written, so the browser may hold them.
        'cache-control': 'private, max-age=600',
      })
      res.end(body)
    } catch (error) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(String((error && error.message) || error))
    }
  }

  // ---- live events ---------------------------------------------------------
  // One upstream WebSocket to ComfyUI, fanned out to browsers as SSE. The UI
  // needs prompt start/progress/done the moment ComfyUI reports them, which
  // polling can only approximate.
  const eventClients = new Set()
  let upstreamSocket = null
  let upstreamTimer = null

  let eventCount = 0
  let lastEventAt = 0
  let upstreamState = 'idle'
  const recentEvents = []

  const broadcastEvent = (payload) => {
    eventCount += 1
    lastEventAt = Date.now()
    if (recentEvents.length >= 8) recentEvents.shift()
    recentEvents.push({ type: (payload && payload.type) || '', at: lastEventAt })
    const frame = 'data: ' + JSON.stringify(payload) + '\n\n'
    for (const client of [...eventClients]) {
      try {
        client.write(frame)
      } catch {
        eventClients.delete(client)
      }
    }
  }

  const ensureUpstream = () => {
    if (upstreamSocket || eventClients.size === 0) return
    try {
      const wsUrl = baseUrl.replace(/^http/i, 'ws') + '/ws?clientId=dsh-comfy-canvas'
      upstreamState = 'connecting'
      const socket = new WebSocket(wsUrl)
      upstreamSocket = socket
      socket.onopen = () => {
        upstreamState = 'open'
      }
      socket.onmessage = (message) => {
        try {
          broadcastEvent(JSON.parse(message.data))
        } catch {
          // Binary preview frames are not JSON and are ignored.
        }
      }
      socket.onclose = () => {
        upstreamState = 'closed'
        upstreamSocket = null
        if (eventClients.size > 0) {
          upstreamTimer = setTimeout(() => {
            upstreamTimer = null
            ensureUpstream()
          }, 2000)
        }
      }
      socket.onerror = () => {
        upstreamState = 'error'
        try {
          socket.close()
        } catch {
          // Ignore close failures; onclose handles the retry.
        }
      }
    } catch {
      upstreamSocket = null
    }
  }

  let cachedOutputDir = null
  const outputDir = async () => {
    if (cachedOutputDir !== null) return cachedOutputDir
    cachedOutputDir = await resolveOutputDir(baseUrl)
    return cachedOutputDir
  }

  return async (req, res) => {
    let pathname = ''
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname
    } catch {
      pathname = ''
    }

    const send = (status, body) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(body))
    }

    if (pathname === `${PREFIX}/snapshot`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { ok: false, error: 'method not allowed' })
      const value = await snapshot()
      return send(200, value)
    }

    if (pathname === `${PREFIX}/album`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { ok: false, error: 'method not allowed' })
      const value = await album()
      return send(200, value)
    }

    if (pathname === `${PREFIX}/regenerate`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      const body = await readJson(req)
      try {
        const value = await regeneratePrompt(baseUrl, body)
        // The next album read must see the new job, not the cached list.
        albumCache = { at: 0, value: null }
        return send(200, value)
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    if (pathname === `${PREFIX}/cancel`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      const body = await readJson(req)
      try {
        const value = await cancelPrompt(baseUrl, body)
        albumCache = { at: 0, value: null }
        return send(200, value)
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    if (pathname === `${PREFIX}/sampler-options`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { ok: false, error: 'method not allowed' })
      try {
        return send(200, await options())
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    if (pathname === `${PREFIX}/view`) return proxyImage(req, res)

    // The engine's own output folder, so the workspace album can browse files
    // ComfyUI wrote directly instead of only what this plugin tracked.
    if (pathname === `${PREFIX}/outputs`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const query = new URL(req.url || '/', 'http://localhost').searchParams
        const requested = (query.get('dir') || '').trim()
        // sub=<名字>：列 ComfyUI 输出目录下的子文件夹（文生图的自定义保存位置）
        const subParam = sanitizeSaveSubdir(query.get('sub') || '')
        // 显式给了目录时完全不碰 ComfyUI：在线 API 的成果目录和引擎无关，
        // 引擎没起也该能看。只有没给目录时才去问 ComfyUI 的输出路径。
        let comfyOutput = ''
        if (!requested) {
          comfyOutput = await outputDir()
        }
        const dir = requested || (subParam ? join(comfyOutput, subParam) : comfyOutput)
        if (!dir) return send(503, { ok: false, error: 'ComfyUI 未运行，且没有指定目录' })
        // ComfyUI's own output folder can be served through /view (with webp
        // previews); any other folder is streamed as-is by /file.
        const isComfyOutput = Boolean(comfyOutput) && dir === comfyOutput
        // 列最近输出时连子目录一起看：文生图可以自定义保存到 output/<子目录>/，
        // 只扫根目录会漏掉这些新图（相册看起来就像坏了）。
        const collect = async (baseDir, subPrefix, depth) => {
          const out = []
          let entries = []
          try {
            entries = await readdir(baseDir, { withFileTypes: true })
          } catch {
            return out
          }
          for (const entry of entries) {
            const full = join(baseDir, entry.name)
            if (entry.isDirectory()) {
              if (depth > 0 && !entry.name.startsWith('.')) {
                const nested = await collect(full, subPrefix ? subPrefix + '/' + entry.name : entry.name, depth - 1)
                out.push(...nested)
              }
              continue
            }
            if (!/\.(png|jpe?g|webp|gif)$/i.test(entry.name)) continue
            let info = null
            try {
              info = await stat(full)
            } catch {
              continue
            }
            out.push({ name: entry.name, sub: subPrefix, path: full, mtime: info.mtimeMs })
          }
          return out
        }
        // 目录本身可能就在输出目录的子层里（?sub= 或 ?dir= 指向子目录）：
        // 起点前缀要带上这段相对路径，否则 /view 少了 subfolder 会 404。
        let baseSub = ''
        if (comfyOutput) {
          const relPath = relative(comfyOutput, dir)
          if (relPath && !relPath.startsWith('..') && !relPath.includes(':')) {
            baseSub = relPath.split(/[\\/]+/).filter(Boolean).join('/')
          }
        }
        const raw = await collect(dir, baseSub, isComfyOutput || baseSub ? 2 : 0)
        const files = raw.map((item) => {
          // ComfyUI 自己的输出目录（含子目录）走 /view，可拿它生成的 webp 预览；
          // 其它目录（在线 API 的成果目录等）按路径直读。
          const viaView = Boolean(comfyOutput) && item.path.startsWith(comfyOutput)
          const url = viaView
            ? `${PREFIX}/view?filename=${encodeURIComponent(item.name)}` +
              (item.sub ? '&subfolder=' + encodeURIComponent(item.sub) : '') +
              '&type=output'
            : `${PREFIX}/file?path=${encodeURIComponent(item.path)}`
          return {
            name: item.name,
            sub: item.sub,
            mtime: item.mtime,
            path: item.path,
            url,
            thumb: viaView ? url + '&preview=webp' : url,
          }
        })
        files.sort((left, right) => right.mtime - left.mtime)
        return send(200, { ok: true, dir, files: files.slice(0, 300) })
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    // Stream one image file (custom gallery folders; ComfyUI's own output uses /view).
    if (pathname === `${PREFIX}/file`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const query = new URL(req.url || '/', 'http://localhost').searchParams
        const filePath = (query.get('path') || '').trim()
        if (!filePath) throw new Error('path is required')
        const resolved = resolve(filePath)
        const ext = extname(resolved).toLowerCase()
        if (!['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) throw new Error('not an image')
        const buffer = await readFile(resolved)
        res.writeHead(200, {
          'content-type': ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/' + ext.slice(1),
          'content-length': String(buffer.length),
          'cache-control': 'private, max-age=60',
        })
        res.end(buffer)
      } catch (error) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(String((error && error.message) || error))
      }
      return
    }

    // Generation parameters embedded in one output PNG, for the workspace preview.
    if (pathname === `${PREFIX}/output-meta`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const query = new URL(req.url || '/', 'http://localhost').searchParams
        const pathParam = (query.get('path') || '').trim()
        if (pathParam) {
          const resolved = resolve(pathParam)
          if (extname(resolved).toLowerCase() !== '.png') throw new Error('not a png')
          return send(200, { ok: true, meta: await readOutputMetaFile(resolved) })
        }
        const filename = query.get('filename') || ''
        if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
          throw new Error('invalid filename')
        }
        const dir = await outputDir()
        // sub=<子目录>：文生图可以自定义保存位置，参数要从子目录里读
        const subParam = sanitizeSaveSubdir(query.get('sub') || '')
        const meta = await readOutputMeta(subParam ? join(dir, subParam) : dir, filename)
        return send(200, { ok: true, meta })
      } catch (error) {
        return send(404, { ok: false, error: String((error && error.message) || error) })
      }
    }

    // Live execution events as Server-Sent Events; the browser subscribes once
    // and gets started/progress/done without polling.
    if (pathname === `${PREFIX}/events`) {
      if (req.method !== 'GET') return send(405, { ok: false, error: 'method not allowed' })
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write('retry: 2000\n\n')
      // A hello frame proves the stream is flowing end to end.
      res.write('data: {"type":"hello","data":{}}\n\n')
      eventClients.add(res)
      ensureUpstream()
      const ping = setInterval(() => {
        try {
          res.write(': ping\n\n')
        } catch {
          // The client is gone; cleanup runs on close.
        }
      }, 25000)
      const cleanup = () => {
        clearInterval(ping)
        eventClients.delete(res)
        if (eventClients.size === 0 && upstreamSocket) {
          try {
            upstreamSocket.close()
          } catch {
            // Ignore.
          }
          upstreamSocket = null
        }
      }
      req.on('close', cleanup)
      req.on('error', cleanup)
      return
    }

    // Diagnostics for the live channel: how many browsers are attached and
    // whether the upstream ComfyUI socket is connected.
    if (pathname === `${PREFIX}/events-status`) {
      return send(200, {
        ok: true,
        clients: eventClients.size,
        upstream: upstreamState,
        events: eventCount,
        lastEventAt,
        recent: recentEvents,
      })
    }

    // In-page directory browser: one level at a time, with breadcrumbs + mkdir.
    if (pathname === `${PREFIX}/browse`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const query = new URL(req.url || '/', 'http://localhost').searchParams
        const requested = normalizeUserPath(query.get('path'))
        const home = homedir()
        const special = await specialDirectories()
        const drives = await listDrives()
        if (!requested) {
          return send(200, {
            ok: true,
            path: '',
            home,
            special,
            drives,
            caps: { mkdir: true, rename: true },
            entries: drives,
            crumbs: [],
            truncated: false,
          })
        }
        const asked = resolve(requested)
        let target = asked
        let listing = null
        let failure = null
        for (let depth = 0; depth < 40; depth += 1) {
          try {
            listing = await readDirectoryListing(target, MAX_BROWSE_ENTRIES)
            break
          } catch (error) {
            failure = error
            const missing = error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
            const parent = dirname(target)
            if (!missing || parent === target) break
            target = parent
          }
        }
        if (!listing) {
          return send(502, { ok: false, code: (failure && failure.code) || '', error: describeFsError(failure) })
        }
        return send(200, {
          ok: true,
          path: target,
          home,
          special,
          drives,
          caps: { mkdir: true, rename: true },
          redirected: target === asked ? null : { from: requested, to: target },
          entries: listing.entries,
          crumbs: crumbsOf(target),
          truncated: listing.truncated,
          total: listing.total,
        })
      } catch (error) {
        return send(502, { ok: false, code: (error && error.code) || '', error: describeFsError(error) })
      }
    }

    // Create one child folder of an existing parent (the in-page "new folder").
    if (pathname === `${PREFIX}/browse/mkdir`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = await readJson(req)
        const parentPath = normalizeUserPath(body && body.path)
        const name = String((body && body.name) || '').trim()
        if (!parentPath) return send(400, { ok: false, error: '没有指定父文件夹' })
        const invalid = validateChildName(name)
        if (invalid) return send(400, { ok: false, error: invalid })
        const created = join(resolve(parentPath), name)
        await mkdir(created)
        return send(200, { ok: true, path: created })
      } catch (error) {
        if (error && error.code === 'EEXIST') return send(409, { ok: false, error: '这个文件夹已经存在' })
        return send(502, { ok: false, code: (error && error.code) || '', error: describeFsError(error) })
      }
    }

    // Rename one child folder in place (same parent, single segment).
    if (pathname === `${PREFIX}/browse/rename`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = await readJson(req)
        const sourcePath = normalizeUserPath(body && body.path)
        const name = String((body && body.name) || '').trim()
        if (!sourcePath) return send(400, { ok: false, error: '没有指定要重命名的文件夹' })
        const invalid = validateChildName(name)
        if (invalid) return send(400, { ok: false, error: invalid })
        const source = resolve(sourcePath)
        const parent = dirname(source)
        if (parent === source) return send(400, { ok: false, error: '不能重命名驱动器根目录' })
        const info = await stat(source)
        if (!info.isDirectory()) return send(400, { ok: false, error: '只能重命名文件夹' })
        const destination = join(parent, name)
        if (destination === source) return send(200, { ok: true, path: source })
        await rename(source, destination)
        return send(200, { ok: true, path: destination, from: source })
      } catch (error) {
        if (error && error.code === 'EEXIST') return send(409, { ok: false, error: '这个名字已经被占用了' })
        if (error && (error.code === 'EPERM' || error.code === 'EBUSY')) {
          return send(409, { ok: false, error: '这个文件夹正被占用，改不了名' })
        }
        return send(502, { ok: false, code: (error && error.code) || '', error: describeFsError(error) })
      }
    }

    // Open the native folder picker so the install dir can be set without typing.
    if (pathname === `${PREFIX}/pick-dir`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const dir = await pickDirectory()
        if (!dir) return send(200, { ok: false, error: '没有选择目录' })
        return send(200, { ok: true, dir })
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    // Stop the running ComfyUI so it can be restarted with the right argv.
    if (pathname === `${PREFIX}/stop`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        return send(200, await stopComfy(baseUrl))
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    // Ask the host to start the local ComfyUI install.
    if (pathname === `${PREFIX}/launch`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = await readJson(req)
        const result = await launchComfy(body.dir, baseUrl)
        return send(200, result)
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    return send(404, { ok: false, error: 'not found' })
  }
}


const MAX_BROWSE_ENTRIES = 1000
const SYSTEM_DIR_NAMES = new Set(['System Volume Information', 'Config.Msi', 'Recovery', 'MSOCache'])

/** Explorer's "copy path" wraps the value in quotes; accept that and trailing separators. */
function normalizeUserPath(value) {
  let text = String(value || '').trim()
  if (!text) return ''
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith(String.fromCharCode(39)) && text.endsWith(String.fromCharCode(39)))) {
    text = text.slice(1, -1).trim()
  }
  if (text === '~') return homedir()
  if (text.startsWith('~' + sep)) return join(homedir(), text.slice(2))
  return text
}

/** One Chinese sentence per filesystem error instead of a raw scandir dump. */
function describeFsError(error) {
  const code = (error && error.code) || ''
  if (code === 'ENOENT') return '这个路径不存在（盘符可能已断开，或文件夹被改名、删除）'
  if (code === 'EACCES' || code === 'EPERM') return '没有权限访问这个文件夹'
  if (code === 'ENOTDIR') return '这个路径不是文件夹'
  if (code === 'EBUSY' || code === 'ENODEV') return '这个设备正忙或未就绪'
  return String((error && error.message) || error)
}

/** One child-folder name: single segment, no separators, no reserved characters. */
function validateChildName(name) {
  if (!name) return '名称不能是空的'
  if (name === '.' || name === '..') return '名称不能是 . 或 ..'
  if (name.includes('/') || name.includes(sep)) return '名称里不能有路径分隔符'
  if (name.includes(':') || name.includes('*') || name.includes('?') || name.includes('"') || name.includes('<') || name.includes('>') || name.includes('|')) {
    return '名称里不能有 : * ? " < > | 这些字符'
  }
  if (name.length > 120) return '名称太长了'
  return ''
}

/** Root-to-target crumb chain; every crumb is a jump target. */
function crumbsOf(dir) {
  const chain = []
  let current = resolve(dir)
  for (let depth = 0; depth < 64; depth += 1) {
    const parent = dirname(current)
    if (parent === current) {
      chain.unshift({ name: current, path: current })
      break
    }
    let name = current.slice(parent.length)
    while (name && (name[0] === '/' || name[0] === sep)) name = name.slice(1)
    chain.unshift({ name, path: current })
    current = parent
  }
  return chain
}

/** stat that gives up quickly: a dead mapped drive must not freeze the root screen. */
async function statWithin(target, ms) {
  let timer = null
  const timeout = new Promise((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(null), ms)
  })
  const read = stat(target).catch(() => null)
  const value = await Promise.race([read, timeout])
  if (timer) clearTimeout(timer)
  return value
}

const driveCache = { at: 0, rows: [] }

async function listDrives() {
  if (driveCache.rows.length && Date.now() - driveCache.at < 30000) return driveCache.rows
  const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
  const found = await Promise.all(letters.map(async (letter) => {
    const target = letter + ':' + sep
    const info = await statWithin(target, 900)
    if (!info || !info.isDirectory()) return null
    return { name: letter + ':', path: target, hidden: false }
  }))
  const rows = found.filter(Boolean)
  driveCache.at = Date.now()
  driveCache.rows = rows
  return rows
}

/** Desktop/Downloads… only when they really exist (OneDrive moves them). */
async function specialDirectories() {
  const home = homedir()
  const candidates = [
    { id: 'home', name: '主目录', path: home },
    { id: 'desktop', name: '桌面', path: join(home, 'Desktop') },
    { id: 'downloads', name: '下载', path: join(home, 'Downloads') },
    { id: 'documents', name: '文档', path: join(home, 'Documents') },
    { id: 'pictures', name: '图片', path: join(home, 'Pictures') },
  ]
  const checked = await Promise.all(candidates.map(async (item) => {
    const info = await statWithin(item.path, 900)
    return info && info.isDirectory() ? item : null
  }))
  return checked.filter(Boolean)
}

/** One level of child directories: name-sorted, bounded, hidden flagged. */
async function readDirectoryListing(dir, limit) {
  const entries = await readdir(dir, { withFileTypes: true })
  const rows = []
  for (const entry of entries) {
    let isDirectory = entry.isDirectory()
    if (!isDirectory && entry.isSymbolicLink()) {
      const info = await statWithin(join(dir, entry.name), 900)
      isDirectory = Boolean(info && info.isDirectory())
    }
    if (!isDirectory) continue
    const name = entry.name
    rows.push({
      name,
      path: join(dir, name),
      hidden: name[0] === '.' || name[0] === '$' || SYSTEM_DIR_NAMES.has(name),
    })
  }
  rows.sort((left, right) => left.name.localeCompare(right.name, 'zh'))
  return {
    entries: rows.length > limit ? rows.slice(0, limit) : rows,
    truncated: rows.length > limit,
    total: rows.length,
  }
}

/** 漫画草稿文件：agent 通过 comic_import 写入，工作台轮询后自动载入。 */
function comicDraftPath() {
  return join(homedir(), '.dsh', 'comic', 'draft.json')
}

/**
 * 面向 agent 的接口：把拆镜结果直接交给工作台，不用记路径、不用手写文件。
 *
 * 用的是 ToolDefinition 的字面结构（name / description / parameters /
 * output / execute），不依赖 @deepseek-ai/dsh-tools —— 本插件装在用户目录下，
 * 解析不到那个包；字段形状与 defineTool 的输出一致。
 */
function registerComicTools(ctx) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') return

  const make = (name, description, parameters, execute) => ({
    name,
    description,
    parameters,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    execute,
  })

  try {
    ctx.tools.register(
      make(
        'comic_import',
        '把一份漫画文档设为「漫画工作台」的当前草稿。写入后会立刻生成本地草稿文件，已经打开的工作台在约 2.5 秒内自动载入，不需要用户手动导入。document 支持两种格式：工作台格式 {pages:[{panels:[{prompt, balloons}]}]}，或 MOSS 草案 {width, height, items:[{label, caption, bbox, text}]}。拆镜时请把台词放进 balloons（type: speech/thought/shout/whisper/box/caption/sfx/free），不要写进 prompt。',
        {
          type: 'object',
          additionalProperties: false,
          required: ['document'],
          properties: {
            document: {
              type: 'object',
              additionalProperties: true,
              description: '漫画文档 JSON（pages 或 items 二选一）',
            },
            note: { type: 'string', description: '给操作者看的备注（可选）' },
          },
        },
        async (args) => {
          const doc = args && args.document
          if (!doc || typeof doc !== 'object') throw new Error('document 必须是 JSON 对象')
          const hasShape =
            Array.isArray(doc.pages) || Array.isArray(doc.panels) || Array.isArray(doc.items)
          if (!hasShape) throw new Error('document 里找不到 pages / panels / items')
          const file = comicDraftPath()
          await mkdir(dirname(file), { recursive: true })
          await writeFile(file, JSON.stringify(doc, null, 2), 'utf8')
          const info = await stat(file)
          let panels = 0
          let pages = 1
          if (Array.isArray(doc.pages)) {
            pages = doc.pages.length
            panels = doc.pages.reduce((sum, pg) => sum + ((pg && Array.isArray(pg.panels)) ? pg.panels.length : 0), 0)
          } else if (Array.isArray(doc.items)) {
            panels = doc.items.filter((it) => it && it.label !== 'text').length
          } else if (Array.isArray(doc.panels)) {
            panels = doc.panels.length
          }
          return {
            ok: true,
            path: file,
            pages,
            panels,
            note: (args && args.note) || '',
            mtimeMs: info.mtimeMs,
            hint: '工作台若已打开，约 2.5 秒后自动载入；未打开则下次打开时载入。',
          }
        },
      ),
    )

    ctx.tools.register(
      make(
        'comic_status',
        '查看漫画工作台当前草稿的状态：是否存在、多少页多少格、每格的提示词摘要与气泡数。用于在改写前先了解现状。',
        { type: 'object', additionalProperties: false, properties: {} },
        async () => {
          const draftFile = comicDraftPath()
          const liveFile = join(homedir(), '.dsh', 'comic', 'state.json')
          let file = liveFile
          let source = 'live'
          let text = ''
          let mtimeMs = 0
          try {
            text = await readFile(liveFile, 'utf8')
            mtimeMs = (await stat(liveFile)).mtimeMs
          } catch {
            file = draftFile
            source = 'draft'
            try {
              text = await readFile(draftFile, 'utf8')
              mtimeMs = (await stat(draftFile)).mtimeMs
            } catch {
              return { ok: true, exists: false, path: draftFile, livePath: liveFile }
            }
          }
          let doc = null
          try {
            doc = JSON.parse(text)
          } catch {
            return { ok: false, exists: true, path: file, error: '草稿文件不是合法 JSON' }
          }
          const panels = []
          if (Array.isArray(doc.pages)) {
            doc.pages.forEach((pg, pi) => {
              ;(pg && Array.isArray(pg.panels) ? pg.panels : []).forEach((p, i) => {
                panels.push({
                  page: pi + 1,
                  index: i + 1,
                  prompt: String((p && p.prompt) || '').slice(0, 80),
                  balloons: Array.isArray(p && p.balloons) ? p.balloons.length : 0,
                  poly: Array.isArray(p && p.poly)
                    ? p.poly.map((v) => ({ x: Math.round(Number(v.x) * 100) / 100, y: Math.round(Number(v.y) * 100) / 100 }))
                    : [],
                })
              })
            })
          } else if (Array.isArray(doc.items)) {
            doc.items.forEach((it, i) => {
              panels.push({
                index: i + 1,
                label: it && it.label,
                prompt: String((it && it.caption) || '').slice(0, 80),
                text: it && it.text ? String(it.text) : '',
              })
            })
          }
          return {
            ok: true,
            exists: true,
            path: file,
            source,
            mtimeMs,
            panels,
            summary:
              doc && doc.summary
                ? (typeof doc.summary === 'string' ? doc.summary : String(doc.summary.caption || '')).slice(0, 200)
                : '',
          }
        },
      ),
    )

    ctx.tools.register(
      make(
        'comic_fill',
        '按当前画板的既有分格回填内容：只改提示词与气泡，几何一律不动。先调用 comic_status 拿到 page/index，再提交 updates。写入后工作台约 2.5 秒自动载入（原分格保留）。',
        {
          type: 'object',
          additionalProperties: false,
          required: [],
          properties: {
            summary: {
              type: 'string',
              description: '整页描述 / 画风（会写进 MOSS layout 的 summary.caption）',
            },
            updates: {
              type: 'array',
              description: '要改的格子列表，page/index 均为 1 起算',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  page: { type: 'integer', description: '第几页，默认 1' },
                  index: { type: 'integer', description: '第几格（阅读顺序外的数组序号，与 comic_status 的 index 一致）' },
                  prompt: { type: 'string', description: '新的画面描述' },
                  balloons: { type: 'array', description: '整组替换的气泡；type 取 speech/thought/shout/whisper/box/caption/sfx/free' },
                },
              },
            },
          },
        },
        async (args) => {
          const live = join(homedir(), '.dsh', 'comic', 'state.json')
          let text = ''
          try {
            text = await readFile(live, 'utf8')
          } catch {
            throw new Error('还没有实时画板状态：先在工作台里摆好分格并保存一次')
          }
          const doc = JSON.parse(text)
          if (!Array.isArray(doc.pages)) throw new Error('实时状态不是工作台格式（没有 pages）')
          if (args && typeof args.summary === 'string') doc.summary = args.summary
          const updates = Array.isArray(args && args.updates) ? args.updates : []
          if (!updates.length && !(args && typeof args.summary === 'string')) {
            throw new Error('updates 为空，且没有给 summary')
          }
          let changed = 0
          updates.forEach((u) => {
            const pageIdx = Math.max(1, Number(u && u.page) || 1) - 1
            const panelIdx = Math.max(1, Number(u && u.index) || 0) - 1
            const pg = doc.pages[pageIdx]
            const panel = pg && Array.isArray(pg.panels) ? pg.panels[panelIdx] : null
            if (!panel) return
            if (typeof u.prompt === 'string') panel.prompt = u.prompt
            if (Array.isArray(u.balloons)) {
              panel.balloons = u.balloons.map((b) => {
                const known = ['speech', 'thought', 'shout', 'whisper', 'box', 'caption', 'sfx', 'free']
                const type = b && known.includes(b.type) ? b.type : 'speech'
                const size = {
                  speech: [0.34, 0.15], thought: [0.34, 0.16], shout: [0.34, 0.17], whisper: [0.34, 0.15],
                  box: [0.27, 0.24], caption: [0.24, 0.3], sfx: [0.5, 0.2], free: [0.5, 0.14],
                }[type]
                const poly = Array.isArray(panel.poly) ? panel.poly : []
                const xs = poly.map((v) => Number(v.x) || 0)
                const ys = poly.map((v) => Number(v.y) || 0)
                const bx = xs.length ? Math.min(...xs) : 10
                const by = ys.length ? Math.min(...ys) : 10
                const bw = xs.length ? Math.max(...xs) - bx : 80
                const bh = ys.length ? Math.max(...ys) - by : 100
                const n = panel.balloons ? panel.balloons.length : 0
                const w = Math.max(12, Math.min(64, bw * size[0]))
                const h = Math.max(8, Math.min(80, bh * size[1]))
                return {
                  id: 'b' + Math.random().toString(36).slice(2, 8),
                  type,
                  text: String((b && b.text) || ''),
                  x: Math.round((bx + bw * 0.06 + (n % 3) * 4) * 100) / 100,
                  y: Math.round((by + bh * 0.06 + (n % 2) * 6) * 100) / 100,
                  w: Math.round(w * 100) / 100,
                  h: Math.round(h * 100) / 100,
                  fontSize: type === 'sfx' ? 7.5 : 4.2,
                  vertical: type === 'caption' || type === 'box',
                  tailX: 0.72,
                  tailY: 10,
                }
              })
            }
            changed++
          })
          if (!changed && !(args && typeof args.summary === 'string')) {
            throw new Error('没有匹配到任何格子，检查 page/index')
          }
          const draft = comicDraftPath()
          await mkdir(dirname(draft), { recursive: true })
          await writeFile(draft, JSON.stringify(doc, null, 2), 'utf8')
          const info = await stat(draft)
          return {
            ok: true,
            changed,
            path: draft,
            mtimeMs: info.mtimeMs,
            hint: '工作台约 2.5 秒内自动载入，分格几何保持不变。',
          }
        },
      ),
    )
  } catch (error) {
    console.error('[dsh-comfy-enhance] 漫画工具注册失败：', error)
  }
}

export function apply(ctx, config = {}) {
  const configured = config && typeof config.comfyUrl === 'string' ? config.comfyUrl.trim() : ''
  const envUrl = typeof process !== 'undefined' && process.env ? process.env.DSH_COMFY_URL : ''
  const baseUrl = String(configured || envUrl || DEFAULT_URL).replace(/\/+$/, '')

  const handler = createHandler(baseUrl)

  ctx.effect(() =>
    ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler }),
  )

  // The canvas module ships in the same bundle and mounts its own routes. A
  // failure there must not take the status card's route with it, so it reports
  // instead of throwing out of this plugin's apply().
  try {
    applyCanvasHost(ctx, config)
  } catch (error) {
    console.error('[dsh-comfy-enhance] 画布路由挂载失败：', error)
  }

  // 漫画工具已移交「漫画模式」preset（presets/comic/comic-tools.mjs），全局不再注册。
}
