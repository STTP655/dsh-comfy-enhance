// Offline contract tests: exercise the shipped client executor and host registry.
// No live workbench, files, local preferences or ComfyUI jobs are touched.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createMossCollabBridge, registerMossAgentTools } from '../moss-collab.js'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
function section(start, end) {
  const i = source.indexOf(start), j = source.indexOf(end, i + start.length)
  assert(i >= 0 && j > i, 'Missing client fixture boundary: ' + start)
  return source.slice(i, j)
}
const executor = [
  section('    function appendPresetText(', '    function getMossCollabInstanceId('),
  section('    function collabRatioId(', '    function collabScaleCanvasLayout('),
  section('      function collabReadResult(', '      collabExecutorRef.current = collabExecuteCommand'),
  section('      function undoLastAgentChange()', '      useEffect(() => {'),
  '({collabExecuteCommand, undoLastAgentChange, collabWorkspaceRevision, refreshCollabText})',
].join('\n')

function registry(dispatch) {
  const tools = {}
  const count = registerMossAgentTools({ tools: { register(tool) {
    tools[tool.name.replace('moss_workbench_', '')] = tool
  } } }, { dispatch })
  assert.equal(count, 10)
  return tools
}
function render(tool, args, data) { return JSON.parse(tool.output.render(args, data)[0].text) }
const auth = { instanceId: 'desk', workflowFile: 'fixture', sessionId: 'workbench-shared', loadGeneration: 'load-1', access: 'write' }
const noop = () => {}
const box = { kind: 'object', desc: '花', text: '', x: 50, y: 120, width: 120, height: 110, rotation: 0, palette: [] }
const readArgs = { parts: ['canvas', 'prompt.summary', 'prompt.boxes', 'settings.generation'] }
function board() {
  const state = {
    instanceId: auth.instanceId, file: auth.workflowFile, loadGeneration: auth.loadGeneration,
    summary: '红色花朵与白色背景', negative: '噪点', mossPresetApplied: true, activePreset: { positive: '插画' },
    boxes: Array.from({ length: 12 }, (_, i) => ({ x: 10, y: 20 + i * 50, width: 90, height: 100, rotation: 0,
      metadata: { type: 'obj', text: '', desc: '第' + i + '朵花，精致的水彩笔触，带一层柔和的逆光。', palette: [] } })),
    size: { width: 1184, height: 1776 }, ratio: '2:3', ratioOptions: ['2:3 竖版', '1:1 方形'], megapixels: 2, multiple: 16,
    canvasModels: { unet: 'base', sampling: { steps: 30, sampler: 'euler', seedMode: 'fixed', seed: 1, cfg: 5 } },
  }
  let draft, prefs
  const latestRef = { current: state }, authRef = { current: { ...auth } }, undo = []
  const runtime = { access: 'write', latestRef, authRef, setNotice: noop, setFlash: noop }
  const context = {
    collabLatestRef: latestRef, collabAuthRef: authRef, collabUndoRef: { current: undo }, mossCollabRuntime: runtime,
    summaryFocusedRef: { current: false }, negativeFocusedRef: { current: false }, polishBusyRef: { current: false },
    editing: null, canvasModelsRef: {}, setSummary: noop, setNegative: noop, setBoxes: noop, setDirty: noop, setSelected: noop,
    setEditing: noop, setCanvasModels: noop, setStatus: noop, WORKSPACE_DRAFT_PREFIX: 'test', PREF_KEY: 'test',
    writeDraft: (_, d) => { draft = structuredClone(d); return true }, readDraft: () => draft,
    pluginPrefs: { set: (_, p) => { prefs = p; return true } },
    localStorage: { getItem: () => JSON.stringify({ workspaceCanvasModels: prefs }) },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, unet: ['base', 'new'], samplers: ['euler'], schedulers: ['simple'] }) }),
  }
  const api = runInNewContext(executor, context)
  api.refreshCollabText(state)
  state.revision = api.collabWorkspaceRevision(state)
  const calls = []
  const tools = registry(async (kind, args) => {
    calls.push(kind)
    const ack = await api.collabExecuteCommand({ ...auth, kind, args })
    if (!ack.ok) throw Object.assign(new Error(ack.error.message), { code: ack.error.code, toolError: true })
    return ack.result
  })
  const invoke = async (name, args) => render(tools[name], args, await tools[name].execute(args))
  return { tools, invoke, state, calls, context, undo, api }
}
async function prepare(b) {
  const r = await b.invoke('read', readArgs)
  return { instanceId: r.instanceId, expectedRevision: r.revision, settingsVersion: r['settings.generation'].version,
    edits: [{ field: 'summary', oldText: '红色', newText: '蓝色', expectedVersion: r['prompt.summary'].version }],
    add: [box], update: [{ ...box, index: 3 }], remove: [1], settings: [{ key: 'cfg', value: '4.5' }] }
}

