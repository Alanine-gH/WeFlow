/**
 * 开源 WeChat 4.x 会话与消息数据库操作层
 * 基于 WcdbDbManager 与 better-sqlite3-multiple-ciphers 实现，无闭源 DLL 依赖。
 *
 * @author Alanine-KongShuo
 */
import type { Database as SqliteDatabase } from 'better-sqlite3-multiple-ciphers'
import { basename } from 'path'
import {
  WcdbDbManager,
  type MessageTableRef,
  quoteIdent,
  normalizeTimestampSec,
  decodeZstdOrText,
  decodeBlobToBytes,
  normalizeSqlValue,
  normalizeExecRow,
  md5Hex
} from './dbManager'

const REVOKE_TYPE_SYSTEM = 10000
const REVOKE_TYPE_EXTENDED = 266287972401
const ANTI_REVOKE_TRIGGER_PREFIX = 'weflow_anti_revoke_'
const DEFAULT_SEARCH_LIMIT = 50
const DEFAULT_CURSOR_BATCH_SIZE = 500
const BIG_INT_1E15 = 1_000_000_000_000_000n

type MessageKey = {
  createTime: number
  sortSeq: number
  localId: number
}

interface CursorShardState {
  ref: MessageTableRef
  colMap: Map<string, string>
  orderSql: string
  useKeyset: boolean
  lastKey: MessageKey | null
  offset: number
  buffer: Array<Record<string, any>>
  bufferIdx: number
  exhausted: boolean
}

interface MessageCursorState {
  id: number
  sessionId: string
  batchSize: number
  ascending: boolean
  beginTs: number
  endTs: number
  shards: CursorShardState[]
  seenKeys: Set<string>
}

export interface MessageTableInfo {
  db_path: string
  table_name: string
}

export interface MessageTableStatsInfo {
  db_path: string
  table_name: string
  count: number
  first_timestamp: number
  last_timestamp: number
}

export interface MessageTableTimeRangeInfo {
  column: string
  first_ts: number
  last_ts: number
}

function toNumberSafe(val: unknown, fallback = 0): number {
  if (val === null || val === undefined) return fallback
  if (typeof val === 'bigint') return Number(val)
  const num = Number(val)
  return Number.isFinite(num) ? num : fallback
}

function normalizeServerIdValue(val: unknown): string | null | undefined {
  if (val === null || val === undefined) return val
  if (typeof val === 'bigint') return val.toString()
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return null
    if (Math.abs(val) >= Number(BIG_INT_1E15) || !Number.isSafeInteger(val)) {
      return String(val)
    }
    return String(val)
  }
  return String(val)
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
  for (const candidate of candidates) {
    const actual = colMap.get(candidate.toLowerCase())
    if (actual) return actual
  }
  return null
}

function buildOrderByClause(colMap: Map<string, string>, ascending: boolean): string {
  const dir = ascending ? 'ASC' : 'DESC'
  const parts: string[] = []
  const createCol = findColumn(colMap, 'create_time')
  const sortCol = findColumn(colMap, 'sort_seq')
  const localCol = findColumn(colMap, 'local_id')

  if (createCol) parts.push(`${quoteIdent(createCol)} ${dir}`)
  if (sortCol) parts.push(`${quoteIdent(sortCol)} ${dir}`)
  if (localCol) parts.push(`${quoteIdent(localCol)} ${dir}`)

  if (parts.length === 0) {
    return `ORDER BY rowid ${dir}`
  }
  return `ORDER BY ${parts.join(', ')}`
}

function compareMessageRows(a: Record<string, any>, b: Record<string, any>, ascending: boolean): number {
  const ctDiff = toNumberSafe(a.create_time, 0) - toNumberSafe(b.create_time, 0)
  if (ctDiff !== 0) return ascending ? ctDiff : -ctDiff

  const seqDiff = toNumberSafe(a.sort_seq, 0) - toNumberSafe(b.sort_seq, 0)
  if (seqDiff !== 0) return ascending ? seqDiff : -seqDiff

  const idDiff = toNumberSafe(a.local_id, 0) - toNumberSafe(b.local_id, 0)
  if (idDiff !== 0) return ascending ? idDiff : -idDiff

  return 0
}

function getMessageDedupeKey(row: Record<string, any>): string {
  const svrid = row.server_id !== null && row.server_id !== undefined ? String(row.server_id).trim() : ''
  if (svrid && svrid !== '0') {
    return `svrid:${svrid}`
  }
  const dbPath = String(row._db_path || '').toLowerCase()
  const tableName = String(row.table_name || '').toLowerCase()
  const localId = row.local_id !== null && row.local_id !== undefined ? String(row.local_id) : ''
  const createTime = row.create_time !== null && row.create_time !== undefined ? String(row.create_time) : ''
  return `local:${dbPath}:${tableName}:${localId}:${createTime}`
}

