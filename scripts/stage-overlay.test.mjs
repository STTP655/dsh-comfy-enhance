import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { runInNewContext } from 'node:vm'
import { apply } from '../canvas-host.js'
import {
  createStageOverlayStore,
  parseStageOverlayPng,
} from '../stage-overlay.js'

function pngChunk(type, data) {
  const header = Buffer.alloc(4)
  header.writeUInt32BE(data.length)
  return Buffer.concat([header, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)])
}

function png(width, height, { colorType = 6, bitDepth = 8 } = {}) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = bitDepth
  ihdr[9] = colorType
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', Buffer.from([0])),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function put(store, overrides = {}) {
  return store.put({
    pngBase64: png(128, 192).toString('base64'),
    width: 128,
    height: 192,
    targetReference: '/plugin/comfy-enhance/view?filename=stage.png&type=output',
    ...overrides,
  })
}

test('IHDR is authoritative and only 8-bit RGBA PNGs are accepted', () => {
  assert.deepEqual(parseStageOverlayPng(png(31, 47)), { width: 31, height: 47 })
  assert.throws(() => parseStageOverlayPng(png(10, 20, { colorType: 2 })), { code: 'INVALID_STAGE_OVERLAY' })
  assert.throws(() => parseStageOverlayPng(png(10, 20, { bitDepth: 16 })), { code: 'INVALID_STAGE_OVERLAY' })
  assert.throws(() => parseStageOverlayPng(Buffer.from('not a png')), { code: 'INVALID_STAGE_OVERLAY' })
})

test('put validates metadata/binding, hashes the PNG and replaces atomically', () => {
  const store = createStageOverlayStore()
  assert.equal(store.current(), null)
  const first = put(store)
  assert.equal(first.version, 1)
  assert.equal(first.width, 128)
  assert.equal(first.height, 192)
  assert.equal(first.overlayHash, createHash('sha256').update(png(128, 192)).digest('hex'))
  assert.match(first.url, /^\/plugin\/comfy-canvas\/stage-overlay\/image\?v=[a-f0-9]{20}$/)
  assert.equal(store.image(first.url.split('v=')[1]).etag, first.overlayHash)
  assert.equal(store.image('wrong'), null)

  assert.throws(() => put(store, { width: 129, height: 192, targetReference: '' }), {
    code: 'INVALID_STAGE_OVERLAY_DIMENSIONS',
  })
  assert.throws(() => put(store, { targetReference: '', targetPromptId: '', targetHash: '' }), {
    code: 'INVALID_STAGE_OVERLAY_BINDING',
  })
  assert.throws(() => put(store, { sticky: 'yes' }), { code: 'INVALID_STAGE_OVERLAY' })
  assert.throws(() => put(store, { pngBase64: '%%%%' }), { code: 'INVALID_STAGE_OVERLAY' })
  assert.equal(store.current().version, 1, 'invalid updates leave the previous overlay intact')

  const second = put(store, {
    pngBase64: 'data:image/png;base64,' + png(128, 192).toString('base64'),
    targetReference: '',
    targetPromptId: 'prompt-abc',
    targetHash: 'sha256:' + 'ab'.repeat(32),
  })
  assert.equal(second.version, 2)
  assert.equal(second.targetPromptId, 'prompt-abc')
  assert.equal(second.targetHash, 'ab'.repeat(32))
  assert.equal(second.targetReference, '')

  const sticky = put(store, {
    targetReference: '',
    targetPromptId: '',
    targetHash: '',
    sticky: true,
  })
  assert.equal(sticky.sticky, true)
  assert.equal(sticky.version, 3)
})

test('clear is idempotent and the image disappears immediately', () => {
  const store = createStageOverlayStore()
  const meta = put(store)
  assert.deepEqual(store.clear(), { cleared: true, version: 2 })
  assert.equal(store.current(), null)
  assert.equal(store.image(meta.overlayHash), null)
  assert.deepEqual(store.clear(), { cleared: false, version: 2 })
})

