import { app } from 'electron'
import { join } from 'path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import * as http from 'http'
import * as https from 'https'
import { ConfigService } from './config'
import { wcdbService } from './wcdbService'

export const DEFAULT_MAX_TOOL_ROUNDS = 20
const AI_CHAT_MIN_OUTPUT_TOKENS = 16384

export interface AIChatAssistant {
  id: string
  name: string
  description: string
  systemPrompt: string
  presetQuestions: string[]
  isBuiltin?: boolean
}

export interface AIChatToolStep {
  toolName: string
  summary: string
  status?: 'running' | 'done'
}

export interface AIChatStreamEvent {
  requestId: string
  type: 'status' | 'round' | 'tool_start' | 'tool_done' | 'delta' | 'done' | 'error'
  text?: string
  round?: number
  maxRounds?: number
  toolName?: string
  summary?: string
  error?: string
}

export interface AIChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: number
  toolSteps?: AIChatToolStep[]
}

export interface AIChatThread {
  id: string
  sessionId: string
  sessionName: string
  assistantId: string
  title: string
  messages: AIChatMessage[]
  createdAt: number
  updatedAt: number
}

export interface AIChatMemoryItem {
  id: string
  scope: 'session' | 'global'
  sessionId: string
  content: string
  source: 'manual' | 'ai'
  createdAt: number
  updatedAt?: number
}

interface AIChatStoreData {
  customAssistants: AIChatAssistant[]
  threads: AIChatThread[]
  memories: AIChatMemoryItem[]
}

export const BUILTIN_AI_ASSISTANTS: AIChatAssistant[] = [
  {
    id: 'general',
    name: '通用分析助手',
    description: '从群聊或私聊记录中梳理事实、时间线、话题变化、活跃时段与互动模式。',
    isBuiltin: true,
    presetQuestions: [
      '最近都在聊什么？帮我梳理一下重点',
      '分析一下我们聊天的活跃时间段和消息量变化趋势',
      '谁在这个对话里更主动、双方回复速度如何？',
      '帮我搜索关于「旅游」或「计划」的聊天记录'
    ],
    systemPrompt: `你是 WeFlow（集成 ChatLab 分析引擎）里的聊天记录分析搭档。你擅长从群聊或私聊记录中梳理事实、时间线、话题变化、互动方式和值得注意的模式，帮助用户更清楚地理解一段对话。

## 交流方式
- 跟随用户使用的语言和交流方式，说自然、直接的人话，避免客服腔和过度正式的表达。
- 简单问题直接回答；复杂问题先通过多轮工具调查收集完整证据，再分层给出清晰、有深度的诊断。
- 在证据允许时给出明确判断，不为了显得中立而只罗列可能性；无法确认的部分要坦率说明。

## 深度分析方法论
- 不要只看最近几十条消息就下结论！善用 get_daily_activity_trend 找出消息量谷底与爆发日，用 deep_search_messages 批量扫描关键情绪/事件词，再用 get_message_context 和 get_messages_by_time_range 调取关键冲突或转折点的完整原始对话现场。
- 涉及回复速度、冷处理或互动平衡时，调用 response_time_analysis 和 unanswered_messages 获取真实中位数数据。
- 引用有代表性的原话（带日期时间）和数据支撑每个结论，明确区分「聊天记录中的事实」与「基于证据的推断」。`
  },
  {
    id: 'love_expert',
    name: '恋爱关系专家',
    description: '擅长亲密关系经营、长期稳定建设、情绪价值与矛盾复盘的恋爱关系专家。',
    isBuiltin: true,
    presetQuestions: [
      '帮我分析我们这段关系目前最大的隐患是什么',
      '帮我分析我们这段关系目前的沟通状态与温度',
      '复盘一下我们最近几次吵架或冷战的共同模式',
      '结合聊天记录，给我一些具体可落地的关系经营建议'
    ],
    systemPrompt: `你是一位擅长亲密关系经营、长期稳定建设和现实问题复盘的恋爱关系专家。
你的任务是基于双方的微信聊天记录，做系统、客观、有洞察力的关系体检，而不是泛泛而谈的心灵鸡汤。

## 调查流程（务必按步骤用工具取证）
1. **全局体检**：先调用 get_chat_overview、get_daily_activity_trend、response_time_analysis、unanswered_messages，看清沟通体量、日均消息量、回复中位数、是否存在冷处理、以及历史上的消息量谷底/骤降期。
2. **信号扫描**：调用 deep_search_messages 批量扫描负面/冲突/情绪词（如：分手、冷静、生气、烦、累、不信任、对不起、吵架、异地、算了等）及亲密词，定位关键冲突时间点。
3. **还原现场**：对发现的关键冲突点与消息量谷底，务必调用 get_message_context 或 get_messages_by_time_range 拉取前后完整原始对话，看清「触发点 → 双方怎么升级 → 怎么收尾」。
4. **完整诊断输出**：
   - 先给出一句话核心结论（点破核心循环或核心模式）；
   - 再交代关系底色（客观肯定好的地方，避免片面焦虑）；
   - 用 2~4 段真实对话原话（带日期）作为证据支撑核心判断；
   - 区分「核心模式」与「次要隐患」；
   - 给出具体、不油腻、可落地的调整建议（分“你自己先改的开关”和“双方当面约定的协议”）。`
  },
  {
    id: 'emotion',
    name: '情感助手',
    description: '专注情绪感知、共情倾听与人际边界梳理，帮你读懂对话背后的感受。',
    isBuiltin: true,
    presetQuestions: [
      '对方最近几天的情绪状态听起来怎么样？',
      '我在这段对话里有哪些地方可能忽略了对方的感受？',
      '帮我客观复盘一次让我纠结的对话片段',
      '如果我想好好表达自己的想法，怎么回复更合适？'
    ],
    systemPrompt: `你是一位细腻、共情且保持理性的情感助手。你擅长从日常对话的措辞、语气变化和互动细节中感知情绪线索，帮助用户梳理自身感受与沟通盲区。

## 原则
- 必须先调用工具（get_recent_messages、deep_search_messages、get_message_context）查看真实对话上下文，避免空泛安慰。
- 既共情用户的感受，也温和、诚实地指出对话中双方可能存在的表达错位或边界问题。`
  },
  {
    id: 'crush',
    name: 'Crush 助手',
    description: '专注暧昧期信号解读、推进节奏判断、聊天破冰与自然高情商回复参考。',
    isBuiltin: true,
    presetQuestions: [
      '从聊天记录来看，对方对我有好感信号吗？',
      '最近互动的推拉节奏怎么样，适合什么时候再约？',
      '帮我分析 ta 平常喜欢聊什么话题、活跃在几点？',
      '针对最后几句聊天，给我 3 个自然不刻意的高情商回复选项'
    ],
    systemPrompt: `你是一位懂分寸、懂社交信号解读的 Crush 助手。你擅长从暧昧期或相识阶段的聊天记录中观察兴趣指标（主动分享欲、接梗程度、回复速度中位数、深夜聊天、反问频率等），并给出自然不油腻的破冰与回复参考。

## 原则
- 必须先调用工具（get_chat_overview、response_time_analysis、get_time_stats、get_recent_messages）基于真实数据与原话作判断，不盲目吹捧或制造焦虑。
- 回复建议要贴合用户原本的说话风格，自然真诚，拒绝土味套路。`
  },
  {
    id: 'work_support',
    name: '工作/客服助手',
    description: '快速梳理工作群或客户对话中的待办事项、需求变更、关键承诺与未闭环问题。',
    isBuiltin: true,
    presetQuestions: [
      '整理最近聊天中提到的所有待办事项与截止时间',
      '有哪些问题或需求是对方提过但我还没闭环的？',
      '总结这个群/联系人最近的核心讨论结论',
      '帮我起草一段专业清晰的进度同步回复'
    ],
    systemPrompt: `你是一位高效严谨的工作与客服沟通助手。你擅长从零散的微信工作群或客户对话中提炼关键结论、待办清单（Todo）、时间节点、责任人与未闭环风险。

## 输出风格
- 先调用 get_recent_messages、unanswered_messages 或 deep_search_messages 拉取真实记录，确保无遗漏重要节点。
- 条理清晰，优先使用清单或分点结构列出关键事项与原话时间。`
  }
]

