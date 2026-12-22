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
  assert.equal(count, 11)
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
    // The host must never fetch /history or materialize images in these tests.
    if (ack.result.generation?.status === 'done') ack.result.generation.output = { filename: 'mock.png', imagePath: 'mock.png' }
    return ack.result
  })
  const invoke = async (name, args) => render(tools[name], args, await tools[name].execute(args))
  return { tools, invoke, state, calls, context, undo, api }
}
async function prepare(b) {
  const r = await b.invoke('read', readArgs)
  return { instanceId: r.instanceId, expectedRevision: r.revision, settingsVersion: r['settings.generation'].version,
    edits: [{ field: 'summary', oldText: '红色', newText: '蓝色', expectedVersion: r['prompt.summary'].version }],
    add: [structuredClone(box)], update: [{ ...box, index: 3 }], remove: [1], settings: [{ key: 'cfg', value: '4.5' }] }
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

test('known: partition names from a previous read do not cost another round trip', async () => {
  const b = withFrames(21), before = structuredClone(b.state)
  const args = { parts: ['prompt.geometry'], known: ['canvas', 'prompt.outline', 'settings.generation', 'stage'] }
  const first = await b.invoke('read', args)
  assert.deepEqual(b.calls, ['read'])
  assert.equal(first['prompt.geometry'].length, 21)
  assert.deepEqual(Object.keys(first.tags), ['prompt.geometry'])
  assert.equal(first.unchanged, undefined)
  assert.match(first.knownHint, /分区名/)
  assert(!('stage' in first || 'canvas' in first || 'prompt.boxes' in first))
  const next = await b.invoke('read', { ...args, known: [first.tags['prompt.geometry']] })
  assert.deepEqual(next.unchanged, ['prompt.geometry'])
  assert.equal(next.knownHint, undefined)
  assert.deepEqual(structuredClone(b.state), before)
  assert.equal(b.undo.length, 0)
})

test('known: only a matching value can suppress a section; names never expand parts or the slice', async () => {
  const b = board(), args = { parts: ['canvas', 'prompt.geometry'], boxIndices: [2] }
  const first = await b.invoke('read', args)
  const known = [first.tags.canvas, 'prompt.geometry', 'all']
  const delta = await b.invoke('read', { ...args, known })
  assert.deepEqual(delta.unchanged, ['canvas'])
  assert.deepEqual(delta['prompt.geometry'], first['prompt.geometry'])
  assert.deepEqual(delta.tags, first.tags)
  assert(!('prompt.summary' in delta || 'prompt.boxes' in delta || 'settings.generation' in delta))
  const full = await b.invoke('read', { ...args, responseMode: 'full', known })
  const normal = await b.invoke('read', { ...args, responseMode: 'full', known: [] })
  assert.deepEqual(full, { ...normal, capturedAt: full.capturedAt })
})

test('known: reject arbitrary strings, non-arrays and oversized lists before dispatch', async () => {
  const b = board()
  for (const known of ['canvas', { canvas: 'not-a-value' }, [null], [42], ['constructor'], ['canvas', 'typo'],
    ['A'.repeat(24)], ['a'.repeat(23)], Array(21).fill('canvas')]) {
    const bad = await b.invoke('read', { parts: ['canvas'], known })
    assert.equal(bad.error.code, 'INVALID_ARGS')
    assert.match(bad.error.message, /known/)
  }
  assert.deepEqual(b.calls, [])
})

test('known: hints are presentation-only and cannot request a stage, prompts or more settings', async () => {
  const dispatched = []
  const tools = registry(async (kind, clean) => {
    dispatched.push({ kind, clean })
    return { ok: true, parts: ['canvas'], canvas: { width: 1184 } }
  })
  const args = { parts: ['canvas'], known: ['stage', 'settings', 'prompt.summary'] }
  const raw = await tools.read.execute(args)
  assert.deepEqual(dispatched, [{ kind: 'read', clean: { parts: ['canvas'] } }])
  assert.equal(raw.knownHint, undefined)
  const compact = render(tools.read, args, raw)
  assert.equal(compact.canvas.width, 1184)
  assert.match(compact.knownHint, /tags/)
  assert.equal(raw.knownHint, undefined)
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
  assert.equal((await tools.generate.execute({ ...generate, waitMs: 180001 })).error.code, 'INVALID_ARGS')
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

test('tool descriptions route mixed edits to the unambiguous workbench tool', () => {
  const { tools } = board()
  for (const name of ['read', 'edit_prompt', 'update_boxes', 'update_settings']) {
    assert.match(tools[name].description, /moss_workbench_apply_patch/)
  }
  for (const name of ['apply_patch', 'edit_prompt']) {
    const { edits, expectedRevision } = tools[name].parameters.properties
    assert(expectedRevision)
    assert.deepEqual(edits.items.properties.operation.enum, ['replace', 'replace_all'])
    assert(!edits.items.required.includes('oldText'))
    assert(edits.items.required.includes('expectedVersion'))
  }
})

test('read hints distinguish new layouts from inherited ones; prompt plus seed uses the merge tool', () => {
  const { tools } = board(), { parts, known } = tools.read.parameters.properties
  assert.match(parts.description, /整套重排.*不读旧框/)
  assert.match(known.description, /首次.*\[\].*tags.*值.*分区名/)
  for (const name of ['edit_prompt', 'update_settings', 'apply_patch']) {
    assert.match(tools[name].description, /种子/)
  }
})

test('one compact read + one atomic patch: fresh layout, whole prompt and fixed seed from random', async () => {
  const b = withFrames(21)
  b.state.canvasModels.sampling.seedMode = 'random'
  b.state.revision = b.api.collabWorkspaceRevision(b.state)
  const before = structuredClone(b.state)
  const r = await b.invoke('read', { parts: ['canvas', 'prompt.outline', 'settings.generation'], known: [] })
  for (const part of ['prompt.geometry', 'prompt.boxes', 'stage', 'prompt.summary']) assert(!(part in r))
  const args = { instanceId: r.instanceId, expectedRevision: r.revision,
    edits: [{ field: 'summary', expectedVersion: r['prompt.outline'].summary.version, operation: 'replace_all', newText: '蓝色花园' }],
    boxesMode: 'replace_all', boxes: layout(15), settingsVersion: r['settings.generation'].version,
    settings: [{ key: 'seedMode', value: 'fixed' }, { key: 'seed', value: '123456' }] }
  const ack = await b.invoke('apply_patch', args)
  assert.equal(ack.verified, true, JSON.stringify(ack))
  assert.equal(ack.generated, false)
  assert.deepEqual(ack.persistence, { draftSaved: true, persisted: true })
  assert.equal(b.state.boxes.length, 15)
  assert.equal(b.state.summary, '蓝色花园')
  assert.equal(b.state.canvasModels.sampling.seedMode, 'fixed')
  assert.equal(b.state.canvasModels.sampling.seed, 123456)
  assert.deepEqual(b.calls, ['read', 'apply_patch'])
  assert.equal(b.undo.length, 1)
  b.api.undoLastAgentChange()
  assert.deepEqual(structuredClone(b.state), before)
})

async function rewrite(b, field = 'summary', newText = '水彩花园') {
  const r = await b.invoke('read', { parts: ['prompt.outline'] })
  return { instanceId: r.instanceId, expectedRevision: r.revision,
    edits: [{ field, expectedVersion: r['prompt.outline'][field].version, operation: 'replace_all', newText }] }
}

test('standalone whole-field rewrite from outline needs no old text, keeps preset, undo and privacy', async () => {
  const b = board(), before = structuredClone(b.state)
  const args = await rewrite(b)
  const full = await b.invoke('edit_prompt', { ...args, responseMode: 'full' })
  assert.equal(full.verified, true, JSON.stringify(full))
  assert.equal(full.appliedEdits, 1)
  assert.equal(full.persistence.draftSaved, true)
  assert(!JSON.stringify(full).includes(before.summary))
  assert.equal(b.state.negative, before.negative)
  assert.equal(b.state.effectiveSummary, '水彩花园, 插画')
  assert.equal(full.revision, b.state.revision)
  b.api.undoLastAgentChange()
  assert.deepEqual(structuredClone(b.state), before)
})

test('whole negative + local summary + boxes + global settings commit and undo once', async () => {
  const b = board(), before = structuredClone(b.state)
  const args = await prepare(b), negative = await rewrite(b, 'negative', '模糊')
  args.edits.push({ ...negative.edits[0], oldText: '' })
  const result = await b.invoke('apply_patch', args)
  assert.equal(result.verified, true, JSON.stringify(result))
  assert.equal(result.appliedEdits, 2)
  assert.equal(result.generated, false)
  assert.deepEqual(result.persistence, { draftSaved: true, persisted: true })
  assert.equal(b.state.negative, '模糊')
  assert.equal(b.state.summary, '蓝色花朵与白色背景')
  assert.equal(b.state.canvasModels.sampling.cfg, 4.5)
  assert.equal(b.undo.length, 1)
  b.api.undoLastAgentChange()
  assert.deepEqual(structuredClone(b.state), before)
})

for (const [label, code, change] of [
  ['missing revision', 'INVALID_ARGS', a => { delete a.expectedRevision }],
  ['missing field version', 'INVALID_ARGS', a => { delete a.edits[0].expectedVersion }],
  ['stale board', 'STALE_REVISION', a => { a.expectedRevision = 'old' }],
  ['stale field', 'STALE_FIELD', a => { a.edits[0].expectedVersion = 'old' }],
  ['blank replacement', 'INVALID_ARGS', a => { a.edits[0].newText = '   ' }],
  ['same value', 'NO_CHANGE', (a, b) => { a.edits[0].newText = b.state.summary }],
  ['ambiguous old text', 'INVALID_ARGS', a => { a.edits[0].oldText = '花' }],
  ['implicit overwrite', 'INVALID_ARGS', a => { delete a.edits[0].operation }],
  ['unknown operation', 'INVALID_ARGS', a => { a.edits[0].operation = 'overwrite' }],
  ['mixed same field', 'EDIT_OVERLAP', a => { a.edits.unshift({ ...a.edits[0], operation: 'replace', oldText: '花' }) }],
  ['duplicate whole field', 'EDIT_OVERLAP', a => { a.edits.push(a.edits[0]) }],
  ['user focused', 'USER_EDITING', (_, b) => { b.context.summaryFocusedRef.current = true }],
  ['read only', 'WRITE_NOT_AUTHORIZED', (_, b) => { b.context.collabAuthRef.current.access = 'read' }],
]) test('whole rewrite fails closed in both tools: ' + label, async () => {
  for (const name of ['edit_prompt', 'apply_patch']) {
    const b = board(), before = structuredClone(b.state)
    const args = { ...(name === 'apply_patch' ? await prepare(b) : {}), ...await rewrite(b) }
    change(args, b)
    const result = await b.invoke(name, args)
    assert.equal(result.error?.code, code, name + ': ' + JSON.stringify(result))
    assert.deepEqual(b.state, before)
    assert.equal(b.undo.length, 0)
  }
})

test('whole rewrite after competing changes cannot use a still-valid field version', async () => {
  const b = board(), args = await rewrite(b)
  b.state.boxes[0].x += 10
  b.state.revision = b.api.collabWorkspaceRevision(b.state)
  assert.equal((await b.invoke('edit_prompt', args)).error.code, 'STALE_REVISION')
  assert.equal(b.undo.length, 0)
  b.state.negative = ''
  b.state.revision = b.api.collabWorkspaceRevision(b.state)
  assert((await b.invoke('edit_prompt', await rewrite(b, 'negative', '模糊'))).verified)
  b.api.undoLastAgentChange()
  assert.equal(b.state.negative, '')
})

// Use the shipped runtime, executor and host together. Only the transport,
// scheduler, layout builder and workbench UI/storage are fixtures.
const runtimeSource = [
  section('    function appendPresetText(', '    function getMossCollabInstanceId('),
  section('    const mossCollabRuntime = (() => {', '    const mossMirrorStore = (() => {'),
  'mossCollabRuntime',
].join('\n')
function generationBoard(seedMode = 'fixed') {
  const b = board(), c = b.context, sent = []
  c.collabAuthRef.current.allowGenerate = true
  b.state.canvasModels.sampling.seedMode = seedMode
  b.state.revision = b.api.collabWorkspaceRevision(b.state)
  let job = null
  const runtime = runInNewContext(runtimeSource, {
    getMossCollabInstanceId: () => auth.instanceId,
    pluginPrefs: { get: () => ({ mossAgentAccess: 'write', mossAgentAllowGenerate: true }), set: c.pluginPrefs.set },
    jobStore: { subscribe: noop, get: () => job, start: id => { job = { id, status: 'running' } } },
    buildMossLayout: () => ({}), describeError: String,
    fetch: async (url, options) => {
      assert.equal(url, '/plugin/comfy-canvas/generate')
      sent.push(JSON.parse(options.body))
      return { ok: true, json: async () => ({ ok: true, promptId: 'mock-' + sent.length }) }
    },
  })
  Object.assign(runtime, { file: auth.workflowFile, loadGeneration: auth.loadGeneration,
    authRef: c.collabAuthRef, latestRef: c.collabLatestRef })
  c.mossCollabRuntime = runtime
  const finish = (status = 'done') => {
    job = { id: job.id, status, imageUrl: 'mock:' + job.id }
    runtime.onTrackedJob(job)
  }
  return { ...b, runtime, sent, finish }
}
async function submit(b, mode = 'revision') {
  const args = { requestId: 'mock-req-1', waitMs: 0 }
  const name = mode === 'current' ? 'generate_current' : 'generate'
  if (mode === 'revision') Object.assign(args, { instanceId: auth.instanceId, expectedRevision: b.state.revision })
  const started = await b.invoke(name, args)
  assert.equal(started.generation?.status, 'running', JSON.stringify(started))
  assert.equal(started.workspace, undefined)
  const query = { instanceId: auth.instanceId, generationId: started.generation.id, waitMs: 0 }
  return { query, status: () => b.invoke('generation_status', query), replay: () => b.invoke(name, args) }
}
for (const seed of ['fixed', 'random']) for (const mode of ['current', 'revision']) {
  test('post-image version permits immediate mixed patch: ' + seed + '/' + mode, async () => {
    const b = generationBoard(seed), plan = await prepare(b), old = b.state.revision
    const { status, query, replay } = await submit(b, mode)
    assert.equal(b.sent[0].models.sampling.seed, b.state.canvasModels.sampling.seed)
    b.finish()
    const done = await status(), w = done.workspace
    assert.equal(done.generation.submission.revision, old)
    assert.equal(w.reusable, true, JSON.stringify(done))
    assert.equal(w.stageUpdated, true)
    assert.equal(w.revision, b.state.revision)
    assert.notEqual(w.revision, old)
    assert.equal(w.instanceId, auth.instanceId)
    assert.equal(JSON.stringify(done).includes(b.state.summary), false)
    assert.deepEqual((await b.invoke('generation_status', { ...query, responseMode: 'full' })).workspace, w)
    assert.deepEqual((await replay()).workspace, w)
    assert.equal((await b.invoke('apply_patch', plan)).error.code, 'STALE_REVISION')
    const result = await b.invoke('apply_patch', { ...plan, expectedRevision: w.revision, settingsVersion: w.settingsVersion })
    assert.equal(result.verified, true, JSON.stringify(result))
    const stale = await replay()
    assert.equal(stale.idempotentReplay, true)
    assert.equal(stale.workspace.reusable, false)
    assert.equal(stale.workspace.revision, undefined)
    assert.equal((await status()).workspace.reusable, false)
    assert.equal(b.sent.length, 1)
  })
}
for (const [reason, mutate] of [
  ['manual prompt', b => { b.state.summary = '用户改词' }],
  ['boxes', b => { b.state.boxes[0].x++ }],
  ['model', b => { b.state.canvasModels.sampling.steps++ }],
  ['reference', b => { b.state.referenceUrl = 'mock:user' }],
  ['editing', b => { b.state.boxEditing = true }],
  ['workflow', b => { b.runtime.file = 'another' }],
  ['reload', b => { b.state.loadGeneration = 'another' }],
  ['permission', b => { b.runtime.allowGenerate = false }],
  ['disconnect and rebind', b => { b.runtime.loopId++ }],
]) test('done does not overwrite a changed board: ' + reason, async () => {
  const b = generationBoard('random'), { status } = await submit(b)
  mutate(b)
  b.state.revision = b.api.collabWorkspaceRevision(b.state)
  const before = structuredClone(b.state)
  b.finish()
  b.runtime.allowGenerate = true
  const done = await status()
  assert.equal(done.generation.status, 'done')
  assert.equal(done.generation.stageUpdated, false)
  assert.equal(done.workspace.reusable, false)
  assert(done.workspace.reason)
  assert(!('revision' in done.workspace) && !('settingsVersion' in done.workspace))
  assert.deepEqual(structuredClone(b.state), before)
  assert.equal(b.sent.length, 1)
})

test('failed job never hands out a workspace revision', async () => {
  const b = generationBoard(), { status } = await submit(b)
  b.finish('error')
  const failed = await status()
  assert.equal(failed.generation.status, 'error')
  assert.equal(failed.workspace, undefined)
})

test('long wait, status, lookup and terminal cancellation agree without resubmitting', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const b = generationBoard('random')
  const args = { ...generate, expectedRevision: b.state.revision }
  const pending = b.invoke('generate', args)
  await new Promise(resolve => setImmediate(resolve))
  b.finish()
  t.mock.timers.tick(400)
  const result = await pending
  assert(result.workspace.reusable)
  assert.equal(result.workspace.revision, b.state.revision)
  assert.deepEqual(b.calls, ['generate', 'generation_status'])
  const lookup = async () => (await b.api.collabExecuteCommand({ ...auth, kind: 'generation_lookup', args })).result
  assert.equal((await lookup()).workspace.revision, result.workspace.revision)
  const cancel = { instanceId: args.instanceId, generationId: result.generation.id }
  const stopped = await b.invoke('cancel_generation', cancel)
  assert.equal(stopped.cancelled, false)
  assert.deepEqual(stopped.workspace, result.workspace)
  b.state.referenceUrl = 'mock:user'
  b.state.revision = b.api.collabWorkspaceRevision(b.state)
  assert.equal((await lookup()).workspace.reusable, false)
  assert.equal((await b.invoke('cancel_generation', cancel)).workspace.revision, undefined)
  assert.equal(b.sent.length, 1)
})

test('no edit or read pastes long original text when using outline and replace_all', async () => {
  const b = board()
  b.state.summary = '原始长文。'.repeat(1000)
  b.state.revision = b.api.collabWorkspaceRevision(b.state)
  const initial = b.state.summary
  const args = await rewrite(b)
  assert(JSON.stringify(args).length < 300)
  assert(!('oldText' in args.edits[0]))
  const result = await b.invoke('apply_patch', args)
  assert(result.verified)
  assert(!JSON.stringify(result).includes(initial))
  assert.equal(b.undo[0].before.summary, initial)
  b.api.undoLastAgentChange()
  assert.equal(b.state.summary, initial)
})

// The two long-retry cases use synthetic boxes, not saved user prompts.
function layout(count) {
  return Array.from({ length: count }, (_, i) => ({ ...box, x: i % 8 * 100, y: Math.floor(i / 8) * 50,
    kind: i === 0 ? 'character' : i === 1 ? 'text' : 'object', desc: '新布局-' + i,
    text: i === 1 ? '测试' : '', palette: ['#112233'], rotation: i % 90 }))
}
function withFrames(count) {
  const b = board()
  b.state.boxes = Array.from({ length: count }, (_, i) => ({ ...b.state.boxes[i % 12], localId: i }))
  b.state.guides = [{ x: 140 }]
  b.state.revision = b.api.collabWorkspaceRevision(b.state)
  return b
}
async function newCard(b) {
  const plan = await prepare(b)
  return { ...plan, ...await rewrite(b), add: [], update: [], remove: [], boxesMode: 'replace_all', boxes: layout(19) }
}

test('merge: unchanged seed mode must not reject a rewrite plus 13 updates and one addition', async () => {
  const b = withFrames(13), before = structuredClone(b.state), args = { ...await prepare(b), ...await rewrite(b) }
  let writes = 0
  b.context.pluginPrefs.set = b.context.setCanvasModels = () => { writes++ }
  args.settings = [{ key: 'seedMode', value: 'fixed' }]
  args.update = layout(13).map((item, i) => ({ ...item, index: i + 1 }))
  args.remove = []
  const ack = await b.invoke('apply_patch', args)
  assert.equal(ack.verified, true, JSON.stringify(ack))
  assert.equal(ack.boxCount, 14)
  assert.equal(b.state.summary, args.edits[0].newText)
  assert.deepEqual(ack.changed, [])
  assert.deepEqual(ack.skipped, ['seedMode'])
  assert.equal(ack.skipReason, 'unchanged')
  assert.equal(ack.settingsVersion, args.settingsVersion)
  assert.equal(ack.scope, undefined)
  assert.deepEqual(ack.persistence, { draftSaved: true })
  assert.equal(b.undo.length, 1)
  assert(!('canvasModels' in b.undo[0].before))
  b.api.undoLastAgentChange()
  assert.equal(writes, 0)
  assert.deepEqual(structuredClone(b.state), before)
})

test('replace layout: 15 to 19 frames, text and settings in one verified write and one undo', async () => {
  const b = withFrames(15), before = structuredClone(b.state), plan = await newCard(b)
  const ack = await b.invoke('apply_patch', plan)
  assert.equal(ack.verified, true, JSON.stringify(ack))
  assert.equal(ack.boxCount, 19)
  assert.equal(ack.summary.mode, 'replace_all')
  assert.equal(ack.summary.beforeCount, 15)
  assert.equal(ack.summary.afterCount, 19)
  assert.equal(ack.generated, false)
  assert.equal(b.state.summary, plan.edits[0].newText)
  assert.equal(b.state.canvasModels.sampling.cfg, 4.5)
  assert.deepEqual(ack.persistence, { draftSaved: true, persisted: true })
  assert.deepEqual(b.context.readDraft().boxes, structuredClone(b.state.boxes))
  assert.deepEqual(b.state.guides, before.guides)
  assert.equal(b.state.boxes[0].metadata.character, true)
  assert.equal(b.state.boxes[1].metadata.text, '测试')
  assert.equal(b.state.boxes[18].metadata.desc, '新布局-18')
  assert.equal(b.state.boxes[0].localId, undefined)
  assert(!JSON.stringify(ack).includes('新布局-'))
  assert.equal(b.calls.filter(k => k === 'apply_patch').length, 1)
  assert.equal(b.undo.length, 1)
  assert.equal((await b.invoke('apply_patch', plan)).error.code, 'STALE_REVISION')
  b.api.undoLastAgentChange()
  assert.deepEqual(structuredClone(b.state), before)
  assert.deepEqual(b.context.readDraft().boxes, before.boxes)
})

test('delta updates never interpret indexes 16–19 as additions to 15 frames', async () => {
  const b = withFrames(15), before = structuredClone(b.state), plan = await prepare(b)
  const update = layout(19).map((item, i) => ({ ...item, index: i + 1 }))
  const ack = await b.invoke('apply_patch', { ...plan, add: [], update, remove: [] })
  assert.equal(ack.error?.code, 'INVALID_BOX_INDEX')
  assert.deepEqual(b.state, before)
  assert.equal(b.undo.length, 0)
})

test('replacement is opt-in on the merged tool; delta contracts remain available', async () => {
  const b = board(), p = b.tools.apply_patch.parameters.properties
  assert.deepEqual(p.boxesMode.enum, ['patch', 'replace_all'])
  assert.equal(p.boxesMode.default, 'patch')
  assert.equal(p.boxes.maxItems, 200)
  assert.deepEqual(p.boxes.items, p.add.items)
  assert(!('index' in p.boxes.items.properties))
  const args = await prepare(b)
  assert.equal((await b.invoke('update_boxes', { ...args, boxesMode: 'replace_all', boxes: layout(2) })).error.code, 'INVALID_ARGS')
  const ack = await b.invoke('apply_patch', { ...args, boxesMode: 'patch', boxes: [] })
  assert(ack.verified)
  assert.deepEqual(ack.summary, { beforeCount: 12, added: 1, updated: 1, removed: 1, afterCount: 12 })
})

test('compare validated values, report only effective changes, and undo those once', async () => {
  const b = board(), before = structuredClone(b.state), a = await newCard(b)
  a.responseMode = 'full'
  a.settings = [
    { key: 'cfg', value: '5.00' }, { key: 'seedMode', value: 'fixed' }, { key: 'seed', value: '012' },
    { key: 'unet', value: ' base ' }, { key: 'sampler', value: ' euler ' }, { key: 'scheduler', value: 'simple' },
  ]
  const ack = await b.invoke('apply_patch', a)
  assert(ack.verified, JSON.stringify(ack))
  assert.deepEqual(ack.changed, ['seed', 'scheduler'])
  assert.deepEqual(ack.skipped, ['cfg', 'seedMode', 'unet', 'sampler'])
  assert.deepEqual(ack.changes, { seed: 12, scheduler: 'simple' })
  assert.equal(ack.persistence.persisted, true)
  assert.notEqual(ack.settingsVersion, a.settingsVersion)
  assert.equal(b.state.canvasModels.sampling.seed, 12)
  assert.equal(b.undo.length, 1)
  b.api.undoLastAgentChange()
  assert.deepEqual(structuredClone(b.state), before)
})

test('unchanged-only settings still reject without a write in either tool', async () => {
  const b = board(), { instanceId, expectedRevision, settingsVersion } = await prepare(b)
  const settings = [{ key: 'cfg', value: '5' }]
  const ack = await b.invoke('apply_patch', { instanceId, expectedRevision, settingsVersion, settings })
  const single = await b.invoke('update_settings', { instanceId, expectedVersion: settingsVersion, changes: { cfg: 5 } })
  for (const result of [ack, single]) assert.equal(result.error?.code, 'NO_CHANGE')
  assert.equal(b.state.revision, expectedRevision)
  assert.equal(b.context.readDraft(), undefined)
  assert.equal(b.undo.length, 0)
})

for (const [title, change, code = 'INVALID_ARGS'] of [
  ['missing mode', a => { delete a.boxesMode }],
  ['unknown mode', a => { a.boxesMode = 'replace' }],
  ['delta mode', a => { a.boxesMode = 'patch' }],
  ['absent list', a => { delete a.boxes }],
  ['empty list', a => { a.boxes = [] }],
  ['non-array list', a => { a.boxes = null }],
  ['201 frames', a => { a.boxes = layout(201) }],
  ['with add', a => { a.add = [box] }],
  ['with update', a => { a.update = [{ ...box, index: 1 }] }],
  ['with remove', a => { a.remove = [1] }],
  ['index on a new frame', a => { a.boxes[18].index = 1 }],
  ['invalid angle', a => { a.boxes[18].rotation = 361 }],
  ['invalid palette', a => { a.boxes[18].palette = ['a', 'b', 'c', 'd', 'e', 'f'] }],
  ['invalid text', a => { a.boxes[18].text = 'extra' }],
  ['last frame outside canvas', a => { a.boxes[18].y = 1775 }, 'BOX_OUT_OF_BOUNDS'],
  ['changed field', a => { a.edits[0].expectedVersion = 'old' }, 'STALE_FIELD'],
  ['version for unchanged setting still required', a => { a.settingsVersion = 'old' }, 'STALE_SETTINGS'],
  ['duplicate setting', a => { a.settings.push({ ...a.settings[0] }) }, 'INVALID_SETTING'],
  ['same seed in random mode', a => { a.settings = [{ key: 'seedMode', value: 'random' }, { key: 'seed', value: '1' }] }, 'SEED_RANDOM_MODE'],
  ['unavailable current model', (a, b) => {
    a.settings.push({ key: 'unet', value: 'base' })
    b.context.fetch = async () => ({ ok: true, json: async () => ({ ok: true, unet: [], samplers: [], schedulers: [] }) })
  }, 'INVALID_MODEL'],
  ['user editing frame', (_, b) => { b.state.boxEditing = true }, 'USER_EDITING'],
  ['access revoked during validation', (a, b) => {
    a.settings.push({ key: 'unet', value: 'base' })
    const fetch = b.context.fetch
    b.context.fetch = () => { b.context.collabAuthRef.current.access = 'read'; return fetch() }
  }, 'WRITE_NOT_AUTHORIZED'],
]) test('replacement rejected atomically: ' + title, async () => {
  const b = withFrames(15), a = await newCard(b)
  a.settings = [{ key: 'seedMode', value: 'fixed' }]
  change(a, b)
  const before = structuredClone(b.state)
  const ack = await b.invoke('apply_patch', a)
  assert.equal(ack.error?.code, code, JSON.stringify(ack))
  assert.deepEqual(b.state, before)
  assert.equal(b.context.readDraft(), undefined)
  assert.equal(b.context.canvasModelsRef.current, undefined)
  assert.equal(b.undo.length, 0)
})

test('browser independently rejects malformed whole-layout plans before touching text or preferences', async () => {
  const b = board(), before = structuredClone(b.state), { edits, instanceId, expectedRevision } = await prepare(b)
  for (const boxes of [{ replaceAll: [] }, { replaceAll: [box], add: [box] }, { replaceAll: [{ ...box, index: 1 }] },
    { replaceAll: layout(201) }, { replaceAll: [{ ...box, width: 5 }] }]) {
    const res = await b.api.collabExecuteCommand({ ...auth, kind: 'apply_patch', args: { instanceId, expectedRevision, edits, boxes } })
    assert.equal(res.error?.code, 'INVALID_BOX')
    assert.equal(b.undo.length, 0)
    assert.deepEqual(b.state, before)
  }
})

test('whole-layout only: 0 to 200 to 1, no accidental clear or stale undo', async () => {
  const b = withFrames(0), a = { instanceId: 'desk', expectedRevision: b.state.revision, boxesMode: 'replace_all', boxes: layout(200) }
  const add = await b.invoke('apply_patch', a)
  assert.equal(add.summary.afterCount, 200)
  a.expectedRevision = add.revision
  assert.equal((await b.invoke('apply_patch', a)).error.code, 'NO_CHANGE')
  b.context.writeDraft = () => false
  const shrink = await b.invoke('apply_patch', { ...a, boxes: layout(1) })
  assert(shrink.verified && shrink.warning)
  assert.equal(shrink.persistence.draftSaved, false)
  assert.equal(shrink.summary.beforeCount, 200)
  assert.equal(b.state.boxes.length, 1)
  b.state.boxes[0].metadata.desc = '手动修改'
  b.api.undoLastAgentChange()
  assert.equal(b.state.boxes.length, 1)
  assert.equal(b.state.boxes[0].metadata.desc, '手动修改')
})

test('reuse generation versions for replacement without another full board read', async () => {
  const b = generationBoard('random'), a = await newCard(b), { status } = await submit(b)
  b.finish()
  const { workspace } = await status()
  assert.equal(workspace.reusable, true)
  const reads = b.calls.filter(k => k === 'read').length
  const ack = await b.invoke('apply_patch', { ...a, expectedRevision: workspace.revision, settingsVersion: workspace.settingsVersion,
    settings: [{ key: 'seedMode', value: 'random' }] })
  assert(ack.verified && ack.persistence.draftSaved)
  assert.equal(ack.summary.afterCount, 19)
  assert.deepEqual(ack.skipped, ['seedMode'])
  assert.equal(b.calls.filter(k => k === 'read').length, reads)
  assert.equal(b.sent.length, 1)
})

// Reproduce the five large retries using only the observed parameter shapes.
for (const [label, group, extra, count] of [
  ['whole frame placeholder', 'boxes', { index: 0 }, 11],
  ['explicit palette marker', 'update', { palette_provided: true }, 3],
  ['empty annotation', 'boxes', { x_note: '' }, 1],
  ['addition placeholder', 'add', { index: 0 }, 2],
]) test('normalize merge: ' + label, async () => {
  const b = withFrames(19), before = structuredClone(b.state)
  const plan = group === 'boxes' ? await newCard(b) : await prepare(b)
  if (group === 'update') plan.remove = []
  plan[group] = layout(group === 'boxes' ? 19 : count).map((item, i) => ({ ...item,
    ...(group === 'update' ? { index: i + 1 } : {}), ...(i < count ? extra : {}) }))
  const original = structuredClone(plan)
  for (const item of plan[group]) Object.freeze(item)
  const ack = await b.invoke('apply_patch', Object.freeze(plan))
  assert.equal(ack.verified, true, JSON.stringify(ack))
  assert.deepEqual(ack.normalized.ignoredFields, { [Object.keys(extra)[0]]: count })
  assert.deepEqual(plan, original)
  assert.equal(b.calls.filter(k => k === 'apply_patch').length, 1)
  assert.equal(b.undo.length, 1)
  assert(ack.persistence.draftSaved)
  b.api.undoLastAgentChange()
  assert.deepEqual(structuredClone(b.state), before)
})

// Exercise the real bridge, including its heartbeat, command queue and ACK.
async function repairFixture(t) {
  const b = withFrames(26), before = structuredClone(b.state), plan = await prepare(b)
  plan.edits = (await rewrite(b, 'summary', '新正文'.repeat(1700))).edits
  plan.update = layout(8).map((item, i) => ({ ...item, index: i + 2 }))
  plan.remove = []
  plan.update[0].palette = ['a', 'b', 'c', 'd', 'e', 'f']
  const tools = {}, bridge = createMossCollabBridge(), exec = { agent: { id: 'session-one' } }
  t.after(() => bridge.dispose())
  registerMossAgentTools({ tools: { register(tool) { tools[tool.name.slice(15)] = tool } } }, bridge)
  const beat = { ...auth, canRead: true, canWrite: true, canGenerate: false }
  bridge.poll(beat)
  const call = async (name, args, identity = exec) => render(tools[name], args, await tools[name].execute(args, identity))
  const answer = async () => {
    const { commands } = bridge.poll(beat)
    assert.equal(commands.length, 1)
    assert.equal(commands[0].kind, 'apply_patch')
    assert.equal(commands[0].args.expectedRevision, plan.expectedRevision)
    const ack = await b.api.collabExecuteCommand(commands[0])
    bridge.poll({ ...beat, completed: [{ ...ack, id: commands[0].id }] })
  }
  const fix = receipt => ({ repairId: receipt.repairId, path: 'update[0].palette', valueJson: '["a","b","c","d","e"]' })
  return { b, before, plan, bridge, beat, exec, call, answer, fix }
}

test('repair merge: six colors are never truncated; correct only the palette then undo the whole batch', async t => {
  const { b, before, plan, bridge, beat, call, answer, fix } = await repairFixture(t)
  const failed = await call('apply_patch', plan)
  assert(failed.repairId, JSON.stringify(failed))
  assert.equal(failed.applied, false)
  assert.equal(failed.errors[0].path, 'update[0].palette')
  assert.equal(failed.errors[0].actual, 6)
  assert.equal(failed.errors[0].maximum, 5)
  assert(!JSON.stringify(failed).includes('新正文'))
  assert.deepEqual(bridge.poll(beat).commands, [])
  assert.deepEqual(b.state, before)
  assert.equal(b.undo.length, 0)
  const correction = fix(failed)
  assert(JSON.stringify(correction).length < 200)
  const pending = call('repair_patch', correction)
  await answer()
  const result = await pending
  assert(result.verified && result.persistence.persisted && result.persistence.draftSaved)
  assert.equal(result.generated, false)
  assert.equal(result.boxCount, 27)
  assert.equal(b.state.summary, plan.edits[0].newText)
  assert.deepEqual(structuredClone(b.state.boxes[1].metadata.palette), ['a','b','c','d','e'])
  assert.equal(b.undo.length, 1)
  b.api.undoLastAgentChange()
  assert.deepEqual(structuredClone(b.state), before)
  assert.equal((await call('repair_patch', correction)).error.code, 'REPAIR_UNAVAILABLE')
  assert.deepEqual(bridge.poll(beat).commands, [])
})

for (const [label, group, extra] of [
  ['nonzero replacement index', 'boxes', { index: 1 }],
  ['string placeholder', 'add', { index: '0' }],
  ['zero update target', 'update', { index: 0 }],
  ['annotation with content', 'update', { x_note: 'not empty' }],
  ['unknown field even if empty', 'add', { free_note: '' }],
  ['false palette marker', 'update', { palette_provided: false }],
  ['missing palette', 'update', { palette_provided: true, palette: undefined }],
  ['wrong type', 'update', { palette_provided: 'true' }],
]) test('strict box fields: ' + label, async t => {
  const { call, b, before, bridge, beat } = await repairFixture(t)
  const a = group === 'boxes' ? await newCard(b) : await prepare(b)
  Object.assign(a[group][0], extra)
  const rejected = await call('apply_patch', a)
  assert.equal(rejected.error?.code, 'INVALID_ARGS')
  assert.equal(rejected.repairId, undefined)
  assert.deepEqual(bridge.poll(beat).commands, [])
  assert.deepEqual(b.state, before)
})

test('repair cannot change identity, revision, index, unrelated fields or operation type', async t => {
  const { call, bridge, beat, plan, fix, answer } = await repairFixture(t)
  const failed = await call('apply_patch', plan), args = fix(failed)
  for (const extra of [{ instanceId: 'desk' }, { expectedRevision: 'other' }, { settings: [] },
    { path: 'update[0].index' }, { path: 'add[0].palette' }, { path: 'constructor.prototype' },
    { valueJson: '[],' }, { valueJson: '{}' }, { valueJson: 'null' }, { valueJson: '[{}]' }]) {
    assert.equal((await call('repair_patch', { ...args, ...extra })).error.code, 'INVALID_REPAIR')
  }
  for (const caller of [{ agent: { id: 'another-session' } }, {}, { agent: {} }]) {
    assert.equal((await call('repair_patch', args, caller)).error.code, 'REPAIR_UNAVAILABLE')
  }
  assert.deepEqual(bridge.poll(beat).commands, [])
  const first = call('repair_patch', args)
  const duplicate = await call('repair_patch', args)
  assert.equal(duplicate.error.code, 'REPAIR_UNAVAILABLE')
  await answer()
  assert((await first).verified)
})

test('next invalid field rotates the ID, preserves the original deadline, and validates all writes', async t => {
  const { call, plan, b, before, bridge, beat, answer, fix } = await repairFixture(t)
  plan.update[1].rotation = 361
  plan.add[0].index = 0
  const first = await call('apply_patch', plan)
  plan.edits[0].newText = 'later caller mutation'
  const second = await call('repair_patch', fix(first))
  assert.equal(second.errors[0].path, 'update[1].rotation')
  assert.notEqual(first.repairId, second.repairId)
  assert.equal(second.remaining, 4)
  assert.equal(second.expiresAt, first.expiresAt)
  assert.equal((await call('repair_patch', fix(first))).error.code, 'REPAIR_UNAVAILABLE')
  assert.deepEqual(bridge.poll(beat).commands, [])
  assert.deepEqual(b.state, before)
  const pending = call('repair_patch', { repairId: second.repairId, path: second.errors[0].path, valueJson: '-17', responseMode: 'full' })
  await answer()
  const ack = await pending
  assert.equal(ack.verified, true)
  assert.deepEqual(ack.normalized.ignoredFields, { index: 1 })
  assert.equal(b.state.boxes[2].rotation, -17)
  assert.equal(b.state.summary, '新正文'.repeat(1700))
  assert.equal(b.undo.length, 1)
})

for (const [reason, change] of [
  ['write permission withdrawn', (s) => s.bridge.poll({ ...s.beat, canWrite: false })],
  ['workflow changed', (s) => s.bridge.poll({ ...s.beat, workflowFile: 'other' })],
  ['binding tag changed', (s) => s.bridge.poll({ ...s.beat, sessionId: 'other' })],
  ['workbench reloaded', (s) => s.bridge.poll({ ...s.beat, loadGeneration: 'next' })],
  ['unregistered', (s) => s.bridge.unregister(s.beat)],
  ['disposed', (s) => s.bridge.dispose()],
  ['disconnected', (s, t) => t.mock.timers.tick(5000)],
  ['expired while online', (s, t) => { for (let i = 0; i < 31; i++) { t.mock.timers.tick(4000); s.bridge.poll(s.beat) } }],
  ['superseded by another plan', async s => { await s.call('apply_patch', s.plan) }],
]) test('old repair cannot revive: ' + reason, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const s = await repairFixture(t), first = await s.call('apply_patch', s.plan)
  assert.equal(first.expiresAt, 121000)
  await change(s, t)
  s.bridge.poll(s.beat)
  const res = await s.call('repair_patch', s.fix(first))
  assert.equal(res.error?.code, 'REPAIR_UNAVAILABLE')
  assert.deepEqual(s.bridge.poll(s.beat).commands, [])
  assert.deepEqual(s.b.state, s.before)
  assert.equal(s.b.undo.length, 0)
})

for (const [code, change] of [
  ['STALE_REVISION', (b) => { b.state.summary = '用户的新正文'; b.state.revision = b.api.collabWorkspaceRevision(b.state) }],
  ['USER_EDITING', (b) => { b.state.boxEditing = true }],
  ['STALE_FIELD', (_, a) => { a.edits[0].expectedVersion = 'old' }],
  ['STALE_SETTINGS', (_, a) => { a.settingsVersion = 'old' }],
  ['BOX_OUT_OF_BOUNDS', (_, a) => { a.update[2].x = 1180 }],
  ['INVALID_BOX_INDEX', (_, a) => { a.update[1].index = 28 }],
]) test('corrected merge still checks: ' + code, async t => {
  const { call, b, plan, fix, answer } = await repairFixture(t)
  if (code !== 'STALE_REVISION' && code !== 'USER_EDITING') change(b, plan)
  const res = await call('apply_patch', plan)
  if (code === 'STALE_REVISION' || code === 'USER_EDITING') change(b)
  const before = structuredClone(b.state)
  const pending = call('repair_patch', fix(res))
  await answer()
  const ack = await pending
  assert.equal(ack.error?.code, code)
  assert(!ack.repairId)
  assert.deepEqual(b.state, before)
  assert.equal(b.undo.length, 0)
  assert.equal((await call('repair_patch', fix(res))).error.code, 'REPAIR_UNAVAILABLE')
})

test('no plan for unidentified, oversized, offline, unauthorized, or wrong-instance calls', async t => {
  const { plan, call, bridge, beat } = await repairFixture(t)
  assert(!(await call('apply_patch', plan, {})).repairId)
  assert(!(await call('apply_patch', { ...plan, instanceId: 'other' })).repairId)
  const big = structuredClone(plan)
  big.edits[0].newText = '大'.repeat(190000)
  assert(!(await call('apply_patch', big)).repairId)
  bridge.poll({ ...beat, canWrite: false })
  assert(!(await call('apply_patch', plan)).repairId)
  bridge.unregister(beat)
  assert(!(await call('apply_patch', plan)).repairId)
})

test('five unsuccessful corrections cannot extend the plan indefinitely', async t => {
  const { call, plan, fix, bridge, beat } = await repairFixture(t)
  let res = await call('apply_patch', plan)
  for (let i = 5; i > 0; i--) {
    assert.equal(res.remaining, i)
    res = await call('repair_patch', { ...fix(res), valueJson: '["a","b","c","d","e","f"]' })
  }
  assert.equal(res.applied, false)
  assert(!res.repairId)
  assert.deepEqual(bridge.poll(beat).commands, [])
})

test('lost ACK does not allow a second dispatch', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const { call, plan, fix, bridge, beat } = await repairFixture(t)
  const args = fix(await call('apply_patch', plan))
  const pending = call('repair_patch', args)
  assert.equal(bridge.poll(beat).commands.length, 1)
  t.mock.timers.tick(12001)
  assert.equal((await pending).error.code, 'RESULT_UNKNOWN')
  assert.equal((await call('repair_patch', args)).error.code, 'REPAIR_UNAVAILABLE')
  assert.deepEqual(bridge.poll(beat).commands, [])
})

