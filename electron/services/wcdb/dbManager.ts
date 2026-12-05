/**
 * 开源 SQLCipher 4 / SQLite3MultipleCiphers 数据库连接管理与 WeChat 4.x 路径解析
 * 替代闭源 wcdb_api.dll，无过期限制、无上游依赖。
 *
 * @author Alanine-KongShuo
 */
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as SqliteDatabase } from 'better-sqlite3-multiple-ciphers'
import crypto from 'crypto'
import { existsSync, readdirSync, statSync, openSync, readSync, closeSync, watch, type FSWatcher } from 'fs'
import { join, basename } from 'path'
import * as fzstd from 'fzstd'
import { expandHomePath } from '../../utils/pathUtils'

export type CipherMode =
  | 'plaintext'
  | 'sqlcipher4_pbkdf2_raw32'
  | 'sqlcipher4_raw_with_salt'
  | 'sqlcipher4_raw'
  | 'sqlcipher4_hexkey'
  | 'sqlcipher4_passphrase'
  | 'sqlcipher3_pbkdf2_raw32'
  | 'sqlcipher3_hexkey'

export interface MessageTableRef {
  dbPath: string
  tableName: string
}

export interface DbConnectionEntry {
  db: SqliteDatabase
  dbPath: string
  writable: boolean
  lastUsedAt: number
}

const SQLITE_HEADER_MAGIC = 'SQLite format 3\0'
const ZSTD_MAGIC_BYTES = [0x28, 0xb5, 0x2f, 0xfd] as const

export function md5Hex(input: string): string {
  return crypto.createHash('md5').update(input, 'utf8').digest('hex')
}

export function quoteIdent(identifier: string): string {
  return `"${String(identifier || '').replace(/"/g, '""')}"`
}

export function escapeSqlLiteral(value: string): string {
  return String(value || '').replace(/'/g, "''")
}

export function cleanAccountDirName(dirName: string): string {
  const trimmed = String(dirName || '').trim()
  if (!trimmed) return trimmed
  if (trimmed.toLowerCase().startsWith('wxid_')) {
    const match = trimmed.match(/^(wxid_[^_]+)/i)
    if (match) return match[1]
    return trimmed
  }
  const suffixMatch = trimmed.match(/^(.+)_([a-zA-Z0-9]{4})$/)
  if (suffixMatch) return suffixMatch[1]
  return trimmed
}

export function normalizeTimestampSec(input: number): number {
  if (!input || input <= 0) return 0
  const num = Number(input)
  if (!Number.isFinite(num)) return 0
  const sec = num > 1e12 ? Math.floor(num / 1000) : Math.floor(num)
  return Math.min(Math.max(sec, 0), 2147483647)
}

export function formatDateYmd(tsSec: number): string {
  const d = new Date(tsSec * 1000)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function formatMonthYm(tsSec: number): string {
  const d = new Date(tsSec * 1000)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

export function isZstdBuffer(buf: Uint8Array): boolean {
  return (
    buf.length >= 4 &&
    buf[0] === ZSTD_MAGIC_BYTES[0] &&
    buf[1] === ZSTD_MAGIC_BYTES[1] &&
    buf[2] === ZSTD_MAGIC_BYTES[2] &&
    buf[3] === ZSTD_MAGIC_BYTES[3]
  )
}

export function decodeBlobToBytes(raw: unknown): Uint8Array | null {
  if (raw == null) return null
  if (raw instanceof Uint8Array) return raw
  if (Buffer.isBuffer(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (trimmed.length >= 8 && trimmed.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(trimmed)) {
      return Buffer.from(trimmed, 'hex')
    }
    return null
  }
  if (typeof raw === 'object' && Array.isArray((raw as any).data)) {
    return Uint8Array.from((raw as any).data)
  }
  return null
}

export function decodeZstdOrText(raw: unknown): string {
  if (raw == null) return ''
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length >= 8 && trimmed.length % 2 === 0 && /^(28b52ffd)/i.test(trimmed) && /^[0-9a-fA-F]+$/.test(trimmed)) {
      try {
        const decompressed = fzstd.decompress(Buffer.from(trimmed, 'hex'))
        return decodeUtf8Safe(decompressed)
      } catch {
        return raw
      }
    }
    return raw
  }
  const bytes = decodeBlobToBytes(raw)
  if (!bytes || bytes.length === 0) return ''
  if (isZstdBuffer(bytes)) {
    try {
      const decompressed = fzstd.decompress(bytes)
      return decodeUtf8Safe(decompressed)
    } catch {
      return ''
    }
  }
  return decodeUtf8Safe(bytes)
}

export function decodeUtf8Safe(bytes: Uint8Array): string {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const utf8 = buf.toString('utf8')
  const replacementCount = (utf8.match(/\uFFFD/g) || []).length
  if (utf8.length > 0 && replacementCount / utf8.length > 0.2) {
    return buf.toString('latin1')
  }
  return utf8.replace(/\0+$/g, '')
}

export function isRealDbFileName(name: string): boolean {
  const lower = String(name || '').toLowerCase()
  if (!lower.endsWith('.db')) return false
  if (lower.endsWith('.db-shm') || lower.endsWith('.db-wal') || lower.endsWith('.db-journal')) {
    return false
  }
  return true
}

function naturalFileSort(a: string, b: string): number {
  return basename(a).localeCompare(basename(b), undefined, { numeric: true, sensitivity: 'base' })
}

export function readFileHeader16(filePath: string): Buffer | null {
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(16)
    const bytesRead = readSync(fd, buf, 0, 16, 0)
    return bytesRead === 16 ? buf : null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { }
    }
  }
}

