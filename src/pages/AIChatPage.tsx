import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  ArrowUp,
  Bot,
  Brain,
  MessageSquare,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Wrench
} from 'lucide-react'
import './AIChatPage.scss'

interface SessionItem {
  username: string
  nickName: string
  avatarUrl?: string
  isGroup: boolean
}

interface AssistantItem {
  id: string
  name: string
  description: string
  systemPrompt: string
  presetQuestions: string[]
  isBuiltin?: boolean
}

interface ThreadItem {
  id: string
  sessionId: string
  sessionName: string
  assistantId: string
  title: string
  messages: Array<{
    id: string
    role: 'user' | 'assistant'
    content: string
    createdAt: number
    toolSteps?: Array<{ toolName: string; summary: string }>
  }>
  createdAt: number
  updatedAt: number
}

interface MemoryItem {
  id: string
  scope: 'session' | 'global'
  sessionId: string
  content: string
  source: 'manual' | 'ai'
  createdAt: number
  updatedAt?: number
}

const SLASH_SKILLS = [
  { cmd: '/总结近期', desc: '梳理最近 50 条聊天记录的关键话题与结论', prompt: '请调用工具读取最近 50 条消息，帮我梳理近期聊天的核心话题与关键结论。' },
  { cmd: '/活跃时段', desc: '分析双方的聊天活跃时间段与收发平衡', prompt: '请调用时间统计工具，分析这个会话的 24 小时活跃时段分布以及双方互动频率。' },
  { cmd: '/情感温度', desc: '评估沟通温度、主动性与情绪反馈', prompt: '请结合近期聊天记录与概览数据，客观分析这段对话的沟通温度、主动性及情绪状态。' },
  { cmd: '/提取待办', desc: '从聊天记录中整理待办事项与关键承诺', prompt: '请检索近期聊天记录，整理其中提到的所有待办事项、时间节点与未闭环问题。' },
  { cmd: '/回复建议', desc: '针对最后几句聊天给出自然得体的回复参考', prompt: '请读取最近 20 条消息，针对当前语境给我提供 3 个自然得体的回复建议。' }
]

