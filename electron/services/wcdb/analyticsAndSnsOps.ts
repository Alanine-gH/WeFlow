/**
 * 开源 WeChat 4.x 数据统计、年度/双人/群聊/足迹报告及朋友圈 (SNS) 操作层
 * 基于 WcdbDbManager 与 better-sqlite3-multiple-ciphers 实现，无闭源 DLL 依赖。
 *
 * @author Alanine-KongShuo
 */
import type { Database as SqliteDatabase } from 'better-sqlite3-multiple-ciphers'
import {
  WcdbDbManager,
  type MessageTableRef,
  quoteIdent,
  cleanAccountDirName,
  normalizeTimestampSec,
  formatDateYmd,
  formatMonthYm,
  decodeZstdOrText
} from './dbManager'

// ============================================================================
// 常量定义
// ============================================================================

const MSG_TYPE_TEXT = 1
const MSG_TYPE_TEXT_EXT = 244813135921
const MSG_TYPE_IMAGE = 3
const MSG_TYPE_VOICE = 34
const MSG_TYPE_VIDEO = 43
const MSG_TYPE_EMOJI = 47
const MSG_TYPE_APPMSG = 49
const MSG_TYPE_CALL = 50
const MSG_TYPE_FILE_PACKED = 25769803825
const MSG_TYPE_FILE_VARIANT_1 = 34359738417
const MSG_TYPE_FILE_VARIANT_2 = 103079215153
const MSG_TYPE_TRANSFER_PACKED = 8589934592049
const MSG_TYPE_TRANSFER_SUBTYPE = 2000
const MSG_TYPE_REDPACKET_PACKED = 8594229559345
const MSG_TYPE_REDPACKET_SUBTYPE = 2001
const APPMSG_SUBTYPE_FILE = 6

const CONVERSATION_GAP_SEC = 1800
const MAX_RESPONSE_LATENCY_SEC = 3600
const TOP_PHRASE_LIMIT = 50
const TOP_EMOJI_PER_SIDE_LIMIT = 20
const TOP_SNS_USER_LIMIT = 20
const MIN_PHRASE_LEN = 2
const MAX_PHRASE_LEN = 20
const MIN_VALID_YEAR = 2000
const MAX_VALID_YEAR = 2100
const MS_PER_DAY = 86_400_000
const INT64_MIN = -9_223_372_036_854_775_808n
const INT64_MAX = 9_223_372_036_854_775_807n

const SNS_BLOCK_DELETE_TRIGGER = 'weflow_sns_block_delete'
const DEFAULT_SNS_TIMELINE_TABLE = 'SnsTimeLine'

// ============================================================================
// 类型定义
// ============================================================================

export interface SessionMessageTypeStatsOptions {
  quickMode?: boolean
  includeGroupSenderCount?: boolean
}

export interface SessionMessageTypeStatsBatchOptions extends SessionMessageTypeStatsOptions {
  beginTimestamp?: number
  endTimestamp?: number
}

export interface MyFootprintStatsOptions {
  beginTimestamp?: number
  endTimestamp?: number
  myWxid?: string
  privateSessionIds?: string[]
  groupSessionIds?: string[]
  mentionLimit?: number
  privateLimit?: number
  mentionMode?: string
}

interface TableColumnContext {
  colMap: Map<string, string>
  createTimeCol: string
  localTypeCol: string | null
  isSendCol: string | null
  realSenderCol: string | null
  localIdCol: string | null
  sortSeqCol: string | null
  msgContentCol: string | null
  compressContentCol: string | null
  sourceCol: string | null
  senderUsernameCol: string | null
}

interface SqlRangeClause {
  whereSql: string
  params: Array<bigint | number | string>
}

interface StreakInfo {
  days: number
  startDate: string
  endDate: string
}

interface SnsLivePhotoItem {
  url: string
  thumb: string
  md5?: string
  token?: string
  thumbToken?: string
  key?: string
  encIdx?: string
}

interface SnsMediaItem {
  url: string
  thumb: string
  md5?: string
  token?: string
  thumbToken?: string
  key?: string
  encIdx?: string
  livePhoto?: SnsLivePhotoItem
}

interface SnsLocationItem {
  latitude?: number
  longitude?: number
  city?: string
  country?: string
  poiName?: string
  poiAddress?: string
  poiAddressName?: string
  label?: string
}

interface SnsCommentEmojiItem {
  url: string
  md5: string
  width: number
  height: number
  encryptUrl?: string
  aesKey?: string
}

interface SnsCommentItem {
  id: string
  nickname: string
  username?: string
  content: string
  refCommentId: string
  refUsername?: string
  refNickname?: string
  emojis?: SnsCommentEmojiItem[]
}

interface SnsLikeEntry {
  username?: string
  nickname?: string
}

interface ParsedSnsPost {
  id: string
  tid: string
  username: string
  nickname: string
  createTime: number
  contentDesc: string
  contentUrl?: string
  linkUrl?: string
  title?: string
  linkTitle?: string
  contentStyle?: number
  type: number
  media: SnsMediaItem[]
  likes: string[]
  comments: SnsCommentItem[]
  location?: SnsLocationItem
  rawXml: string
  likeEntries: SnsLikeEntry[]
}

interface SnsTableSchema {
  tableName: string
  colMap: Map<string, string>
  idCol: string | null
  userCol: string | null
  createTimeCol: string | null
  contentCols: string[]
  typeCol: string | null
  likeCol: string | null
  commentCol: string | null
}

interface PrivateSegmentWorking {
  segment_index: number
  start_ts: number
  end_ts: number
  incoming_count: number
  outgoing_count: number
  first_incoming_ts: number
  first_reply_ts: number
  anchor_local_id: number
  anchor_create_time: number
}

// ============================================================================
// 通用纯函数辅助工具
// ============================================================================

function toNumberSafe(val: unknown, fallback = 0): number {
  if (val === null || val === undefined) return fallback
  if (typeof val === 'bigint') return Number(val)
  const num = Number(val)
  return Number.isFinite(num) ? num : fallback
}

function toSqlInt(val: number): bigint {
  return BigInt(Math.trunc(val))
}

function buildColumnMap(columns: string[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const col of columns) {
    const lower = col.toLowerCase()
    if (!map.has(lower)) {
      map.set(lower, col)
    }
  }
  return map
}

function findColumn(colMap: Map<string, string>, ...candidates: string[]): string | null {
  for (const c of candidates) {
    const actual = colMap.get(c.toLowerCase())
    if (actual) return actual
  }
  return null
}

function normalizeTimeRange(beginTimestamp?: number, endTimestamp?: number): { begin: number; end: number } {
  const begin = normalizeTimestampSec(beginTimestamp || 0)
  let end = normalizeTimestampSec(endTimestamp || 0)
  if (begin > 0 && end > 0 && end < begin) {
    end = begin
  }
  return { begin, end }
}

function buildTimeRangeWhere(
  createTimeCol: string,
  begin: number,
  end: number,
  requirePositiveTime = false
): SqlRangeClause {
  const ctIdent = quoteIdent(createTimeCol)
  const clauses: string[] = []
  const params: Array<bigint | number | string> = []

  if (begin > 0) {
    clauses.push(`${ctIdent} >= ?`)
    params.push(toSqlInt(begin))
  } else if (requirePositiveTime) {
    clauses.push(`${ctIdent} > 0`)
  }
  if (end > 0) {
    clauses.push(`${ctIdent} <= ?`)
    params.push(toSqlInt(end))
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params
  }
}

function createEmptyHourly(): Record<number, number> {
  const hourly: Record<number, number> = {}
  for (let h = 0; h < 24; h++) hourly[h] = 0
  return hourly
}

function createEmptyWeekday(): Record<number, number> {
  const weekday: Record<number, number> = {}
  for (let w = 0; w < 7; w++) weekday[w] = 0
  return weekday
}

function createEmptyHeatmap(): number[][] {
  return Array.from({ length: 7 }, () => Array<number>(24).fill(0))
}

function getMondayBasedWeekday(dt: Date): number {
  const day = dt.getDay()
  return day === 0 ? 6 : day - 1
}

function isMidnightHour(hour: number): boolean {
  return (hour >= 0 && hour <= 4) || hour === 23
}

function parseYmdToDayIndex(ymd: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd)
  if (!match) return null
  const y = Number(match[1])
  const m = Number(match[2])
  const d = Number(match[3])
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null
  return Math.floor(Date.UTC(y, m - 1, d) / MS_PER_DAY)
}

function computeLongestStreakFromDates(dateStrings: Iterable<string>): StreakInfo {
  const dayEntries: Array<{ idx: number; ymd: string }> = []
  const seen = new Set<number>()
  for (const ymd of dateStrings) {
    const idx = parseYmdToDayIndex(ymd)
    if (idx === null || seen.has(idx)) continue
    seen.add(idx)
    dayEntries.push({ idx, ymd })
  }
  if (dayEntries.length === 0) {
    return { days: 0, startDate: '', endDate: '' }
  }

  dayEntries.sort((a, b) => a.idx - b.idx)

  let bestDays = 1
  let bestStart = dayEntries[0].ymd
  let bestEnd = dayEntries[0].ymd

  let curDays = 1
  let curStart = dayEntries[0].ymd

  for (let i = 1; i < dayEntries.length; i++) {
    if (dayEntries[i].idx === dayEntries[i - 1].idx + 1) {
      curDays += 1
    } else {
      curDays = 1
      curStart = dayEntries[i].ymd
    }
    if (curDays > bestDays) {
      bestDays = curDays
      bestStart = curStart
      bestEnd = dayEntries[i].ymd
    }
  }

  return { days: bestDays, startDate: bestStart, endDate: bestEnd }
}

function isValidShortPhrase(text: string): boolean {
  if (text.length < MIN_PHRASE_LEN || text.length > MAX_PHRASE_LEN) return false
  if (text.includes('http://') || text.includes('https://') || text.includes('http')) return false
  if (text.includes('<') || text.startsWith('[') || text.startsWith('<?xml')) return false
  if (/^\d+$/.test(text)) return false
  return true
}

function sortPhraseMap(map: Map<string, number>, limit = TOP_PHRASE_LIMIT): Array<{ phrase: string; count: number }> {
  const entries = Array.from(map.entries())
  const repeated = entries.filter(([, count]) => count >= 2)
  const source = repeated.length > 0 ? repeated : entries
  return source
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, limit)
    .map(([phrase, count]) => ({ phrase, count }))
}

function decodeXmlEntities(text: string): string {
  if (!text) return ''
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const cp = parseInt(hex, 16)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = parseInt(dec, 10)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : ''
    })
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
}

function extractXmlTag(xml: string, tagName: string): string {
  if (!xml) return ''
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i')
  const match = re.exec(xml)
  return match ? decodeXmlEntities(match[1]).trim() : ''
}

function extractXmlAttr(attrBlock: string, attrName: string): string | undefined {
  if (!attrBlock) return undefined
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const match = re.exec(attrBlock)
  if (!match) return undefined
  const raw = match[1] ?? match[2] ?? ''
  const decoded = decodeXmlEntities(raw).trim()
  return decoded || undefined
}

function extractAppMsgSubtype(xml: string): number | null {
  if (!xml) return null
  const appMsgBlock = /<appmsg\b[^>]*>([\s\S]*?)<\/appmsg>/i.exec(xml)?.[1] || xml
  const match = /<type>\s*(\d+)\s*<\/type>/i.exec(appMsgBlock)
  if (!match) return null
  const parsed = Number.parseInt(match[1], 10)
  return Number.isFinite(parsed) ? parsed : null
}

