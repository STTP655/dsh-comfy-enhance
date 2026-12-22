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
import { createMossCollabBridge, registerMossAgentTools } from './moss-collab.js'
import { createStageOverlayStore, STAGE_OVERLAY_MAX_BYTES } from './stage-overlay.js'

const DEFAULT_URL = 'http://127.0.0.1:8188'
const TIMEOUT_MS = 4000
const MAX_REMOTE_IMAGE_BYTES = 64 * 1024 * 1024
const PREFIX = '/plugin/comfy-canvas'
const MAX_BODY = 16 * 1024 * 1024
const MAX_STAGE_OVERLAY_BODY = Math.ceil(STAGE_OVERLAY_MAX_BYTES / 3) * 4 + 1024 * 1024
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

async function readBody(req, maxBytes = MAX_BODY) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) throw new Error('request body too large')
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
            let total = 0
            res.on('data', (chunk) => {
              const part = Buffer.from(chunk)
              total += part.length
              if (options && options.binary && total > MAX_REMOTE_IMAGE_BYTES) {
                const tooBig = new Error('上游响应超过 ' + Math.round(MAX_REMOTE_IMAGE_BYTES / 1048576) + 'MB')
                tooBig.code = 'IMAGE_TOO_LARGE'
                res.destroy(tooBig)
                fail(tooBig)
                return
              }
              chunks.push(part)
            })
            res.on('end', () => {
              const raw = Buffer.concat(chunks)
              const result = { status: res.statusCode || 0, headers: res.headers || {} }
              if (options && options.binary) result.bytes = raw
              else result.text = raw.toString('utf8')
              done(result)
            })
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

