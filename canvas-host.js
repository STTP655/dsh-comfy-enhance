/**
 * Host half of dsh-comfy-canvas.
 *
 * Reads and writes the ComfyUI user workflow files so the canvas tab can edit a
 * workflow's bounding boxes without going through ComfyUI's own UI. The
 * workflows directory is derived from the running instance's `argv` in
 * `/system_stats`, so no path needs to be configured while the engine is local.
 */

import { isAbsolute, dirname, join, extname, resolve } from 'node:path'
import { readFile, writeFile, readdir, stat, copyFile, mkdir } from 'node:fs/promises'
import https from 'node:https'
import { execFile } from 'node:child_process'
import net from 'node:net'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const DEFAULT_URL = 'http://127.0.0.1:8188'
const TIMEOUT_MS = 4000
const PREFIX = '/plugin/comfy-canvas'
const MAX_BODY = 16 * 1024 * 1024
/** Bundled, empty-board MOSS workflow installed on first use. */
const TEMPLATE_NAME = 'moss-bbox-canvas.json'
const TEMPLATE_URL = new URL('./templates/moss-bbox-canvas.json', import.meta.url)
// Bundled canvas workflows for the two model families; installed on first use so
// a fresh install only needs ComfyUI running, no manual download.
const TEMPLATE_BASE_NAME = 'moss-base-canvas.json'
const TEMPLATE_BASE_URL = new URL('./templates/moss-base-canvas.json', import.meta.url)
const TEMPLATE_SFT_NAME = 'moss-sft-canvas.json'
const TEMPLATE_SFT_URL = new URL('./templates/moss-sft-canvas.json', import.meta.url)
/** Bundled API graph for quick generate (models + sampler, positive prompt empty). */
const TEMPLATE_IMAGE_URL = new URL('./templates/moss-image-api.json', import.meta.url)
/** SFT checkpoints need the MOSS-specific loaders; base/fp8 use the plain ones. */
const TEMPLATE_IMAGE_SFT_URL = new URL('./templates/moss-image-sft-api.json', import.meta.url)

export const inject = ['webServer']

