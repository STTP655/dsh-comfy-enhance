/**
 * Ephemeral, preview-only stage overlay supplied by an agent over local HTTP.
 *
 * This intentionally lives in memory: a DSH restart clears it. The original
 * stage image, drafts and generated outputs are never modified. A legacy
 * overlay binds to one reference/promptId/hash. An overlay with sticky=true
 * stays visible at the same canvas size when only the stage image changes;
 * the agent decides when to replace it.
 */

import { createHash } from 'node:crypto'

export const STAGE_OVERLAY_MAX_BYTES = 32 * 1024 * 1024
const MAX_SIDE = 16384
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const TARGET_HASH = /^[a-f0-9]{20,64}$/

function overlayError(code, message) {
  const error = new Error(message)
  error.code = code
  error.toolError = true
  return error
}

function readPositiveInt(value, name) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SIDE) {
    throw overlayError('INVALID_STAGE_OVERLAY', name + ' 必须是 1–' + MAX_SIDE + ' 的整数。')
  }
  return value
}

function readTargetText(value, name, maxLength) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw overlayError('INVALID_STAGE_OVERLAY', name + ' 必须是字符串。')
  }
  const text = value.trim()
  if (text.length > maxLength) {
    throw overlayError('INVALID_STAGE_OVERLAY', name + ' 不能超过 ' + maxLength + ' 个字符。')
  }
  return text
}

function decodePngBase64(value, maxBytes) {
  if (typeof value !== 'string' || !value.trim()) {
    throw overlayError('INVALID_STAGE_OVERLAY', 'pngBase64 必须是非空字符串：透明 RGBA PNG 的 base64。')
  }
  let text = value.trim()
  if (text.startsWith('data:')) {
    const match = /^data:image\/png;base64,/i.exec(text)
    if (!match) {
      throw overlayError('INVALID_STAGE_OVERLAY', 'pngBase64 的 data URL 只支持 image/png;base64。')
    }
    text = text.slice(match[0].length)
  }
  text = text.replace(/\s+/g, '')
  const maxEncoded = Math.ceil(maxBytes / 3) * 4
  if (text.length > maxEncoded) {
    throw overlayError('STAGE_OVERLAY_TOO_LARGE', '叠层 PNG 超过 ' + Math.floor(maxBytes / 1024 / 1024) + 'MB，未接收。')
  }
  if (!text || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    throw overlayError('INVALID_STAGE_OVERLAY', 'pngBase64 不是合法的 base64。')
  }
  const bytes = Buffer.from(text, 'base64')
  if (bytes.length < 1 || bytes.length > maxBytes) {
    throw overlayError('STAGE_OVERLAY_TOO_LARGE', '叠层 PNG 为空或超过 ' + Math.floor(maxBytes / 1024 / 1024) + 'MB，未接收。')
  }
  return bytes
}

/**
 * Parse the actual PNG bytes (signature, chunk bounds and IHDR). Metadata is
 * only a cross-check, never trusted for the image dimensions.
 */
export function parseStageOverlayPng(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input || [])
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw overlayError('INVALID_STAGE_OVERLAY', '叠层必须是 PNG 文件（签名不正确或内容被截断）。')
  }
  let offset = 8
  let sawHeader = false
  let sawData = false
  let sawEnd = false
  for (let count = 0; offset + 12 <= bytes.length && count < 100000; count++) {
    const length = bytes.readUInt32BE(offset)
    if (length > bytes.length - offset - 12) {
      throw overlayError('INVALID_STAGE_OVERLAY', '叠层 PNG 的区块长度越界（文件可能被截断）。')
    }
    const type = bytes.toString('ascii', offset + 4, offset + 8)
    if (!sawHeader) {
      if (type !== 'IHDR' || length !== 13) {
        throw overlayError('INVALID_STAGE_OVERLAY', '叠层 PNG 的第一个区块必须是 13 字节的 IHDR。')
      }
      sawHeader = true
    }
    if (type === 'IDAT') sawData = true
    offset += 12 + length
    if (type === 'IEND') {
      sawEnd = true
      break
    }
  }
  if (!sawHeader || !sawData || !sawEnd) {
    throw overlayError('INVALID_STAGE_OVERLAY', '叠层 PNG 结构不完整（缺少 IHDR、IDAT 或 IEND）。')
  }
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  const bitDepth = bytes[24]
  const colorType = bytes[25]
  const compression = bytes[26]
  const filter = bytes[27]
  const interlace = bytes[28]
  if (bitDepth !== 8 || colorType !== 6) {
    throw overlayError('INVALID_STAGE_OVERLAY', '叠层 PNG 必须是 8-bit RGBA（IHDR color type 6）；当前不是透明 RGBA PNG。')
  }
  if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
    throw overlayError('INVALID_STAGE_OVERLAY', '叠层 PNG 使用了不支持的压缩、过滤或隔行格式。')
  }
  readPositiveInt(width, 'PNG width')
  readPositiveInt(height, 'PNG height')
  return { width, height }
}