test('client binding accepts exact legacy matches and same-size sticky overlays', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  const start = source.indexOf('    function stageOverlayHashMatches(')
  const end = source.indexOf('    const stageOverlayStore = (() => {', start)
  assert(start >= 0 && end > start, 'missing client overlay binding fixture')
  const api = runInNewContext(source.slice(start, end) + '\n({ stageOverlayIsBound, stageReferenceHashFor })')
  const base = {
    url: '/plugin/comfy-canvas/stage-overlay/image?v=abc',
    width: 1024,
    height: 1536,
    targetReference: '/plugin/comfy-enhance/view?filename=stage.png',
    targetPromptId: 'prompt-1',
    targetHash: 'a'.repeat(20),
  }
  const context = {
    size: { width: 1024, height: 1536 },
    referenceUrl: '/plugin/comfy-enhance/view?filename=stage.png',
    referenceJobId: 'prompt-1',
    referenceHash: 'a'.repeat(64),
  }
  assert.equal(api.stageOverlayIsBound(base, context), true)
  assert.equal(api.stageOverlayIsBound({ ...base, width: 512 }, context), false)
  assert.equal(api.stageOverlayIsBound(base, { ...context, referenceUrl: 'other.png' }), false)
  assert.equal(api.stageOverlayIsBound(base, { ...context, referenceJobId: 'prompt-2' }), false)
  assert.equal(api.stageOverlayIsBound(base, { ...context, referenceHash: 'b'.repeat(64) }), false)
  assert.equal(api.stageOverlayIsBound({ ...base, targetReference: '', targetPromptId: '', targetHash: '' }, context), false)
  assert.equal(api.stageOverlayIsBound({ ...base, targetReference: '', targetPromptId: '', targetHash: 'a'.repeat(20) }, { ...context, referenceHash: '' }), false)
  assert.equal(api.stageOverlayIsBound({ ...base, targetPromptId: '', targetHash: '' }, context), true)
  assert.equal(api.stageOverlayIsBound({ ...base, targetReference: 'x', targetPromptId: '', targetHash: '' }, context), false)
  assert.equal(api.stageOverlayIsBound({ ...base, url: 'https://example.invalid/overlay.png' }, context), false)
  const sticky = { ...base, sticky: true }
  assert.equal(api.stageOverlayIsBound(sticky, context), true)
  assert.equal(api.stageOverlayIsBound(sticky, { ...context, referenceUrl: 'other.png' }), true,
    'a sticky overlay survives a reference change')
  assert.equal(api.stageOverlayIsBound(sticky, { ...context, referenceJobId: 'prompt-2' }), true,
    'a sticky overlay survives a new promptId')
  assert.equal(api.stageOverlayIsBound(sticky, { ...context, referenceHash: 'b'.repeat(64) }), true,
    'a sticky overlay survives a new image hash')
  assert.equal(api.stageOverlayIsBound({ ...sticky, width: 512 }, context), false,
    'a sticky overlay still hides when its pixel geometry no longer matches')
  assert.equal(api.stageOverlayIsBound({ ...sticky, url: 'https://example.invalid/overlay.png' }, context), false)
  assert.equal(api.stageOverlayIsBound({
    ...sticky, targetReference: '', targetPromptId: '', targetHash: '',
  }, context), true)
  assert.equal(api.stageReferenceHashFor({ url: context.referenceUrl, digest: 'a'.repeat(64) }, context.referenceUrl), 'a'.repeat(64))
  assert.equal(api.stageReferenceHashFor({ url: 'old.png', digest: 'a'.repeat(64) }, context.referenceUrl), '')
})