export function normalizeSqlValue(key: string, val: unknown): unknown {
  if (val === null || val === undefined) return val
  if (typeof val === 'bigint') {
    if (key === 'server_id' || val > BigInt(Number.MAX_SAFE_INTEGER) || val < BigInt(Number.MIN_SAFE_INTEGER)) {
      return val.toString()
    }
    return Number(val)
  }
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return Buffer.from(val)
  }
  return val
}

export function normalizeExecRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === 'bigint') {
      out[k] = v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER) || k === 'server_id'
        ? v.toString()
        : Number(v)
    } else if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
      out[k] = Buffer.from(v).toString('hex')
    } else {
      out[k] = v
    }
  }
  return out
}

export class WcdbDbManager {
  private accountDir = ''
  private dbStoragePath = ''
  private hexKey = ''
  private myWxid = ''
  private connected = false

  private preferredMode: CipherMode | null = null
  private pbkdf2Sha512Cache = new Map<string, string>()
  private pbkdf2Sha1Cache = new Map<string, string>()
  private pool = new Map<string, DbConnectionEntry>()
  private tableColumnsCache = new Map<string, string[]>()
  private name2IdCache = new Map<string, { idToUser: Map<number, string>; userToId: Map<string, number> }>()
  private messageTableIndexCache: { builtAt: number; dbs: string[]; tableMap: Map<string, MessageTableRef[]> } | null = null

  private watcher: FSWatcher | null = null
  private watchDebounceTimer: ReturnType<typeof setTimeout> | null = null
  private watchPendingFiles = new Set<string>()
  private logs: string[] = []
  private readonly maxLogs = 500
  private readonly maxPoolSize = 48
  private readonly idleTtlMs = 2 * 60 * 1000

  addLog(msg: string): void {
    const line = `[${new Date().toISOString()}] ${msg}`
    this.logs.push(line)
    if (this.logs.length > this.maxLogs) {
      this.logs.splice(0, this.logs.length - this.maxLogs)
    }
  }

  getLogs(): string[] {
    return [...this.logs]
  }

  isConnected(): boolean {
    return this.connected && Boolean(this.dbStoragePath)
  }

  getAccountDir(): string {
    return this.accountDir
  }

  getDbStoragePath(): string {
    return this.dbStoragePath
  }

  getHexKey(): string {
    return this.hexKey
  }

  getMyWxid(): string {
    return this.myWxid
  }

  setMyWxid(wxid: string): void {
    const cleaned = String(wxid || '').trim()
    if (cleaned) {
      this.myWxid = cleaned
    }
  }