test('one tool dispatch merges three operations, persists both stores and undoes together', async () => {
  const b = board(), initial = structuredClone(b.state), args = await prepare(b)
  const receipt = await b.invoke('apply_patch', args)
  assert.equal(receipt.verified, true, JSON.stringify(receipt))
  assert.deepEqual(receipt.persistence, { draftSaved: true, persisted: true })
  assert.deepEqual(b.calls, ['read', 'apply_patch'])
  assert.equal(receipt.generated, false)
  assert.deepEqual(receipt.changes, { cfg: 4.5 })
  assert.equal(b.state.boxes[1].metadata.desc, '花')
  assert.equal(b.state.boxes.length, 12)
  assert.equal(b.state.effectiveSummary, '蓝色花朵与白色背景, 插画')
  assert.equal(b.state.canvasModels.sampling.cfg, 4.5)
  assert.equal(b.state.revision, receipt.revision)
  assert.equal(b.undo.length, 1)
  assert.equal((await b.invoke('apply_patch', args)).error.code, 'STALE_REVISION')
  b.api.undoLastAgentChange()
  assert.deepEqual(structuredClone(b.state), initial)
})

for (const [code, change] of [
  ['STALE_FIELD', a => { a.edits[0].expectedVersion = 'wrong' }],
  ['STALE_SETTINGS', a => { a.settingsVersion = 'wrong' }],
  ['STALE_REVISION', a => { a.expectedRevision = 'wrong' }],
  ['INVALID_BOX', a => { a.remove = [3] }],
  ['BOX_OUT_OF_BOUNDS', a => { a.add[0] = { ...box, x: 1183 } }],
  ['INVALID_SETTING', a => { a.settings.push({ key: 'cfg', value: '9' }) }],
  ['INVALID_SETTING', a => { a.settings[0].value = ' ' }],
  ['INVALID_MODEL', a => { a.settings = [{ key: 'unet', value: 'unknown' }] }],
  ['SEED_RANDOM_MODE', a => { a.settings = [{ key: 'seedMode', value: 'random' }, { key: 'seed', value: '12' }] }],
  ['USER_EDITING', (_, c) => { c.summaryFocusedRef.current = true }],
  ['AI_BUSY', (_, c) => { c.polishBusyRef.current = true }],
  ['WRITE_NOT_AUTHORIZED', (_, c) => { c.collabAuthRef.current.access = 'read' }],
]) test('no partial write: ' + code, async () => {
  const b = board(), args = await prepare(b), initial = structuredClone(b.state)
  change(args, b.context)
  const receipt = await b.invoke('apply_patch', args)
  assert.equal(receipt.error?.code, code, JSON.stringify(receipt))
  assert.deepEqual(b.state, initial)
  assert.equal(b.undo.length, 0)
})

for (const code of ['STALE_REVISION', 'BINDING_CHANGED', 'WRITE_NOT_AUTHORIZED', 'USER_EDITING']) {
  test('guard after async model options fetch: ' + code, async () => {
    const b = board(), args = await prepare(b), fetch = b.context.fetch
    b.context.fetch = async () => {
      if (code === 'STALE_REVISION') b.state.summary = '用户的新内容'
      if (code === 'BINDING_CHANGED') b.context.collabAuthRef.current.workflowFile = 'other'
      if (code === 'WRITE_NOT_AUTHORIZED') b.context.mossCollabRuntime.access = 'read'
      if (code === 'USER_EDITING') b.state.boxEditing = true
      return fetch()
    }
    args.settings.push({ key: 'unet', value: 'new' })
    assert.equal((await b.invoke('apply_patch', args)).error.code, code)
    assert.equal(b.state.canvasModels.unet, 'base')
    assert.equal(b.state.boxes[2].x, 10)
    assert.equal(b.undo.length, 0)
  })
}
test('storage failure remains visible, undo refuses a later user edit', async () => {
  const b = board(), args = await prepare(b)
  b.context.writeDraft = () => false
  b.context.pluginPrefs.set = () => false
  const receipt = await b.invoke('apply_patch', args)
  assert(receipt.warning)
  assert.deepEqual(receipt.persistence, { draftSaved: false, persisted: false })
  b.state.summary = 'user'
  b.api.undoLastAgentChange()
  assert.equal(b.state.summary, 'user')
  assert.equal(b.state.canvasModels.sampling.cfg, 4.5)
})