test('client metadata polling keeps the latest request and coalesces ordinary polls', async () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  const start = source.indexOf('    const stageOverlayStore = (() => {')
  const end = source.indexOf('    function useStageOverlay()', start)
  assert(start >= 0 && end > start, 'missing client overlay store fixture')
  const waiting = []
  const fetchMock = () => new Promise((resolve) => waiting.push(resolve))
  const api = runInNewContext('(() => {\n' + source.slice(start, end) + '\nreturn stageOverlayStore\n})()', { fetch: fetchMock })
  const answer = (overlay) => ({ ok: true, json: async () => ({ ok: true, overlay }) })

  const first = api.refresh()
  assert.equal(api.refresh(), first, 'unforced refresh reuses the in-flight request')
  waiting.shift()(answer({ version: 1, url: '/plugin/comfy-canvas/stage-overlay/image?v=one' }))
  await first
  assert.equal(api.get().version, 1)

  const oldRequest = api.refresh()
  const newerRequest = api.refresh(true)
  waiting.pop()(answer(null))
  await newerRequest
  assert.equal(api.get(), null)
  waiting.shift()(answer({ version: 1, url: '/plugin/comfy-canvas/stage-overlay/image?v=old' }))
  await oldRequest
  assert.equal(api.get(), null, 'a forced refresh ignores an older response that arrives late')
})

function request(method, url, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)])
  req.method = method
  req.url = url
  req.headers = { 'content-type': 'application/json' }
  return req
}

function response() {
  const state = { status: 0, headers: {}, chunks: [] }
  return {
    state,
    writeHead(status, headers) {
      state.status = status
      state.headers = headers || {}
    },
    end(chunk) {
      if (chunk !== undefined) state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    },
  }
}

function mountRoutes() {
  let handler = null
  let cleanup = null
  apply({
    effect(fn) { cleanup = fn() },
    webServer: {
      register(route) {
        assert.equal(route.path, '/plugin/comfy-canvas')
        handler = route.handler
        return () => { handler = null }
      },
    },
  }, { comfyUrl: 'http://127.0.0.1:9' })
  assert.equal(typeof handler, 'function')
  assert.equal(typeof cleanup, 'function')
  return { handler, cleanup }
}

test('HTTP route accepts, serves, replaces and clears the overlay without touching disk', async () => {
  const { handler, cleanup } = mountRoutes()
  const pngBytes = png(128, 192)
  const call = async (method, path, body) => {
    const res = response()
    await handler(request(method, path, body), res)
    return res
  }
  const url = '/plugin/comfy-canvas/stage-overlay'
  const body = {
    pngBase64: pngBytes.toString('base64'),
    width: 128,
    height: 192,
    targetReference: '/plugin/comfy-enhance/view?filename=stage.png&type=output',
  }
  try {
    let res = await call('GET', url)
    assert.equal(res.state.status, 200)
    assert.deepEqual(JSON.parse(Buffer.concat(res.state.chunks).toString('utf8')), { ok: true, overlay: null })

    res = await call('POST', url, JSON.stringify(body))
    assert.equal(res.state.status, 200)
    const posted = JSON.parse(Buffer.concat(res.state.chunks).toString('utf8')).overlay
    assert.equal(posted.width, 128)
    assert.equal(posted.targetReference, body.targetReference)

    res = await call('GET', posted.url)
    assert.equal(res.state.status, 200)
    assert.equal(res.state.headers['content-type'], 'image/png')
    assert.deepEqual(Buffer.concat(res.state.chunks), pngBytes)

    res = await call('POST', url, JSON.stringify({ ...body, width: 129 }))
    assert.equal(res.state.status, 400)
    assert.equal(JSON.parse(Buffer.concat(res.state.chunks).toString('utf8')).code, 'INVALID_STAGE_OVERLAY_DIMENSIONS')
    assert.equal((await call('GET', url)).state.status, 200)
    assert.equal(JSON.parse(Buffer.concat((await call('GET', url)).state.chunks).toString('utf8')).overlay.version, 1)

    res = await call('DELETE', url)
    assert.equal(res.state.status, 200)
    assert.equal(JSON.parse(Buffer.concat(res.state.chunks).toString('utf8')).cleared, true)
    res = await call('GET', posted.url)
    assert.equal(res.state.status, 404)
    res = await call('PATCH', url)
    assert.equal(res.state.status, 405)
  } finally {
    cleanup()
  }
})