async function getJSON(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`)
  return res.json()
}

/** The workflows directory of the ComfyUI instance behind `baseUrl`. */
async function resolveWorkflowDir(baseUrl) {
  const stats = await getJSON(`${baseUrl}/system_stats`)
  const argv = (stats && stats.system && stats.system.argv) || []
  const mainPy = argv.find((entry) => typeof entry === 'string' && /main\.py$/i.test(entry))
  if (!mainPy) throw new Error('cannot derive the ComfyUI root from system_stats.argv')
  // A relative "main.py" resolves against this process's cwd (the DSH install),
  // not the ComfyUI folder: refuse instead of scanning a random directory.
  if (!isAbsolute(mainPy)) {
    throw new Error('ComfyUI 是用相对路径启动的，无法定位工作流目录；请关闭它并改用插件里的「启动 ComfyUI」重新启动一次')
  }
  return join(dirname(mainPy), 'user', 'default', 'workflows')
}

/**
 * Install the bundled canvas workflows.
 *
 * Without `force` an existing file is kept, so a user's own edits and an earlier
 * install survive. With `force` the previous file is backed up as `.bak` first.
 */
async function installTemplates(dir, force) {
  const entries = [
    [TEMPLATE_NAME, TEMPLATE_URL],
    [TEMPLATE_BASE_NAME, TEMPLATE_BASE_URL],
    [TEMPLATE_SFT_NAME, TEMPLATE_SFT_URL],
  ]
  for (const [name, url] of entries) {
    const target = join(dir, name)
    if (force) {
      try {
        await copyFile(target, target + '.bak')
      } catch {
        // Nothing to back up yet.
      }
      try {
        await writeFile(target, await readFile(fileURLToPath(url)))
      } catch {
        // Read-only directory: leave it as is.
      }
      continue
    }
    try {
      await stat(target)
      continue
    } catch {
      // Not installed yet: fall through.
    }
    try {
      await copyFile(fileURLToPath(url), target)
    } catch {
      // Read-only directory: the canvas simply has no default entry.
    }
  }
}

async function ensureTemplate(dir) {
  await installTemplates(dir, false)
}

/** Reject anything that is not a plain workflow file name. */
function safeName(name) {
  if (typeof name !== 'string' || name.length === 0) throw new Error('file is required')
  if (name.includes('/') || name.includes('\\') || name.includes('..')) throw new Error('invalid file name')
  if (extname(name).toLowerCase() !== '.json') throw new Error('only .json workflow files are supported')
  return name
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('request body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** The text encoder a sampler's positive input points at, with a fallback. */
function findPositiveTextNode(nodes) {
  let sampler = null
  for (const node of Object.values(nodes || {})) {
    const inputs = node && node.inputs
    if (inputs && 'steps' in inputs && ('cfg' in inputs || 'sampler_name' in inputs)) {
      sampler = node
      break
    }
  }
  const ref = sampler && Array.isArray(sampler.inputs.positive) ? String(sampler.inputs.positive[0]) : ''
  if (ref && nodes[ref] && nodes[ref].inputs && typeof nodes[ref].inputs.text === 'string') return ref
  for (const [id, node] of Object.entries(nodes || {})) {
    if (node && node.inputs && typeof node.inputs.text === 'string') return id
  }
  return null
}

/** The text encoder a sampler's negative input points at, when it has one. */
function findNegativeTextNode(nodes) {
  let sampler = null
  for (const node of Object.values(nodes || {})) {
    const inputs = node && node.inputs
    if (inputs && 'steps' in inputs && ('cfg' in inputs || 'sampler_name' in inputs)) {
      sampler = node
      break
    }
  }
  const ref = sampler && Array.isArray(sampler.inputs.negative) ? String(sampler.inputs.negative[0]) : ''
  if (ref && nodes[ref] && nodes[ref].inputs && typeof nodes[ref].inputs.text === 'string') return ref
  return null
}

/** The bundled API template: quick generate does not depend on history. */
async function loadImageTemplate(models) {
  const wanted = models && typeof models === 'object' ? models : {}
  const sft = /sft/i.test(String(wanted.clip || '')) || /sft/i.test(String(wanted.unet || ''))
  const url = sft ? TEMPLATE_IMAGE_SFT_URL : TEMPLATE_IMAGE_URL
  try {
    const text = await readFile(fileURLToPath(url), 'utf8')
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** Loader node types the template can carry, and the value each one reads. */
const MODEL_FIELDS_BASE = [
  // Base/fp8 checkpoints ride the plain loaders (official workflow structure).
  ['UNETLoader', 'unet_name', 'unet'],
  ['CLIPLoader', 'clip_name', 'clip'],
  ['VAELoader', 'vae_name', 'vae'],
  ['LoraLoaderModelOnly', 'lora_name', 'lora'],
]
const MODEL_FIELDS_SFT = [
  // SFT int8 checkpoints need the MOSS-specific loader nodes.
  ['MOSSImageUNETLoader', 'unet_name', 'unet'],
  ['MOSSImageCLIPLoader', 'clip_name', 'clip'],
  ['VAELoader', 'vae_name', 'vae'],
  ['LoraLoaderModelOnly', 'lora_name', 'lora'],
]
// The options listing uses the base set; both loaders read the same directories.
const MODEL_FIELDS = MODEL_FIELDS_BASE

let modelOptionsCache = null
let modelOptionsAt = 0
const MODEL_OPTIONS_TTL = 5 * 60 * 1000

/** First node of the given class_type in an API graph. */
function findNodeByType(graph, type) {
  for (const node of Object.values(graph || {})) {
    if (node && node.class_type === type) return node
  }
  return null
}

/** The empty-latent node (class name varies by model family). */
function findLatentNode(graph) {
  for (const node of Object.values(graph || {})) {
    if (!node || !node.inputs) continue
    if (
      typeof node.class_type === 'string' &&
      /Latent/i.test(node.class_type) &&
      typeof node.inputs.width === 'number' &&
      typeof node.inputs.height === 'number'
    ) {
      return node
    }
  }
  return null
}

/**
 * 整理用户填的文件名前缀：允许中文与常见符号，但去掉路径分隔符、
 * Windows 非法字符与控制字符，并清掉首尾的空格与点（Windows 不允许以点结尾）。
 */
export function sanitizeSaveName(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return ''
  return text
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 48)
}

/**
 * 端点归一化：用户可能直接粘完整的图片接口地址（.../v1/images/generations），
 * 也可能只填到 /v1。统一剥掉尾部的 /images、/images/generations、/images/edits，
 * 后面再接 /models 或 /images/xxx 就不会拼出双段落。
 */
function apiBaseOf(endpoint) {
  const text = typeof endpoint === 'string' ? endpoint.trim().replace(/\/+$/, '') : ''
  return text
    .replace(/\/images\/(generations|edits)$/i, '')
    .replace(/\/images$/i, '')
}

/**
 * 整理用户填的保存子目录：允许 a/b 这种相对层级，剥掉绝对路径、盘符、
 * 首尾斜杠与 ..，每段只留字母数字、中划线和下划线。
 */
export function sanitizeSaveSubdir(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return ''
  const parts = text
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part && part !== '.' && part !== '..')
    .map((part) => part.replace(/[^A-Za-z0-9_-]/g, ''))
    .filter(Boolean)
  if (parts.length === 0) return ''
  if (parts.length > 3) parts.length = 3
  return parts.join('/')
}

/** Node id + body of the first node of the given class_type. */
function findNodeWithId(graph, type) {
  for (const [id, node] of Object.entries(graph || {})) {
    if (node && node.class_type === type) return { id, node }
  }
  return null
}

/** Up to four LoRA entries, accepting the legacy single-LoRA fields too. */
function normalizeLoras(models) {
  const raw = Array.isArray(models.loras) ? models.loras : []
  const list = raw
    .filter((entry) => entry && typeof entry.name === 'string' && entry.name.trim())
    .map((entry) => ({
      name: entry.name.trim(),
      strength: Number.isFinite(Number(entry.strength)) ? Number(entry.strength) : 1,
    }))
  if (list.length === 0 && typeof models.lora === 'string' && models.lora.trim()) {
    const strength = Number(models.loraStrength)
    return [{ name: models.lora.trim(), strength: Number.isFinite(strength) ? strength : 1 }]
  }
  return list.slice(0, 4)
}

/**
 * Rebuild the LoRA chain in place: UNET → lora… → the template's downstream.
 *
 * The template carries one LoRA node; its consumers are re-pointed at the new
 * chain tail (or straight at the UNET node when the list is empty).
 */
function rewriteLoraChain(graph, loras) {
  const unet = findNodeWithId(graph, 'UNETLoader') || findNodeWithId(graph, 'MOSSImageUNETLoader')
  if (!unet) return

  const loraIds = new Set()
  for (const [id, node] of Object.entries(graph)) {
    if (node && node.class_type === 'LoraLoaderModelOnly') loraIds.add(String(id))
  }
  // Every model consumer that pointed at the loader or an old LoRA is rewired to
  // the tail of the rebuilt chain (official templates carry no LoRA by default).
  const sources = new Set([String(unet.id), ...loraIds])
  const consumers = []
  for (const [id, node] of Object.entries(graph)) {
    if (!node || !node.inputs || loraIds.has(String(id))) continue
    for (const [field, value] of Object.entries(node.inputs)) {
      if (Array.isArray(value) && sources.has(String(value[0]))) consumers.push({ id, field })
    }
  }
  for (const id of loraIds) delete graph[id]

  let prevId = unet.id
  loras.forEach((entry, index) => {
    const id = 'dsh-lora-' + (index + 1)
    graph[id] = {
      class_type: 'LoraLoaderModelOnly',
      inputs: { lora_name: entry.name, strength_model: entry.strength, model: [prevId, 0] },
    }
    prevId = id
  })
  for (const consumer of consumers) {
    graph[consumer.id].inputs[consumer.field] = [prevId, 0]
  }
}

/**
 * ComfyUI describes a combo input in one of two shapes: `[["a","b"], meta]` for
 * the classic list, or `["COMBO", { options: ["a","b"] }]` in newer versions.
 */
function readComboList(entry) {
  if (!Array.isArray(entry)) return []
  if (Array.isArray(entry[0])) return entry[0].filter((value) => typeof value === 'string')
  const meta = entry[1]
  if (meta && Array.isArray(meta.options)) return meta.options.filter((value) => typeof value === 'string')
  if (entry[0] === 'COMBO') return []
  return entry.filter((value) => typeof value === 'string')
}

/** Installed model files per loader, straight from ComfyUI's node definitions. */
async function getModelOptions(baseUrl) {
  const now = Date.now()
  if (modelOptionsCache && now - modelOptionsAt < MODEL_OPTIONS_TTL) return modelOptionsCache
  const result = { unet: [], clip: [], vae: [], lora: [], clipTypes: [] }
  await Promise.all(
    MODEL_FIELDS.map(async ([type, field, key]) => {
      try {
        const info = await getJSON(`${baseUrl}/object_info/${type}`)
        const def = info && info[type]
        const required = (def && def.input && def.input.required) || {}
        result[key] = readComboList(required[field])
      } catch {
        // One loader lookup failing should not blank the others.
      }
    }),
  )
  // CLIPLoader 的 type 是枚举，写死会在换模型后变成「校验失败」——直接问引擎。
  try {
    const info = await getJSON(`${baseUrl}/object_info/CLIPLoader`)
    const def = info && info.CLIPLoader
    const required = (def && def.input && def.input.required) || {}
    result.clipTypes = readComboList(required.type)
  } catch {
    // 拿不到就保留客户端自带的兜底列表。
  }
  modelOptionsCache = result
  modelOptionsAt = now
  return result
}

/**
 * Submit one MOSS layout JSON as a generation job.
 *
 * The canvas workflow is UI format and `/prompt` only accepts the API graph, so
 * the bundled API template is used first; the newest history entry that ran a
 * MOSSImage node is only the fallback for installs that predate the template.
 */
async function submitLayout(baseUrl, layout, models, width, height, negative, plainText) {
  const wantedModels = models && typeof models === 'object' ? models : {}
  const isSft =
    /sft/i.test(String(wantedModels.clip || '')) || /sft/i.test(String(wantedModels.unet || ''))
  const modelFields = isSft ? MODEL_FIELDS_SFT : MODEL_FIELDS_BASE
  let template = await loadImageTemplate(wantedModels)
  if (!template) {
    const history = await getJSON(`${baseUrl}/history?max_items=50`)
    for (const entry of Object.values(history || {})) {
      const nodes = entry && entry.prompt ? (Array.isArray(entry.prompt) ? entry.prompt[2] : entry.prompt) : null
      if (!nodes) continue
      const isMoss = Object.values(nodes).some(
        (node) => node && typeof node.class_type === 'string' && node.class_type.indexOf('MOSSImage') === 0,
      )
      if (isMoss) {
        template = nodes
        break
      }
    }
  }
  if (!template) throw new Error('没有可用的 MOSS 生成模板：先在 ComfyUI 里成功生成一张 MOSS 图')

  const graph = JSON.parse(JSON.stringify(template))
  const wanted = models && typeof models === 'object' ? models : {}

  // The user's picks override the template; anything unset keeps its value.
  for (const [type, field, key] of modelFields) {
    if (key === 'lora') continue
    const node = findNodeByType(graph, type)
    if (!node || !node.inputs) continue
    const value = typeof wanted[key] === 'string' ? wanted[key].trim() : ''
    if (value) node.inputs[field] = value
  }

  // LoRA is a chain: rebuilt from the user's list (0–4 entries, each with its own
  // strength). An empty list bypasses the template's LoRA node entirely.
  const loras = normalizeLoras(wanted)
  rewriteLoraChain(graph, loras)

  // Sampling knobs ride along with the model choice so the overlay can tune a
  // preview without touching the ComfyUI workflow.
  const sampling = wanted.sampling && typeof wanted.sampling === 'object' ? wanted.sampling : null
  if (sampling) {
    const samplerNode = findNodeByType(graph, 'KSampler')
    if (samplerNode && samplerNode.inputs) {
      const steps = Number(sampling.steps)
      if (Number.isFinite(steps)) samplerNode.inputs.steps = Math.max(1, Math.round(steps))
      const cfg = Number(sampling.cfg)
      if (Number.isFinite(cfg)) samplerNode.inputs.cfg = cfg
      if (typeof sampling.sampler === 'string' && sampling.sampler) {
        samplerNode.inputs.sampler_name = sampling.sampler
      }
      if (typeof sampling.scheduler === 'string' && sampling.scheduler) {
        samplerNode.inputs.scheduler = sampling.scheduler
      }
      const seed = Number(sampling.seed)
      if (Number.isFinite(seed)) {
        const value = Math.max(0, Math.floor(seed))
        if ('seed' in samplerNode.inputs) samplerNode.inputs.seed = value
        else if ('noise_seed' in samplerNode.inputs) samplerNode.inputs.noise_seed = value
      }
    }
  }

  // The layout's aspect comes from the canvas, so the latent must match it —
  // otherwise the picture comes out in the template's old resolution.
  const canvasWidth = Number(width)
  const canvasHeight = Number(height)
  if (Number.isFinite(canvasWidth) && Number.isFinite(canvasHeight) && canvasWidth > 0 && canvasHeight > 0) {
    const latentNode = findLatentNode(graph)
    if (latentNode && latentNode.inputs) {
      latentNode.inputs.width = Math.max(64, Math.round(canvasWidth))
      latentNode.inputs.height = Math.max(64, Math.round(canvasHeight))
    }
  }

  // Fail fast with a payload the UI can explain, instead of ComfyUI's node_errors.
  const options = await getModelOptions(baseUrl)
  const missing = []
  for (const [type, field, key] of modelFields) {
    if (key === 'lora') continue
    const node = findNodeByType(graph, type)
    if (!node || !node.inputs) continue
    const value = node.inputs[field]
    if (typeof value !== 'string' || !value) continue
    const list = options[key] || []
    if (list.length > 0 && list.indexOf(value) < 0) missing.push({ kind: key, file: value })
  }
  const loraList = options.lora || []
  for (const entry of loras) {
    if (loraList.length > 0 && loraList.indexOf(entry.name) < 0) {
      missing.push({ kind: 'lora', file: entry.name })
    }
  }
  if (missing.length > 0) return { ok: false, code: 'missing-models', missing, available: options }

  const positiveId = findPositiveTextNode(graph)
  if (!positiveId) throw new Error('模板里找不到正向提示词节点')
  graph[positiveId].inputs.text =
    typeof plainText === 'string' && plainText.trim() ? plainText.trim() : JSON.stringify(layout)

  // An explicit negative prompt replaces whatever the template carried; blank
  // keeps the template's own negative untouched.
  if (typeof negative === 'string' && negative.trim() !== '') {
    const negativeId = findNegativeTextNode(graph)
    if (negativeId) graph[negativeId].inputs.text = negative.trim()
  }

  // ComfyUI routes execution/progress events to the client_id that submitted the
  // prompt. The Host's WebSocket subscribes with this same id, so keep it fixed.
  const clientId = 'dsh-comfy-canvas'
  const res = await fetch(`${baseUrl}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: graph, client_id: clientId }),
    signal: AbortSignal.timeout(15000),
  })
  const payload = await res.json().catch(() => null)
  if (!res.ok) {
    // node_errors 才是「哪个节点的哪个输入没通过」的部分，加上它才查得动。
    const nodeErrors = payload && payload.node_errors ? JSON.stringify(payload.node_errors) : ''
    const detail = (payload && payload.error ? JSON.stringify(payload.error) : `HTTP ${res.status}`) +
      (nodeErrors ? ' · node_errors: ' + nodeErrors : '')
    throw new Error('ComfyUI 拒绝了这个任务：' + detail)
  }
  return { ok: true, promptId: (payload && payload.prompt_id) || '' }
}