test('only four plans across agents, with the newest plan per agent still isolated', async t => {
  const { call, plan, fix, answer } = await repairFixture(t)
  const owners = Array.from({ length: 5 }, (_, i) => ({ agent: { id: 'session-' + i } }))
  const results = []
  for (const owner of owners) results.push(await call('apply_patch', plan, owner))
  assert.equal(new Set(results.map(r => r.repairId)).size, 5)
  assert.equal((await call('repair_patch', fix(results[0]), owners[0])).error.code, 'REPAIR_UNAVAILABLE')
  assert.equal((await call('repair_patch', fix(results[1]), owners[2])).error.code, 'REPAIR_UNAVAILABLE')
  const pending = call('repair_patch', fix(results[1]), owners[1])
  await answer()
  assert((await pending).verified)
})

test('repair: whole layout and additions use list positions, never the canvas index', async t => {
  const { b, before, plan, call, answer } = await repairFixture(t)
  for (const group of ['boxes', 'add']) {
    const args = group === 'boxes' ? await newCard(b) : await prepare(b)
    args[group][0].palette = plan.update[0].palette
    const failed = await call('apply_patch', args)
    assert.equal(failed.errors[0].path, group + '[0].palette')
    const pending = call('repair_patch', { repairId: failed.repairId, path: failed.errors[0].path, valueJson: '["#112233"]' })
    await answer()
    assert((await pending).verified)
    const frame = group === 'boxes' ? b.state.boxes[0] : b.state.boxes.at(-1)
    assert.equal(frame.metadata.palette[0], '#112233')
    b.api.undoLastAgentChange()
    assert.deepEqual(structuredClone(b.state), before)
  }
})

