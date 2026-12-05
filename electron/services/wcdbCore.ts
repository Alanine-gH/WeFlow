/**
 * WeFlow 开源 WCDB 核心服务门面（基于 SQLite3MultipleCiphers / SQLCipher 4）
 * 彻底移除闭源 wcdb_api.dll / InitProtection / 上游云控依赖，无过期限制。
 *
 * @author Alanine-KongShuo
 */
import { join, dirname } from 'path'
import { existsSync, mkdirSync } from 'fs'
import { appendFile } from 'fs/promises'
import { tmpdir } from 'os'
import { WcdbDbManager } from './wcdb/dbManager'
import { WcdbMessageOps } from './wcdb/messageOps'
import { WcdbContactAndMediaOps } from './wcdb/contactAndMediaOps'
import { WcdbAnalyticsAndSnsOps } from './wcdb/analyticsAndSnsOps'
import {
  mapRawMediaRowToItem,
  type MediaStreamItem,
  type MediaStreamPageCacheEntry,
  type MediaStreamInflightEntry
} from './wcdb/mediaStream'
import { verifySystemUser } from './wcdb/windowsHello'

let lastDllInitError: string | null = null

export function getLastDllInitError(): string | null {
  return lastDllInitError
}

export class WcdbCore {
  private readonly mgr = new WcdbDbManager()
  private readonly msgOps = new WcdbMessageOps(this.mgr)
  private readonly contactOps = new WcdbContactAndMediaOps(this.mgr)
  private readonly analyticsOps = new WcdbAnalyticsAndSnsOps(this.mgr)

  private resourcesPath: string | null = null
  private userDataPath: string | null = null
  private logEnabled = false
  private monitorCallback: ((type: string, json: string) => void) | null = null
  private purgeTimer: ReturnType<typeof setInterval> | null = null

  private displayNameCache = new Map<string, { displayName: string; updatedAt: number }>()
  private readonly displayNameCacheTtlMs = 10 * 60 * 1000
  private readonly displayNameCacheMaxEntries = 20000
  private avatarUrlCache = new Map<string, { url?: string; updatedAt: number }>()
  private readonly avatarCacheTtlMs = 10 * 60 * 1000
  private imageHardlinkCache = new Map<string, { result: { success: boolean; data?: any; error?: string }; updatedAt: number }>()
  private videoHardlinkCache = new Map<string, { result: { success: boolean; data?: any; error?: string }; updatedAt: number }>()
  private readonly hardlinkCacheTtlMs = 10 * 60 * 1000
  private readonly hardlinkCacheMaxEntries = 20000

  private mediaStreamSessionCache: Array<{ sessionId: string; displayName: string; sortTimestamp: number }> | null = null
  private mediaStreamSessionCacheAt = 0
  private readonly mediaStreamSessionCacheTtlMs = 12 * 1000
  private mediaStreamPageCache = new Map<string, MediaStreamPageCacheEntry[]>()
  private mediaStreamInflight = new Map<string, MediaStreamInflightEntry[]>()
  private readonly mediaStreamPageCacheTtlMs = 30 * 1000
  private readonly mediaStreamPageCacheMaxEntries = 16

  private logFlushTimer: ReturnType<typeof setTimeout> | null = null
  private pendingLogLines: string[] = []
  private readonly maxPendingLogLines = 1200
  private readonly logFlushDelayMs = 200

  // === 基础配置与日志 ===

  setPaths(resourcesPath: string, userDataPath: string): void {
    this.resourcesPath = resourcesPath
    this.userDataPath = userDataPath
    this.writeLog(`[bootstrap] setPaths resourcesPath=${resourcesPath} userDataPath=${userDataPath}`, true)
  }

  getLastInitError(): string | null {
    return lastDllInitError
  }

  setLogEnabled(enabled: boolean): void {
    this.logEnabled = enabled
    this.writeLog(`[bootstrap] setLogEnabled=${enabled ? '1' : '0'} env.WCDB_LOG_ENABLED=${process.env.WCDB_LOG_ENABLED || ''}`, true)
  }

  private isLogEnabled(): boolean {
    if (process.env.WCDB_LOG_ENABLED === '1') return true
    return this.logEnabled
  }

  private writeLog(message: string, force = false): void {
    this.mgr.addLog(message)
    if (!force && !this.isLogEnabled()) return
    const line = `[${new Date().toISOString()}] ${message}\n`
    this.pendingLogLines.push(line)
    while (this.pendingLogLines.length > this.maxPendingLogLines) {
      this.pendingLogLines.shift()
    }
    if (this.logFlushTimer) return
    this.logFlushTimer = setTimeout(() => {
      this.logFlushTimer = null
      void this.flushPendingLogs()
    }, this.logFlushDelayMs)
  }

  private getLogFileCandidates(): string[] {
    const candidates: string[] = []
    if (this.userDataPath) candidates.push(join(this.userDataPath, 'logs', 'wcdb.log'))
    if (process.env.WCDB_LOG_DIR) candidates.push(join(process.env.WCDB_LOG_DIR, 'logs', 'wcdb.log'))
    candidates.push(join(process.cwd(), 'logs', 'wcdb.log'))
    candidates.push(join(tmpdir(), 'weflow-wcdb.log'))
    return Array.from(new Set(candidates))
  }