  resolveDbStoragePath(basePath: string, wxid = ''): string | null {
    if (!basePath) return null
    const normalized = expandHomePath(basePath).replace(/[\\/]+$/, '')
    if (normalized.toLowerCase().endsWith('db_storage') && existsSync(normalized)) {
      return normalized
    }
    const direct = join(normalized, 'db_storage')
    if (existsSync(direct)) return direct

    if (wxid) {
      const viaWxid = join(normalized, wxid, 'db_storage')
      if (existsSync(viaWxid)) return viaWxid
      try {
        const entries = readdirSync(normalized)
        const lowerWxid = wxid.toLowerCase()
        for (const entry of entries) {
          const entryPath = join(normalized, entry)
          try {
            if (!statSync(entryPath).isDirectory()) continue
          } catch {
            continue
          }
          const lower = entry.toLowerCase()
          if (lower === lowerWxid || lower.startsWith(`${lowerWxid}_`)) {
            const candidate = join(entryPath, 'db_storage')
            if (existsSync(candidate)) return candidate
          }
        }
      } catch { }
    }

    try {
      let parent = normalized
      for (let i = 0; i < 2; i++) {
        const up = join(parent, '..')
        if (up === parent) break
        parent = up
        const upCandidate = join(parent, 'db_storage')
        if (existsSync(upCandidate)) return upCandidate
        if (wxid) {
          const upWxid = join(parent, wxid, 'db_storage')
          if (existsSync(upWxid)) return upWxid
        }
      }
    } catch { }

    return this.findDbStorageRecursive(normalized, 3)
  }

  private findDbStorageRecursive(dir: string, maxDepth: number): string | null {
    if (maxDepth <= 0) return null
    try {
      const entries = readdirSync(dir)
      for (const entry of entries) {
        if (entry.toLowerCase() === 'db_storage') {
          const candidate = join(dir, entry)
          try {
            if (statSync(candidate).isDirectory()) return candidate
          } catch { }
        }
      }
      for (const entry of entries) {
        const entryPath = join(dir, entry)
        try {
          if (statSync(entryPath).isDirectory()) {
            const found = this.findDbStorageRecursive(entryPath, maxDepth - 1)
            if (found) return found
          }
        } catch { }
      }
    } catch { }
    return null
  }

  findSessionDbIn(dir: string, depth = 0): string | null {
    if (!dir || depth > 5 || !existsSync(dir)) return null
    try {
      const entries = readdirSync(dir)
      for (const entry of entries) {
        if (entry.toLowerCase() === 'session.db') {
          const full = join(dir, entry)
          try {
            if (statSync(full).isFile()) return full
          } catch { }
        }
      }
      for (const entry of entries) {
        const full = join(dir, entry)
        try {
          if (statSync(full).isDirectory()) {
            const found = this.findSessionDbIn(full, depth + 1)
            if (found) return found
          }
        } catch { }
      }
    } catch { }
    return null
  }

  private derivePbkdf2Hex(hexKey: string, saltHex: string, iterations: number, digest: 'sha512' | 'sha1'): string {
    const cache = digest === 'sha512' ? this.pbkdf2Sha512Cache : this.pbkdf2Sha1Cache
    const cacheKey = `${hexKey.toLowerCase()}|${saltHex.toLowerCase()}|${iterations}`
    const cached = cache.get(cacheKey)
    if (cached) return cached
    const keyBuf = Buffer.from(hexKey, 'hex')
    const saltBuf = Buffer.from(saltHex, 'hex')
    const derived = crypto.pbkdf2Sync(keyBuf, saltBuf, iterations, 32, digest).toString('hex')
    cache.set(cacheKey, derived)
    return derived
  }