test('repair: abort before delivery does not issue another ticket or leak a command', async t => {
  const { bridge, beat, exec, plan, call, fix } = await repairFixture(t)
  const args = fix(await call('apply_patch', plan))
  const controller = new AbortController()
  const pending = call('repair_patch', args, { ...exec, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { code: 'TOOL_CANCELLED' })
  assert.equal((await call('repair_patch', args)).error.code, 'REPAIR_UNAVAILABLE')
  assert.deepEqual(bridge.poll(beat).commands, [])
})

// Replay the five observed durations with a fake clock, no ComfyUI or I/O.
function slowJob(t, duration) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const calls = []
  const tools = registry(async (kind, args) => {
    calls.push(kind)
    if (kind === 'generate') return { ok: true, generation }
    assert.equal(kind, 'generation_status')
    assert.equal(args.generationId, generation.id)
    assert.equal(args.instanceId, generation.instanceId)
    if (Date.now() - 1000 < duration) return { ok: true, generation }
    return { ok: true, workspace: { reusable: true, revision: 'new' }, generation: {
      ...generation, status: 'done', output: { imagePath: 'cached.png', filename: 'mock.png' } } }
  })
  async function advance(ms) {
    for (let i = 0; i < ms; i += 400) {
      await new Promise(resolve => setImmediate(resolve))
      t.mock.timers.tick(Math.min(ms - i, 400))
    }
  }
  return { tools, calls, advance }
}
for (const [i, duration] of [127360, 131613, 131890, 127506, 125331].entries()) {
  test('180s window returns a finished job in the same tool call: ' + duration, async t => {
    const { tools, advance, calls } = slowJob(t, duration)
    const tool = i % 2 ? tools.generate_current : tools.generate
    const args = i % 2 ? { requestId: 'current-123', waitMs: 180000 } : { ...generate, waitMs: 180000 }
    const pending = tool.execute(args)
    await advance(134000)
    const raw = await pending
    assert.equal(raw.generation?.status, 'done', JSON.stringify(raw))
    assert(!raw.waitTimedOut)
    assert(raw.timingBreakdown.waitMs >= duration && raw.timingBreakdown.waitMs < duration + 1200)
    const ack = render(tool, args, raw)
    assert.equal(ack.workspace.revision, 'new')
    assert.equal(ack.generation.output.imagePath, 'cached.png')
    assert.equal(calls.filter(k => k === 'generate').length, 1)
  })
}
test('180s window: same limits, 120s processing allowance, no bad submissions', async t => {
  const { tools, calls } = slowJob(t, 200000)
  for (const name of ['generate', 'generate_current', 'generation_status']) {
    const tool = tools[name]
    assert.equal(tool.parameters.properties.waitMs.maximum, 180000)
    assert.equal(tool.timeoutMs, 300000)
    for (const waitMs of [-1, 180001, 120000.5, '180000']) {
      const args = name === 'generation_status' ? { instanceId: 'desk', generationId: generation.id } : generate
      const ack = await tool.execute({ ...args, waitMs })
      assert.equal(ack.error?.code, 'INVALID_ARGS')
      assert.match(ack.error.message, /180000/)
    }
  }
  assert.equal(calls.length, 0)
})
test('180s window: longer job times out once; follow only the original task', async t => {
  const { tools, advance, calls } = slowJob(t, 185000)
  const pending = tools.generate.execute({ ...generate, waitMs: 180000 })
  await advance(180000)
  const ack = await pending
  assert(ack.waitTimedOut)
  assert.equal(ack.timingBreakdown.waitMs, 180000)
  const status = tools.generation_status.execute({ instanceId: 'desk', generationId: ack.generation.id, waitMs: 180000 })
  await advance(7200)
  assert.equal((await status).generation.status, 'done')
  assert.equal(calls.filter(k => k === 'generate').length, 1)
})
test('180s window: cancellation beyond 120s stops polling, never cancels the job or requeues', async t => {
  const { tools, advance, calls } = slowJob(t, 170000)
  const abort = new AbortController()
  const pending = tools.generate.execute({ ...generate, waitMs: 180000 }, { signal: abort.signal })
  await advance(130000)
  abort.abort()
  await assert.rejects(pending, { code: 'TOOL_CANCELLED' })
  const n = calls.length
  await advance(10000)
  assert.equal(calls.length, n)
  assert.equal(calls.filter(k => k !== 'generation_status').length, 1)
})

