/**
 * 开源 WeChat 4.x 联系人、群聊、表情包、语音、头像、Hardlink、原始 SQL 与表快照操作
 * 基于 WcdbDbManager，无闭源 DLL 依赖。
 *
 * @author Alanine-KongShuo
 */
import type { Database as SqliteDatabase, Statement as SqliteStatement } from 'better-sqlite3-multiple-ciphers'
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync, writeSync } from 'fs'
import { dirname, join } from 'path'
import {
  WcdbDbManager,
  cleanAccountDirName,
  decodeBlobToBytes,
  decodeZstdOrText,
  normalizeExecRow,
  quoteIdent
} from './dbManager'

const BATCH_SIZE = 500
const EXCLUDED_PRIVATE_USERNAMES = new Set(['medianote', 'floatbottle', 'qmessage', 'qqmail', 'fmessage'])
const BUILTIN_OFFICIAL_HELPERS = new Set(['gh_f0a92aa7146c'])
const SNAPSHOT_MAGIC = 1
const SNAPSHOT_READ_CHUNK_BYTES = 64 * 1024
const SNAPSHOT_WRITE_FLUSH_BYTES = 64 * 1024

export interface ContactStatusEntry {
  isFolded: boolean
  isMuted: boolean
}

export interface ContactTypeCounts {
  private: number
  group: number
  official: number
  former_friend: number
  blocked: number
}

export interface VoiceDataBatchRequest {
  session_id: string
  create_time: number
  local_id?: number
  svr_id?: string | number
  candidates?: string[]
}

export interface ImageHardlinkRequest {
  md5: string
  accountDir?: string
}

export interface VideoHardlinkRequest {
  md5: string
  dbPath?: string
}

interface SnapshotCellB64 {
  __b64__: string
}

interface SnapshotCellI64 {
  __i64__: string
}

interface SnapshotHeader {
  __wfsnap__: number
  table: string
  columns: string[]
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function pickFirstString(row: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = row[key]
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed) return trimmed
    }
  }
  return ''
}

function toSafeInt(val: unknown, fallback = 0): number {
  if (typeof val === 'bigint') {
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER
    if (val < BigInt(Number.MIN_SAFE_INTEGER)) return Number.MIN_SAFE_INTEGER
    return Number(val)
  }
  const num = Number(val)
  return Number.isFinite(num) ? Math.trunc(num) : fallback
}

function normalizeUnsignedIntString(val: unknown): string {
  if (val === null || val === undefined) return ''
  if (typeof val === 'bigint') return val > 0n ? val.toString() : ''
  const raw = String(val).trim()
  if (!raw || !/^\d+$/.test(raw) || raw === '0') return ''
  return raw.replace(/^0+(?=\d)/, '')
}

function buildColumnLookup(columns: string[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const col of columns) {
    map.set(col.toLowerCase(), col)
  }
  return map
}

function pickColumn(lookup: Map<string, string>, candidates: string[]): string {
  for (const name of candidates) {
    const hit = lookup.get(name.toLowerCase())
    if (hit) return hit
  }
  return ''
}

