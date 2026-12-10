/**
 * 可插拔 IM 链接与消息分发注册表（dshLinkRouter）。
 *
 * 任何 DSH 插件（如 dsh-video-kb、dsh-knowledge-studio、dsh-decklab）都可以通过
 * `ctx.get('dshLinkRouter', false)?.registerHandler(...)` 动态接入，互不强依赖。
 */

export interface InboundImImage {
  readonly id: string
  readonly mimeType: string
  readonly filename: string
  readonly dataBase64: string
  readonly sizeBytes: number
}

export interface InboundImMessage {
  readonly channel: 'wechat'
  readonly messageId: string
  readonly fromUserId: string
  readonly contextToken: string
  readonly text: string
  readonly urls: readonly string[]
  readonly images?: readonly InboundImImage[]
  readonly receivedAt: string
  /** 向原微信对话回复文本（支持即时确认与异步完成回推） */
  reply(text: string): Promise<void>
  /** 可选：发送“正在输入”状态 */
  sendTyping?(): Promise<void>
}

export interface DispatchResult {
  readonly handled: boolean
  readonly handlerId?: string
  readonly immediateReply?: string
  readonly deduplicated?: boolean
}

export interface LinkDispatchHandler {
  readonly id: string
  readonly name: string
  readonly description?: string
  /** 数值越小优先级越高（视频链接处理器默认 10） */
  readonly priority: number
  match(msg: InboundImMessage): boolean
  handle(msg: InboundImMessage): Promise<{ handled: boolean; immediateReply?: string }>
}

export interface DispatchAuditEntry {
  readonly id: string
  readonly at: string
  readonly fromUserId: string
  readonly handlerId: string
  readonly handlerName: string
  readonly summary: string
  readonly deduplicated: boolean
}

const URL_RE = /https?:\/\/[^\s"'<>()[\]，。；！？]+/gi

export function extractUrlsFromText(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const m of text.matchAll(URL_RE)) {
    const cleaned = m[0].replace(/[.,;!?)]+$/, '')
    if (!seen.has(cleaned)) {
      seen.add(cleaned)
      out.push(cleaned)
    }
  }
  return out
}

export interface DshLinkRouterService {
  registerHandler(handler: LinkDispatchHandler): () => void
  listHandlers(): Array<{ id: string; name: string; description?: string; priority: number }>
  recentLogs(): readonly DispatchAuditEntry[]
  sendProactiveText?(toUserId: string, contextToken: string, text: string): Promise<boolean>
}

export class LinkDispatcher implements DshLinkRouterService {
  private readonly handlers: LinkDispatchHandler[] = []
  private readonly dedupCache = new Map<string, number>()
  private readonly logs: DispatchAuditEntry[] = []
  private readonly dedupWindowMs: number
  private readonly onResetSession?: (fromUserId: string) => Promise<void> | void
  private readonly fallbackHandler?: (msg: InboundImMessage) => Promise<void>
  private proactiveSender?: (toUserId: string, contextToken: string, text: string) => Promise<void>

  constructor(options?: {
    dedupWindowMs?: number
    onResetSession?: (fromUserId: string) => Promise<void> | void
    fallbackHandler?: (msg: InboundImMessage) => Promise<void>
  }) {
    this.dedupWindowMs = Math.max(0, options?.dedupWindowMs ?? 300_000)
    this.onResetSession = options?.onResetSession
    this.fallbackHandler = options?.fallbackHandler
  }

  setProactiveSender(sender: (toUserId: string, contextToken: string, text: string) => Promise<void>): void {
    this.proactiveSender = sender
  }

  async sendProactiveText(toUserId: string, contextToken: string, text: string): Promise<boolean> {
    if (!this.proactiveSender || !toUserId || !text) return false
    try {
      await this.proactiveSender(toUserId, contextToken || '', text)
      return true
    } catch {
      return false
    }
  }

  registerHandler(handler: LinkDispatchHandler): () => void {
    const existingIdx = this.handlers.findIndex((h) => h.id === handler.id)
    if (existingIdx !== -1) this.handlers.splice(existingIdx, 1)
    this.handlers.push(handler)
    this.handlers.sort((a, b) => a.priority - b.priority)
    return () => {
      const idx = this.handlers.findIndex((h) => h.id === handler.id)
      if (idx !== -1) this.handlers.splice(idx, 1)
    }
  }

  listHandlers(): Array<{ id: string; name: string; description?: string; priority: number }> {
    return this.handlers.map((h) => ({
      id: h.id,
      name: h.name,
      ...(h.description ? { description: h.description } : {}),
      priority: h.priority,
    }))
  }

  recentLogs(): readonly DispatchAuditEntry[] {
    return this.logs.slice(0, 30)
  }

  private pushLog(entry: DispatchAuditEntry): void {
    this.logs.unshift(entry)
    if (this.logs.length > 50) this.logs.length = 50
  }

  private pruneDedup(now: number): void {
    if (this.dedupWindowMs <= 0) return
    for (const [k, ts] of this.dedupCache.entries()) {
      if (now - ts > this.dedupWindowMs) this.dedupCache.delete(k)
    }
  }