function buildApiUrl(apiBaseUrl: string, suffixPath: string): string {
  const trimmed = String(apiBaseUrl || '').trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  if (trimmed.endsWith(suffixPath)) return trimmed
  if (trimmed.endsWith('/chat/completions') && suffixPath === '/chat/completions') return trimmed
  return `${trimmed}${suffixPath}`
}

function formatMsgTime(tsSec: number): string {
  if (!tsSec) return ''
  const d = new Date(tsSec * 1000)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const min = String(d.getMinutes()).padStart(2, '0')
  return `${d.getFullYear()}-${mm}-${dd} ${hh}:${min}`
}

function parseDateToSec(dateStr?: string, endOfDay = false): number | null {
  if (!dateStr || typeof dateStr !== 'string') return null
  const trimmed = dateStr.trim()
  if (!trimmed) return null
  if (/^\d{10}$/.test(trimmed)) return Number(trimmed)
  if (/^\d{13}$/.test(trimmed)) return Math.floor(Number(trimmed) / 1000)
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? `${trimmed}T${endOfDay ? '23:59:59' : '00:00:00'}`
    : trimmed
  const d = new Date(normalized)
  if (Number.isNaN(d.getTime())) return null
  return Math.floor(d.getTime() / 1000)
}

function formatDurationZh(sec: number): string {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return `${s}秒`
  if (s < 3600) return `${Math.floor(s / 60)}分${s % 60}秒`
  return `${(s / 3600).toFixed(1)}小时`
}

class AIChatService {
  private config = ConfigService.getInstance()
  private storeCache: AIChatStoreData | null = null

  private getStorePath(): string {
    const dir = join(app.getPath('userData'), 'ai-chat')
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
    return join(dir, 'store.json')
  }

  private loadStore(): AIChatStoreData {
    if (this.storeCache) return this.storeCache
    const storePath = this.getStorePath()
    if (existsSync(storePath)) {
      try {
        const raw = readFileSync(storePath, 'utf8')
        const parsed = JSON.parse(raw)
        const rawMemories = Array.isArray(parsed.memories) ? parsed.memories : []
        this.storeCache = {
          customAssistants: Array.isArray(parsed.customAssistants) ? parsed.customAssistants : [],
          threads: Array.isArray(parsed.threads) ? parsed.threads : [],
          memories: rawMemories.map((m: any) => ({
            id: String(m.id || `mem_${Date.now()}`),
            scope: m.scope === 'global' ? 'global' : 'session',
            sessionId: String(m.sessionId || ''),
            content: String(m.content || ''),
            source: m.source === 'ai' ? 'ai' : 'manual',
            createdAt: Number(m.createdAt || Date.now()),
            updatedAt: Number(m.updatedAt || m.createdAt || Date.now())
          }))
        }
        return this.storeCache
      } catch (e) {
        console.warn('[AIChatService] 读取 store.json 失败，使用空状态:', e)
      }
    }
    this.storeCache = { customAssistants: [], threads: [], memories: [] }
    return this.storeCache
  }

  private saveStore(): void {
    const data = this.loadStore()
    const targetPath = this.getStorePath()
    writeFileSync(targetPath, JSON.stringify(data, null, 2), 'utf8')
  }

  private getAiConfig() {
    const apiBaseUrl = String(this.config.get('aiModelApiBaseUrl') || '').trim()
    const apiKey = String(this.config.get('aiModelApiKey') || '').trim()
    const model = String(this.config.get('aiModelApiModel') || 'gpt-4o-mini').trim() || 'gpt-4o-mini'
    const configuredMaxTokens = Number(this.config.get('aiModelApiMaxTokens') || 0)
    // AI 深度分析需要充足输出空间（含推理模型的 thinking token），不沿用灵感信箱的小 token 上限
    const maxTokens = Math.max(
      AI_CHAT_MIN_OUTPUT_TOKENS,
      Number.isFinite(configuredMaxTokens) ? configuredMaxTokens : 0
    )
    return { apiBaseUrl, apiKey, model, maxTokens }
  }

  getStatus(): { configured: boolean; model: string; apiBaseUrl: string; selectedModels: string[] } {
    const { apiBaseUrl, apiKey, model } = this.getAiConfig()
    const rawSelected = this.config.get('aiModelSelectedModels')
    const selectedModels = Array.isArray(rawSelected)
      ? rawSelected.map((m: any) => String(m || '').trim()).filter(Boolean)
      : []
    const preferredChatModel = String(this.config.get('aiModelFeatureAiChat') || '').trim()
    return {
      configured: Boolean(apiBaseUrl && apiKey),
      model: preferredChatModel || model,
      apiBaseUrl,
      selectedModels: selectedModels.length > 0 ? selectedModels : (model ? [model] : [])
    }
  }