  private async flushPendingLogs(): Promise<void> {
    if (this.pendingLogLines.length === 0) return
    const lines = this.pendingLogLines.splice(0, this.pendingLogLines.length).join('')
    for (const filePath of this.getLogFileCandidates()) {
      try {
        const dir = dirname(filePath)
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
        await appendFile(filePath, lines, { encoding: 'utf8' })
        return
      } catch {
        // try next candidate
      }
    }
  }

  // === 文件监控 ===

  startMonitor(callback: (type: string, json: string) => void): boolean {
    this.monitorCallback = callback
    if (!this.mgr.isConnected()) {
      return true
    }
    return this.mgr.startWatcher(callback)
  }

  stopMonitor(): void {
    this.monitorCallback = null
    this.mgr.stopWatcher()
  }

  setMonitor(callback: (type: string, json: string) => void): boolean {
    return this.startMonitor(callback)
  }

  // === 连接生命周期 ===

  async initialize(): Promise<boolean> {
    lastDllInitError = null
    return true
  }

  async testConnection(accountDir: string, hexKey: string): Promise<{ success: boolean; error?: string; sessionCount?: number }> {
    if (
      this.mgr.isConnected() &&
      this.mgr.getAccountDir() === accountDir &&
      this.mgr.getHexKey() === hexKey
    ) {
      return { success: true, sessionCount: 0 }
    }
    const result = this.mgr.testAccount(accountDir, hexKey)
    if (!result.success) {
      lastDllInitError = result.error || '数据库连接测试失败'
      this.writeLog(`testConnection failed: ${lastDllInitError}`, true)
      return { success: false, error: lastDllInitError }
    }
    return { success: true, sessionCount: result.sessionCount ?? 0 }
  }

  isReady(): boolean {
    return this.mgr.isConnected()
  }

  isConnected(): boolean {
    return this.mgr.isConnected()
  }

  async open(accountDir: string, hexKey: string): Promise<boolean> {
    lastDllInitError = null
    if (
      this.mgr.isConnected() &&
      this.mgr.getAccountDir() === accountDir &&
      this.mgr.getHexKey() === hexKey
    ) {
      return true
    }

    this.msgOps.closeAllCursors()
    this.clearAllCaches()

    const result = this.mgr.openAccount(accountDir, hexKey)
    if (!result.success) {
      lastDllInitError = result.error || '打开数据库失败'
      this.writeLog(`open failed: ${lastDllInitError}`, true)
      return false
    }

    this.startPeriodicPurge()
    if (this.monitorCallback) {
      this.mgr.startWatcher(this.monitorCallback)
    }
    this.writeLog(`[open] connected status=${JSON.stringify(this.mgr.getDbStatusSummary())}`, true)
    return true
  }

  private startPeriodicPurge(): void {
    if (this.purgeTimer) return
    this.purgeTimer = setInterval(() => {
      if (this.mgr.isConnected()) {
        this.mgr.purgeIdleConnections()
      }
    }, 60 * 1000)
    this.purgeTimer.unref?.()
  }

  private stopPeriodicPurge(): void {
    if (this.purgeTimer) {
      clearInterval(this.purgeTimer)
      this.purgeTimer = null
    }
  }

  private clearAllCaches(): void {
    this.displayNameCache.clear()
    this.avatarUrlCache.clear()
    this.imageHardlinkCache.clear()
    this.videoHardlinkCache.clear()
    this.mediaStreamSessionCache = null
    this.mediaStreamSessionCacheAt = 0
    this.mediaStreamPageCache.clear()
  }

  close(): void {
    this.stopPeriodicPurge()
    this.msgOps.closeAllCursors()
    this.mgr.close()
    this.clearAllCaches()
  }

  shutdown(): void {
    this.stopMonitor()
    this.close()
  }

  // === 会话与消息 ===