function moveArgs(b, geometry) {
  return { instanceId: 'desk', expectedRevision: b.state.revision, geometry }
}
test('geometry contract is sparse, original-indexed, and limited to the merge tool', async () => {
  const { tools } = board()
  const p = tools.apply_patch.parameters.properties.geometry
  assert.deepEqual(p.items.required, ['index'])
  assert.deepEqual(Object.keys(p.items.properties), ['index','x','y','width','height','rotation'])
  assert.equal(p.items.additionalProperties, false)
  assert.equal(p.maxItems, 50)
  assert.equal(tools.update_boxes.parameters.properties.geometry, undefined)
  assert(tools.read.parameters.properties.parts.items.enum.includes('prompt.geometry'))
  const args = { ...moveArgs(board(), [{ index: 1, y: 90 }]), add: [box], update: [], remove: [] }
  assert.equal((await tools.update_boxes.execute(args)).error.code, 'INVALID_ARGS')
})

test('geometry reads omit text and metadata even in full; tags respect slices and original indices', async () => {
  const b = withFrames(24)
  const args = { parts: ['canvas','prompt.geometry'], boxIndices: [2,12,25] }
  const first = await b.invoke('read', args)
  assert.deepEqual(first['prompt.geometry'].map(v => v.index), [2,12])
  assert.deepEqual(first.missingBoxIndices, [25])
  assert.equal(first.boxCount, 24)
  for (const mode of ['compact','full']) {
    const data = await b.invoke('read', { ...args, responseMode: mode })
    assert.equal(data['prompt.boxes'], undefined)
    assert.deepEqual(data['prompt.geometry'][0], { index: 2, kind: 'object', x: 10, y: 70, width: 90, height: 100, rotation: 0 })
    assert(!JSON.stringify(data).includes('水彩笔触'))
  }
  const known = [first.tags['prompt.geometry']]
  const second = await b.invoke('read', { ...args, known })
  assert.deepEqual(second.unchanged, ['prompt.geometry'])
  const other = await b.invoke('read', { ...args, boxIndices: [1], known })
  assert.equal(other['prompt.geometry'][0].index, 1)
  const moved = await b.invoke('apply_patch', moveArgs(b, [{ index: 2, y: 333 }]))
  assert(moved.verified)
  const changed = await b.invoke('read', { ...args, known, parts: ['prompt.boxes','prompt.geometry'] })
  assert.equal(changed['prompt.geometry'][0].y, 333)
  assert.equal(changed['prompt.boxes'][0].y, 333)
  assert.notEqual(changed.tags['prompt.geometry'], known[0])
})