function escapeSqlLikePattern(input: string): string {
  return input.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

function toSqlIntParam(value: number): bigint {
  return BigInt(Math.trunc(value))
}

export class WcdbMessageOps {
  private cursors = new Map<number, MessageCursorState>()
  private nextCursorId = 1

  constructor(private readonly mgr: WcdbDbManager) {}

  private ensureConnectedError(): string | null {
    return this.mgr.isConnected() ? null : 'WCDB 未连接'
  }

  private normalizeMessageRow(
    rawRow: Record<string, unknown>,
    dbPath: string,
    tableName: string,
    sessionId?: string
  ): Record<string, any> {
    const out: Record<string, any> = {}

    for (const [key, val] of Object.entries(rawRow)) {
      const lower = key.toLowerCase()
      if (lower === 'server_id') {
        out[key] = normalizeServerIdValue(val)
      } else if (
        lower === 'local_id' ||
        lower === 'local_type' ||
        lower === 'create_time' ||
        lower === 'sort_seq' ||
        lower === 'real_sender_id'
      ) {
        out[key] = val === null || val === undefined ? val : Number(val)
      } else if (lower === 'packed_info_data') {
        if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
          out[key] = Buffer.from(val).toString('hex')
        } else {
          out[key] = normalizeSqlValue(key, val)
        }
      } else if (lower === 'message_content' || lower === 'compress_content') {
        // 下方统一解码与回填
        continue
      } else if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
        out[key] = Buffer.from(val).toString('hex')
      } else {
        out[key] = normalizeSqlValue(key, val)
      }
    }

    const rawMessageContent = rawRow.message_content
    let decodedMsg = ''
    if (rawMessageContent !== null && rawMessageContent !== undefined) {
      if (Buffer.isBuffer(rawMessageContent) || rawMessageContent instanceof Uint8Array) {
        decodedMsg = decodeZstdOrText(rawMessageContent)
      } else if (typeof rawMessageContent === 'string') {
        decodedMsg = decodeZstdOrText(rawMessageContent)
      } else {
        decodedMsg = String(rawMessageContent)
      }
    }

    const rawCompressContent = rawRow.compress_content
    if (rawCompressContent !== null && rawCompressContent !== undefined) {
      const compBytes = decodeBlobToBytes(rawCompressContent)
      const compDecoded = decodeZstdOrText(rawCompressContent)

      if (compDecoded) {
        out.compress_content = compDecoded
      } else if (compBytes && compBytes.length > 0) {
        out.compress_content = Buffer.from(compBytes).toString('hex')
      } else if (typeof rawCompressContent === 'string') {
        out.compress_content = rawCompressContent
      } else {
        out.compress_content = ''
      }

      if (!decodedMsg && compDecoded) {
        decodedMsg = compDecoded
      }
    } else if ('compress_content' in rawRow) {
      out.compress_content = rawCompressContent
    }

    out.message_content = decodedMsg

    const realSenderId = toNumberSafe(rawRow.real_sender_id, 0)
    let senderUsername =
      typeof rawRow.sender_username === 'string' ? rawRow.sender_username.trim() : ''
    if (!senderUsername && realSenderId > 0) {
      senderUsername = this.mgr.resolveSenderUsername(dbPath, realSenderId)
    }
    out.sender_username = senderUsername

    const rawIsSend =
      rawRow.is_send !== null && rawRow.is_send !== undefined ? Number(rawRow.is_send) : null
    if (rawIsSend === 0 || rawIsSend === 1) {
      out.is_send = rawIsSend
      out.computed_is_send = rawIsSend
    } else {
      let computedIsSend: 0 | 1 | null = null
      const myWxid = String(this.mgr.getMyWxid() || '').trim()
      if (senderUsername && myWxid) {
        computedIsSend = senderUsername === myWxid ? 1 : 0
      } else if (realSenderId > 0) {
        const mySenderId = this.mgr.getMySenderIdInDb(dbPath)
        if (mySenderId !== null) {
          computedIsSend = realSenderId === mySenderId ? 1 : 0
        }
      }
      out.computed_is_send = computedIsSend
      out.is_send = computedIsSend
    }

    out._db_path = dbPath
    out.db_name = basename(dbPath)
    out.table_name = tableName
    if (sessionId) {
      out._session_id = sessionId
    }

    return out
  }

  private resolveSessionTable(db: SqliteDatabase): string | null {
    const tables = this.mgr.listTableNames(db)
    return (
      tables.find((t) => /^SessionTable$/i.test(t)) ||
      tables.find((t) => /session/i.test(t)) ||
      null
    )
  }

  private resolveExistingTableName(db: SqliteDatabase, targetTable: string): string | null {
    const tables = this.mgr.listTableNames(db)
    const exact = tables.find((t) => t === targetTable)
    if (exact) return exact
    const lower = targetTable.toLowerCase()
    return tables.find((t) => t.toLowerCase() === lower) || null
  }

  private buildSessionTableHashMap(): Map<string, string> {
    const map = new Map<string, string>()
    const sessionDb = this.mgr.findSessionDbPath()
    if (!sessionDb) return map

    try {
      const db = this.mgr.getDb(sessionDb, false)
      const sessionTable = this.resolveSessionTable(db)
      if (!sessionTable) return map

      const cols = this.mgr.getTableColumns(sessionDb, sessionTable, db)
      const colMap = buildColumnMap(cols)
      const userCol = findColumn(colMap, 'username', 'user_name', 'strUsrName', 'id')
      if (!userCol) return map

      const rows = db
        .prepare(`SELECT ${quoteIdent(userCol)} AS uname FROM ${quoteIdent(sessionTable)}`)
        .all() as Array<{ uname: unknown }>

      for (const row of rows) {
        const uname = String(row.uname || '').trim()
        if (!uname) continue
        const hash = md5Hex(uname).toLowerCase()
        const fullKey = `msg_${hash}`
        const prefix16 = `msg_${hash.slice(0, 16)}`
        if (!map.has(fullKey)) map.set(fullKey, uname)
        if (!map.has(prefix16)) map.set(prefix16, uname)
      }
    } catch {
      // 忽略会话映射读取失败，回退为无 _session_id 匹配
    }

    return map
  }

  // ==================== Sessions ====================

  getSessions(): { success: boolean; sessions?: any[]; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const sessionDb = this.mgr.findSessionDbPath()
      if (!sessionDb) {
        return { success: false, error: '未找到 session.db' }
      }

      const db = this.mgr.getDb(sessionDb, false)
      const sessionTable = this.resolveSessionTable(db)
      if (!sessionTable) {
        return { success: true, sessions: [] }
      }

      const cols = this.mgr.getTableColumns(sessionDb, sessionTable, db)
      const colMap = buildColumnMap(cols)
      const orderCol = findColumn(colMap, 'sort_timestamp', 'last_timestamp')
      const orderSql = orderCol ? ` ORDER BY ${quoteIdent(orderCol)} DESC` : ''

      const rawRows = db
        .prepare(`SELECT * FROM ${quoteIdent(sessionTable)}${orderSql}`)
        .all() as Array<Record<string, unknown>>

      const sessions = rawRows.map((row) => normalizeExecRow(row))
      return { success: true, sessions }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  markAllSessionsRead(): { success: boolean; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const sessionDb = this.mgr.findSessionDbPath()
    if (!sessionDb) {
      return { success: false, error: '未找到 session.db' }
    }

    try {
      const db = this.mgr.getDb(sessionDb, true)
      try {
        const sessionTable = this.resolveSessionTable(db)
        if (!sessionTable) {
          return { success: false, error: '未找到会话表' }
        }

        const cols = this.mgr.getTableColumns(sessionDb, sessionTable, db)
        const colMap = buildColumnMap(cols)
        const unreadCol = findColumn(colMap, 'unread_count', 'unreadCount', 'unreadcount')
        if (!unreadCol) {
          return { success: false, error: '会话表缺少 unread_count 字段' }
        }

        db.prepare(
          `UPDATE ${quoteIdent(sessionTable)} SET ${quoteIdent(unreadCol)} = 0 WHERE ${quoteIdent(unreadCol)} != 0`
        ).run()
        return { success: true }
      } finally {
        this.mgr.releaseDb(sessionDb, true)
      }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // ==================== Message Queries ====================

  getMessages(sessionId: string, limit: number, offset: number): { success: boolean; messages?: any[]; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const safeLimit = Math.max(0, Math.trunc(Number(limit) || 0))
      const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0))
      if (safeLimit === 0) {
        return { success: true, messages: [] }
      }

      const refs = this.mgr.findMessageTablesForSession(sessionId)
      if (refs.length === 0) {
        return { success: true, messages: [] }
      }

      if (refs.length === 1) {
        const ref = refs[0]
        const db = this.mgr.getDb(ref.dbPath, false)
        const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, db))
        const orderSql = buildOrderByClause(colMap, false)
        const rawRows = db
          .prepare(`SELECT * FROM ${quoteIdent(ref.tableName)} ${orderSql} LIMIT ? OFFSET ?`)
          .all(toSqlIntParam(safeLimit), toSqlIntParam(safeOffset)) as Array<Record<string, unknown>>
        const messages = rawRows.map((r) => this.normalizeMessageRow(r, ref.dbPath, ref.tableName, sessionId))
        return { success: true, messages }
      }

      const perShardLimit = safeOffset + safeLimit
      const collected: Array<Record<string, any>> = []

      for (const ref of refs) {
        const db = this.mgr.getDb(ref.dbPath, false)
        const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, db))
        const orderSql = buildOrderByClause(colMap, false)
        const rawRows = db
          .prepare(`SELECT * FROM ${quoteIdent(ref.tableName)} ${orderSql} LIMIT ?`)
          .all(toSqlIntParam(perShardLimit)) as Array<Record<string, unknown>>

        for (const r of rawRows) {
          collected.push(this.normalizeMessageRow(r, ref.dbPath, ref.tableName, sessionId))
        }
      }

      collected.sort((a, b) => compareMessageRows(a, b, false))

      const seen = new Set<string>()
      const deduped: Array<Record<string, any>> = []
      for (const row of collected) {
        const key = getMessageDedupeKey(row)
        if (seen.has(key)) continue
        seen.add(key)
        deduped.push(row)
      }

      return { success: true, messages: deduped.slice(safeOffset, safeOffset + safeLimit) }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  getMessageCount(sessionId: string): { success: boolean; count?: number; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const refs = this.mgr.findMessageTablesForSession(sessionId)
      let total = 0

      for (const ref of refs) {
        const db = this.mgr.getDb(ref.dbPath, false)
        const row = db
          .prepare(`SELECT COUNT(1) AS cnt FROM ${quoteIdent(ref.tableName)}`)
          .get() as { cnt?: number | bigint } | undefined
        total += toNumberSafe(row?.cnt, 0)
      }

      return { success: true, count: total }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  getMessageCounts(sessionIds: string[]): { success: boolean; counts?: Record<string, number>; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const counts: Record<string, number> = {}
      const uniqueIds = Array.from(new Set((sessionIds || []).map((s) => String(s || '').trim()).filter(Boolean)))

      for (const sid of uniqueIds) {
        const res = this.getMessageCount(sid)
        if (!res.success) {
          return { success: false, error: res.error }
        }
        counts[sid] = res.count ?? 0
      }

      return { success: true, counts }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  getSessionMessageCounts(sessionIds: string[]): { success: boolean; counts?: Record<string, number>; error?: string } {
    return this.getMessageCounts(sessionIds)
  }

  getMessageByServerId(sessionId: string, svrid: string): { success: boolean; row?: any; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const targetSvrid = String(svrid || '').trim()
      if (!targetSvrid) {
        return { success: true, row: null }
      }

      const refs = this.mgr.findMessageTablesForSession(sessionId)
      for (const ref of refs) {
        const db = this.mgr.getDb(ref.dbPath, false)
        const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, db))
        const serverIdCol = findColumn(colMap, 'server_id')
        if (!serverIdCol) continue

        const raw = db
          .prepare(
            `SELECT * FROM ${quoteIdent(ref.tableName)} WHERE CAST(${quoteIdent(serverIdCol)} AS TEXT) = ? LIMIT 1`
          )
          .get(targetSvrid) as Record<string, unknown> | undefined

        if (raw) {
          return {
            success: true,
            row: this.normalizeMessageRow(raw, ref.dbPath, ref.tableName, sessionId)
          }
        }
      }

      return { success: true, row: null }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  getMessageById(sessionId: string, localId: number): { success: boolean; message?: any; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const numericId = Number(localId)
      if (!Number.isFinite(numericId)) {
        return { success: true, message: null }
      }
      const targetId = toSqlIntParam(numericId)

      const refs = this.mgr.findMessageTablesForSession(sessionId)
      for (const ref of refs) {
        const db = this.mgr.getDb(ref.dbPath, false)
        const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, db))
        const localIdCol = findColumn(colMap, 'local_id')
        if (!localIdCol) continue

        const raw = db
          .prepare(`SELECT * FROM ${quoteIdent(ref.tableName)} WHERE ${quoteIdent(localIdCol)} = ? LIMIT 1`)
          .get(targetId) as Record<string, unknown> | undefined

        if (raw) {
          return {
            success: true,
            message: this.normalizeMessageRow(raw, ref.dbPath, ref.tableName, sessionId)
          }
        }
      }

      return { success: true, message: null }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  getMessagesByType(
    sessionId: string,
    localType: number,
    ascending: boolean,
    limit: number,
    offset: number
  ): { success: boolean; rows?: any[]; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const numericType = Number(localType)
      if (!Number.isFinite(numericType)) {
        return { success: true, rows: [] }
      }
      const targetType = toSqlIntParam(numericType)
      const safeLimit = Math.max(0, Math.trunc(Number(limit) || 0))
      const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0))

      const refs = this.mgr.findMessageTablesForSession(sessionId)
      if (refs.length === 0) {
        return { success: true, rows: [] }
      }

      if (refs.length === 1) {
        const ref = refs[0]
        const db = this.mgr.getDb(ref.dbPath, false)
        const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, db))
        const localTypeCol = findColumn(colMap, 'local_type')
        if (!localTypeCol) return { success: true, rows: [] }

        const orderSql = buildOrderByClause(colMap, ascending)
        let sql = `SELECT * FROM ${quoteIdent(ref.tableName)} WHERE ${quoteIdent(localTypeCol)} = ? ${orderSql}`
        const params: unknown[] = [targetType]
        if (safeLimit > 0) {
          sql += ' LIMIT ? OFFSET ?'
          params.push(toSqlIntParam(safeLimit), toSqlIntParam(safeOffset))
        } else if (safeOffset > 0) {
          sql += ' LIMIT -1 OFFSET ?'
          params.push(toSqlIntParam(safeOffset))
        }

        const rawRows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>
        const rows = rawRows.map((r) => this.normalizeMessageRow(r, ref.dbPath, ref.tableName, sessionId))
        return { success: true, rows }
      }

      const perShardLimit = safeLimit > 0 ? safeOffset + safeLimit : 0
      const collected: Array<Record<string, any>> = []

      for (const ref of refs) {
        const db = this.mgr.getDb(ref.dbPath, false)
        const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, db))
        const localTypeCol = findColumn(colMap, 'local_type')
        if (!localTypeCol) continue

        const orderSql = buildOrderByClause(colMap, ascending)
        let sql = `SELECT * FROM ${quoteIdent(ref.tableName)} WHERE ${quoteIdent(localTypeCol)} = ? ${orderSql}`
        const params: unknown[] = [targetType]
        if (perShardLimit > 0) {
          sql += ' LIMIT ?'
          params.push(toSqlIntParam(perShardLimit))
        }

        const rawRows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>
        for (const r of rawRows) {
          collected.push(this.normalizeMessageRow(r, ref.dbPath, ref.tableName, sessionId))
        }
      }

      collected.sort((a, b) => compareMessageRows(a, b, ascending))

      const seen = new Set<string>()
      const deduped: Array<Record<string, any>> = []
      for (const row of collected) {
        const key = getMessageDedupeKey(row)
        if (seen.has(key)) continue
        seen.add(key)
        deduped.push(row)
      }

      const sliced =
        safeLimit > 0 ? deduped.slice(safeOffset, safeOffset + safeLimit) : deduped.slice(safeOffset)
      return { success: true, rows: sliced }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  searchMessages(
    keyword: string,
    sessionId?: string,
    limit: number = DEFAULT_SEARCH_LIMIT,
    offset: number = 0,
    beginTimestamp: number = 0,
    endTimestamp: number = 0
  ): { success: boolean; messages?: any[]; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const kw = String(keyword || '').trim()
      if (!kw) {
        return { success: true, messages: [] }
      }
      const kwLower = kw.toLowerCase()
      const likePattern = `%${escapeSqlLikePattern(kwLower)}%`
      const safeLimit =
        limit === undefined || limit === null ? DEFAULT_SEARCH_LIMIT : Math.max(0, Math.trunc(Number(limit) || 0))
      const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0))
      if (safeLimit === 0) {
        return { success: true, messages: [] }
      }

      const beginTs = normalizeTimestampSec(beginTimestamp || 0)
      const endTs = normalizeTimestampSec(endTimestamp || 0)
      const maxNeededPerShard = safeOffset + safeLimit

      const targets: Array<{ ref: MessageTableRef; sessionId?: string }> = []
      const cleanSessionId = String(sessionId || '').trim()

      if (cleanSessionId) {
        for (const ref of this.mgr.findMessageTablesForSession(cleanSessionId)) {
          targets.push({ ref, sessionId: cleanSessionId })
        }
      } else {
        const hashToSession = this.buildSessionTableHashMap()
        const msgDbs = this.mgr.listMessageDbPaths()
        for (const dbPath of msgDbs) {
          try {
            const db = this.mgr.getDb(dbPath, false)
            const tables = this.mgr.listTableNames(db)
            for (const tableName of tables) {
              if (!/^Msg_/i.test(tableName)) continue
              const lower = tableName.toLowerCase()
              const mappedSid =
                hashToSession.get(lower) || hashToSession.get(lower.slice(0, 20)) || undefined
              targets.push({ ref: { dbPath, tableName }, sessionId: mappedSid })
            }
          } catch {
            // 跳过不可读分片
          }
        }
      }

      const collected: Array<Record<string, any>> = []

      for (const target of targets) {
        const { ref, sessionId: sid } = target
        const db = this.mgr.getDb(ref.dbPath, false)
        const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, db))
        const msgCol = findColumn(colMap, 'message_content')
        const compCol = findColumn(colMap, 'compress_content')
        if (!msgCol && !compCol) continue

        const createCol = findColumn(colMap, 'create_time')
        const whereParts: string[] = []
        const params: unknown[] = []

        if (createCol && beginTs > 0) {
          whereParts.push(`${quoteIdent(createCol)} >= ?`)
          params.push(toSqlIntParam(beginTs))
        }
        if (createCol && endTs > 0) {
          whereParts.push(`${quoteIdent(createCol)} <= ?`)
          params.push(toSqlIntParam(endTs))
        }

        const contentFilters: string[] = []
        if (msgCol) {
          contentFilters.push(
            `LOWER(COALESCE(CAST(${quoteIdent(msgCol)} AS TEXT), '')) LIKE ? ESCAPE '\\'`
          )
          params.push(likePattern)
          contentFilters.push(`typeof(${quoteIdent(msgCol)}) = 'blob'`)
        }
        if (compCol) {
          contentFilters.push(
            `(${quoteIdent(compCol)} IS NOT NULL AND length(${quoteIdent(compCol)}) > 0)`
          )
        }
        if (contentFilters.length > 0) {
          whereParts.push(`(${contentFilters.join(' OR ')})`)
        }

        const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : ''
        const orderSql = buildOrderByClause(colMap, false)
        const sql = `SELECT * FROM ${quoteIdent(ref.tableName)} ${whereSql} ${orderSql}`

        const stmt = db.prepare(sql)
        const iter = stmt.iterate(...params) as IterableIterator<Record<string, unknown>>
        let shardMatchCount = 0

        try {
          for (const rawRow of iter) {
            const normalized = this.normalizeMessageRow(rawRow, ref.dbPath, ref.tableName, sid)
            const msgText =
              typeof normalized.message_content === 'string'
                ? normalized.message_content.toLowerCase()
                : ''
            const compText =
              typeof normalized.compress_content === 'string'
                ? normalized.compress_content.toLowerCase()
                : ''

            if (!msgText.includes(kwLower) && !compText.includes(kwLower)) {
              continue
            }

            collected.push(normalized)
            shardMatchCount += 1
            if (shardMatchCount >= maxNeededPerShard) {
              break
            }
          }
        } finally {
          iter.return?.()
        }
      }

      collected.sort((a, b) => compareMessageRows(a, b, false))

      const seen = new Set<string>()
      const deduped: Array<Record<string, any>> = []
      for (const row of collected) {
        const key = getMessageDedupeKey(row)
        if (seen.has(key)) continue
        seen.add(key)
        deduped.push(row)
      }

      return { success: true, messages: deduped.slice(safeOffset, safeOffset + safeLimit) }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // ==================== Message Cursors ====================

  openMessageCursor(
    sessionId: string,
    batchSize: number,
    ascending: boolean,
    beginTimestamp: number,
    endTimestamp: number
  ): { success: boolean; cursor?: number; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const safeBatchSize = Math.max(1, Math.trunc(Number(batchSize) || DEFAULT_CURSOR_BATCH_SIZE))
      const beginTs = normalizeTimestampSec(beginTimestamp || 0)
      const endTs = normalizeTimestampSec(endTimestamp || 0)
      const refs = this.mgr.findMessageTablesForSession(sessionId)

      const shards: CursorShardState[] = []
      for (const ref of refs) {
        const db = this.mgr.getDb(ref.dbPath, false)
        const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, db))
        const useKeyset = Boolean(
          findColumn(colMap, 'create_time') &&
            findColumn(colMap, 'sort_seq') &&
            findColumn(colMap, 'local_id')
        )
        shards.push({
          ref,
          colMap,
          orderSql: buildOrderByClause(colMap, ascending),
          useKeyset,
          lastKey: null,
          offset: 0,
          buffer: [],
          bufferIdx: 0,
          exhausted: false
        })
      }

      const cursorId = this.nextCursorId++
      this.cursors.set(cursorId, {
        id: cursorId,
        sessionId,
        batchSize: safeBatchSize,
        ascending: Boolean(ascending),
        beginTs,
        endTs,
        shards,
        seenKeys: new Set<string>()
      })

      return { success: true, cursor: cursorId }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private refillCursorShard(cursorState: MessageCursorState, shard: CursorShardState): void {
    if (shard.exhausted) return

    const db = this.mgr.getDb(shard.ref.dbPath, false)
    const createCol = findColumn(shard.colMap, 'create_time')
    const sortCol = findColumn(shard.colMap, 'sort_seq')
    const localCol = findColumn(shard.colMap, 'local_id')

    const whereParts: string[] = []
    const params: unknown[] = []

    if (createCol && cursorState.beginTs > 0) {
      whereParts.push(`${quoteIdent(createCol)} >= ?`)
      params.push(toSqlIntParam(cursorState.beginTs))
    }
    if (createCol && cursorState.endTs > 0) {
      whereParts.push(`${quoteIdent(createCol)} <= ?`)
      params.push(toSqlIntParam(cursorState.endTs))
    }

    const fetchProbeLimit = cursorState.batchSize + 1
    let useOffsetFallback = !shard.useKeyset

    if (shard.useKeyset && shard.lastKey && createCol && sortCol && localCol) {
      const c = quoteIdent(createCol)
      const s = quoteIdent(sortCol)
      const l = quoteIdent(localCol)
      const lc = toSqlIntParam(shard.lastKey.createTime)
      const ls = toSqlIntParam(shard.lastKey.sortSeq)
      const ll = toSqlIntParam(shard.lastKey.localId)
      const op = cursorState.ascending ? '>' : '<'
      const boundOp = cursorState.ascending ? '>=' : '<='

      whereParts.push(
        `(${c} ${boundOp} ? AND (${c} ${op} ? OR (${c} = ? AND (${s} ${op} ? OR (${s} = ? AND ${l} ${op} ?)))))`
      )
      params.push(lc, lc, lc, ls, ls, ll)
    }

    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : ''
    let sql = `SELECT * FROM ${quoteIdent(shard.ref.tableName)} ${whereSql} ${shard.orderSql} LIMIT ?`
    params.push(toSqlIntParam(fetchProbeLimit))

    if (useOffsetFallback && shard.offset > 0) {
      sql += ' OFFSET ?'
      params.push(toSqlIntParam(shard.offset))
    }

    const rawRows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>
    const hasMoreInShard = rawRows.length > cursorState.batchSize
    const effectiveRows = hasMoreInShard ? rawRows.slice(0, cursorState.batchSize) : rawRows

    shard.exhausted = !hasMoreInShard
    shard.bufferIdx = 0
    shard.buffer = effectiveRows.map((r) =>
      this.normalizeMessageRow(r, shard.ref.dbPath, shard.ref.tableName, cursorState.sessionId)
    )
    shard.offset += shard.buffer.length

    if (shard.buffer.length > 0 && shard.useKeyset) {
      const tail = shard.buffer[shard.buffer.length - 1]
      const ct = toNumberSafe(tail.create_time, NaN)
      const sq = toNumberSafe(tail.sort_seq, NaN)
      const lid = toNumberSafe(tail.local_id, NaN)
      if (Number.isFinite(ct) && Number.isFinite(sq) && Number.isFinite(lid)) {
        shard.lastKey = { createTime: ct, sortSeq: sq, localId: lid }
      } else {
        shard.useKeyset = false
      }
    }
  }

  fetchMessageBatch(cursor: number): { success: boolean; rows?: any[]; hasMore?: boolean; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const state = this.cursors.get(cursor)
    if (!state) {
      return { success: false, error: `无效的消息游标: ${cursor}` }
    }

    try {
      const rows: Array<Record<string, any>> = []

      while (rows.length < state.batchSize) {
        let bestShard: CursorShardState | null = null
        let bestRow: Record<string, any> | null = null

        for (const shard of state.shards) {
          if (shard.bufferIdx >= shard.buffer.length && !shard.exhausted) {
            this.refillCursorShard(state, shard)
          }
          if (shard.bufferIdx >= shard.buffer.length) continue

          const candidate = shard.buffer[shard.bufferIdx]
          if (!bestRow || compareMessageRows(candidate, bestRow, state.ascending) < 0) {
            bestRow = candidate
            bestShard = shard
          }
        }

        if (!bestShard || !bestRow) {
          break
        }

        bestShard.bufferIdx += 1
        const dedupeKey = getMessageDedupeKey(bestRow)
        if (state.seenKeys.has(dedupeKey)) {
          continue
        }
        state.seenKeys.add(dedupeKey)
        rows.push(bestRow)
      }

      // 确保对耗尽边界的精确判断
      for (const shard of state.shards) {
        if (shard.bufferIdx >= shard.buffer.length && !shard.exhausted) {
          this.refillCursorShard(state, shard)
        }
      }

      const hasMore = state.shards.some((s) => s.bufferIdx < s.buffer.length || !s.exhausted)
      return { success: true, rows, hasMore }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  closeMessageCursor(cursor: number): { success: boolean; error?: string } {
    if (!this.cursors.has(cursor)) {
      return { success: true }
    }
    this.cursors.delete(cursor)
    return { success: true }
  }

  closeAllCursors(): void {
    this.cursors.clear()
  }

  // ==================== Media Stream Scanner ====================

  scanMediaStream(
    sessionIds: string[],
    mediaTypeCode: 0 | 1 | 2,
    beginTimestamp: number,
    endTimestamp: number,
    limit: number,
    offset: number
  ): { success: boolean; rows?: any[]; hasMore?: boolean; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const safeLimit = Math.max(0, Math.trunc(Number(limit) || 0))
      const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0))
      if (safeLimit === 0) {
        return { success: true, rows: [], hasMore: false }
      }

      const beginTs = normalizeTimestampSec(beginTimestamp || 0)
      const endTs = normalizeTimestampSec(endTimestamp || 0)
      const uniqueSessionIds = Array.from(
        new Set((sessionIds || []).map((s) => String(s || '').trim()).filter(Boolean))
      )
      if (uniqueSessionIds.length === 0) {
        return { success: true, rows: [], hasMore: false }
      }

      const perShardLimit = safeOffset + safeLimit + 1
      const collected: Array<Record<string, any>> = []

      for (const sid of uniqueSessionIds) {
        const refs = this.mgr.findMessageTablesForSession(sid)
        for (const ref of refs) {
          const db = this.mgr.getDb(ref.dbPath, false)
          const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, db))
          const localTypeCol = findColumn(colMap, 'local_type')
          if (!localTypeCol) continue

          const createCol = findColumn(colMap, 'create_time')
          const whereParts: string[] = []
          const params: unknown[] = []

          if (mediaTypeCode === 1) {
            whereParts.push(`${quoteIdent(localTypeCol)} = 3`)
          } else if (mediaTypeCode === 2) {
            whereParts.push(`${quoteIdent(localTypeCol)} = 43`)
          } else {
            whereParts.push(`${quoteIdent(localTypeCol)} IN (3, 43)`)
          }

          if (createCol && beginTs > 0) {
            whereParts.push(`${quoteIdent(createCol)} >= ?`)
            params.push(toSqlIntParam(beginTs))
          }
          if (createCol && endTs > 0) {
            whereParts.push(`${quoteIdent(createCol)} <= ?`)
            params.push(toSqlIntParam(endTs))
          }

          const orderSql = buildOrderByClause(colMap, false)
          const sql = `SELECT * FROM ${quoteIdent(ref.tableName)} WHERE ${whereParts.join(' AND ')} ${orderSql} LIMIT ?`
          params.push(toSqlIntParam(perShardLimit))

          const rawRows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>
          for (const raw of rawRows) {
            const normalized = this.normalizeMessageRow(raw, ref.dbPath, ref.tableName, sid)
            normalized.session_id = sid
            collected.push(normalized)
          }
        }
      }

      collected.sort((a, b) => compareMessageRows(a, b, false))

      const seen = new Set<string>()
      const deduped: Array<Record<string, any>> = []
      for (const row of collected) {
        const key = `${String(row.session_id || '')}|${getMessageDedupeKey(row)}`
        if (seen.has(key)) continue
        seen.add(key)
        deduped.push(row)
      }

      const rows = deduped.slice(safeOffset, safeOffset + safeLimit)
      const hasMore = deduped.length > safeOffset + safeLimit
      return { success: true, rows, hasMore }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // ==================== Table Metadata & Write Ops ====================

  getMessageTables(sessionId: string): { success: boolean; tables?: MessageTableInfo[]; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const refs = this.mgr.findMessageTablesForSession(sessionId)
      const tables: MessageTableInfo[] = refs.map((r) => ({
        db_path: r.dbPath,
        table_name: r.tableName
      }))
      return { success: true, tables }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  getMessageDates(sessionId: string): { success: boolean; dates?: string[]; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const refs = this.mgr.findMessageTablesForSession(sessionId)
      const dateSet = new Set<string>()

      for (const ref of refs) {
        const db = this.mgr.getDb(ref.dbPath, false)
        const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, db))
        const timeCol = findColumn(colMap, 'create_time', 'timestamp', 'createTime', 'msg_time', 'time')
        if (!timeCol) continue

        const qCol = quoteIdent(timeCol)
        const rows = db
          .prepare(
            `SELECT DISTINCT date(CASE WHEN ${qCol} > 1000000000000 THEN ${qCol} / 1000 ELSE ${qCol} END, 'unixepoch', 'localtime') AS ymd FROM ${quoteIdent(ref.tableName)} WHERE ${qCol} > 0`
          )
          .all() as Array<{ ymd: unknown }>

        for (const r of rows) {
          const ymd = String(r.ymd || '').trim()
          if (/^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
            dateSet.add(ymd)
          }
        }
      }

      const dates = Array.from(dateSet).sort()
      return { success: true, dates }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  getMessageTableStats(sessionId: string): { success: boolean; tables?: MessageTableStatsInfo[]; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const refs = this.mgr.findMessageTablesForSession(sessionId)
      const tables: MessageTableStatsInfo[] = []

      for (const ref of refs) {
        const db = this.mgr.getDb(ref.dbPath, false)
        const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, db))
        const timeCol = findColumn(colMap, 'create_time', 'timestamp', 'createTime', 'msg_time', 'time')

        if (timeCol) {
          const qCol = quoteIdent(timeCol)
          const statRow = db
            .prepare(
              `SELECT COUNT(1) AS cnt, MIN(CASE WHEN ${qCol} > 0 THEN ${qCol} END) AS min_ts, MAX(CASE WHEN ${qCol} > 0 THEN ${qCol} END) AS max_ts FROM ${quoteIdent(ref.tableName)}`
            )
            .get() as { cnt?: number | bigint; min_ts?: number | bigint | null; max_ts?: number | bigint | null } | undefined

          tables.push({
            db_path: ref.dbPath,
            table_name: ref.tableName,
            count: toNumberSafe(statRow?.cnt, 0),
            first_timestamp: normalizeTimestampSec(toNumberSafe(statRow?.min_ts, 0)),
            last_timestamp: normalizeTimestampSec(toNumberSafe(statRow?.max_ts, 0))
          })
        } else {
          const statRow = db
            .prepare(`SELECT COUNT(1) AS cnt FROM ${quoteIdent(ref.tableName)}`)
            .get() as { cnt?: number | bigint } | undefined

          tables.push({
            db_path: ref.dbPath,
            table_name: ref.tableName,
            count: toNumberSafe(statRow?.cnt, 0),
            first_timestamp: 0,
            last_timestamp: 0
          })
        }
      }

      return { success: true, tables }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  getMessageMeta(
    dbPath: string,
    tableName: string,
    limit: number,
    offset: number
  ): { success: boolean; rows?: any[]; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const resolvedPath = this.mgr.resolveDbPathByKind('message', dbPath) || dbPath
      if (!resolvedPath) {
        return { success: false, error: '无效的数据库路径' }
      }

      const db = this.mgr.getDb(resolvedPath, false)
      const actualTable = this.resolveExistingTableName(db, tableName)
      if (!actualTable) {
        return { success: false, error: `表不存在: ${tableName}` }
      }

      const safeLimit = Math.max(0, Math.trunc(Number(limit) || 0))
      const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0))
      if (safeLimit === 0) {
        return { success: true, rows: [] }
      }

      const colMap = buildColumnMap(this.mgr.getTableColumns(resolvedPath, actualTable, db))
      const orderSql = buildOrderByClause(colMap, false)
      const rawRows = db
        .prepare(`SELECT * FROM ${quoteIdent(actualTable)} ${orderSql} LIMIT ? OFFSET ?`)
        .all(toSqlIntParam(safeLimit), toSqlIntParam(safeOffset)) as Array<Record<string, unknown>>

      const rows = rawRows.map((r) => this.normalizeMessageRow(r, resolvedPath, actualTable))
      return { success: true, rows }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  getMessageTableColumns(dbPath: string, tableName: string): { success: boolean; columns?: string[]; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const resolvedPath = this.mgr.resolveDbPathByKind('message', dbPath) || dbPath
      if (!resolvedPath) {
        return { success: false, error: '无效的数据库路径' }
      }

      const db = this.mgr.getDb(resolvedPath, false)
      const actualTable = this.resolveExistingTableName(db, tableName)
      if (!actualTable) {
        return { success: false, error: `表不存在: ${tableName}` }
      }

      const columns = this.mgr.getTableColumns(resolvedPath, actualTable, db)
      return { success: true, columns: [...columns] }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  getMessageTableTimeRange(
    dbPath: string,
    tableName: string
  ): { success: boolean; data?: MessageTableTimeRangeInfo; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const resolvedPath = this.mgr.resolveDbPathByKind('message', dbPath) || dbPath
      if (!resolvedPath) {
        return { success: false, error: '无效的数据库路径' }
      }

      const db = this.mgr.getDb(resolvedPath, false)
      const actualTable = this.resolveExistingTableName(db, tableName)
      if (!actualTable) {
        return { success: false, error: `表不存在: ${tableName}` }
      }

      const colMap = buildColumnMap(this.mgr.getTableColumns(resolvedPath, actualTable, db))
      const timeCol = findColumn(colMap, 'create_time', 'timestamp', 'createTime', 'msg_time', 'time')
      if (!timeCol) {
        return { success: false, error: `表 ${actualTable} 缺少时间戳字段` }
      }

      const qCol = quoteIdent(timeCol)
      const row = db
        .prepare(
          `SELECT MIN(${qCol}) AS first_ts, MAX(${qCol}) AS last_ts FROM ${quoteIdent(actualTable)} WHERE ${qCol} > 0`
        )
        .get() as { first_ts?: number | bigint | null; last_ts?: number | bigint | null } | undefined

      return {
        success: true,
        data: {
          column: timeCol,
          first_ts: normalizeTimestampSec(toNumberSafe(row?.first_ts, 0)),
          last_ts: normalizeTimestampSec(toNumberSafe(row?.last_ts, 0))
        }
      }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  updateMessage(
    sessionId: string,
    localId: number,
    createTime: number,
    newContent: string
  ): { success: boolean; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const refs = this.mgr.findMessageTablesForSession(sessionId)
      if (refs.length === 0) {
        return { success: false, error: '未找到会话对应的消息表' }
      }

      const targetLocalId = toSqlIntParam(Number(localId))
      const hasCreateTime = Number.isFinite(Number(createTime)) && Number(createTime) > 0
      const targetCreateTime = toSqlIntParam(Number(createTime || 0))

      for (const ref of refs) {
        const roDb = this.mgr.getDb(ref.dbPath, false)
        const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, roDb))
        const localIdCol = findColumn(colMap, 'local_id')
        const createTimeCol = findColumn(colMap, 'create_time')
        const msgContentCol = findColumn(colMap, 'message_content')
        const compContentCol = findColumn(colMap, 'compress_content')
        if (!localIdCol || !msgContentCol) continue

        const whereParts = [`${quoteIdent(localIdCol)} = ?`]
        const whereParams: unknown[] = [targetLocalId]
        if (hasCreateTime && createTimeCol) {
          whereParts.push(`${quoteIdent(createTimeCol)} = ?`)
          whereParams.push(targetCreateTime)
        }
        const whereSql = whereParts.join(' AND ')

        const exists = roDb
          .prepare(`SELECT 1 AS hit FROM ${quoteIdent(ref.tableName)} WHERE ${whereSql} LIMIT 1`)
          .get(...whereParams)
        if (!exists) continue

        const rwDb = this.mgr.getDb(ref.dbPath, true)
        try {
          const setParts = [`${quoteIdent(msgContentCol)} = ?`]
          if (compContentCol) {
            setParts.push(`${quoteIdent(compContentCol)} = NULL`)
          }
          const info = rwDb
            .prepare(`UPDATE ${quoteIdent(ref.tableName)} SET ${setParts.join(', ')} WHERE ${whereSql}`)
            .run(String(newContent ?? ''), ...whereParams)
          if (info.changes > 0) {
            return { success: true }
          }
        } finally {
          this.mgr.releaseDb(ref.dbPath, true)
        }
      }

      return { success: false, error: '未找到匹配的消息记录' }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  deleteMessage(
    sessionId: string,
    localId: number,
    createTime: number,
    dbPathHint?: string
  ): { success: boolean; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    try {
      const refs = [...this.mgr.findMessageTablesForSession(sessionId)]
      if (refs.length === 0) {
        return { success: false, error: '未找到会话对应的消息表' }
      }

      const hintLower = String(dbPathHint || '').trim().toLowerCase()
      if (hintLower) {
        refs.sort((a, b) => {
          const aMatch = a.dbPath.toLowerCase() === hintLower ? 0 : 1
          const bMatch = b.dbPath.toLowerCase() === hintLower ? 0 : 1
          return aMatch - bMatch
        })
      }

      const targetLocalId = toSqlIntParam(Number(localId))
      const hasCreateTime = Number.isFinite(Number(createTime)) && Number(createTime) > 0
      const targetCreateTime = toSqlIntParam(Number(createTime || 0))

      for (const ref of refs) {
        const roDb = this.mgr.getDb(ref.dbPath, false)
        const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, roDb))
        const localIdCol = findColumn(colMap, 'local_id')
        const createTimeCol = findColumn(colMap, 'create_time')
        if (!localIdCol) continue

        const whereParts = [`${quoteIdent(localIdCol)} = ?`]
        const whereParams: unknown[] = [targetLocalId]
        if (hasCreateTime && createTimeCol) {
          whereParts.push(`${quoteIdent(createTimeCol)} = ?`)
          whereParams.push(targetCreateTime)
        }
        const whereSql = whereParts.join(' AND ')

        const exists = roDb
          .prepare(`SELECT 1 AS hit FROM ${quoteIdent(ref.tableName)} WHERE ${whereSql} LIMIT 1`)
          .get(...whereParams)
        if (!exists) continue

        const rwDb = this.mgr.getDb(ref.dbPath, true)
        try {
          const info = rwDb
            .prepare(`DELETE FROM ${quoteIdent(ref.tableName)} WHERE ${whereSql}`)
            .run(...whereParams)
          if (info.changes > 0) {
            return { success: true }
          }
        } finally {
          this.mgr.releaseDb(ref.dbPath, true)
        }
      }

      return { success: false, error: '未找到匹配的消息记录' }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // ==================== Anti-Revoke Triggers ====================

  private getTriggerName(tableName: string): string {
    return `${ANTI_REVOKE_TRIGGER_PREFIX}${tableName}`
  }

  private isTriggerPresent(db: SqliteDatabase, triggerName: string): boolean {
    const hit = db
      .prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='trigger' AND name=? LIMIT 1")
      .get(triggerName)
    return Boolean(hit)
  }

  installMessageAntiRevokeTrigger(sessionId: string): { success: boolean; alreadyInstalled?: boolean; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const normalizedSessionId = String(sessionId || '').trim()
    if (!normalizedSessionId) {
      return { success: false, error: 'sessionId 不能为空' }
    }

    try {
      const refs = this.mgr.findMessageTablesForSession(normalizedSessionId)
      if (refs.length === 0) {
        return { success: false, error: '未找到会话对应的消息表' }
      }

      const missingRefs: MessageTableRef[] = []
      for (const ref of refs) {
        const roDb = this.mgr.getDb(ref.dbPath, false)
        const triggerName = this.getTriggerName(ref.tableName)
        if (!this.isTriggerPresent(roDb, triggerName)) {
          missingRefs.push(ref)
        }
      }

      if (missingRefs.length === 0) {
        return { success: true, alreadyInstalled: true }
      }

      for (const ref of missingRefs) {
        const roDb = this.mgr.getDb(ref.dbPath, false)
        const colMap = buildColumnMap(this.mgr.getTableColumns(ref.dbPath, ref.tableName, roDb))
        const localTypeCol = findColumn(colMap, 'local_type')
        if (!localTypeCol) {
          return { success: false, error: `表 ${ref.tableName} 缺少 local_type 字段` }
        }

        const triggerName = this.getTriggerName(ref.tableName)
        const qTrigger = quoteIdent(triggerName)
        const qTable = quoteIdent(ref.tableName)
        const qType = quoteIdent(localTypeCol)

        const rwDb = this.mgr.getDb(ref.dbPath, true)
        try {
          rwDb.exec(
            `CREATE TRIGGER IF NOT EXISTS ${qTrigger} BEFORE UPDATE ON ${qTable} ` +
              `WHEN (NEW.${qType} = ${REVOKE_TYPE_SYSTEM} OR NEW.${qType} = ${REVOKE_TYPE_EXTENDED}) ` +
              `AND OLD.${qType} != NEW.${qType} ` +
              `BEGIN SELECT RAISE(IGNORE); END;`
          )
        } finally {
          this.mgr.releaseDb(ref.dbPath, true)
        }
      }

      return { success: true, alreadyInstalled: false }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  uninstallMessageAntiRevokeTrigger(sessionId: string): { success: boolean; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const normalizedSessionId = String(sessionId || '').trim()
    if (!normalizedSessionId) {
      return { success: false, error: 'sessionId 不能为空' }
    }

    try {
      const refs = this.mgr.findMessageTablesForSession(normalizedSessionId)
      for (const ref of refs) {
        const triggerName = this.getTriggerName(ref.tableName)
        const roDb = this.mgr.getDb(ref.dbPath, false)
        if (!this.isTriggerPresent(roDb, triggerName)) continue

        const rwDb = this.mgr.getDb(ref.dbPath, true)
        try {
          rwDb.exec(`DROP TRIGGER IF EXISTS ${quoteIdent(triggerName)}`)
        } finally {
          this.mgr.releaseDb(ref.dbPath, true)
        }
      }

      return { success: true }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  checkMessageAntiRevokeTrigger(sessionId: string): { success: boolean; installed?: boolean; error?: string } {
    const connErr = this.ensureConnectedError()
    if (connErr) return { success: false, error: connErr }

    const normalizedSessionId = String(sessionId || '').trim()
    if (!normalizedSessionId) {
      return { success: false, error: 'sessionId 不能为空' }
    }

    try {
      const refs = this.mgr.findMessageTablesForSession(normalizedSessionId)
      if (refs.length === 0) {
        return { success: true, installed: false }
      }

      for (const ref of refs) {
        const roDb = this.mgr.getDb(ref.dbPath, false)
        const triggerName = this.getTriggerName(ref.tableName)
        if (!this.isTriggerPresent(roDb, triggerName)) {
          return { success: true, installed: false }
        }
      }

      return { success: true, installed: true }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
}
