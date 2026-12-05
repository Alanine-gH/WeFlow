/**
 * 媒体流扫描结果解析、ZSTD 解压与 packed_info_data 提取辅助模块
 *
 * @author Alanine-KongShuo
 */
import * as fzstd from 'fzstd'

export interface MediaStreamItem {
  sessionId: string
  sessionDisplayName?: string
  mediaType: 'image' | 'video'
  localId: number
  serverId?: string
  createTime: number
  localType: number
  senderUsername?: string
  isSend?: number | null
  imageMd5?: string
  imageDatName?: string
  videoMd5?: string
  content?: string
}

export interface MediaStreamPageCacheEntry {
  key: string
  startOffset: number
  endOffset: number
  items: MediaStreamItem[]
  hasMore: boolean
  updatedAt: number
}

export interface MediaStreamInflightEntry {
  startOffset: number
  endOffset: number
  promise: Promise<void>
  resolve: () => void
  finished: boolean
}

function toInt(value: unknown): number {
  const n = Number(value || 0)
  if (!Number.isFinite(n)) return 0
  return Math.floor(n)
}

function pickString(row: Record<string, any>, keys: string[]): string {
  for (const key of keys) {
    const value = row[key]
    if (value === null || value === undefined) continue
    const text = String(value).trim()
    if (text) return text
  }
  return ''
}

function pickRaw(row: Record<string, any>, keys: string[]): unknown {
  for (const key of keys) {
    const value = row[key]
    if (value === null || value === undefined) continue
    return value
  }
  return undefined
}

function extractXmlValue(xml: string, tag: string): string {
  if (!xml) return ''
  const regex = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i')
  const match = regex.exec(xml)
  if (!match) return ''
  return String(match[1] || '').replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '').trim()
}

function looksLikeHex(text: string): boolean {
  if (!text || text.length < 2 || text.length % 2 !== 0) return false
  return /^[0-9a-fA-F]+$/.test(text)
}

function looksLikeBase64(text: string): boolean {
  if (!text || text.length < 16 || text.length % 4 !== 0) return false
  return /^[A-Za-z0-9+/]+={0,2}$/.test(text)
}

function decodeBinaryContent(data: Buffer, fallbackValue?: string): string {
  if (!data || data.length === 0) return ''
  try {
    if (data.length >= 4) {
      const magicLE = data.readUInt32LE(0)
      const magicBE = data.readUInt32BE(0)
      if (magicLE === 0xfd2fb528 || magicBE === 0xfd2fb528) {
        try {
          const decompressed = fzstd.decompress(data)
          return Buffer.from(decompressed).toString('utf-8')
        } catch {
          // ignore
        }
      }
    }
    const decoded = data.toString('utf-8')
    const replacementCount = (decoded.match(/\uFFFD/g) || []).length
    if (replacementCount < decoded.length * 0.2) {
      return decoded.replace(/\uFFFD/g, '')
    }
    if (fallbackValue && replacementCount > 0) return fallbackValue
    return data.toString('latin1')
  } catch {
    return fallbackValue || ''
  }
}

function decodeMaybeCompressed(raw: unknown): string {
  if (raw === null || raw === undefined) return ''
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    return decodeBinaryContent(Buffer.from(raw as any), String(raw))
  }
  const text = String(raw).trim()
  if (!text) return ''

  if (text.length > 16 && looksLikeHex(text)) {
    try {
      const bytes = Buffer.from(text, 'hex')
      if (bytes.length > 0) return decodeBinaryContent(bytes, text)
    } catch {
      // ignore
    }
  }
  if (text.length > 16 && looksLikeBase64(text)) {
    try {
      const bytes = Buffer.from(text, 'base64')
      if (bytes.length > 0) return decodeBinaryContent(bytes, text)
    } catch {
      // ignore
    }
  }
  return text
}

function decodeMessageContent(messageContent: unknown, compressContent: unknown): string {
  const compressedDecoded = decodeMaybeCompressed(compressContent)
  if (compressedDecoded) return compressedDecoded
  return decodeMaybeCompressed(messageContent)
}