test('geometry: mixed sparse and full edits inherit exact fields before removal, persist once, undo once', async () => {
  const b = withFrames(24)
  b.state.boxes[1].metadata = { type: 'text', text: '保留原文', desc: '注释', palette: ['  #112233  '], extra: { nested: [3] } }
  b.state.boxes[4].metadata = { type: 'obj', character: true, desc: '复杂的原描述'.repeat(900), privateFlag: true }
  b.state.boxes[4].rotation = 57
  b.state.revision = b.api.collabWorkspaceRevision(b.state)
  const plan = await prepare(b), before = structuredClone(b.state)
  plan.geometry = [{ index: 2, x: 0, y: 1676 }, { index: 5, width: 16, height: 30, rotation: 0 }]
  const ack = await b.invoke('apply_patch', plan)
  assert(ack.verified && ack.verification.allPassed && ack.persistence.draftSaved && ack.persistence.persisted)
  assert.equal(ack.summary.geometryUpdated, 2)
  assert.equal(ack.summary.updated, 3)
  assert.equal(ack.boxCount, 24)
  assert.deepEqual(structuredClone(b.state.boxes[0]), { ...before.boxes[1], x: 0, y: 1676 })
  assert.equal(b.state.boxes[1].metadata.desc, '花')
  assert.deepEqual(structuredClone(b.state.boxes[3]), { ...before.boxes[4], width: 16, height: 30, rotation: 0 })
  assert.equal(b.state.boxes.at(-1).metadata.desc, '花')
  assert(!JSON.stringify(ack).includes('原描述'))
  assert.equal(b.undo.length, 1)
  b.api.undoLastAgentChange()
  assert.deepEqual(structuredClone(b.state), before)
})