test('compact selection preserves original indexes, full data and per-part freshness', async () => {
  const b = board(), args = { ...readArgs, boxIndices: [3, 99] }
  const first = await b.invoke('read', args)
  assert.deepEqual(first.missingBoxIndices, [99])
  assert.equal(first['prompt.boxes'].length, 1)
  assert.equal(first['prompt.boxes'][0].index, 3)
  assert.equal(first['prompt.boxes'][0].text, '')
  assert.equal(first['prompt.summary'].effectiveSuffix, ', 插画')
  args.known = Object.values(first.tags)
  const again = await b.invoke('read', args)
  assert.deepEqual(again.unchanged, readArgs.parts)
  assert(!('prompt.boxes' in again))
  b.state.boxes[2].metadata.desc = '新花'
  b.state.revision = b.api.collabWorkspaceRevision(b.state)
  const delta = await b.invoke('read', args)
  assert.equal(delta['prompt.boxes'][0].desc, '新花')
  assert.equal(delta.unchanged.length, 3)
  assert.equal((await b.invoke('read', { ...args, boxIndices: [] }))['prompt.boxes'].length, 12)
  const full = await b.invoke('read', { ...args, responseMode: 'full' })
  assert.equal(full['prompt.boxes'][0].text, '新花')
  assert.deepEqual(full['settings.generation'].available.unet, ['base', 'new'])
  assert.equal(full['prompt.summary'].effectiveText, b.state.effectiveSummary)
  b.state.loadGeneration = 'new-load'
  assert.equal((await b.invoke('read', args)).unchanged, undefined)
})

test('write receipts keep validation and do not replay all boxes or long prompts', async () => {
  const b = board(), args = await prepare(b)
  const prompt = await b.invoke('edit_prompt', { instanceId: 'desk', edits: args.edits })
  assert.equal(prompt.appliedEdits, 1)
  assert.equal(b.state.effectiveSummary, '蓝色花朵与白色背景, 插画')
  const write = { instanceId: 'desk', expectedRevision: prompt.revision, add: [box], update: [], remove: [] }
  const raw = await b.tools.update_boxes.execute(write)
  const compact = render(b.tools.update_boxes, write, raw)
  assert.equal(compact.verification.allPassed, true)
  assert.equal(compact.summary.afterCount, 13)
  assert(!('boxes' in compact))
  assert.equal(render(b.tools.update_boxes, { responseMode: 'full' }, raw).boxes.length, 13)
  const changed = await b.invoke('update_settings', { instanceId: 'desk', expectedVersion: args.settingsVersion, changes: { steps: 32 } })
  assert.deepEqual(changed.changes, { steps: 32 })
  assert(changed.persistence.persisted)
  assert.equal((await b.invoke('read', { ...readArgs, boxIndices: [-1] })).error.code, 'INVALID_ARGS')
  assert.equal((await b.invoke('read', { ...readArgs, known: ['not a tag'] })).error.code, 'INVALID_ARGS')
})

const generate = { instanceId: 'desk', expectedRevision: 'rev', requestId: 'request-1', waitMs: 120000 }
const generation = { instanceId: 'desk', id: 'gen-1234567', status: 'running', resolvedSeed: 0, reproducible: false }
test('long wait crosses 30s with one submission; output and seed survive projection', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  let submits = 0, checks = 0
  const tools = registry(async (kind, args) => {
    if (kind === 'generate') {
      submits++
      assert(!('waitMs' in args) && !('responseMode' in args))
      return { ok: true, generation }
    }
    assert.equal(kind, 'generation_status')
    assert.equal(args.generationId, generation.id)
    checks++
    if (Date.now() - 1000 < 85000) return { ok: true, generation }
    return { ok: true, generation: { ...generation, status: 'done', promptId: 'p', output: { path: 'image.png', filename: 'image.png', imagePath: 'cached.png' } } }
  })
  const pending = tools.generate.execute(generate)
  for (let ms = 0; ms < 86000; ms += 200) {
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(200)
  }
  const raw = await pending
  assert(raw.timingBreakdown.waitMs >= 85000 && raw.timingBreakdown.waitMs <= 86200)
  const receipt = render(tools.generate, generate, raw)
  assert.equal(receipt.generation.output.imagePath, 'cached.png')
  assert.equal(receipt.generation.resolvedSeed, 0)
  assert.equal(receipt.generation.reproducible, false)
  assert.equal(receipt.timingBreakdown, undefined)
  assert.equal(submits, 1)
  assert(checks > 30 && checks < 100)
  assert(tools.generate.timeoutMs > generate.waitMs)
})
test('timeout, immediate mode, invalid bounds and cancellation do not resubmit', async () => {
  let submits = 0
  const tools = registry(async (kind, args) => {
    if (kind === 'generate') { submits++; assert.equal(args.mode, 'current') }
    return { ok: true, generation }
  })
  const current = { requestId: 'current-1', waitMs: 2 }
  const timeout = await tools.generate_current.execute(current)
  assert.equal(timeout.waitTimedOut, true)
  assert.equal(timeout.generation.id, generation.id)
  const query = { instanceId: 'desk', generationId: generation.id, waitMs: 0 }
  assert.equal((await tools.generation_status.execute(query)).generation.id, generation.id)
  assert.equal((await tools.generate.execute({ ...generate, waitMs: 120001 })).error.code, 'INVALID_ARGS')
  const abort = new AbortController()
  const pending = tools.generation_status.execute({ ...query, waitMs: 120000 }, { signal: abort.signal })
  abort.abort()
  await assert.rejects(pending, { code: 'TOOL_CANCELLED' })
  assert.equal(submits, 1)
})
test('disconnect after recovery returns the original job, never retries generate', async () => {
  const calls = []
  const tools = registry(async kind => {
    calls.push(kind)
    if (kind === 'generate') return null
    if (kind === 'generation_lookup') return { ok: true, generation, idempotentReplay: true }
    throw Object.assign(new Error('offline'), { code: 'COLLAB_OFFLINE' })
  })
  const result = render(tools.generate, generate, await tools.generate.execute(generate))
  assert.equal(result.connectionLost, true)
  assert.equal(result.generation.id, generation.id)
  assert.equal(result.recoveredReceipt, true)
  assert.deepEqual(calls, ['generate', 'generation_lookup', 'generation_status'])
})
test('real bridge enforces write and generation privileges separately', async () => {
  const bridge = createMossCollabBridge()
  const args = await prepare(board())
  const tools = registry(bridge.dispatch)
  const beat = { ...auth, canRead: true, canWrite: false, canGenerate: false }
  bridge.poll(beat)
  assert.equal((await tools.apply_patch.execute(args)).error.code, 'WRITE_NOT_AUTHORIZED')
  assert.equal((await tools.generate.execute(generate)).error.code, 'GENERATION_NOT_AUTHORIZED')
  bridge.poll({ ...beat, canWrite: true })
  const pending = tools.apply_patch.execute(args)
  const { commands } = bridge.poll(beat)
  assert.equal(commands.length, 0)
  assert.equal((await pending).error.code, 'PERMISSION_REVOKED')
  bridge.dispose()
})