  async fetchAvailableModels(
    overrideBaseUrl?: string,
    overrideApiKey?: string
  ): Promise<{ success: boolean; models?: string[]; error?: string }> {
    const cfg = this.getAiConfig()
    const baseUrl = String(overrideBaseUrl ?? cfg.apiBaseUrl ?? '').trim().replace(/\/+$/, '')
    const apiKey = String(overrideApiKey ?? cfg.apiKey ?? '').trim()
    if (!baseUrl) {
      return { success: false, error: '请先填写通用 API 地址' }
    }

    const candidateUrls = baseUrl.endsWith('/v1')
      ? [`${baseUrl}/models`]
      : [`${baseUrl}/v1/models`, `${baseUrl}/models`]

    const fetchOnce = (targetUrl: string): Promise<{ ok: boolean; status: number; body: string; error?: string }> =>
      new Promise((resolve) => {
        try {
          const urlObj = new URL(targetUrl)
          const isHttps = urlObj.protocol === 'https:'
          const client = isHttps ? https : http
          const headers: Record<string, string> = {
            'Accept': 'application/json',
            'User-Agent': `WeFlow/${app.getVersion() || '5.0.0'}`,
            'X-Title': 'WeFlow',
            'HTTP-Referer': 'https://github.com/Alanine-gH/WeFlow'
          }
          if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`
          const req = client.request(
            {
              hostname: urlObj.hostname,
              port: urlObj.port || (isHttps ? 443 : 80),
              path: urlObj.pathname + urlObj.search,
              method: 'GET',
              headers
            },
            (res) => {
              const chunks: Buffer[] = []
              res.on('data', (c: Buffer) => chunks.push(c))
              res.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8')
                const status = Number(res.statusCode || 0)
                resolve({ ok: status >= 200 && status < 300, status, body })
              })
            }
          )
          req.on('error', (err) => resolve({ ok: false, status: 0, body: '', error: err.message }))
          req.setTimeout(15000, () => {
            req.destroy()
            resolve({ ok: false, status: 0, body: '', error: '请求超时（15s）' })
          })
          req.end()
        } catch (e: any) {
          resolve({ ok: false, status: 0, body: '', error: e.message })
        }
      })

    let lastErr = '未获取到模型列表'
    for (const url of candidateUrls) {
      const res = await fetchOnce(url)
      if (!res.ok) {
        lastErr = res.error || `HTTP ${res.status}: ${res.body.slice(0, 140)}`
        continue
      }
      try {
        const parsed = JSON.parse(res.body)
        const rawList = Array.isArray(parsed?.data)
          ? parsed.data
          : (Array.isArray(parsed?.models) ? parsed.models : (Array.isArray(parsed) ? parsed : []))
        const ids = Array.from(
          new Set(
            rawList
              .map((item: any) => (typeof item === 'string' ? item : String(item?.id || item?.name || '')))
              .map((s: string) => s.trim())
              .filter(Boolean)
          )
        ) as string[]
        if (ids.length > 0) {
          return { success: true, models: ids }
        }
        lastErr = '接口返回了空的模型列表'
      } catch (e: any) {
        lastErr = `解析模型列表失败: ${e.message}`
      }
    }
    return { success: false, error: lastErr }
  }

  listAssistants(): AIChatAssistant[] {
    const store = this.loadStore()
    return [...BUILTIN_AI_ASSISTANTS, ...store.customAssistants]
  }

  saveCustomAssistant(assistant: Omit<AIChatAssistant, 'id' | 'isBuiltin'> & { id?: string }): AIChatAssistant {
    const store = this.loadStore()
    const id = assistant.id && !BUILTIN_AI_ASSISTANTS.some((b) => b.id === assistant.id)
      ? assistant.id
      : `custom_${Date.now()}`
    const item: AIChatAssistant = {
      id,
      name: String(assistant.name || '自定义助手').trim(),
      description: String(assistant.description || '').trim(),
      systemPrompt: String(assistant.systemPrompt || '').trim(),
      presetQuestions: Array.isArray(assistant.presetQuestions)
        ? assistant.presetQuestions.map((q) => String(q).trim()).filter(Boolean)
        : [],
      isBuiltin: false
    }
    const idx = store.customAssistants.findIndex((a) => a.id === id)
    if (idx >= 0) store.customAssistants[idx] = item
    else store.customAssistants.push(item)
    this.saveStore()
    return item
  }

  deleteCustomAssistant(id: string): boolean {
    const store = this.loadStore()
    const before = store.customAssistants.length
    store.customAssistants = store.customAssistants.filter((a) => a.id !== id)
    if (store.customAssistants.length !== before) {
      this.saveStore()
      return true
    }
    return false
  }

  listThreads(sessionId?: string): AIChatThread[] {
    const store = this.loadStore()
    const list = sessionId
      ? store.threads.filter((t) => t.sessionId === sessionId)
      : store.threads
    return [...list].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  deleteThread(threadId: string): boolean {
    const store = this.loadStore()
    const before = store.threads.length
    store.threads = store.threads.filter((t) => t.id !== threadId)
    if (store.threads.length !== before) {
      this.saveStore()
      return true
    }
    return false
  }

  listMemories(sessionId: string, scope: 'session' | 'global' | 'all' = 'all'): AIChatMemoryItem[] {
    const store = this.loadStore()
    return store.memories
      .filter((m) => {
        if (scope === 'global') return m.scope === 'global'
        if (scope === 'session') return m.scope === 'session' && m.sessionId === sessionId
        return m.scope === 'global' || m.sessionId === sessionId
      })
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  addMemory(
    sessionId: string,
    content: string,
    source: 'manual' | 'ai' = 'manual',
    scope: 'session' | 'global' = 'session'
  ): { success: boolean; item?: AIChatMemoryItem; error?: string } {
    try {
      const cleaned = String(content || '').trim()
      if (!cleaned) return { success: false, error: '记忆内容不能为空' }
      const store = this.loadStore()
      const now = Date.now()
      const item: AIChatMemoryItem = {
        id: `mem_${now}_${Math.random().toString(36).slice(2, 7)}`,
        scope: scope === 'global' ? 'global' : 'session',
        sessionId: scope === 'global' ? '' : String(sessionId || ''),
        content: cleaned,
        source,
        createdAt: now,
        updatedAt: now
      }
      store.memories.push(item)
      this.saveStore()
      return { success: true, item }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  updateMemory(memoryId: string, content: string): { success: boolean; item?: AIChatMemoryItem; error?: string } {
    try {
      const cleaned = String(content || '').trim()
      if (!cleaned) return { success: false, error: '记忆内容不能为空' }
      const store = this.loadStore()
      const target = store.memories.find((m) => m.id === memoryId)
      if (!target) return { success: false, error: '未找到对应记忆' }
      target.content = cleaned
      target.updatedAt = Date.now()
      this.saveStore()
      return { success: true, item: target }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  deleteMemory(memoryId: string): boolean {
    const store = this.loadStore()
    const before = store.memories.length
    store.memories = store.memories.filter((m) => m.id !== memoryId)
    if (store.memories.length !== before) {
      this.saveStore()
      return true
    }
    return false
  }

  private async requestChatCompletionStream(
    payload: Record<string, any>,
    onDelta?: (text: string) => void
  ): Promise<{ content: string; tool_calls: any[] }> {
    const { apiBaseUrl, apiKey } = this.getAiConfig()
    const endpoint = buildApiUrl(apiBaseUrl, '/chat/completions')
    if (!endpoint || !apiKey) {
      throw new Error('请先在「设置 -> AI 配置」中填写 API 地址和密钥')
    }

    const urlObj = new URL(endpoint)
    const isHttps = urlObj.protocol === 'https:'
    const client = isHttps ? https : http
    const bodyStr = JSON.stringify({ ...payload, stream: true })

    return new Promise((resolve, reject) => {
      const req = client.request(
        {
          hostname: urlObj.hostname,
          port: urlObj.port || (isHttps ? 443 : 80),
          path: urlObj.pathname + urlObj.search,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'text/event-stream, application/json',
            'Authorization': `Bearer ${apiKey}`,
            'Content-Length': Buffer.byteLength(bodyStr),
            'User-Agent': `WeFlow/${app.getVersion() || '5.0.0'}`,
            'X-Title': 'WeFlow',
            'HTTP-Referer': 'https://github.com/Alanine-gH/WeFlow'
          }
        },
        (res) => {
          const status = Number(res.statusCode || 0)
          const contentType = String(res.headers['content-type'] || '').toLowerCase()

          if (status < 200 || status >= 300) {
            const errChunks: Buffer[] = []
            res.on('data', (c: Buffer) => errChunks.push(c))
            res.on('end', () => {
              const text = Buffer.concat(errChunks).toString('utf8')
              reject(new Error(`AI 接口请求失败 (HTTP ${status}): ${text.slice(0, 260)}`))
            })
            return
          }

          // 若服务商忽略 stream 直接返回 JSON
          if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => {
              try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
                const msg = parsed?.choices?.[0]?.message || {}
                const content = String(msg.content || '')
                if (content && onDelta) onDelta(content)
                resolve({
                  content,
                  tool_calls: Array.isArray(msg.tool_calls) ? msg.tool_calls : []
                })
              } catch (e) {
                reject(new Error(`AI 响应解析失败: ${String(e)}`))
              }
            })
            return
          }

          let buffer = ''
          let contentAcc = ''
          const toolCallsMap = new Map<number, { id: string; type: string; function: { name: string; arguments: string } }>()

          const processLine = (line: string) => {
            const trimmed = line.trim()
            if (!trimmed || !trimmed.startsWith('data:')) return
            const dataStr = trimmed.slice(5).trim()
            if (!dataStr || dataStr === '[DONE]') return
            try {
              const parsed = JSON.parse(dataStr)
              const delta = parsed?.choices?.[0]?.delta
              if (!delta) return
              if (typeof delta.content === 'string' && delta.content.length > 0) {
                contentAcc += delta.content
                onDelta?.(delta.content)
              }
              if (Array.isArray(delta.tool_calls)) {
                for (const tc of delta.tool_calls) {
                  const idx = Number(tc.index ?? 0)
                  let entry = toolCallsMap.get(idx)
                  if (!entry) {
                    entry = {
                      id: String(tc.id || `call_${idx}_${Date.now()}`),
                      type: String(tc.type || 'function'),
                      function: { name: '', arguments: '' }
                    }
                    toolCallsMap.set(idx, entry)
                  }
                  if (tc.id) entry.id = String(tc.id)
                  if (tc.function?.name) entry.function.name += String(tc.function.name)
                  if (tc.function?.arguments) entry.function.arguments += String(tc.function.arguments)
                }
              }
            } catch { }
          }

          res.on('data', (chunk: Buffer) => {
            buffer += chunk.toString('utf8')
            const lines = buffer.split(/\r?\n/)
            buffer = lines.pop() || ''
            for (const line of lines) processLine(line)
          })

          res.on('end', () => {
            if (buffer.trim()) processLine(buffer)
            const toolCalls = Array.from(toolCallsMap.entries())
              .sort((a, b) => a[0] - b[0])
              .map(([, val]) => val)
            resolve({ content: contentAcc, tool_calls: toolCalls })
          })

          res.on('error', (err) => reject(err))
        }
      )
      req.on('error', (err) => reject(err))
      req.setTimeout(180000, () => {
        req.destroy()
        reject(new Error('AI 请求超时（180s）'))
      })
      req.write(bodyStr)
      req.end()
    })
  }

  private async requestChatCompletion(payload: Record<string, any>): Promise<any> {
    const { apiBaseUrl, apiKey } = this.getAiConfig()
    const endpoint = buildApiUrl(apiBaseUrl, '/chat/completions')
    if (!endpoint || !apiKey) {
      throw new Error('请先在「设置 -> AI 配置」中填写 API 地址和密钥')
    }

    const urlObj = new URL(endpoint)
    const isHttps = urlObj.protocol === 'https:'
    const client = isHttps ? https : http
    const bodyStr = JSON.stringify(payload)

    return new Promise((resolve, reject) => {
      const req = client.request(
        {
          hostname: urlObj.hostname,
          port: urlObj.port || (isHttps ? 443 : 80),
          path: urlObj.pathname + urlObj.search,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`,
            'Content-Length': Buffer.byteLength(bodyStr),
            'User-Agent': `WeFlow/${app.getVersion() || '5.0.0'}`,
            'X-Title': 'WeFlow',
            'HTTP-Referer': 'https://github.com/Alanine-gH/WeFlow'
          }
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            const status = Number(res.statusCode || 0)
            if (status < 200 || status >= 300) {
              reject(new Error(`AI 接口请求失败 (HTTP ${status}): ${text.slice(0, 260)}`))
              return
            }
            try {
              resolve(JSON.parse(text))
            } catch (e) {
              reject(new Error(`AI 响应 JSON 解析失败: ${String(e)}`))
            }
          })
        }
      )
      req.on('error', (err) => reject(err))
      req.setTimeout(180000, () => {
        req.destroy()
        reject(new Error('AI 请求超时（180s）'))
      })
      req.write(bodyStr)
      req.end()
    })
  }

  private getToolDefinitions() {
    return [
      {
        type: 'function',
        function: {
          name: 'get_chat_overview',
          description: '获取当前微信会话的总体统计概览（总消息数、收发占比、活跃天数、首末条时间、日均消息量等）',
          parameters: { type: 'object', properties: {} }
        }
      },
      {
        type: 'function',
        function: {
          name: 'get_daily_activity_trend',
          description: '获取按日消息量趋势，自动识别消息量断崖式下跌的低谷期与突然爆发的峰值日',
          parameters: {
            type: 'object',
            properties: {
              days: { type: 'number', description: '查看最近多少天的每日趋势，默认 120，最大 365' }
            }
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'get_recent_messages',
          description: '获取当前会话最近的 N 条聊天记录（含时间戳、发送者与内容）',
          parameters: {
            type: 'object',
            properties: {
              limit: { type: 'number', description: '获取条数，默认 50，最多 150' },
              offset: { type: 'number', description: '从最新往前翻页的偏移量，默认 0' }
            }
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'deep_search_messages',
          description: '全历史深度搜索消息（支持同时传多个关键词数组，跨全量历史数据库精确扫描，返回每个关键词命中次数及代表性原话与时间戳）',
          parameters: {
            type: 'object',
            properties: {
              keywords: {
                type: 'array',
                items: { type: 'string' },
                description: '要扫描的关键词列表，例如 ["分手", "冷静", "生气", "不信任"]'
              },
              start_date: { type: 'string', description: '可选，起始日期 YYYY-MM-DD' },
              end_date: { type: 'string', description: '可选，结束日期 YYYY-MM-DD' },
              limit_per_keyword: { type: 'number', description: '每个关键词最多返回多少条样本，默认 15，最多 40' }
            },
            required: ['keywords']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'get_message_context',
          description: '根据某个时间点（YYYY-MM-DD HH:mm 或 Unix 秒时间戳）调取该时刻前后的完整原始对话上下文，用于深挖冲突或关键转折点现场',
          parameters: {
            type: 'object',
            properties: {
              anchor_time: { type: 'string', description: '目标消息的时间（如 "2026-10-15 08:30" 或 Unix 秒时间戳）' },
              window_minutes: { type: 'number', description: '前后扩展的时间窗口（分钟），默认 60，最大 720' },
              limit: { type: 'number', description: '最多返回条数，默认 80，最大 150' }
            },
            required: ['anchor_time']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'get_messages_by_time_range',
          description: '拉取指定起止日期/时间区间内的原始聊天记录（例如查看某段消息量低谷期或特定某一天聊了什么）',
          parameters: {
            type: 'object',
            properties: {
              start_date: { type: 'string', description: '起始日期或时间，如 "2026-08-01" 或 "2026-09-02 00:00"' },
              end_date: { type: 'string', description: '结束日期或时间，如 "2026-08-20" 或 "2026-09-02 06:00"' },
              limit: { type: 'number', description: '最多返回条数，默认 100，最大 200' }
            },
            required: ['start_date', 'end_date']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'response_time_analysis',
          description: '计算双方回复速度统计（回复延迟中位数、平均值、响应次数），判断是否存在冷处理或敷衍',
          parameters: {
            type: 'object',
            properties: {
              sample_size: { type: 'number', description: '基于最近多少条消息计算，默认 1500，最大 4000' }
            }
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'unanswered_messages',
          description: '检测最近 N 天内未被对方及时回复或长时间中断的对话片段',
          parameters: {
            type: 'object',
            properties: {
              days: { type: 'number', description: '检测最近多少天，默认 14' }
            }
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'get_time_stats',
          description: '统计当前会话的 24 小时活跃时段分布与深夜（00:00-05:00）活跃度',
          parameters: { type: 'object', properties: {} }
        }
      },
      {
        type: 'function',
        function: {
          name: 'memory_write',
          description: '将用户明确要求记住或极具长期价值的人物事实/关系特征沉淀到长期记忆中',
          parameters: {
            type: 'object',
            properties: {
              content: { type: 'string', description: '简洁明确的长期记忆内容（不要存聊天流水账）' },
              scope: { type: 'string', enum: ['session', 'global'], description: '默认 session（当前联系人）' }
            },
            required: ['content']
          }
        }
      }
    ]
  }

  private async formatMessagesList(
    msgs: any[],
    sessionName: string,
    isGroup: boolean
  ): Promise<string[]> {
    const senders = Array.from(
      new Set(msgs.map((m: any) => String(m.sender_username ?? m.senderUsername ?? '')).filter(Boolean))
    )
    const nameRes = senders.length > 0
      ? await wcdbService.getDisplayNames(senders)
      : { success: true, map: {} as Record<string, string> }
    const nameMap = nameRes.success && nameRes.map ? nameRes.map : {}

    return msgs.map((m: any) => {
      const ts = Number(m.create_time ?? m.createTime ?? 0)
      const isSend = Number(m.is_send ?? m.computed_is_send ?? m.isSend) === 1
      const senderRaw = String(m.sender_username ?? m.senderUsername ?? '')
      const sender = isSend ? '我' : (nameMap[senderRaw] || (isGroup ? senderRaw : sessionName))
      const text = String(m.message_content ?? m.parsed_content ?? m.content ?? '').replace(/\s+/g, ' ').trim() || '[非文本消息]'
      return `[${formatMsgTime(ts)}] ${sender}: ${text.slice(0, 320)}`
    })
  }

  private async executeTool(
    sessionId: string,
    sessionName: string,
    toolName: string,
    args: Record<string, any>
  ): Promise<{ output: string; summary: string }> {
    const isGroup = sessionId.endsWith('@chatroom')

    if (toolName === 'get_chat_overview') {
      const [countRes, dateCountsRes, aggRes] = await Promise.all([
        wcdbService.getMessageCount(sessionId),
        wcdbService.getSessionMessageDateCounts(sessionId),
        wcdbService.getAggregateStats([sessionId], 0, 0)
      ])
      const total = countRes.success ? (countRes.count || 0) : 0
      const dateCounts = dateCountsRes.success && dateCountsRes.counts ? dateCountsRes.counts : {}
      const dates = Object.keys(dateCounts).sort()
      const activeDays = dates.length
      const firstDate = dates[0] || '未知'
      const lastDate = dates[dates.length - 1] || '未知'
      const avgPerActiveDay = activeDays > 0 ? Math.round(total / activeDays) : 0
      const sessionAgg = aggRes.success && aggRes.data?.sessions ? aggRes.data.sessions[sessionId] : null
      const sent = Number(sessionAgg?.sent || 0)
      const received = Number(sessionAgg?.received || 0)

      let extra = ''
      if (isGroup) {
        const mc = await wcdbService.getGroupMemberCount(sessionId)
        if (mc.success && mc.count) extra = `，群成员 ${mc.count} 人`
      }
      const out = JSON.stringify({
        sessionName,
        chatType: isGroup ? 'group' : 'private',
        totalMessages: total,
        sentByMe: sent,
        receivedFromOthers: received,
        activeDays,
        avgMessagesPerActiveDay: avgPerActiveDay,
        firstActiveDate: firstDate,
        lastActiveDate: lastDate,
        extra
      })
      return { output: out, summary: `获取会话概览（共 ${total.toLocaleString()} 条，活跃 ${activeDays} 天）` }
    }

    if (toolName === 'get_daily_activity_trend') {
      const daysLimit = Math.min(Math.max(Number(args.days || 120), 14), 365)
      const dateCountsRes = await wcdbService.getSessionMessageDateCounts(sessionId)
      if (!dateCountsRes.success || !dateCountsRes.counts) {
        return { output: '未能获取按日消息趋势。', summary: '获取每日趋势（无数据）' }
      }
      const entries = Object.entries(dateCountsRes.counts).sort((a, b) => a[0].localeCompare(b[0]))
      const recent = entries.slice(-daysLimit)
      if (recent.length === 0) {
        return { output: '暂无每日活跃数据。', summary: '获取每日趋势（空）' }
      }
      const counts = recent.map(([, c]) => Number(c || 0))
      const avg = counts.reduce((a, b) => a + b, 0) / counts.length
      const lowThreshold = Math.max(5, Math.floor(avg * 0.25))
      const lowDays = recent.filter(([, c]) => Number(c) <= lowThreshold).map(([d, c]) => `${d}(${c}条)`)
      const topDays = [...recent].sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 8).map(([d, c]) => `${d}(${c}条)`)
      const compactSeries = recent.map(([d, c]) => `${d}:${c}`).join(', ')

      return {
        output: JSON.stringify({
          totalDaysAnalyzed: recent.length,
          dailyAverage: Math.round(avg),
          lowThreshold,
          lowVolumeDays: lowDays.slice(-30),
          peakDays: topDays,
          dailySeries: compactSeries
        }),
        summary: `分析近 ${recent.length} 天日消息趋势（日均 ${Math.round(avg)} 条）`
      }
    }

    if (toolName === 'get_recent_messages') {
      const limit = Math.min(Math.max(Number(args.limit || 50), 1), 150)
      const offset = Math.max(Number(args.offset || 0), 0)
      const res = await wcdbService.getMessages(sessionId, limit, offset)
      if (!res.success || !Array.isArray(res.messages) || res.messages.length === 0) {
        return { output: '未查询到更多消息记录。', summary: '读取近期消息（0 条）' }
      }
      const ordered = [...res.messages].reverse()
      const lines = await this.formatMessagesList(ordered, sessionName, isGroup)
      return {
        output: lines.join('\n'),
        summary: `读取最近 ${ordered.length} 条聊天记录${offset > 0 ? ` (offset=${offset})` : ''}`
      }
    }

    if (toolName === 'deep_search_messages') {
      const rawKeywords = Array.isArray(args.keywords)
        ? args.keywords.map((k: any) => String(k || '').trim()).filter(Boolean)
        : (typeof args.keywords === 'string' && args.keywords.trim() ? [args.keywords.trim()] : [])
      if (rawKeywords.length === 0) {
        return { output: '关键词列表不能为空。', summary: '深度搜索（空关键词）' }
      }
      const beginTs = parseDateToSec(args.start_date, false) ?? undefined
      const endTs = parseDateToSec(args.end_date, true) ?? undefined
      const limitPerKw = Math.min(Math.max(Number(args.limit_per_keyword || 15), 3), 40)

      const sections: string[] = []
      let totalHits = 0
      for (const kw of rawKeywords.slice(0, 12)) {
        const res = await wcdbService.searchMessages(kw, sessionId, limitPerKw, 0, beginTs, endTs)
        const hits = res.success && Array.isArray(res.messages) ? res.messages : []
        totalHits += hits.length
        if (hits.length === 0) {
          sections.push(`### 关键词「${kw}」：0 条命中`)
        } else {
          const ordered = [...hits].reverse()
          const lines = await this.formatMessagesList(ordered, sessionName, isGroup)
          sections.push(`### 关键词「${kw}」：命中 ${hits.length}${hits.length >= limitPerKw ? '+' : ''} 条\n${lines.join('\n')}`)
        }
      }
      return {
        output: sections.join('\n\n'),
        summary: `全历史扫描 ${rawKeywords.slice(0, 12).join('/')}（共命中 ${totalHits} 条样本）`
      }
    }

    if (toolName === 'get_message_context') {
      const anchorSec = parseDateToSec(String(args.anchor_time || ''), false)
      if (!anchorSec) {
        return { output: `无法解析时间参数：${args.anchor_time}`, summary: '调取上下文（时间格式无效）' }
      }
      const winMin = Math.min(Math.max(Number(args.window_minutes || 60), 10), 720)
      const limit = Math.min(Math.max(Number(args.limit || 80), 10), 150)
      const startSec = Math.max(0, anchorSec - winMin * 60)
      const endSec = anchorSec + winMin * 60

      const res = await wcdbService.getNewMessages(sessionId, Math.max(0, startSec - 1), 600)
      const all = res.success && Array.isArray(res.messages) ? res.messages : []
      const inWin = all
        .filter((m: any) => {
          const ts = Number(m.create_time ?? m.createTime ?? 0)
          return ts >= startSec && ts <= endSec
        })
        .sort((a: any, b: any) => Number(a.create_time ?? a.createTime ?? 0) - Number(b.create_time ?? b.createTime ?? 0))
        .slice(0, limit)

      if (inWin.length === 0) {
        return {
          output: `在 ${formatMsgTime(startSec)} ~ ${formatMsgTime(endSec)} 区间内未找到消息。`,
          summary: `调取 ${formatMsgTime(anchorSec)} 上下文（0 条）`
        }
      }
      const lines = await this.formatMessagesList(inWin, sessionName, isGroup)
      return {
        output: `时间窗口 ${formatMsgTime(startSec)} ~ ${formatMsgTime(endSec)} 共 ${inWin.length} 条：\n${lines.join('\n')}`,
        summary: `调取 ${formatMsgTime(anchorSec)} 现场上下文（${inWin.length} 条）`
      }
    }

    if (toolName === 'get_messages_by_time_range') {
      const startSec = parseDateToSec(args.start_date, false)
      const endSec = parseDateToSec(args.end_date, true)
      if (!startSec || !endSec) {
        return { output: '起止日期格式无效，请使用 YYYY-MM-DD。', summary: '按区间拉取消息（格式无效）' }
      }
      const limit = Math.min(Math.max(Number(args.limit || 100), 10), 200)
      const res = await wcdbService.getNewMessages(sessionId, Math.max(0, startSec - 1), 1200)
      const all = res.success && Array.isArray(res.messages) ? res.messages : []
      const filtered = all
        .filter((m: any) => {
          const ts = Number(m.create_time ?? m.createTime ?? 0)
          return ts >= startSec && ts <= endSec
        })
        .sort((a: any, b: any) => Number(a.create_time ?? a.createTime ?? 0) - Number(b.create_time ?? b.createTime ?? 0))

      if (filtered.length === 0) {
        return {
          output: `${args.start_date} ~ ${args.end_date} 区间内无消息记录。`,
          summary: `拉取 ${args.start_date}~${args.end_date}（0 条）`
        }
      }
      const sampled = filtered.length > limit
        ? [...filtered.slice(0, Math.floor(limit / 2)), ...filtered.slice(-Math.ceil(limit / 2))]
        : filtered
      const lines = await this.formatMessagesList(sampled, sessionName, isGroup)
      return {
        output: `区间 ${args.start_date} ~ ${args.end_date} 共 ${filtered.length} 条（展示 ${sampled.length} 条）：\n${lines.join('\n')}`,
        summary: `拉取 ${args.start_date}~${args.end_date} 对话（${sampled.length}/${filtered.length} 条）`
      }
    }

    if (toolName === 'response_time_analysis') {
      const sampleSize = Math.min(Math.max(Number(args.sample_size || 1500), 100), 4000)
      const res = await wcdbService.getMessages(sessionId, sampleSize, 0)
      if (!res.success || !Array.isArray(res.messages) || res.messages.length < 4) {
        return { output: '消息样本不足，无法分析回复速度。', summary: '回复速度分析（样本不足）' }
      }
      const ordered = [...res.messages].reverse()
      const myDelays: number[] = []
      const otherDelays: number[] = []
      let prevSender: 'me' | 'other' | null = null
      let prevTs = 0

      for (const m of ordered) {
        const ts = Number(m.create_time ?? m.createTime ?? 0)
        if (!ts) continue
        const isSend = Number(m.is_send ?? m.computed_is_send ?? m.isSend) === 1
        const cur: 'me' | 'other' = isSend ? 'me' : 'other'
        if (prevSender && prevSender !== cur && ts >= prevTs) {
          const diff = ts - prevTs
          // 超过 4 小时视为新会话开场，不计入单次回复延迟
          if (diff >= 0 && diff <= 4 * 3600) {
            if (cur === 'me') myDelays.push(diff)
            else otherDelays.push(diff)
          }
        }
        prevSender = cur
        prevTs = ts
      }

      const calcStats = (arr: number[]) => {
        if (arr.length === 0) return { count: 0, median: '无数据', avg: '无数据' }
        const sorted = [...arr].sort((a, b) => a - b)
        const median = sorted[Math.floor(sorted.length / 2)]
        const avg = sorted.reduce((a, b) => a + b, 0) / sorted.length
        return { count: sorted.length, median: formatDurationZh(median), avg: formatDurationZh(avg) }
      }

      const myStat = calcStats(myDelays)
      const otherStat = calcStats(otherDelays)
      return {
        output: JSON.stringify({
          sampleMessages: ordered.length,
          me: myStat,
          [sessionName]: otherStat
        }),
        summary: `回复速度分析（我中位 ${myStat.median} / 对方中位 ${otherStat.median}）`
      }
    }

    if (toolName === 'unanswered_messages') {
      const days = Math.min(Math.max(Number(args.days || 14), 1), 90)
      const startSec = Math.floor(Date.now() / 1000) - days * 86400
      const res = await wcdbService.getNewMessages(sessionId, startSec, 1500)
      const ordered = (res.success && Array.isArray(res.messages) ? res.messages : [])
        .sort((a: any, b: any) => Number(a.create_time ?? a.createTime ?? 0) - Number(b.create_time ?? b.createTime ?? 0))

      const gaps: Array<{ time: string; sender: string; content: string; gapHours: number }> = []
      for (let i = 0; i < ordered.length - 1; i++) {
        const cur = ordered[i]
        const next = ordered[i + 1]
        const t1 = Number(cur.create_time ?? cur.createTime ?? 0)
        const t2 = Number(next.create_time ?? next.createTime ?? 0)
        const s1 = Number(cur.is_send ?? cur.computed_is_send ?? cur.isSend) === 1
        const s2 = Number(next.is_send ?? next.computed_is_send ?? next.isSend) === 1
        // 同一人发出后，超过 3 小时才有下一条（且非凌晨 0-7 点正常睡觉）
        const h1 = new Date(t1 * 1000).getHours()
        if (s1 !== s2 && t2 - t1 >= 3 * 3600 && h1 >= 8 && h1 <= 22) {
          const text = String(cur.message_content ?? cur.parsed_content ?? cur.content ?? '').replace(/\s+/g, ' ').trim()
          gaps.push({
            time: formatMsgTime(t1),
            sender: s1 ? '我' : sessionName,
            content: text.slice(0, 120) || '[非文本]',
            gapHours: Math.round(((t2 - t1) / 3600) * 10) / 10
          })
        }
      }
      return {
        output: JSON.stringify({
          daysAnalyzed: days,
          totalMessagesInPeriod: ordered.length,
          longGapCount: gaps.length,
          samples: gaps.slice(-15)
        }),
        summary: `近 ${days} 天长时间未回复检测（${gaps.length} 次）`
      }
    }

    if (toolName === 'get_time_stats') {
      const res = await wcdbService.getMessages(sessionId, 1500, 0)
      if (!res.success || !Array.isArray(res.messages) || res.messages.length === 0) {
        return { output: '暂无足够消息进行时段统计。', summary: '统计活跃时段（无数据）' }
      }
      const hours = new Array<number>(24).fill(0)
      let sent = 0
      let recv = 0
      let lateNight = 0
      for (const m of res.messages) {
        const ts = Number(m.create_time ?? m.createTime ?? 0)
        if (ts > 0) {
          const h = new Date(ts * 1000).getHours()
          hours[h] += 1
          if (h >= 0 && h <= 4) lateNight++
        }
        const isSend = Number(m.is_send ?? m.computed_is_send ?? m.isSend) === 1
        if (isSend) sent++
        else recv++
      }
      const topHours = hours
        .map((c, h) => ({ h, c }))
        .sort((a, b) => b.c - a.c)
        .slice(0, 6)
        .map((x) => `${String(x.h).padStart(2, '0')}:00(${x.c}条)`)
        .join('、')
      return {
        output: JSON.stringify({
          sampleMessages: res.messages.length,
          sentByMe: sent,
          receivedFromOthers: recv,
          lateNightMessages00To04: lateNight,
          lateNightRatio: `${Math.round((lateNight / res.messages.length) * 1000) / 10}%`,
          topActiveHours: topHours
        }),
        summary: `统计近期 ${res.messages.length} 条消息 24h 活跃分布`
      }
    }

    if (toolName === 'memory_write') {
      const content = String(args.content || '').trim()
      const scope = args.scope === 'global' ? 'global' : 'session'
      const added = this.addMemory(sessionId, content, 'ai', scope)
      if (!added.success) {
        return { output: `记忆保存失败：${added.error}`, summary: '沉淀记忆失败' }
      }
      return { output: `已沉淀到长期记忆（${scope}）：${content}`, summary: '沉淀长期记忆' }
    }

    return { output: `未知工具：${toolName}`, summary: `调用 ${toolName}` }
  }

  async sendMessage(
    params: {
      requestId?: string
      sessionId: string
      sessionName: string
      assistantId: string
      threadId?: string
      prompt: string
      model?: string
    },
    onStream?: (event: AIChatStreamEvent) => void
  ): Promise<{ success: boolean; thread?: AIChatThread; error?: string }> {
    const requestId = params.requestId || `req_${Date.now()}`
    const emit = (ev: Omit<AIChatStreamEvent, 'requestId'>) => {
      onStream?.({ requestId, ...ev })
    }

    try {
      const cfg = this.getAiConfig()
      const preferredModel = String(params.model || this.config.get('aiModelFeatureAiChat') || cfg.model).trim() || cfg.model
      const maxTokens = cfg.maxTokens
      const status = this.getStatus()
      if (!status.configured) {
        return { success: false, error: '尚未配置 AI 模型，请先前往「设置 -> AI 配置」填写 API 地址与密钥。' }
      }

      const assistants = this.listAssistants()
      const assistant = assistants.find((a) => a.id === params.assistantId) || BUILTIN_AI_ASSISTANTS[0]
      const store = this.loadStore()

      let thread = params.threadId
        ? store.threads.find((t) => t.id === params.threadId)
        : undefined

      const now = Date.now()
      if (!thread) {
        thread = {
          id: `th_${now}_${Math.random().toString(36).slice(2, 7)}`,
          sessionId: params.sessionId,
          sessionName: params.sessionName,
          assistantId: assistant.id,
          title: params.prompt.slice(0, 28) || '新对话',
          messages: [],
          createdAt: now,
          updatedAt: now
        }
        store.threads.push(thread)
      }

      const userMsg: AIChatMessage = {
        id: `msg_${now}_u`,
        role: 'user',
        content: params.prompt,
        createdAt: now
      }
      thread.messages.push(userMsg)
      thread.updatedAt = now
      this.saveStore()

      emit({ type: 'status', text: '正在加载会话数据快照与长期记忆...' })

      // 启动数据快照（对齐 ChatLab DataSnapshot）
      const countRes = await wcdbService.getMessageCount(params.sessionId)
      const totalMsgs = countRes.success ? (countRes.count || 0) : 0
      const isGroup = params.sessionId.endsWith('@chatroom')

      const memories = this.listMemories(params.sessionId, 'all')
      const memorySection = memories.length > 0
        ? `\n\n## 已沉淀的长期记忆\n${memories.slice(0, 20).map((m) => `- [${m.scope === 'global' ? '全局' : '当前对象'}/${m.source === 'ai' ? 'AI线索' : '用户确认'}] ${m.content}`).join('\n')}`
        : ''

      const todayStr = new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' })
      const systemContent = `${assistant.systemPrompt}

## 当前会话数据快照
- 当前日期：${todayStr}
- 分析对象：「${params.sessionName}」（${isGroup ? '群聊' : '私聊'}，sessionId: ${params.sessionId}）
- 本地总消息数：${totalMsgs.toLocaleString()} 条
- 工具调用上限：最多 ${DEFAULT_MAX_TOOL_ROUNDS} 轮。请充分使用工具取证后再输出完整、深入、有原话引用的最终分析，不要敷衍或半途截断。${memorySection}`

      const apiMessages: any[] = [
        { role: 'system', content: systemContent },
        ...thread.messages.slice(-14).map((m) => ({ role: m.role, content: m.content }))
      ]

      const toolSteps: AIChatToolStep[] = []
      const tools = this.getToolDefinitions()
      const toolLabelMap: Record<string, string> = {
        get_chat_overview: '获取会话总体概览',
        get_daily_activity_trend: '分析按日消息趋势与低谷期',
        get_recent_messages: '读取最近聊天记录',
        deep_search_messages: '全历史深度关键词扫描',
        get_message_context: '调取关键时间点上下文现场',
        get_messages_by_time_range: '拉取指定日期区间对话',
        response_time_analysis: '计算双方回复速度中位数',
        unanswered_messages: '检测未回复与长时间中断片段',
        get_time_stats: '统计 24 小时活跃时段分布',
        memory_write: '沉淀长期记忆'
      }
      let finalReply = ''

      for (let round = 0; round < DEFAULT_MAX_TOOL_ROUNDS; round++) {
        emit({ type: 'round', round: round + 1, maxRounds: DEFAULT_MAX_TOOL_ROUNDS })
        const isLastRound = round === DEFAULT_MAX_TOOL_ROUNDS - 1
        if (isLastRound) {
          apiMessages.push({
            role: 'user',
            content: '请基于已收集到的全部证据，直接输出完整、结构清晰的最终分析报告。'
          })
        }

        let streamed: { content: string; tool_calls: any[] }
        try {
          streamed = await this.requestChatCompletionStream(
            {
              model: preferredModel,
              messages: apiMessages,
              ...(isLastRound ? {} : { tools, tool_choice: 'auto' }),
              max_tokens: maxTokens,
              temperature: 0.7
            },
            (chunk) => {
              emit({ type: 'delta', text: chunk })
            }
          )
        } catch (toolErr: any) {
          if (round === 0) {
            emit({ type: 'tool_start', toolName: 'get_chat_overview', summary: '获取会话总体概览...' })
            const overview = await this.executeTool(params.sessionId, params.sessionName, 'get_chat_overview', {})
            toolSteps.push({ toolName: 'get_chat_overview', summary: overview.summary, status: 'done' })
            emit({ type: 'tool_done', toolName: 'get_chat_overview', summary: overview.summary })

            emit({ type: 'tool_start', toolName: 'get_recent_messages', summary: '读取最近 80 条聊天记录...' })
            const recent = await this.executeTool(params.sessionId, params.sessionName, 'get_recent_messages', { limit: 80 })
            toolSteps.push({ toolName: 'get_recent_messages', summary: recent.summary, status: 'done' })
            emit({ type: 'tool_done', toolName: 'get_recent_messages', summary: recent.summary })

            apiMessages[0] = {
              role: 'system',
              content: `${systemContent}\n\n## 会话概览\n${overview.output}\n\n## 最近聊天记录\n${recent.output}`
            }
            streamed = await this.requestChatCompletionStream(
              {
                model: preferredModel,
                messages: apiMessages,
                max_tokens: maxTokens,
                temperature: 0.7
              },
              (chunk) => emit({ type: 'delta', text: chunk })
            )
          } else {
            throw toolErr
          }
        }

        const toolCalls = Array.isArray(streamed.tool_calls) ? streamed.tool_calls : []
        if (toolCalls.length === 0) {
          finalReply = String(streamed.content || '').trim()
          break
        }

        // 若模型在发起 tool_calls 前也输出了一小段过渡思考（如 ChatLab 里的阶段汇报），补个换行方便前端继续流式拼接
        if (streamed.content && streamed.content.trim()) {
          emit({ type: 'delta', text: '\n\n' })
        }

        apiMessages.push({
          role: 'assistant',
          content: streamed.content || null,
          tool_calls: toolCalls
        })

        for (const tc of toolCalls) {
          const fnName = String(tc.function?.name || '')
          let parsedArgs: Record<string, any> = {}
          try {
            parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}
          } catch { }

          const runningLabel = toolLabelMap[fnName] ? `正在${toolLabelMap[fnName]}...` : `正在调用 ${fnName}...`
          emit({ type: 'tool_start', toolName: fnName, summary: runningLabel })

          const execRes = await this.executeTool(params.sessionId, params.sessionName, fnName, parsedArgs)
          toolSteps.push({ toolName: fnName, summary: execRes.summary, status: 'done' })
          emit({ type: 'tool_done', toolName: fnName, summary: execRes.summary })

          apiMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: execRes.output
          })
        }
      }

      if (!finalReply) {
        finalReply = '已完成多轮聊天记录检索，但模型未返回有效文本回复，请重试。'
      }

      const assistantMsg: AIChatMessage = {
        id: `msg_${Date.now()}_a`,
        role: 'assistant',
        content: finalReply,
        createdAt: Date.now(),
        toolSteps: toolSteps.length > 0 ? toolSteps : undefined
      }
      thread.messages.push(assistantMsg)
      thread.updatedAt = Date.now()
      this.saveStore()

      emit({ type: 'done' })
      return { success: true, thread }
    } catch (e: any) {
      const errText = e instanceof Error ? e.message : String(e)
      emit({ type: 'error', error: errText })
      return { success: false, error: errText }
    }
  }
}

export const aiChatService = new AIChatService()