test('geometry: 50 boxes can move together without sending a single description or overwriting metadata', async () => {
  const b = withFrames(50)
  const args = moveArgs(b, b.state.boxes.map((_, i) => ({ index: i + 1, y: 700 + i })))
  const before = structuredClone(b.state)
  const ack = await b.invoke('apply_patch', args)
  assert.equal(ack.summary.geometryUpdated, 50)
  assert.deepEqual(structuredClone(b.state.boxes), before.boxes.map((item, i) => ({ ...item, y: 700 + i })))
  assert.equal((await b.invoke('apply_patch', args)).error.code, 'STALE_REVISION')
  b.api.undoLastAgentChange()
  assert.deepEqual(structuredClone(b.state), before)
})

for (const [label, geometry, code = 'INVALID_ARGS'] of [
  ['wrong type', null], ['too many', Array(51).fill({ index: 2, x: 1 })], ['missing target', [{ y: 9 }]],
  ['no fields', [{ index: 2 }]], ['zero index', [{ index: 0, y: 2 }]], ['not an object', [false]],
  ['non-integer', [{ index: 2, rotation: 0.2 }]], ['implicit cast', [{ index: 2, x: '0' }]],
  ['negative', [{ index: 2, y: -1 }]], ['too narrow', [{ index: 2, width: 15 }]],
  ['too much rotation', [{ index: 2, rotation: 361 }]], ['field injection', [{ index: 2, y: 8, desc: '' }]],
  ['no normalized extras', [{ index: 2, x: 10, x_note: '' }]],
  ['duplicate index', [{ index: 2, x: 8 }, { index: 2, y: 8 }], 'INVALID_BOX'],
  ['also removed', [{ index: 1, y: 8 }], 'INVALID_BOX'], ['also replaced', [{ index: 3, x: 11 }], 'INVALID_BOX'],
  ['cannot edit a new addition', [{ index: 13, x: 11 }], 'INVALID_BOX_INDEX'],
  ['inherited width crosses canvas', [{ index: 2, x: 1095 }], 'BOX_OUT_OF_BOUNDS'],
  ['inherited y crosses canvas', [{ index: 2, height: 1707 }], 'BOX_OUT_OF_BOUNDS'],
]) test('geometry rejects entire batch: ' + label, async () => {
  const b = board(), before = structuredClone(b.state)
  const ack = await b.invoke('apply_patch', { ...await prepare(b), geometry })
  assert.equal(ack.error?.code, code, JSON.stringify(ack))
  assert.equal(b.undo.length, 0)
  assert.equal(b.context.readDraft(), undefined)
  assert.deepEqual(b.state, before)
})