function uniqueNonEmptyStrings(items: string[] | undefined): string[] {
  if (!Array.isArray(items) || items.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const trimmed = String(item || '').trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

function readVarint(buffer: Buffer, offset: number, limit: number = buffer.length): { value: number; next: number } | null {
  let value = 0
  let shift = 0
  let pos = offset
  while (pos < limit && shift <= 53) {
    const byte = buffer[pos]
    value += (byte & 0x7f) * Math.pow(2, shift)
    pos += 1
    if ((byte & 0x80) === 0) return { value, next: pos }
    shift += 7
  }
  return null
}

function isLikelyMemberId(value: string): boolean {
  const id = String(value || '').trim()
  if (!id) return false
  if (id.includes('@chatroom')) return false
  if (id.length < 4 || id.length > 80) return false
  return /^[A-Za-z][A-Za-z0-9_.@-]*$/.test(id)
}

function normalizeGroupNickname(value: string): string {
  const trimmed = (value || '').trim()
  if (!trimmed) return ''
  if (/^["'@]+$/.test(trimmed)) return ''
  return trimmed
}

function isLikelyNickname(value: string): boolean {
  const cleaned = normalizeGroupNickname(value)
  if (!cleaned) return false
  if (/^wxid_[a-z0-9_]+$/i.test(cleaned)) return false
  if (cleaned.includes('@chatroom')) return false
  if (!/[\u4E00-\u9FFF\u3400-\u4DBF\w]/.test(cleaned)) return false
  if (cleaned.length === 1) {
    const code = cleaned.charCodeAt(0)
    const isCjk = code >= 0x3400 && code <= 0x9fff
    if (!isCjk) return false
  }
  return true
}

function parseExtBufferToBuffer(value: unknown): Buffer | null {
  const bytes = decodeBlobToBytes(value)
  if (bytes && bytes.length > 0) return Buffer.from(bytes)
  if (typeof value === 'string') {
    const raw = value.trim()
    if (!raw) return null
    if (raw.length % 4 === 0 && /^[A-Za-z0-9+/=]+$/.test(raw)) {
      try {
        const buf = Buffer.from(raw, 'base64')
        return buf.length > 0 ? buf : null
      } catch {
        return null
      }
    }
  }
  return null
}

function parseGroupMembersFromExtBuffer(buffer: Buffer): string[] {
  const members: string[] = []
  const seen = new Set<string>()
  if (!buffer || buffer.length < 3) return members

  try {
    for (let i = 0; i < buffer.length - 2; i += 1) {
      if (buffer[i] !== 0x0a) continue
      const idLenInfo = readVarint(buffer, i + 1)
      if (!idLenInfo) continue
      const idLen = idLenInfo.value
      if (!Number.isFinite(idLen) || idLen <= 0 || idLen > 96) continue

      const idStart = idLenInfo.next
      const idEnd = idStart + idLen
      if (idEnd > buffer.length) continue

      const memberId = buffer.toString('utf8', idStart, idEnd).trim()
      if (!isLikelyMemberId(memberId)) continue

      if (!seen.has(memberId)) {
        seen.add(memberId)
        members.push(memberId)
      }
      i = idEnd - 1
    }
  } catch {
    // 忽略畸形 ext_buffer 字节，避免中断主流程
  }

  return members
}

function parseGroupNicknamesFromExtBuffer(buffer: Buffer): Record<string, string> {
  const nicknames: Record<string, string> = {}
  if (!buffer || buffer.length === 0) return nicknames

  try {
    for (let i = 0; i < buffer.length - 2; i += 1) {
      if (buffer[i] !== 0x0a) continue

      const idLenInfo = readVarint(buffer, i + 1)
      if (!idLenInfo) continue
      const idLen = idLenInfo.value
      if (!Number.isFinite(idLen) || idLen <= 0 || idLen > 96) continue

      const idStart = idLenInfo.next
      const idEnd = idStart + idLen
      if (idEnd > buffer.length) continue

      const memberId = buffer.toString('utf8', idStart, idEnd).trim()
      if (!isLikelyMemberId(memberId)) continue

      const cursor = idEnd
      if (cursor >= buffer.length || buffer[cursor] !== 0x12) {
        i = idEnd - 1
        continue
      }

      const nickLenInfo = readVarint(buffer, cursor + 1)
      if (!nickLenInfo) {
        i = idEnd - 1
        continue
      }

      const nickLen = nickLenInfo.value
      if (!Number.isFinite(nickLen) || nickLen <= 0 || nickLen > 128) {
        i = idEnd - 1
        continue
      }

      const nickStart = nickLenInfo.next
      const nickEnd = nickStart + nickLen
      if (nickEnd > buffer.length) {
        i = idEnd - 1
        continue
      }

      const rawNick = buffer.toString('utf8', nickStart, nickEnd)
      const nickname = normalizeGroupNickname(rawNick.replace(/[\x00-\x1F\x7F]/g, '').trim())
      if (!isLikelyNickname(nickname)) {
        i = nickEnd - 1
        continue
      }

      if (!Object.prototype.hasOwnProperty.call(nicknames, memberId)) {
        nicknames[memberId] = nickname
      }
      i = nickEnd - 1
    }
  } catch {
    // 忽略畸形 protobuf 片段
  }

  return nicknames
}

function parseContactStatusSafe(username: string, rawFlag: unknown, rawExtraBuffer: unknown): ContactStatusEntry {
  const flag = toSafeInt(rawFlag, 0)
  const isGroup = username.endsWith('@chatroom')

  let isMuted = (flag & 0x200) !== 0
  let isFolded = isGroup && ((flag & 0x400000) !== 0 || (flag & 0x200000) !== 0 || (flag & 0x10000) !== 0)

  const extraBytes = decodeBlobToBytes(rawExtraBuffer)
  if (extraBytes && extraBytes.length > 0) {
    try {
      const buf = Buffer.from(extraBytes.buffer, extraBytes.byteOffset, extraBytes.byteLength)
      let offset = 0
      while (offset < buf.length) {
        const tag = readVarint(buf, offset)
        if (!tag || tag.value <= 0) break
        offset = tag.next
        const fieldNumber = Math.floor(tag.value / 8)
        const wireType = tag.value & 0x07

        if (wireType === 0) {
          const val = readVarint(buf, offset)
          if (!val) break
          offset = val.next
          if (fieldNumber === 15 || fieldNumber === 16) {
            if ((val.value & 0x200) !== 0) isMuted = true
          } else if (isGroup && fieldNumber === 21 && val.value === 1) {
            isFolded = true
          }
          continue
        }
        if (wireType === 1) {
          if (offset + 8 > buf.length) break
          offset += 8
          continue
        }
        if (wireType === 2) {
          const len = readVarint(buf, offset)
          if (!len || len.value < 0 || len.next + len.value > buf.length) break
          offset = len.next + len.value
          continue
        }
        if (wireType === 5) {
          if (offset + 4 > buf.length) break
          offset += 4
          continue
        }
        break
      }
    } catch {
      // 解析 extra_buffer 失败时保留 flag 判定结果
    }
  }

  return { isFolded, isMuted }
}

function stripLeadingSqlComments(sql: string): string {
  let s = String(sql || '').trim()
  while (s.length > 0) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n')
      s = nl === -1 ? '' : s.slice(nl + 1).trimStart()
      continue
    }
    if (s.startsWith('/*')) {
      const end = s.indexOf('*/', 2)
      s = end === -1 ? '' : s.slice(end + 2).trimStart()
      continue
    }
    break
  }
  return s
}

function isReadOnlySql(sql: string): boolean {
  const stripped = stripLeadingSqlComments(sql)
  return /^(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(stripped)
}

function extractTableVersion(tableName: string, prefix: string): number {
  const lower = tableName.toLowerCase()
  const escaped = prefix.toLowerCase()
  if (!lower.startsWith(escaped)) return -1
  const suffix = lower.slice(escaped.length)
  const match = suffix.match(/^_?v?(\d+)$/i)
  return match ? Number(match[1]) : 0
}

function encodeSnapshotCell(val: unknown): unknown {
  if (val === null || val === undefined) return null
  if (typeof val === 'bigint') {
    return { __i64__: val.toString() } satisfies SnapshotCellI64
  }
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return { __b64__: Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('base64') } satisfies SnapshotCellB64
  }
  return val
}

function decodeSnapshotCell(val: unknown): unknown {
  if (val === null || val === undefined) return null
  if (isPlainObject(val)) {
    if (typeof val.__b64__ === 'string') {
      return Buffer.from(val.__b64__, 'base64')
    }
    if (typeof val.__i64__ === 'string') {
      try {
        return BigInt(val.__i64__)
      } catch {
        return val.__i64__
      }
    }
    return JSON.stringify(val)
  }
  if (typeof val === 'boolean') return val ? 1 : 0
  return val
}

function normalizeCreateTableSql(createTableSql: string, tableName: string): string {
  const trimmed = String(createTableSql || '').trim()
  if (!trimmed) return ''
  if (/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\b/i.test(trimmed)) {
    return trimmed
  }
  if (/^CREATE\s+TABLE\b/i.test(trimmed)) {
    return trimmed.replace(/^CREATE\s+TABLE\b/i, 'CREATE TABLE IF NOT EXISTS')
  }
  if (/^CREATE\s+TEMP(?:ORARY)?\s+TABLE\b/i.test(trimmed)) {
    return trimmed.replace(/^CREATE\s+(TEMP(?:ORARY)?\s+)?TABLE\b/i, 'CREATE $1TABLE IF NOT EXISTS')
  }
  return trimmed.includes(tableName) ? trimmed : ''
}

function forEachFileLine(filePath: string, onLine: (line: string, lineIndex: number) => void): void {
  const fd = openSync(filePath, 'r')
  const chunkBuf = Buffer.allocUnsafe(SNAPSHOT_READ_CHUNK_BYTES)
  let leftover = Buffer.alloc(0)
  let lineIndex = 0

  try {
    while (true) {
      const bytesRead = readSync(fd, chunkBuf, 0, SNAPSHOT_READ_CHUNK_BYTES, null)
      if (bytesRead <= 0) break
      const slice = chunkBuf.subarray(0, bytesRead)
      const combined = leftover.length > 0 ? Buffer.concat([leftover, slice]) : slice

      let start = 0
      while (start < combined.length) {
        const nlPos = combined.indexOf(0x0a, start)
        if (nlPos === -1) break
        let end = nlPos
        if (end > start && combined[end - 1] === 0x0d) {
          end -= 1
        }
        const line = combined.subarray(start, end).toString('utf8')
        onLine(line, lineIndex)
        lineIndex += 1
        start = nlPos + 1
      }

      leftover = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0)
    }

    if (leftover.length > 0) {
      const end = leftover[leftover.length - 1] === 0x0d ? leftover.length - 1 : leftover.length
      const line = leftover.subarray(0, end).toString('utf8')
      onLine(line, lineIndex)
    }
  } finally {
    try { closeSync(fd) } catch { }
  }
}

export class WcdbContactAndMediaOps {
  constructor(private readonly mgr: WcdbDbManager) {}

  private ensureContactDb(): { dbPath: string; db: SqliteDatabase; tableName: string; columns: string[] } {
    if (!this.mgr.isConnected()) {
      throw new Error('数据库未连接')
    }
    const dbPath = this.mgr.findContactDbPath()
    if (!dbPath) {
      throw new Error('未找到 contact.db')
    }
    const db = this.mgr.getDb(dbPath, false)
    const tables = this.mgr.listTableNames(db)
    const tableName = tables.find((t) => /^contact$/i.test(t)) || 'contact'
    const columns = this.mgr.getTableColumns(dbPath, tableName, db)
    if (columns.length === 0) {
      throw new Error('contact 表不存在或无列信息')
    }
    return { dbPath, db, tableName, columns }
  }

  private findChatRoomTable(db: SqliteDatabase): string | null {
    const tables = this.mgr.listTableNames(db)
    return tables.find((t) => /^chat_room$/i.test(t)) || tables.find((t) => /^chatroom$/i.test(t)) || null
  }

  private findChatRoomMemberTable(db: SqliteDatabase): string | null {
    const tables = this.mgr.listTableNames(db)
    return (
      tables.find((t) => /^chatroom_member$/i.test(t)) ||
      tables.find((t) => /^chat_room_member$/i.test(t)) ||
      null
    )
  }

  private resolveChatRoomRow(
    dbPath: string,
    db: SqliteDatabase,
    chatroomId: string
  ): { table: string; row: Record<string, unknown>; lookup: Map<string, string> } | null {
    const table = this.findChatRoomTable(db)
    if (!table) return null
    const cols = this.mgr.getTableColumns(dbPath, table, db)
    const lookup = buildColumnLookup(cols)
    const userCol = pickColumn(lookup, ['username', 'user_name', 'chatroom_id', 'chat_room_id', 'room_id'])
    if (!userCol) return null
    const row = db
      .prepare(`SELECT rowid AS __rowid__, * FROM ${quoteIdent(table)} WHERE ${quoteIdent(userCol)} = ? LIMIT 1`)
      .get(chatroomId) as Record<string, unknown> | undefined
    if (!row) return null
    return { table, row, lookup }
  }

  private resolveMemberIdsFromJoinTable(
    dbPath: string,
    db: SqliteDatabase,
    chatroomId: string,
    roomInfo: { row: Record<string, unknown>; lookup: Map<string, string> } | null
  ): string[] {
    const memberTable = this.findChatRoomMemberTable(db)
    if (!memberTable) return []

    const memberCols = this.mgr.getTableColumns(dbPath, memberTable, db)
    const memberLookup = buildColumnLookup(memberCols)
    const roomRefCol = pickColumn(memberLookup, ['room_id', 'chatroom_id', 'chat_room_id', 'username', 'room_name'])
    const memberRefCol = pickColumn(memberLookup, ['member_id', 'user_name', 'username', 'member_username', 'contact_id'])
    if (!roomRefCol || !memberRefCol) return []

    const roomKeys: Array<string | number> = [chatroomId]
    if (roomInfo) {
      const idCol = pickColumn(roomInfo.lookup, ['id', 'room_id', 'chatroom_id'])
      const numericId = idCol ? toSafeInt(roomInfo.row[idCol], 0) : 0
      const rowId = toSafeInt(roomInfo.row.__rowid__, 0)
      if (numericId > 0) roomKeys.unshift(numericId)
      else if (rowId > 0) roomKeys.unshift(rowId)
    }

    let rawRefs: unknown[] = []
    for (const key of roomKeys) {
      const rows = db
        .prepare(`SELECT ${quoteIdent(memberRefCol)} AS ref FROM ${quoteIdent(memberTable)} WHERE ${quoteIdent(roomRefCol)} = ?`)
        .all(key) as Array<{ ref: unknown }>
      if (rows.length > 0) {
        rawRefs = rows.map((r) => r.ref)
        break
      }
    }
    if (rawRefs.length === 0) return []

    const strUsernames: string[] = []
    const numericIds: number[] = []
    for (const ref of rawRefs) {
      if (typeof ref === 'string') {
        const trimmed = ref.trim()
        if (!trimmed) continue
        if (/^\d+$/.test(trimmed) && /id$/i.test(memberRefCol)) {
          numericIds.push(Number(trimmed))
        } else {
          strUsernames.push(trimmed)
        }
      } else if (typeof ref === 'number' || typeof ref === 'bigint') {
        const num = toSafeInt(ref, 0)
        if (num > 0) numericIds.push(num)
      }
    }

    const resolved: string[] = []
    const seen = new Set<string>()
    for (const uname of strUsernames) {
      if (!seen.has(uname)) {
        seen.add(uname)
        resolved.push(uname)
      }
    }

    if (numericIds.length > 0) {
      const contactCols = this.mgr.getTableColumns(dbPath, 'contact', db)
      const contactLookup = buildColumnLookup(contactCols)
      const contactIdCol = pickColumn(contactLookup, ['id', 'contact_id'])
      const contactUserCol = pickColumn(contactLookup, ['username', 'user_name'])
      const name2IdMaps = this.mgr.getName2IdMaps(dbPath)

      const unresolvedIds: number[] = []
      for (const nid of numericIds) {
        const mapped = name2IdMaps.idToUser.get(nid)
        if (mapped) {
          if (!seen.has(mapped)) {
            seen.add(mapped)
            resolved.push(mapped)
          }
        } else {
          unresolvedIds.push(nid)
        }
      }

      if (unresolvedIds.length > 0 && contactUserCol) {
        const matchCol = contactIdCol ? quoteIdent(contactIdCol) : 'rowid'
        for (const batch of chunkArray(unresolvedIds, BATCH_SIZE)) {
          const placeholders = batch.map(() => '?').join(', ')
          const rows = db
            .prepare(`SELECT ${quoteIdent(contactUserCol)} AS uname FROM ${quoteIdent('contact')} WHERE ${matchCol} IN (${placeholders})`)
            .all(...batch) as Array<{ uname: unknown }>
          for (const row of rows) {
            const uname = String(row.uname || '').trim()
            if (uname && !seen.has(uname)) {
              seen.add(uname)
              resolved.push(uname)
            }
          }
        }
      }
    }

    return resolved
  }

  // ==================== 1. Contacts & Groups ====================

  getDisplayNames(usernames: string[]): { success: boolean; map?: Record<string, string>; error?: string } {
    try {
      const unique = uniqueNonEmptyStrings(usernames)
      const map: Record<string, string> = {}
      if (unique.length === 0) return { success: true, map }

      const { db, tableName, columns } = this.ensureContactDb()
      const lookup = buildColumnLookup(columns)
      const userCol = pickColumn(lookup, ['username', 'user_name', 'userName'])
      if (!userCol) {
        return { success: false, error: 'contact 表缺少 username 列' }
      }

      const selectCols = [
        userCol,
        pickColumn(lookup, ['remark', 'Remark']),
        pickColumn(lookup, ['nick_name', 'nickName', 'nickname', 'NickName']),
        pickColumn(lookup, ['alias', 'Alias'])
      ].filter(Boolean)

      for (const username of unique) {
        map[username] = username
      }

      const colSql = Array.from(new Set(selectCols)).map(quoteIdent).join(', ')
      for (const batch of chunkArray(unique, BATCH_SIZE)) {
        const placeholders = batch.map(() => '?').join(', ')
        const rows = db
          .prepare(`SELECT ${colSql} FROM ${quoteIdent(tableName)} WHERE ${quoteIdent(userCol)} IN (${placeholders})`)
          .all(...batch) as Array<Record<string, unknown>>
        for (const rawRow of rows) {
          const row = normalizeExecRow(rawRow)
          const uname = pickFirstString(row, [userCol, 'username', 'user_name', 'userName'])
          if (!uname) continue
          const displayName = pickFirstString(row, ['remark', 'Remark', 'nick_name', 'nickName', 'nickname', 'NickName', 'alias', 'Alias']) || uname
          map[uname] = displayName
        }
      }

      return { success: true, map }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getAvatarUrls(usernames: string[]): { success: boolean; map?: Record<string, string>; error?: string } {
    try {
      const unique = uniqueNonEmptyStrings(usernames)
      const map: Record<string, string> = {}
      if (unique.length === 0) return { success: true, map }

      const { db, tableName, columns } = this.ensureContactDb()
      const lookup = buildColumnLookup(columns)
      const userCol = pickColumn(lookup, ['username', 'user_name', 'userName'])
      if (!userCol) {
        return { success: false, error: 'contact 表缺少 username 列' }
      }

      const avatarCandidates = [
        'big_head_img_url',
        'bigHeadImgUrl',
        'small_head_img_url',
        'smallHeadImgUrl',
        'head_img_url',
        'headImgUrl',
        'avatar_url',
        'avatarUrl'
      ]
      const existingAvatarCols = avatarCandidates
        .map((c) => lookup.get(c.toLowerCase()))
        .filter((c): c is string => Boolean(c))

      if (existingAvatarCols.length === 0) {
        return { success: true, map }
      }

      const colSql = Array.from(new Set([userCol, ...existingAvatarCols])).map(quoteIdent).join(', ')
      for (const batch of chunkArray(unique, BATCH_SIZE)) {
        const placeholders = batch.map(() => '?').join(', ')
        const rows = db
          .prepare(`SELECT ${colSql} FROM ${quoteIdent(tableName)} WHERE ${quoteIdent(userCol)} IN (${placeholders})`)
          .all(...batch) as Array<Record<string, unknown>>
        for (const rawRow of rows) {
          const row = normalizeExecRow(rawRow)
          const uname = pickFirstString(row, [userCol, 'username', 'user_name', 'userName'])
          if (!uname) continue
          const url = pickFirstString(row, avatarCandidates)
          if (url) {
            map[uname] = url
          }
        }
      }

      return { success: true, map }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getContact(username: string): { success: boolean; contact?: any; error?: string } {
    try {
      const target = String(username || '').trim()
      if (!target) return { success: false, error: 'username 为空' }

      const { db, tableName, columns } = this.ensureContactDb()
      const lookup = buildColumnLookup(columns)
      const userCol = pickColumn(lookup, ['username', 'user_name', 'userName'])
      if (!userCol) {
        return { success: false, error: 'contact 表缺少 username 列' }
      }

      const row = db
        .prepare(`SELECT * FROM ${quoteIdent(tableName)} WHERE ${quoteIdent(userCol)} = ? LIMIT 1`)
        .get(target) as Record<string, unknown> | undefined
      if (!row) {
        return { success: false, error: `联系人不存在: ${target}` }
      }
      return { success: true, contact: normalizeExecRow(row) }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getContactStatus(usernames: string[]): { success: boolean; map?: Record<string, ContactStatusEntry>; error?: string } {
    try {
      const unique = uniqueNonEmptyStrings(usernames)
      const map: Record<string, ContactStatusEntry> = {}
      for (const username of unique) {
        map[username] = { isFolded: false, isMuted: false }
      }
      if (unique.length === 0) return { success: true, map }

      const { db, tableName, columns } = this.ensureContactDb()
      const lookup = buildColumnLookup(columns)
      const userCol = pickColumn(lookup, ['username', 'user_name', 'userName'])
      if (!userCol) {
        return { success: false, error: 'contact 表缺少 username 列' }
      }

      const flagCol = pickColumn(lookup, ['flag', 'contact_flag', 'contactFlag'])
      const extraCol = pickColumn(lookup, ['extra_buffer', 'extraBuffer'])
      const selectCols = Array.from(new Set([userCol, flagCol, extraCol].filter(Boolean)))
      const colSql = selectCols.map(quoteIdent).join(', ')

      for (const batch of chunkArray(unique, BATCH_SIZE)) {
        const placeholders = batch.map(() => '?').join(', ')
        const rows = db
          .prepare(`SELECT ${colSql} FROM ${quoteIdent(tableName)} WHERE ${quoteIdent(userCol)} IN (${placeholders})`)
          .all(...batch) as Array<Record<string, unknown>>
        for (const row of rows) {
          const uname = String(row[userCol] ?? '').trim()
          if (!uname) continue
          const rawFlag = flagCol ? row[flagCol] : 0
          const rawExtra = extraCol ? row[extraCol] : null
          map[uname] = parseContactStatusSafe(uname, rawFlag, rawExtra)
        }
      }

      return { success: true, map }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getContactsCompact(usernames?: string[]): { success: boolean; contacts?: any[]; error?: string } {
    try {
      const unique = uniqueNonEmptyStrings(usernames)
      const { db, tableName, columns } = this.ensureContactDb()
      const lookup = buildColumnLookup(columns)
      const userCol = pickColumn(lookup, ['username', 'user_name', 'userName'])
      if (!userCol) {
        return { success: false, error: 'contact 表缺少 username 列' }
      }

      const contacts: any[] = []
      if (unique.length === 0) {
        const rows = db.prepare(`SELECT * FROM ${quoteIdent(tableName)}`).all() as Array<Record<string, unknown>>
        for (const row of rows) {
          contacts.push(normalizeExecRow(row))
        }
        return { success: true, contacts }
      }

      for (const batch of chunkArray(unique, BATCH_SIZE)) {
        const placeholders = batch.map(() => '?').join(', ')
        const rows = db
          .prepare(`SELECT * FROM ${quoteIdent(tableName)} WHERE ${quoteIdent(userCol)} IN (${placeholders})`)
          .all(...batch) as Array<Record<string, unknown>>
        for (const row of rows) {
          contacts.push(normalizeExecRow(row))
        }
      }

      return { success: true, contacts }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getContactTypeCounts(): { success: boolean; counts?: ContactTypeCounts; error?: string } {
    try {
      const { db, tableName, columns } = this.ensureContactDb()
      const lookup = buildColumnLookup(columns)
      const userCol = pickColumn(lookup, ['username', 'user_name', 'userName'])
      if (!userCol) {
        return { success: false, error: 'contact 表缺少 username 列' }
      }

      const localTypeCol = pickColumn(lookup, ['local_type', 'localType', 'WCDB_CT_local_type'])
      const flagCol = pickColumn(lookup, ['flag', 'contact_flag', 'contactFlag', 'WCDB_CT_flag'])
      const quanPinCol = pickColumn(lookup, ['quan_pin', 'quanPin', 'WCDB_CT_quan_pin'])
      const aliasCol = pickColumn(lookup, ['alias', 'WCDB_CT_alias'])
      const remarkCol = pickColumn(lookup, ['remark', 'WCDB_CT_remark'])

      const selectCols = Array.from(
        new Set([userCol, localTypeCol, flagCol, quanPinCol, aliasCol, remarkCol].filter(Boolean))
      )
      const colSql = selectCols.map(quoteIdent).join(', ')
      const rows = db.prepare(`SELECT ${colSql} FROM ${quoteIdent(tableName)}`).all() as Array<Record<string, unknown>>

      const counts: ContactTypeCounts = {
        private: 0,
        group: 0,
        official: 0,
        former_friend: 0,
        blocked: 0
      }

      for (const rawRow of rows) {
        const row = normalizeExecRow(rawRow)
        const username = pickFirstString(row, [userCol, 'username', 'user_name', 'userName'])
        if (!username) continue

        const localType = toSafeInt(localTypeCol ? row[localTypeCol] : 0, 0)
        const flag = toSafeInt(flagCol ? row[flagCol] : 0, 0)
        const quanPin = quanPinCol ? String(row[quanPinCol] ?? '').trim() : ''
        const alias = aliasCol ? String(row[aliasCol] ?? '').trim() : ''
        const remark = remarkCol ? String(row[remarkCol] ?? '').trim() : ''

        const isFormerFriendResidual =
          !username.startsWith('gh_') &&
          ((localType === 0 && Boolean(quanPin)) ||
            (localType === 3 && flag !== 4 && Boolean(quanPin || alias || remark)))

        if (username.endsWith('@chatroom')) {
          counts.group += 1
        } else if (username.startsWith('gh_') && localType === 1 && !BUILTIN_OFFICIAL_HELPERS.has(username)) {
          counts.official += 1
        } else if (!username.startsWith('gh_') && (flag & 8) === 8) {
          counts.blocked += 1
        } else if (isFormerFriendResidual) {
          counts.former_friend += 1
        } else if (localType === 1 && (flag & 8) === 0 && !EXCLUDED_PRIVATE_USERNAMES.has(username)) {
          counts.private += 1
        }
      }

      return { success: true, counts }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getContactAliasMap(usernames: string[]): { success: boolean; map?: Record<string, string>; error?: string } {
    try {
      const unique = uniqueNonEmptyStrings(usernames)
      const map: Record<string, string> = {}
      if (unique.length === 0) return { success: true, map }

      const { db, tableName, columns } = this.ensureContactDb()
      const lookup = buildColumnLookup(columns)
      const userCol = pickColumn(lookup, ['username', 'user_name', 'userName'])
      const aliasCol = pickColumn(lookup, ['alias', 'WCDB_CT_alias'])
      if (!userCol) {
        return { success: false, error: 'contact 表缺少 username 列' }
      }
      if (!aliasCol) {
        return { success: true, map }
      }

      for (const batch of chunkArray(unique, BATCH_SIZE)) {
        const placeholders = batch.map(() => '?').join(', ')
        const rows = db
          .prepare(
            `SELECT ${quoteIdent(userCol)} AS uname, ${quoteIdent(aliasCol)} AS alias FROM ${quoteIdent(tableName)} WHERE ${quoteIdent(userCol)} IN (${placeholders})`
          )
          .all(...batch) as Array<{ uname: unknown; alias: unknown }>
        for (const row of rows) {
          const uname = String(row.uname ?? '').trim()
          const alias = String(row.alias ?? '').trim()
          if (uname && alias) {
            map[uname] = alias
          }
        }
      }

      return { success: true, map }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getContactFriendFlags(usernames: string[]): { success: boolean; map?: Record<string, boolean>; error?: string } {
    try {
      const unique = uniqueNonEmptyStrings(usernames)
      const map: Record<string, boolean> = {}
      for (const username of unique) {
        map[username] = false
      }
      if (unique.length === 0) return { success: true, map }

      const { db, tableName, columns } = this.ensureContactDb()
      const lookup = buildColumnLookup(columns)
      const userCol = pickColumn(lookup, ['username', 'user_name', 'userName'])
      if (!userCol) {
        return { success: false, error: 'contact 表缺少 username 列' }
      }

      const localTypeCol = pickColumn(lookup, ['local_type', 'localType', 'WCDB_CT_local_type'])
      const flagCol = pickColumn(lookup, ['flag', 'contact_flag', 'contactFlag', 'WCDB_CT_flag'])
      const selectCols = Array.from(new Set([userCol, localTypeCol, flagCol].filter(Boolean)))
      const colSql = selectCols.map(quoteIdent).join(', ')

      for (const batch of chunkArray(unique, BATCH_SIZE)) {
        const placeholders = batch.map(() => '?').join(', ')
        const rows = db
          .prepare(`SELECT ${colSql} FROM ${quoteIdent(tableName)} WHERE ${quoteIdent(userCol)} IN (${placeholders})`)
          .all(...batch) as Array<Record<string, unknown>>
        for (const row of rows) {
          const uname = String(row[userCol] ?? '').trim()
          if (!uname) continue
          const localType = localTypeCol ? toSafeInt(row[localTypeCol], 0) : 0
          const flag = flagCol ? toSafeInt(row[flagCol], 0) : 0
          map[uname] = localType === 1 || (localType === 0 && (flag & 1) === 1)
        }
      }

      return { success: true, map }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getChatRoomExtBuffer(chatroomId: string): { success: boolean; extBuffer?: string; error?: string } {
    try {
      const target = String(chatroomId || '').trim()
      if (!target) return { success: false, error: 'chatroomId 为空' }

      const { dbPath, db } = this.ensureContactDb()
      const roomInfo = this.resolveChatRoomRow(dbPath, db, target)
      if (!roomInfo) {
        return { success: true, extBuffer: undefined }
      }
      const extCol = pickColumn(roomInfo.lookup, ['ext_buffer', 'extBuffer'])
      if (!extCol) {
        return { success: true, extBuffer: undefined }
      }
      const buf = parseExtBufferToBuffer(roomInfo.row[extCol])
      if (!buf || buf.length === 0) {
        return { success: true, extBuffer: undefined }
      }
      return { success: true, extBuffer: buf.toString('hex') }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getGroupMemberCount(chatroomId: string): { success: boolean; count?: number; error?: string } {
    try {
      const target = String(chatroomId || '').trim()
      if (!target) return { success: false, error: 'chatroomId 为空' }

      const { dbPath, db } = this.ensureContactDb()
      const roomInfo = this.resolveChatRoomRow(dbPath, db, target)

      const joinIds = this.resolveMemberIdsFromJoinTable(dbPath, db, target, roomInfo)
      if (joinIds.length > 0) {
        return { success: true, count: joinIds.length }
      }

      if (roomInfo) {
        const extCol = pickColumn(roomInfo.lookup, ['ext_buffer', 'extBuffer'])
        if (extCol) {
          const buf = parseExtBufferToBuffer(roomInfo.row[extCol])
          if (buf) {
            const parsed = parseGroupMembersFromExtBuffer(buf)
            if (parsed.length > 0) {
              return { success: true, count: parsed.length }
            }
          }
        }
        const countCol = pickColumn(roomInfo.lookup, ['member_count', 'memberCount', 'count'])
        if (countCol) {
          const count = toSafeInt(roomInfo.row[countCol], 0)
          if (count > 0) return { success: true, count }
        }
      }

      return { success: true, count: 0 }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getGroupMemberCounts(chatroomIds: string[]): { success: boolean; map?: Record<string, number>; error?: string } {
    try {
      const unique = uniqueNonEmptyStrings(chatroomIds)
      const map: Record<string, number> = {}
      if (unique.length === 0) return { success: true, map }

      for (const roomId of unique) {
        const res = this.getGroupMemberCount(roomId)
        map[roomId] = res.success && typeof res.count === 'number' ? res.count : 0
      }
      return { success: true, map }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getGroupMembers(chatroomId: string): { success: boolean; members?: any[]; error?: string } {
    try {
      const target = String(chatroomId || '').trim()
      if (!target) return { success: false, error: 'chatroomId 为空' }

      const { dbPath, db, tableName: contactTable, columns: contactCols } = this.ensureContactDb()
      const roomInfo = this.resolveChatRoomRow(dbPath, db, target)

      let memberUsernames = this.resolveMemberIdsFromJoinTable(dbPath, db, target, roomInfo)
      if (memberUsernames.length === 0 && roomInfo) {
        const extCol = pickColumn(roomInfo.lookup, ['ext_buffer', 'extBuffer'])
        if (extCol) {
          const buf = parseExtBufferToBuffer(roomInfo.row[extCol])
          if (buf) {
            memberUsernames = parseGroupMembersFromExtBuffer(buf)
          }
        }
      }

      let ownerUsername = ''
      if (roomInfo) {
        const ownerCol = pickColumn(roomInfo.lookup, ['owner', 'owner_username', 'ownerUsername'])
        if (ownerCol) {
          const rawOwner = roomInfo.row[ownerCol]
          if (typeof rawOwner === 'string' && rawOwner.trim()) {
            ownerUsername = rawOwner.trim()
          } else if (typeof rawOwner === 'number' || typeof rawOwner === 'bigint') {
            const ownerId = toSafeInt(rawOwner, 0)
            if (ownerId > 0) {
              ownerUsername = this.mgr.resolveSenderUsername(dbPath, ownerId)
            }
          }
        }
      }

      if (memberUsernames.length === 0) {
        return { success: true, members: [] }
      }

      const contactLookup = buildColumnLookup(contactCols)
      const userCol = pickColumn(contactLookup, ['username', 'user_name', 'userName'])
      const contactByUsername = new Map<string, Record<string, unknown>>()

      if (userCol) {
        for (const batch of chunkArray(memberUsernames, BATCH_SIZE)) {
          const placeholders = batch.map(() => '?').join(', ')
          const rows = db
            .prepare(`SELECT * FROM ${quoteIdent(contactTable)} WHERE ${quoteIdent(userCol)} IN (${placeholders})`)
            .all(...batch) as Array<Record<string, unknown>>
          for (const rawRow of rows) {
            const row = normalizeExecRow(rawRow)
            const uname = pickFirstString(row, [userCol, 'username', 'user_name', 'userName'])
            if (uname) {
              contactByUsername.set(uname, row)
              contactByUsername.set(uname.toLowerCase(), row)
            }
          }
        }
      }

      const members = memberUsernames.map((uname) => {
        const c = contactByUsername.get(uname) || contactByUsername.get(uname.toLowerCase()) || {}
        const nickname = pickFirstString(c, ['nick_name', 'nickName', 'nickname', 'NickName'])
        const remark = pickFirstString(c, ['remark', 'Remark'])
        const alias = pickFirstString(c, ['alias', 'Alias'])
        const displayName = remark || nickname || alias || uname
        const avatarUrl = pickFirstString(c, [
          'big_head_img_url',
          'bigHeadImgUrl',
          'small_head_img_url',
          'smallHeadImgUrl',
          'head_img_url',
          'headImgUrl',
          'avatar_url',
          'avatarUrl'
        ])

        return {
          username: uname,
          nickname,
          remark,
          displayName,
          avatarUrl,
          owner: ownerUsername || (c.owner ? String(c.owner) : '')
        }
      })

      return { success: true, members }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getGroupNicknames(chatroomId: string): { success: boolean; nicknames?: Record<string, string>; error?: string } {
    try {
      const target = String(chatroomId || '').trim()
      if (!target) return { success: false, error: 'chatroomId 为空' }

      const { dbPath, db } = this.ensureContactDb()
      const roomInfo = this.resolveChatRoomRow(dbPath, db, target)
      if (!roomInfo) {
        return { success: true, nicknames: {} }
      }
      const extCol = pickColumn(roomInfo.lookup, ['ext_buffer', 'extBuffer'])
      if (!extCol) {
        return { success: true, nicknames: {} }
      }
      const buf = parseExtBufferToBuffer(roomInfo.row[extCol])
      if (!buf || buf.length === 0) {
        return { success: true, nicknames: {} }
      }
      const nicknames = parseGroupNicknamesFromExtBuffer(buf)
      return { success: true, nicknames }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  // ==================== 2. Emoticon ====================

  private queryEmoticonField(
    dbPathArg: string,
    md5Arg: string,
    fieldCandidates: string[]
  ): { found: boolean; value?: string; error?: string } {
    if (!this.mgr.isConnected()) {
      return { found: false, error: '数据库未连接' }
    }
    const md5 = String(md5Arg || '').trim().toLowerCase()
    if (!md5) {
      return { found: false, error: 'md5 为空' }
    }
    const dbPath = String(dbPathArg || '').trim() || this.mgr.findEmoticonDbPath() || ''
    if (!dbPath || !existsSync(dbPath)) {
      return { found: false, error: '未找到 emoticon.db' }
    }

    const db = this.mgr.getDb(dbPath, false)
    const tables = this.mgr.listTableNames(db)
    const orderedTables = [
      ...tables.filter((t) => /^kNonStoreEmoticonTable$/i.test(t)),
      ...tables.filter((t) => !/^kNonStoreEmoticonTable$/i.test(t))
    ]

    for (const table of orderedTables) {
      const cols = this.mgr.getTableColumns(dbPath, table, db)
      const lookup = buildColumnLookup(cols)
      const md5Col = pickColumn(lookup, ['md5', 'MD5', 'emoji_md5', 'emoticon_md5'])
      if (!md5Col) continue

      const valueCols = fieldCandidates
        .map((c) => lookup.get(c.toLowerCase()))
        .filter((c): c is string => Boolean(c))
      if (valueCols.length === 0) continue

      const colSql = Array.from(new Set(valueCols)).map(quoteIdent).join(', ')
      const sql = `SELECT ${colSql} FROM ${quoteIdent(table)} WHERE lower(${quoteIdent(md5Col)}) = lower(?) OR lower(hex(${quoteIdent(md5Col)})) = lower(?) LIMIT 1`
      const row = db.prepare(sql).get(md5, md5) as Record<string, unknown> | undefined
      if (!row) continue

      for (const col of valueCols) {
        const raw = row[col]
        if (raw === null || raw === undefined) continue
        const text =
          typeof raw === 'string'
            ? raw.trim()
            : decodeZstdOrText(raw).trim()
        if (text) {
          return { found: true, value: text }
        }
      }
    }

    return { found: true, value: undefined }
  }

  getEmoticonCdnUrl(dbPath: string, md5: string): { success: boolean; url?: string; error?: string } {
    try {
      const res = this.queryEmoticonField(dbPath, md5, ['cdn_url', 'thumb_url', 'encrypt_url', 'extern_url', 'url'])
      if (!res.found) return { success: false, error: res.error }
      return { success: true, url: res.value }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getEmoticonCaption(dbPath: string, md5: string): { success: boolean; caption?: string; error?: string } {
    try {
      const res = this.queryEmoticonField(dbPath, md5, ['caption', 'desc', 'meaning', 'name', 'text', 'digest'])
      if (!res.found) return { success: false, error: res.error }
      return { success: true, caption: res.value }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getEmoticonCaptionStrict(md5: string): { success: boolean; caption?: string; error?: string } {
    return this.getEmoticonCaption('', md5)
  }

  // ==================== 3. Voice & Media Schema ====================

  private buildVoiceCandidateList(sessionId: string, candidates: string[] | undefined): string[] {
    const out: string[] = []
    const seen = new Set<string>()
    const add = (val: string | undefined) => {
      const trimmed = String(val || '').trim()
      if (!trimmed || seen.has(trimmed)) return
      seen.add(trimmed)
      out.push(trimmed)
      const cleaned = cleanAccountDirName(trimmed)
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned)
        out.push(cleaned)
      }
    }
    if (Array.isArray(candidates)) {
      for (const c of candidates) add(c)
    }
    add(sessionId)
    return out
  }

  private lookupVoiceInMediaDbs(
    mediaDbInfos: Array<{
      dbPath: string
      db: SqliteDatabase
      name2IdTable: string
      nameUserCol: string
      voiceTables: Array<{
        tableName: string
        dataCol: string
        chatNameIdCol: string
        timeCol: string
        svrIdCol: string
        localIdCol: string
      }>
    }>,
    sessionId: string,
    createTime: number,
    candidates: string[] | undefined,
    localId: number,
    svrId: string | number
  ): string | undefined {
    const candidateList = this.buildVoiceCandidateList(sessionId, candidates)
    const svrToken = normalizeUnsignedIntString(svrId)
    const svrBindValue: bigint | string = svrToken
      ? (() => {
          try {
            const bi = BigInt(svrToken)
            return bi <= 9223372036854775807n ? bi : BigInt.asIntN(64, bi)
          } catch {
            return svrToken
          }
        })()
      : ''
    const createTimeInt = Math.max(0, toSafeInt(createTime, 0))
    const localIdInt = Math.max(0, toSafeInt(localId, 0))

    const toHex = (raw: unknown): string | undefined => {
      const bytes = decodeBlobToBytes(raw)
      if (!bytes || bytes.length === 0) return undefined
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex')
    }

    for (const info of mediaDbInfos) {
      const resolvedChatIds: number[] = []
      if (info.name2IdTable && info.nameUserCol && candidateList.length > 0) {
        const seenIds = new Set<number>()
        for (const candidate of candidateList) {
          try {
            const row = info.db
              .prepare(
                `SELECT rowid AS rid FROM ${quoteIdent(info.name2IdTable)} WHERE ${quoteIdent(info.nameUserCol)} = ? LIMIT 1`
              )
              .get(candidate) as { rid?: number | bigint } | undefined
            const rid = toSafeInt(row?.rid, 0)
            if (rid > 0 && !seenIds.has(rid)) {
              seenIds.add(rid)
              resolvedChatIds.push(rid)
            }
          } catch {
            // 忽略单条 Name2Id 查询失败
          }
        }
      }

      for (const vt of info.voiceTables) {
        const tableSql = quoteIdent(vt.tableName)
        const dataSql = quoteIdent(vt.dataCol)

        if (vt.svrIdCol && svrToken) {
          if (vt.chatNameIdCol && resolvedChatIds.length > 0) {
            for (const chatNameId of resolvedChatIds) {
              const row = info.db
                .prepare(
                  `SELECT ${dataSql} AS data FROM ${tableSql} WHERE ${quoteIdent(vt.chatNameIdCol)} = ? AND ${quoteIdent(vt.svrIdCol)} = ? LIMIT 1`
                )
                .get(chatNameId, svrBindValue) as { data?: unknown } | undefined
              const hex = toHex(row?.data)
              if (hex) return hex
            }
          }

          const row = info.db
            .prepare(`SELECT ${dataSql} AS data FROM ${tableSql} WHERE ${quoteIdent(vt.svrIdCol)} = ? LIMIT 1`)
            .get(svrBindValue) as { data?: unknown } | undefined
          const hex = toHex(row?.data)
          if (hex) return hex
        }

        if (vt.timeCol && createTimeInt > 0) {
          if (vt.chatNameIdCol && resolvedChatIds.length > 0) {
            for (const chatNameId of resolvedChatIds) {
              if (vt.localIdCol && localIdInt > 0) {
                const exactRow = info.db
                  .prepare(
                    `SELECT ${dataSql} AS data FROM ${tableSql} WHERE ${quoteIdent(vt.chatNameIdCol)} = ? AND ${quoteIdent(vt.timeCol)} = ? AND ${quoteIdent(vt.localIdCol)} = ? LIMIT 1`
                  )
                  .get(chatNameId, createTimeInt, localIdInt) as { data?: unknown } | undefined
                const exactHex = toHex(exactRow?.data)
                if (exactHex) return exactHex
              }

              const row = info.db
                .prepare(
                  `SELECT ${dataSql} AS data FROM ${tableSql} WHERE ${quoteIdent(vt.chatNameIdCol)} = ? AND ${quoteIdent(vt.timeCol)} = ? ORDER BY rowid ASC LIMIT 1`
                )
                .get(chatNameId, createTimeInt) as { data?: unknown } | undefined
              const hex = toHex(row?.data)
              if (hex) return hex
            }
          }

          if (vt.localIdCol && localIdInt > 0) {
            const exactRow = info.db
              .prepare(
                `SELECT ${dataSql} AS data FROM ${tableSql} WHERE ${quoteIdent(vt.timeCol)} = ? AND ${quoteIdent(vt.localIdCol)} = ? LIMIT 1`
              )
              .get(createTimeInt, localIdInt) as { data?: unknown } | undefined
            const exactHex = toHex(exactRow?.data)
            if (exactHex) return exactHex
          }

          const row = info.db
            .prepare(
              `SELECT ${dataSql} AS data FROM ${tableSql} WHERE ${quoteIdent(vt.timeCol)} = ? ORDER BY rowid ASC LIMIT 1`
            )
            .get(createTimeInt) as { data?: unknown } | undefined
          const hex = toHex(row?.data)
          if (hex) return hex
        }
      }
    }

    return undefined
  }

  private collectMediaDbVoiceMetadata() {
    const mediaDbs = this.mgr.listMediaDbPaths()
    const infos: Array<{
      dbPath: string
      db: SqliteDatabase
      name2IdTable: string
      nameUserCol: string
      voiceTables: Array<{
        tableName: string
        dataCol: string
        chatNameIdCol: string
        timeCol: string
        svrIdCol: string
        localIdCol: string
      }>
    }> = []

    for (const dbPath of mediaDbs) {
      try {
        const db = this.mgr.getDb(dbPath, false)
        const tables = this.mgr.listTableNames(db)
        const voiceTableNames = tables.filter((t) => /^VoiceInfo/i.test(t))
        if (voiceTableNames.length === 0) continue

        const name2IdTable = tables.find((t) => /^Name2Id/i.test(t)) || ''
        let nameUserCol = ''
        if (name2IdTable) {
          const nameCols = this.mgr.getTableColumns(dbPath, name2IdTable, db)
          const nameLookup = buildColumnLookup(nameCols)
          nameUserCol = pickColumn(nameLookup, ['user_name', 'username']) || nameCols[0] || ''
        }

        const voiceTables: Array<{
          tableName: string
          dataCol: string
          chatNameIdCol: string
          timeCol: string
          svrIdCol: string
          localIdCol: string
        }> = []

        for (const vtName of voiceTableNames) {
          const cols = this.mgr.getTableColumns(dbPath, vtName, db)
          const lookup = buildColumnLookup(cols)
          const dataCol = pickColumn(lookup, ['voice_data', 'buf', 'voicebuf', 'data'])
          if (!dataCol) continue
          voiceTables.push({
            tableName: vtName,
            dataCol,
            chatNameIdCol: pickColumn(lookup, ['chat_name_id', 'chatnameid', 'chat_nameid']),
            timeCol: pickColumn(lookup, ['create_time', 'createtime', 'time']),
            svrIdCol: pickColumn(lookup, ['msg_svr_id', 'msgsvrid', 'svr_id', 'svrid', 'server_id', 'serverid']),
            localIdCol: pickColumn(lookup, ['local_id', 'localid'])
          })
        }

        if (voiceTables.length > 0) {
          infos.push({ dbPath, db, name2IdTable, nameUserCol, voiceTables })
        }
      } catch {
        // 跳过不可读的单个 media 分片库
      }
    }

    return infos
  }

  getVoiceData(
    sessionId: string,
    createTime: number,
    candidates: string[],
    localId = 0,
    svrId: string | number = 0
  ): { success: boolean; hex?: string; error?: string } {
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      const infos = this.collectMediaDbVoiceMetadata()
      if (infos.length === 0) {
        return { success: true, hex: undefined }
      }
      const hex = this.lookupVoiceInMediaDbs(infos, sessionId, createTime, candidates, localId, svrId)
      return { success: true, hex }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getVoiceDataBatch(
    requests: VoiceDataBatchRequest[]
  ): { success: boolean; rows?: Array<{ index: number; hex?: string }>; error?: string } {
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      if (!Array.isArray(requests)) {
        return { success: false, error: '参数错误: requests 必须是数组' }
      }
      if (requests.length === 0) {
        return { success: true, rows: [] }
      }

      const infos = this.collectMediaDbVoiceMetadata()
      const rows = requests.map((req, index) => {
        const hex =
          infos.length > 0
            ? this.lookupVoiceInMediaDbs(
                infos,
                req?.session_id || '',
                req?.create_time || 0,
                req?.candidates,
                req?.local_id || 0,
                req?.svr_id || 0
              )
            : undefined
        return { index, hex }
      })

      return { success: true, rows }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getMediaSchemaSummary(dbPath: string): { success: boolean; data?: any; error?: string } {
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      const resolvedPath = this.mgr.resolveDbPathByKind('media', dbPath)
      if (!resolvedPath || !existsSync(resolvedPath)) {
        return { success: false, error: `未找到媒体数据库: ${dbPath || ''}` }
      }
      const db = this.mgr.getDb(resolvedPath, false)
      const tableNames = this.mgr.listTableNames(db)
      const tables = tableNames.map((name) => ({
        name,
        columns: this.mgr.getTableColumns(resolvedPath, name, db)
      }))
      return {
        success: true,
        data: {
          dbPath: resolvedPath,
          tables
        }
      }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  // ==================== 4. Head Image ====================

  getHeadImageBuffers(usernames: string[]): { success: boolean; map?: Record<string, string>; error?: string } {
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      const unique = uniqueNonEmptyStrings(usernames)
      const map: Record<string, string> = {}
      if (unique.length === 0) return { success: true, map }

      const dbPath = this.mgr.findHeadImageDbPath()
      if (!dbPath || !existsSync(dbPath)) {
        return { success: false, error: '未找到 head_image.db' }
      }
      const db = this.mgr.getDb(dbPath, false)
      const tables = this.mgr.listTableNames(db)
      const orderedTables = [
        ...tables.filter((t) => /^head_?image$/i.test(t)),
        ...tables.filter((t) => !/^head_?image$/i.test(t))
      ]

      let targetTable = ''
      let userCol = ''
      let bufCol = ''

      for (const table of orderedTables) {
        const cols = this.mgr.getTableColumns(dbPath, table, db)
        const lookup = buildColumnLookup(cols)
        const uCol = pickColumn(lookup, ['username', 'user_name', 'userName', 'usrName'])
        const bCol = pickColumn(lookup, ['image_buffer', 'data', 'buf', 'head_img_buffer', 'small_head_img', 'big_head_img'])
        if (uCol && bCol) {
          targetTable = table
          userCol = uCol
          bufCol = bCol
          break
        }
      }

      if (!targetTable || !userCol || !bufCol) {
        return { success: false, error: 'head_image.db 中未找到有效的头像表结构' }
      }

      for (const batch of chunkArray(unique, BATCH_SIZE)) {
        const placeholders = batch.map(() => '?').join(', ')
        const rows = db
          .prepare(
            `SELECT ${quoteIdent(userCol)} AS uname, ${quoteIdent(bufCol)} AS img FROM ${quoteIdent(targetTable)} WHERE ${quoteIdent(userCol)} IN (${placeholders})`
          )
          .all(...batch) as Array<{ uname: unknown; img: unknown }>
        for (const row of rows) {
          const uname = String(row.uname ?? '').trim()
          if (!uname) continue
          const bytes = decodeBlobToBytes(row.img)
          if (bytes && bytes.length > 0) {
            map[uname] = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex')
          }
        }
      }

      return { success: true, map }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  // ==================== 5. Hardlink Resolution ====================

  private loadDir2IdMap(dbPath: string, db: SqliteDatabase): Map<string, string> {
    const map = new Map<string, string>()
    const tables = this.mgr.listTableNames(db)
    const dirTable = tables.find((t) => /^dir2id$/i.test(t)) || tables.find((t) => /^dir_?2_?id$/i.test(t))
    if (!dirTable) return map

    const cols = this.mgr.getTableColumns(dbPath, dirTable, db)
    const lookup = buildColumnLookup(cols)
    const idCol = pickColumn(lookup, ['id', 'dir_id'])
    const nameCol = pickColumn(lookup, ['username', 'user_name', 'dir_name', 'dir', 'path', 'name']) || cols[0]
    if (!nameCol) return map

    const idExpr = idCol ? `${quoteIdent(idCol)} AS did` : 'rowid AS did'
    const rows = db
      .prepare(`SELECT rowid AS rid, ${idExpr}, ${quoteIdent(nameCol)} AS dname FROM ${quoteIdent(dirTable)}`)
      .all() as Array<{ rid: unknown; did: unknown; dname: unknown }>

    for (const row of rows) {
      const dname = String(row.dname ?? '').trim()
      if (!dname) continue
      const rid = toSafeInt(row.rid, 0)
      const did = toSafeInt(row.did, 0)
      if (rid > 0) map.set(String(rid), dname)
      if (did > 0) map.set(String(did), dname)
    }
    return map
  }

  private pickHardlinkDirSegment(rawDir: unknown, dirMap: Map<string, string>): string {
    if (rawDir === null || rawDir === undefined) return ''
    const key = String(rawDir).trim()
    if (!key) return ''
    return dirMap.get(key) || key
  }

  private buildHardlinkImageFullPath(baseDir: string, dir1: string, dir2: string, fileName: string): string {
    const cleanFile = String(fileName || '').trim()
    if (!baseDir) {
      return [dir1, dir2, 'Img', cleanFile].filter(Boolean).join('/')
    }
    const candidates = [
      join(baseDir, 'msg', 'attach', dir1, dir2, 'Img', cleanFile),
      join(baseDir, 'msg', 'attach', dir1, dir2, cleanFile),
      join(baseDir, dir1, dir2, 'Img', cleanFile),
      join(baseDir, 'FileStorage', 'MsgAttach', dir1, 'Image', dir2, cleanFile)
    ]
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate
    }
    return candidates[0]
  }

  private findSortedHardlinkTables(db: SqliteDatabase, prefix: string): string[] {
    return this.mgr
      .listTableNames(db)
      .filter((t) => t.toLowerCase().startsWith(prefix.toLowerCase()))
      .sort((a, b) => extractTableVersion(b, prefix) - extractTableVersion(a, prefix))
  }

  resolveImageHardlink(
    md5: string,
    accountDir?: string
  ): { success: boolean; data?: { file_name: string; full_path: string }; error?: string } {
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      const normalizedMd5 = String(md5 || '').trim().toLowerCase()
      if (!normalizedMd5) {
        return { success: false, error: 'md5 为空' }
      }
      const dbPath = this.mgr.findHardlinkDbPath()
      if (!dbPath || !existsSync(dbPath)) {
        return { success: false, error: '未找到 hardlink.db' }
      }

      const db = this.mgr.getDb(dbPath, false)
      const imgTables = this.findSortedHardlinkTables(db, 'image_hardlink_info')
      if (imgTables.length === 0) {
        return { success: false, error: 'hardlink.db 中未找到 image_hardlink_info 表' }
      }

      const dirMap = this.loadDir2IdMap(dbPath, db)
      const baseDir = String(accountDir || '').trim() || this.mgr.getAccountDir()

      for (const table of imgTables) {
        const cols = this.mgr.getTableColumns(dbPath, table, db)
        const lookup = buildColumnLookup(cols)
        const md5Col = pickColumn(lookup, ['md5', 'MD5'])
        const fileCol = pickColumn(lookup, ['file_name', 'filename', 'name'])
        const dir1Col = pickColumn(lookup, ['dir1', 'dir_1'])
        const dir2Col = pickColumn(lookup, ['dir2', 'dir_2'])
        if (!md5Col || !fileCol) continue

        const selectCols = Array.from(new Set([fileCol, dir1Col, dir2Col].filter(Boolean)))
        const sql = `SELECT ${selectCols.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)} WHERE lower(${quoteIdent(md5Col)}) = lower(?) OR lower(hex(${quoteIdent(md5Col)})) = lower(?) LIMIT 1`
        const row = db.prepare(sql).get(normalizedMd5, normalizedMd5) as Record<string, unknown> | undefined
        if (!row) continue

        const fileName = String(row[fileCol] ?? '').trim()
        if (!fileName) continue
        const dir1 = dir1Col ? this.pickHardlinkDirSegment(row[dir1Col], dirMap) : ''
        const dir2 = dir2Col ? this.pickHardlinkDirSegment(row[dir2Col], dirMap) : ''
        const fullPath = this.buildHardlinkImageFullPath(baseDir, dir1, dir2, fileName)
        return {
          success: true,
          data: {
            file_name: fileName,
            full_path: fullPath
          }
        }
      }

      return { success: false, error: `未找到图片 hardlink: ${normalizedMd5}` }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  resolveImageHardlinkBatch(
    requests: ImageHardlinkRequest[]
  ): { success: boolean; rows?: Array<{ index: number; md5: string; success: boolean; data?: any; error?: string }>; error?: string } {
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      if (!Array.isArray(requests)) {
        return { success: false, error: '参数错误: requests 必须是数组' }
      }
      if (requests.length === 0) {
        return { success: true, rows: [] }
      }

      const dbPath = this.mgr.findHardlinkDbPath()
      if (!dbPath || !existsSync(dbPath)) {
        return { success: false, error: '未找到 hardlink.db' }
      }

      const db = this.mgr.getDb(dbPath, false)
      const imgTables = this.findSortedHardlinkTables(db, 'image_hardlink_info')
      const dirMap = this.loadDir2IdMap(dbPath, db)

      const normalizedRequests = requests.map((req, index) => ({
        index,
        md5: String(req?.md5 || '').trim().toLowerCase(),
        accountDir: String(req?.accountDir || '').trim() || this.mgr.getAccountDir()
      }))

      const rows: Array<{ index: number; md5: string; success: boolean; data?: any; error?: string }> = new Array(
        normalizedRequests.length
      )
      const pendingByMd5 = new Map<string, Array<{ index: number; accountDir: string }>>()

      for (const req of normalizedRequests) {
        if (!req.md5) {
          rows[req.index] = { index: req.index, md5: '', success: false, error: 'md5 为空' }
          continue
        }
        const list = pendingByMd5.get(req.md5)
        if (list) list.push({ index: req.index, accountDir: req.accountDir })
        else pendingByMd5.set(req.md5, [{ index: req.index, accountDir: req.accountDir }])
      }

      if (imgTables.length > 0 && pendingByMd5.size > 0) {
        for (const table of imgTables) {
          const remainingMd5s = Array.from(pendingByMd5.keys())
          if (remainingMd5s.length === 0) break

          const cols = this.mgr.getTableColumns(dbPath, table, db)
          const lookup = buildColumnLookup(cols)
          const md5Col = pickColumn(lookup, ['md5', 'MD5'])
          const fileCol = pickColumn(lookup, ['file_name', 'filename', 'name'])
          const dir1Col = pickColumn(lookup, ['dir1', 'dir_1'])
          const dir2Col = pickColumn(lookup, ['dir2', 'dir_2'])
          if (!md5Col || !fileCol) continue

          const selectCols = Array.from(new Set([md5Col, fileCol, dir1Col, dir2Col].filter(Boolean)))
          const colSql = selectCols.map(quoteIdent).join(', ')

          for (const batch of chunkArray(remainingMd5s, BATCH_SIZE)) {
            const placeholders = batch.map(() => '?').join(', ')
            const sql = `SELECT ${colSql}, lower(hex(${quoteIdent(md5Col)})) AS __md5_hex__ FROM ${quoteIdent(table)} WHERE lower(${quoteIdent(md5Col)}) IN (${placeholders}) OR lower(hex(${quoteIdent(md5Col)})) IN (${placeholders})`
            const dbRows = db.prepare(sql).all(...batch, ...batch) as Array<Record<string, unknown>>

            for (const dbRow of dbRows) {
              const rawMd5 = typeof dbRow[md5Col] === 'string' ? dbRow[md5Col].trim().toLowerCase() : ''
              const hexMd5 = String(dbRow.__md5_hex__ ?? '').trim().toLowerCase()
              const matchedMd5 = pendingByMd5.has(rawMd5) ? rawMd5 : pendingByMd5.has(hexMd5) ? hexMd5 : ''
              if (!matchedMd5) continue

              const fileName = String(dbRow[fileCol] ?? '').trim()
              if (!fileName) continue
              const dir1 = dir1Col ? this.pickHardlinkDirSegment(dbRow[dir1Col], dirMap) : ''
              const dir2 = dir2Col ? this.pickHardlinkDirSegment(dbRow[dir2Col], dirMap) : ''

              const targets = pendingByMd5.get(matchedMd5)!
              for (const t of targets) {
                const fullPath = this.buildHardlinkImageFullPath(t.accountDir, dir1, dir2, fileName)
                rows[t.index] = {
                  index: t.index,
                  md5: matchedMd5,
                  success: true,
                  data: { file_name: fileName, full_path: fullPath }
                }
              }
              pendingByMd5.delete(matchedMd5)
            }
          }
        }
      }

      for (const [md5, targets] of pendingByMd5.entries()) {
        for (const t of targets) {
          rows[t.index] = {
            index: t.index,
            md5,
            success: false,
            error: `未找到图片 hardlink: ${md5}`
          }
        }
      }

      return { success: true, rows }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  private extractResolvedVideoMd5(row: Record<string, unknown>, lookup: Map<string, string>, fallbackMd5: string): string {
    const targetCol = pickColumn(lookup, ['origin_md5', 'target_md5', 'resolved_md5'])
    if (targetCol) {
      const val = String(row[targetCol] ?? '').trim().toLowerCase()
      if (val) return val
    }

    const fileCol = pickColumn(lookup, ['file_name', 'filename', 'name'])
    if (fileCol) {
      const fileName = String(row[fileCol] ?? '').trim()
      if (fileName) {
        const stem = fileName.replace(/\.(mp4|mov|m4v|avi|mkv|dat)$/i, '').trim().toLowerCase()
        if (stem) return stem
      }
    }

    const md5Col = pickColumn(lookup, ['md5', 'MD5'])
    if (md5Col) {
      const val = typeof row[md5Col] === 'string' ? row[md5Col].trim().toLowerCase() : ''
      if (val) return val
    }
    return fallbackMd5
  }

  resolveVideoHardlinkMd5(
    md5: string,
    dbPathArg?: string
  ): { success: boolean; data?: { resolved_md5: string }; error?: string } {
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      const normalizedMd5 = String(md5 || '').trim().toLowerCase()
      if (!normalizedMd5) {
        return { success: false, error: 'md5 为空' }
      }
      const dbPath = String(dbPathArg || '').trim() || this.mgr.findHardlinkDbPath() || ''
      if (!dbPath || !existsSync(dbPath)) {
        return { success: false, error: '未找到 hardlink.db' }
      }

      const db = this.mgr.getDb(dbPath, false)
      const videoTables = this.findSortedHardlinkTables(db, 'video_hardlink_info')
      if (videoTables.length === 0) {
        return { success: false, error: 'hardlink.db 中未找到 video_hardlink_info 表' }
      }

      for (const table of videoTables) {
        const cols = this.mgr.getTableColumns(dbPath, table, db)
        const lookup = buildColumnLookup(cols)
        const md5Col = pickColumn(lookup, ['md5', 'MD5'])
        const fileCol = pickColumn(lookup, ['file_name', 'filename', 'name'])

        const clauses: string[] = []
        const params: string[] = []
        if (md5Col) {
          clauses.push(`lower(${quoteIdent(md5Col)}) = lower(?)`)
          clauses.push(`lower(hex(${quoteIdent(md5Col)})) = lower(?)`)
          params.push(normalizedMd5, normalizedMd5)
        }
        if (fileCol) {
          clauses.push(`lower(${quoteIdent(fileCol)}) = lower(?)`)
          clauses.push(`lower(${quoteIdent(fileCol)}) LIKE lower(?)`)
          params.push(normalizedMd5, `${normalizedMd5}.%`)
        }
        if (clauses.length === 0) continue

        const sql = `SELECT * FROM ${quoteIdent(table)} WHERE ${clauses.join(' OR ')} LIMIT 1`
        const row = db.prepare(sql).get(...params) as Record<string, unknown> | undefined
        if (!row) continue

        const resolvedMd5 = this.extractResolvedVideoMd5(row, lookup, normalizedMd5)
        if (resolvedMd5) {
          return {
            success: true,
            data: { resolved_md5: resolvedMd5 }
          }
        }
      }

      return { success: false, error: `未找到视频 hardlink: ${normalizedMd5}` }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  resolveVideoHardlinkMd5Batch(
    requests: VideoHardlinkRequest[]
  ): { success: boolean; rows?: Array<{ index: number; md5: string; success: boolean; data?: any; error?: string }>; error?: string } {
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      if (!Array.isArray(requests)) {
        return { success: false, error: '参数错误: requests 必须是数组' }
      }
      if (requests.length === 0) {
        return { success: true, rows: [] }
      }

      const rows = requests.map((req, index) => {
        const normalizedMd5 = String(req?.md5 || '').trim().toLowerCase()
        if (!normalizedMd5) {
          return { index, md5: '', success: false, error: 'md5 为空' }
        }
        const res = this.resolveVideoHardlinkMd5(normalizedMd5, req?.dbPath)
        return {
          index,
          md5: normalizedMd5,
          success: res.success,
          data: res.data,
          error: res.error
        }
      })

      return { success: true, rows }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  // ==================== 6. Raw SQL, Schema & Snapshots ====================

  execQuery(
    kind: string,
    path: string | null,
    sql: string,
    params: any[] = []
  ): { success: boolean; rows?: any[]; error?: string } {
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      const trimmedSql = String(sql || '').trim()
      if (!trimmedSql) {
        return { success: false, error: 'SQL 语句为空' }
      }

      const dbPath = this.mgr.resolveDbPathByKind(kind, path)
      if (!dbPath || !existsSync(dbPath)) {
        return { success: false, error: `无法定位数据库: ${kind || path || ''}` }
      }

      const readOnly = isReadOnlySql(trimmedSql)
      const db = this.mgr.getDb(dbPath, !readOnly)
      const stmt = db.prepare(trimmedSql)
      const bindParams = Array.isArray(params) ? params : []

      if (stmt.reader) {
        const rawRows = stmt.all(...bindParams) as Array<Record<string, unknown>>
        const rows = rawRows.map((r) => (isPlainObject(r) ? normalizeExecRow(r) : r))
        return { success: true, rows }
      }

      stmt.run(...bindParams)
      return { success: true, rows: [] }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  listTables(kind: string, dbPath?: string): { success: boolean; tables?: string[]; error?: string } {
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      const resolvedPath = this.mgr.resolveDbPathByKind(kind, dbPath)
      if (!resolvedPath || !existsSync(resolvedPath)) {
        return { success: false, error: `无法定位数据库: ${kind || dbPath || ''}` }
      }
      const db = this.mgr.getDb(resolvedPath, false)
      const tables = this.mgr.listTableNames(db)
      return { success: true, tables }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  getTableSchema(kind: string, dbPath: string, tableName: string): { success: boolean; schema?: string; error?: string } {
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      const targetTable = String(tableName || '').trim()
      if (!targetTable) {
        return { success: false, error: 'tableName 为空' }
      }
      const resolvedPath = this.mgr.resolveDbPathByKind(kind, dbPath)
      if (!resolvedPath || !existsSync(resolvedPath)) {
        return { success: false, error: `无法定位数据库: ${kind || dbPath || ''}` }
      }
      const db = this.mgr.getDb(resolvedPath, false)
      const row = db
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name = ? COLLATE NOCASE LIMIT 1")
        .get(targetTable) as { sql?: unknown } | undefined
      if (!row || !row.sql) {
        return { success: false, error: `未找到表结构: ${targetTable}` }
      }
      return { success: true, schema: String(row.sql) }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  exportTableSnapshot(
    kind: string,
    dbPath: string,
    tableName: string,
    outputPath: string
  ): { success: boolean; rows?: number; columns?: number; error?: string } {
    let fd: number | null = null
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      const targetTable = String(tableName || '').trim()
      const targetOutput = String(outputPath || '').trim()
      if (!targetTable) return { success: false, error: 'tableName 为空' }
      if (!targetOutput) return { success: false, error: 'outputPath 为空' }

      const resolvedPath = this.mgr.resolveDbPathByKind(kind, dbPath)
      if (!resolvedPath || !existsSync(resolvedPath)) {
        return { success: false, error: `无法定位数据库: ${kind || dbPath || ''}` }
      }

      const db = this.mgr.getDb(resolvedPath, false)
      const columns = this.mgr.getTableColumns(resolvedPath, targetTable, db)
      if (columns.length === 0) {
        return { success: false, error: `表不存在或无列信息: ${targetTable}` }
      }

      mkdirSync(dirname(targetOutput), { recursive: true })
      fd = openSync(targetOutput, 'w')

      const header: SnapshotHeader = {
        __wfsnap__: SNAPSHOT_MAGIC,
        table: targetTable,
        columns
      }
      let bufferChunks: string[] = [`${JSON.stringify(header)}\n`]
      let bufferedChars = bufferChunks[0].length

      const flush = () => {
        if (bufferChunks.length === 0) return
        writeSync(fd!, bufferChunks.join(''), null, 'utf8')
        bufferChunks = []
        bufferedChars = 0
      }

      const stmt = db.prepare(`SELECT * FROM ${quoteIdent(targetTable)}`).raw(true)
      let rowCount = 0
      for (const rawCells of stmt.iterate() as Iterable<unknown[]>) {
        const encoded = rawCells.map(encodeSnapshotCell)
        const line = `${JSON.stringify(encoded)}\n`
        bufferChunks.push(line)
        bufferedChars += line.length
        rowCount += 1
        if (bufferedChars >= SNAPSHOT_WRITE_FLUSH_BYTES) {
          flush()
        }
      }
      flush()

      return { success: true, rows: rowCount, columns: columns.length }
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    } finally {
      if (fd !== null) {
        try { closeSync(fd) } catch { }
      }
    }
  }

  private readTableColumnsUncached(db: SqliteDatabase, tableName: string): string[] {
    const rows = db.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all() as Array<{ name: string }>
    return rows.map((r) => String(r.name))
  }

  private importSnapshotCore(
    db: SqliteDatabase,
    tableName: string,
    inputPath: string
  ): { success: boolean; rows?: number; inserted?: number; ignored?: number; malformed?: number; columns?: number; error?: string } {
    if (!existsSync(inputPath) || !statSync(inputPath).isFile()) {
      return { success: false, error: `快照文件不存在: ${inputPath}` }
    }

    const tableCols = this.readTableColumnsUncached(db, tableName)
    if (tableCols.length === 0) {
      return { success: false, error: `目标表不存在: ${tableName}` }
    }

    let columns: string[] = []
    let headerParsed = false
    let headerError = ''
    let totalRows = 0
    let inserted = 0
    let ignored = 0
    let malformed = 0
    let insertStmt: SqliteStatement<unknown[]> | null = null

    const runImportTx = db.transaction(() => {
      forEachFileLine(inputPath, (rawLine, lineIndex) => {
        const line = rawLine.trim()
        if (!line) return

        if (!headerParsed && lineIndex === 0) {
          try {
            const parsed = JSON.parse(line) as Partial<SnapshotHeader>
            if (!isPlainObject(parsed) || parsed.__wfsnap__ !== SNAPSHOT_MAGIC || !Array.isArray(parsed.columns)) {
              headerError = '无效的快照文件头'
              return
            }
            columns = parsed.columns.map((c) => String(c || '').trim()).filter(Boolean)
            if (columns.length === 0) {
              headerError = '快照文件头缺少列定义'
              return
            }
            const colSql = columns.map(quoteIdent).join(', ')
            const placeholders = columns.map(() => '?').join(', ')
            insertStmt = db.prepare(
              `INSERT OR IGNORE INTO ${quoteIdent(tableName)} (${colSql}) VALUES (${placeholders})`
            )
            headerParsed = true
          } catch (err) {
            headerError = `解析快照文件头失败: ${errorMessage(err)}`
          }
          return
        }

        if (headerError || !headerParsed || !insertStmt) return
        totalRows += 1

        try {
          const arr = JSON.parse(line)
          if (!Array.isArray(arr) || arr.length !== columns.length) {
            malformed += 1
            return
          }
          const cells = arr.map(decodeSnapshotCell)
          const info = insertStmt.run(...cells)
          if (info.changes > 0) {
            inserted += Number(info.changes)
          } else {
            ignored += 1
          }
        } catch {
          malformed += 1
        }
      })
    })

    runImportTx()

    if (headerError) {
      return { success: false, error: headerError }
    }
    if (!headerParsed) {
      return { success: false, error: '快照文件为空' }
    }

    return {
      success: true,
      rows: totalRows,
      inserted,
      ignored,
      malformed,
      columns: columns.length
    }
  }

  importTableSnapshot(
    kind: string,
    dbPath: string,
    tableName: string,
    inputPath: string
  ): { success: boolean; rows?: number; inserted?: number; ignored?: number; malformed?: number; columns?: number; error?: string } {
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      const targetTable = String(tableName || '').trim()
      const targetInput = String(inputPath || '').trim()
      if (!targetTable) return { success: false, error: 'tableName 为空' }
      if (!targetInput) return { success: false, error: 'inputPath 为空' }

      const resolvedPath = this.mgr.resolveDbPathByKind(kind, dbPath)
      if (!resolvedPath || !existsSync(resolvedPath)) {
        return { success: false, error: `无法定位数据库: ${kind || dbPath || ''}` }
      }

      const db = this.mgr.getDb(resolvedPath, true)
      return this.importSnapshotCore(db, targetTable, targetInput)
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }

  importTableSnapshotWithSchema(
    kind: string,
    dbPath: string,
    tableName: string,
    inputPath: string,
    createTableSql: string
  ): { success: boolean; rows?: number; inserted?: number; ignored?: number; malformed?: number; columns?: number; error?: string } {
    try {
      if (!this.mgr.isConnected()) {
        return { success: false, error: '数据库未连接' }
      }
      const targetTable = String(tableName || '').trim()
      const targetInput = String(inputPath || '').trim()
      if (!targetTable) return { success: false, error: 'tableName 为空' }
      if (!targetInput) return { success: false, error: 'inputPath 为空' }

      const explicitPath = String(dbPath || '').trim()
      const resolvedPath = explicitPath || this.mgr.resolveDbPathByKind(kind, dbPath) || ''
      if (!resolvedPath) {
        return { success: false, error: `无法定位目标数据库: ${kind || ''}` }
      }

      mkdirSync(dirname(resolvedPath), { recursive: true })
      const db = this.mgr.getDb(resolvedPath, true)

      const existingCols = this.readTableColumnsUncached(db, targetTable)
      if (existingCols.length === 0) {
        const ddl = normalizeCreateTableSql(createTableSql, targetTable)
        if (!ddl) {
          return { success: false, error: `目标表 ${targetTable} 不存在且建表 SQL 无效` }
        }
        db.exec(ddl)
      }

      return this.importSnapshotCore(db, targetTable, targetInput)
    } catch (err) {
      return { success: false, error: errorMessage(err) }
    }
  }
}