export default function AIChatPage() {
  const navigate = useNavigate()
  const [sessions, setSessions] = useState<SessionItem[]>([])
  const [sessionFilter, setSessionFilter] = useState<'all' | 'private' | 'group'>('all')
  const [searchText, setSearchText] = useState('')
  const [selectedSession, setSelectedSession] = useState<SessionItem | null>(null)

  const [assistants, setAssistants] = useState<AssistantItem[]>([])
  const [selectedAssistantId, setSelectedAssistantId] = useState('general')
  const [threads, setThreads] = useState<ThreadItem[]>([])
  const [activeThreadId, setActiveThreadId] = useState<string>('')
  const [memories, setMemories] = useState<MemoryItem[]>([])
  const [activeTab, setActiveTab] = useState<'chat' | 'memory'>('chat')

  const [aiStatus, setAiStatus] = useState<{ configured: boolean; model: string; selectedModels: string[] }>({
    configured: false,
    model: '未配置',
    selectedModels: []
  })
  const [selectedModel, setSelectedModel] = useState('')
  const [inputValue, setInputValue] = useState('')
  const [sending, setSending] = useState(false)
  const [pendingUserPrompt, setPendingUserPrompt] = useState('')
  const [liveStatusText, setLiveStatusText] = useState('')
  const [liveRoundText, setLiveRoundText] = useState('')
  const [liveToolSteps, setLiveToolSteps] = useState<Array<{ toolName: string; summary: string; status: 'running' | 'done' }>>([])
  const [liveStreamText, setLiveStreamText] = useState('')
  const activeRequestIdRef = useRef('')
  const [errorMsg, setErrorMsg] = useState('')
  const [showSlashMenu, setShowSlashMenu] = useState(false)
  const [newMemoryInput, setNewMemoryInput] = useState('')
  const [memoryScope, setMemoryScope] = useState<'session' | 'global'>('session')
  const [memorySaving, setMemorySaving] = useState(false)
  const [memoryFeedback, setMemoryFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)

  const [showCustomModal, setShowCustomModal] = useState(false)
  const [customName, setCustomName] = useState('')
  const [customDesc, setCustomDesc] = useState('')
  const [customPrompt, setCustomPrompt] = useState('')

  const messagesEndRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const init = async () => {
      try {
        const [statusRes, assistantList, sessRes] = await Promise.all([
          window.electronAPI.aiChat.getStatus(),
          window.electronAPI.aiChat.listAssistants(),
          window.electronAPI.chat.getSessions()
        ])
        setAiStatus({
          configured: statusRes.configured,
          model: statusRes.model,
          selectedModels: statusRes.selectedModels || (statusRes.model ? [statusRes.model] : [])
        })
        setSelectedModel(statusRes.model || '')
        setAssistants(assistantList || [])

        if (sessRes.success && Array.isArray(sessRes.sessions)) {
          const valid = sessRes.sessions
            .filter((s: any) => {
              const sid = String(s.username || '')
              return sid && !sid.startsWith('gh_') && sid !== 'weixin' && sid !== 'fmessage'
            })
            .map((s: any) => ({
              username: String(s.username),
              nickName: String(s.displayName || s.remark || s.nickName || s.nick_name || s.username),
              avatarUrl: s.avatarUrl,
              isGroup: String(s.username).endsWith('@chatroom')
            }))
          setSessions(valid)
          if (valid.length > 0) {
            setSelectedSession(valid[0])
          }
        }
      } catch (e) {
        setErrorMsg(String(e))
      }
    }
    void init()
  }, [])

  const loadSessionContext = useCallback(async (sessionId: string, preserveActiveThread = false) => {
    const [threadList, memoryList] = await Promise.all([
      window.electronAPI.aiChat.listThreads(sessionId),
      window.electronAPI.aiChat.listMemories(sessionId, 'all')
    ])
    setThreads(threadList || [])
    setMemories(memoryList || [])
    if (!preserveActiveThread) {
      setActiveThreadId(threadList?.[0]?.id || '')
    }
  }, [])

  useEffect(() => {
    if (selectedSession?.username) {
      void loadSessionContext(selectedSession.username)
    }
  }, [selectedSession?.username, loadSessionContext])

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) || null,
    [threads, activeThreadId]
  )

  const currentAssistant = useMemo(
    () => assistants.find((a) => a.id === selectedAssistantId) || assistants[0] || null,
    [assistants, selectedAssistantId]
  )

  const filteredSessions = useMemo(() => {
    const q = searchText.trim().toLowerCase()
    return sessions.filter((s) => {
      if (sessionFilter === 'private' && s.isGroup) return false
      if (sessionFilter === 'group' && !s.isGroup) return false
      if (q && !s.nickName.toLowerCase().includes(q) && !s.username.toLowerCase().includes(q)) return false
      return true
    })
  }, [sessions, sessionFilter, searchText])

  useEffect(() => {
    const off = window.electronAPI.aiChat.onStream((ev) => {
      if (!activeRequestIdRef.current || ev.requestId !== activeRequestIdRef.current) return
      if (ev.type === 'status' && ev.text) {
        setLiveStatusText(ev.text)
      } else if (ev.type === 'round') {
        setLiveRoundText(`第 ${ev.round || 1}/${ev.maxRounds || 20} 轮分析`)
      } else if (ev.type === 'tool_start') {
        setLiveStatusText(ev.summary || `正在调用 ${ev.toolName}...`)
        setLiveToolSteps((prev) => [
          ...prev,
          { toolName: ev.toolName || '', summary: ev.summary || `正在调用 ${ev.toolName}...`, status: 'running' }
        ])
      } else if (ev.type === 'tool_done') {
        setLiveToolSteps((prev) => {
          const next = [...prev]
          for (let i = next.length - 1; i >= 0; i--) {
            if (next[i].toolName === ev.toolName && next[i].status === 'running') {
              next[i] = { ...next[i], summary: ev.summary || next[i].summary, status: 'done' }
              return next
            }
          }
          return [...next, { toolName: ev.toolName || '', summary: ev.summary || '', status: 'done' }]
        })
      } else if (ev.type === 'delta' && ev.text) {
        setLiveStatusText('正在流式生成分析报告...')
        setLiveStreamText((prev) => prev + ev.text)
      }
    })
    return () => { off?.() }
  }, [])

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [activeThread?.messages.length, sending, liveToolSteps.length, liveStreamText])

  const handleSend = async (overridePrompt?: string) => {
    const prompt = String(overridePrompt ?? inputValue).trim()
    if (!prompt || !selectedSession || sending) return

    const reqId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    activeRequestIdRef.current = reqId
    setErrorMsg('')
    if (!overridePrompt) setInputValue('')
    setShowSlashMenu(false)
    setSending(true)
    setPendingUserPrompt(prompt)
    setLiveStatusText('正在初始化深度分析...')
    setLiveRoundText('')
    setLiveToolSteps([])
    setLiveStreamText('')

    try {
      const res = await window.electronAPI.aiChat.sendMessage({
        requestId: reqId,
        sessionId: selectedSession.username,
        sessionName: selectedSession.nickName,
        assistantId: selectedAssistantId,
        threadId: activeThreadId || undefined,
        prompt,
        model: selectedModel || undefined
      })
      if (res.success && res.thread) {
        await loadSessionContext(selectedSession.username, true)
        setActiveThreadId(res.thread.id)
      } else {
        setErrorMsg(res.error || '发送失败')
      }
    } catch (e) {
      setErrorMsg(String(e))
    } finally {
      activeRequestIdRef.current = ''
      setSending(false)
      setPendingUserPrompt('')
      setLiveStatusText('')
      setLiveRoundText('')
      setLiveToolSteps([])
      setLiveStreamText('')
    }
  }

  const handleDeleteThread = async (threadId: string, e: React.MouseEvent) => {
    e.stopPropagation()
    await window.electronAPI.aiChat.deleteThread(threadId)
    if (selectedSession) {
      await loadSessionContext(selectedSession.username)
    }
  }

  const handleAddMemory = async () => {
    const content = newMemoryInput.trim()
    if (!content) {
      setMemoryFeedback({ type: 'err', text: '请先输入记忆内容' })
      return
    }
    if (memoryScope === 'session' && !selectedSession) {
      setMemoryFeedback({ type: 'err', text: '请先在左侧选择一个联系人或群聊' })
      return
    }
    if (memorySaving) return
    setMemorySaving(true)
    setMemoryFeedback(null)
    try {
      const targetSid = memoryScope === 'global' ? '' : (selectedSession?.username || '')
      const res = await window.electronAPI.aiChat.addMemory(targetSid, content, memoryScope)
      if (res && res.success && res.item) {
        setNewMemoryInput('')
        setMemories((prev) => [res.item!, ...prev])
        setMemoryFeedback({ type: 'ok', text: '记忆已保存，后续 AI 分析将自动参考' })
        if (selectedSession) {
          await loadSessionContext(selectedSession.username, true)
        }
      } else {
        setMemoryFeedback({ type: 'err', text: res?.error || '保存记忆失败' })
      }
    } catch (e) {
      setMemoryFeedback({ type: 'err', text: `保存记忆异常: ${e instanceof Error ? e.message : String(e)}` })
    } finally {
      setMemorySaving(false)
    }
  }

  const handleDeleteMemory = async (id: string) => {
    try {
      await window.electronAPI.aiChat.deleteMemory(id)
      setMemories((prev) => prev.filter((m) => m.id !== id))
      if (selectedSession) {
        await loadSessionContext(selectedSession.username, true)
      }
    } catch (e) {
      setMemoryFeedback({ type: 'err', text: `删除记忆失败: ${String(e)}` })
    }
  }

  const handleSaveCustomAssistant = async () => {
    if (!customName.trim() || !customPrompt.trim()) return
    const saved = await window.electronAPI.aiChat.saveCustomAssistant({
      name: customName.trim(),
      description: customDesc.trim() || '自定义聊天分析助手',
      systemPrompt: customPrompt.trim(),
      presetQuestions: ['帮我分析最近聊天的核心话题', '总结这个对话里值得注意的细节']
    })
    const list = await window.electronAPI.aiChat.listAssistants()
    setAssistants(list || [])
    if (saved?.id) setSelectedAssistantId(saved.id)
    setShowCustomModal(false)
    setCustomName('')
    setCustomDesc('')
    setCustomPrompt('')
  }

  return (
    <div className="ai-chat-page">
      {/* 左侧会话选择 */}
      <aside className="ai-chat-sessions-pane">
        <div className="ai-chat-sessions-head">
          <div className="filter-tabs">
            <button type="button" className={sessionFilter === 'all' ? 'active' : ''} onClick={() => setSessionFilter('all')}>全部</button>
            <button type="button" className={sessionFilter === 'private' ? 'active' : ''} onClick={() => setSessionFilter('private')}>私聊</button>
            <button type="button" className={sessionFilter === 'group' ? 'active' : ''} onClick={() => setSessionFilter('group')}>群聊</button>
          </div>
          <div className="search-box">
            <Search size={14} />
            <input
              type="text"
              placeholder="搜索联系人或群聊..."
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
            />
          </div>
        </div>

        <div className="ai-chat-sessions-list">
          {filteredSessions.slice(0, 120).map((s) => (
            <div
              key={s.username}
              className={`ai-chat-session-item ${selectedSession?.username === s.username ? 'active' : ''}`}
              onClick={() => setSelectedSession(s)}
            >
              <div className="session-avatar">
                {s.avatarUrl ? <img src={s.avatarUrl} alt="" /> : (s.nickName.slice(0, 1) || '?')}
              </div>
              <div className="session-info">
                <div className="session-name">{s.nickName}</div>
                <div className="session-sub">{s.isGroup ? '群聊' : '私聊'}</div>
              </div>
            </div>
          ))}
        </div>
      </aside>

      {/* 中间历史对话线程 */}
      <aside className="ai-chat-threads-pane">
        <div className="threads-head">
          <span>历史对话</span>
          <button type="button" onClick={() => { setActiveThreadId(''); setActiveTab('chat') }}>
            <Plus size={12} /> 新建
          </button>
        </div>
        <div className="threads-list">
          {threads.map((t) => (
            <div
              key={t.id}
              className={`thread-item ${activeThreadId === t.id ? 'active' : ''}`}
              onClick={() => { setActiveThreadId(t.id); setSelectedAssistantId(t.assistantId); setActiveTab('chat') }}
            >
              <span className="thread-title">{t.title}</span>
              <button type="button" className="thread-del" onClick={(e) => void handleDeleteThread(t.id, e)}>
                <Trash2 size={12} />
              </button>
            </div>
          ))}
          {threads.length === 0 && (
            <div style={{ padding: '20px 8px', textAlign: 'center', fontSize: 12, color: 'var(--text-secondary)' }}>
              暂无对话记录
            </div>
          )}
        </div>
      </aside>

      {/* 右侧主分析区 */}
      <main className="ai-chat-main">
        <div className="ai-chat-topbar">
          <div className="topbar-left">
            <span className="current-target">{selectedSession?.nickName || '请选择会话'}</span>
            <div className="mode-tabs">
              <button type="button" className={activeTab === 'chat' ? 'active' : ''} onClick={() => setActiveTab('chat')}>
                <MessageSquare size={14} /> AI 对话
              </button>
              <button type="button" className={activeTab === 'memory' ? 'active' : ''} onClick={() => setActiveTab('memory')}>
                <Brain size={14} /> 记忆 ({memories.length})
              </button>
            </div>
          </div>
          <div className="topbar-right">
            {aiStatus.configured ? (
              <select
                value={selectedModel || aiStatus.model}
                onChange={async (e) => {
                  const val = e.target.value
                  setSelectedModel(val)
                  await window.electronAPI.config.set('aiModelFeatureAiChat', val)
                }}
                style={{
                  padding: '4px 10px',
                  borderRadius: 999,
                  fontSize: 12,
                  background: 'rgba(255,255,255,0.04)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--border-color, rgba(255,255,255,0.14))',
                  cursor: 'pointer'
                }}
                title="切换当前 AI 对话模型（可在设置中自动获取并多选模型）"
              >
                {Array.from(new Set([selectedModel, aiStatus.model, ...aiStatus.selectedModels].filter(Boolean))).map((m) => (
                  <option key={m} value={m} style={{ background: '#18181b', color: '#fff' }}>
                    模型: {m}
                  </option>
                ))}
              </select>
            ) : (
              <span
                className="model-pill warn"
                onClick={() => navigate('/settings')}
                title="前往设置配置 AI 模型"
              >
                未配置 AI 模型（点击设置）
              </span>
            )}
          </div>
        </div>

        {activeTab === 'chat' ? (
          <>
            <div className="ai-chat-messages-area">
              {(!activeThread || activeThread.messages.length === 0) && !sending ? (
                <div className="ai-chat-welcome">
                  <img
                    src="./logo.png"
                    alt="WeFlow AI"
                    style={{ width: 52, height: 52, borderRadius: 14, boxShadow: '0 6px 20px rgba(0,0,0,0.35)' }}
                  />
                  <h2>
                    使用 <span className="accent">{currentAssistant?.name || '通用分析助手'}</span> 开始对话
                  </h2>
                  <p className="assistant-desc">{currentAssistant?.description}</p>

                  <div className="assistant-bar">
                    {assistants.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        className={selectedAssistantId === a.id ? 'active' : ''}
                        onClick={() => setSelectedAssistantId(a.id)}
                      >
                        {a.name}
                      </button>
                    ))}
                    <button type="button" onClick={() => setShowCustomModal(true)} title="新建自定义助手">
                      +
                    </button>
                  </div>

                  <div className="preset-questions">
                    {currentAssistant?.presetQuestions.map((q) => (
                      <button key={q} type="button" onClick={() => void handleSend(q)}>
                        {q}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                (activeThread?.messages || []).map((m) => (
                  <div key={m.id} className={`ai-msg-row ${m.role}`}>
                    {m.role === 'assistant' && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
                        <img src="./logo.png" alt="WeFlow" style={{ width: 18, height: 18, borderRadius: 5 }} />
                        <span>WeFlow · {currentAssistant?.name || 'AI 助手'}</span>
                      </div>
                    )}
                    {m.role === 'assistant' && m.toolSteps && m.toolSteps.length > 0 && (
                      <div className="tool-steps">
                        {m.toolSteps.map((step, idx) => (
                          <span key={idx} className="tool-chip">
                            <Wrench size={10} style={{ marginRight: 4, verticalAlign: 'middle' }} />
                            {step.summary}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="ai-msg-bubble">
                      {m.role === 'assistant' ? (
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown>
                      ) : (
                        m.content
                      )}
                    </div>
                  </div>
                ))
              )}

              {sending && pendingUserPrompt && (
                <div className="ai-msg-row user">
                  <div className="ai-msg-bubble">{pendingUserPrompt}</div>
                </div>
              )}

              {sending && (
                <div className="ai-msg-row assistant">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
                    <img src="./logo.png" alt="WeFlow" style={{ width: 18, height: 18, borderRadius: 5 }} />
                    <span>WeFlow · {currentAssistant?.name || 'AI 助手'}</span>
                    {liveRoundText && (
                      <span style={{ color: '#fb7185', fontWeight: 600 }}>· {liveRoundText}</span>
                    )}
                    {liveStatusText && (
                      <span style={{ opacity: 0.85 }}>· {liveStatusText}</span>
                    )}
                  </div>

                  {liveToolSteps.length > 0 && (
                    <div className="tool-steps">
                      {liveToolSteps.map((step, idx) => (
                        <span
                          key={idx}
                          className="tool-chip"
                          style={{
                            borderColor: step.status === 'running' ? 'rgba(244,63,94,0.55)' : undefined,
                            color: step.status === 'running' ? '#fb7185' : undefined
                          }}
                        >
                          <Wrench size={10} style={{ marginRight: 4, verticalAlign: 'middle' }} />
                          {step.status === 'running' ? '⏳ ' : '✓ '}
                          {step.summary}
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="ai-msg-bubble">
                    {liveStreamText ? (
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{liveStreamText}</ReactMarkdown>
                    ) : (
                      <span style={{ opacity: 0.72 }}>{liveStatusText || '正在检索本地聊天记录并分析中...'}</span>
                    )}
                  </div>
                </div>
              )}

              {errorMsg && (
                <div className="ai-msg-row assistant">
                  <div className="ai-msg-bubble" style={{ borderColor: 'rgba(239,68,68,0.45)', color: '#f87171' }}>
                    {errorMsg}
                  </div>
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>

            <div className="ai-chat-composer-wrap">
              {showSlashMenu && (
                <div className="slash-popover">
                  {SLASH_SKILLS.map((sk) => (
                    <button
                      key={sk.cmd}
                      type="button"
                      onClick={() => {
                        setShowSlashMenu(false)
                        void handleSend(sk.prompt)
                      }}
                    >
                      <strong>{sk.cmd}</strong>
                      <span>{sk.desc}</span>
                    </button>
                  ))}
                </div>
              )}

              <div className="composer-toolbar">
                <button type="button" onClick={() => setShowSlashMenu((v) => !v)}>
                  <Sparkles size={13} /> 选择技能 (/)
                </button>
                {currentAssistant?.presetQuestions?.[0] && (
                  <button type="button" onClick={() => void handleSend(currentAssistant.presetQuestions[0])}>
                    <Bot size={13} /> 快速提问
                  </button>
                )}
              </div>

              <div className="composer-box">
                <textarea
                  placeholder="输入你的问题，或点击上方「选择技能」检索本地聊天记录..."
                  value={inputValue}
                  onChange={(e) => {
                    const val = e.target.value
                    setInputValue(val)
                    setShowSlashMenu(val.startsWith('/'))
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      void handleSend()
                    }
                  }}
                />
                <div className="composer-footer">
                  <span className="assistant-tag">当前助手：{currentAssistant?.name}</span>
                  <button
                    type="button"
                    className="send-btn"
                    disabled={!inputValue.trim() || !selectedSession || sending}
                    onClick={() => void handleSend()}
                  >
                    <ArrowUp size={16} />
                  </button>
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="ai-memory-pane">
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <button
                type="button"
                onClick={() => setMemoryScope('session')}
                style={{
                  padding: '5px 12px',
                  borderRadius: 999,
                  border: '1px solid var(--border-color, rgba(255,255,255,0.14))',
                  background: memoryScope === 'session' ? 'rgba(244,63,94,0.16)' : 'transparent',
                  color: memoryScope === 'session' ? '#fb7185' : 'var(--text-secondary)',
                  fontSize: 12,
                  cursor: 'pointer'
                }}
              >
                当前对象记忆（{selectedSession?.nickName || '未选择'}）
              </button>
              <button
                type="button"
                onClick={() => setMemoryScope('global')}
                style={{
                  padding: '5px 12px',
                  borderRadius: 999,
                  border: '1px solid var(--border-color, rgba(255,255,255,0.14))',
                  background: memoryScope === 'global' ? 'rgba(244,63,94,0.16)' : 'transparent',
                  color: memoryScope === 'global' ? '#fb7185' : 'var(--text-secondary)',
                  fontSize: 12,
                  cursor: 'pointer'
                }}
              >
                全局记忆（所有会话通用）
              </button>
            </div>

            <div className="memory-add-row">
              <input
                type="text"
                placeholder={
                  memoryScope === 'global'
                    ? '添加全局记忆（如：我的性格偏好、沟通习惯、分析风格要求）...'
                    : `添加关于「${selectedSession?.nickName || ''}」的长期记忆（如：异地恋、对方生日、相处背景）...`
                }
                value={newMemoryInput}
                onChange={(e) => setNewMemoryInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void handleAddMemory()
                  }
                }}
              />
              <button type="button" disabled={memorySaving} onClick={() => void handleAddMemory()}>
                {memorySaving ? '保存中...' : '添加记忆'}
              </button>
            </div>

            {memoryFeedback && (
              <div style={{
                fontSize: 12,
                padding: '8px 12px',
                borderRadius: 8,
                border: `1px solid ${memoryFeedback.type === 'ok' ? 'rgba(34,197,94,0.35)' : 'rgba(239,68,68,0.45)'}`,
                color: memoryFeedback.type === 'ok' ? '#4ade80' : '#f87171',
                background: memoryFeedback.type === 'ok' ? 'rgba(34,197,94,0.08)' : 'rgba(239,68,68,0.08)'
              }}>
                {memoryFeedback.text}
              </div>
            )}

            {memories.map((m) => (
              <div key={m.id} className="memory-card">
                <div>
                  <div className="memory-content">{m.content}</div>
                  <div className="memory-meta">
                    {m.scope === 'global' ? '全局记忆' : '当前对象'} · {m.source === 'ai' ? 'AI 自动沉淀' : '手动记录'} · {new Date(m.createdAt).toLocaleString('zh-CN')}
                  </div>
                </div>
                <button type="button" onClick={() => void handleDeleteMemory(m.id)} title="删除记忆">
                  <Trash2 size={14} />
                </button>
              </div>
            ))}

            {memories.length === 0 && (
              <div style={{ textAlign: 'center', padding: '48px 16px', color: 'var(--text-secondary)', fontSize: 13 }}>
                暂无记忆条目。在上方输入内容并点击「添加记忆」，或在 AI 对话中让助手记住重点。
              </div>
            )}
          </div>
        )}
      </main>

      {showCustomModal && (
        <div className="ai-modal-backdrop" onClick={() => setShowCustomModal(false)}>
          <div className="ai-modal" onClick={(e) => e.stopPropagation()}>
            <h3>新建自定义助手</h3>
            <label>
              助手名称
              <input value={customName} onChange={(e) => setCustomName(e.target.value)} placeholder="例如：职场沟通军师" />
            </label>
            <label>
              简介
              <input value={customDesc} onChange={(e) => setCustomDesc(e.target.value)} placeholder="一句话描述该助手的擅长方向" />
            </label>
            <label>
              系统提示词 (System Prompt)
              <textarea rows={4} value={customPrompt} onChange={(e) => setCustomPrompt(e.target.value)} placeholder="描述助手的角色设定与分析原则..." />
            </label>
            <div className="modal-actions">
              <button type="button" onClick={() => setShowCustomModal(false)}>取消</button>
              <button type="button" className="primary" onClick={() => void handleSaveCustomAssistant()}>保存</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