  async getSessions(): Promise<{ success: boolean; sessions?: any[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    await new Promise<void>((resolve) => setImmediate(resolve))
    return this.msgOps.getSessions()
  }

  async markAllSessionsRead(): Promise<{ success: boolean; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    const res = this.msgOps.markAllSessionsRead()
    if (res.success) {
      this.mediaStreamSessionCache = null
      this.mediaStreamSessionCacheAt = 0
      this.mediaStreamPageCache.clear()
    }
    return res
  }

  async getMessages(sessionId: string, limit: number, offset: number): Promise<{ success: boolean; messages?: any[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.getMessages(sessionId, limit, offset)
  }

  async getNewMessages(sessionId: string, minTime: number, limit = 1000): Promise<{ success: boolean; messages?: any[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    const cursorRes = await this.openMessageCursor(sessionId, limit, true, minTime, 0)
    if (!cursorRes.success || cursorRes.cursor === undefined) {
      return { success: false, error: cursorRes.error || '打开游标失败' }
    }
    try {
      const batchRes = await this.fetchMessageBatch(cursorRes.cursor)
      if (!batchRes.success) {
        return { success: false, error: batchRes.error || '读取新消息失败' }
      }
      return { success: true, messages: batchRes.rows || [] }
    } finally {
      await this.closeMessageCursor(cursorRes.cursor)
    }
  }

  async getMessageCount(sessionId: string): Promise<{ success: boolean; count?: number; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.getMessageCount(sessionId)
  }

  async getMessageByServerId(sessionId: string, svrid: string): Promise<{ success: boolean; row?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.getMessageByServerId(sessionId, svrid)
  }

  async getMessageById(sessionId: string, localId: number): Promise<{ success: boolean; message?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.getMessageById(sessionId, localId)
  }

  async getMessageCounts(sessionIds: string[]): Promise<{ success: boolean; counts?: Record<string, number>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.getMessageCounts(sessionIds)
  }

  async getSessionMessageCounts(sessionIds: string[]): Promise<{ success: boolean; counts?: Record<string, number>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.getSessionMessageCounts(sessionIds)
  }

  async getMessagesByType(
    sessionId: string,
    localType: number,
    ascending = false,
    limit = 0,
    offset = 0
  ): Promise<{ success: boolean; rows?: any[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.getMessagesByType(sessionId, localType, ascending, limit, offset)
  }

  async searchMessages(
    keyword: string,
    sessionId?: string,
    limit?: number,
    offset?: number,
    beginTimestamp?: number,
    endTimestamp?: number
  ): Promise<{ success: boolean; messages?: any[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    await new Promise<void>((resolve) => setImmediate(resolve))
    return this.msgOps.searchMessages(keyword, sessionId, limit, offset, beginTimestamp, endTimestamp)
  }

  async openMessageCursor(
    sessionId: string,
    batchSize: number,
    ascending: boolean,
    beginTimestamp: number,
    endTimestamp: number
  ): Promise<{ success: boolean; cursor?: number; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.openMessageCursor(sessionId, batchSize, ascending, beginTimestamp, endTimestamp)
  }

  async fetchMessageBatch(cursor: number): Promise<{ success: boolean; rows?: any[]; hasMore?: boolean; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.fetchMessageBatch(cursor)
  }

  async closeMessageCursor(cursor: number): Promise<{ success: boolean; error?: string }> {
    return this.msgOps.closeMessageCursor(cursor)
  }

  async getMessageTables(sessionId: string): Promise<{ success: boolean; tables?: any[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.getMessageTables(sessionId)
  }

  async getMessageDates(sessionId: string): Promise<{ success: boolean; dates?: string[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.getMessageDates(sessionId)
  }

  async getMessageTableStats(sessionId: string): Promise<{ success: boolean; tables?: any[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.getMessageTableStats(sessionId)
  }

  async getMessageMeta(dbPath: string, tableName: string, limit: number, offset: number): Promise<{ success: boolean; rows?: any[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.getMessageMeta(dbPath, tableName, limit, offset)
  }

  async getMessageTableColumns(dbPath: string, tableName: string): Promise<{ success: boolean; columns?: string[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.getMessageTableColumns(dbPath, tableName)
  }

  async getMessageTableTimeRange(dbPath: string, tableName: string): Promise<{ success: boolean; data?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.getMessageTableTimeRange(dbPath, tableName)
  }

  async updateMessage(sessionId: string, localId: number, createTime: number, newContent: string): Promise<{ success: boolean; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.updateMessage(sessionId, localId, createTime, newContent)
  }

  async deleteMessage(sessionId: string, localId: number, createTime: number, dbPathHint?: string): Promise<{ success: boolean; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.deleteMessage(sessionId, localId, createTime, dbPathHint)
  }

  // === 媒体流扫描（保留页缓存与并发请求合并） ===

  private getMediaStreamPageCacheKey(options: {
    sessionId: string
    mediaType: 'image' | 'video' | 'all'
    beginTimestamp: number
    endTimestamp: number
  }): string {
    return [
      this.mgr.getAccountDir(),
      this.mgr.getMyWxid(),
      options.sessionId,
      options.mediaType,
      options.beginTimestamp,
      options.endTimestamp
    ].join('|')
  }

  private pruneMediaStreamPageCache(now = Date.now()): void {
    for (const [key, list] of this.mediaStreamPageCache.entries()) {
      const valid = list.filter((e) => now - e.updatedAt <= this.mediaStreamPageCacheTtlMs)
      if (valid.length > 0) this.mediaStreamPageCache.set(key, valid)
      else this.mediaStreamPageCache.delete(key)
    }
    let total = 0
    for (const list of this.mediaStreamPageCache.values()) total += list.length
    while (total > this.mediaStreamPageCacheMaxEntries) {
      let oldestKey: string | null = null
      let oldestIdx = -1
      let oldestAt = Infinity
      for (const [key, list] of this.mediaStreamPageCache.entries()) {
        list.forEach((entry, idx) => {
          if (entry.updatedAt < oldestAt) {
            oldestAt = entry.updatedAt
            oldestKey = key
            oldestIdx = idx
          }
        })
      }
      if (!oldestKey || oldestIdx < 0) break
      const list = this.mediaStreamPageCache.get(oldestKey) || []
      list.splice(oldestIdx, 1)
      if (list.length > 0) this.mediaStreamPageCache.set(oldestKey, list)
      else this.mediaStreamPageCache.delete(oldestKey)
      total -= 1
    }
  }

  private readMediaStreamPageCache(key: string, offset: number, limit: number, startedAt = Date.now()) {
    const now = Date.now()
    this.pruneMediaStreamPageCache(now)
    const entries = this.mediaStreamPageCache.get(key)
    if (!entries || entries.length === 0) return null
    const requestedEnd = offset + limit
    for (const entry of entries) {
      if (offset < entry.startOffset) continue
      if (requestedEnd <= entry.endOffset || (!entry.hasMore && offset <= entry.endOffset)) {
        const start = offset - entry.startOffset
        const pageItems = entry.items.slice(start, start + limit)
        const nextOffset = offset + pageItems.length
        const hasMore = nextOffset > offset && (entry.hasMore || nextOffset < entry.endOffset)
        return {
          success: true,
          items: pageItems,
          hasMore,
          nextOffset,
          streamSource: 'pageCache' as const,
          pageCacheHit: true,
          nativeRows: entry.items.length,
          elapsedMs: Date.now() - startedAt
        }
      }
    }
    return null
  }

  private writeMediaStreamPageCache(key: string, offset: number, items: MediaStreamItem[], hasMore: boolean): void {
    const now = Date.now()
    const entries = (this.mediaStreamPageCache.get(key) || []).filter(
      (e) => !(e.startOffset === offset && e.endOffset === offset + items.length)
    )
    entries.push({ key, startOffset: offset, endOffset: offset + items.length, items, hasMore, updatedAt: now })
    this.mediaStreamPageCache.set(key, entries)
    this.pruneMediaStreamPageCache(now)
  }

  async getMediaStream(options?: {
    sessionId?: string
    mediaType?: 'image' | 'video' | 'all'
    beginTimestamp?: number
    endTimestamp?: number
    limit?: number
    offset?: number
  }): Promise<{
    success: boolean
    items?: MediaStreamItem[]
    hasMore?: boolean
    nextOffset?: number
    streamSource?: 'native' | 'pageCache' | 'inflight'
    pageCacheHit?: boolean
    inflightMerged?: boolean
    nativeLimit?: number
    nativeRows?: number
    elapsedMs?: number
    error?: string
  }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    let finishMediaStreamInflight: (() => void) | null = null
    try {
      const requestedSessionId = String(options?.sessionId || '').trim()
      const mediaType = (String(options?.mediaType || 'all').trim() || 'all') as 'image' | 'video' | 'all'
      const beginTimestamp = Math.max(0, Math.floor(Number(options?.beginTimestamp || 0) || 0))
      const endTimestamp = Math.max(0, Math.floor(Number(options?.endTimestamp || 0) || 0))
      const offset = Math.max(0, Math.floor(Number(options?.offset || 0) || 0))
      const limit = Math.min(1200, Math.max(40, Math.floor(Number(options?.limit || 0) || 240)))
      const nativeLimit = Math.min(1200, Math.max(limit, Math.min(Math.max(limit * 4, 320), 720)))

      const pageCacheKey = this.getMediaStreamPageCacheKey({
        sessionId: requestedSessionId,
        mediaType,
        beginTimestamp,
        endTimestamp
      })
      const startedAt = Date.now()
      const cachedPage = this.readMediaStreamPageCache(pageCacheKey, offset, limit, startedAt)
      if (cachedPage) return cachedPage

      const requestedEndOffset = offset + limit
      const existingInflight = (this.mediaStreamInflight.get(pageCacheKey) || []).find(
        (entry) => offset >= entry.startOffset && requestedEndOffset <= entry.endOffset
      )
      if (existingInflight) {
        await existingInflight.promise.catch(() => { })
        const inflightPage = this.readMediaStreamPageCache(pageCacheKey, offset, limit, startedAt)
        if (inflightPage) {
          return {
            ...inflightPage,
            streamSource: 'inflight',
            pageCacheHit: false,
            inflightMerged: true,
            elapsedMs: Date.now() - startedAt
          }
        }
      }

      let completeInflight: (() => void) | null = null
      const inflightPromise = new Promise<void>((resolve) => {
        completeInflight = resolve
      })
      const inflightEntry: MediaStreamInflightEntry = {
        startOffset: offset,
        endOffset: offset + nativeLimit,
        promise: inflightPromise,
        resolve: () => completeInflight?.(),
        finished: false
      }
      const inflightEntries = this.mediaStreamInflight.get(pageCacheKey) || []
      inflightEntries.push(inflightEntry)
      this.mediaStreamInflight.set(pageCacheKey, inflightEntries)
      const finishInflight = () => {
        if (inflightEntry.finished) return
        inflightEntry.finished = true
        const entries = this.mediaStreamInflight.get(pageCacheKey) || []
        const nextEntries = entries.filter((entry) => entry !== inflightEntry)
        if (nextEntries.length > 0) this.mediaStreamInflight.set(pageCacheKey, nextEntries)
        else this.mediaStreamInflight.delete(pageCacheKey)
        inflightEntry.resolve()
      }
      finishMediaStreamInflight = finishInflight

      let sessionRows: Array<{ sessionId: string; displayName: string; sortTimestamp: number }> = []
      if (requestedSessionId) {
        sessionRows = [{ sessionId: requestedSessionId, displayName: requestedSessionId, sortTimestamp: 0 }]
      } else {
        const now = Date.now()
        if (this.mediaStreamSessionCache && now - this.mediaStreamSessionCacheAt <= this.mediaStreamSessionCacheTtlMs) {
          sessionRows = this.mediaStreamSessionCache
        } else {
          const sessionsRes = await this.getSessions()
          if (!sessionsRes.success || !Array.isArray(sessionsRes.sessions)) {
            finishInflight()
            return { success: false, error: sessionsRes.error || '读取会话失败' }
          }
          sessionRows = sessionsRes.sessions
            .map((row: any) => ({
              sessionId: String(row.username || row.user_name || row.userName || row.usrName || row.talker || '').trim(),
              displayName: String(row.displayName || row.display_name || row.remark || '').trim(),
              sortTimestamp: Math.floor(Number(row.sort_timestamp || row.sortTimestamp || row.last_timestamp || 0) || 0)
            }))
            .filter((row) => Boolean(row.sessionId))
            .sort((a, b) => b.sortTimestamp - a.sortTimestamp)
          this.mediaStreamSessionCache = sessionRows
          this.mediaStreamSessionCacheAt = now
        }
      }

      if (sessionRows.length === 0) {
        this.writeMediaStreamPageCache(pageCacheKey, offset, [], false)
        finishInflight()
        return { success: true, items: [], hasMore: false, nextOffset: offset }
      }

      const sessionNameMap = new Map(sessionRows.map((row) => [row.sessionId, row.displayName || row.sessionId]))
      const mediaTypeCode: 0 | 1 | 2 = mediaType === 'image' ? 1 : mediaType === 'video' ? 2 : 0
      const scanRes = this.msgOps.scanMediaStream(
        sessionRows.map((r) => r.sessionId),
        mediaTypeCode,
        beginTimestamp,
        endTimestamp,
        nativeLimit,
        offset
      )
      if (!scanRes.success) {
        finishInflight()
        return { success: false, error: scanRes.error || '扫描资源失败' }
      }

      const rawRows = Array.isArray(scanRes.rows) ? scanRes.rows : []
      let items = rawRows.map((row) => mapRawMediaRowToItem(row, requestedSessionId, sessionNameMap))

      const unresolvedSessionIds = Array.from(
        new Set(
          items
            .map((item) => item.sessionId)
            .filter((sid) => {
              const name = String(sessionNameMap.get(sid) || '').trim()
              return !name || name === sid
            })
        )
      )
      if (unresolvedSessionIds.length > 0) {
        const displayNameRes = await this.getDisplayNames(unresolvedSessionIds)
        if (displayNameRes.success && displayNameRes.map) {
          for (const sid of unresolvedSessionIds) {
            const display = String(displayNameRes.map[sid] || '').trim()
            if (display) sessionNameMap.set(sid, display)
          }
          items = items.map((item) => ({
            ...item,
            sessionDisplayName: sessionNameMap.get(item.sessionId) || item.sessionId
          }))
        }
      }

      const nativeHasMore = Boolean(scanRes.hasMore)
      const canAdvance = items.length > 0
      this.writeMediaStreamPageCache(pageCacheKey, offset, items, canAdvance && nativeHasMore)
      const pageItems = items.slice(0, limit)
      const nextOffset = offset + pageItems.length
      const hasMore = nextOffset > offset && (nativeHasMore || pageItems.length < items.length)
      finishInflight()

      return {
        success: true,
        items: pageItems,
        hasMore,
        nextOffset,
        streamSource: 'native',
        pageCacheHit: false,
        nativeLimit,
        nativeRows: items.length,
        elapsedMs: Date.now() - startedAt
      }
    } catch (e) {
      finishMediaStreamInflight?.()
      return { success: false, error: String(e) }
    }
  }

  // === 联系人与群聊 ===

  private writeDisplayNameCache(username: string, displayName: string, now = Date.now()): void {
    this.displayNameCache.set(username, { displayName, updatedAt: now })
    if (this.displayNameCache.size <= this.displayNameCacheMaxEntries) return
    for (const [k, v] of this.displayNameCache) {
      if (now - v.updatedAt > this.displayNameCacheTtlMs) this.displayNameCache.delete(k)
    }
    while (this.displayNameCache.size > this.displayNameCacheMaxEntries) {
      const oldest = this.displayNameCache.keys().next().value as string | undefined
      if (!oldest) break
      this.displayNameCache.delete(oldest)
    }
  }

  async getDisplayNames(usernames: string[]): Promise<{ success: boolean; map?: Record<string, string>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    const cleaned = Array.from(new Set((usernames || []).map((u) => String(u || '').trim()).filter(Boolean)))
    if (cleaned.length === 0) return { success: true, map: {} }

    const now = Date.now()
    const resultMap: Record<string, string> = {}
    const missing: string[] = []
    for (const u of cleaned) {
      const cached = this.displayNameCache.get(u)
      if (cached && now - cached.updatedAt <= this.displayNameCacheTtlMs) {
        resultMap[u] = cached.displayName
      } else {
        missing.push(u)
      }
    }

    if (missing.length > 0) {
      const res = this.contactOps.getDisplayNames(missing)
      if (!res.success) return res
      const fetched = res.map || {}
      for (const u of missing) {
        const name = String(fetched[u] || u).trim() || u
        resultMap[u] = name
        this.writeDisplayNameCache(u, name, now)
      }
    }
    return { success: true, map: resultMap }
  }

  async getAvatarUrls(usernames: string[]): Promise<{ success: boolean; map?: Record<string, string>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    const cleaned = Array.from(new Set((usernames || []).map((u) => String(u || '').trim()).filter(Boolean)))
    if (cleaned.length === 0) return { success: true, map: {} }

    const now = Date.now()
    const resultMap: Record<string, string> = {}
    const missing: string[] = []
    for (const u of cleaned) {
      const cached = this.avatarUrlCache.get(u)
      if (cached && now - cached.updatedAt <= this.avatarCacheTtlMs) {
        if (cached.url) resultMap[u] = cached.url
      } else {
        missing.push(u)
      }
    }

    if (missing.length > 0) {
      const res = this.contactOps.getAvatarUrls(missing)
      if (!res.success) return res
      const fetched = res.map || {}
      for (const u of missing) {
        const url = String(fetched[u] || '').trim()
        if (url) {
          resultMap[u] = url
          this.avatarUrlCache.set(u, { url, updatedAt: now })
        }
      }
    }
    return { success: true, map: resultMap }
  }

  async getGroupMemberCount(chatroomId: string): Promise<{ success: boolean; count?: number; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getGroupMemberCount(chatroomId)
  }

  async getGroupMemberCounts(chatroomIds: string[]): Promise<{ success: boolean; map?: Record<string, number>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getGroupMemberCounts(chatroomIds)
  }

  async getGroupMembers(chatroomId: string): Promise<{ success: boolean; members?: any[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getGroupMembers(chatroomId)
  }

  async getGroupNicknames(chatroomId: string): Promise<{ success: boolean; nicknames?: Record<string, string>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getGroupNicknames(chatroomId)
  }

  async getContact(username: string): Promise<{ success: boolean; contact?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getContact(username)
  }

  async getContactStatus(usernames: string[]): Promise<{ success: boolean; map?: Record<string, { isFolded: boolean; isMuted: boolean }>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getContactStatus(usernames)
  }

  async getContactTypeCounts(): Promise<{ success: boolean; counts?: { private: number; group: number; official: number; former_friend: number; blocked?: number }; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getContactTypeCounts()
  }

  async getContactsCompact(usernames: string[] = []): Promise<{ success: boolean; contacts?: any[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getContactsCompact(usernames)
  }

  async getContactAliasMap(usernames: string[]): Promise<{ success: boolean; map?: Record<string, string>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getContactAliasMap(usernames)
  }

  async getContactFriendFlags(usernames: string[]): Promise<{ success: boolean; map?: Record<string, boolean>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getContactFriendFlags(usernames)
  }

  async getChatRoomExtBuffer(chatroomId: string): Promise<{ success: boolean; extBuffer?: string; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getChatRoomExtBuffer(chatroomId)
  }

  // === 统计分析与年度/双人/足迹报告 ===

  async getSessionMessageTypeStats(sessionId: string, beginTimestamp = 0, endTimestamp = 0): Promise<{ success: boolean; data?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getSessionMessageTypeStats(sessionId, beginTimestamp, endTimestamp)
  }

  async getSessionMessageTypeStatsBatch(
    sessionIds: string[],
    options?: { beginTimestamp?: number; endTimestamp?: number; quickMode?: boolean; includeGroupSenderCount?: boolean }
  ): Promise<{ success: boolean; data?: Record<string, any>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getSessionMessageTypeStatsBatch(sessionIds, options)
  }

  async getSessionMessageDateCounts(sessionId: string): Promise<{ success: boolean; counts?: Record<string, number>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getSessionMessageDateCounts(sessionId)
  }

  async getSessionMessageDateCountsBatch(sessionIds: string[]): Promise<{ success: boolean; data?: Record<string, Record<string, number>>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getSessionMessageDateCountsBatch(sessionIds)
  }

  async getAggregateStats(sessionIds: string[], beginTimestamp = 0, endTimestamp = 0): Promise<{ success: boolean; data?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getAggregateStats(sessionIds, beginTimestamp, endTimestamp)
  }

  async getAvailableYears(sessionIds: string[]): Promise<{ success: boolean; data?: number[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getAvailableYears(sessionIds)
  }

  async getAnnualReportStats(sessionIds: string[], beginTimestamp = 0, endTimestamp = 0): Promise<{ success: boolean; data?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getAnnualReportStats(sessionIds, beginTimestamp, endTimestamp)
  }

  async getAnnualReportExtras(
    sessionIds: string[],
    beginTimestamp = 0,
    endTimestamp = 0,
    peakDayBegin = 0,
    peakDayEnd = 0
  ): Promise<{ success: boolean; data?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getAnnualReportExtras(sessionIds, beginTimestamp, endTimestamp, peakDayBegin, peakDayEnd)
  }

  async getDualReportStats(sessionId: string, beginTimestamp = 0, endTimestamp = 0): Promise<{ success: boolean; data?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getDualReportStats(sessionId, beginTimestamp, endTimestamp)
  }

  async getGroupStats(chatroomId: string, beginTimestamp = 0, endTimestamp = 0): Promise<{ success: boolean; data?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getGroupStats(chatroomId, beginTimestamp, endTimestamp)
  }

  async getMyFootprintStats(options: {
    beginTimestamp?: number
    endTimestamp?: number
    myWxid?: string
    privateSessionIds?: string[]
    groupSessionIds?: string[]
    mentionLimit?: number
    privateLimit?: number
    mentionMode?: 'text_at_me' | string
  }): Promise<{ success: boolean; data?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getMyFootprintStats(options)
  }

  // === 表情、语音、头像、硬链接与原始 SQL ===

  async listTables(kind: string, dbPath = ''): Promise<{ success: boolean; tables?: string[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.listTables(kind, dbPath)
  }

  async getTableSchema(kind: string, dbPath: string, tableName: string): Promise<{ success: boolean; schema?: string; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getTableSchema(kind, dbPath, tableName)
  }

  async exportTableSnapshot(
    kind: string,
    dbPath: string,
    tableName: string,
    outputPath: string
  ): Promise<{ success: boolean; rows?: number; columns?: number; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.exportTableSnapshot(kind, dbPath, tableName, outputPath)
  }

  async importTableSnapshot(
    kind: string,
    dbPath: string,
    tableName: string,
    inputPath: string
  ): Promise<{ success: boolean; rows?: number; inserted?: number; ignored?: number; malformed?: number; columns?: number; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.importTableSnapshot(kind, dbPath, tableName, inputPath)
  }

  async importTableSnapshotWithSchema(
    kind: string,
    dbPath: string,
    tableName: string,
    inputPath: string,
    createTableSql: string
  ): Promise<{ success: boolean; rows?: number; inserted?: number; ignored?: number; malformed?: number; columns?: number; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.importTableSnapshotWithSchema(kind, dbPath, tableName, inputPath, createTableSql)
  }

  async execQuery(kind: string, path: string | null, sql: string, params: any[] = []): Promise<{ success: boolean; rows?: any[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.execQuery(kind, path, sql, params)
  }

  async getLogs(): Promise<{ success: boolean; logs?: string[]; error?: string }> {
    return { success: true, logs: this.mgr.getLogs() }
  }

  async listMessageDbs(): Promise<{ success: boolean; data?: string[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return { success: true, data: this.mgr.listMessageDbPaths() }
  }

  async listMediaDbs(): Promise<{ success: boolean; data?: string[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return { success: true, data: this.mgr.listMediaDbPaths() }
  }

  async getEmoticonCdnUrl(dbPath: string, md5: string): Promise<{ success: boolean; url?: string; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getEmoticonCdnUrl(dbPath, md5)
  }

  async getEmoticonCaption(dbPath: string, md5: string): Promise<{ success: boolean; caption?: string; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getEmoticonCaption(dbPath, md5)
  }

  async getEmoticonCaptionStrict(md5: string): Promise<{ success: boolean; caption?: string; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getEmoticonCaptionStrict(md5)
  }

  async getVoiceData(
    sessionId: string,
    createTime: number,
    candidates: string[],
    localId = 0,
    svrId: string | number = 0
  ): Promise<{ success: boolean; hex?: string; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getVoiceData(sessionId, createTime, candidates, localId, svrId)
  }

  async getVoiceDataBatch(
    requests: Array<{ session_id: string; create_time: number; local_id?: number; svr_id?: string | number; candidates?: string[] }>
  ): Promise<{ success: boolean; rows?: Array<{ index: number; hex?: string }>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getVoiceDataBatch(requests)
  }

  async getMediaSchemaSummary(dbPath: string): Promise<{ success: boolean; data?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getMediaSchemaSummary(dbPath)
  }

  async getHeadImageBuffers(usernames: string[]): Promise<{ success: boolean; map?: Record<string, string>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.getHeadImageBuffers(usernames)
  }

  private readHardlinkCache(
    cache: Map<string, { result: { success: boolean; data?: any; error?: string }; updatedAt: number }>,
    key: string
  ) {
    const entry = cache.get(key)
    if (!entry) return null
    if (Date.now() - entry.updatedAt > this.hardlinkCacheTtlMs) {
      cache.delete(key)
      return null
    }
    return {
      success: entry.result.success === true,
      data: entry.result.data && typeof entry.result.data === 'object' ? { ...entry.result.data } : entry.result.data,
      error: entry.result.error
    }
  }

  private writeHardlinkCache(
    cache: Map<string, { result: { success: boolean; data?: any; error?: string }; updatedAt: number }>,
    key: string,
    result: { success: boolean; data?: any; error?: string }
  ): void {
    cache.set(key, {
      result: {
        success: result.success === true,
        data: result.data && typeof result.data === 'object' ? { ...result.data } : result.data,
        error: result.error
      },
      updatedAt: Date.now()
    })
    if (cache.size <= this.hardlinkCacheMaxEntries) return
    const oldest = cache.keys().next().value as string | undefined
    if (oldest) cache.delete(oldest)
  }

  async resolveImageHardlink(md5: string, accountDir?: string): Promise<{ success: boolean; data?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    const cacheKey = `${String(md5 || '').trim().toLowerCase()}\u001f${String(accountDir || '').trim().toLowerCase()}`
    const cached = this.readHardlinkCache(this.imageHardlinkCache, cacheKey)
    if (cached) return cached
    const res = this.contactOps.resolveImageHardlink(md5, accountDir)
    if (res.success) this.writeHardlinkCache(this.imageHardlinkCache, cacheKey, res)
    return res
  }

  async resolveImageHardlinkBatch(
    requests: Array<{ md5: string; accountDir?: string }>
  ): Promise<{ success: boolean; rows?: Array<{ index: number; md5: string; success: boolean; data?: any; error?: string }>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.resolveImageHardlinkBatch(requests)
  }

  async resolveVideoHardlinkMd5(md5: string, dbPath?: string): Promise<{ success: boolean; data?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    const cacheKey = `${String(md5 || '').trim().toLowerCase()}\u001f${String(dbPath || '').trim().toLowerCase()}`
    const cached = this.readHardlinkCache(this.videoHardlinkCache, cacheKey)
    if (cached) return cached
    const res = this.contactOps.resolveVideoHardlinkMd5(md5, dbPath)
    if (res.success) this.writeHardlinkCache(this.videoHardlinkCache, cacheKey, res)
    return res
  }

  async resolveVideoHardlinkMd5Batch(
    requests: Array<{ md5: string; dbPath?: string }>
  ): Promise<{ success: boolean; rows?: Array<{ index: number; md5: string; success: boolean; data?: any; error?: string }>; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.contactOps.resolveVideoHardlinkMd5Batch(requests)
  }

  // === 朋友圈 (SNS) ===

  async getSnsTimeline(
    limit: number,
    offset: number,
    usernames?: string[],
    keyword?: string,
    startTime?: number,
    endTime?: number
  ): Promise<{ success: boolean; timeline?: any[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getSnsTimeline(limit, offset, usernames, keyword, startTime, endTime)
  }

  async getSnsAnnualStats(beginTimestamp: number, endTimestamp: number): Promise<{ success: boolean; data?: any; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getSnsAnnualStats(beginTimestamp, endTimestamp)
  }

  async getSnsUsernames(): Promise<{ success: boolean; usernames?: string[]; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getSnsUsernames()
  }

  async getSnsExportStats(myWxid?: string): Promise<{ success: boolean; data?: { totalPosts: number; totalFriends: number; myPosts: number | null }; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.getSnsExportStats(myWxid)
  }

  async deleteSnsPost(postId: string): Promise<{ success: boolean; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.deleteSnsPost(postId)
  }

  // === 防撤回与防删朋友圈触发器 ===

  async installMessageAntiRevokeTrigger(sessionId: string): Promise<{ success: boolean; alreadyInstalled?: boolean; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.installMessageAntiRevokeTrigger(sessionId)
  }

  async uninstallMessageAntiRevokeTrigger(sessionId: string): Promise<{ success: boolean; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.uninstallMessageAntiRevokeTrigger(sessionId)
  }

  async checkMessageAntiRevokeTrigger(sessionId: string): Promise<{ success: boolean; installed?: boolean; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.msgOps.checkMessageAntiRevokeTrigger(sessionId)
  }

  async checkMessageAntiRevokeTriggers(sessionIds: string[]): Promise<{
    success: boolean
    rows?: Array<{ sessionId: string; success: boolean; installed?: boolean; error?: string }>
    error?: string
  }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    const rows = []
    for (const sid of Array.from(new Set((sessionIds || []).map((s) => String(s || '').trim()).filter(Boolean)))) {
      const r = this.msgOps.checkMessageAntiRevokeTrigger(sid)
      rows.push({ sessionId: sid, ...r })
    }
    return { success: true, rows }
  }

  async installMessageAntiRevokeTriggers(sessionIds: string[]): Promise<{
    success: boolean
    rows?: Array<{ sessionId: string; success: boolean; alreadyInstalled?: boolean; error?: string }>
    error?: string
  }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    const rows = []
    for (const sid of Array.from(new Set((sessionIds || []).map((s) => String(s || '').trim()).filter(Boolean)))) {
      const r = this.msgOps.installMessageAntiRevokeTrigger(sid)
      rows.push({ sessionId: sid, ...r })
    }
    return { success: true, rows }
  }

  async uninstallMessageAntiRevokeTriggers(sessionIds: string[]): Promise<{
    success: boolean
    rows?: Array<{ sessionId: string; success: boolean; error?: string }>
    error?: string
  }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    const rows = []
    for (const sid of Array.from(new Set((sessionIds || []).map((s) => String(s || '').trim()).filter(Boolean)))) {
      const r = this.msgOps.uninstallMessageAntiRevokeTrigger(sid)
      rows.push({ sessionId: sid, ...r })
    }
    return { success: true, rows }
  }

  async installSnsBlockDeleteTrigger(): Promise<{ success: boolean; alreadyInstalled?: boolean; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.installSnsBlockDeleteTrigger()
  }

  async uninstallSnsBlockDeleteTrigger(): Promise<{ success: boolean; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.uninstallSnsBlockDeleteTrigger()
  }

  async checkSnsBlockDeleteTrigger(): Promise<{ success: boolean; installed?: boolean; error?: string }> {
    if (!this.mgr.isConnected()) return { success: false, error: 'WCDB 未连接' }
    return this.analyticsOps.checkSnsBlockDeleteTrigger()
  }

  // === 系统生物识别 / Windows Hello ===

  async verifyUser(message: string, _hwnd?: string): Promise<{ success: boolean; error?: string }> {
    return verifySystemUser(message)
  }
}