/** One tiny in-memory slot; writes replace the previous overlay atomically. */
export function createStageOverlayStore(options = {}) {
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : STAGE_OVERLAY_MAX_BYTES
  let overlay = null
  let bytes = null
  let revision = 0

  function current() {
    return overlay ? { ...overlay } : null
  }

  function put(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw overlayError('INVALID_STAGE_OVERLAY', '请求体必须是 JSON 对象。')
    }
    const png = decodePngBase64(input.pngBase64, maxBytes)
    const actual = parseStageOverlayPng(png)
    const width = readPositiveInt(input.width, 'width')
    const height = readPositiveInt(input.height, 'height')
    if (width !== actual.width || height !== actual.height) {
      throw overlayError(
        'INVALID_STAGE_OVERLAY_DIMENSIONS',
        'width/height ' + width + '×' + height + ' 与 PNG IHDR 的实际尺寸 ' + actual.width + '×' + actual.height + ' 不一致，未接收。',
      )
    }
    const targetReference = readTargetText(input.targetReference, 'targetReference', 8192)
    const targetPromptId = readTargetText(input.targetPromptId, 'targetPromptId', 512)
    if (input.sticky !== undefined && typeof input.sticky !== 'boolean') {
      throw overlayError('INVALID_STAGE_OVERLAY', 'sticky 必须是布尔值。')
    }
    const sticky = input.sticky === true
    let targetHash = readTargetText(input.targetHash, 'targetHash', 128).toLowerCase().replace(/^sha256:/, '')
    if (targetHash && !TARGET_HASH.test(targetHash)) {
      throw overlayError('INVALID_STAGE_OVERLAY', 'targetHash 必须是 20–64 位 SHA-256 十六进制串（可带 sha256: 前缀）。')
    }
    if (!sticky && !targetReference && !targetPromptId && !targetHash) {
      throw overlayError('INVALID_STAGE_OVERLAY_BINDING', '非粘性叠层必须至少提供 targetReference、targetPromptId、targetHash 之一。')
    }
    const overlayHash = createHash('sha256').update(png).digest('hex')
    revision += 1
    overlay = {
      version: revision,
      width,
      height,
      overlayHash,
      url: '/plugin/comfy-canvas/stage-overlay/image?v=' + overlayHash.slice(0, 20),
      targetReference,
      targetPromptId,
      targetHash,
      sticky,
      updatedAt: Date.now(),
    }
    bytes = png
    return current()
  }

  function clear() {
    const cleared = Boolean(overlay)
    if (cleared) {
      overlay = null
      bytes = null
      revision += 1
    }
    return { cleared, version: revision }
  }

  function image(queryHash) {
    if (!overlay || !bytes) return null
    const requested = typeof queryHash === 'string' ? queryHash : ''
    const matches = requested === overlay.overlayHash ||
      (requested.length >= 12 && overlay.overlayHash.startsWith(requested))
    return matches ? { bytes, etag: overlay.overlayHash } : null
  }

  return { current, put, clear, image }
}