// ------------------------------------------------------------ plain text2img

const TEXT2IMG_TEMPLATE_URL = new URL('./templates/moss-text2img-api.json', import.meta.url)

/** One plain text-to-image generation for non-MOSS DiT models. */
// 实测：EmptyFlux2LatentImage 配 qwen_image_vae 时，落盘尺寸正好是图里尺寸的一半。
// 这个常数就是那个补偿倍数，换模板/换 VAE 后如果比例变了，只改这里。
const LATENT_SCALE = 2

// ---------------------------------------------------------------- 在线 API 代理
//
// 在线出图的端点在境外，而宿主进程的 fetch 既不读 HTTP(S)_PROXY，也不吃 Windows
// 的系统代理设置——于是它直连，被 DNS 污染挡在 TLS 握手。这里提供一条可选隧道：
// 面板上勾了「走本机代理」才用它，其它请求（本机 ComfyUI）完全不走这里。

/** 把 "http://127.0.0.1:7897" 或 "127.0.0.1:7897" 解析成 { host, port }；空值返回 null。 */
function parseProxyUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  let text = raw.trim()
  if (!/^[a-z]+:\/\//i.test(text)) text = 'http://' + text
  let url
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'http:') return null
  const port = Number(url.port || 80)
  if (!Number.isFinite(port) || port <= 0) return null
  return { host: url.hostname, port }
}

/**
 * 经 HTTP 代理发一个 https 请求：本地 CONNECT 建隧道 → 隧道上做 TLS →
 * 交给 https.request 跑正常 HTTP（分块、重定向、头部都由它处理）。
 */
function proxiedRequest(urlString, options, proxy) {
  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(urlString)
    } catch {
      reject(new Error('端点地址不合法：' + urlString))
      return
    }
    if (target.protocol !== 'https:') {
      reject(new Error('代理只支持 https 端点'))
      return
    }

    const method = (options && options.method) || 'GET'
    const headers = Object.assign({}, (options && options.headers) || {})
    const body = options && options.body ? options.body : null
    const timeoutMs = (options && options.timeoutMs) || 30000
    const host = target.hostname
    const port = Number(target.port || 443)

    let settled = false
    let socket = null
    let secure = null
    const timer = setTimeout(() => fail(new Error('代理请求超时（' + timeoutMs + 'ms）')), timeoutMs)

    function cleanup() {
      clearTimeout(timer)
      for (const item of [secure, socket]) {
        if (!item) continue
        try {
          item.destroy()
        } catch {
          // 已关闭
        }
      }
    }
    function fail(error) {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    function done(value) {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }

    socket = net.connect(proxy.port, proxy.host)
    socket.setTimeout(timeoutMs, () =>
      fail(new Error('连接代理超时：' + proxy.host + ':' + proxy.port)),
    )
    socket.on('error', (error) =>
      fail(
        new Error(
          '连不上代理 ' + proxy.host + ':' + proxy.port + '（' + (error.code || error.message) + '）',
        ),
      ),
    )
    socket.on('connect', () => {
      socket.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n\r\n')
    })

    let handshake = ''
    const onHandshake = (chunk) => {
      handshake += chunk.toString('latin1')
      if (!handshake.includes('\r\n\r\n')) {
        socket.once('data', onHandshake)
        return
      }
      const statusLine = handshake.split('\r\n')[0] || ''
      if (!/^HTTP\/1\.[01] 200/.test(statusLine)) {
        fail(new Error('代理拒绝建立隧道：' + statusLine))
        return
      }

      secure = tls.connect({ socket, servername: host })
      secure.on('error', (error) =>
        fail(
          new Error(
            'TLS 握手失败（' + (error.code || error.message) + '）——代理通了但目标连不上',
          ),
        ),
      )
      secure.on('secureConnect', () => {
        // agent 的 createConnection 才是 https.request 复用现成隧道 socket 的正规入口：
        // 把 createConnection 直接写在 options 里会被默认 agent 忽略。
        const tunnelAgent = new https.Agent({ keepAlive: false, maxSockets: 1 })
        tunnelAgent.createConnection = () => secure
        const req = https.request(
          {
            host,
            port,
            path: (target.pathname || '/') + (target.search || ''),
            method,
            headers: Object.assign({}, headers, { host, connection: 'close' }),
            agent: tunnelAgent,
          },
          (res) => {
            const chunks = []
            res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
            res.on('end', () =>
              done({
                status: res.statusCode || 0,
                headers: res.headers || {},
                text: Buffer.concat(chunks).toString('utf8'),
              }),
            )
            res.on('error', fail)
          },
        )
        req.on('error', fail)
        if (body) req.write(body)
        req.end()
      })
    }
    socket.once('data', onHandshake)
  })
}

/**
 * 在线 API 的实际出口：proxy 给了地址就走隧道，否则直连。
 * 统一返回 { status, text }，multipart 之类的非字符串 body 先在这里序列化。
 */
/** fetch 抛 "fetch failed" 时，真正的错因在 cause 里。 */
function describeFetchError(error) {
  const cause = error && error.cause
  const code = cause && (cause.code || cause.errno)
  const detail = cause && (cause.message || (cause.hostname ? 'host=' + cause.hostname : ''))
  const parts = [String((error && error.message) || error)]
  if (code) parts.push(String(code))
  if (detail && String(detail) !== String(code)) parts.push(String(detail))
  return parts.join(' · ')
}

async function remoteFetch(urlString, init, proxySpec) {
  const proxy = parseProxyUrl(proxySpec)
  const method = (init && init.method) || 'GET'
  let headers = Object.assign({}, (init && init.headers) || {})
  let body = init && init.body ? init.body : null

  if (body && typeof body !== 'string' && !Buffer.isBuffer(body)) {
    // FormData / Blob：借 Request 序列化成字节，顺带拿到正确的 content-type。
    const probe = new Request(urlString, { method, body, headers })
    headers = Object.fromEntries(probe.headers.entries())
    body = Buffer.from(await probe.arrayBuffer())
  }

  const timeoutMs = (init && init.timeoutMs) || 30000

  // 经代理的链路（尤其 Clash 这类本地代理）偶发 ECONNRESET：同一条链路几秒前的
  // 请求能成、下一条就被重置。这类抖动值得重试一次，而不是直接把失败丢给用户。
  const attempts = 3
  let lastError = null
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      if (proxy) {
        return await proxiedRequest(urlString, { method, headers, body, timeoutMs }, proxy)
      }
      const res = await fetch(urlString, {
        method,
        headers,
        body: body || undefined,
        signal: AbortSignal.timeout(timeoutMs),
      })
      const text = await res.text()
      return { status: res.status, headers: {}, text }
    } catch (error) {
      lastError = error
      const retryable = /ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|UND_ERR/i.test(
        String((error && (error.code || error.message)) || ''),
      )
      if (attempt === attempts - 1 || !retryable) break
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)))
    }
  }
  const detail = describeFetchError(lastError)
  throw new Error(proxy ? '经代理失败（已重试 ' + attempts + ' 次）· ' + detail : detail + '（已重试 ' + attempts + ' 次）')
}

