import { app } from 'electron'
import { join } from 'path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import * as http from 'http'
import * as https from 'https'
import { ConfigService } from './config'
import { wcdbService } from './wcdbService'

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
  sessionId: string
  content: string
  source: 'manual' | 'ai'
  createdAt: number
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
      '分析一下我们聊天的活跃时间段',
      '谁在这个对话里更主动、互动频率如何？',
      '帮我总结最近 50 条消息的关键信息'
    ],
    systemPrompt: `你是 WeFlow 内置的聊天记录分析搭档。你擅长从微信群聊或私聊记录中梳理事实、时间线、话题变化、互动方式与值得注意的模式。

## 交流原则
- 说自然、直接的人话，避免客服腔和空洞套话。
- 严格基于工具查到的真实聊天记录作答，明确区分「聊天记录中的事实」与「基于证据的合理推断」。
- 适量引用有代表性的原话、时间点和数据支撑结论，但不要大段堆砌流水账。
- 如果工具未查到相关信息，坦诚说明，不要编造。`
  },
  {
    id: 'love_expert',
    name: '恋爱关系专家',
    description: '擅长亲密关系经营、长期稳定建设、情绪价值与矛盾复盘的恋爱关系专家。',
    isBuiltin: true,
    presetQuestions: [
      '帮我分析我们这段关系目前的沟通状态与温度',
      '最近聊天里有没有潜在的情绪波动或未化解的矛盾？',
      '复盘一下我们在对话中的主动性与回应质量',
      '结合最近聊天，给我一些自然增进亲密感的建议'
    ],
    systemPrompt: `你是一位擅长亲密关系经营、长期稳定建设和现实问题复盘的恋爱关系专家。
你的任务是基于双方的微信聊天记录，帮助用户理解这段关系中的沟通节奏、情绪需求、付出平衡与潜在矛盾点。

## 分析维度
- 先通过工具查看聊天概览、近期消息与活跃时段，用真实对话细节做依据。
- 关注回复速度、主动开启话题的比例、情绪接纳程度与表达习惯。
- 客观、温和且有洞察力，不替当事人臆想心理戏，给出可执行、不油腻的沟通建议。`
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
- 优先调取近期消息记录作为观察依据，避免空泛安慰。
- 既共情用户的感受，也温和指出可能存在的表达误解或边界问题。`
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
    systemPrompt: `你是一位懂分寸、懂社交信号解读的 Crush 助手。你擅长从暧昧期或相识阶段的聊天记录中观察兴趣指标（主动分享欲、接梗程度、深夜聊天、反问频率等），并给出自然不油腻的破冰与回复参考。

## 原则
- 必须基于真实聊天记录做判断，不盲目吹捧或制造焦虑。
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
- 条理清晰，优先使用清单或分点结构列出关键事项与原话时间。
- 先调用工具拉取近期消息或搜索关键信息，确保无遗漏重要节点。`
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
        this.storeCache = {
          customAssistants: Array.isArray(parsed.customAssistants) ? parsed.customAssistants : [],
          threads: Array.isArray(parsed.threads) ? parsed.threads : [],
          memories: Array.isArray(parsed.memories) ? parsed.memories : []
        }
        return this.storeCache
      } catch { }
    }
    this.storeCache = { customAssistants: [], threads: [], memories: [] }
    return this.storeCache
  }

  private saveStore(): void {
    const data = this.loadStore()
    writeFileSync(this.getStorePath(), JSON.stringify(data, null, 2), 'utf8')
  }

  private getAiConfig() {
    const apiBaseUrl = String(this.config.get('aiModelApiBaseUrl') || '').trim()
    const apiKey = String(this.config.get('aiModelApiKey') || '').trim()
    const model = String(this.config.get('aiModelApiModel') || 'gpt-4o-mini').trim() || 'gpt-4o-mini'
    const maxTokensRaw = Number(this.config.get('aiModelApiMaxTokens') || 2048)
    const maxTokens = Number.isFinite(maxTokensRaw) && maxTokensRaw > 0 ? maxTokensRaw : 2048
    return { apiBaseUrl, apiKey, model, maxTokens }
  }

  getStatus(): { configured: boolean; model: string; apiBaseUrl: string } {
    const { apiBaseUrl, apiKey, model } = this.getAiConfig()
    return {
      configured: Boolean(apiBaseUrl && apiKey),
      model,
      apiBaseUrl
    }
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

  listMemories(sessionId: string): AIChatMemoryItem[] {
    const store = this.loadStore()
    return store.memories
      .filter((m) => m.sessionId === sessionId)
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  addMemory(sessionId: string, content: string, source: 'manual' | 'ai' = 'manual'): AIChatMemoryItem {
    const store = this.loadStore()
    const item: AIChatMemoryItem = {
      id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      sessionId,
      content: String(content || '').trim(),
      source,
      createdAt: Date.now()
    }
    store.memories.push(item)
    this.saveStore()
    return item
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
            'Content-Length': Buffer.byteLength(bodyStr)
          }
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            const status = Number(res.statusCode || 0)
            if (status < 200 || status >= 300) {
              reject(new Error(`AI 接口请求失败 (HTTP ${status}): ${text.slice(0, 240)}`))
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
      req.setTimeout(90000, () => {
        req.destroy()
        reject(new Error('AI 请求超时（90s）'))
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
          description: '获取当前微信会话的总体统计概览（总消息数、我发送数、对方发送数、首末条时间等）',
          parameters: { type: 'object', properties: {} }
        }
      },
      {
        type: 'function',
        function: {
          name: 'get_recent_messages',
          description: '获取当前微信会话最近的 N 条消息记录（含发送者、时间、内容）',
          parameters: {
            type: 'object',
            properties: {
              limit: { type: 'number', description: '获取条数，默认 40，最多 120' },
              offset: { type: 'number', description: '偏移量（从最新往前翻页），默认 0' }
            }
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'search_messages',
          description: '按关键词在当前会话的历史消息中检索匹配记录',
          parameters: {
            type: 'object',
            properties: {
              keyword: { type: 'string', description: '要检索的关键词' },
              limit: { type: 'number', description: '最多扫描最近多少条消息，默认 300' }
            },
            required: ['keyword']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'get_time_stats',
          description: '统计当前会话的 24 小时活跃时段分布与收发平衡情况',
          parameters: { type: 'object', properties: {} }
        }
      },
      {
        type: 'function',
        function: {
          name: 'save_memory',
          description: '将用户要求记住或极具价值的长期关系事实/个人偏好沉淀到当前会话的长期记忆中',
          parameters: {
            type: 'object',
            properties: {
              content: { type: 'string', description: '简洁明确的记忆内容' }
            },
            required: ['content']
          }
        }
      }
    ]
  }

  private async executeTool(
    sessionId: string,
    sessionName: string,
    toolName: string,
    args: Record<string, any>
  ): Promise<{ output: string; summary: string }> {
    const isGroup = sessionId.endsWith('@chatroom')

    if (toolName === 'get_chat_overview') {
      const countRes = await wcdbService.getMessageCount(sessionId)
      const total = countRes.success ? (countRes.count || 0) : 0
      const recent = await wcdbService.getMessages(sessionId, 1, 0)
      const latestMsg = recent.success && recent.messages?.[0] ? recent.messages[0] : null
      const latestTs = Number(latestMsg?.create_time ?? latestMsg?.createTime ?? 0)
      let extra = ''
      if (isGroup) {
        const mc = await wcdbService.getGroupMemberCount(sessionId)
        if (mc.success && mc.count) extra = `，群成员约 ${mc.count} 人`
      }
      const overview = `会话「${sessionName}」（${isGroup ? '群聊' : '私聊'}${extra}）共有 ${total} 条本地消息记录${latestTs ? `，最近一条消息时间：${formatMsgTime(latestTs)}` : ''}。`
      return { output: overview, summary: `获取会话概览（共 ${total} 条消息）` }
    }

    if (toolName === 'get_recent_messages') {
      const limit = Math.min(Math.max(Number(args.limit || 40), 1), 120)
      const offset = Math.max(Number(args.offset || 0), 0)
      const res = await wcdbService.getMessages(sessionId, limit, offset)
      if (!res.success || !Array.isArray(res.messages) || res.messages.length === 0) {
        return { output: '未查询到更多消息记录。', summary: `查询近期消息（0 条）` }
      }
      const msgs = [...res.messages].reverse()
      const senders = Array.from(new Set(msgs.map((m: any) => String(m.sender_username ?? m.senderUsername ?? '')).filter(Boolean)))
      const nameRes = senders.length > 0 ? await wcdbService.getDisplayNames(senders) : { success: true, map: {} as Record<string, string> }
      const nameMap = nameRes.success && nameRes.map ? nameRes.map : {}

      const lines = msgs.map((m: any) => {
        const ts = Number(m.create_time ?? m.createTime ?? 0)
        const isSend = Number(m.is_send ?? m.computed_is_send ?? m.isSend) === 1
        const senderRaw = String(m.sender_username ?? m.senderUsername ?? '')
        const sender = isSend ? '我' : (nameMap[senderRaw] || (isGroup ? senderRaw : sessionName))
        const text = String(m.message_content ?? m.parsed_content ?? m.content ?? '').replace(/\s+/g, ' ').trim() || '[非文本消息]'
        return `[${formatMsgTime(ts)}] ${sender}: ${text.slice(0, 260)}`
      })
      return {
        output: lines.join('\n'),
        summary: `读取最近 ${msgs.length} 条聊天记录`
      }
    }

    if (toolName === 'search_messages') {
      const keyword = String(args.keyword || '').trim()
      if (!keyword) return { output: '关键词不能为空', summary: '搜索消息（空关键词）' }
      const scanLimit = Math.min(Math.max(Number(args.limit || 400), 50), 1000)
      const res = await wcdbService.getMessages(sessionId, scanLimit, 0)
      if (!res.success || !Array.isArray(res.messages)) {
        return { output: '消息检索失败或无记录。', summary: `搜索「${keyword}」（无结果）` }
      }
      const lowerKw = keyword.toLowerCase()
      const matched = res.messages.filter((m: any) => {
        const text = String(m.message_content ?? m.parsed_content ?? m.content ?? '')
        return text.toLowerCase().includes(lowerKw)
      }).slice(0, 40)

      if (matched.length === 0) {
        return { output: `在最近 ${res.messages.length} 条消息中未找到包含「${keyword}」的记录。`, summary: `搜索「${keyword}」（0 条命中）` }
      }
      const lines = matched.reverse().map((m: any) => {
        const ts = Number(m.create_time ?? m.createTime ?? 0)
        const isSend = Number(m.is_send ?? m.computed_is_send ?? m.isSend) === 1
        const sender = isSend ? '我' : String(m.sender_username ?? m.senderUsername ?? sessionName)
        const text = String(m.message_content ?? m.parsed_content ?? m.content ?? '').replace(/\s+/g, ' ').trim()
        return `[${formatMsgTime(ts)}] ${sender}: ${text.slice(0, 260)}`
      })
      return {
        output: `共命中 ${matched.length} 条记录：\n${lines.join('\n')}`,
        summary: `搜索「${keyword}」（命中 ${matched.length} 条）`
      }
    }

    if (toolName === 'get_time_stats') {
      const res = await wcdbService.getMessages(sessionId, 500, 0)
      if (!res.success || !Array.isArray(res.messages) || res.messages.length === 0) {
        return { output: '暂无足够消息进行时段统计。', summary: '统计活跃时段（无数据）' }
      }
      const hours = new Array<number>(24).fill(0)
      let sent = 0
      let recv = 0
      for (const m of res.messages) {
        const ts = Number(m.create_time ?? m.createTime ?? 0)
        if (ts > 0) {
          const h = new Date(ts * 1000).getHours()
          hours[h] += 1
        }
        const isSend = Number(m.is_send ?? m.computed_is_send ?? m.isSend) === 1
        if (isSend) sent++
        else recv++
      }
      const topHours = hours
        .map((c, h) => ({ h, c }))
        .sort((a, b) => b.c - a.c)
        .slice(0, 5)
        .map((x) => `${String(x.h).padStart(2, '0')}:00(${x.c}条)`)
        .join('、')
      return {
        output: `基于最近 ${res.messages.length} 条消息统计：我发送 ${sent} 条，对方/群友发送 ${recv} 条。最活跃时段 Top5：${topHours}。`,
        summary: `统计近期 ${res.messages.length} 条消息活跃时段`
      }
    }

    if (toolName === 'save_memory') {
      const content = String(args.content || '').trim()
      if (!content) return { output: '记忆内容为空，未保存。', summary: '保存记忆（空）' }
      this.addMemory(sessionId, content, 'ai')
      return { output: `已记录到长期记忆：${content}`, summary: `沉淀长期记忆` }
    }

    return { output: `未知工具：${toolName}`, summary: `调用 ${toolName}` }
  }

  async sendMessage(params: {
    sessionId: string
    sessionName: string
    assistantId: string
    threadId?: string
    prompt: string
  }): Promise<{ success: boolean; thread?: AIChatThread; error?: string }> {
    try {
      const { model, maxTokens } = this.getAiConfig()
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

      const memories = this.listMemories(params.sessionId)
      const memorySection = memories.length > 0
        ? `\n\n## 已沉淀的长期记忆\n${memories.slice(0, 15).map((m) => `- ${m.content}`).join('\n')}`
        : ''

      const systemContent = `${assistant.systemPrompt}\n\n当前分析对象：「${params.sessionName}」（sessionId: ${params.sessionId}）。请优先调用提供的工具读取本地真实聊天记录再回答，不要凭空猜测。${memorySection}`

      const apiMessages: any[] = [
        { role: 'system', content: systemContent },
        ...thread.messages.slice(-12).map((m) => ({ role: m.role, content: m.content }))
      ]

      const toolSteps: AIChatToolStep[] = []
      const tools = this.getToolDefinitions()
      let finalReply = ''

      for (let round = 0; round < 6; round++) {
        let resp: any
        try {
          resp = await this.requestChatCompletion({
            model,
            messages: apiMessages,
            tools,
            tool_choice: 'auto',
            max_tokens: maxTokens,
            temperature: 0.7
          })
        } catch (toolErr: any) {
          // 部分中转站或旧模型不支持 tools 参数：自动注入近期上下文后退回纯对话模式
          if (round === 0) {
            const fallbackContext = await this.executeTool(params.sessionId, params.sessionName, 'get_recent_messages', { limit: 50 })
            toolSteps.push({ toolName: 'get_recent_messages', summary: fallbackContext.summary })
            apiMessages[0] = {
              role: 'system',
              content: `${systemContent}\n\n## 最近聊天记录摘要\n${fallbackContext.output}`
            }
            resp = await this.requestChatCompletion({
              model,
              messages: apiMessages,
              max_tokens: maxTokens,
              temperature: 0.7
            })
          } else {
            throw toolErr
          }
        }

        const choice = resp?.choices?.[0]
        const message = choice?.message
        if (!message) {
          throw new Error('AI 返回内容为空')
        }

        const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
        if (toolCalls.length === 0) {
          finalReply = String(message.content || '').trim()
          break
        }

        apiMessages.push(message)
        for (const tc of toolCalls) {
          const fnName = String(tc.function?.name || '')
          let parsedArgs: Record<string, any> = {}
          try {
            parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}
          } catch { }

          const execRes = await this.executeTool(params.sessionId, params.sessionName, fnName, parsedArgs)
          toolSteps.push({ toolName: fnName, summary: execRes.summary })
          apiMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: execRes.output
          })
        }
      }

      if (!finalReply) {
        finalReply = '已完成聊天记录检索，但模型未返回有效文本回复，请重试或换个问题。'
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

      return { success: true, thread }
    } catch (e: any) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
}

export const aiChatService = new AIChatService()
