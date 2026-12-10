/**
 * 微信普通消息 → DSH SessionController 对话桥接器。
 *
 * 为每个授权微信用户维护一个持久化的 DSH sessionId，发普通文字时自动触发
 * DSH Agent 并汇总回复到微信；支持 `/new` 重置会话。
 */

import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { DshContext, SessionController, WorkspaceRegistry } from '../dsh.js'
import type { InboundImMessage } from './dispatcher.js'

export class WeChatAgentBridge {
  private readonly ctx: DshContext
  private readonly stateDir: string
  private readonly sessions = new Map<string, string>()

  constructor(ctx: DshContext, stateDir: string) {
    this.ctx = ctx
    this.stateDir = stateDir
  }

  private sessionsFile(): string {
    return join(this.stateDir, 'wechat-sessions.json')
  }

  async init(): Promise<void> {
    try {
      const raw = await fs.readFile(this.sessionsFile(), 'utf8')
      const parsed = JSON.parse(raw) as Record<string, string>
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v) this.sessions.set(k, v)
      }
    } catch {
      /* first boot */
    }
  }

  private async save(): Promise<void> {
    await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    const obj: Record<string, string> = {}
    for (const [k, v] of this.sessions.entries()) obj[k] = v
    await fs.writeFile(this.sessionsFile(), `${JSON.stringify(obj, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
  }

  async resetSession(fromUserId: string): Promise<void> {
    this.sessions.delete(fromUserId)
    await this.save()
  }

  private async ensureSession(sc: SessionController, fromUserId: string): Promise<string> {
    const existing = this.sessions.get(fromUserId)
    if (existing) return existing

    if (typeof sc.create === 'function') {
      const wsReg = this.ctx.get<WorkspaceRegistry>('workspaceRegistry', false)
      const firstWs = wsReg?.list?.()[0]
      const created = (await sc.create({
        ...(firstWs ? { workspaceId: String(firstWs.id) } : { cwd: process.cwd() }),
      })) as { sessionId?: string; id?: string } | undefined
      const sid = String(created?.sessionId ?? created?.id ?? '')
      if (sid) {
        this.sessions.set(fromUserId, sid)
        await this.save()
        return sid
      }
    }
    throw new Error('DSH SessionController 当前不可用或不支持创建会话')
  }

  async handleFallback(msg: InboundImMessage): Promise<void> {
    const sc = this.ctx.get<SessionController>('sessionController', false)
    if (!sc) {
      await msg.reply('⚠️ 当前 DSH 对话服务暂未就绪。你可以直接发送抖音/B站链接加入视频知识库，或发 /help 查看指令。')
      return
    }

    await msg.sendTyping?.()
    try {
      const sessionId = await this.ensureSession(sc, msg.fromUserId)
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 120_000)

      // 先挂 follow 再发 prompt，确保不错过首段输出
      const replyParts: string[] = []
      const followDone = (async () => {
        try {
          for await (const ev of sc.follow({ sessionId }, ac.signal)) {
            const rec = ev as Record<string, unknown>
            const kind = String(rec['kind'] ?? rec['type'] ?? '')
            if (kind === 'text-delta' && typeof rec['text'] === 'string') {
              replyParts.push(rec['text'])
            } else if (kind === 'chunk' && typeof rec['chunk'] === 'object' && rec['chunk'] !== null) {
              const ch = rec['chunk'] as Record<string, unknown>
              if (ch['type'] === 'text-delta' && typeof ch['text'] === 'string') {
                replyParts.push(ch['text'])
              }
            } else if (kind === 'turn/end' || kind === 'idle' || kind === 'finish') {
              break
            }
          }
        } catch {
          /* aborted or finished */
        }
      })()

      await sc.prompt(
        {
          sessionId,
          content: [{ type: 'text', text: msg.text }],
        },
        ac.signal,
      )
      await Promise.race([followDone, new Promise((r) => setTimeout(r, 90_000))])
      clearTimeout(timer)
      ac.abort()

      const finalText = replyParts.join('').trim()
      await msg.reply(finalText || '✅ 已收到并在 DSH 会话中执行完毕（可在电脑端 DSH 查看完整过程）。')
    } catch (err) {
      await msg.reply(`⚠️ DSH 对话执行失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }
}