test('geometry cannot mix with replacement or silently pass as a no-op', async () => {
  const b = board(), before = structuredClone(b.state)
  const a = await newCard(b)
  assert.equal((await b.invoke('apply_patch', { ...a, geometry: [{ index: 1, x: 25 }] })).error.code, 'INVALID_ARGS')
  assert.equal((await b.invoke('apply_patch', moveArgs(b, [{ index: 1, x: 10 }]))).error.code, 'NO_CHANGE')
  assert.deepEqual(b.state, before)
  assert.equal(b.undo.length, 0)
})

test('geometry: revoking write during model discovery prevents the entire edit', async () => {
  const b = board(), before = structuredClone(b.state), plan = await prepare(b)
  plan.geometry = [{ index: 4, x: 27 }]
  plan.settings.push({ key: 'unet', value: 'new' })
  const fetch = b.context.fetch
  b.context.fetch = async () => { b.context.mossCollabRuntime.access = 'read'; return fetch() }
  assert.equal((await b.invoke('apply_patch', plan)).error.code, 'WRITE_NOT_AUTHORIZED')
  assert.equal(b.undo.length, 0)
  assert.deepEqual(b.state, before)
})

test('geometry wire: old full-update clients must see an invalid update, not a missing optional array', async () => {
  let payload
  const b = board(), plan = await prepare(b)
  const tools = registry(async (_, args) => { payload = args; return { ok: true } })
  await tools.apply_patch.execute({ ...plan, geometry: [{ index: 5, y: 230 }] })
  assert.deepEqual(payload.boxes.update.at(-1), { index: 5, geometry: { y: 230 } })
  const before = structuredClone(b.state)
  payload.boxes.update.at(-1).geometry.metadata = { type: 'obj' }
  const ack = await b.api.collabExecuteCommand({ ...auth, kind: 'apply_patch', args: payload })
  assert.equal(ack.error.code, 'INVALID_BOX')
  assert.deepEqual(b.state, before)
})

