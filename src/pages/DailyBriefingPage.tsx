import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  ArrowLeft,
  AtSign,
  Check,
  Copy,
  MessageSquare,
  RefreshCw,
  Reply,
  Users
} from 'lucide-react'
import './DailyBriefingPage.scss'

type PresetRange = 'today' | 'yesterday' | 'week' | 'custom'

interface BriefingData {
  startTimestamp: number
  endTimestamp: number
  totalMessages: number
  privateTotalMessages: number
  groupTotalMessages: number
  privateContactedMeCount: number
  privateRepliedCount: number
  replyRate: number
  unrepliedContacts: Array<{
    sessionId: string
    displayName: string
    avatarUrl?: string
    sentCount: number
    receivedCount: number
    replied: boolean
    lastMessageTime: number
    lastMessagePreview: string
  }>
  activePrivateContacts: Array<{
    sessionId: string
    displayName: string
    avatarUrl?: string
    sentCount: number
    receivedCount: number
    replied: boolean
    lastMessageTime: number
    lastMessagePreview: string
  }>
  mentionsCount: number
  mentionGroupsCount: number
  mentions: Array<{
    sessionId: string
    groupName: string
    senderUsername: string
    senderName: string
    createTime: number
    content: string
    isAtAll: boolean
  }>
}

function toDateInputValue(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function formatTime(sec: number): string {
  if (!sec) return ''
  return new Date(sec * 1000).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })
}