  private applyCipherMode(db: SqliteDatabase, mode: CipherMode, hexKey: string, saltHex: string | null): void {
    if (mode === 'plaintext') return
    const cleanKey = String(hexKey || '').trim().replace(/^0x/i, '')

    if (mode === 'sqlcipher4_pbkdf2_raw32') {
      if (!saltHex || !/^[0-9a-fA-F]{64}$/.test(cleanKey)) {
        throw new Error('requires 64-hex key and 16-byte salt')
      }
      const derived = this.derivePbkdf2Hex(cleanKey, saltHex, 256000, 'sha512')
      db.pragma("cipher='sqlcipher'")
      db.pragma('legacy=4')
      db.pragma(`key="x'${derived}${saltHex}'"`)
      return
    }

    if (mode === 'sqlcipher4_raw_with_salt') {
      if (!saltHex || !/^[0-9a-fA-F]{64}$/.test(cleanKey)) {
        throw new Error('requires 64-hex key and 16-byte salt')
      }
      db.pragma("cipher='sqlcipher'")
      db.pragma('legacy=4')
      db.pragma(`key="x'${cleanKey}${saltHex}'"`)
      return
    }

    if (mode === 'sqlcipher4_raw') {
      if (!/^[0-9a-fA-F]{64,96}$/.test(cleanKey)) {
        throw new Error('requires 64-96 hex key')
      }
      db.pragma("cipher='sqlcipher'")
      db.pragma('legacy=4')
      db.pragma(`key="x'${cleanKey}'"`)
      return
    }

    if (mode === 'sqlcipher4_hexkey') {
      db.pragma("cipher='sqlcipher'")
      db.pragma('legacy=4')
      db.pragma(`hexkey='${escapeSqlLiteral(cleanKey)}'`)
      return
    }

    if (mode === 'sqlcipher4_passphrase') {
      db.pragma("cipher='sqlcipher'")
      db.pragma('legacy=4')
      db.pragma(`key='${escapeSqlLiteral(cleanKey)}'`)
      return
    }

    if (mode === 'sqlcipher3_pbkdf2_raw32') {
      if (!saltHex || !/^[0-9a-fA-F]{64}$/.test(cleanKey)) {
        throw new Error('requires 64-hex key and 16-byte salt')
      }
      const derived = this.derivePbkdf2Hex(cleanKey, saltHex, 64000, 'sha1')
      db.pragma("cipher='sqlcipher'")
      db.pragma('legacy=3')
      db.pragma(`key="x'${derived}${saltHex}'"`)
      return
    }

    if (mode === 'sqlcipher3_hexkey') {
      db.pragma("cipher='sqlcipher'")
      db.pragma('legacy=3')
      db.pragma(`hexkey='${escapeSqlLiteral(cleanKey)}'`)
    }
  }