function extractImageMd5(xml: string): string {
  const byTag = extractXmlValue(xml, 'md5') || extractXmlValue(xml, 'imgmd5')
  if (byTag) return byTag
  const byAttr = /(?:md5|imgmd5)\s*=\s*['"]?([a-fA-F0-9]{16,64})['"]?/i.exec(xml)
  return byAttr?.[1] || ''
}

function normalizeDatBase(value: string): string {
  const input = String(value || '').trim()
  if (!input) return ''
  const fileBase = input.replace(/^.*[\\/]/, '').replace(/\.(?:t\.)?dat$/i, '')
  const md5Like = /([0-9a-fA-F]{16,64})/.exec(fileBase)
  return String(md5Like?.[1] || fileBase || '').trim().toLowerCase()
}

function decodePackedInfoBuffer(raw: unknown): Buffer | null {
  if (!raw) return null
  if (Buffer.isBuffer(raw)) return raw
  if (raw instanceof Uint8Array) return Buffer.from(raw)
  if (Array.isArray(raw)) return Buffer.from(raw as any[])
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return null
    const compactHex = text.replace(/\s+/g, '')
    if (/^[a-fA-F0-9]+$/.test(compactHex) && compactHex.length % 2 === 0) {
      try {
        return Buffer.from(compactHex, 'hex')
      } catch {
        // ignore
      }
    }
    try {
      const base64 = Buffer.from(text, 'base64')
      if (base64.length > 0) return base64
    } catch {
      // ignore
    }
    return null
  }
  if (typeof raw === 'object' && raw !== null && Array.isArray((raw as any).data)) {
    return Buffer.from((raw as any).data)
  }
  return null
}

function decodePackedToPrintable(raw: unknown): string {
  const buf = decodePackedInfoBuffer(raw)
  if (!buf || buf.length === 0) return ''
  const printable: number[] = []
  for (const byte of buf) {
    if (byte >= 0x20 && byte <= 0x7e) printable.push(byte)
    else printable.push(0x20)
  }
  return Buffer.from(printable).toString('utf-8')
}

function extractHexMd5(text: string): string {
  const input = String(text || '')
  if (!input) return ''
  const match = /([a-fA-F0-9]{32})/.exec(input)
  return String(match?.[1] || '').toLowerCase()
}

function normalizeVideoFileToken(value: unknown): string {
  let text = String(value || '').trim().toLowerCase()
  if (!text) return ''
  text = text.replace(/^.*[\\/]/, '')
  text = text.replace(/\.(?:mp4|mov|m4v|avi|mkv|flv|jpg|jpeg|png|gif|dat)$/i, '')
  text = text.replace(/_thumb$/, '')
  const direct = /^([a-f0-9]{16,64})(?:_raw)?$/i.exec(text)
  if (direct) {
    const suffix = /_raw$/i.test(text) ? '_raw' : ''
    return `${direct[1].toLowerCase()}${suffix}`
  }
  const preferred32 = /([a-f0-9]{32})(?![a-f0-9])/i.exec(text)
  if (preferred32?.[1]) return preferred32[1].toLowerCase()
  const fallback = /([a-f0-9]{16,64})(?![a-f0-9])/i.exec(text)
  return String(fallback?.[1] || '').toLowerCase()
}

function extractVideoFileNameFromPackedRaw(raw: unknown): string {
  const buf = decodePackedInfoBuffer(raw)
  if (!buf || buf.length === 0) return ''
  const candidates: string[] = []
  let current = ''
  for (const byte of buf) {
    const isHex =
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x46) ||
      (byte >= 0x61 && byte <= 0x66)
    if (isHex) {
      current += String.fromCharCode(byte)
      continue
    }
    if (current.length >= 16) candidates.push(current)
    current = ''
  }
  if (current.length >= 16) candidates.push(current)
  if (candidates.length === 0) return ''
  const exact32 = candidates.find((item) => item.length === 32)
  if (exact32) return exact32.toLowerCase()
  const fallback = candidates.find((item) => item.length >= 16 && item.length <= 64)
  return String(fallback || '').toLowerCase()
}

function extractPackedPayload(row: Record<string, any>): string {
  const packedRaw = pickRaw(row, [
    'packed_info_data',
    'packedInfoData',
    'packed_info_blob',
    'packedInfoBlob',
    'packed_info',
    'packedInfo',
    'BytesExtra',
    'bytes_extra',
    'WCDB_CT_packed_info',
    'reserved0',
    'Reserved0',
    'WCDB_CT_Reserved0'
  ])
  return decodePackedToPrintable(packedRaw)
}

function extractImageDatName(
  row: Record<string, any>,
  content: string,
  packedPayload?: string,
  allowPackedFallback = true
): string {
  const direct = pickString(row, [
    'image_path',
    'imagePath',
    'image_dat_name',
    'imageDatName',
    'img_path',
    'imgPath',
    'img_name',
    'imgName'
  ])
  const normalizedDirect = normalizeDatBase(direct)
  if (normalizedDirect) return normalizedDirect

  const xmlCandidate = extractXmlValue(content, 'imgname') || extractXmlValue(content, 'cdnmidimgurl')
  const normalizedXml = normalizeDatBase(xmlCandidate)
  if (normalizedXml) return normalizedXml

  if (!allowPackedFallback) return ''

  const packedText = packedPayload === undefined ? extractPackedPayload(row) : packedPayload
  if (packedText) {
    const datLike = /([0-9a-fA-F]{8,})(?:\.t)?\.dat/i.exec(packedText)
    if (datLike?.[1]) return String(datLike[1]).toLowerCase()
    const md5Like = /([0-9a-fA-F]{16,64})/.exec(packedText)
    if (md5Like?.[1]) return String(md5Like[1]).toLowerCase()
  }
  return ''
}