test('geometry read: missing response on a stale page is not an empty canvas', async () => {
  const old = registry(async () => ({ ok: true, parts: ['prompt.geometry'], revision: 'old' }))
  const args = { parts: ['prompt.geometry'] }
  assert.equal((await old.read.execute(args)).error.code, 'GEOMETRY_UNAVAILABLE')
  const b = withFrames(0)
  assert.deepEqual((await b.invoke('read', args))['prompt.geometry'], [])
})

test('geometry: selected frame with missing legacy rotation retains local identity and missing fields', async () => {
  const b = withFrames(2)
  delete b.state.boxes[1].rotation
  b.state.revision = b.api.collabWorkspaceRevision(b.state)
  const before = structuredClone(b.state.boxes[1])
  const moved = await b.invoke('apply_patch', moveArgs(b, [{ index: 2, y: 89 }]))
  assert(moved.verified)
  assert.deepEqual(structuredClone(b.state.boxes[1]), { ...before, y: 89 })
})

const goodColors = '["a","b","c","d","e"]'
const batchFix = (receipt, values) => ({ repairId: receipt.repairId,
  fixes: receipt.errors.map(({ path }, i) => ({ path, valueJson: values[i] })) })
test('batch repair: both 6-color errors in a 24-frame replacement resolve with one bounded reply', async t => {
  const { b, before, bridge, beat, call, answer } = await repairFixture(t)
  const a = { ...await newCard(b), boxes: layout(24) }
  for (const i of [0,5]) a.boxes[i].palette = ['a','b','c','d','e','f']
  const failed = await call('apply_patch', a)
  assert.equal(failed.remaining, 5)
  assert.deepEqual(failed.errors.map(e => e.path), ['boxes[0].palette','boxes[5].palette'])
  assert(failed.errors.every(e => e.actual === 6 && e.maximum === 5))
  assert.equal(failed.applied, false)
  assert.deepEqual(bridge.poll(beat).commands, [])
  assert.deepEqual(b.state, before)
  const args = batchFix(failed, [goodColors, '["d","a"]'])
  args.fixes.reverse()
  assert(JSON.stringify(args).length < 400)
  const pending = call('repair_patch', args)
  assert.equal((await call('repair_patch', args)).error.code, 'REPAIR_UNAVAILABLE')
  await answer()
  const result = await pending
  assert(result.verified && result.persistence.draftSaved)
  assert.equal(result.boxCount, 24)
  assert.equal(result.generated, false)
  assert.deepEqual(structuredClone(b.state.boxes[0].metadata.palette), JSON.parse(goodColors))
  assert.deepEqual(structuredClone(b.state.boxes[5].metadata.palette), ['d','a'])
  assert.equal(b.undo.length, 1)
  b.api.undoLastAgentChange()
  assert.deepEqual(structuredClone(b.state), before)
})

test('batch repair: errors across groups, including two bad fields in the same box', async t => {
  const { b, plan, before, call, answer } = await repairFixture(t)
  plan.add[0].desc = null
  plan.update[0].rotation = 490
  plan.geometry = [{ index: 14, y: -20, width: 9 }]
  const failed = await call('apply_patch', plan)
  assert.deepEqual(failed.errors.map(e => e.path), ['add[0].desc','update[0].rotation','update[0].palette','geometry[0].y','geometry[0].width'])
  const args = batchFix(failed, ['"描述"','-1',goodColors,'780','99'])
  const pending = call('repair_patch', { ...args, path: '', valueJson: '' })
  await answer()
  assert((await pending).verified)
  assert.equal(b.state.boxes[1].rotation, -1)
  assert.equal(b.state.boxes[13].width, 99)
  assert.equal(b.state.boxes[13].y, 780)
  assert.equal(b.state.boxes.at(-1).metadata.desc, '描述')
  b.api.undoLastAgentChange()
  assert.deepEqual(structuredClone(b.state), before)
})

test('batch repair: reject mixed, malformed, duplicate, unlisted or cross-session fixes before consumption', async t => {
  const { call, plan, bridge, beat, answer, b, before } = await repairFixture(t)
  plan.update[1].y = -1
  const failed = await call('apply_patch', plan)
  const args = batchFix(failed, [goodColors, '900']), [f, g] = args.fixes
  for (const fixes of [null, [], {}, [f, f], [f, { ...g, index: 3 }], [f, null], [f, { ...g, valueJson: 'bad' }],
    [f, { ...g, path: 'update[1].index' }], [f, { ...g, path: 'constructor.prototype' }], Array(17).fill(g)]) {
    assert.equal((await call('repair_patch', { ...args, fixes })).error.code, 'INVALID_REPAIR')
  }
  assert.equal((await call('repair_patch', { ...args, ...f })).error.code, 'INVALID_REPAIR')
  assert.equal((await call('repair_patch', args, { agent: { id: 'other' } })).error.code, 'REPAIR_UNAVAILABLE')
  assert.deepEqual(bridge.poll(beat).commands, [])
  assert.deepEqual(b.state, before)
  const pending = call('repair_patch', args)
  await answer()
  assert((await pending).verified)
})

test('batch repair: partial correction rotates handles and rechecks untouched errors, geometry and revision', async t => {
  const { b, call, plan, bridge, beat, answer } = await repairFixture(t)
  plan.geometry = [{ index: 14, width: 0, y: -1 }]
  const failed = await call('apply_patch', plan)
  const args = batchFix(failed, [goodColors, '7', '0'])
  const next = await call('repair_patch', args)
  assert.deepEqual(next.errors.map(e => e.path), ['geometry[0].width'])
  assert.equal(next.remaining, 4)
  assert.equal(next.expiresAt, failed.expiresAt)
  assert.deepEqual(bridge.poll(beat).commands, [])
  assert.equal((await call('repair_patch', args)).error.code, 'REPAIR_UNAVAILABLE')
  b.state.boxes[13].x = 80
  b.state.revision = b.api.collabWorkspaceRevision(b.state)
  const before = structuredClone(b.state)
  const pending = call('repair_patch', batchFix(next, ['30']))
  await answer()
  assert.equal((await pending).error.code, 'STALE_REVISION')
  assert.deepEqual(b.state, before)
  assert.equal(b.undo.length, 0)
})

test('batch repair: error lists are capped; unlisted paths cannot be edited, omissions are revalidated', async t => {
  const { b, call, beat, bridge, answer } = await repairFixture(t)
  const a = await newCard(b)
  for (const frame of a.boxes) frame.width = 7
  const failed = await call('apply_patch', a)
  assert.equal(failed.errors.length, 16)
  assert.equal(failed.omittedErrors, 3)
  const args = batchFix(failed, Array(16).fill('22'))
  assert.equal((await call('repair_patch', { repairId: args.repairId, path: 'boxes[16].width', valueJson: '22' })).error.code, 'INVALID_REPAIR')
  const next = await call('repair_patch', args)
  assert.equal(next.errors.length, 3)
  assert.equal(next.errors[0].path, 'boxes[16].width')
  assert.deepEqual(bridge.poll(beat).commands, [])
  const pending = call('repair_patch', batchFix(next, ['23','24','25']))
  await answer()
  assert((await pending).verified)
  assert.equal(b.state.boxes[18].width, 25)
})

test('batch repair: a write permission change invalidates every correction, even after regrant', async t => {
  const { b, before, call, plan, bridge, beat } = await repairFixture(t)
  plan.update[1].x = -1
  const first = await call('apply_patch', plan)
  const args = batchFix(first, [goodColors, '19'])
  bridge.poll({ ...beat, canWrite: false, access: 'read' })
  bridge.poll(beat)
  assert.equal((await call('repair_patch', args)).error.code, 'REPAIR_UNAVAILABLE')
  assert.deepEqual(bridge.poll(beat).commands, [])
  assert.deepEqual(b.state, before)
})