export default function DailyBriefingPage() {
  const navigate = useNavigate()
  const [preset, setPreset] = useState<PresetRange>('today')
  const [customStart, setCustomStart] = useState(() => toDateInputValue(new Date()))
  const [customEnd, setCustomEnd] = useState(() => toDateInputValue(new Date()))
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [data, setData] = useState<BriefingData | null>(null)
  const [copied, setCopied] = useState(false)

  const rangeSec = useMemo(() => {
    const now = new Date()
    if (preset === 'today') {
      const s = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0)
      return { start: Math.floor(s.getTime() / 1000), end: Math.floor(now.getTime() / 1000) }
    }
    if (preset === 'yesterday') {
      const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
      const s = new Date(y.getFullYear(), y.getMonth(), y.getDate(), 0, 0, 0)
      const e = new Date(y.getFullYear(), y.getMonth(), y.getDate(), 23, 59, 59)
      return { start: Math.floor(s.getTime() / 1000), end: Math.floor(e.getTime() / 1000) }
    }
    if (preset === 'week') {
      const w = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6, 0, 0, 0)
      return { start: Math.floor(w.getTime() / 1000), end: Math.floor(now.getTime() / 1000) }
    }
    const cs = new Date(`${customStart}T00:00:00`)
    const ce = new Date(`${customEnd}T23:59:59`)
    const start = Number.isNaN(cs.getTime()) ? Math.floor(Date.now() / 1000) - 86400 : Math.floor(cs.getTime() / 1000)
    const end = Number.isNaN(ce.getTime()) ? Math.floor(Date.now() / 1000) : Math.floor(ce.getTime() / 1000)
    return { start: Math.min(start, end), end: Math.max(start, end) }
  }, [preset, customStart, customEnd])

  const loadBriefing = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await window.electronAPI.analytics.getDailyBriefing(rangeSec.start, rangeSec.end)
      if (res.success && res.data) {
        setData(res.data)
      } else {
        setError(res.error || '加载复盘数据失败')
      }
    } catch (e) {
      setError(String(e))
    } finally {
      setLoading(false)
    }
  }, [rangeSec.start, rangeSec.end])

  useEffect(() => {
    void loadBriefing()
  }, [loadBriefing])

  const openChatSession = (sessionId: string) => {
    navigate('/chat', { state: { sessionId } })
  }

  const handleCopyMarkdown = async () => {
    if (!data) return
    const lines: string[] = [
      `# 微信消息复盘 (${formatTime(data.startTimestamp)} ~ ${formatTime(data.endTimestamp)})`,
      '',
      `- 总消息数：${data.totalMessages}（私聊 ${data.privateTotalMessages} / 群聊 ${data.groupTotalMessages}）`,
      `- 私聊联络：${data.privateContactedMeCount} 人找我，已回复 ${data.privateRepliedCount} 人（回复率 ${data.replyRate}%）`,
      `- 群聊 @我：共 ${data.mentionsCount} 次（来自 ${data.mentionGroupsCount} 个群）`,
      ''
    ]
    if (data.unrepliedContacts.length > 0) {
      lines.push('## 待回复私聊')
      for (const c of data.unrepliedContacts) {
        lines.push(`- **${c.displayName}** (${formatTime(c.lastMessageTime)}): ${c.lastMessagePreview}`)
      }
      lines.push('')
    }
    if (data.mentions.length > 0) {
      lines.push('## 群聊 @我 明细')
      for (const m of data.mentions.slice(0, 50)) {
        lines.push(`- [${m.groupName}] **${m.senderName}** (${formatTime(m.createTime)}): ${m.content}`)
      }
    }
    try {
      await navigator.clipboard.writeText(lines.join('\n'))
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch { }
  }

  return (
    <div className="daily-briefing-page">
      <div className="daily-briefing-inner">
        <div className="daily-briefing-header">
          <div className="daily-briefing-title-wrap">
            <button type="button" className="back-link" onClick={() => navigate('/analytics')}>
              <ArrowLeft size={14} /> 返回聊天分析
            </button>
            <h1>每日复盘与 @我 汇总</h1>
            <p>快速盘点指定时间段内的私聊回复率、待回复联系人及群聊被 @ 明细，点击条目可直接跳转会话。</p>
          </div>

          <div className="daily-briefing-controls">
            <button
              type="button"
              className={`preset-btn ${preset === 'today' ? 'active' : ''}`}
              onClick={() => setPreset('today')}
            >
              今天
            </button>
            <button
              type="button"
              className={`preset-btn ${preset === 'yesterday' ? 'active' : ''}`}
              onClick={() => setPreset('yesterday')}
            >
              昨天
            </button>
            <button
              type="button"
              className={`preset-btn ${preset === 'week' ? 'active' : ''}`}
              onClick={() => setPreset('week')}
            >
              近 7 天
            </button>
            <button
              type="button"
              className={`preset-btn ${preset === 'custom' ? 'active' : ''}`}
              onClick={() => setPreset('custom')}
            >
              自定义
            </button>

            {preset === 'custom' && (
              <>
                <input
                  type="date"
                  value={customStart}
                  onChange={(e) => setCustomStart(e.target.value)}
                />
                <span>至</span>
                <input
                  type="date"
                  value={customEnd}
                  onChange={(e) => setCustomEnd(e.target.value)}
                />
              </>
            )}

            <button type="button" className="action-btn" onClick={() => void loadBriefing()} disabled={loading}>
              <RefreshCw size={14} className={loading ? 'spin' : ''} /> {loading ? '统计中...' : '刷新'}
            </button>
            <button type="button" className="action-btn" onClick={handleCopyMarkdown} disabled={!data}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? '已复制日报' : '复制 Markdown'}
            </button>
          </div>
        </div>

        {error && (
          <div className="daily-summary-card" style={{ borderColor: 'rgba(239,68,68,0.45)', color: '#f87171' }}>
            {error}
          </div>
        )}

        <div className="daily-summary-grid">
          <div className="daily-summary-card">
            <div className="card-label"><MessageSquare size={14} /> 区间消息总量</div>
            <div className="card-value">{(data?.totalMessages ?? 0).toLocaleString()}</div>
            <div className="card-sub">
              私聊 {data?.privateTotalMessages ?? 0} · 群聊 {data?.groupTotalMessages ?? 0}
            </div>
          </div>

          <div className="daily-summary-card">
            <div className="card-label"><Users size={14} /> 私聊找我人数</div>
            <div className="card-value">{data?.privateContactedMeCount ?? 0}</div>
            <div className="card-sub">已回复 {data?.privateRepliedCount ?? 0} 人</div>
          </div>

          <div className="daily-summary-card">
            <div className="card-label"><Reply size={14} /> 私聊回复率</div>
            <div className="card-value">{data?.replyRate ?? 100}%</div>
            <div className="card-sub">待回复 {data?.unrepliedContacts.length ?? 0} 人</div>
          </div>

          <div className="daily-summary-card">
            <div className="card-label"><AtSign size={14} /> 群聊 @我 次数</div>
            <div className="card-value">{data?.mentionsCount ?? 0}</div>
            <div className="card-sub">涉及 {data?.mentionGroupsCount ?? 0} 个群聊</div>
          </div>
        </div>

        <div className="daily-panels-grid">
          <div className="daily-panel">
            <div className="panel-head">
              <h2><Reply size={16} /> 私聊联络与待回复</h2>
              <span className="badge">
                {data?.unrepliedContacts.length ? `${data.unrepliedContacts.length} 人未回` : '全部已回'}
              </span>
            </div>
            <div className="panel-body">
              {data && data.unrepliedContacts.length > 0 && data.unrepliedContacts.map((c) => (
                <div key={c.sessionId} className="briefing-item" onClick={() => openChatSession(c.sessionId)}>
                  <div className="item-top">
                    <span className="item-title">
                      {c.displayName}
                      <span className="tag-warn">待回复</span>
                    </span>
                    <span className="item-time">{formatTime(c.lastMessageTime)}</span>
                  </div>
                  <div className="item-content">{c.lastMessagePreview}</div>
                  <div className="item-meta">
                    <span>对方发来 {c.receivedCount} 条</span>
                    <span>点击跳转会话 →</span>
                  </div>
                </div>
              ))}

              {data && data.activePrivateContacts
                .filter((c) => c.replied)
                .map((c) => (
                  <div key={c.sessionId} className="briefing-item" onClick={() => openChatSession(c.sessionId)}>
                    <div className="item-top">
                      <span className="item-title">{c.displayName}</span>
                      <span className="item-time">{formatTime(c.lastMessageTime)}</span>
                    </div>
                    <div className="item-content">{c.lastMessagePreview}</div>
                    <div className="item-meta">
                      <span>收 {c.receivedCount} / 发 {c.sentCount}</span>
                      <span>已回复</span>
                    </div>
                  </div>
                ))}

              {(!data || (data.activePrivateContacts.length === 0 && data.unrepliedContacts.length === 0)) && (
                <div className="empty-state">{loading ? '正在扫描消息...' : '该时间段内暂无私聊记录'}</div>
              )}
            </div>
          </div>

          <div className="daily-panel">
            <div className="panel-head">
              <h2><AtSign size={16} /> 群聊 @我 明细</h2>
              <span className="badge">{data?.mentions.length ?? 0} 条</span>
            </div>
            <div className="panel-body">
              {data && data.mentions.length > 0 ? data.mentions.map((m, idx) => (
                <div key={`${m.sessionId}-${m.createTime}-${idx}`} className="briefing-item" onClick={() => openChatSession(m.sessionId)}>
                  <div className="item-top">
                    <span className="item-title">
                      {m.groupName}
                      {m.isAtAll && <span className="tag-all">@所有人</span>}
                    </span>
                    <span className="item-time">{formatTime(m.createTime)}</span>
                  </div>
                  <div className="item-content">
                    <strong>{m.senderName}：</strong>{m.content}
                  </div>
                  <div className="item-meta">
                    <span>点击定位到群聊 →</span>
                  </div>
                </div>
              )) : (
                <div className="empty-state">{loading ? '正在检索 @记录...' : '该时间段内没有群聊 @我 记录'}</div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