function extractEmojiMd5(content: string): string {
  if (!content) return ''
  const match =
    /\bmd5\s*=\s*['"]([a-fA-F0-9]{16,64})['"]/i.exec(content) ||
    /\bmd5\s*=\s*([a-fA-F0-9]{16,64})/i.exec(content) ||
    /<md5>([a-fA-F0-9]{16,64})<\/md5>/i.exec(content)
  return match ? match[1].toLowerCase() : ''
}

function extractEmojiCdnUrl(content: string): string {
  if (!content) return ''
  const attrMatch =
    /\b(?:cdnurl|thumburl)\s*=\s*['"]([^'"]+)['"]/i.exec(content) ||
    /\b(?:cdnurl|thumburl)\s*=\s*([^'"\s>]+)/i.exec(content)
  if (attrMatch) return decodeXmlEntities(attrMatch[1]).trim()
  const tagMatch = /<(?:cdnurl|thumburl)>([^<]+)<\/(?:cdnurl|thumburl)>/i.exec(content)
  return tagMatch ? decodeXmlEntities(tagMatch[1]).trim() : ''
}

function buildIdentitySet(rawWxid?: string, fallbackWxid?: string): Set<string> {
  const set = new Set<string>()
  const add = (val?: string) => {
    const trimmed = String(val || '').trim()
    if (!trimmed) return
    set.add(trimmed.toLowerCase())
    const cleaned = cleanAccountDirName(trimmed)
    if (cleaned) set.add(cleaned.toLowerCase())
  }
  add(rawWxid)
  add(fallbackWxid)
  return set
}

function matchesIdentitySet(candidate: string, identitySet: Set<string>): boolean {
  if (!candidate || identitySet.size === 0) return false
  const lower = candidate.trim().toLowerCase()
  if (!lower) return false
  if (identitySet.has(lower)) return true
  const cleaned = cleanAccountDirName(lower).toLowerCase()
  if (cleaned && identitySet.has(cleaned)) return true
  return false
}

function extractAtUserTokensFromSource(sourceXml: string): string[] {
  if (!sourceXml) return []
  const rawList = extractXmlTag(sourceXml, 'atuserlist')
  if (!rawList) return []
  return rawList
    .split(/[,;\s]+/)
    .map((token) => token.trim())
    .filter(Boolean)
}

function sourceMatchesMention(sourceXml: string, identitySet: Set<string>): boolean {
  const tokens = extractAtUserTokensFromSource(sourceXml)
  if (tokens.length === 0) return false
  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (lower === 'notify@all' || lower === 'announcement@all') {
      return true
    }
    if (matchesIdentitySet(token, identitySet)) {
      return true
    }
  }
  return false
}

function stripGroupSenderPrefix(content: string): string {
  if (!content) return ''
  // 群聊消息在部分库中带有 "wxid_xxx:\n" 发送者前缀
  const idx = content.indexOf(':\n')
  if (idx > 0 && idx <= 80 && !/\s/.test(content.slice(0, idx))) {
    return content.slice(idx + 2)
  }
  return content
}

function toOptionalFloat(val: string | undefined): number | undefined {
  if (!val) return undefined
  const parsed = Number.parseFloat(val)
  return Number.isFinite(parsed) ? parsed : undefined
}

function parseSnsLocationFromXml(xml: string): SnsLocationItem | undefined {
  if (!xml) return undefined
  const locTagMatch = /<location\b([^>]*)>/i.exec(xml)
  const attrs = locTagMatch?.[1] || ''
  const locBlockMatch = /<location\b[^>]*>([\s\S]*?)<\/location>/i.exec(xml)
  const locBlock = locBlockMatch?.[1] || ''

  const readField = (...names: string[]): string | undefined => {
    for (const name of names) {
      const attrVal = extractXmlAttr(attrs, name)
      if (attrVal) return attrVal
      if (locBlock) {
        const tagVal = extractXmlTag(locBlock, name)
        if (tagVal) return tagVal
      }
    }
    return undefined
  }

  const location: SnsLocationItem = {}
  const latitude = toOptionalFloat(readField('latitude', 'x'))
  const longitude = toOptionalFloat(readField('longitude', 'y'))
  const city = readField('city')
  const country = readField('country')
  const poiName = readField('poiName', 'poiname')
  const poiAddress = readField('poiAddress', 'poiaddress')
  const poiAddressName = readField('poiAddressName', 'poiaddressname')
  const label = readField('label')

  if (latitude !== undefined) location.latitude = latitude
  if (longitude !== undefined) location.longitude = longitude
  if (city) location.city = city
  if (country) location.country = country
  if (poiName) location.poiName = poiName
  if (poiAddress) location.poiAddress = poiAddress
  if (poiAddressName) location.poiAddressName = poiAddressName
  if (label) location.label = label

  return Object.keys(location).length > 0 ? location : undefined
}

function parseSnsMediaFromXml(xml: string): SnsMediaItem[] {
  if (!xml) return []
  const mediaList: SnsMediaItem[] = []
  const encKey = /<enc\s+[^>]*key=["'](\d+)["']/i.exec(xml)?.[1]
  const scope = /<mediaList>([\s\S]*?)<\/mediaList>/i.exec(xml)?.[1] || xml

  const mediaRe = /<media\b[^>]*>([\s\S]*?)<\/media>/gi
  let match: RegExpExecArray | null
  while ((match = mediaRe.exec(scope)) !== null) {
    const mx = match[1]
    const livePhotoBlock = /<livePhoto\b[^>]*>([\s\S]*?)<\/livePhoto>/i.exec(mx)?.[1]
    const mainBlock = livePhotoBlock ? mx.replace(/<livePhoto\b[^>]*>[\s\S]*?<\/livePhoto>/i, '') : mx

    const urlMatch = /<url([^>]*)>([\s\S]*?)<\/url>/i.exec(mainBlock)
    const thumbMatch = /<thumb([^>]*)>([\s\S]*?)<\/thumb>/i.exec(mainBlock)
    const urlAttrs = urlMatch?.[1] || ''
    const thumbAttrs = thumbMatch?.[1] || ''

    const urlToken = extractXmlAttr(urlAttrs, 'token')
    const thumbToken = extractXmlAttr(thumbAttrs, 'token')
    const urlKey = extractXmlAttr(urlAttrs, 'key')
    const thumbKey = extractXmlAttr(thumbAttrs, 'key')
    const urlMd5 = extractXmlAttr(urlAttrs, 'md5') || extractXmlTag(mainBlock, 'md5') || undefined
    const urlEncIdx = extractXmlAttr(urlAttrs, 'enc_idx')
    const thumbEncIdx = extractXmlAttr(thumbAttrs, 'enc_idx')

    const item: SnsMediaItem = {
      url: urlMatch ? decodeXmlEntities(urlMatch[2]).trim() : '',
      thumb: thumbMatch ? decodeXmlEntities(thumbMatch[2]).trim() : '',
      md5: urlMd5,
      token: urlToken || thumbToken,
      thumbToken,
      key: urlKey || thumbKey || encKey,
      encIdx: urlEncIdx || thumbEncIdx
    }

    if (livePhotoBlock) {
      const lpUrlMatch = /<url([^>]*)>([\s\S]*?)<\/url>/i.exec(livePhotoBlock)
      const lpThumbMatch = /<thumb([^>]*)>([\s\S]*?)<\/thumb>/i.exec(livePhotoBlock)
      const lpUrlAttrs = lpUrlMatch?.[1] || ''
      const lpThumbAttrs = lpThumbMatch?.[1] || ''
      const lpUrlToken = extractXmlAttr(lpUrlAttrs, 'token')
      const lpThumbToken = extractXmlAttr(lpThumbAttrs, 'token')
      const lpKey = extractXmlAttr(lpUrlAttrs, 'key') || extractXmlAttr(lpThumbAttrs, 'key') || encKey
      const lpMd5 = extractXmlAttr(lpUrlAttrs, 'md5')
      const lpEncIdx = extractXmlAttr(lpUrlAttrs, 'enc_idx') || extractXmlAttr(lpThumbAttrs, 'enc_idx')

      item.livePhoto = {
        url: lpUrlMatch ? decodeXmlEntities(lpUrlMatch[2]).trim() : '',
        thumb: lpThumbMatch ? decodeXmlEntities(lpThumbMatch[2]).trim() : '',
        md5: lpMd5,
        token: lpUrlToken || lpThumbToken,
        thumbToken: lpThumbToken,
        key: lpKey,
        encIdx: lpEncIdx
      }
    }

    if (item.url || item.thumb || item.livePhoto) {
      mediaList.push(item)
    }
  }
  return mediaList
}

function parseSnsLikesFromXml(xml: string): SnsLikeEntry[] {
  if (!xml) return []
  const listMatch =
    /<LikeUserList>([\s\S]*?)<\/LikeUserList>/i.exec(xml) ||
    /<likeUserList>([\s\S]*?)<\/likeUserList>/i.exec(xml) ||
    /<likeList>([\s\S]*?)<\/likeList>/i.exec(xml) ||
    /<like_user_list>([\s\S]*?)<\/like_user_list>/i.exec(xml)
  if (!listMatch) return []

  const results: SnsLikeEntry[] = []
  const itemRe = /<(?:LikeUser|likeUser|user_comment|like)>([\s\S]*?)<\/(?:LikeUser|likeUser|user_comment|like)>/gi
  let m: RegExpExecArray | null
  while ((m = itemRe.exec(listMatch[1])) !== null) {
    const block = m[1]
    const username = extractXmlTag(block, 'username') || extractXmlTag(block, 'userName') || undefined
    const nickname = extractXmlTag(block, 'nickname') || extractXmlTag(block, 'nickName') || undefined
    if (username || nickname) {
      results.push({ username, nickname })
    }
  }
  return results
}

function parseSnsCommentsFromXml(xml: string): SnsCommentItem[] {
  if (!xml) return []
  const listMatch =
    /<CommentUserList>([\s\S]*?)<\/CommentUserList>/i.exec(xml) ||
    /<commentUserList>([\s\S]*?)<\/commentUserList>/i.exec(xml) ||
    /<commentList>([\s\S]*?)<\/commentList>/i.exec(xml) ||
    /<comment_user_list>([\s\S]*?)<\/comment_user_list>/i.exec(xml)
  if (!listMatch) return []

  const comments: SnsCommentItem[] = []
  const itemRe = /<(?:CommentUser|commentUser|comment|user_comment)>([\s\S]*?)<\/(?:CommentUser|commentUser|comment|user_comment)>/gi
  let m: RegExpExecArray | null
  let idx = 0

  while ((m = itemRe.exec(listMatch[1])) !== null) {
    idx += 1
    const block = m[1]
    const id =
      extractXmlTag(block, 'cmtid') ||
      extractXmlTag(block, 'commentId') ||
      extractXmlTag(block, 'comment_id') ||
      extractXmlTag(block, 'id') ||
      String(idx)
    const username = extractXmlTag(block, 'username') || extractXmlTag(block, 'userName') || undefined
    const nickname = extractXmlTag(block, 'nickname') || extractXmlTag(block, 'nickName') || username || ''
    const content = extractXmlTag(block, 'content')
    const rawRefId =
      extractXmlTag(block, 'refCommentId') ||
      extractXmlTag(block, 'replyCommentId') ||
      extractXmlTag(block, 'ref_comment_id')
    const refCommentId = rawRefId === '0' ? '' : rawRefId
    const refUsername = extractXmlTag(block, 'ref_username') || extractXmlTag(block, 'refUsername') || undefined
    const refNickname =
      extractXmlTag(block, 'refNickname') ||
      extractXmlTag(block, 'refNickName') ||
      extractXmlTag(block, 'replyNickname') ||
      undefined

    const emojis: SnsCommentEmojiItem[] = []
    const emojiRe = /<emojiinfo>([\s\S]*?)<\/emojiinfo>/gi
    let em: RegExpExecArray | null
    while ((em = emojiRe.exec(block)) !== null) {
      const ex = em[1]
      const url = extractXmlTag(ex, 'extern_url') || extractXmlTag(ex, 'cdn_url') || extractXmlTag(ex, 'url')
      const encryptUrl = extractXmlTag(ex, 'encrypt_url') || undefined
      const aesKey = extractXmlTag(ex, 'aes_key') || undefined
      if (url || encryptUrl) {
        emojis.push({
          url,
          md5: extractXmlTag(ex, 'md5'),
          width: Number.parseInt(extractXmlTag(ex, 'width'), 10) || 0,
          height: Number.parseInt(extractXmlTag(ex, 'height'), 10) || 0,
          encryptUrl,
          aesKey
        })
      }
    }

    if (nickname && (content || emojis.length > 0)) {
      comments.push({
        id,
        nickname,
        username,
        content,
        refCommentId,
        refUsername,
        refNickname,
        emojis: emojis.length > 0 ? emojis : undefined
      })
    }
  }

  const userToNick = new Map<string, string>()
  const idToNick = new Map<string, string>()
  for (const c of comments) {
    if (c.username && c.nickname) userToNick.set(c.username, c.nickname)
    if (c.id && c.nickname) idToNick.set(c.id, c.nickname)
  }
  for (const c of comments) {
    if (!c.refNickname && c.refCommentId) {
      c.refNickname = (c.refUsername ? userToNick.get(c.refUsername) : undefined) || idToNick.get(c.refCommentId)
    }
  }

  return comments
}

function parseCompanionListField(raw: unknown): unknown[] {
  if (!raw) return []
  const text = decodeZstdOrText(raw).trim()
  if (!text) return []
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      return Array.isArray(parsed) ? parsed : [parsed]
    } catch {
      return []
    }
  }
  return []
}

// ============================================================================
// 主操作类：WcdbAnalyticsAndSnsOps
// ============================================================================

export class WcdbAnalyticsAndSnsOps {
  constructor(private readonly mgr: WcdbDbManager) {}

  private ensureConnectedError(): string | null {
    return this.mgr.isConnected() ? null : 'WCDB 未连接'
  }

  private inspectMessageTable(dbPath: string, tableName: string, db: SqliteDatabase): TableColumnContext | null {
    const cols = this.mgr.getTableColumns(dbPath, tableName, db)
    if (cols.length === 0) return null
    const colMap = buildColumnMap(cols)
    const createTimeCol = findColumn(colMap, 'create_time', 'createTime')
    if (!createTimeCol) return null
    return {
      colMap,
      createTimeCol,
      localTypeCol: findColumn(colMap, 'local_type', 'localType', 'type'),
      isSendCol: findColumn(colMap, 'is_send', 'isSend'),
      realSenderCol: findColumn(colMap, 'real_sender_id', 'realSenderId'),
      localIdCol: findColumn(colMap, 'local_id', 'localId'),
      sortSeqCol: findColumn(colMap, 'sort_seq', 'sortSeq'),
      msgContentCol: findColumn(colMap, 'message_content', 'messageContent', 'content', 'WCDB_CT_message_content'),
      compressContentCol: findColumn(colMap, 'compress_content', 'compressContent', 'WCDB_CT_compress_content'),
      sourceCol: findColumn(colMap, 'source', 'msg_source', 'message_source', 'WCDB_CT_source'),
      senderUsernameCol: findColumn(colMap, 'sender_username', 'senderUsername', 'talker')
    }
  }

  private buildIsSentSqlExpr(
    ctx: TableColumnContext,
    mySenderId: number | null
  ): { expr: string; params: Array<bigint> } {
    const hasIsSend = Boolean(ctx.isSendCol)
    const hasRealSender = Boolean(ctx.realSenderCol) && mySenderId !== null

    if (hasIsSend && hasRealSender) {
      const isSendIdent = quoteIdent(ctx.isSendCol!)
      const senderIdent = quoteIdent(ctx.realSenderCol!)
      return {
        expr: `(CASE WHEN ${isSendIdent} IN (0, 1) THEN ${isSendIdent} WHEN ${senderIdent} = ? THEN 1 ELSE 0 END)`,
        params: [toSqlInt(mySenderId!)]
      }
    }
    if (hasIsSend) {
      const isSendIdent = quoteIdent(ctx.isSendCol!)
      return { expr: `(CASE WHEN ${isSendIdent} = 1 THEN 1 ELSE 0 END)`, params: [] }
    }
    if (hasRealSender) {
      const senderIdent = quoteIdent(ctx.realSenderCol!)
      return {
        expr: `(CASE WHEN ${senderIdent} = ? THEN 1 ELSE 0 END)`,
        params: [toSqlInt(mySenderId!)]
      }
    }
    return { expr: '0', params: [] }
  }

  private resolveRowIsSent(
    row: Record<string, unknown>,
    dbPath: string,
    mySenderId: number | null,
    identitySet: Set<string>
  ): boolean {
    const rawIsSend = row.is_send
    if (rawIsSend !== null && rawIsSend !== undefined) {
      const n = toNumberSafe(rawIsSend, -1)
      if (n === 1) return true
      if (n === 0) return false
    }
    const realSenderId = toNumberSafe(row.real_sender_id, 0)
    if (mySenderId !== null && realSenderId > 0) {
      return realSenderId === mySenderId
    }
    const senderName = typeof row.sender_username === 'string'
      ? row.sender_username.trim()
      : (realSenderId > 0 ? this.mgr.resolveSenderUsername(dbPath, realSenderId) : '')
    if (senderName) {
      return matchesIdentitySet(senderName, identitySet)
    }
    return false
  }

  private decodeMessageRowContent(row: Record<string, unknown>): string {
    const rawMsg = row.message_content
    let decoded = rawMsg !== null && rawMsg !== undefined ? decodeZstdOrText(rawMsg) : ''
    if (!decoded && row.compress_content !== null && row.compress_content !== undefined) {
      decoded = decodeZstdOrText(row.compress_content)
    }
    return decoded
  }

  private buildOrderedMessageSelectSql(
    ctx: TableColumnContext,
    tableName: string,
    whereSql: string,
    includeContent: boolean,
    includeSource = false,
    ascending = true
  ): string {
    const cols: string[] = [`${quoteIdent(ctx.createTimeCol)} AS create_time`]
    cols.push(ctx.localTypeCol ? `${quoteIdent(ctx.localTypeCol)} AS local_type` : '0 AS local_type')
    cols.push(ctx.localIdCol ? `${quoteIdent(ctx.localIdCol)} AS local_id` : 'rowid AS local_id')
    cols.push(ctx.sortSeqCol ? `${quoteIdent(ctx.sortSeqCol)} AS sort_seq` : '0 AS sort_seq')
    cols.push(ctx.isSendCol ? `${quoteIdent(ctx.isSendCol)} AS is_send` : 'NULL AS is_send')
    cols.push(ctx.realSenderCol ? `${quoteIdent(ctx.realSenderCol)} AS real_sender_id` : '0 AS real_sender_id')
    if (ctx.senderUsernameCol) {
      cols.push(`${quoteIdent(ctx.senderUsernameCol)} AS sender_username`)
    }
    if (includeContent) {
      cols.push(ctx.msgContentCol ? `${quoteIdent(ctx.msgContentCol)} AS message_content` : 'NULL AS message_content')
      cols.push(ctx.compressContentCol ? `${quoteIdent(ctx.compressContentCol)} AS compress_content` : 'NULL AS compress_content')
    }
    if (includeSource) {
      cols.push(ctx.sourceCol ? `${quoteIdent(ctx.sourceCol)} AS source` : 'NULL AS source')
    }

    const dir = ascending ? 'ASC' : 'DESC'
    const orderParts: string[] = [`${quoteIdent(ctx.createTimeCol)} ${dir}`]
    if (ctx.sortSeqCol) orderParts.push(`${quoteIdent(ctx.sortSeqCol)} ${dir}`)
    if (ctx.localIdCol) orderParts.push(`${quoteIdent(ctx.localIdCol)} ${dir}`)

    return `SELECT ${cols.join(', ')} FROM ${quoteIdent(tableName)} ${whereSql} ORDER BY ${orderParts.join(', ')}`
  }

  private fetchSortedMessagesForSession(
    sessionId: string,
    begin: number,
    end: number,
    options: { includeContent?: boolean; includeSource?: boolean; myWxid?: string } = {}
  ): Array<{
    createTime: number
    localId: number
    sortSeq: number
    localType: number
    isSent: boolean
    realSenderId: number
    senderUsername: string
    content: string
    source: string
    dbPath: string
  }> {
    const refs = this.mgr.findMessageTablesForSession(sessionId)
    if (refs.length === 0) return []

    const identitySet = buildIdentitySet(options.myWxid, this.mgr.getMyWxid())
    const allRows: Array<{
      createTime: number
      localId: number
      sortSeq: number
      localType: number
      isSent: boolean
      realSenderId: number
      senderUsername: string
      content: string
      source: string
      dbPath: string
    }> = []

    for (const ref of refs) {
      try {
        const db = this.mgr.getDb(ref.dbPath, false)
        const ctx = this.inspectMessageTable(ref.dbPath, ref.tableName, db)
        if (!ctx) continue
        const range = buildTimeRangeWhere(ctx.createTimeCol, begin, end, true)
        const sql = this.buildOrderedMessageSelectSql(
          ctx,
          ref.tableName,
          range.whereSql,
          Boolean(options.includeContent),
          Boolean(options.includeSource),
          true
        )
        const mySenderId = this.mgr.getMySenderIdInDb(ref.dbPath, options.myWxid)
        const rows = db.prepare(sql).all(...range.params) as Array<Record<string, unknown>>

        for (const row of rows) {
          const createTime = toNumberSafe(row.create_time, 0)
          if (createTime <= 0) continue
          const realSenderId = toNumberSafe(row.real_sender_id, 0)
          const rawSender = typeof row.sender_username === 'string' ? row.sender_username.trim() : ''
          const senderUsername = rawSender || (realSenderId > 0 ? this.mgr.resolveSenderUsername(ref.dbPath, realSenderId) : '')

          allRows.push({
            createTime,
            localId: toNumberSafe(row.local_id, 0),
            sortSeq: toNumberSafe(row.sort_seq, 0),
            localType: toNumberSafe(row.local_type, 0),
            isSent: this.resolveRowIsSent(row, ref.dbPath, mySenderId, identitySet),
            realSenderId,
            senderUsername,
            content: options.includeContent ? this.decodeMessageRowContent(row) : '',
            source: options.includeSource && row.source !== null && row.source !== undefined ? decodeZstdOrText(row.source) : '',
            dbPath: ref.dbPath
          })
        }
      } catch (err) {
        this.mgr.addLog(`fetchSortedMessagesForSession failed ${ref.dbPath}/${ref.tableName}: ${String(err)}`)
      }
    }

    if (refs.length > 1) {
      allRows.sort((a, b) => {
        if (a.createTime !== b.createTime) return a.createTime - b.createTime
        if (a.sortSeq !== b.sortSeq) return a.sortSeq - b.sortSeq
        return a.localId - b.localId
      })
    }

    return allRows
  }

  // ==========================================================================
  // 1. 会话消息类型统计与日期计数
  // ==========================================================================

  getSessionMessageTypeStats(
    sessionId: string,
    beginTimestamp?: number,
    endTimestamp?: number,
    options?: SessionMessageTypeStatsOptions
  ): { success: boolean; data?: any; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const normalizedSessionId = String(sessionId || '').trim()
    if (!normalizedSessionId) {
      return { success: false, error: 'sessionId 不能为空' }
    }

    const isGroup = normalizedSessionId.endsWith('@chatroom')
    const includeGroupSenderCount = options?.includeGroupSenderCount !== false
    const quickMode = options?.quickMode === true
    const { begin, end } = normalizeTimeRange(beginTimestamp, endTimestamp)

    const stats: Record<string, number> = {
      total_messages: 0,
      voice_messages: 0,
      image_messages: 0,
      video_messages: 0,
      emoji_messages: 0,
      file_messages: 0,
      call_messages: 0,
      transfer_messages: 0,
      red_packet_messages: 0,
      first_timestamp: 0,
      last_timestamp: 0
    }
    if (isGroup) {
      stats.group_my_messages = 0
      stats.group_sender_count = 0
    }

    try {
      const refs = this.mgr.findMessageTablesForSession(normalizedSessionId)
      if (refs.length === 0) {
        return { success: true, data: stats }
      }

      const distinctSenders = new Set<string>()

      for (const ref of refs) {
        this.accumulateSessionTypeStatsShard(
          ref,
          begin,
          end,
          isGroup,
          quickMode,
          includeGroupSenderCount,
          stats,
          distinctSenders
        )
      }

      if (isGroup && includeGroupSenderCount) {
        stats.group_sender_count = distinctSenders.size
      }

      return { success: true, data: stats }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  private accumulateSessionTypeStatsShard(
    ref: MessageTableRef,
    begin: number,
    end: number,
    isGroup: boolean,
    quickMode: boolean,
    includeGroupSenderCount: boolean,
    stats: Record<string, number>,
    distinctSenders: Set<string>
  ): void {
    const db = this.mgr.getDb(ref.dbPath, false)
    const ctx = this.inspectMessageTable(ref.dbPath, ref.tableName, db)
    if (!ctx) return

    const range = buildTimeRangeWhere(ctx.createTimeCol, begin, end, false)
    const tbl = quoteIdent(ref.tableName)
    const ctCol = quoteIdent(ctx.createTimeCol)
    const typeCol = ctx.localTypeCol ? quoteIdent(ctx.localTypeCol) : '0'
    const mySenderId = isGroup ? this.mgr.getMySenderIdInDb(ref.dbPath) : null
    const isSentInfo = isGroup ? this.buildIsSentSqlExpr(ctx, mySenderId) : { expr: '0', params: [] }

    const aggSql = `
      SELECT
        COUNT(1) AS total_messages,
        SUM(CASE WHEN ${typeCol} = ? THEN 1 ELSE 0 END) AS voice_messages,
        SUM(CASE WHEN ${typeCol} = ? THEN 1 ELSE 0 END) AS image_messages,
        SUM(CASE WHEN ${typeCol} = ? THEN 1 ELSE 0 END) AS video_messages,
        SUM(CASE WHEN ${typeCol} = ? THEN 1 ELSE 0 END) AS emoji_messages,
        SUM(CASE WHEN ${typeCol} IN (?, ?, ?) THEN 1 ELSE 0 END) AS file_messages,
        SUM(CASE WHEN ${typeCol} = ? THEN 1 ELSE 0 END) AS call_messages,
        SUM(CASE WHEN ${typeCol} IN (?, ?) THEN 1 ELSE 0 END) AS transfer_messages,
        SUM(CASE WHEN ${typeCol} IN (?, ?) THEN 1 ELSE 0 END) AS red_packet_messages,
        SUM(CASE WHEN ${typeCol} = ? THEN 1 ELSE 0 END) AS appmsg_49_count,
        MIN(CASE WHEN ${ctCol} > 0 THEN ${ctCol} ELSE NULL END) AS first_timestamp,
        MAX(${ctCol}) AS last_timestamp,
        SUM(${isSentInfo.expr}) AS group_my_messages
      FROM ${tbl}
      ${range.whereSql}
    `

    const aggParams: Array<bigint | number | string> = [
      toSqlInt(MSG_TYPE_VOICE),
      toSqlInt(MSG_TYPE_IMAGE),
      toSqlInt(MSG_TYPE_VIDEO),
      toSqlInt(MSG_TYPE_EMOJI),
      toSqlInt(MSG_TYPE_FILE_PACKED),
      toSqlInt(MSG_TYPE_FILE_VARIANT_1),
      toSqlInt(MSG_TYPE_FILE_VARIANT_2),
      toSqlInt(MSG_TYPE_CALL),
      toSqlInt(MSG_TYPE_TRANSFER_PACKED),
      toSqlInt(MSG_TYPE_TRANSFER_SUBTYPE),
      toSqlInt(MSG_TYPE_REDPACKET_PACKED),
      toSqlInt(MSG_TYPE_REDPACKET_SUBTYPE),
      toSqlInt(MSG_TYPE_APPMSG),
      ...isSentInfo.params,
      ...range.params
    ]

    const row = db.prepare(aggSql).get(...aggParams) as Record<string, unknown> | undefined
    if (!row) return

    stats.total_messages += toNumberSafe(row.total_messages, 0)
    stats.voice_messages += toNumberSafe(row.voice_messages, 0)
    stats.image_messages += toNumberSafe(row.image_messages, 0)
    stats.video_messages += toNumberSafe(row.video_messages, 0)
    stats.emoji_messages += toNumberSafe(row.emoji_messages, 0)
    stats.file_messages += toNumberSafe(row.file_messages, 0)
    stats.call_messages += toNumberSafe(row.call_messages, 0)
    stats.transfer_messages += toNumberSafe(row.transfer_messages, 0)
    stats.red_packet_messages += toNumberSafe(row.red_packet_messages, 0)

    const firstTs = toNumberSafe(row.first_timestamp, 0)
    const lastTs = toNumberSafe(row.last_timestamp, 0)
    if (firstTs > 0 && (stats.first_timestamp === 0 || firstTs < stats.first_timestamp)) {
      stats.first_timestamp = firstTs
    }
    if (lastTs > stats.last_timestamp) {
      stats.last_timestamp = lastTs
    }
    if (isGroup) {
      stats.group_my_messages += toNumberSafe(row.group_my_messages, 0)
    }

    // 非快速模式下，精确解析 local_type = 49 中的文件(6)、转账(2000)、红包(2001)
    const appMsgCount = toNumberSafe(row.appmsg_49_count, 0)
    if (!quickMode && appMsgCount > 0 && ctx.localTypeCol && (ctx.msgContentCol || ctx.compressContentCol)) {
      const contentCols: string[] = []
      if (ctx.msgContentCol) contentCols.push(`${quoteIdent(ctx.msgContentCol)} AS message_content`)
      if (ctx.compressContentCol) contentCols.push(`${quoteIdent(ctx.compressContentCol)} AS compress_content`)
      const subWhere = range.whereSql
        ? `${range.whereSql} AND ${quoteIdent(ctx.localTypeCol)} = ?`
        : `WHERE ${quoteIdent(ctx.localTypeCol)} = ?`
      const appRows = db
        .prepare(`SELECT ${contentCols.join(', ')} FROM ${tbl} ${subWhere}`)
        .all(...range.params, toSqlInt(MSG_TYPE_APPMSG)) as Array<Record<string, unknown>>

      for (const appRow of appRows) {
        const xml = this.decodeMessageRowContent(appRow)
        const subtype = extractAppMsgSubtype(xml)
        if (subtype === APPMSG_SUBTYPE_FILE) stats.file_messages += 1
        else if (subtype === MSG_TYPE_TRANSFER_SUBTYPE) stats.transfer_messages += 1
        else if (subtype === MSG_TYPE_REDPACKET_SUBTYPE) stats.red_packet_messages += 1
      }
    }

    if (isGroup && includeGroupSenderCount && ctx.realSenderCol) {
      const senderIdent = quoteIdent(ctx.realSenderCol)
      const senderWhere = range.whereSql
        ? `${range.whereSql} AND ${senderIdent} IS NOT NULL AND ${senderIdent} > 0`
        : `WHERE ${senderIdent} IS NOT NULL AND ${senderIdent} > 0`
      const senderRows = db
        .prepare(`SELECT DISTINCT ${senderIdent} AS sid FROM ${tbl} ${senderWhere}`)
        .all(...range.params) as Array<{ sid: unknown }>

      for (const sr of senderRows) {
        const sid = toNumberSafe(sr.sid, 0)
        if (sid <= 0) continue
        const uname = this.mgr.resolveSenderUsername(ref.dbPath, sid)
        distinctSenders.add(uname || `${ref.dbPath.toLowerCase()}:${sid}`)
      }
    }
  }

  getSessionMessageTypeStatsBatch(
    sessionIds: string[],
    options?: SessionMessageTypeStatsBatchOptions
  ): { success: boolean; data?: Record<string, any>; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const normalizedIds = Array.from(
      new Set((sessionIds || []).map((id) => String(id || '').trim()).filter(Boolean))
    )
    if (normalizedIds.length === 0) {
      return { success: true, data: {} }
    }

    try {
      const data: Record<string, any> = {}
      for (const sessionId of normalizedIds) {
        const res = this.getSessionMessageTypeStats(
          sessionId,
          options?.beginTimestamp,
          options?.endTimestamp,
          {
            quickMode: options?.quickMode,
            includeGroupSenderCount: options?.includeGroupSenderCount
          }
        )
        if (res.success && res.data) {
          data[sessionId] = res.data
        }
      }
      return { success: true, data }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  getSessionMessageDateCounts(
    sessionId: string
  ): { success: boolean; counts?: Record<string, number>; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const normalizedSessionId = String(sessionId || '').trim()
    if (!normalizedSessionId) {
      return { success: false, error: 'sessionId 不能为空' }
    }

    try {
      const refs = this.mgr.findMessageTablesForSession(normalizedSessionId)
      const counts: Record<string, number> = {}

      for (const ref of refs) {
        const db = this.mgr.getDb(ref.dbPath, false)
        const ctx = this.inspectMessageTable(ref.dbPath, ref.tableName, db)
        if (!ctx) continue

        const ctCol = quoteIdent(ctx.createTimeCol)
        const tbl = quoteIdent(ref.tableName)
        const rows = db
          .prepare(
            `SELECT strftime('%Y-%m-%d', ${ctCol}, 'unixepoch', 'localtime') AS day_key, COUNT(1) AS cnt
             FROM ${tbl}
             WHERE ${ctCol} > 0
             GROUP BY day_key`
          )
          .all() as Array<{ day_key: unknown; cnt: unknown }>

        for (const row of rows) {
          const dayKey = String(row.day_key || '').trim()
          const cnt = Math.floor(toNumberSafe(row.cnt, 0))
          if (!dayKey || cnt <= 0) continue
          counts[dayKey] = (counts[dayKey] || 0) + cnt
        }
      }

      return { success: true, counts }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  getSessionMessageDateCountsBatch(
    sessionIds: string[]
  ): { success: boolean; data?: Record<string, Record<string, number>>; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const normalizedIds = Array.from(
      new Set((sessionIds || []).map((id) => String(id || '').trim()).filter(Boolean))
    )
    if (normalizedIds.length === 0) {
      return { success: true, data: {} }
    }

    try {
      const data: Record<string, Record<string, number>> = {}
      for (const sessionId of normalizedIds) {
        const res = this.getSessionMessageDateCounts(sessionId)
        data[sessionId] = res.success && res.counts ? res.counts : {}
      }
      return { success: true, data }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  // ==========================================================================
  // 2. 聚合统计、年度报告、双人报告、群聊统计与我的足迹
  // ==========================================================================

  getAggregateStats(
    sessionIds: string[],
    beginTimestamp?: number,
    endTimestamp?: number
  ): { success: boolean; data?: any; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const normalizedIds = Array.from(
      new Set((sessionIds || []).map((id) => String(id || '').trim()).filter(Boolean))
    )
    const { begin, end } = normalizeTimeRange(beginTimestamp, endTimestamp)

    let total = 0
    let sent = 0
    let received = 0
    let firstTime = 0
    let lastTime = 0
    const typeCounts: Record<string, number> = {}
    const hourly = createEmptyHourly()
    const weekday = createEmptyWeekday()
    const daily: Record<string, number> = {}
    const monthly: Record<string, number> = {}
    const sessions: Record<string, { total: number; sent: number; received: number; lastTime: number }> = {}

    if (normalizedIds.length === 0) {
      return {
        success: true,
        data: { total, sent, received, firstTime, lastTime, typeCounts, hourly, weekday, daily, monthly, sessions }
      }
    }

    try {
      for (const sessionId of normalizedIds) {
        const refs = this.mgr.findMessageTablesForSession(sessionId)
        if (refs.length === 0) continue

        let sessTotal = 0
        let sessSent = 0
        let sessReceived = 0
        let sessLastTime = 0

        for (const ref of refs) {
          const db = this.mgr.getDb(ref.dbPath, false)
          const ctx = this.inspectMessageTable(ref.dbPath, ref.tableName, db)
          if (!ctx) continue

          const range = buildTimeRangeWhere(ctx.createTimeCol, begin, end, false)
          const rangePositive = buildTimeRangeWhere(ctx.createTimeCol, begin, end, true)
          const tbl = quoteIdent(ref.tableName)
          const ctCol = quoteIdent(ctx.createTimeCol)
          const typeCol = ctx.localTypeCol ? quoteIdent(ctx.localTypeCol) : '0'
          const mySenderId = this.mgr.getMySenderIdInDb(ref.dbPath)
          const isSentInfo = this.buildIsSentSqlExpr(ctx, mySenderId)

          // 1) 按消息类型聚合总数、收发与起止时间
          const typeRows = db
            .prepare(
              `SELECT
                 ${typeCol} AS local_type,
                 COUNT(1) AS cnt,
                 SUM(${isSentInfo.expr}) AS sent_cnt,
                 MIN(CASE WHEN ${ctCol} > 0 THEN ${ctCol} ELSE NULL END) AS min_ts,
                 MAX(${ctCol}) AS max_ts
               FROM ${tbl}
               ${range.whereSql}
               GROUP BY ${typeCol}`
            )
            .all(...isSentInfo.params, ...range.params) as Array<Record<string, unknown>>

          for (const tr of typeRows) {
            const cnt = toNumberSafe(tr.cnt, 0)
            if (cnt <= 0) continue
            const sCnt = Math.min(cnt, Math.max(0, toNumberSafe(tr.sent_cnt, 0)))
            const rCnt = cnt - sCnt
            const tKey = String(tr.local_type ?? '0')
            const minTs = toNumberSafe(tr.min_ts, 0)
            const maxTs = toNumberSafe(tr.max_ts, 0)

            total += cnt
            sent += sCnt
            received += rCnt
            sessTotal += cnt
            sessSent += sCnt
            sessReceived += rCnt
            typeCounts[tKey] = (typeCounts[tKey] || 0) + cnt

            if (minTs > 0 && (firstTime === 0 || minTs < firstTime)) firstTime = minTs
            if (maxTs > lastTime) lastTime = maxTs
            if (maxTs > sessLastTime) sessLastTime = maxTs
          }

          // 2) 小时与星期分布 (0=周日..6=周六)
          const hwRows = db
            .prepare(
              `SELECT
                 CAST(strftime('%H', ${ctCol}, 'unixepoch', 'localtime') AS INTEGER) AS hh,
                 CAST(strftime('%w', ${ctCol}, 'unixepoch', 'localtime') AS INTEGER) AS ww,
                 COUNT(1) AS cnt
               FROM ${tbl}
               ${rangePositive.whereSql}
               GROUP BY hh, ww`
            )
            .all(...rangePositive.params) as Array<{ hh: unknown; ww: unknown; cnt: unknown }>

          for (const hw of hwRows) {
            const hh = toNumberSafe(hw.hh, -1)
            const ww = toNumberSafe(hw.ww, -1)
            const cnt = toNumberSafe(hw.cnt, 0)
            if (cnt <= 0) continue
            if (hh >= 0 && hh < 24) hourly[hh] = (hourly[hh] || 0) + cnt
            if (ww >= 0 && ww < 7) weekday[ww] = (weekday[ww] || 0) + cnt
          }

          // 3) 日分布与月分布（由 YYYY-MM-DD 派生 YYYY-MM 减少重复扫描）
          const dayRows = db
            .prepare(
              `SELECT
                 strftime('%Y-%m-%d', ${ctCol}, 'unixepoch', 'localtime') AS day_key,
                 COUNT(1) AS cnt
               FROM ${tbl}
               ${rangePositive.whereSql}
               GROUP BY day_key`
            )
            .all(...rangePositive.params) as Array<{ day_key: unknown; cnt: unknown }>

          for (const dr of dayRows) {
            const dayKey = String(dr.day_key || '').trim()
            const cnt = toNumberSafe(dr.cnt, 0)
            if (!dayKey || cnt <= 0) continue
            daily[dayKey] = (daily[dayKey] || 0) + cnt
            const monthKey = dayKey.slice(0, 7)
            if (monthKey.length === 7) {
              monthly[monthKey] = (monthly[monthKey] || 0) + cnt
            }
          }
        }

        if (sessTotal > 0) {
          sessions[sessionId] = {
            total: sessTotal,
            sent: sessSent,
            received: sessReceived,
            lastTime: sessLastTime
          }
        }
      }

      return {
        success: true,
        data: {
          total,
          sent,
          received,
          firstTime,
          lastTime,
          typeCounts,
          hourly,
          weekday,
          daily,
          monthly,
          sessions
        }
      }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  getAvailableYears(sessionIds: string[]): { success: boolean; data?: number[]; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const normalizedIds = Array.from(
      new Set((sessionIds || []).map((id) => String(id || '').trim()).filter(Boolean))
    )
    if (normalizedIds.length === 0) {
      return { success: true, data: [] }
    }

    try {
      const years = new Set<number>()
      for (const sessionId of normalizedIds) {
        const refs = this.mgr.findMessageTablesForSession(sessionId)
        for (const ref of refs) {
          const db = this.mgr.getDb(ref.dbPath, false)
          const ctx = this.inspectMessageTable(ref.dbPath, ref.tableName, db)
          if (!ctx) continue

          const ctCol = quoteIdent(ctx.createTimeCol)
          const tbl = quoteIdent(ref.tableName)
          const rows = db
            .prepare(
              `SELECT DISTINCT CAST(strftime('%Y', ${ctCol}, 'unixepoch', 'localtime') AS INTEGER) AS yr
               FROM ${tbl}
               WHERE ${ctCol} > 0`
            )
            .all() as Array<{ yr: unknown }>

          for (const row of rows) {
            const yr = toNumberSafe(row.yr, 0)
            if (yr >= MIN_VALID_YEAR && yr <= MAX_VALID_YEAR) {
              years.add(yr)
            }
          }
        }
      }

      const sorted = Array.from(years).sort((a, b) => a - b)
      return { success: true, data: sorted }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  getAnnualReportStats(
    sessionIds: string[],
    beginTimestamp?: number,
    endTimestamp?: number
  ): { success: boolean; data?: any; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const normalizedIds = Array.from(
      new Set((sessionIds || []).map((id) => String(id || '').trim()).filter(Boolean))
    )
    const { begin, end } = normalizeTimeRange(beginTimestamp, endTimestamp)

    let total = 0
    const daily: Record<string, number> = {}
    const sessions: Record<string, { sent: number; received: number; monthly: Record<string, number> }> = {}

    if (normalizedIds.length === 0) {
      return { success: true, data: { total, daily, sessions } }
    }

    try {
      for (const sessionId of normalizedIds) {
        const refs = this.mgr.findMessageTablesForSession(sessionId)
        if (refs.length === 0) continue

        let sessSent = 0
        let sessReceived = 0
        const sessMonthly: Record<string, number> = {}

        for (const ref of refs) {
          const db = this.mgr.getDb(ref.dbPath, false)
          const ctx = this.inspectMessageTable(ref.dbPath, ref.tableName, db)
          if (!ctx) continue

          const range = buildTimeRangeWhere(ctx.createTimeCol, begin, end, true)
          const tbl = quoteIdent(ref.tableName)
          const ctCol = quoteIdent(ctx.createTimeCol)
          const mySenderId = this.mgr.getMySenderIdInDb(ref.dbPath)
          const isSentInfo = this.buildIsSentSqlExpr(ctx, mySenderId)

          const rows = db
            .prepare(
              `SELECT
                 strftime('%Y-%m-%d', ${ctCol}, 'unixepoch', 'localtime') AS day_key,
                 COUNT(1) AS cnt,
                 SUM(${isSentInfo.expr}) AS sent_cnt
               FROM ${tbl}
               ${range.whereSql}
               GROUP BY day_key`
            )
            .all(...isSentInfo.params, ...range.params) as Array<Record<string, unknown>>

          for (const row of rows) {
            const dayKey = String(row.day_key || '').trim()
            const cnt = toNumberSafe(row.cnt, 0)
            if (!dayKey || cnt <= 0) continue
            const sCnt = Math.min(cnt, Math.max(0, toNumberSafe(row.sent_cnt, 0)))
            const rCnt = cnt - sCnt

            total += cnt
            sessSent += sCnt
            sessReceived += rCnt
            daily[dayKey] = (daily[dayKey] || 0) + cnt

            const monthNum = Number.parseInt(dayKey.slice(5, 7), 10)
            if (monthNum >= 1 && monthNum <= 12) {
              const mKey = String(monthNum)
              sessMonthly[mKey] = (sessMonthly[mKey] || 0) + cnt
            }
          }
        }

        if (sessSent + sessReceived > 0) {
          sessions[sessionId] = {
            sent: sessSent,
            received: sessReceived,
            monthly: sessMonthly
          }
        }
      }

      return { success: true, data: { total, daily, sessions } }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  getAnnualReportExtras(
    sessionIds: string[],
    beginTimestamp?: number,
    endTimestamp?: number,
    peakDayBegin?: number,
    peakDayEnd?: number
  ): { success: boolean; data?: any; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const normalizedIds = Array.from(
      new Set((sessionIds || []).map((id) => String(id || '').trim()).filter(Boolean))
    )
    const { begin, end } = normalizeTimeRange(beginTimestamp, endTimestamp)
    const peakBegin = normalizeTimestampSec(peakDayBegin || 0)
    const peakEnd = normalizeTimestampSec(peakDayEnd || 0)

    const heatmap = createEmptyHeatmap()
    const midnight: Record<string, number> = {}
    const conversation: Record<string, { initiated: number; received: number }> = {}
    const response: Record<string, { avg: number; fastest: number; count: number }> = {}
    const peakDay: Record<string, number> = {}
    const phraseCounts = new Map<string, number>()
    let bestStreak = { sessionId: '', days: 0, startDate: '', endDate: '' }

    if (normalizedIds.length === 0) {
      return {
        success: true,
        data: { heatmap, midnight, conversation, response, peakDay, topPhrases: [], streak: bestStreak }
      }
    }

    try {
      for (const sessionId of normalizedIds) {
        const rows = this.fetchSortedMessagesForSession(sessionId, begin, end, { includeContent: true })
        if (rows.length === 0) continue

        let midnightCount = 0
        let initiated = 0
        let receivedConv = 0
        let peakCount = 0
        let replySum = 0
        let replyCount = 0
        let fastestReply = Infinity

        let prevTime = 0
        let prevIsSent: boolean | null = null
        const sessionDates = new Set<string>()

        for (const msg of rows) {
          const dt = new Date(msg.createTime * 1000)
          const wIdx = getMondayBasedWeekday(dt)
          const hour = dt.getHours()
          heatmap[wIdx][hour] += 1

          if (isMidnightHour(hour)) {
            midnightCount += 1
          }

          if (peakBegin > 0 && peakEnd > 0 && msg.createTime >= peakBegin && msg.createTime <= peakEnd) {
            peakCount += 1
          }

          sessionDates.add(formatDateYmd(msg.createTime))

          // 对话发起与回复耗时分析
          if (prevTime === 0 || msg.createTime - prevTime >= CONVERSATION_GAP_SEC) {
            if (msg.isSent) initiated += 1
            else receivedConv += 1
          } else if (prevIsSent === false && msg.isSent === true) {
            const delta = msg.createTime - prevTime
            if (delta > 0 && delta <= MAX_RESPONSE_LATENCY_SEC) {
              replySum += delta
              replyCount += 1
              if (delta < fastestReply) fastestReply = delta
            }
          }
          prevTime = msg.createTime
          prevIsSent = msg.isSent

          // 短文本常用语统计 (local_type = 1)
          if (msg.localType === MSG_TYPE_TEXT && msg.isSent && msg.content) {
            const text = msg.content.trim()
            if (isValidShortPhrase(text)) {
              phraseCounts.set(text, (phraseCounts.get(text) || 0) + 1)
            }
          }
        }

        if (midnightCount > 0) midnight[sessionId] = midnightCount
        if (initiated > 0 || receivedConv > 0) {
          conversation[sessionId] = { initiated, received: receivedConv }
        }
        if (replyCount > 0) {
          response[sessionId] = {
            avg: Math.round((replySum / replyCount) * 10) / 10,
            fastest: fastestReply === Infinity ? 0 : fastestReply,
            count: replyCount
          }
        }
        if (peakCount > 0) peakDay[sessionId] = peakCount

        const sessStreak = computeLongestStreakFromDates(sessionDates)
        if (sessStreak.days > bestStreak.days) {
          bestStreak = {
            sessionId,
            days: sessStreak.days,
            startDate: sessStreak.startDate,
            endDate: sessStreak.endDate
          }
        }
      }

      const topPhrases = sortPhraseMap(phraseCounts, TOP_PHRASE_LIMIT)
      return {
        success: true,
        data: {
          heatmap,
          midnight,
          conversation,
          response,
          peakDay,
          topPhrases,
          streak: bestStreak
        }
      }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  getDualReportStats(
    sessionId: string,
    beginTimestamp?: number,
    endTimestamp?: number
  ): { success: boolean; data?: any; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const normalizedSessionId = String(sessionId || '').trim()
    if (!normalizedSessionId) {
      return { success: false, error: 'sessionId 不能为空' }
    }

    const { begin, end } = normalizeTimeRange(beginTimestamp, endTimestamp)

    try {
      const rows = this.fetchSortedMessagesForSession(normalizedSessionId, begin, end, { includeContent: true })
      const counts = { total: 0, words: 0, image: 0, voice: 0, emoji: 0 }
      const heatmap = createEmptyHeatmap()
      const initiative = { initiated: 0, received: 0 }
      const monthly: Record<string, number> = {}
      const dates = new Set<string>()

      const allPhraseMap = new Map<string, number>()
      const myPhraseMap = new Map<string, number>()
      const friendPhraseMap = new Map<string, number>()
      const emojiMap = new Map<string, { content: string; md5: string; cdnUrl: string; isMe: boolean; isSend: number; count: number }>()

      let prevTime = 0
      let prevIsSent: boolean | null = null
      let replySum = 0
      let replyCount = 0
      let fastestReply = Infinity

      for (const msg of rows) {
        counts.total += 1
        const dt = new Date(msg.createTime * 1000)
        heatmap[getMondayBasedWeekday(dt)][dt.getHours()] += 1
        dates.add(formatDateYmd(msg.createTime))

        const ym = formatMonthYm(msg.createTime)
        monthly[ym] = (monthly[ym] || 0) + 1

        if (prevTime === 0 || msg.createTime - prevTime >= CONVERSATION_GAP_SEC) {
          if (msg.isSent) initiative.initiated += 1
          else initiative.received += 1
        } else if (prevIsSent === false && msg.isSent === true) {
          const delta = msg.createTime - prevTime
          if (delta > 0 && delta <= MAX_RESPONSE_LATENCY_SEC) {
            replySum += delta
            replyCount += 1
            if (delta < fastestReply) fastestReply = delta
          }
        }
        prevTime = msg.createTime
        prevIsSent = msg.isSent

        if (msg.localType === MSG_TYPE_TEXT || msg.localType === MSG_TYPE_TEXT_EXT) {
          const text = msg.content.trim()
          if (text && !text.startsWith('<?xml') && !text.startsWith('<msg>')) {
            counts.words += text.length
            if (msg.localType === MSG_TYPE_TEXT && isValidShortPhrase(text)) {
              allPhraseMap.set(text, (allPhraseMap.get(text) || 0) + 1)
              const sideMap = msg.isSent ? myPhraseMap : friendPhraseMap
              sideMap.set(text, (sideMap.get(text) || 0) + 1)
            }
          }
        } else if (msg.localType === MSG_TYPE_IMAGE) {
          counts.image += 1
        } else if (msg.localType === MSG_TYPE_VOICE) {
          counts.voice += 1
        } else if (msg.localType === MSG_TYPE_EMOJI) {
          counts.emoji += 1
          const md5 = extractEmojiMd5(msg.content)
          const cdnUrl = extractEmojiCdnUrl(msg.content)
          if (md5 || msg.content) {
            const key = `${msg.isSent ? '1' : '0'}:${md5 || msg.content.slice(0, 64)}`
            const existing = emojiMap.get(key)
            if (existing) {
              existing.count += 1
              if (!existing.cdnUrl && cdnUrl) existing.cdnUrl = cdnUrl
            } else {
              emojiMap.set(key, {
                content: msg.content,
                md5,
                cdnUrl,
                isMe: msg.isSent,
                isSend: msg.isSent ? 1 : 0,
                count: 1
              })
            }
          }
        }
      }

      const myEmojis = Array.from(emojiMap.values())
        .filter((e) => e.isMe)
        .sort((a, b) => b.count - a.count)
        .slice(0, TOP_EMOJI_PER_SIDE_LIMIT)
      const friendEmojis = Array.from(emojiMap.values())
        .filter((e) => !e.isMe)
        .sort((a, b) => b.count - a.count)
        .slice(0, TOP_EMOJI_PER_SIDE_LIMIT)

      const emojis = [...myEmojis, ...friendEmojis].sort((a, b) => b.count - a.count)
      const response = {
        avg: replyCount > 0 ? Math.round((replySum / replyCount) * 10) / 10 : 0,
        fastest: replyCount > 0 && fastestReply !== Infinity ? fastestReply : 0,
        count: replyCount
      }
      const streak = computeLongestStreakFromDates(dates)

      return {
        success: true,
        data: {
          counts,
          emojis,
          phrases: sortPhraseMap(allPhraseMap, TOP_PHRASE_LIMIT),
          myPhrases: sortPhraseMap(myPhraseMap, TOP_PHRASE_LIMIT),
          friendPhrases: sortPhraseMap(friendPhraseMap, TOP_PHRASE_LIMIT),
          heatmap,
          initiative,
          response,
          monthly,
          streak
        }
      }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  getGroupStats(
    chatroomId: string,
    beginTimestamp?: number,
    endTimestamp?: number
  ): { success: boolean; data?: any; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const normalizedRoomId = String(chatroomId || '').trim()
    if (!normalizedRoomId) {
      return { success: false, error: 'chatroomId 不能为空' }
    }

    const { begin, end } = normalizeTimeRange(beginTimestamp, endTimestamp)
    const senders: Record<string, number> = {}
    const idMap: Record<string, string> = {}
    const hourly = createEmptyHourly()
    const typeCounts: Record<string, number> = {}

    try {
      const refs = this.mgr.findMessageTablesForSession(normalizedRoomId)
      const myWxid = this.mgr.getMyWxid()

      for (const ref of refs) {
        const db = this.mgr.getDb(ref.dbPath, false)
        const ctx = this.inspectMessageTable(ref.dbPath, ref.tableName, db)
        if (!ctx) continue

        const range = buildTimeRangeWhere(ctx.createTimeCol, begin, end, false)
        const rangePositive = buildTimeRangeWhere(ctx.createTimeCol, begin, end, true)
        const tbl = quoteIdent(ref.tableName)
        const ctCol = quoteIdent(ctx.createTimeCol)

        // 发送者统计：优先解析为用户名跨分片合并，并同步填充 idMap
        if (ctx.realSenderCol) {
          const senderIdent = quoteIdent(ctx.realSenderCol)
          const senderRows = db
            .prepare(
              `SELECT ${senderIdent} AS sid, COUNT(1) AS cnt
               FROM ${tbl}
               ${range.whereSql}
               GROUP BY ${senderIdent}`
            )
            .all(...range.params) as Array<{ sid: unknown; cnt: unknown }>

          for (const sr of senderRows) {
            const sid = toNumberSafe(sr.sid, 0)
            const cnt = toNumberSafe(sr.cnt, 0)
            if (cnt <= 0) continue
            const uname = sid > 0 ? this.mgr.resolveSenderUsername(ref.dbPath, sid) : ''
            const senderKey = uname || (sid > 0 ? String(sid) : myWxid || 'unknown')
            if (sid > 0 && uname) {
              idMap[String(sid)] = uname
            }
            if (uname) {
              idMap[uname] = uname
            }
            senders[senderKey] = (senders[senderKey] || 0) + cnt
          }
        }

        // 小时分布
        const hourRows = db
          .prepare(
            `SELECT CAST(strftime('%H', ${ctCol}, 'unixepoch', 'localtime') AS INTEGER) AS hh, COUNT(1) AS cnt
             FROM ${tbl}
             ${rangePositive.whereSql}
             GROUP BY hh`
          )
          .all(...rangePositive.params) as Array<{ hh: unknown; cnt: unknown }>

        for (const hr of hourRows) {
          const hh = toNumberSafe(hr.hh, -1)
          const cnt = toNumberSafe(hr.cnt, 0)
          if (hh >= 0 && hh < 24 && cnt > 0) {
            hourly[hh] = (hourly[hh] || 0) + cnt
          }
        }

        // 消息类型分布
        if (ctx.localTypeCol) {
          const typeIdent = quoteIdent(ctx.localTypeCol)
          const typeRows = db
            .prepare(
              `SELECT ${typeIdent} AS local_type, COUNT(1) AS cnt
               FROM ${tbl}
               ${range.whereSql}
               GROUP BY ${typeIdent}`
            )
            .all(...range.params) as Array<{ local_type: unknown; cnt: unknown }>

          for (const tr of typeRows) {
            const cnt = toNumberSafe(tr.cnt, 0)
            if (cnt <= 0) continue
            const key = String(tr.local_type ?? '0')
            typeCounts[key] = (typeCounts[key] || 0) + cnt
          }
        }
      }

      return {
        success: true,
        data: {
          sessions: {
            [normalizedRoomId]: { senders }
          },
          idMap,
          hourly,
          typeCounts
        }
      }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  getMyFootprintStats(
    options: MyFootprintStatsOptions
  ): { success: boolean; data?: any; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const startedAt = Date.now()
    const { begin, end } = normalizeTimeRange(options?.beginTimestamp, options?.endTimestamp)
    const myWxid = String(options?.myWxid || this.mgr.getMyWxid() || '').trim()
    const identitySet = buildIdentitySet(myWxid, this.mgr.getMyWxid())
    const privateSessionIds = Array.from(
      new Set((options?.privateSessionIds || []).map((s) => String(s || '').trim()).filter(Boolean))
    )
    const groupSessionIds = Array.from(
      new Set((options?.groupSessionIds || []).map((s) => String(s || '').trim()).filter(Boolean))
    )
    const mentionLimit = Math.max(0, Math.floor(Number(options?.mentionLimit || 0)))
    const privateLimit = Math.max(0, Math.floor(Number(options?.privateLimit || 0)))
    const mentionMode = String(options?.mentionMode || 'text_at_me').trim().toLowerCase()

    const scannedDbs = new Set<string>()
    let privateTruncated = false
    let mentionTruncated = false

    const privateSessions: Array<{
      session_id: string
      incoming_count: number
      outgoing_count: number
      replied: boolean
      first_incoming_ts: number
      first_reply_ts: number
      latest_ts: number
      anchor_local_id: number
      anchor_create_time: number
    }> = []

    const privateSegments: Array<{
      session_id: string
      segment_index: number
      start_ts: number
      end_ts: number
      duration_sec: number
      incoming_count: number
      outgoing_count: number
      message_count: number
      replied: boolean
      first_incoming_ts: number
      first_reply_ts: number
      latest_ts: number
      anchor_local_id: number
      anchor_create_time: number
    }> = []

    const mentions: Array<{
      session_id: string
      local_id: number
      create_time: number
      sender_username: string
      message_content: string
      source: string
    }> = []

    try {
      // 1) 私聊会话统计与分段（按 >= 1800s 间隔切分）
      for (const sessionId of privateSessionIds) {
        const refs = this.mgr.findMessageTablesForSession(sessionId)
        for (const r of refs) scannedDbs.add(r.dbPath.toLowerCase())

        const rows = this.fetchSortedMessagesForSession(sessionId, begin, end, { myWxid })
        if (rows.length === 0) continue

        let incomingCount = 0
        let outgoingCount = 0
        let firstIncomingTs = 0
        let firstReplyTs = 0
        let latestTs = 0
        let anchorLocalId = 0
        let anchorCreateTime = 0

        let segmentIdx = 0
        let activeSeg: PrivateSegmentWorking | null = null
        let lastSegTs = 0

        const flushSegment = () => {
          if (!activeSeg) return
          const msgCount = activeSeg.incoming_count + activeSeg.outgoing_count
          if (activeSeg.start_ts > 0 && msgCount > 0) {
            privateSegments.push({
              session_id: sessionId,
              segment_index: activeSeg.segment_index,
              start_ts: activeSeg.start_ts,
              end_ts: activeSeg.end_ts,
              duration_sec: Math.max(0, activeSeg.end_ts - activeSeg.start_ts),
              incoming_count: activeSeg.incoming_count,
              outgoing_count: activeSeg.outgoing_count,
              message_count: msgCount,
              replied: activeSeg.incoming_count > 0 && activeSeg.outgoing_count > 0,
              first_incoming_ts: activeSeg.first_incoming_ts,
              first_reply_ts: activeSeg.first_reply_ts,
              latest_ts: activeSeg.end_ts,
              anchor_local_id: activeSeg.anchor_local_id,
              anchor_create_time: activeSeg.anchor_create_time
            })
          }
          activeSeg = null
        }

        for (const msg of rows) {
          if (!activeSeg || (lastSegTs > 0 && msg.createTime - lastSegTs >= CONVERSATION_GAP_SEC)) {
            flushSegment()
            segmentIdx += 1
            activeSeg = {
              segment_index: segmentIdx,
              start_ts: msg.createTime,
              end_ts: msg.createTime,
              incoming_count: 0,
              outgoing_count: 0,
              first_incoming_ts: 0,
              first_reply_ts: 0,
              anchor_local_id: msg.localId,
              anchor_create_time: msg.createTime
            }
          }

          if (msg.isSent) {
            outgoingCount += 1
            if (firstIncomingTs > 0 && msg.createTime >= firstIncomingTs && firstReplyTs === 0) {
              firstReplyTs = msg.createTime
            }
            activeSeg.outgoing_count += 1
            if (activeSeg.first_incoming_ts > 0 && msg.createTime >= activeSeg.first_incoming_ts && activeSeg.first_reply_ts === 0) {
              activeSeg.first_reply_ts = msg.createTime
            }
          } else {
            incomingCount += 1
            if (firstIncomingTs === 0 || msg.createTime < firstIncomingTs) {
              firstIncomingTs = msg.createTime
            }
            activeSeg.incoming_count += 1
            if (activeSeg.first_incoming_ts === 0 || msg.createTime < activeSeg.first_incoming_ts) {
              activeSeg.first_incoming_ts = msg.createTime
            }
          }

          if (msg.createTime > latestTs || (msg.createTime === latestTs && msg.localId > anchorLocalId)) {
            latestTs = msg.createTime
            anchorLocalId = msg.localId
            anchorCreateTime = msg.createTime
          }

          activeSeg.end_ts = msg.createTime
          lastSegTs = msg.createTime
        }
        flushSegment()

        privateSessions.push({
          session_id: sessionId,
          incoming_count: incomingCount,
          outgoing_count: outgoingCount,
          replied: incomingCount > 0 && outgoingCount > 0,
          first_incoming_ts: firstIncomingTs,
          first_reply_ts: firstReplyTs,
          latest_ts: latestTs,
          anchor_local_id: anchorLocalId,
          anchor_create_time: anchorCreateTime
        })
      }

      privateSessions.sort((a, b) =>
        b.latest_ts !== a.latest_ts ? b.latest_ts - a.latest_ts : a.session_id.localeCompare(b.session_id)
      )
      if (privateLimit > 0 && privateSessions.length > privateLimit) {
        privateSessions.length = privateLimit
        privateTruncated = true
      }

      const keptPrivateSet = new Set(privateSessions.map((s) => s.session_id))
      const filteredSegments = privateSegments
        .filter((seg) => keptPrivateSet.has(seg.session_id))
        .sort((a, b) => {
          if (a.start_ts !== b.start_ts) return a.start_ts - b.start_ts
          if (a.session_id !== b.session_id) return a.session_id.localeCompare(b.session_id)
          return a.segment_index - b.segment_index
        })

      // 2) 群聊 @我 消息扫描
      for (const groupId of groupSessionIds) {
        const refs = this.mgr.findMessageTablesForSession(groupId)
        for (const r of refs) scannedDbs.add(r.dbPath.toLowerCase())

        const rows = this.fetchSortedMessagesForSession(groupId, begin, end, {
          includeContent: true,
          includeSource: true,
          myWxid
        })
        for (const msg of rows) {
          const textBody = stripGroupSenderPrefix(msg.content)
          const matchedBySource = sourceMatchesMention(msg.source, identitySet)
          const matchedByText = mentionMode !== 'source_only' && textBody.includes('@')
          if (!matchedBySource && !matchedByText) continue

          mentions.push({
            session_id: groupId,
            local_id: msg.localId,
            create_time: msg.createTime,
            sender_username: msg.senderUsername,
            message_content: msg.content,
            source: msg.source
          })
        }
      }

      mentions.sort((a, b) =>
        b.create_time !== a.create_time ? b.create_time - a.create_time : b.local_id - a.local_id
      )
      if (mentionLimit > 0 && mentions.length > mentionLimit) {
        mentions.length = mentionLimit
        mentionTruncated = true
      }

      const mentionGroupMap = new Map<string, { session_id: string; count: number; latest_ts: number }>()
      for (const m of mentions) {
        const grp = mentionGroupMap.get(m.session_id) || {
          session_id: m.session_id,
          count: 0,
          latest_ts: 0
        }
        grp.count += 1
        if (m.create_time > grp.latest_ts) grp.latest_ts = m.create_time
        mentionGroupMap.set(m.session_id, grp)
      }

      const mentionGroups = Array.from(mentionGroupMap.values()).sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count
        if (b.latest_ts !== a.latest_ts) return b.latest_ts - a.latest_ts
        return a.session_id.localeCompare(b.session_id)
      })

      const privateInboundPeople = privateSessions.filter((s) => s.incoming_count > 0).length
      const privateRepliedPeople = privateSessions.filter((s) => s.replied).length
      const privateOutboundPeople = privateSessions.filter((s) => s.outgoing_count > 0).length

      return {
        success: true,
        data: {
          summary: {
            private_inbound_people: privateInboundPeople,
            private_replied_people: privateRepliedPeople,
            private_outbound_people: privateOutboundPeople,
            private_reply_rate: privateInboundPeople > 0 ? privateRepliedPeople / privateInboundPeople : 0,
            mention_count: mentions.length,
            mention_group_count: mentionGroups.length
          },
          private_sessions: privateSessions,
          private_segments: filteredSegments,
          mentions,
          mention_groups: mentionGroups,
          diagnostics: {
            truncated: privateTruncated || mentionTruncated,
            scanned_dbs: scannedDbs.size,
            elapsed_ms: Math.max(0, Date.now() - startedAt),
            mention_truncated: mentionTruncated,
            private_truncated: privateTruncated
          }
        }
      }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  // ==========================================================================
  // 3. 朋友圈 (SNS: sns.db -> SnsTimeLine)
  // ==========================================================================

  private resolveSnsSchema(dbPath: string, db: SqliteDatabase): SnsTableSchema | null {
    const tables = this.mgr.listTableNames(db)
    const tableName =
      tables.find((t) => /^SnsTimeLine$/i.test(t)) ||
      tables.find((t) => /timeline/i.test(t)) ||
      tables.find((t) => /sns/i.test(t)) ||
      null
    if (!tableName) return null

    const cols = this.mgr.getTableColumns(dbPath, tableName, db)
    const colMap = buildColumnMap(cols)
    const contentCandidates = ['content', 'raw_xml', 'content_buf', 'packed_info_data']
    const contentCols = contentCandidates
      .map((c) => findColumn(colMap, c))
      .filter((c): c is string => Boolean(c))

    return {
      tableName,
      colMap,
      idCol: findColumn(colMap, 'tid', 'sns_id', 'id'),
      userCol: findColumn(colMap, 'user_name', 'username', 'userName'),
      createTimeCol: findColumn(colMap, 'create_time', 'createTime'),
      contentCols,
      typeCol: findColumn(colMap, 'type', 'content_style', 'contentStyle'),
      likeCol: findColumn(colMap, 'like_list', 'likes'),
      commentCol: findColumn(colMap, 'comment_list', 'comments')
    }
  }

  private loadCompanionSnsComments(
    dbPath: string,
    db: SqliteDatabase,
    tids: string[]
  ): {
    likesByTid: Map<string, SnsLikeEntry[]>
    commentsByTid: Map<string, SnsCommentItem[]>
  } {
    const likesByTid = new Map<string, SnsLikeEntry[]>()
    const commentsByTid = new Map<string, SnsCommentItem[]>()
    if (tids.length === 0) return { likesByTid, commentsByTid }

    const tables = this.mgr.listTableNames(db)
    const commentTable = tables.find((t) => /^SnsComment$/i.test(t))
    if (!commentTable) return { likesByTid, commentsByTid }

    try {
      const cols = this.mgr.getTableColumns(dbPath, commentTable, db)
      const colMap = buildColumnMap(cols)
      const tidCol = findColumn(colMap, 'tid', 'sns_id', 'feed_id', 'id')
      if (!tidCol) return { likesByTid, commentsByTid }

      const typeCol = findColumn(colMap, 'type', 'comment_type')
      const userCol = findColumn(colMap, 'from_username', 'user_name', 'username')
      const nickCol = findColumn(colMap, 'from_nickname', 'nickname', 'nick_name')
      const contentCol = findColumn(colMap, 'content', 'comment_content')
      const cmtIdCol = findColumn(colMap, 'comment_id', 'cmtid', 'local_id')
      const refIdCol = findColumn(colMap, 'ref_comment_id', 'reply_comment_id')
      const refUserCol = findColumn(colMap, 'to_username', 'ref_username')
      const refNickCol = findColumn(colMap, 'to_nickname', 'ref_nickname')

      const placeholders = tids.map(() => '?').join(', ')
      const sql = `SELECT * FROM ${quoteIdent(commentTable)} WHERE CAST(${quoteIdent(tidCol)} AS TEXT) IN (${placeholders})`
      const rows = db.prepare(sql).all(...tids) as Array<Record<string, unknown>>

      for (const r of rows) {
        const tid = String(r[tidCol] ?? '').trim()
        if (!tid) continue
        const cType = typeCol ? toNumberSafe(r[typeCol], 0) : 0
        const username = userCol ? String(r[userCol] ?? '').trim() : ''
        const nickname = nickCol ? String(r[nickCol] ?? '').trim() : ''
        const content = contentCol ? decodeZstdOrText(r[contentCol]).trim() : ''

        // WeChat SnsComment 中 type=1 通常为点赞，type=2 为文字评论
        if (cType === 1 || (!content && (username || nickname))) {
          const list = likesByTid.get(tid) || []
          list.push({ username: username || undefined, nickname: nickname || undefined })
          likesByTid.set(tid, list)
        } else if (content) {
          const list = commentsByTid.get(tid) || []
          const rawRefId = refIdCol ? String(r[refIdCol] ?? '').trim() : ''
          list.push({
            id: cmtIdCol ? String(r[cmtIdCol] ?? '') : String(list.length + 1),
            nickname: nickname || username,
            username: username || undefined,
            content,
            refCommentId: rawRefId === '0' ? '' : rawRefId,
            refUsername: refUserCol ? String(r[refUserCol] ?? '').trim() || undefined : undefined,
            refNickname: refNickCol ? String(r[refNickCol] ?? '').trim() || undefined : undefined
          })
          commentsByTid.set(tid, list)
        }
      }
    } catch {
      // 伴生表结构不匹配时回退 XML 解析结果
    }

    return { likesByTid, commentsByTid }
  }

  private parseSnsTimelineRow(
    row: Record<string, unknown>,
    schema: SnsTableSchema,
    companionLikes?: SnsLikeEntry[],
    companionComments?: SnsCommentItem[]
  ): ParsedSnsPost {
    let rawXml = ''
    for (const col of schema.contentCols) {
      const val = row[col]
      if (val === null || val === undefined) continue
      const decoded = decodeZstdOrText(val)
      if (decoded && (decoded.includes('<TimelineObject') || decoded.includes('<'))) {
        rawXml = decoded
        break
      }
      if (!rawXml && decoded) rawXml = decoded
    }

    // 剥离点赞与评论区块后提取顶层字段，避免误命中子元素同名标签
    const topXml = rawXml
      .replace(/<(?:LikeUserList|likeUserList|likeList|like_user_list)>[\s\S]*?<\/(?:LikeUserList|likeUserList|likeList|like_user_list)>/gi, '')
      .replace(/<(?:CommentUserList|commentUserList|commentList|comment_user_list)>[\s\S]*?<\/(?:CommentUserList|commentUserList|commentList|comment_user_list)>/gi, '')

    const contentObjXml = /<ContentObject\b[^>]*>([\s\S]*?)<\/ContentObject>/i.exec(topXml)?.[1] || ''
    const rowTid = schema.idCol && row[schema.idCol] !== null && row[schema.idCol] !== undefined
      ? String(row[schema.idCol])
      : ''
    const xmlId = extractXmlTag(topXml, 'id')
    const tid = rowTid || xmlId
    const id = xmlId || rowTid

    const rowUser = schema.userCol && row[schema.userCol] !== null && row[schema.userCol] !== undefined
      ? String(row[schema.userCol]).trim()
      : ''
    const username = rowUser || extractXmlTag(topXml, 'username')
    const nickname = extractXmlTag(topXml, 'nickname') || ''

    const rowCreateTime = schema.createTimeCol ? normalizeTimestampSec(toNumberSafe(row[schema.createTimeCol], 0)) : 0
    const xmlCreateTime = normalizeTimestampSec(Number.parseInt(extractXmlTag(topXml, 'createTime'), 10) || 0)
    const createTime = rowCreateTime || xmlCreateTime

    const contentDesc = extractXmlTag(topXml, 'contentDesc')
    const title = extractXmlTag(contentObjXml, 'title') || extractXmlTag(topXml, 'title')
    const contentUrl = extractXmlTag(contentObjXml, 'contentUrl') || extractXmlTag(topXml, 'contentUrl')
    const xmlStyleStr = extractXmlTag(contentObjXml, 'contentStyle') || extractXmlTag(topXml, 'contentStyle')
    const xmlStyle = xmlStyleStr ? Number.parseInt(xmlStyleStr, 10) : NaN
    const rowType = schema.typeCol ? toNumberSafe(row[schema.typeCol], 0) : 0
    const media = parseSnsMediaFromXml(topXml)
    const resolvedType = Number.isFinite(xmlStyle) && xmlStyle > 0
      ? xmlStyle
      : (rowType > 0 ? rowType : (media.length > 0 ? 1 : 2))

    const location = parseSnsLocationFromXml(topXml)

    let likeEntries = parseSnsLikesFromXml(rawXml)
    if (likeEntries.length === 0 && schema.likeCol && row[schema.likeCol]) {
      const parsedLikes = parseCompanionListField(row[schema.likeCol])
      for (const item of parsedLikes) {
        if (typeof item === 'string' && item.trim()) {
          likeEntries.push({ nickname: item.trim() })
        } else if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>
          const u = String(obj.username || obj.user_name || '').trim() || undefined
          const n = String(obj.nickname || obj.nickName || '').trim() || undefined
          if (u || n) likeEntries.push({ username: u, nickname: n })
        }
      }
    }
    if (likeEntries.length === 0 && companionLikes && companionLikes.length > 0) {
      likeEntries = companionLikes
    }
    const likes = likeEntries
      .map((l) => (l.nickname || l.username || '').trim())
      .filter(Boolean)

    let comments = parseSnsCommentsFromXml(rawXml)
    if (comments.length === 0 && schema.commentCol && row[schema.commentCol]) {
      const parsedComments = parseCompanionListField(row[schema.commentCol])
      for (let i = 0; i < parsedComments.length; i++) {
        const item = parsedComments[i]
        if (!item || typeof item !== 'object') continue
        const obj = item as Record<string, unknown>
        const cContent = String(obj.content || '').trim()
        const cNick = String(obj.nickname || obj.nickName || obj.username || '').trim()
        if (!cNick || !cContent) continue
        const rawRef = String(obj.refCommentId || obj.ref_comment_id || '').trim()
        comments.push({
          id: String(obj.id || obj.cmtid || i + 1),
          nickname: cNick,
          username: String(obj.username || '').trim() || undefined,
          content: cContent,
          refCommentId: rawRef === '0' ? '' : rawRef,
          refNickname: String(obj.refNickname || '').trim() || undefined
        })
      }
    }
    if (comments.length === 0 && companionComments && companionComments.length > 0) {
      comments = companionComments
    }

    return {
      id,
      tid,
      username,
      nickname,
      createTime,
      contentDesc,
      contentUrl: contentUrl || undefined,
      linkUrl: contentUrl || undefined,
      title: title || undefined,
      linkTitle: title || undefined,
      contentStyle: resolvedType,
      type: resolvedType,
      media,
      likes,
      comments,
      location,
      rawXml,
      likeEntries
    }
  }

  private toPublicSnsPost(parsed: ParsedSnsPost): Record<string, any> {
    const { likeEntries: _omit, ...publicPost } = parsed
    return publicPost
  }

  getSnsTimeline(
    limit: number,
    offset: number,
    usernames?: string[],
    keyword?: string,
    startTime?: number,
    endTime?: number
  ): { success: boolean; timeline?: any[]; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const snsDbPath = this.mgr.findSnsDbPath()
    if (!snsDbPath) {
      return { success: false, error: '未找到朋友圈数据库 (sns.db)' }
    }

    const safeLimit = Math.max(1, Math.floor(Number(limit) || 20))
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0))
    const cleanUsers = Array.from(
      new Set((usernames || []).map((u) => String(u || '').trim()).filter(Boolean))
    )
    const cleanKeyword = String(keyword || '').trim().toLowerCase()
    const { begin, end } = normalizeTimeRange(startTime, endTime)

    try {
      const db = this.mgr.getDb(snsDbPath, false)
      const schema = this.resolveSnsSchema(snsDbPath, db)
      if (!schema) {
        return { success: true, timeline: [] }
      }

      const whereParts: string[] = []
      const params: Array<bigint | number | string> = []

      if (cleanUsers.length > 0 && schema.userCol) {
        const placeholders = cleanUsers.map(() => '?').join(', ')
        whereParts.push(`${quoteIdent(schema.userCol)} IN (${placeholders})`)
        params.push(...cleanUsers)
      }
      if (schema.createTimeCol) {
        if (begin > 0) {
          whereParts.push(`${quoteIdent(schema.createTimeCol)} >= ?`)
          params.push(toSqlInt(begin))
        }
        if (end > 0) {
          whereParts.push(`${quoteIdent(schema.createTimeCol)} <= ?`)
          params.push(toSqlInt(end))
        }
      }

      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : ''
      const orderParts: string[] = []
      if (schema.createTimeCol) orderParts.push(`${quoteIdent(schema.createTimeCol)} DESC`)
      if (schema.idCol) orderParts.push(`${quoteIdent(schema.idCol)} DESC`)
      if (orderParts.length === 0) orderParts.push('rowid DESC')
      const orderSql = `ORDER BY ${orderParts.join(', ')}`

      if (!cleanKeyword) {
        const sql = `SELECT * FROM ${quoteIdent(schema.tableName)} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`
        const rows = db
          .prepare(sql)
          .all(...params, toSqlInt(safeLimit), toSqlInt(safeOffset)) as Array<Record<string, unknown>>

        const tids = schema.idCol
          ? rows.map((r) => String(r[schema.idCol!] ?? '').trim()).filter(Boolean)
          : []
        const { likesByTid, commentsByTid } = this.loadCompanionSnsComments(snsDbPath, db, tids)

        const timeline = rows.map((row) => {
          const tid = schema.idCol ? String(row[schema.idCol] ?? '').trim() : ''
          const parsed = this.parseSnsTimelineRow(row, schema, likesByTid.get(tid), commentsByTid.get(tid))
          return this.toPublicSnsPost(parsed)
        })
        return { success: true, timeline }
      }

      // 关键词搜索需解码可能经过 ZSTD 压缩的内容后再过滤分页
      const sql = `SELECT * FROM ${quoteIdent(schema.tableName)} ${whereSql} ${orderSql}`
      const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>
      const matched: ParsedSnsPost[] = []

      for (const row of rows) {
        const parsed = this.parseSnsTimelineRow(row, schema)
        const haystack = [
          parsed.contentDesc,
          parsed.title || '',
          parsed.location?.poiName || '',
          parsed.location?.city || '',
          parsed.location?.poiAddress || '',
          parsed.comments.map((c) => c.content).join(' ')
        ]
          .join('\n')
          .toLowerCase()

        if (!haystack.includes(cleanKeyword)) continue
        matched.push(parsed)
        if (matched.length >= safeOffset + safeLimit) break
      }

      const paged = matched.slice(safeOffset, safeOffset + safeLimit)
      const tids = paged.map((p) => p.tid).filter(Boolean)
      const { likesByTid, commentsByTid } = this.loadCompanionSnsComments(snsDbPath, db, tids)
      const timeline = paged.map((p) => {
        if (p.likes.length === 0 && likesByTid.has(p.tid)) {
          const extra = likesByTid.get(p.tid)!
          p.likes = extra.map((l) => (l.nickname || l.username || '').trim()).filter(Boolean)
        }
        if (p.comments.length === 0 && commentsByTid.has(p.tid)) {
          p.comments = commentsByTid.get(p.tid)!
        }
        return this.toPublicSnsPost(p)
      })

      return { success: true, timeline }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  getSnsAnnualStats(
    beginTimestamp: number,
    endTimestamp: number
  ): {
    success: boolean
    data?: {
      totalPosts: number
      typeCounts: Record<string, number>
      topLikers: Array<{ username: string; count: number }>
      topLiked: Array<{ username: string; count: number }>
    }
    error?: string
  } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const snsDbPath = this.mgr.findSnsDbPath()
    if (!snsDbPath) {
      return {
        success: true,
        data: { totalPosts: 0, typeCounts: {}, topLikers: [], topLiked: [] }
      }
    }

    const { begin, end } = normalizeTimeRange(beginTimestamp, endTimestamp)
    const identitySet = buildIdentitySet(this.mgr.getMyWxid())

    try {
      const db = this.mgr.getDb(snsDbPath, false)
      const schema = this.resolveSnsSchema(snsDbPath, db)
      if (!schema) {
        return {
          success: true,
          data: { totalPosts: 0, typeCounts: {}, topLikers: [], topLiked: [] }
        }
      }

      const range = schema.createTimeCol
        ? buildTimeRangeWhere(schema.createTimeCol, begin, end, false)
        : { whereSql: '', params: [] }
      const rows = db
        .prepare(`SELECT * FROM ${quoteIdent(schema.tableName)} ${range.whereSql}`)
        .all(...range.params) as Array<Record<string, unknown>>

      const tids = schema.idCol
        ? rows.map((r) => String(r[schema.idCol!] ?? '').trim()).filter(Boolean)
        : []
      const { likesByTid } = this.loadCompanionSnsComments(snsDbPath, db, tids)

      let totalPosts = 0
      const typeCounts: Record<string, number> = {}
      const likersMap = new Map<string, number>()
      const likedMap = new Map<string, number>()

      for (const row of rows) {
        const tid = schema.idCol ? String(row[schema.idCol] ?? '').trim() : ''
        const parsed = this.parseSnsTimelineRow(row, schema, likesByTid.get(tid))
        totalPosts += 1

        const typeKey = String(parsed.type || 0)
        typeCounts[typeKey] = (typeCounts[typeKey] || 0) + 1

        const isMyPost = matchesIdentitySet(parsed.username, identitySet)
        if (isMyPost) {
          for (const like of parsed.likeEntries) {
            const likerId = (like.username || like.nickname || '').trim()
            if (!likerId || matchesIdentitySet(likerId, identitySet)) continue
            likersMap.set(likerId, (likersMap.get(likerId) || 0) + 1)
          }
        } else if (parsed.username) {
          const iLiked = parsed.likeEntries.some((like) =>
            matchesIdentitySet(like.username || '', identitySet)
          )
          if (iLiked) {
            likedMap.set(parsed.username, (likedMap.get(parsed.username) || 0) + 1)
          }
        }
      }

      const toRanked = (map: Map<string, number>) =>
        Array.from(map.entries())
          .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
          .slice(0, TOP_SNS_USER_LIMIT)
          .map(([username, count]) => ({ username, count }))

      return {
        success: true,
        data: {
          totalPosts,
          typeCounts,
          topLikers: toRanked(likersMap),
          topLiked: toRanked(likedMap)
        }
      }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  getSnsUsernames(): { success: boolean; usernames?: string[]; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const snsDbPath = this.mgr.findSnsDbPath()
    if (!snsDbPath) {
      return { success: true, usernames: [] }
    }

    try {
      const db = this.mgr.getDb(snsDbPath, false)
      const schema = this.resolveSnsSchema(snsDbPath, db)
      if (!schema || !schema.userCol) {
        return { success: true, usernames: [] }
      }

      const userIdent = quoteIdent(schema.userCol)
      const rows = db
        .prepare(
          `SELECT DISTINCT ${userIdent} AS uname
           FROM ${quoteIdent(schema.tableName)}
           WHERE ${userIdent} IS NOT NULL AND TRIM(${userIdent}) != ''
           ORDER BY uname ASC`
        )
        .all() as Array<{ uname: unknown }>

      const usernames = rows.map((r) => String(r.uname || '').trim()).filter(Boolean)
      return { success: true, usernames }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  getSnsExportStats(
    myWxid?: string
  ): { success: boolean; data?: { totalPosts: number; totalFriends: number; myPosts: number | null }; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const snsDbPath = this.mgr.findSnsDbPath()
    const normalizedMyWxid = String(myWxid || '').trim()
    if (!snsDbPath) {
      return {
        success: true,
        data: { totalPosts: 0, totalFriends: 0, myPosts: normalizedMyWxid ? 0 : null }
      }
    }

    try {
      const db = this.mgr.getDb(snsDbPath, false)
      const schema = this.resolveSnsSchema(snsDbPath, db)
      if (!schema) {
        return {
          success: true,
          data: { totalPosts: 0, totalFriends: 0, myPosts: normalizedMyWxid ? 0 : null }
        }
      }

      const tbl = quoteIdent(schema.tableName)
      const countRow = schema.userCol
        ? (db
            .prepare(
              `SELECT
                 COUNT(1) AS total_posts,
                 COUNT(DISTINCT CASE WHEN ${quoteIdent(schema.userCol)} IS NOT NULL AND TRIM(${quoteIdent(schema.userCol)}) != '' THEN ${quoteIdent(schema.userCol)} END) AS total_friends
               FROM ${tbl}`
            )
            .get() as Record<string, unknown> | undefined)
        : (db.prepare(`SELECT COUNT(1) AS total_posts, 0 AS total_friends FROM ${tbl}`).get() as Record<string, unknown> | undefined)

      const totalPosts = toNumberSafe(countRow?.total_posts, 0)
      const totalFriends = toNumberSafe(countRow?.total_friends, 0)
      let myPosts: number | null = null

      if (normalizedMyWxid) {
        if (schema.userCol) {
          const candidates = Array.from(
            new Set([normalizedMyWxid, cleanAccountDirName(normalizedMyWxid)].filter(Boolean))
          )
          const placeholders = candidates.map(() => '?').join(', ')
          const myRow = db
            .prepare(`SELECT COUNT(1) AS cnt FROM ${tbl} WHERE ${quoteIdent(schema.userCol)} IN (${placeholders})`)
            .get(...candidates) as { cnt?: unknown } | undefined
          myPosts = toNumberSafe(myRow?.cnt, 0)
        } else {
          myPosts = 0
        }
      }

      return {
        success: true,
        data: { totalPosts, totalFriends, myPosts }
      }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  private hasSnsBlockDeleteTrigger(db: SqliteDatabase): boolean {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?")
      .get(SNS_BLOCK_DELETE_TRIGGER) as { name?: string } | undefined
    return Boolean(row?.name)
  }

  private createSnsBlockDeleteTriggerSql(tableName: string): string {
    return `CREATE TRIGGER IF NOT EXISTS ${quoteIdent(SNS_BLOCK_DELETE_TRIGGER)} BEFORE DELETE ON ${quoteIdent(tableName)} BEGIN SELECT RAISE(IGNORE); END;`
  }

  deleteSnsPost(postId: string): { success: boolean; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const targetId = String(postId || '').trim()
    if (!targetId) {
      return { success: false, error: 'postId 不能为空' }
    }

    const snsDbPath = this.mgr.findSnsDbPath()
    if (!snsDbPath) {
      return { success: false, error: '未找到朋友圈数据库 (sns.db)' }
    }

    let triggerSuspended = false
    let resolvedTable = DEFAULT_SNS_TIMELINE_TABLE

    try {
      const db = this.mgr.getDb(snsDbPath, true)
      const schema = this.resolveSnsSchema(snsDbPath, db)
      if (!schema || !schema.idCol) {
        return { success: false, error: '未找到 SnsTimeLine 表或主键列' }
      }
      resolvedTable = schema.tableName

      // 若已安装删除拦截触发器，主动删除期间临时卸载并在结束后恢复
      if (this.hasSnsBlockDeleteTrigger(db)) {
        db.exec(`DROP TRIGGER IF EXISTS ${quoteIdent(SNS_BLOCK_DELETE_TRIGGER)}`)
        triggerSuspended = true
      }

      const tbl = quoteIdent(schema.tableName)
      const idCol = quoteIdent(schema.idCol)
      let deleted = 0

      if (/^-?\d+$/.test(targetId)) {
        try {
          const bigVal = BigInt(targetId)
          if (bigVal >= INT64_MIN && bigVal <= INT64_MAX) {
            const info = db
              .prepare(`DELETE FROM ${tbl} WHERE ${idCol} = ? OR CAST(${idCol} AS TEXT) = ?`)
              .run(bigVal, targetId)
            deleted = Number(info.changes || 0)
          }
        } catch {
          // 超出 int64 范围时回退文本比较
        }
      }

      if (deleted === 0) {
        const info = db
          .prepare(`DELETE FROM ${tbl} WHERE CAST(${idCol} AS TEXT) = ?`)
          .run(targetId)
        deleted = Number(info.changes || 0)
      }

      if (triggerSuspended) {
        db.exec(this.createSnsBlockDeleteTriggerSql(resolvedTable))
        triggerSuspended = false
      }

      if (deleted === 0) {
        return { success: false, error: `未找到要删除的朋友圈记录 (postId=${targetId})` }
      }
      return { success: true }
    } catch (err) {
      return { success: false, error: String(err) }
    } finally {
      if (triggerSuspended) {
        try {
          const db = this.mgr.getDb(snsDbPath, true)
          db.exec(this.createSnsBlockDeleteTriggerSql(resolvedTable))
        } catch {
          // 忽略恢复失败，交由下次检查处理
        }
      }
      this.mgr.releaseDb(snsDbPath, true)
    }
  }

  installSnsBlockDeleteTrigger(): { success: boolean; alreadyInstalled?: boolean; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const snsDbPath = this.mgr.findSnsDbPath()
    if (!snsDbPath) {
      return { success: false, error: '未找到朋友圈数据库 (sns.db)' }
    }

    try {
      const db = this.mgr.getDb(snsDbPath, true)
      if (this.hasSnsBlockDeleteTrigger(db)) {
        return { success: true, alreadyInstalled: true }
      }
      const schema = this.resolveSnsSchema(snsDbPath, db)
      const tableName = schema?.tableName || DEFAULT_SNS_TIMELINE_TABLE
      db.exec(this.createSnsBlockDeleteTriggerSql(tableName))
      return { success: true, alreadyInstalled: false }
    } catch (err) {
      return { success: false, error: String(err) }
    } finally {
      this.mgr.releaseDb(snsDbPath, true)
    }
  }

  uninstallSnsBlockDeleteTrigger(): { success: boolean; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const snsDbPath = this.mgr.findSnsDbPath()
    if (!snsDbPath) {
      return { success: false, error: '未找到朋友圈数据库 (sns.db)' }
    }

    try {
      const db = this.mgr.getDb(snsDbPath, true)
      db.exec(`DROP TRIGGER IF EXISTS ${quoteIdent(SNS_BLOCK_DELETE_TRIGGER)}`)
      return { success: true }
    } catch (err) {
      return { success: false, error: String(err) }
    } finally {
      this.mgr.releaseDb(snsDbPath, true)
    }
  }

  checkSnsBlockDeleteTrigger(): { success: boolean; installed?: boolean; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const snsDbPath = this.mgr.findSnsDbPath()
    if (!snsDbPath) {
      return { success: true, installed: false }
    }

    try {
      const db = this.mgr.getDb(snsDbPath, false)
      return { success: true, installed: this.hasSnsBlockDeleteTrigger(db) }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }
}