function extractVideoMd5(xml: string): string {
  const byTag =
    extractXmlValue(xml, 'rawmd5') ||
    extractXmlValue(xml, 'videomd5') ||
    extractXmlValue(xml, 'newmd5') ||
    extractXmlValue(xml, 'md5')
  if (byTag) return byTag
  const byAttr = /(?:rawmd5|videomd5|newmd5|md5)\s*=\s*['"]?([a-fA-F0-9]{16,64})['"]?/i.exec(xml)
  return byAttr?.[1] || ''
}

export function mapRawMediaRowToItem(
  row: Record<string, any>,
  requestedSessionId: string,
  sessionNameMap: Map<string, string>
): MediaStreamItem {
  const sessionId = pickString(row, ['session_id', 'sessionId', '_session_id']) || requestedSessionId
  const localType = toInt(row.local_type ?? row.localType)
  const rawMessageContent = pickString(row, [
    'message_content',
    'messageContent',
    'message_content_text',
    'messageText',
    'StrContent',
    'str_content',
    'msg_content',
    'msgContent',
    'strContent',
    'content',
    'rawContent',
    'WCDB_CT_message_content'
  ])
  const rawCompressContent = pickString(row, [
    'compress_content',
    'compressContent',
    'msg_compress_content',
    'msgCompressContent',
    'WCDB_CT_compress_content'
  ])
  const useRawMessageContent = Boolean(
    rawMessageContent &&
      (rawMessageContent.includes('<') || rawMessageContent.includes('md5') || rawMessageContent.includes('videomsg'))
  )
  const decodeContentIfNeeded = (): string => {
    if (useRawMessageContent) return rawMessageContent
    if (!rawMessageContent && !rawCompressContent) return ''
    return decodeMessageContent(rawMessageContent, rawCompressContent)
  }
  const imageMd5ByColumn = pickString(row, ['image_md5', 'imageMd5'])
  const videoMd5ByColumn = pickString(row, ['video_md5', 'videoMd5', 'raw_md5', 'rawMd5'])
  const packedRaw = pickRaw(row, [
    'packed_info_data',
    'packedInfoData',
    'packed_info_blob',
    'packedInfoBlob',
    'packed_info',
    'packedInfo',
    'BytesExtra',
    'bytes_extra',
    'WCDB_CT_packed_info',
    'reserved0',
    'Reserved0',
    'WCDB_CT_Reserved0'
  ])

  let packedPayload: string | undefined
  const getPackedPayload = (): string => {
    if (packedPayload === undefined) packedPayload = extractPackedPayload(row)
    return packedPayload
  }

  let content = ''
  let imageMd5: string | undefined
  let imageDatName: string | undefined
  let videoMd5: string | undefined

  if (localType === 3) {
    imageMd5 = imageMd5ByColumn || undefined
    imageDatName = extractImageDatName(row, '', undefined, false) || undefined
    if (!imageMd5) imageMd5 = extractHexMd5(getPackedPayload()) || undefined
    if (!imageMd5 || !imageDatName) {
      content = decodeContentIfNeeded()
      if (!imageMd5) imageMd5 = extractImageMd5(content) || extractHexMd5(getPackedPayload()) || undefined
      if (!imageDatName) imageDatName = extractImageDatName(row, content, getPackedPayload()) || undefined
    }
  } else if (localType === 43) {
    videoMd5 =
      extractVideoFileNameFromPackedRaw(packedRaw) ||
      normalizeVideoFileToken(videoMd5ByColumn) ||
      extractHexMd5(getPackedPayload()) ||
      undefined
    if (!videoMd5) {
      content = decodeContentIfNeeded()
      videoMd5 = normalizeVideoFileToken(extractVideoMd5(content)) || extractHexMd5(getPackedPayload()) || undefined
    } else if (useRawMessageContent) {
      content = rawMessageContent
    }
  }

  return {
    sessionId,
    sessionDisplayName: sessionNameMap.get(sessionId) || sessionId,
    mediaType: localType === 43 ? 'video' : 'image',
    localId: toInt(row.local_id ?? row.localId),
    serverId: pickString(row, ['server_id', 'serverId']) || undefined,
    createTime: toInt(row.create_time ?? row.createTime),
    localType,
    senderUsername: pickString(row, ['sender_username', 'senderUsername', 'real_sender_id', 'realSenderId']) || undefined,
    isSend: row.is_send === null || row.is_send === undefined ? null : toInt(row.is_send),
    imageMd5,
    imageDatName,
    videoMd5,
    content: localType === 43 ? (content || undefined) : undefined
  }
}