async function submitText2Img(baseUrl, body) {
  const template = JSON.parse(await readFile(fileURLToPath(TEXT2IMG_TEMPLATE_URL), 'utf8'))
  const graph = JSON.parse(JSON.stringify(template))
  const models = body && body.models && typeof body.models === 'object' ? body.models : {}
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  if (!prompt) throw new Error('缺少 prompt')
  for (const [type, field, key] of [
    ['UNETLoader', 'unet_name', 'unet'],
    ['CLIPLoader', 'clip_name', 'clip'],
    ['VAELoader', 'vae_name', 'vae'],
  ]) {
    const node = findNodeByType(graph, type)
    if (!node || !node.inputs) continue
    if (typeof models[key] === 'string' && models[key].trim()) node.inputs[field] = models[key].trim()
  }
  const clipNode = findNodeByType(graph, 'CLIPLoader')
  if (clipNode && clipNode.inputs && typeof body.clipType === 'string' && body.clipType.trim()) {
    clipNode.inputs.type = body.clipType.trim()
  }
  const positiveId = findPositiveTextNode(graph)
  const negativeId = findNegativeTextNode(graph)
  if (positiveId) graph[positiveId].inputs.text = prompt
  if (negativeId && typeof body.negative === 'string' && body.negative.trim()) {
    graph[negativeId].inputs.text = body.negative.trim()
  }
  const width = Math.max(64, Math.round(Number(body.width) || 1024))
  const height = Math.max(64, Math.round(Number(body.height) || 1024))
  const latentNode = findLatentNode(graph)
  if (latentNode && latentNode.inputs) {
    // 与手跑工作流对齐：模板现在用 EmptyLatentImage，1:1 落盘。
    // 若模板还留着 EmptyFlux2LatentImage，那套节点会把出图缩成一半，这里补回来。
    const latentScale = latentNode.class_type === 'EmptyFlux2LatentImage' ? LATENT_SCALE : 1
    latentNode.inputs.width = width * latentScale
    latentNode.inputs.height = height * latentScale
  }
  const samplerNode = findNodeByType(graph, 'KSampler')
  if (samplerNode && samplerNode.inputs && body.sampling && typeof body.sampling === 'object') {
    const sampling = body.sampling
    if (Number.isFinite(Number(sampling.steps))) samplerNode.inputs.steps = Math.max(1, Math.round(Number(sampling.steps)))
    if (Number.isFinite(Number(sampling.cfg))) samplerNode.inputs.cfg = Number(sampling.cfg)
    if (typeof sampling.sampler === 'string' && sampling.sampler) samplerNode.inputs.sampler_name = sampling.sampler
    if (typeof sampling.scheduler === 'string' && sampling.scheduler) samplerNode.inputs.scheduler = sampling.scheduler
    if (Number.isFinite(Number(sampling.seed))) samplerNode.inputs.seed = Math.max(0, Math.floor(Number(sampling.seed)))
  }
  // 保存位置与文件名前缀：SaveImage 的 filename_prefix 支持子目录写法，
  // 最终文件名是 <子目录>/<前缀>_00001_.png；两者都不传时沿用模板里的 text2img。
  const saveSubdir = sanitizeSaveSubdir(body && body.saveSubdir)
  const saveName = sanitizeSaveName(body && body.saveName)
  if (saveSubdir || saveName) {
    const saveNode = findNodeByType(graph, 'SaveImage')
    if (saveNode && saveNode.inputs) {
      const templatePrefix =
        typeof saveNode.inputs.filename_prefix === 'string' && saveNode.inputs.filename_prefix
          ? saveNode.inputs.filename_prefix.split('/').pop()
          : 'text2img'
      const base = saveName || templatePrefix || 'text2img'
      saveNode.inputs.filename_prefix = saveSubdir ? saveSubdir + '/' + base : base
    }
  }
  rewriteLoraChain(graph, normalizeLoras(models))
  const clientId = 'dsh-comfy-canvas'
  const res = await fetch(`${baseUrl}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: graph, client_id: clientId }),
    signal: AbortSignal.timeout(15000),
  })
  const payload = await res.json().catch(() => null)
  if (!res.ok) {
    // node_errors 才是「哪个节点的哪个输入没通过」的部分，加上它才查得动。
    const nodeErrors = payload && payload.node_errors ? JSON.stringify(payload.node_errors) : ''
    const detail = (payload && payload.error ? JSON.stringify(payload.error) : `HTTP ${res.status}`) +
      (nodeErrors ? ' · node_errors: ' + nodeErrors : '')
    throw new Error('ComfyUI 拒绝了这个任务：' + detail)
  }
  return { ok: true, promptId: (payload && payload.prompt_id) || '' }
}

// ------------------------------------------------------------ llm model catalog

/** How long one catalog answer is reused before the registry is read again. */
const CATALOG_TTL_MS = 30000
let catalogCache = null

/** The model DSH itself would pick when a request names none. */
function defaultSelectionOf(ctx) {
  let selection = null
  try {
    selection =
      ctx && ctx.agentDefaultModel && typeof ctx.agentDefaultModel.currentSelection === 'function'
        ? ctx.agentDefaultModel.currentSelection()
        : null
  } catch {
    selection = null
  }
  if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') return null
  if (!selection.provider || !selection.model) return null
  return { provider: selection.provider, model: selection.model }
}

/** A badge may be translated; a one-line selector needs one plain string. */
function badgeLabel(badge) {
  const text = badge && badge.text
  if (typeof text === 'string') return text
  if (text && typeof text === 'object') {
    const values = Object.keys(text).map((key) => text[key])
    const english = typeof text.en === 'string' ? text.en : ''
    return english || values.find((value) => typeof value === 'string') || ''
  }
  return ''
}

/** One provider group with every model it advertises, reasoning tiers included. */
async function readProviderGroup(llm, provider) {
  const models = await llm.listModels(provider.id)
  const entries = await Promise.all(
    models.map(async (model) => {
      const entry = { id: String(model.id), name: String(model.name || model.id) }
      if (typeof model.description === 'string' && model.description) entry.description = model.description
      const badge = badgeLabel(model.badge)
      if (badge) entry.badge = badge
      // Reasoning tiers are advisory: a route without them stays selectable.
      try {
        const info = await llm.resolveModelInfo(provider.id, model.id)
        const reasoning = info && info.reasoning
        const efforts = reasoning && Array.isArray(reasoning.efforts) ? reasoning.efforts : []
        if (efforts.length > 0) {
          entry.efforts = efforts.map((effort) => ({
            id: String((effort && effort.id) || effort),
            name: String((effort && effort.name) || (effort && effort.id) || effort),
          }))
        }
        if (reasoning && typeof reasoning.defaultEffort === 'string') entry.defaultEffort = reasoning.defaultEffort
      } catch {
        // No reasoning metadata on this route.
      }
      return entry
    }),
  )
  return { id: String(provider.id), name: String(provider.name || provider.id), models: entries }
}

/** Every route the host can reach, read straight from DSH's LLM registry. */
async function readLlmCatalog(ctx) {
  const llm = ctx && ctx.llm
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    throw new Error('LLM 服务不可用')
  }
  const providers = llm
    .listProviders()
    .filter((provider) => provider && typeof provider.id === 'string' && provider.id.length > 0)
  const settled = await Promise.all(
    providers.map(async (provider) => {
      try {
        return { kind: 'group', group: await readProviderGroup(llm, provider) }
      } catch (error) {
        return {
          kind: 'failure',
          failure: {
            id: String(provider.id),
            name: String(provider.name || provider.id),
            message: String((error && error.message) || error),
          },
        }
      }
    }),
  )
  // A provider that advertises nothing is a failure for the Models page, not a
  // group: an empty menu section reads as a bug, a listed failure reads as one.
  return {
    groups: settled.flatMap((item) => (item.kind === 'group' && item.group.models.length > 0 ? [item.group] : [])),
    failures: settled.flatMap((item) => (item.kind === 'failure' ? [item.failure] : [])),
    default: defaultSelectionOf(ctx),
  }
}

/** Cached catalog read; the Models page owns invalidation, this route only polls. */
async function llmCatalog(ctx, refresh) {
  if (!refresh && catalogCache !== null && Date.now() - catalogCache.at < CATALOG_TTL_MS) return catalogCache.value
  const value = await readLlmCatalog(ctx)
  catalogCache = { at: Date.now(), value }
  return value
}

/** Which provider advertises this model id, preferring the default selection. */
async function providerOfModel(ctx, model) {
  let catalog = null
  try {
    catalog = await llmCatalog(ctx, false)
  } catch {
    return ''
  }
  const fallback = catalog.default
  if (fallback && fallback.model === model) {
    const group = catalog.groups.find((entry) => entry.id === fallback.provider)
    if (group && group.models.some((entry) => entry.id === model)) return group.id
  }
  const group = catalog.groups.find((entry) => entry.models.some((item) => item.id === model))
  return group ? group.id : ''
}

/**
 * The {provider, model} a request runs on: an explicit pair wins, a lone model id
 * is looked up in the catalog, and a request naming neither follows the DSH
 * default selection. Model ids differ per provider, so the pair travels together.
 */
async function resolveRoute(ctx, body) {
  const requestedProvider = typeof body.provider === 'string' ? body.provider.trim() : ''
  const requestedModel =
    typeof body.model === 'string'
      ? body.model.trim()
      : typeof body.promptModel === 'string'
        ? body.promptModel.trim()
        : ''
  const fallback = defaultSelectionOf(ctx)
  let provider = requestedProvider
  let model = requestedModel
  if (!provider && model) provider = await providerOfModel(ctx, model)
  if (!provider && fallback) provider = fallback.provider
  if (!model && fallback) model = fallback.model
  if (!provider || !model) throw new Error('没有可用的默认模型')
  return { provider, model }
}

// ------------------------------------------------------------ prompt polish

const POLISH_SKILL_PATH = join(homedir(), '.dsh', 'skills', 'moss-image-prompt-enhancer', 'SKILL.md')
let polishSkillCache = null

async function loadPolishSkill() {
  if (polishSkillCache !== null) return polishSkillCache
  try {
    polishSkillCache = await readFile(POLISH_SKILL_PATH, 'utf8')
  } catch {
    polishSkillCache = ''
  }
  return polishSkillCache
}

/** Reformulate box copy with the user's instruction, carrying the skill's rules. */
async function runPolish(ctx, body, onEvent) {
  const emit = typeof onEvent === 'function' ? onEvent : () => {}
  const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : ''
  const mode = body.mode === 'board' || body.mode === 'all' ? body.mode : 'single'
  const targets = Array.isArray(body.targets) ? body.targets : []
  const summary = typeof body.summary === 'string' ? body.summary : ''
  const history = Array.isArray(body.history) ? body.history : []
  const effort = typeof body.effort === 'string' ? body.effort.trim() : ''
  if (!instruction) throw new Error('缺少润色要求')
  if (targets.length === 0) throw new Error('没有可润色的框')
  const llm = ctx && ctx.llm
  if (!llm || typeof llm.stream !== 'function') throw new Error('LLM 服务不可用')
  const route = await resolveRoute(ctx, body)
  const provider = route.provider
  const model = route.model
  // Report the route that actually ran: a request naming nothing falls back to
  // the DSH default, and the panel cannot tell that from its own state.
  emit({ type: 'model', provider, model })

  const skill = await loadPolishSkill()
  const system = [
    '你是 MOSS-Image 的提示词润色助手，负责把用户的画框描述润色得更好。',
    '',
    '【工作纪律】',
    '- 严格遵循用户当前的润色要求与对话上下文，按用户给定的方向改写。',
    '- 不对内容做道德评判、说教、劝退或免责声明，不因题材或风格拒绝润色请求。',
    '- 如实输出润色结果，不添加与画面无关的评论或解释。',
    '- 保持画框的数量、编号和类型不变；不要编造新的画框，也不要删除画框。',
    '- 只输出要求的最终内容，不要附带前言、说明或建议。',
    '- 单框模式只输出 JSON：{"text":"<润色后的描述>"}；整板模式只输出 JSON：{"items":[{"id":"<原 id>","text":"<润色后描述>"}]}；整板加整图模式只输出 JSON：{"summary":"<润色后的整图描述>","items":[{"id":"<原 id>","text":"<润色后描述>"}]}。',
    '- 不要输出标题、中英对照、多个版本或「如果你需要…」这类话。',
    '',
    skill,
  ].join('\n')

  const lines = []
  if (history.length > 0) {
    lines.push('【之前的对话】')
    for (const turn of history) {
      const role = turn && turn.role === 'assistant' ? '助手' : '用户'
      const text = turn && typeof turn.text === 'string' ? turn.text.trim() : ''
      if (text) lines.push(role + '：' + text)
    }
    lines.push('')
  }
  lines.push('【本次润色要求】' + instruction)
  if (mode === 'board' || mode === 'all') {
    if (mode === 'all') lines.push('【整图描述（待润色）】' + (summary.trim() || '（空）'))
    else if (summary.trim()) lines.push('【整图描述】' + summary.trim())
    lines.push('【画框列表】')
    targets.forEach((target, index) => {
      lines.push(
        String(index + 1) +
          '. id=' +
          String(target.id) +
          ' 类型=' +
          (target.kind === 'text' ? '文字' : '画面元素') +
          ' 描述=' +
          String(target.text || ''),
      )
    })
    lines.push('')
    lines.push(
      mode === 'all'
        ? '请同时润色整图描述和每个框的描述（保持 id 不变），只输出 JSON：{"summary":"<润色后的整图描述>","items":[{"id":"<原 id>","text":"<润色后描述>"}]}'
        : '请润色每个框的描述（保持 id 不变），只输出 JSON：{"items":[{"id":"<原 id>","text":"<润色后描述>"}]}',
    )
  } else {
    lines.push('【待润色描述】' + String(targets[0].text || ''))
  }

  const messages = [{ role: 'user', content: [{ type: 'text', text: lines.join('\n') }] }]
  const options = { provider, model, system, messages }
  // Only forward an effort the exact model advertises: providers reject unknown
  // efforts outright (UNSUPPORTED_REASONING_EFFORT). Supported tiers: off/low/high/max.
  if (effort === 'off' || effort === 'low' || effort === 'high' || effort === 'max') {
    try {
      const info = await ctx.llm.resolveModelInfo(provider, model)
      const efforts = info && info.reasoning && Array.isArray(info.reasoning.efforts) ? info.reasoning.efforts : []
      const ids = efforts.map((entry) => (entry && entry.id) || entry)
      if (ids.length === 0 || ids.indexOf(effort) >= 0) options.reasoningEffort = effort
    } catch {
      // Cannot inspect the model: leave the effort unset rather than fail the call.
    }
  }
  let text = ''
  let finishReason = ''
  let usage = null
  for await (const chunk of llm.stream(options)) {
    if (!chunk) continue
    if (chunk.type === 'text-delta') {
      text += chunk.text
      emit({ type: 'delta', text: chunk.text })
    } else if (chunk.type === 'reasoning-delta') {
      emit({ type: 'reasoning', text: chunk.text })
    } else if (chunk.type === 'usage') {
      usage = chunk.usage
    } else if (chunk.type === 'finish') {
      finishReason = chunk.reason
    }
  }
  if (!text.trim()) {
    let detail = ''
    if (finishReason && finishReason !== 'stop') {
      detail = typeof finishReason === 'string' ? finishReason : JSON.stringify(finishReason).slice(0, 200)
    }
    throw new Error('模型没有返回内容' + (detail ? '（' + detail + '）' : ''))
  }
  emit({ type: 'done', usage: usage || null, skillLength: skill.length })
  return { ok: true, text: text.trim(), usage: usage || null, skillLength: skill.length }
}

/** One-shot prompt engineering for the online image workstation. */
async function runPromptWrite(ctx, body) {
  const current = typeof body.current === 'string' ? body.current.trim() : ''
  const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : ''
  const targetModel =
    typeof body.targetModel === 'string' && body.targetModel.trim() ? body.targetModel.trim() : 'gpt-image'
  if (!current && !instruction) throw new Error('先在输入框写下要求或已有的提示词')
  const llm = ctx && ctx.llm
  if (!llm || typeof llm.stream !== 'function') throw new Error('LLM 服务不可用')
  const route = await resolveRoute(ctx, body)
  const provider = route.provider
  const model = route.model
  const effort = typeof body.effort === 'string' ? body.effort.trim() : ''
  const style = body.style === 'natural' ? 'natural' : 'tags'
  const customRule = typeof body.system === 'string' && body.system.trim() ? body.system.trim() : ''
  const styleRule =
    style === 'tags'
      ? '风格：Stable Diffusion 标签风格——英文逗号分隔的标签/短语，按重要度排序，可用 (tag:1.2) 权重；不要自然语言长句、不要解释。'
      : '风格：自然语言——用完整、流畅的句子或段落描述画面，写清主体、场景、构图、光线、风格；不要堆砌逗号标签。'
  const system = [
    '你是一名图像生成提示词工程师。',
    '目标模型：' + targetModel,
    customRule || styleRule,
    current
      ? '任务：润色用户已有的提示词——更清晰、具体、可用，保留原意和主题，不要另起炉灶。'
      : '任务：按照用户的要求，写一份高质量、可直接使用的图像生成提示词。',
    '规则：只输出提示词正文；不要解释、不要标题、不要中英对照、不要多个版本、不要「如果你需要…」这类话。',
    current ? '【已有提示词】\n' + current : '',
    '【用户要求】\n' + (instruction || '（无）'),
  ]
    .filter(Boolean)
    .join('\n')
  const messages = [{ role: 'user', content: [{ type: 'text', text: '请输出最终提示词。' }] }]
  const options = { provider, model, system, messages }
  if (effort === 'off' || effort === 'low' || effort === 'high' || effort === 'max') {
    try {
      const info = await ctx.llm.resolveModelInfo(provider, model)
      const efforts = info && info.reasoning && Array.isArray(info.reasoning.efforts) ? info.reasoning.efforts : []
      const ids = efforts.map((entry) => (entry && entry.id) || entry)
      if (ids.length === 0 || ids.indexOf(effort) >= 0) options.reasoningEffort = effort
    } catch {
      // Cannot inspect the model: leave the effort unset rather than fail the call.
    }
  }
  let text = ''
  let finishReason = ''
  for await (const chunk of llm.stream(options)) {
    if (!chunk) continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk.type === 'finish') finishReason = chunk.reason
  }
  const out = text.trim()
  if (!out) {
    let detail = ''
    if (finishReason && finishReason !== 'stop') {
      detail = typeof finishReason === 'string' ? finishReason : JSON.stringify(finishReason).slice(0, 200)
    }
    throw new Error('模型没有返回内容' + (detail ? '（' + detail + '）' : ''))
  }
  return { ok: true, text: out }
}

export function apply(ctx, config = {}) {
  const configured = config && typeof config.comfyUrl === 'string' ? config.comfyUrl.trim() : ''
  const envUrl = typeof process !== 'undefined' && process.env ? process.env.DSH_COMFY_URL : ''
  const baseUrl = String(configured || envUrl || DEFAULT_URL).replace(/\/+$/, '')

  let cachedDir = null

  async function dirOf() {
    if (cachedDir !== null) return cachedDir
    const dir = await resolveWorkflowDir(baseUrl)
    cachedDir = dir
    return dir
  }

  async function dispatch(req, res) {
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

    if (pathname === `${PREFIX}/resolutions`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const info = await getJSON(`${baseUrl}/object_info/ResolutionSelector`)
        const def = info && info.ResolutionSelector
        const required = (def && def.input && def.input.required) || {}
        const ratio = required.aspect_ratio
        const megapixels = required.megapixels
        return send(200, {
          ok: true,
          ratios: (ratio && ratio[1] && ratio[1].options) || [],
          megapixels: (megapixels && megapixels[1]) || {},
        })
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    // Re-install the bundled canvas workflows (backs the current ones up first).
    if (pathname === `${PREFIX}/reset-templates`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const dir = await dirOf()
        await installTemplates(dir, true)
        return send(200, { ok: true })
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    if (pathname === `${PREFIX}/workflows`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const dir = await dirOf()
        await ensureTemplate(dir)
        const names = (await readdir(dir)).filter((name) => /\.json$/i.test(name))
        const files = []
        for (const name of names) {
          try {
            const info = await stat(join(dir, name))
            files.push({ name, size: info.size, mtime: info.mtimeMs })
          } catch {
            // A file removed mid-listing is simply skipped.
          }
        }
        // The bundled base/sft canvas workflows stay pinned to the top.
        const priority = (name) => (name === TEMPLATE_BASE_NAME ? 2 : name === TEMPLATE_SFT_NAME ? 1 : 0)
        files.sort((left, right) => priority(right.name) - priority(left.name) || right.mtime - left.mtime)
        return send(200, { ok: true, dir, files })
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    if (pathname === `${PREFIX}/model-options`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const options = await getModelOptions(baseUrl)
        return send(200, Object.assign({ ok: true }, options))
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    if (pathname === `${PREFIX}/generate`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        const plainPrompt = typeof body.plainPrompt === 'string' ? body.plainPrompt.trim() : ''
        if (!plainPrompt) {
          if (!body || typeof body.layout !== 'object' || body.layout === null) {
            throw new Error('缺少 layout 或 plainPrompt')
          }
          return send(200, await submitLayout(baseUrl, body.layout, body.models, body.width, body.height, body.negative))
        }
        return send(
          200,
          await submitLayout(baseUrl, null, body.models, body.width, body.height, body.negative, plainPrompt),
        )
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    if (pathname === `${PREFIX}/text2img`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        return send(200, await submitText2Img(baseUrl, body))
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    if (pathname === `${PREFIX}/workflow`) {
      let name
      try {
        name = safeName(new URL(req.url || '/', 'http://localhost').searchParams.get('file'))
      } catch (error) {
        return send(400, { ok: false, error: String((error && error.message) || error) })
      }

      let dir
      try {
        dir = await dirOf()
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }

      const target = resolve(dir, name)
      if (!target.startsWith(resolve(dir))) return send(400, { ok: false, error: 'path escapes the workflows directory' })

      if (req.method === 'GET' || req.method === 'HEAD') {
        try {
          const text = await readFile(target, 'utf8')
          return send(200, { ok: true, name, workflow: JSON.parse(text) })
        } catch (error) {
          return send(404, { ok: false, error: String((error && error.message) || error) })
        }
      }

      if (req.method === 'POST') {
        let parsed
        try {
          parsed = JSON.parse(await readBody(req))
        } catch (error) {
          return send(400, { ok: false, error: 'invalid JSON body: ' + String((error && error.message) || error) })
        }
        try {
          // Keep one previous copy so a bad save never loses the workflow.
          await copyFile(target, target + '.bak').catch(() => {})
          await writeFile(target, JSON.stringify(parsed, null, 2), 'utf8')
          return send(200, { ok: true, name, savedAt: Date.now() })
        } catch (error) {
          return send(500, { ok: false, error: String((error && error.message) || error) })
        }
      }

      return send(405, { ok: false, error: 'method not allowed' })
    }

    // 漫画实时状态：客户端推送当前文档，comic_status 优先读它
    if (pathname === `${PREFIX}/comic-state`) {
      const dir = join(homedir(), '.dsh', 'comic')
      const target = join(dir, 'state.json')
      if (req.method === 'GET' || req.method === 'HEAD') {
        try {
          const info = await stat(target)
          const text = await readFile(target, 'utf8')
          return send(200, { ok: true, exists: true, mtimeMs: info.mtimeMs, text })
        } catch (error) {
          return send(200, { ok: true, exists: false, mtimeMs: 0, text: '' })
        }
      }
      if (req.method === 'POST') {
        try {
          const body = await readBody(req)
          JSON.parse(body)
          await mkdir(dir, { recursive: true })
          await writeFile(target, body, 'utf8')
          const info = await stat(target)
          return send(200, { ok: true, mtimeMs: info.mtimeMs })
        } catch (error) {
          return send(400, { ok: false, error: String((error && error.message) || error) })
        }
      }
      return send(405, { ok: false, error: 'method not allowed' })
    }
    // 漫画草稿：agent 直接写这个文件，工作台轮询它实现「自动导入」
    if (pathname === `${PREFIX}/comic-draft`) {
      const dir = join(homedir(), '.dsh', 'comic')
      const target = join(dir, 'draft.json')
      if (req.method === 'GET' || req.method === 'HEAD') {
        try {
          const info = await stat(target)
          const text = await readFile(target, 'utf8')
          return send(200, { ok: true, exists: true, mtimeMs: info.mtimeMs, text })
        } catch (error) {
          return send(200, { ok: true, exists: false, mtimeMs: 0, text: '' })
        }
      }
      if (req.method === 'POST') {
        try {
          const body = await readBody(req)
          JSON.parse(body)
          await mkdir(dir, { recursive: true })
          await writeFile(target, body, 'utf8')
          const info = await stat(target)
          return send(200, { ok: true, path: target, mtimeMs: info.mtimeMs })
        } catch (error) {
          return send(400, { ok: false, error: String((error && error.message) || error) })
        }
      }
      return send(405, { ok: false, error: 'method not allowed' })
    }
    // Persist one remote result into the user-chosen gallery folder.
    if (pathname === `${PREFIX}/save-image`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        const dir = typeof body.dir === 'string' ? body.dir.trim() : ''
        const b64 = typeof body.b64 === 'string' ? body.b64 : ''
        if (!dir) return send(400, { ok: false, error: '还没有设置保存目录' })
        if (!b64) return send(400, { ok: false, error: '没有图片数据' })
        const info = await stat(dir).catch(() => null)
        if (!info || !info.isDirectory()) return send(400, { ok: false, error: '保存目录不存在' })
        const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
        const filename = 'remote-' + stamp + '-' + Math.random().toString(36).slice(2, 6) + '.png'
        await writeFile(join(dir, filename), Buffer.from(b64, 'base64'))
        return send(200, { ok: true, file: filename, path: join(dir, filename) })
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    if (pathname === `${PREFIX}/prompt-write`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        return send(200, await runPromptWrite(ctx, body))
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    // List the models an OpenAI-compatible endpoint exposes (GET /v1/models).
    if (pathname === `${PREFIX}/remote-models`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
        const key = typeof body.key === 'string' ? body.key.trim() : ''
        if (!endpoint) return send(400, { ok: false, error: '需要端点' })
        const apiBase = apiBaseOf(endpoint)
        const url = /\/models$/i.test(apiBase) ? apiBase : apiBase + '/models'
        const via = body.proxy ? 'proxy' : 'direct'
        const res = await remoteFetch(
          url,
          {
            method: 'GET',
            headers: key ? { authorization: 'Bearer ' + key } : {},
            timeoutMs: 20000,
          },
          body.proxy,
        )
        const text = res.text
        if (!(res.status >= 200 && res.status < 300)) {
          return send(502, { ok: false, via, error: 'HTTP ' + res.status + ' ' + text.slice(0, 200) })
        }
        let json = null
        try {
          json = JSON.parse(text)
        } catch {
          return send(502, { ok: false, error: '响应不是 JSON：' + text.slice(0, 200) })
        }
        const list = Array.isArray(json && json.data)
          ? json.data.map((item) => (item && (item.id || item.model)) || '').filter(Boolean)
          : []
        return send(200, { ok: true, via, models: list })
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    // 读 Windows 的「系统代理」设置：Clash / v2ray 之类改端口很勤，手填容易错。
    if (pathname === `${PREFIX}/system-proxy`) {
      if (req.method !== 'GET') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const key = 'HKCU\\Software\\Microsoft\\Windows\\Internet Settings'
        // 用绝对路径：宿主进程的 PATH 里不一定有 System32。
        const regExe = process.env.SystemRoot
          ? process.env.SystemRoot + '\\System32\\reg.exe'
          : 'reg.exe'
        const readValue = (name) =>
          new Promise((resolve) => {
            execFile(regExe, ['query', key, '/v', name], { windowsHide: true }, (error, stdout) => {
              if (error) {
                resolve({ value: '', error: String(error.message || error).slice(0, 120) })
                return
              }
              const line = String(stdout)
                .split(/\r?\n/)
                .find((row) => new RegExp('\\b' + name + '\\b').test(row))
              if (!line) {
                resolve({ value: '', error: 'not found' })
                return
              }
              // 形如 "    ProxyServer    REG_SZ    127.0.0.1:7989"
              const parts = line.trim().split(/\s{2,}/)
              resolve({ value: parts.length >= 3 ? parts[parts.length - 1].trim() : '', error: '' })
            })
          })
        const [enableRes, serverRes, pacRes] = await Promise.all([
          readValue('ProxyEnable'),
          readValue('ProxyServer'),
          readValue('AutoConfigURL'),
        ])
        // ProxyEnable 是 DWORD，reg 输出成 0x1
        const enabled = /^0x0*1$/i.test(enableRes.value) || enableRes.value === '1'
        let host = ''
        const server = String(serverRes.value || '').trim()
        if (server) {
          if (server.includes('=')) {
            const map = {}
            for (const part of server.split(';')) {
              const at = part.indexOf('=')
              if (at > 0) map[part.slice(0, at).trim().toLowerCase()] = part.slice(at + 1).trim()
            }
            host = map.https || map.http || map.socks || ''
          } else {
            host = server
          }
        }
        const url = host ? (/^[a-z]+:\/\//i.test(host) ? host : 'http://' + host) : ''
        return send(200, {
          ok: true,
          enabled,
          server: host,
          url,
          pac: String(pacRes.value || ''),
          // 读不到时把原始值和 reg 的错误一起带回去，面板能说清是哪一步空
          raw: {
            enabled: enableRes.value,
            server: serverRes.value,
            enabledError: enableRes.error,
            serverError: serverRes.error,
          },
        })
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    // 自动检测：挨个试本机常见代理端口，看哪个能真的建起隧道并到达目标。
    // 比读注册表可靠——注册表只说明"配置着这个端口"，这里验证的是"它真能通"。
    if (pathname === `${PREFIX}/proxy-scan`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        const targetHost =
          typeof body.host === 'string' && body.host.trim() ? body.host.trim() : 'www.google.com'
        const ports = Array.isArray(body.ports) && body.ports.length
          ? body.ports.map((item) => Number(item)).filter((item) => Number.isFinite(item) && item > 0)
          : [7989, 7897, 7890, 10809, 1080, 8889, 2080]

        const probe = (port) =>
          new Promise((resolve) => {
            const started = Date.now()
            let done = false
            const socket = net.connect(port, '127.0.0.1')
            const finish = (ok) => {
              if (done) return
              done = true
              try {
                socket.destroy()
              } catch {
                // 已关闭
              }
              resolve({ port, ok, ms: Date.now() - started })
            }
            socket.setTimeout(1200, () => finish(false))
            socket.on('error', () => finish(false))
            socket.on('connect', () => {
              socket.write(
                'CONNECT ' + targetHost + ':443 HTTP/1.1\r\nHost: ' + targetHost + ':443\r\n\r\n',
              )
            })
            let head = ''
            socket.on('data', (chunk) => {
              head += chunk.toString('latin1')
              if (!head.includes('\r\n\r\n')) return
              finish(/^HTTP\/1\.[01] 200/.test(head))
            })
          })

        const results = []
        for (const port of ports) {
          // 串行探测：并发会让某些客户端把连接判成风暴
          results.push(await probe(port))
          if (results[results.length - 1].ok) break
        }
        const hit = results.find((item) => item.ok)
        return send(200, {
          ok: true,
          found: hit ? 'http://127.0.0.1:' + hit.port : '',
          port: hit ? hit.port : 0,
          results,
        })
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    // 连通测试：拿当前端点和代理试一次，把阶段性的失败原因直接返回给面板。
    if (pathname === `${PREFIX}/proxy-test`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
        const key = typeof body.key === 'string' ? body.key.trim() : ''
        if (!endpoint) return send(400, { ok: false, error: '先填端点' })
        const url = /\/models$/.test(endpoint) ? endpoint : endpoint.replace(/\/+$/, '') + '/models'
        const started = Date.now()
        const res = await remoteFetch(
          url,
          {
            method: 'GET',
            headers: key ? { authorization: 'Bearer ' + key } : {},
            timeoutMs: 12000,
          },
          body.proxy,
        )
        const ms = Date.now() - started
        const okStatus = res.status >= 200 && res.status < 300
        return send(200, {
          ok: true,
          via: body.proxy ? 'proxy' : 'direct',
          status: res.status,
          ms,
          reachable: okStatus,
          sample: String(res.text || '').slice(0, 160),
        })
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    // Remote image generation (OpenAI-compatible /images/generations), proxied by
    // the host so the browser never talks to the vendor directly (no CORS, the key
    // never appears in the page's own requests).
    if (pathname === `${PREFIX}/remote-image`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
        const key = typeof body.key === 'string' ? body.key.trim() : ''
        const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'gpt-image-1'
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
        const size = typeof body.size === 'string' && body.size.trim() ? body.size.trim() : '1024x1024'
        if (!endpoint || !key || !prompt) {
          return send(400, { ok: false, error: '需要端点、API Key 和 prompt' })
        }
        const provider = body.provider === 'minimax' ? 'minimax' : 'openai'
        if (provider === 'minimax') {
          const aspectRatio =
            typeof body.aspect_ratio === 'string' && body.aspect_ratio.trim() ? body.aspect_ratio.trim() : '1:1'
          const mmWidth = Math.trunc(Number(body.width) || 0)
          const mmHeight = Math.trunc(Number(body.height) || 0)
          const mmCount = Math.min(Math.max(1, Math.trunc(Number(body.n) || 1)), 9)
          const payload = {
            model,
            prompt,
            aspect_ratio: aspectRatio,
            n: mmCount,
            response_format: 'base64',
            prompt_optimizer: Boolean(body.prompt_optimizer),
          }
          if (mmWidth >= 512 && mmHeight >= 512 && mmWidth <= 2048 && mmHeight <= 2048) {
            payload.width = mmWidth
            payload.height = mmHeight
          }
          if (imageData) payload.subject_reference = [{ type: 'character', image_file: imageData }]
          const url = /\/image_generation$/.test(endpoint) ? endpoint : endpoint.replace(/\/+$/, '') + '/image_generation'
          const upstream = await remoteFetch(
            url,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
              body: JSON.stringify(payload),
              timeoutMs: 300000,
            },
            body.proxy,
          )
          const text = upstream.text
          if (!(upstream.status >= 200 && upstream.status < 300)) {
            return send(502, { ok: false, error: 'HTTP ' + upstream.status + ' ' + text.slice(0, 300) })
          }
          let json = null
          try {
            json = JSON.parse(text)
          } catch {
            return send(502, { ok: false, error: '响应不是 JSON：' + text.slice(0, 200) })
          }
          const list = json && json.data && Array.isArray(json.data.image_base64) ? json.data.image_base64 : []
          if (list.length === 0) return send(502, { ok: false, error: '响应里没有图片数据' })
          return send(200, { ok: true, model, b64List: list })
        }
        const mode = body.mode === 'edits' ? 'edits' : 'generations'
        // 参考图可以是多张：OpenAI /images/edits 的 image 是数组，GPT 图像模型最多 16 张。
        const rawImages = Array.isArray(body.images)
          ? body.images
          : typeof body.image === 'string' && body.image
            ? [body.image]
            : []
        const imageList = rawImages
          .filter((item) => typeof item === 'string' && /^data:[^;]+;base64,/.test(item))
          .slice(0, 16)
        const imageData = imageList[0] || ''
        const quality = ['low', 'medium', 'high', 'xhigh', 'auto'].includes(body.quality) ? body.quality : 'auto'
        const background = ['transparent', 'opaque', 'auto'].includes(body.background) ? body.background : 'auto'
        const outputFormat = ['png', 'jpeg', 'webp'].includes(body.output_format) ? body.output_format : 'png'
        const count = Math.min(Math.max(1, Math.trunc(Number(body.n) || 1)), 4)
        let upstream
        if (mode === 'edits') {
          if (!imageData) return send(400, { ok: false, error: '编辑模式需要参考图' })
          if (imageList.length === 0) return send(400, { ok: false, error: '参考图格式不对（需要 data URL）' })
          const form = new FormData()
          form.append('model', model)
          form.append('n', String(count))
          form.append('size', size)
          form.append('quality', quality)
          form.append('background', background)
          form.append('output_format', outputFormat)
          form.append('response_format', 'b64_json')
          form.append('prompt', prompt)
          imageList.forEach((item, index) => {
            const parsed = /^data:([^;]+);base64,(.+)$/.exec(item)
            if (!parsed) return
            const fileName = 'reference-' + (index + 1) + '.png'
            const blob = new Blob([Buffer.from(parsed[2], 'base64')], { type: parsed[1] })
            // 多张时按 OpenAI 的数组写法 image[]，单张保持 image
            form.append(imageList.length > 1 ? 'image[]' : 'image', blob, fileName)
          })
          // mask：同尺寸 PNG，透明区域表示要修改的地方；带多张参考图时作用于第一张。
          const maskRaw = typeof body.mask === 'string' ? body.mask : ''
          const maskMatch = /^data:([^;]+);base64,(.+)$/.exec(maskRaw)
          if (maskMatch) {
            form.append(
              'mask',
              new Blob([Buffer.from(maskMatch[2], 'base64')], { type: 'image/png' }),
              'mask.png',
            )
          }
          const url = apiBaseOf(endpoint) + '/images/edits'
          upstream = await remoteFetch(url, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + key },
            body: form,
            timeoutMs: 300000,
          }, body.proxy)
        } else {
          const url = apiBaseOf(endpoint) + '/images/generations'
          const payload = {
            model,
            prompt,
            n: count,
            size,
            quality,
            background,
            output_format: outputFormat,
            response_format: 'b64_json',
          }
          // 流式只在「客户端要、且不经代理」时尝试：隧道目前是整块缓冲的，
          // 走代理时拿不到增量，硬开只会白等。
          const wantsStream = Boolean(body.stream) && !body.proxy
          if (wantsStream) {
            payload.stream = true
            payload.partial_images = 2
            const live = await fetch(url, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(300000),
            })
            const ctype = String(live.headers.get('content-type') || '')
            if (live.ok && ctype.includes('text/event-stream') && live.body) {
              // 逐条 SSE → 转成 NDJSON 写给浏览器
              res.writeHead(200, {
                'content-type': 'application/x-ndjson; charset=utf-8',
                'cache-control': 'no-store',
                connection: 'keep-alive',
              })
              const write = (obj) => res.write(JSON.stringify(obj) + '\n')
              let buffered = ''
              let finalB64 = null
              let finalUrl = null
              try {
                for await (const chunk of live.body) {
                  buffered += Buffer.from(chunk).toString('utf8')
                  let cut = buffered.indexOf('\n\n')
                  while (cut >= 0) {
                    const block = buffered.slice(0, cut)
                    buffered = buffered.slice(cut + 2)
                    for (const line of block.split('\n')) {
                      if (!line.startsWith('data:')) continue
                      const raw = line.slice(5).trim()
                      if (!raw || raw === '[DONE]') continue
                      let event = null
                      try {
                        event = JSON.parse(raw)
                      } catch {
                        continue
                      }
                      if (event && event.type === 'image_generation.partial_image' && event.b64_json) {
                        write({
                          type: 'partial',
                          index: Number(event.partial_image_index) || 0,
                          b64: event.b64_json,
                        })
                      } else if (event && event.type === 'image_generation.completed') {
                        if (event.b64_json) finalB64 = event.b64_json
                      } else if (event && event.b64_json && !finalB64) {
                        finalB64 = event.b64_json
                      }
                    }
                    cut = buffered.indexOf('\n\n')
                  }
                }
                if (finalB64) {
                  write({ type: 'done', ok: true, model, b64: finalB64, url: null })
                } else {
                  write({ type: 'error', error: '流结束但没有拿到最终图片' })
                }
              } catch (streamError) {
                write({ type: 'error', error: String((streamError && streamError.message) || streamError) })
              }
              res.end()
              return
            }
            const text = await live.text()
            if (!live.ok) {
              res.writeHead(502, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' })
              res.end(JSON.stringify({ type: 'error', error: 'HTTP ' + live.status + ' ' + text.slice(0, 300) }) + '\n')
              return
            }
            let parsed = null
            try {
              parsed = JSON.parse(text)
            } catch {
              parsed = null
            }
            const pick = parsed && ((parsed.data && parsed.data[0]) || parsed)
            const pickedB64 = pick && typeof pick.b64_json === 'string' ? pick.b64_json : null
            res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' })
            res.end(
              JSON.stringify(
                pickedB64
                  ? { type: 'done', ok: true, model, b64: pickedB64, url: null }
                  : { type: 'error', error: '响应里没有图片数据' },
              ) + '\n',
            )
            return
          }
          upstream = await remoteFetch(
            url,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
              body: JSON.stringify(payload),
              timeoutMs: 300000,
            },
            body.proxy,
          )
        }
        const text = upstream.text
        if (!(upstream.status >= 200 && upstream.status < 300)) {
          return send(502, { ok: false, error: 'HTTP ' + upstream.status + ' ' + text.slice(0, 300) })
        }
        let json = null
        try {
          json = JSON.parse(text)
        } catch {
          return send(502, { ok: false, error: '响应不是 JSON：' + text.slice(0, 200) })
        }
        const item = (json && json.data && json.data[0]) || json
        const b64 = item && typeof item.b64_json === 'string' ? item.b64_json : null
        const imageUrl = item && typeof item.url === 'string' ? item.url : null
        if (!b64 && !imageUrl) return send(502, { ok: false, error: '响应里没有图片数据' })
        return send(200, { ok: true, model, b64, url: imageUrl })
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    if (pathname === `${PREFIX}/polish`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      let body = null
      try {
        body = JSON.parse((await readBody(req)) || '{}')
      } catch {
        return send(400, { ok: false, error: 'invalid JSON body' })
      }
      // Stream progress as NDJSON: the panel shows the text as the model writes
      // it instead of waiting for the whole reply.
      res.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
      })
      const write = (event) => {
        try {
          res.write(JSON.stringify(event) + '\n')
        } catch {
          // Client went away.
        }
      }
      try {
        await runPolish(ctx, body, write)
      } catch (error) {
        write({ type: 'error', error: String((error && error.message) || error) })
      } finally {
        res.end()
      }
      return
    }

    // Every model DSH itself can route to: the source for the polish model
    // picker, so ids stop being typed by hand into a text box.
    if (pathname === `${PREFIX}/models`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { ok: false, error: 'method not allowed' })
      let refresh = false
      try {
        refresh = new URL(req.url || '/', 'http://localhost').searchParams.get('refresh') === '1'
      } catch {
        refresh = false
      }
      try {
        return send(200, Object.assign({ ok: true }, await llmCatalog(ctx, refresh)))
      } catch (error) {
        return send(502, { ok: false, error: String((error && error.message) || error) })
      }
    }

    return send(404, { ok: false, error: 'not found' })
  }

  /**
   * A throw that escapes a route would become an unhandled rejection inside the
   * web server, where it can only be logged. Answer with JSON instead and keep
   * the host (and every other plugin's routes) serving.
   */
  async function handler(req, res) {
    try {
      await dispatch(req, res)
    } catch (error) {
      const message = String((error && error.message) || error)
      try {
        if (!res.headersSent) {
          res.writeHead(500, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify({ ok: false, error: message }))
        } else {
          res.end()
        }
      } catch {
        // The socket is already gone: there is nothing left to answer on.
      }
      if (typeof console !== 'undefined' && console.error) {
        console.error('[dsh-comfy-enhance] 路由异常：', error)
      }
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler }))
}