/** 下载上游返回的图片 URL。浏览器不直连厂商，所以代理也必须在这里生效。 */
async function remoteFetchBuffer(urlString, proxySpec, timeoutMs = 120000) {
  const proxy = parseProxyUrl(proxySpec)
  try {
    if (proxy) {
      return await proxiedRequest(
        urlString,
        { method: 'GET', headers: { accept: 'image/*,*/*;q=0.8' }, binary: true, timeoutMs },
        proxy,
      )
    }
    const res = await fetch(urlString, {
      headers: { accept: 'image/*,*/*;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    })
    const declared = Number(res.headers.get('content-length') || 0)
    if (Number.isFinite(declared) && declared > MAX_REMOTE_IMAGE_BYTES) {
      throw new Error('图片超过 ' + Math.round(MAX_REMOTE_IMAGE_BYTES / 1048576) + 'MB')
    }
    const bytes = Buffer.from(await res.arrayBuffer())
    if (bytes.length > MAX_REMOTE_IMAGE_BYTES) {
      throw new Error('图片超过 ' + Math.round(MAX_REMOTE_IMAGE_BYTES / 1048576) + 'MB')
    }
    return { status: res.status, headers: res.headers, bytes }
  } catch (error) {
    if (error && error.code === 'IMAGE_TOO_LARGE') throw error
    throw new Error('下载生成图失败：' + describeFetchError(error))
  }
}

/**
 * 在线 API 的模型族识别。只把 GPT Image 当作支持 OpenAI 扩展参数和流式的族；
 * 聚合站里的 Nano Banana / Seedream / MiniMax / Midjourney 走保守的通用协议。
 */
export function onlineModelProfile(model) {
  const id = String(model || '').trim()
  let family = 'generic'
  if (/^gpt-image(?:$|[-_.])/i.test(id)) family = 'gpt-image'
  else if (/^nano-banana(?:$|[-_.])/i.test(id)) family = 'nano-banana'
  else if (/^(?:doubao[-_])?seedream(?:$|[-_.])/i.test(id)) family = 'seedream'
  else if (/^minimax(?:$|[-_.])/i.test(id) && /image/i.test(id)) family = 'minimax'
  else if (/^midjourney(?:$|[-_.\s])/i.test(id)) family = 'midjourney'
  const labels = {
    'gpt-image': 'GPT Image',
    'nano-banana': 'Nano Banana',
    seedream: 'Seedream',
    minimax: 'MiniMax（OpenAI 兼容）',
    midjourney: 'Midjourney',
    generic: '通用 OpenAI 兼容',
  }
  return {
    family,
    label: labels[family],
    richParams: family === 'gpt-image',
    canTryStream: family === 'gpt-image',
  }
}

/** 文生图请求体：非 GPT 模型不发送质量、背景、输出格式、response_format 等扩展字段。 */
export function buildOpenAiImagePayload(body) {
  const source = body && typeof body === 'object' ? body : {}
  const model = typeof source.model === 'string' && source.model.trim() ? source.model.trim() : 'gpt-image-1'
  const prompt = typeof source.prompt === 'string' ? source.prompt : ''
  const size = typeof source.size === 'string' && source.size.trim() ? source.size.trim() : '1024x1024'
  const profile = onlineModelProfile(model)
  const count = Math.min(Math.max(1, Math.trunc(Number(source.n) || 1)), 4)
  const payload = { model, prompt, n: count }
  if (profile.richParams || size !== 'auto') payload.size = size
  if (profile.richParams) {
    payload.quality = ['low', 'medium', 'high', 'xhigh', 'auto'].includes(source.quality) ? source.quality : 'auto'
    payload.background = ['transparent', 'opaque', 'auto'].includes(source.background)
      ? source.background
      : 'auto'
    payload.output_format = ['png', 'jpeg', 'webp'].includes(source.output_format)
      ? source.output_format
      : 'png'
    payload.response_format = 'b64_json'
  }
  return payload
}

const RETRY_FIELD_ALIASES = {
  stream: ['stream', 'streaming'],
  partial_images: ['partial_images', 'partialImages'],
  output_format: ['output_format', 'outputFormat'],
  background: ['background'],
  quality: ['quality'],
  response_format: ['response_format', 'responseFormat'],
  size: ['size'],
  n: ['n'],
}

function errorMentionsField(raw, aliases) {
  return aliases.some((alias) => {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp('(?:^|[^a-zA-Z0-9_])' + escaped + '(?:$|[^a-zA-Z0-9_])', 'i').test(raw)
  })
}

/**
 * 上游明确以 400/422 拒绝某个可选字段时，返回去掉这些字段后的重试请求体。
 * 只处理“参数不支持/无效”类错误；认证、余额、内容审核等错误原样返回，避免盲目重试。
 */
export function nextImagePayloadAfterRejection(payload, status, errorText) {
  if (![400, 422].includes(Number(status))) return null
  const raw = String(errorText || '')
  const rejectsParameter =
    /不支持|不支援|请关闭|关闭\s*(?:stream|流式)|not\s+support|doesn['’]t\s+support|unsupported|not\s+allowed|unrecognized|unknown|invalid|unexpected|extra\s+(?:field|input|param|parameter)|must\s+(?:be|not|match)|should\s+be|can\s+only|only\s+support|cannot|can['’]t|not\s+valid|无效|未知|多余|不允许|只支持|必须/i.test(
      raw,
    )
  if (!rejectsParameter) return null
  const next = Object.assign({}, payload)
  let changed = false
  if (Object.prototype.hasOwnProperty.call(next, 'stream') && errorMentionsField(raw, RETRY_FIELD_ALIASES.stream)) {
    delete next.stream
    if (Object.prototype.hasOwnProperty.call(next, 'partial_images')) delete next.partial_images
    changed = true
  }
  for (const [field, aliases] of Object.entries(RETRY_FIELD_ALIASES)) {
    if (field === 'stream' || !Object.prototype.hasOwnProperty.call(next, field)) continue
    if (!errorMentionsField(raw, aliases)) continue
    delete next[field]
    changed = true
  }
  if (changed && !Object.prototype.hasOwnProperty.call(next, 'stream')) delete next.partial_images
  return changed ? next : null
}

function messageFromErrorValue(value) {
  if (typeof value === 'string') return value.trim()
  if (!value || typeof value !== 'object') return ''
  for (const key of ['message', 'msg', 'detail', 'error_msg', 'errorMsg', 'error']) {
    const found = messageFromErrorValue(value[key])
    if (found) return found
  }
  return ''
}

/** 提取上游 JSON/文本错误中的人类可读说明。 */
export function extractUpstreamDetail(raw) {
  const text = String(raw == null ? '' : raw).trim()
  if (!text) return ''
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  if (parsed && typeof parsed === 'object') {
    for (const key of ['error', 'message', 'msg', 'detail', 'error_msg', 'errorMsg']) {
      const found = messageFromErrorValue(parsed[key])
      if (found) return found.replace(/\s+/g, ' ').trim().slice(0, 800)
    }
  }
  const plain = text
    .replace(/^data:\s*/i, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.slice(0, 800)
}

export function formatUpstreamError(status, raw) {
  const detail = extractUpstreamDetail(raw)
  return '上游 HTTP ' + status + (detail ? '：' + detail : '（无错误说明）')
}

function safeImageMime(value) {
  const found = /^image\/[a-z0-9.+-]+/i.exec(String(value || '').trim().toLowerCase())
  let mime = found ? found[0] : ''
  if (mime === 'image/jpg') mime = 'image/jpeg'
  if (mime === 'image/x-ms-bmp') mime = 'image/bmp'
  return mime
}

function imageMimeOfBytes(bytes) {
  if (!bytes || bytes.length < 3) return ''
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 32))
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && b.subarray(0, 6).toString('ascii').match(/^GIF8[79]a$/)) return 'image/gif'
  if (b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  if (b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp'
  if (b.length >= 12 && b.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = b.subarray(8, 12).toString('ascii')
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
    if (brand === 'heic' || brand === 'heix' || brand === 'hevc') return 'image/heic'
  }
  return ''
}

function imageMimeOfBase64(text) {
  try {
    const sample = Buffer.from(String(text || '').replace(/\s+/g, '').slice(0, 256), 'base64')
    return imageMimeOfBytes(sample)
  } catch {
    return ''
  }
}

function normalizedImageBase64(raw, declaredMime = '') {
  let text = String(raw || '').trim()
  if (!text) return null
  let mime = safeImageMime(declaredMime)
  if (/^data:image\//i.test(text)) {
    const matched = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(text)
    if (!matched) return null
    mime = safeImageMime(matched[1])
    text = text.slice(matched[0].length)
  }
  text = text.replace(/\s+/g, '')
  if (!text || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) return null
  if (!mime) mime = imageMimeOfBase64(text)
  return { b64: text, mime: mime || '' }
}

function headerValue(headers, name) {
  if (!headers) return ''
  if (typeof headers.get === 'function') return String(headers.get(name) || '')
  return String(headers[name] || headers[name.toLowerCase()] || '')
}

const IMAGE_PENDING_STATUSES = new Set([
  'queued',
  'queueing',
  'pending',
  'processing',
  'running',
  'in_progress',
  'in-progress',
  'starting',
  'submitted',
  'waiting',
  'generating',
  'created',
])
const IMAGE_FAILED_STATUSES = new Set(['failed', 'failure', 'error', 'cancelled', 'canceled', 'timeout', 'expired', 'rejected'])

function rootLooksLikeImageTask(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return null
  const status =
    typeof node.status === 'string'
      ? node.status.toLowerCase()
      : typeof node.task_status === 'string'
        ? node.task_status.toLowerCase()
        : typeof node.state === 'string'
          ? node.state.toLowerCase()
          : ''
  const taskKeyId = typeof node.task_id === 'string' ? node.task_id : typeof node.taskId === 'string' ? node.taskId : ''
  const pollUrl =
    typeof node.poll_url === 'string'
      ? node.poll_url
      : typeof node.pollUrl === 'string'
        ? node.pollUrl
        : typeof node.status_url === 'string'
          ? node.status_url
          : typeof node.statusUrl === 'string'
            ? node.statusUrl
            : typeof node.get_url === 'string'
              ? node.get_url
              : typeof node.getUrl === 'string'
                ? node.getUrl
                : ''
  const id =
    taskKeyId ||
    (typeof node.id === 'string' || typeof node.id === 'number' ? String(node.id) : '') ||
    (typeof node.taskId === 'string' ? node.taskId : '')
  if (!taskKeyId && !pollUrl && !IMAGE_PENDING_STATUSES.has(status) && !IMAGE_FAILED_STATUSES.has(status)) return null
  return { id, pollUrl, status }
}

/** 识别“先返回任务、再轮询取图”的响应；普通同步响应返回 null。 */
export function extractImageTask(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const roots = [payload, payload.data, payload.result, payload.output].filter(
    (item) => item && typeof item === 'object' && !Array.isArray(item),
  )
  let info = null
  for (const root of roots) {
    const found = rootLooksLikeImageTask(root)
    if (!found || (!found.id && !found.pollUrl && !found.status)) continue
    info = info || { id: '', pollUrl: '', status: '' }
    if (found.id) info.id = found.id
    if (found.pollUrl) info.pollUrl = found.pollUrl
    if (found.status) info.status = found.status
  }
  if (info) {
    // OneAPI/NewAPI style wrappers may nest urls.get instead of exposing poll_url.
    for (const root of roots) {
      const nested = (root.urls && (root.urls.get || root.urls.self)) || (root.links && root.links.self)
      if (!info.pollUrl && typeof nested === 'string') info.pollUrl = nested
    }
  }
  if (!info) return null
  if (!info.id && !info.pollUrl) return null
  return info
}

/** 把 OpenAI Images、MiniMax 兼容壳和常见的 choices/嵌套结果统一成 b64 或 URL 列表。 */
export function extractImageSources(payload) {
  const out = []
  if (!payload) return out
  const task = extractImageTask(payload)
  if (task && (IMAGE_PENDING_STATUSES.has(task.status) || IMAGE_FAILED_STATUSES.has(task.status))) return out
  const seen = new Set()
  const pushAsset = (asset) => {
    if (!asset || out.length >= 16) return
    const key = asset.b64 ? 'b64:' + asset.b64 : asset.url ? 'url:' + asset.url : ''
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push(asset)
  }
  const addString = (value, mime = '') => {
    if (typeof value !== 'string') return false
    const text = value.trim()
    if (!text) return false
    if (/^data:image\//i.test(text)) {
      const normalized = normalizedImageBase64(text, mime)
      if (normalized) pushAsset(normalized)
      return Boolean(normalized)
    }
    if (/^https?:\/\//i.test(text) || text.startsWith('/')) {
      pushAsset({ url: text })
      return true
    }
    if (text.length >= 64 && /^[A-Za-z0-9+/_=\r\n]+$/.test(text)) {
      const normalized = normalizedImageBase64(text, mime)
      if (normalized) pushAsset(normalized)
      return Boolean(normalized)
    }
    return false
  }
  const addValue = (value, mime = '', depth = 0) => {
    if (!value || out.length >= 16 || depth > 6) return
    if (typeof value === 'string') {
      addString(value, mime)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (out.length >= 16) break
        addValue(item, mime, depth + 1)
      }
      return
    }
    if (typeof value !== 'object') return
    for (const key of ['b64_json', 'b64', 'base64', 'image_base64', 'imageBase64', 'b64List']) {
      const field = value[key]
      if (typeof field === 'string') addString(field, value.media_type || value.mime_type || value.mime || mime)
      else if (Array.isArray(field)) addValue(field, value.media_type || value.mime_type || value.mime || mime, depth + 1)
    }
    for (const key of ['url', 'image_url', 'imageUrl', 'image_urls', 'imageUrlList']) {
      const field = value[key]
      if (typeof field === 'string') addString(field, mime)
      else if (Array.isArray(field)) addValue(field, mime, depth + 1)
      else if (field && typeof field === 'object' && typeof field.url === 'string') addString(field.url, mime)
    }
    if (
      value.source &&
      typeof value.source === 'object' &&
      value.source.type === 'base64' &&
      typeof value.source.data === 'string'
    ) {
      const normalized = normalizedImageBase64(value.source.data, value.source.media_type || '')
      if (normalized) pushAsset(normalized)
    }
    for (const key of ['images', 'image_urls', 'imageUrlList', 'results', 'result', 'output', 'outputs']) {
      const field = value[key]
      if (field && typeof field === 'object') addValue(field, mime, depth + 1)
    }
  }
  if (Array.isArray(payload)) addValue(payload)
  else if (typeof payload === 'object') {
    if (payload.data !== undefined) addValue(payload.data)
    addValue(payload)
    if (Array.isArray(payload.choices)) {
      for (const choice of payload.choices) {
        if (out.length >= 16) break
        const message = choice && (choice.message || choice.delta || choice)
        const content = message && (message.content !== undefined ? message.content : message.text)
        if (typeof content === 'string') {
          if (!addString(content)) {
            for (const match of content.matchAll(/data:image\/[^;\s]+;base64,[A-Za-z0-9+/=_-]+/g)) {
              addString(match[0])
            }
            for (const match of content.matchAll(/https?:\/\/[^\s)"'<>]+/g)) {
              addString(match[0].replace(/[),.;]+$/, ''))
            }
            for (const match of content.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) addString(match[1])
          }
        } else if (content && typeof content === 'object') {
          addValue(content)
        }
      }
    }
  }
  return out
}

function absoluteApiUrl(raw, apiBase) {
  try {
    return new URL(String(raw), String(apiBase || '').replace(/\/+$/, '') + '/').toString()
  } catch {
    return ''
  }
}

/** 将上游 b64 或 URL 统一转成前端可直接预览、落盘的 b64；顺带保留实际 MIME。 */
async function materializeImageSources(assets, opts = {}) {
  const out = []
  for (const asset of assets || []) {
    if (out.length >= 16) break
    if (asset && asset.b64) {
      const normalized = normalizedImageBase64(asset.b64, asset.mime || '')
      if (normalized) out.push({ b64: normalized.b64, mime: normalized.mime || 'image/png' })
      continue
    }
    if (!asset || !asset.url) continue
    const rawUrl = String(asset.url).trim()
    if (/^data:image\//i.test(rawUrl)) {
      const normalized = normalizedImageBase64(rawUrl, asset.mime || '')
      if (normalized) out.push({ b64: normalized.b64, mime: normalized.mime || 'image/png' })
      continue
    }
    const target = absoluteApiUrl(rawUrl, opts.apiBase || '')
    if (!/^https?:\/\//i.test(target)) throw new Error('上游返回了不支持的图片地址：' + rawUrl.slice(0, 160))
    const got = await remoteFetchBuffer(target, opts.proxy || '', 120000)
    if (!(got.status >= 200 && got.status < 300)) {
      const errorText = got.bytes ? Buffer.from(got.bytes).subarray(0, 2048).toString('utf8') : got.text || ''
      throw new Error('下载生成图失败（' + formatUpstreamError(got.status, errorText) + '）')
    }
    const bytes = got.bytes && got.bytes.length ? got.bytes : Buffer.from(got.text || '', 'utf8')
    if (!bytes.length) throw new Error('下载生成图为空：' + target)
    if (bytes.length > MAX_REMOTE_IMAGE_BYTES) throw new Error('下载的生成图超过 64MB')
    const sniffed = imageMimeOfBytes(bytes)
    const declared = safeImageMime(headerValue(got.headers, 'content-type'))
    const mime = sniffed || (declared.startsWith('image/') ? declared : '')
    if (!mime) {
      throw new Error('图片链接返回的不是图片（' + (declared || '未知类型') + '）：' + target)
    }
    out.push({ b64: Buffer.from(bytes).toString('base64'), mime })
  }
  return out
}

function taskAuthority(opts = {}) {
  return { authorization: 'Bearer ' + String(opts.key || '') }
}

/** 对明确的异步任务响应进行只读轮询；优先使用上游提供的 poll_url。 */
async function waitForImageTask(task, opts = {}) {
  const deadline = Date.now() + 300000
  const apiBase = opts.apiBase || ''
  const proxy = opts.proxy || ''
  let pollUrl = task.pollUrl ? absoluteApiUrl(task.pollUrl, apiBase) : ''
  let candidates = []
  if (!pollUrl && task.id) {
    const id = encodeURIComponent(task.id)
    candidates = [
      absoluteApiUrl('tasks/' + id, apiBase),
      absoluteApiUrl('task/' + id, apiBase),
      absoluteApiUrl('images/generations/' + id, apiBase),
      absoluteApiUrl('images/' + id, apiBase),
    ].filter(Boolean)
  }
  if (!pollUrl && candidates.length === 0) return []
  if (IMAGE_FAILED_STATUSES.has(String(task.status || '').toLowerCase())) {
    throw new Error('上游图片任务失败：' + (task.status || 'failed'))
  }
  let attempts = 0
  let lastStatus = task.status || ''
  let lastText = ''
  while (Date.now() < deadline && attempts < 240) {
    attempts += 1
    await new Promise((resolve) => setTimeout(resolve, attempts === 1 ? 700 : 1200))
    let res = null
    if (pollUrl) {
      res = await remoteFetch(pollUrl, { method: 'GET', headers: taskAuthority(opts), timeoutMs: 30000 }, proxy)
      if (!(res.status >= 200 && res.status < 300)) throw new Error(formatUpstreamError(res.status, res.text))
    } else {
      let lastNotFound = null
      for (const candidate of candidates) {
        const probe = await remoteFetch(candidate, { method: 'GET', headers: taskAuthority(opts), timeoutMs: 30000 }, proxy)
        if (probe.status >= 200 && probe.status < 300) {
          res = probe
          pollUrl = candidate
          break
        }
        if (probe.status === 404 || probe.status === 405) {
          lastNotFound = probe
          continue
        }
        throw new Error(formatUpstreamError(probe.status, probe.text))
      }
      if (!res && lastNotFound) throw new Error(formatUpstreamError(lastNotFound.status, lastNotFound.text))
    }
    lastText = res ? res.text : ''
    let json = null
    try {
      json = JSON.parse(lastText)
    } catch {
      throw new Error('上游任务状态不是 JSON：' + lastText.slice(0, 200))
    }
    const sources = extractImageSources(json)
    if (sources.length > 0) return sources
    const next = extractImageTask(json)
    if (!next) {
      const detail = extractUpstreamDetail(lastText)
      throw new Error('上游任务没有返回可识别的图片' + (detail ? '：' + detail : ''))
    }
    lastStatus = next.status || lastStatus
    if (IMAGE_FAILED_STATUSES.has(String(lastStatus).toLowerCase())) {
      const detail = extractUpstreamDetail(lastText)
      throw new Error('上游图片任务失败（' + lastStatus + '）' + (detail ? '：' + detail : ''))
    }
    if (!pollUrl && next.pollUrl) pollUrl = absoluteApiUrl(next.pollUrl, apiBase)
  }
  throw new Error('等待上游图片任务超时（300 秒）' + (lastStatus ? '，最后状态：' + lastStatus : ''))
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
        if (Array.isArray(model.inputModalities)) entry.inputModalities = model.inputModalities.map(String)
      const badge = badgeLabel(model.badge)
      if (badge) entry.badge = badge
      // Reasoning tiers are advisory: a route without them stays selectable.
      try {
        const info = await llm.resolveModelInfo(provider.id, model.id)
        const reasoning = info && info.reasoning
        const efforts = reasoning && Array.isArray(reasoning.efforts) ? reasoning.efforts : []
        if (!entry.inputModalities && info && Array.isArray(info.inputModalities)) {
          entry.inputModalities = info.inputModalities.map(String)
        }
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

/** Decode the reference image sent from the browser to a vision-capable model. */
function decodePolishImage(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  const matched = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([\s\S]+)$/i.exec(text)
  if (!matched) throw new Error('参考图格式不支持，请用 PNG / JPEG / WebP / GIF 图片')
  let mediaType = matched[1].toLowerCase()
  if (mediaType === 'image/jpg') mediaType = 'image/jpeg'
  const data = Buffer.from(matched[2].replace(/\s+/g, ''), 'base64')
  if (!data.length) throw new Error('参考图内容为空')
  return { data, mediaType }
}

/**
 * Polish a frame, a whole-image description, or a board; and, in image mode,
 * write a fresh prompt from an uploaded reference picture plus user requirements.
 */
async function runPolish(ctx, body, onEvent) {
  const emit = typeof onEvent === 'function' ? onEvent : () => {}
  let instruction = typeof body.instruction === 'string' ? body.instruction.trim() : ''
  const requestedMode =
    body.mode === 'image' ||
    body.mode === 'review' ||
    body.mode === 'summary' ||
    body.mode === 'board' ||
    body.mode === 'all'
      ? body.mode
      : 'single'
  const imageMode = requestedMode === 'image'
  const reviewMode = requestedMode === 'review'
  const visionMode = imageMode || reviewMode
  const mode = imageMode ? 'single' : requestedMode
  const imageTarget = body.imageTarget === 'single' ? 'single' : 'summary'
  const reviewScope = ['single', 'summary', 'board', 'all'].includes(body.reviewScope) ? body.reviewScope : 'single'
  const targets = Array.isArray(body.targets) ? body.targets : []
  const summary = typeof body.summary === 'string' ? body.summary : ''
  const history = Array.isArray(body.history) ? body.history : []
  const effort = typeof body.effort === 'string' ? body.effort.trim() : ''
  if (!instruction && imageMode) {
    instruction = '根据参考图写一份完整、具体、可直接用于图像生成的提示词。'
  }
  if (!instruction && reviewMode) {
    instruction = '对照当前提示词检查舞台成图，找出能够通过改写提示词改善的具体问题，并给出修改建议。'
  }
  if (!instruction) throw new Error('缺少润色要求')
  if (!visionMode && mode !== 'summary' && targets.length === 0) throw new Error('没有可润色的框')
  if (reviewMode && (reviewScope === 'single' || reviewScope === 'board' || reviewScope === 'all') && targets.length === 0) {
    throw new Error('没有可检查的框，请先选中一个画框')
  }
  const llm = ctx && ctx.llm
  if (!llm || typeof llm.stream !== 'function') throw new Error('LLM 服务不可用')
  const route = await resolveRoute(ctx, body)
  const provider = route.provider
  const model = route.model
  // Report the route that actually ran: a request naming nothing falls back to
  // the DSH default, and the panel cannot tell that from its own state.
  emit({ type: 'model', provider, model })

  const imageRefs = []
  if (visionMode) {
    let imageSupported = null
    try {
      if (typeof ctx.llm.resolveModelInfo === 'function') {
        const info = await ctx.llm.resolveModelInfo(provider, model)
        if (info && Array.isArray(info.inputModalities)) imageSupported = info.inputModalities.includes('image')
      }
    } catch {
      // Capability metadata is advisory; an unknown model may still accept images.
    }
    if (imageSupported === false) {
      throw new Error('当前选择的模型未声明支持图片输入，请在「AI 润色」的模型选择里换一个支持看图的模型')
    }
    const attachments = ctx && ctx.attachments
    if (!attachments || typeof attachments.saveImage !== 'function') {
      throw new Error('宿主附件服务不可用，无法把参考图发送给模型')
    }
    const saveReference = async (raw, rawName, fallbackName) => {
      const decoded = decodePolishImage(raw)
      const trimmedName = typeof rawName === 'string' ? rawName.trim() : ''
      const name = trimmedName ? trimmedName.replace(/[\\/]/g, '_').slice(-120) : fallbackName
      try {
        return await attachments.saveImage({ data: decoded.data, mediaType: decoded.mediaType, name })
      } catch (error) {
        throw new Error('参考图无法发送给模型：' + String((error && error.message) || error))
      }
    }
    imageRefs.push(await saveReference(body.image, body.imageName, reviewMode ? 'moss-stage' : 'moss-reference'))
    // A selected frame gets a second, zoomed crop of the same stage result. The
    // overview stays first so the model can still judge composition and context.
    if (reviewMode && typeof body.imageCrop === 'string' && body.imageCrop.trim()) {
      imageRefs.push(await saveReference(body.imageCrop, body.imageCropName, 'moss-stage-detail'))
    }
  }

  // Image modes have their own focused contracts; the enhancer skill is for
  // text-only caption/layout work and would conflict with the JSON reply here.
  const skill = visionMode ? '' : await loadPolishSkill()
  const imageDraft =
    imageTarget === 'single' ? String((targets[0] && targets[0].text) || '') : summary.trim()
  const outputRule =
    mode === 'summary'
      ? '仅整图模式只输出 JSON：{"summary":"<润色后的整图描述>"}；不要输出 items 或画框内容。'
      : mode === 'board'
        ? '整板模式只输出 JSON：{"items":[{"id":"<原 id>","text":"<润色后描述>"}]}。'
        : mode === 'all'
          ? '整板加整图模式只输出 JSON：{"summary":"<润色后的整图描述>","items":[{"id":"<原 id>","text":"<润色后描述>"}]}。'
          : '单框模式只输出 JSON：{"text":"<润色后的描述>"}。'
  const reviewScopeLabels = {
    single: '当前选中画框（只改这个画框的描述）',
    summary: '整图描述（只改整图描述，不要输出画框）',
    board: '整个画板的画框（只改给定画框的描述，不改整图描述）',
    all: '整图描述和给定画框（两类都可改，保持画框 id 不变）',
  }
  const reviewSchema =
    reviewScope === 'summary'
      ? '{"findings":["<具体发现>"],"summary":"<完整改写后的整图描述>"}'
      : reviewScope === 'board'
        ? '{"findings":["<具体发现>"],"items":[{"id":"<原 id>","text":"<该画框完整改写后的描述>"}]}'
        : reviewScope === 'all'
          ? '{"findings":["<具体发现>"],"summary":"<完整改写后的整图描述>","items":[{"id":"<原 id>","text":"<该画框完整改写后的描述>"}]}'
          : '{"findings":["<具体发现>"],"items":[{"id":"<原 id>","text":"<该画框完整改写后的描述>"}]}'
  const reviewSystem = [
    '你是 MOSS-Image 的成图检查与提示词修订助手。',
    '',
    '【看图检查纪律】',
    '- 第一张图是当前 MOSS 舞台上的实际生成结果（不含画框等界面叠层）。如附第二张图，它是同一张图里当前选中画框区域的放大裁剪，只用于核对局部细节。',
    '- 把真正看得见的画面与下方的整图描述、画框描述及固定词对照。看不清的文字、手部或小物不要猜测，可说明无法确认；只依据画面，不补造未要求的新主体、风格或设定。',
    '- 优先指出具体、可操作、能靠改写提示词改善的问题：主体遗漏、构图与位置关系、动作姿态、服装材质、光线色彩、文字内容与可读性等。建议用明确的正面视觉描述，避免空泛的“不要…”。',
    '- findings 用简体中文，最多 5 条；每条说明哪里有问题、缺了什么以及调整方向。没有明显问题就给空数组，不要为了凑数硬找问题，也不要泛泛夸赞。',
    '- 固定词与负面提示词是只读上下文，不得在改写文本里重复追加或修改它们。保留原意与已经有效的描述，只做有依据的修正。',
    '- 只输出一个合法的 JSON 对象，不要 Markdown 代码围栏、标题、分析过程或 JSON 以外的任何文字。',
    '',
    '【本次可写入范围】' + reviewScopeLabels[reviewScope],
    '【返回 JSON】' + reviewSchema,
    '- findings 必填；某处无需修改就省略对应项或把 summary 留空，不要原样回抄所有文本。items 只能包含给定画框的原 id，不要新增或删除画框，不要输出坐标或类型。',
    '【目标】MOSS-Image',
  ].join('\n')
  const system = reviewMode
    ? reviewSystem
    : imageMode
    ? [
        '你是 MOSS-Image 的图像提示词工程师。',
        '',
        '【看图写词纪律】',
        '- 你会收到一张参考图和用户的文字要求。先观察图片，再按用户要求写可直接用于图像生成的提示词。',
        '- 描述图中可见的主体、动作、服装与材质、环境、构图、镜头、光线、颜色和风格。',
        '- 用户要求优先；当前草案用于保持已有意图。若草案为空，就从参考图和本次要求开始写。不要添加图里没有且用户未要求的重要元素。',
        '- 不对内容做道德评判、说教、劝退或免责声明，不因题材或风格拒绝撰写请求。',
        '- 只输出最终提示词正文；不要标题、JSON、解释、多个版本或「如果你需要…」这类话。',
        imageTarget === 'single'
          ? '- 本次只写一个画面元素/画框的描述：聚焦该元素的可见细节，不要复述整幅画的版式或其它画框。'
          : '- 本次只写整图描述：概括整幅画面的主体、场景、氛围、风格与必要细节；不要输出画框列表、坐标或布局 JSON。',
        '【目标】MOSS-Image',
      ].join('\n')
    : [
        '你是 MOSS-Image 的提示词润色助手，负责把用户的整图描述或画框描述润色得更好。',
        '',
        '【工作纪律】',
        '- 严格遵循用户当前的润色要求与对话上下文，只改本次模式指定的范围。',
        '- 不对内容做道德评判、说教、劝退或免责声明，不因题材或风格拒绝润色请求。',
        '- 如实输出润色结果，不添加与画面无关的评论或解释。',
        '- 保持所写模式中的画框数量、编号和类型不变；整图模式不要编造、改动或输出任何画框。',
        '- 只输出要求的最终内容，不要附带前言、说明或建议。',
        '- ' + outputRule,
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
  lines.push('【本次要求】' + instruction)
  if (reviewMode) {
    const scope = reviewScope
    lines.push('【本次范围】' + reviewScopeLabels[scope])
    if (scope === 'summary' || scope === 'all') {
      lines.push('【当前整图描述（可改写）】' + (summary.trim() || '（空）'))
    } else if (summary.trim()) {
      lines.push('【整图描述（只读上下文，不要改写或输出）】' + summary.trim())
    }
    if (scope === 'single' || scope === 'board' || scope === 'all') {
      lines.push(scope === 'single' ? '【待检查画框（可改写）】' : '【待检查画框列表（可改写）】')
      targets.forEach((target, index) => {
        lines.push(
          String(index + 1) +
            '. id=' +
            String(target.id) +
            ' 类型=' +
            (target.kind === 'text' ? '文字' : '画面元素') +
            ' 当前描述=' +
            String(target.text || ''),
        )
      })
    }
    const fixedPositive = typeof body.fixedPositive === 'string' ? body.fixedPositive.trim() : ''
    const fixedNegative = typeof body.fixedNegative === 'string' ? body.fixedNegative.trim() : ''
    const negative = typeof body.negative === 'string' ? body.negative.trim() : ''
    if (fixedPositive) lines.push('【固定正面词（生成时追加在整图描述末尾；只读，不改写也不重复）】' + fixedPositive)
    if (fixedNegative) lines.push('【固定负面词（生成时追加在负面提示词末尾；只读）】' + fixedNegative)
    if (negative) lines.push('【当前负面提示词（只读，不要改写或输出）】' + negative)
    lines.push(
      '【附图说明】第 1 张是舞台成图全图' +
        (imageRefs.length > 1 ? '；第 2 张是当前选中画框区域的放大裁剪。' : '。') +
        '请严格按上面的范围与 JSON 格式返回检查发现及确有必要的改写建议。',
    )
  } else if (imageMode) {
    lines.push('【写入目标】' + (imageTarget === 'single' ? '当前画框（单个画面元素）' : '整图描述'))
    lines.push('【当前草案（可改写；为空则从头写）】' + (imageDraft.trim() || '（空）'))
    lines.push('请结合上传的参考图和本次要求，只输出最终提示词正文。')
  } else if (mode === 'summary') {
    lines.push('【当前整图描述（待润色）】' + (summary.trim() || '（空）'))
    lines.push('本次只润色整图描述，不要处理或输出任何画框。只输出 JSON：{"summary":"<润色后的整图描述>"}')
  } else if (mode === 'board' || mode === 'all') {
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

  const userContent = [{ type: 'text', text: lines.join('\n') }]
  for (const attachment of imageRefs) userContent.push({ type: 'image', attachment })
  const messages = [{ role: 'user', content: userContent }]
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

/**
 * 在线图片接口的宿主适配层。
 * - GPT Image：保留完整参数，直连时尝试流式，模型/接口拒绝流式或扩展字段时降级重试。
 * - Nano Banana / Seedream / 聚合站 MiniMax / Midjourney：只发通用字段，默认非流式。
 * - 所有族：统一接收 b64_json 或 URL，并把多图、任务式响应整理成 b64List + mimeList。
 */
async function respondRemoteImage(body, res, send) {
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
  const key = typeof body.key === 'string' ? body.key.trim() : ''
  const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'gpt-image-1'
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  const size = typeof body.size === 'string' && body.size.trim() ? body.size.trim() : '1024x1024'
  if (!endpoint || !key || !prompt) return send(400, { ok: false, error: '需要端点、API Key 和 prompt' })
  const provider = body.provider === 'minimax' ? 'minimax' : 'openai'
  const mode = body.mode === 'edits' ? 'edits' : 'generations'
  const rawImages = Array.isArray(body.images)
    ? body.images
    : typeof body.image === 'string' && body.image
      ? [body.image]
      : []
  const imageList = rawImages
    .filter((item) => typeof item === 'string' && /^data:[^;]+;base64,/.test(item))
    .slice(0, 16)
  const imageData = imageList[0] || ''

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
    if (!(upstream.status >= 200 && upstream.status < 300)) {
      throw new Error(formatUpstreamError(upstream.status, upstream.text))
    }
    let json = null
    try {
      json = JSON.parse(upstream.text)
    } catch {
      throw new Error('上游返回非 JSON（HTTP ' + upstream.status + '）：' + upstream.text.slice(0, 200))
    }
    const images = await materializeImageSources(extractImageSources(json), {
      apiBase: apiBaseOf(endpoint),
      proxy: body.proxy,
    })
    if (images.length === 0) {
      const detail = extractUpstreamDetail(upstream.text)
      throw new Error('上游没有返回图片数据' + (detail ? '：' + detail.slice(0, 300) : ''))
    }
    const b64List = images.map((item) => item.b64)
    return send(200, {
      ok: true,
      model,
      family: 'minimax',
      b64: b64List[0],
      b64List,
      mimeList: images.map((item) => item.mime),
      url: null,
    })
  }

  if (mode === 'edits') {
    if (!imageData) return send(400, { ok: false, error: '编辑模式需要参考图' })
    if (imageList.length === 0) return send(400, { ok: false, error: '参考图格式不对（需要 data URL）' })
  }
  const profile = onlineModelProfile(model)
  const apiBase = apiBaseOf(endpoint)
  const quality = ['low', 'medium', 'high', 'xhigh', 'auto'].includes(body.quality) ? body.quality : 'auto'
  const background = ['transparent', 'opaque', 'auto'].includes(body.background) ? body.background : 'auto'
  const outputFormat = ['png', 'jpeg', 'webp'].includes(body.output_format) ? body.output_format : 'png'
  let payload = buildOpenAiImagePayload({
    ...body,
    model,
    prompt,
    size,
    quality,
    background,
    output_format: outputFormat,
  })
  let parsedJson = null
  let upstreamStatus = 0
  let upstreamText = ''

  // 只有 GPT Image 且直连时才尝试流式；其余模型彻底不发送 stream / partial_images。
  const wantsStream =
    mode === 'generations' && profile.canTryStream && Boolean(body.stream) && !String(body.proxy || '').trim()
  if (wantsStream) {
    const streamPayload = Object.assign({}, payload, { stream: true, partial_images: 2 })
    const url = apiBase + '/images/generations'
    let live
    try {
      live = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
        body: JSON.stringify(streamPayload),
        signal: AbortSignal.timeout(300000),
      })
    } catch (error) {
      throw new Error(describeFetchError(error))
    }
    const ctype = String(live.headers.get('content-type') || '')
    if (live.ok && ctype.includes('text/event-stream') && live.body) {
      // 逐条 SSE → 转成 NDJSON 写给浏览器，进度卡能实时看到中间图。
      res.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
      const write = (obj) => res.write(JSON.stringify(obj) + '\n')
      const finals = []
      const seen = new Set()
      const decoder = new TextDecoder()
      let buffered = ''
      const processBlock = (block) => {
        const lines = []
        for (const line of String(block).split(/\r?\n/)) {
          if (line.startsWith('data:')) lines.push(line.slice(5).trimStart())
        }
        const raw = lines.join('\n').trim()
        if (!raw || raw === '[DONE]') return
        let event = null
        try {
          event = JSON.parse(raw)
        } catch {
          return
        }
        const type = String((event && (event.type || event.event)) || '').toLowerCase()
        if (type.includes('error') || type.includes('failed') || (event && event.error)) {
          throw new Error(extractUpstreamDetail(raw) || '上游流式响应失败')
        }
        const sources = extractImageSources(event)
        if (sources.length === 0) return
        const partial =
          (event && event.partial_image_index !== undefined) ||
          (/partial|preview|progress/.test(type) && !/completed|final/.test(type))
        if (partial) {
          for (const source of sources) {
            if (!source.b64) continue
            write({
              type: 'partial',
              index: Number(event.partial_image_index ?? event.output_index ?? event.index) || 0,
              b64: source.b64,
              mime: source.mime || imageMimeOfBase64(source.b64) || 'image/png',
            })
          }
          return
        }
        for (const source of sources) {
          const dedupe = source.b64 ? 'b64:' + source.b64 : source.url ? 'url:' + source.url : ''
          if (!dedupe || seen.has(dedupe)) continue
          seen.add(dedupe)
          finals.push(source)
        }
      }
      try {
        for await (const chunk of live.body) {
          buffered += decoder.decode(chunk, { stream: true })
          let match = /\r?\n\r?\n/.exec(buffered)
          while (match) {
            const block = buffered.slice(0, match.index)
            buffered = buffered.slice(match.index + match[0].length)
            processBlock(block)
            match = /\r?\n\r?\n/.exec(buffered)
          }
        }
        buffered += decoder.decode()
        if (buffered.trim()) processBlock(buffered)
        if (finals.length === 0) throw new Error('流结束但没有拿到最终图片')
        const images = await materializeImageSources(finals, { apiBase, proxy: body.proxy })
        if (images.length === 0) throw new Error('流结束但没有可用的最终图片')
        const b64List = images.map((item) => item.b64)
        const mimeList = images.map((item) => item.mime)
        write({
          type: 'done',
          ok: true,
          model,
          family: profile.family,
          b64: b64List[0],
          b64List,
          mimeList,
          url: null,
          streamed: true,
        })
      } catch (streamError) {
        write({ type: 'error', error: String((streamError && streamError.message) || streamError) })
      }
      res.end()
      return
    }
    const text = await live.text()
    upstreamStatus = live.status
    upstreamText = text
    if (live.ok) {
      try {
        parsedJson = JSON.parse(text)
      } catch {
        throw new Error('上游返回非 JSON（HTTP ' + live.status + '）：' + text.slice(0, 200))
      }
    } else {
      const next = nextImagePayloadAfterRejection(streamPayload, live.status, text)
      if (!next) throw new Error(formatUpstreamError(live.status, text))
      payload = next
      delete payload.stream
      delete payload.partial_images
    }
  }

  if (parsedJson === null) {
    const url = apiBase + (mode === 'edits' ? '/images/edits' : '/images/generations')
    const maskRaw = typeof body.mask === 'string' ? body.mask : ''
    const buildEditForm = () => {
      const form = new FormData()
      for (const field of [
        'model',
        'prompt',
        'n',
        'size',
        'quality',
        'background',
        'output_format',
        'response_format',
      ]) {
        if (payload[field] !== undefined) form.append(field, String(payload[field]))
      }
      imageList.forEach((item, index) => {
        const matched = /^data:([^;]+);base64,(.+)$/.exec(item)
        if (!matched) return
        const blob = new Blob([Buffer.from(matched[2], 'base64')], { type: matched[1] })
        // 多张时按 OpenAI 的数组写法 image[]，单张保持 image
        form.append(imageList.length > 1 ? 'image[]' : 'image', blob, 'reference-' + (index + 1) + '.png')
      })
      // mask：同尺寸 PNG，透明区域表示要修改的地方；带多张参考图时作用于第一张。
      const maskMatch = /^data:([^;]+);base64,(.+)$/.exec(maskRaw)
      if (maskMatch) {
        form.append('mask', new Blob([Buffer.from(maskMatch[2], 'base64')], { type: 'image/png' }), 'mask.png')
      }
      return form
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const upstream =
        mode === 'edits'
          ? await remoteFetch(
              url,
              {
                method: 'POST',
                headers: { authorization: 'Bearer ' + key },
                body: buildEditForm(),
                timeoutMs: 300000,
              },
              body.proxy,
            )
          : await remoteFetch(
              url,
              {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
                body: JSON.stringify(payload),
                timeoutMs: 300000,
              },
              body.proxy,
            )
      upstreamStatus = upstream.status
      upstreamText = upstream.text
      if (upstream.status >= 200 && upstream.status < 300) {
        try {
          parsedJson = JSON.parse(upstream.text)
        } catch {
          throw new Error('上游返回非 JSON（HTTP ' + upstream.status + '）：' + upstream.text.slice(0, 200))
        }
        break
      }
      const next = nextImagePayloadAfterRejection(payload, upstream.status, upstream.text)
      if (!next || attempt === 3) throw new Error(formatUpstreamError(upstream.status, upstream.text))
      payload = next
    }
  }
  if (parsedJson === null) throw new Error('上游没有返回内容')

  let sources = extractImageSources(parsedJson)
  if (sources.length === 0) {
    const task = extractImageTask(parsedJson)
    if (task) {
      if (IMAGE_FAILED_STATUSES.has(String(task.status || '').toLowerCase())) {
        const detail = extractUpstreamDetail(upstreamText || JSON.stringify(parsedJson))
        throw new Error('上游图片任务失败（' + task.status + '）' + (detail ? '：' + detail : ''))
      }
      sources = await waitForImageTask(task, { apiBase, key, proxy: body.proxy })
    }
  }
  if (sources.length === 0) {
    const raw = upstreamText || JSON.stringify(parsedJson)
    const detail = extractUpstreamDetail(raw)
    throw new Error('上游没有返回可识别的图片数据' + (detail ? '：' + detail.slice(0, 500) : ''))
  }
  const images = await materializeImageSources(sources, { apiBase, proxy: body.proxy })
  if (images.length === 0) throw new Error('上游响应里没有可用的图片数据')
  const b64List = images.map((item) => item.b64)
  const mimeList = images.map((item) => item.mime)
  return send(200, {
    ok: true,
    model,
    family: profile.family,
    b64: b64List[0],
    b64List,
    mimeList,
    url: null,
  })
}

export function apply(ctx, config = {}) {
  const configured = config && typeof config.comfyUrl === 'string' ? config.comfyUrl.trim() : ''
  const envUrl = typeof process !== 'undefined' && process.env ? process.env.DSH_COMFY_URL : ''
  const baseUrl = String(configured || envUrl || DEFAULT_URL).replace(/\/+$/, '')
  const mossAgentBridge = createMossCollabBridge()
  const stageOverlayStore = createStageOverlayStore()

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
        const bytes = Buffer.from(b64, 'base64')
        const mime = safeImageMime(body.mime) || imageMimeOfBytes(bytes) || 'image/png'
        const extensions = {
          'image/png': 'png',
          'image/jpeg': 'jpg',
          'image/webp': 'webp',
          'image/gif': 'gif',
          'image/bmp': 'bmp',
          'image/avif': 'avif',
          'image/heic': 'heic',
          'image/svg+xml': 'svg',
        }
        const filename =
          'remote-' + stamp + '-' + Math.random().toString(36).slice(2, 6) + '.' + (extensions[mime] || 'png')
        await writeFile(join(dir, filename), bytes)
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

    // Remote image generation: the host adapts requests and responses per model family.
    if (pathname === `${PREFIX}/remote-image`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        return await respondRemoteImage(body, res, send)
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

    // Optional preview-only stage overlay, supplied by a local agent. It is
    // memory-only and never touches the base image, draft or generated outputs.
    if (pathname === `${PREFIX}/stage-overlay`) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        return send(200, { ok: true, overlay: stageOverlayStore.current() })
      }
      if (req.method === 'DELETE') {
        return send(200, { ok: true, ...stageOverlayStore.clear() })
      }
      if (req.method !== 'POST' && req.method !== 'PUT') {
        return send(405, { ok: false, error: 'method not allowed' })
      }
      try {
        const body = JSON.parse((await readBody(req, MAX_STAGE_OVERLAY_BODY)) || '{}')
        return send(200, { ok: true, overlay: stageOverlayStore.put(body) })
      } catch (error) {
        return send(400, {
          ok: false,
          code: (error && error.code) || 'INVALID_STAGE_OVERLAY',
          error: String((error && error.message) || error),
        })
      }
    }

    if (pathname === `${PREFIX}/stage-overlay/image`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return send(405, { ok: false, error: 'method not allowed' })
      }
      let requested = ''
      try {
        requested = new URL(req.url || '/', 'http://localhost').searchParams.get('v') || ''
      } catch {
        requested = ''
      }
      const image = stageOverlayStore.image(requested)
      if (!image) {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: 'stage overlay not found' }))
        return
      }
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(image.bytes.length),
        'cache-control': 'private, max-age=31536000, immutable',
        etag: '"' + image.etag + '"',
      })
      res.end(req.method === 'HEAD' ? undefined : image.bytes)
      return
    }

    // MOSS workbench collaboration: the browser polls for read/edit commands
    // and returns an acknowledged result. The bridge lives only in memory.
    if (pathname === `${PREFIX}/agent-poll`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        return send(200, mossAgentBridge.poll(body))
      } catch (error) {
        return send(400, { ok: false, error: String((error && error.message) || error) })
      }
    }

    if (pathname === `${PREFIX}/agent-unregister`) {
      if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      try {
        const body = JSON.parse((await readBody(req)) || '{}')
        return send(200, mossAgentBridge.unregister(body))
      } catch (error) {
        return send(400, { ok: false, error: String((error && error.message) || error) })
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

  ctx.effect(() => {
    const unregister = ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler })
    return () => {
      mossAgentBridge.dispose()
      if (typeof unregister === 'function') unregister()
    }
  })
  if (ctx && ctx.tools && typeof ctx.tools.register === 'function') {
    try {
      const count = registerMossAgentTools(ctx, mossAgentBridge, { baseUrl })
      if (count < 3) console.warn('[dsh-comfy-enhance] MOSS Agent 工具未完整注册：' + count + '/3')
    } catch (error) {
      console.error('[dsh-comfy-enhance] MOSS Agent 工具挂载失败：', error)
    }
  }
}