  openRawDatabase(dbPath: string, hexKey: string, writable = false): SqliteDatabase {
    const header = existsSync(dbPath) ? readFileHeader16(dbPath) : null
    const isPlaintext = header !== null && header.toString('ascii') === SQLITE_HEADER_MAGIC
    const saltHex = header && !isPlaintext ? header.toString('hex') : null

    const candidateModes: CipherMode[] = isPlaintext
      ? ['plaintext']
      : [
          ...(this.preferredMode && this.preferredMode !== 'plaintext' ? [this.preferredMode] : []),
          'sqlcipher4_pbkdf2_raw32',
          'sqlcipher4_raw_with_salt',
          'sqlcipher4_raw',
          'sqlcipher4_hexkey',
          'sqlcipher4_passphrase',
          'sqlcipher3_pbkdf2_raw32',
          'sqlcipher3_hexkey',
          'plaintext'
        ]

    const uniqueModes = Array.from(new Set(candidateModes))
    let lastError: unknown = null

    for (const mode of uniqueModes) {
      let db: SqliteDatabase | null = null
      try {
        if (writable) {
          db = new Database(dbPath, { fileMustExist: false, timeout: 5000 })
        } else {
          try {
            db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 })
          } catch {
            // WAL 模式下只读打开缺少 -shm 时回退普通打开并启用 query_only
            db = new Database(dbPath, { fileMustExist: true, timeout: 5000 })
            db.pragma('query_only = ON')
          }
        }
        db.defaultSafeIntegers(true)
        db.pragma('busy_timeout = 5000')
        this.applyCipherMode(db, mode, hexKey, saltHex)
        // 验证密钥和页结构是否有效
        db.prepare('SELECT count(*) AS cnt FROM sqlite_master').get()
        if (!isPlaintext && mode !== 'plaintext') {
          this.preferredMode = mode
        }
        return db
      } catch (err) {
        lastError = err
        if (db) {
          try { db.close() } catch { }
        }
      }
    }

    throw new Error(`无法打开数据库 ${basename(dbPath)}: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
  }

  testAccount(accountDir: string, hexKey: string): { success: boolean; sessionCount?: number; error?: string; code?: number } {
    const dbStorage = this.resolveDbStoragePath(accountDir, cleanAccountDirName(basename(accountDir)))
    if (!dbStorage || !existsSync(dbStorage)) {
      return { success: false, code: -3001, error: '未找到数据库目录 (db_storage)，请确认已选择正确的微信数据目录（应包含以 wxid_ 开头的子文件夹） (错误码: -3001)' }
    }
    const sessionDb = this.findSessionDbIn(dbStorage)
    if (!sessionDb) {
      return { success: false, code: -3002, error: '未找到 session.db 文件，请确认微信已登录并且数据目录完整 (错误码: -3002)' }
    }

    let db: SqliteDatabase | null = null
    try {
      db = this.openRawDatabase(sessionDb, hexKey, false)
      let sessionCount = 0
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
      const sessionTable = tables.find((t) => /^SessionTable$/i.test(t.name)) || tables.find((t) => /session/i.test(t.name))
      if (sessionTable) {
        const row = db.prepare(`SELECT COUNT(1) AS cnt FROM ${quoteIdent(sessionTable.name)}`).get() as { cnt?: number | bigint } | undefined
        sessionCount = Number(row?.cnt || 0)
      }
      return { success: true, sessionCount }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.addLog(`testAccount failed: ${msg}`)
      return { success: false, code: -3003, error: `数据库解密失败，请检查密钥是否与当前账号匹配 (${msg})` }
    } finally {
      if (db) {
        try { db.close() } catch { }
      }
    }
  }

  openAccount(accountDir: string, hexKey: string): { success: boolean; error?: string; code?: number } {
    const rawWxid = basename(accountDir)
    const wxid = cleanAccountDirName(rawWxid)
    const dbStorage = this.resolveDbStoragePath(accountDir, wxid)
    if (!dbStorage || !existsSync(dbStorage)) {
      return { success: false, code: -3001, error: '未找到数据库目录 (db_storage)，请确认已选择正确的微信数据目录 (错误码: -3001)' }
    }
    const sessionDb = this.findSessionDbIn(dbStorage)
    if (!sessionDb) {
      return { success: false, code: -3002, error: '未找到 session.db 文件，请确认微信已登录并且数据目录完整 (错误码: -3002)' }
    }

    this.closeAllConnections()
    this.preferredMode = null
    this.tableColumnsCache.clear()
    this.name2IdCache.clear()
    this.messageTableIndexCache = null

    try {
      const db = this.openRawDatabase(sessionDb, hexKey, false)
      this.accountDir = accountDir
      this.dbStoragePath = dbStorage
      this.hexKey = hexKey
      this.myWxid = wxid
      this.connected = true
      this.putPoolEntry(sessionDb, false, db)
      this.addLog(`openAccount ok dbStorage=${dbStorage} mode=${this.preferredMode || 'plaintext'}`)
      return { success: true }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.addLog(`openAccount failed: ${msg}`)
      return { success: false, code: -3003, error: `打开数据库失败: ${msg}` }
    }
  }

  close(): void {
    this.stopWatcher()
    this.closeAllConnections()
    this.accountDir = ''
    this.dbStoragePath = ''
    this.hexKey = ''
    this.myWxid = ''
    this.connected = false
    this.preferredMode = null
    this.tableColumnsCache.clear()
    this.name2IdCache.clear()
    this.messageTableIndexCache = null
  }

  private poolKey(dbPath: string, writable: boolean): string {
    return `${writable ? 'rw' : 'ro'}|${dbPath.toLowerCase()}`
  }

  private putPoolEntry(dbPath: string, writable: boolean, db: SqliteDatabase): void {
    const key = this.poolKey(dbPath, writable)
    const existing = this.pool.get(key)
    if (existing && existing.db !== db) {
      try { existing.db.close() } catch { }
    }
    this.pool.set(key, { db, dbPath, writable, lastUsedAt: Date.now() })
    if (this.pool.size > this.maxPoolSize) {
      this.purgeIdleConnections(0, Math.floor(this.maxPoolSize * 0.75))
    }
  }

  getDb(dbPath: string, writable = false): SqliteDatabase {
    if (!this.connected) {
      throw new Error('数据库未连接')
    }
    const key = this.poolKey(dbPath, writable)
    const existing = this.pool.get(key)
    if (existing) {
      existing.lastUsedAt = Date.now()
      return existing.db
    }
    if (writable) {
      // 写操作前关闭同路径只读句柄避免 SQLite 锁竞争
      const roKey = this.poolKey(dbPath, false)
      const ro = this.pool.get(roKey)
      if (ro) {
        try { ro.db.close() } catch { }
        this.pool.delete(roKey)
      }
    }
    const db = this.openRawDatabase(dbPath, this.hexKey, writable)
    this.putPoolEntry(dbPath, writable, db)
    return db
  }

  releaseDb(dbPath: string, writable = true): void {
    const key = this.poolKey(dbPath, writable)
    const entry = this.pool.get(key)
    if (entry) {
      try { entry.db.close() } catch { }
      this.pool.delete(key)
    }
  }

  purgeIdleConnections(minIdleMs = this.idleTtlMs, targetMaxSize?: number): void {
    const now = Date.now()
    const entries = Array.from(this.pool.entries()).sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)
    for (const [key, entry] of entries) {
      const overMax = targetMaxSize !== undefined && this.pool.size > targetMaxSize
      const expired = minIdleMs > 0 && now - entry.lastUsedAt >= minIdleMs
      if (!overMax && !expired) continue
      try { entry.db.close() } catch { }
      this.pool.delete(key)
    }
  }

  private closeAllConnections(): void {
    for (const entry of this.pool.values()) {
      try { entry.db.close() } catch { }
    }
    this.pool.clear()
  }

  private findFirstExisting(candidates: string[]): string | null {
    for (const c of candidates) {
      if (c && existsSync(c)) {
        try {
          if (statSync(c).isFile()) return c
        } catch { }
      }
    }
    return null
  }

  private findDbInSubdirs(subdirNames: string[], preferredFiles: string[]): string | null {
    if (!this.dbStoragePath) return null
    for (const sub of subdirNames) {
      const dir = sub ? join(this.dbStoragePath, sub) : this.dbStoragePath
      if (!existsSync(dir)) continue
      for (const file of preferredFiles) {
        const candidate = join(dir, file)
        if (existsSync(candidate)) {
          try {
            if (statSync(candidate).isFile()) return candidate
          } catch { }
        }
      }
      try {
        const files = readdirSync(dir)
          .filter(isRealDbFileName)
          .map((f) => join(dir, f))
          .sort(naturalFileSort)
        if (files.length > 0 && sub) return files[0]
      } catch { }
    }
    return null
  }

  findSessionDbPath(): string | null {
    if (!this.dbStoragePath) return null
    return this.findFirstExisting([
      join(this.dbStoragePath, 'session', 'session.db'),
      join(this.dbStoragePath, 'session.db')
    ]) || this.findSessionDbIn(this.dbStoragePath)
  }

  findContactDbPath(): string | null {
    return this.findDbInSubdirs(
      ['contact', 'Contact', ''],
      ['contact.db', 'Contact.db']
    )
  }

  findEmoticonDbPath(): string | null {
    return this.findDbInSubdirs(
      ['emoticon', 'emotion', 'Emoticon', ''],
      ['emoticon.db', 'emotion.db']
    )
  }

  findSnsDbPath(): string | null {
    return this.findDbInSubdirs(
      ['sns', 'Sns', ''],
      ['sns.db', 'Sns.db']
    )
  }

  findHardlinkDbPath(): string | null {
    return this.findDbInSubdirs(
      ['hardlink', 'Hardlink', ''],
      ['hardlink.db', 'Hardlink.db']
    )
  }

  findHeadImageDbPath(): string | null {
    return this.findDbInSubdirs(
      ['head_image', 'HeadImage', 'headimage', ''],
      ['head_image.db', 'HeadImage.db']
    )
  }

  listMessageDbPaths(): string[] {
    if (!this.dbStoragePath) return []
    const dirs = [
      join(this.dbStoragePath, 'message'),
      join(this.dbStoragePath, 'Message'),
      this.dbStoragePath
    ]
    const seen = new Set<string>()
    const results: string[] = []

    for (const dir of dirs) {
      if (!existsSync(dir)) continue
      try {
        const entries = readdirSync(dir)
        for (const entry of entries) {
          if (!isRealDbFileName(entry)) continue
          const lower = entry.toLowerCase()
          if (!/^message(?:_\d+)?\.db$/.test(lower)) continue
          const full = join(dir, entry)
          const norm = full.toLowerCase()
          if (seen.has(norm)) continue
          seen.add(norm)
          results.push(full)
        }
      } catch { }
    }
    return results.sort(naturalFileSort)
  }

  listMediaDbPaths(): string[] {
    if (!this.dbStoragePath) return []
    const dirs = [
      join(this.dbStoragePath, 'message'),
      join(this.dbStoragePath, 'Message'),
      join(this.dbStoragePath, 'media'),
      this.dbStoragePath
    ]
    const seen = new Set<string>()
    const results: string[] = []

    for (const dir of dirs) {
      if (!existsSync(dir)) continue
      try {
        const entries = readdirSync(dir)
        for (const entry of entries) {
          if (!isRealDbFileName(entry)) continue
          const lower = entry.toLowerCase()
          if (!/^media(?:_\d+)?\.db$/.test(lower)) continue
          const full = join(dir, entry)
          const norm = full.toLowerCase()
          if (seen.has(norm)) continue
          seen.add(norm)
          results.push(full)
        }
      } catch { }
    }
    return results.sort(naturalFileSort)
  }

  resolveDbPathByKind(kind: string, explicitPath?: string | null): string | null {
    const trimmedPath = String(explicitPath || '').trim()
    if (trimmedPath && existsSync(trimmedPath)) {
      return trimmedPath
    }
    const lowerKind = String(kind || '').trim().toLowerCase()
    switch (lowerKind) {
      case 'session':
        return this.findSessionDbPath()
      case 'contact':
        return this.findContactDbPath()
      case 'emoticon':
      case 'emotion':
        return this.findEmoticonDbPath()
      case 'sns':
        return this.findSnsDbPath()
      case 'hardlink':
        return this.findHardlinkDbPath()
      case 'head_image':
      case 'headimage':
        return this.findHeadImageDbPath()
      case 'message':
        return this.listMessageDbPaths()[0] || null
      case 'media':
        return this.listMediaDbPaths()[0] || null
      default:
        return trimmedPath || null
    }
  }

  listTableNames(db: SqliteDatabase): string[] {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>
    return rows.map((r) => String(r.name))
  }

  getTableColumns(dbPath: string, tableName: string, db?: SqliteDatabase): string[] {
    const cacheKey = `${dbPath.toLowerCase()}|${tableName.toLowerCase()}`
    const cached = this.tableColumnsCache.get(cacheKey)
    if (cached) return cached
    const conn = db || this.getDb(dbPath, false)
    const rows = conn.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all() as Array<{ name: string }>
    const cols = rows.map((r) => String(r.name))
    this.tableColumnsCache.set(cacheKey, cols)
    return cols
  }

  private ensureMessageTableIndex(): Map<string, MessageTableRef[]> {
    const now = Date.now()
    if (this.messageTableIndexCache && now - this.messageTableIndexCache.builtAt < 30_000) {
      return this.messageTableIndexCache.tableMap
    }
    const dbs = this.listMessageDbPaths()
    const tableMap = new Map<string, MessageTableRef[]>()

    for (const dbPath of dbs) {
      try {
        const db = this.getDb(dbPath, false)
        const tables = this.listTableNames(db)
        for (const tableName of tables) {
          if (!/^Msg_/i.test(tableName)) continue
          const lower = tableName.toLowerCase()
          const list = tableMap.get(lower) || []
          list.push({ dbPath, tableName })
          tableMap.set(lower, list)
        }
      } catch (err) {
        this.addLog(`index message db failed ${dbPath}: ${String(err)}`)
      }
    }

    this.messageTableIndexCache = { builtAt: now, dbs, tableMap }
    return tableMap
  }

  invalidateMessageTableIndex(): void {
    this.messageTableIndexCache = null
  }

  findMessageTablesForSession(sessionId: string): MessageTableRef[] {
    const trimmed = String(sessionId || '').trim()
    if (!trimmed) return []
    const index = this.ensureMessageTableIndex()
    const hash = md5Hex(trimmed).toLowerCase()
    const exactKey = `msg_${hash}`
    const exact = index.get(exactKey)
    if (exact && exact.length > 0) return exact

    // 兼容部分版本使用前 16 位 MD5 截断表名
    const prefix16 = `msg_${hash.slice(0, 16)}`
    const matched: MessageTableRef[] = []
    for (const [key, refs] of index.entries()) {
      if (key.startsWith(prefix16)) {
        matched.push(...refs)
      }
    }
    return matched
  }

  getName2IdMaps(dbPath: string): { idToUser: Map<number, string>; userToId: Map<string, number> } {
    const cacheKey = dbPath.toLowerCase()
    const cached = this.name2IdCache.get(cacheKey)
    if (cached) return cached

    const idToUser = new Map<number, string>()
    const userToId = new Map<string, number>()

    try {
      const db = this.getDb(dbPath, false)
      const tables = this.listTableNames(db)
      const nameTable = tables.find((t) => /^Name2Id/i.test(t))
      if (nameTable) {
        const cols = this.getTableColumns(dbPath, nameTable, db)
        const userCol = cols.find((c) => /^user_?name$/i.test(c)) || cols[0]
        if (userCol) {
          const rows = db.prepare(`SELECT rowid AS rid, ${quoteIdent(userCol)} AS uname FROM ${quoteIdent(nameTable)}`).all() as Array<{ rid: number | bigint; uname: unknown }>
          for (const row of rows) {
            const rid = Number(row.rid)
            const uname = String(row.uname || '').trim()
            if (Number.isFinite(rid) && uname) {
              idToUser.set(rid, uname)
              if (!userToId.has(uname)) userToId.set(uname, rid)
            }
          }
        }
      }
    } catch { }

    const entry = { idToUser, userToId }
    this.name2IdCache.set(cacheKey, entry)
    return entry
  }

  resolveSenderUsername(dbPath: string, realSenderId: number): string {
    if (!Number.isFinite(realSenderId) || realSenderId <= 0) return ''
    const { idToUser } = this.getName2IdMaps(dbPath)
    return idToUser.get(realSenderId) || ''
  }

  getMySenderIdInDb(dbPath: string, overrideWxid?: string): number | null {
    const targetWxid = String(overrideWxid || this.myWxid || '').trim()
    if (!targetWxid) return null
    const { userToId } = this.getName2IdMaps(dbPath)
    if (userToId.has(targetWxid)) return userToId.get(targetWxid)!
    const cleaned = cleanAccountDirName(targetWxid)
    if (cleaned && userToId.has(cleaned)) return userToId.get(cleaned)!
    return null
  }

  getDbStatusSummary(): Record<string, unknown> {
    const messageDbs = this.listMessageDbPaths()
    const mediaDbs = this.listMediaDbPaths()
    return {
      engine: 'sqlite3-multiple-ciphers',
      connected: this.connected,
      cipherMode: this.preferredMode || 'plaintext',
      accountDir: this.accountDir,
      dbStoragePath: this.dbStoragePath,
      myWxid: this.myWxid,
      sessionDb: this.findSessionDbPath(),
      contactDb: this.findContactDbPath(),
      emoticonDb: this.findEmoticonDbPath(),
      snsDb: this.findSnsDbPath(),
      hardlinkDb: this.findHardlinkDbPath(),
      headImageDb: this.findHeadImageDbPath(),
      messageDbCount: messageDbs.length,
      mediaDbCount: mediaDbs.length,
      openConnections: this.pool.size
    }
  }

  startWatcher(callback: (type: string, json: string) => void): boolean {
    this.stopWatcher()
    if (!this.dbStoragePath || !existsSync(this.dbStoragePath)) {
      return false
    }
    try {
      this.watcher = watch(this.dbStoragePath, { recursive: true }, (_eventType, filename) => {
        if (!filename) return
        const str = String(filename)
        if (!/\.(db|db-wal|db-shm)$/i.test(str)) return
        this.watchPendingFiles.add(str)
        if (this.watchDebounceTimer) return
        this.watchDebounceTimer = setTimeout(() => {
          this.watchDebounceTimer = null
          const changed = Array.from(this.watchPendingFiles)
          this.watchPendingFiles.clear()
          if (changed.length === 0) return

          // 失效可能发生变化的表索引缓存
          this.invalidateMessageTableIndex()
          for (const file of changed) {
            const lower = file.toLowerCase()
            const tableHint = lower.includes('session')
              ? 'SessionTable'
              : lower.includes('contact')
                ? 'contact'
                : lower.includes('sns')
                  ? 'SnsTimeLine'
                  : 'message'
            const payload = JSON.stringify({
              action: 'update',
              file,
              table: tableHint,
              timestamp: Date.now()
            })
            try {
              callback('update', payload)
            } catch { }
          }
        }, 300)
      })
      this.watcher.on('error', () => {
        // 监控异常不影响主流程
      })
      return true
    } catch {
      return false
    }
  }

  stopWatcher(): void {
    if (this.watchDebounceTimer) {
      clearTimeout(this.watchDebounceTimer)
      this.watchDebounceTimer = null
    }
    this.watchPendingFiles.clear()
    if (this.watcher) {
      try { this.watcher.close() } catch { }
      this.watcher = null
    }
  }
}