  async dispatch(msg: InboundImMessage): Promise<DispatchResult> {
    const trimmed = msg.text.trim()
    const imageCount = Array.isArray(msg.images) ? msg.images.length : 0
    if (!trimmed && imageCount === 0) return { handled: false }
    const logSummary = trimmed
      ? trimmed.slice(0, 60)
      : `[图片 x${imageCount}]`

    // 内置系统指令
    if (trimmed === '/help' || trimmed === '帮助') {
      const handlerLines = this.handlers.length > 0
        ? this.handlers.map((h) => `• ${h.name}${h.description ? `：${h.description}` : ''}`).join('\n')
        : '• 暂未检测到已挂载的链接处理插件'
      const helpText = [
        '🤖 DSH Link 微信助手已就绪',
        '',
        '【已接入插件分发能力】',
        handlerLines,
        '',
        '【常用指令】',
        '• 直接发抖音/B站/小红书/知乎/公众号链接 → 自动入队整理到多媒体知识库（加 #仅画面 强制纯画面；加 #看图 强制网页配图识图；加 #skill 或发 /skill <链接> 同时蒸馏 Skill）',
        '• /kb <任意互联网网址> [要求] → 解析博客/GitHub/文档等任意网页入库（发 /skill <网址> 同时蒸馏 Skill）',
        '• 单独发图片 → 仅存盘暂存，不自动解析',
        '• /kb [分析要求] → 解析暂存的图片（加 #skill 或发 /skill [要求] 同时蒸馏生成 Skill，支持 #拆单篇）',
        '• /kb-clear → 清空待解析暂存图片队列',
        '• /kb-status → 查看多媒体知识库队列状态',
        '• /kb-retry → 重试最近失败的任务',
        '• /new → 重置当前 DSH 对话会话',
        '• /whoami → 查看当前微信 ID（用于白名单配置）',
        '• 直接发其他文字 → 与电脑上的 DSH Agent 对话',
      ].join('\n')
      await msg.reply(helpText)
      return { handled: true, handlerId: 'builtin:help', immediateReply: helpText }
    }

    if (trimmed === '/whoami') {
      const text = `你的微信用户 ID：${msg.fromUserId}`
      await msg.reply(text)
      return { handled: true, handlerId: 'builtin:whoami', immediateReply: text }
    }

    if (trimmed === '/new') {
      await this.onResetSession?.(msg.fromUserId)
      const text = '✅ 已开启全新 DSH 对话会话，接下来的消息将在新上下文中执行。'
      await msg.reply(text)
      return { handled: true, handlerId: 'builtin:new', immediateReply: text }
    }

    // 匹配已注册插件处理器（按优先级）
    for (const handler of this.handlers) {
      let matched = false
      try {
        matched = handler.match(msg)
      } catch {
        matched = false
      }
      if (!matched) continue

      // 5 分钟 URL 去重（仅对含 URL 的消息生效，避免误拦截 /kb-status 等指令）
      if (this.dedupWindowMs > 0 && msg.urls.length > 0) {
        const now = Date.now()
        this.pruneDedup(now)
        const dedupKey = `${handler.id}::${msg.fromUserId}::${msg.urls[0]!.toLowerCase()}`
        const prev = this.dedupCache.get(dedupKey)
        if (prev !== undefined && now - prev <= this.dedupWindowMs) {
          const dupMsg = '⏳ 该链接刚刚已提交处理中，5 分钟内自动去重，无需重复发送。'
          await msg.reply(dupMsg)
          this.pushLog({
            id: msg.messageId,
            at: msg.receivedAt,
            fromUserId: msg.fromUserId,
            handlerId: handler.id,
            handlerName: handler.name,
            summary: trimmed.slice(0, 60),
            deduplicated: true,
          })
          return { handled: true, handlerId: handler.id, immediateReply: dupMsg, deduplicated: true }
        }
        this.dedupCache.set(dedupKey, now)
      }

      const res = await handler.handle(msg)
      if (res.handled) {
        if (res.immediateReply) {
          await msg.reply(res.immediateReply)
        }
        this.pushLog({
          id: msg.messageId,
          at: msg.receivedAt,
          fromUserId: msg.fromUserId,
          handlerId: handler.id,
          handlerName: handler.name,
          summary: logSummary,
          deduplicated: false,
        })
        return { handled: true, handlerId: handler.id, immediateReply: res.immediateReply }
      }
    }

    // 未命中专用链接处理器 → 仅纯文本消息回落给 DSH Agent 对话
    if (this.fallbackHandler && trimmed) {
      await this.fallbackHandler(msg)
      this.pushLog({
        id: msg.messageId,
        at: msg.receivedAt,
        fromUserId: msg.fromUserId,
        handlerId: 'dsh-agent',
        handlerName: 'DSH Agent 对话',
        summary: logSummary,
        deduplicated: false,
      })
      return { handled: true, handlerId: 'dsh-agent' }
    }

    return { handled: false }
  }
}