test('terminal states, failed cancellation and stage warnings stay visible', async () => {
  for (const status of ['error', 'cancelled', 'done']) {
    const calls = []
    const tools = registry(async kind => {
      calls.push(kind)
      return { ok: true, generation: { ...generation, status, message: '终态', stageUpdated: false, note: '舞台已切换' },
        alreadyTerminal: true, cancelled: false, note: '已结束' }
    })
    const receipt = render(tools.generate, generate, await tools.generate.execute(generate))
    assert.equal(receipt.generation.status, status)
    assert.equal(receipt.generation.note, '舞台已切换')
    assert.equal(receipt.generation.stageUpdated, false)
    const cancel = { instanceId: 'desk', generationId: generation.id }
    const result = render(tools.cancel_generation, cancel, await tools.cancel_generation.execute(cancel))
    assert.equal(result.cancelled, false)
    assert.equal(result.note, '已结束')
    assert.deepEqual(calls, ['generate', 'cancel_generation'])
  }
})

test('mixed patch and individual tools reach the same live state', async () => {
  const b = board(), c = board(), args = await prepare(b)
  const { instanceId, settingsVersion, edits, add, update, remove } = args
  args.settings.push({ key: 'unet', value: 'new' }, { key: 'seed', value: '0' })
  const full = await b.invoke('apply_patch', { ...args, responseMode: 'full' })
  assert.equal(full.verified, true)
  assert.equal(full.changes.seed, 0)
  const prompt = await c.invoke('edit_prompt', { instanceId, edits })
  const boxes = await c.invoke('update_boxes', { instanceId, expectedRevision: prompt.revision, add, update, remove })
  assert.equal(boxes.verified, true)
  const settings = await c.invoke('update_settings', { instanceId, expectedVersion: settingsVersion, changes: { cfg: 4.5, unet: 'new', seed: 0 } })
  assert.equal(settings.verified, true)
  assert.deepEqual(structuredClone(b.state), structuredClone(c.state))
})

test('tags do not conceal effective text divergence or reuse another slice; original data is intact', async () => {
  const b = board()
  const first = await b.invoke('read', { ...readArgs, boxIndices: [1] })
  b.state.effectiveSummary = '旧正文'
  const next = await b.invoke('read', { ...readArgs, boxIndices: [2], known: Object.values(first.tags) })
  assert.equal(next['prompt.summary'].effectiveText, '旧正文')
  assert.equal(next['prompt.boxes'][0].index, 2)
  const raw = await b.tools.read.execute(readArgs)
  const original = JSON.stringify(raw)
  const compact = b.tools.read.output.render(readArgs, raw)[0].text
  assert.equal(JSON.stringify(raw), original)
  assert(compact.length < 0.7 * JSON.stringify(raw, null, 2).length)
  const full = render(b.tools.read, { ...readArgs, responseMode: 'full' }, raw)
  assert.deepEqual(full, raw)
})
