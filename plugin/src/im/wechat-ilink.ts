/**
 * 微信官方 iLink 机器人长轮询客户端（零第三方依赖）。
 *
 * 协议端点（ilinkai.weixin.qq.com）：
 *   1. GET  /ilink/bot/get_bot_qrcode      获取扫码登录二维码
 *   2. GET  /ilink/bot/get_qrcode_status   轮询扫码确认状态（wait → scaned → confirmed）
 *   3. POST /ilink/bot/getupdates          长轮询拉取新消息（携带 get_updates_buf 游标）
 *   4. POST /ilink/bot/sendmessage         回复消息（透传 context_token）
 *   5. POST /ilink/bot/sendtyping          发送“正在输入”状态
 */

import crypto from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { Logger } from '../dsh.js'
import { extractUrlsFromText, type InboundImImage, type InboundImMessage } from './dispatcher.js'

const WECHAT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'

export interface WechatImageItemPayload {
  media?: {
    encrypt_query_param?: string
    encrypted_query_param?: string
    full_url?: string
    aes_key?: string
  }
  aeskey?: string
  url?: string
}

export function parseWechatAesKey(aesKeyHex?: string, mediaAesKey?: string): Buffer | null {
  const hexCandidate = aesKeyHex?.trim()
  if (hexCandidate && /^[0-9a-f]{32}$/i.test(hexCandidate)) {
    return Buffer.from(hexCandidate, 'hex')
  }
  const raw = mediaAesKey?.trim()
  if (!raw) return null
  if (/^[0-9a-f]{32}$/i.test(raw)) {
    return Buffer.from(raw, 'hex')
  }
  try {
    const decoded = Buffer.from(raw, 'base64')
    if (decoded.length === 16) return decoded
    if (decoded.length === 32) {
      const asAscii = decoded.toString('ascii')
      if (/^[0-9a-f]{32}$/i.test(asAscii)) {
        return Buffer.from(asAscii, 'hex')
      }
    }
  } catch { /* ignore */ }
  return null
}

export function decryptWechatMedia(ciphertext: Buffer, aesKey: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-128-ecb', aesKey, null)
  decipher.setAutoPadding(true)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

export function detectImageFormat(buf: Buffer): { mimeType: string; ext: string } | null {
  if (buf.length < 4) return null
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mimeType: 'image/png', ext: '.png' }
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: '.jpg' }
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { mimeType: 'image/gif', ext: '.gif' }
  }
  if (
    buf.length >= 12
    && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return { mimeType: 'image/webp', ext: '.webp' }
  }
  return null
}

export function buildWechatCdnDownloadUrl(item: WechatImageItemPayload): string | null {
  const direct = item.media?.full_url?.trim() || item.url?.trim()
  if (direct && /^https?:\/\//i.test(direct)) return direct
  const param = item.media?.encrypt_query_param?.trim() || item.media?.encrypted_query_param?.trim()
  if (!param) return null
  return `${WECHAT_CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(param)}`
}

export interface WeChatBotCredentials {
  readonly botToken: string
  readonly botId: string
  readonly ownerUserId: string
  readonly baseUrl: string
  readonly connectedAt: string
  getUpdatesBuf?: string
}

export interface WeChatQrSession {
  readonly qrcode: string
  readonly qrcodeUrl: string
  readonly createdAt: number
}

export type WeChatQrStatus = 'wait' | 'scaned' | 'confirmed' | 'expired' | 'error'

export interface WeChatBotStatus {
  readonly enabled: boolean
  readonly connected: boolean
  readonly polling: boolean
  readonly botId: string | null
  readonly ownerUserId: string | null
  readonly connectedAt: string | null
  readonly allowedUserIds: readonly string[]
  readonly lastError: string | null
  readonly lastPollAt: string | null
}

function splitChunks(text: string, maxLen = 1800): string[] {
  if (text.length <= maxLen) return [text]
  const out: string[] = []
  let rest = text
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n', maxLen)
    if (cut < maxLen * 0.5) cut = maxLen
    out.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).trimStart()
  }
  if (rest) out.push(rest)
  return out
}

export class WeChatIlinkBot {
  private readonly stateDir: string
  private readonly defaultBaseUrl: string
  private readonly logger?: Logger
  private readonly onMessage: (msg: InboundImMessage) => Promise<void>
  private allowedUserIds: string[]
  private enabled: boolean
  private creds: WeChatBotCredentials | null = null
  private pollAbort: AbortController | null = null
  private polling = false
  private lastError: string | null = null
  private lastPollAt: string | null = null
  private activeQr: WeChatQrSession | null = null

  constructor(opts: {
    stateDir: string
    apiBaseUrl: string
    enabled: boolean
    allowedUserIds: readonly string[]
    logger?: Logger
    onMessage: (msg: InboundImMessage) => Promise<void>
  }) {
    this.stateDir = opts.stateDir
    this.defaultBaseUrl = opts.apiBaseUrl.replace(/\/+$/, '')
    this.enabled = opts.enabled
    this.allowedUserIds = [...opts.allowedUserIds]
    this.logger = opts.logger
    this.onMessage = opts.onMessage
  }

  private credsFile(): string {
    return join(this.stateDir, 'wechat-bot.json')
  }

  async init(): Promise<void> {
    try {
      const raw = await fs.readFile(this.credsFile(), 'utf8')
      const parsed = JSON.parse(raw) as Partial<WeChatBotCredentials>
      if (parsed.botToken && parsed.ownerUserId) {
        this.creds = {
          botToken: parsed.botToken,
          botId: parsed.botId ?? '',
          ownerUserId: parsed.ownerUserId,
          baseUrl: (parsed.baseUrl ?? this.defaultBaseUrl).replace(/\/+$/, ''),
          connectedAt: parsed.connectedAt ?? new Date().toISOString(),
          getUpdatesBuf: parsed.getUpdatesBuf ?? '',
        }
        if (this.enabled) this.startPolling()
      }
    } catch {
      // 尚未扫码登录
    }
  }

  private async saveCreds(): Promise<void> {
    if (!this.creds) return
    await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    await fs.writeFile(this.credsFile(), `${JSON.stringify(this.creds, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
  }

  getStatus(): WeChatBotStatus {
    return {
      enabled: this.enabled,
      connected: Boolean(this.creds?.botToken),
      polling: this.polling,
      botId: this.creds?.botId ?? null,
      ownerUserId: this.creds?.ownerUserId ?? null,
      connectedAt: this.creds?.connectedAt ?? null,
      allowedUserIds: [...this.allowedUserIds],
      lastError: this.lastError,
      lastPollAt: this.lastPollAt,
    }
  }

  updateOptions(patch: { enabled?: boolean; allowedUserIds?: readonly string[] }): WeChatBotStatus {
    if (patch.allowedUserIds !== undefined) {
      this.allowedUserIds = patch.allowedUserIds.map((s) => s.trim()).filter(Boolean)
    }
    if (patch.enabled !== undefined) {
      this.enabled = patch.enabled
      if (!this.enabled) {
        this.stopPolling()
      } else if (this.creds?.botToken) {
        this.startPolling()
      }
    }
    return this.getStatus()
  }

  isUserAllowed(userId: string): boolean {
    if (!userId) return false
    if (this.creds?.ownerUserId && userId === this.creds.ownerUserId) return true
    return this.allowedUserIds.includes(userId)
  }

  private apiHeaders(token?: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'AuthorizationType': 'ilink_bot_token',
      'X-WECHAT-UIN': Buffer.from(String(Math.floor(Math.random() * 2 ** 32))).toString('base64'),
    }
    if (token) headers['Authorization'] = `Bearer ${token}`
    return headers
  }

  async requestQrCode(): Promise<WeChatQrSession> {
    const url = `${this.defaultBaseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`
    const resp = await fetch(url, {
      method: 'GET',
      headers: this.apiHeaders(),
      signal: AbortSignal.timeout(15_000),
    })
    if (!resp.ok) {
      throw new Error(`获取微信登录二维码失败 (${resp.status})：${await resp.text()}`)
    }
    const data = (await resp.json()) as {
      qrcode?: string
      qrcode_img_content?: string
      qrcode_url?: string
    }
    const qrcode = data.qrcode ?? ''
    const qrcodeUrl = data.qrcode_img_content ?? data.qrcode_url ?? ''
    if (!qrcode || !qrcodeUrl) {
      throw new Error('微信 iLink 接口返回二维码数据为空')
    }
    this.activeQr = { qrcode, qrcodeUrl, createdAt: Date.now() }
    this.lastError = null
    return this.activeQr
  }

  async pollQrStatus(qrcode?: string): Promise<{ status: WeChatQrStatus; connected: boolean; botId?: string; ownerUserId?: string }> {
    const code = qrcode || this.activeQr?.qrcode
    if (!code) return { status: 'expired', connected: Boolean(this.creds?.botToken) }

    const url = `${this.defaultBaseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(code)}`
    const resp = await fetch(url, {
      method: 'GET',
      headers: { ...this.apiHeaders(), 'iLink-App-ClientVersion': '1' },
      signal: AbortSignal.timeout(20_000),
    })
    if (!resp.ok) {
      return { status: 'error', connected: Boolean(this.creds?.botToken) }
    }
    const data = (await resp.json()) as {
      status?: WeChatQrStatus
      bot_token?: string
      ilink_bot_id?: string
      ilink_user_id?: string
      baseurl?: string
    }
    const status = data.status ?? 'wait'
    if (status === 'confirmed' && data.bot_token) {
      this.creds = {
        botToken: data.bot_token,
        botId: data.ilink_bot_id ?? '',
        ownerUserId: data.ilink_user_id ?? '',
        baseUrl: (data.baseurl || this.defaultBaseUrl).replace(/\/+$/, ''),
        connectedAt: new Date().toISOString(),
        getUpdatesBuf: '',
      }
      this.activeQr = null
      this.enabled = true
      this.lastError = null
      await this.saveCreds()
      this.startPolling()
      return {
        status: 'confirmed',
        connected: true,
        botId: this.creds.botId,
        ownerUserId: this.creds.ownerUserId,
      }
    }
    if (status === 'expired') this.activeQr = null
    return { status, connected: Boolean(this.creds?.botToken) }
  }

  async logout(): Promise<void> {
    this.stopPolling()
    this.creds = null
    this.activeQr = null
    this.lastError = null
    try { await fs.unlink(this.credsFile()) } catch { /* ignore */ }
  }

  startPolling(): void {
    if (this.polling || !this.creds?.botToken || !this.enabled) return
    this.pollAbort = new AbortController()
    this.polling = true
    void this.runPollLoop(this.pollAbort.signal)
  }

  stopPolling(): void {
    this.polling = false
    if (this.pollAbort) {
      this.pollAbort.abort()
      this.pollAbort = null
    }
  }

  private async runPollLoop(signal: AbortSignal): Promise<void> {
    let backoffMs = 1000
    while (!signal.aborted && this.creds?.botToken && this.enabled) {
      try {
        const creds = this.creds
        const resp = await fetch(`${creds.baseUrl}/ilink/bot/getupdates`, {
          method: 'POST',
          headers: this.apiHeaders(creds.botToken),
          body: JSON.stringify({
            get_updates_buf: creds.getUpdatesBuf ?? '',
            base_info: { channel_version: '1.0.0' },
          }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
        })
        this.lastPollAt = new Date().toISOString()

        if (!resp.ok) {
          throw new Error(`getupdates HTTP ${resp.status}`)
        }
        const data = (await resp.json()) as {
          ret?: number
          errcode?: number
          errmsg?: string
          get_updates_buf?: string
          msgs?: Array<{
            message_id?: string | number
            from_user_id?: string
            context_token?: string
            item_list?: Array<{
              type?: number
              text_item?: { text?: string }
              image_item?: WechatImageItemPayload
            }>
          }>
        }

        if (typeof data.get_updates_buf === 'string' && data.get_updates_buf !== creds.getUpdatesBuf) {
          creds.getUpdatesBuf = data.get_updates_buf
          await this.saveCreds()
        }

        if (data.errcode === -14) {
          this.lastError = '微信登录会话已过期，请重新扫码绑定'
          this.logger?.warn('[dsh-link:wechat] 会话已过期 (errcode=-14)，停止轮询')
          break
        }

        this.lastError = null
        backoffMs = 1000

        const msgs = Array.isArray(data.msgs) ? data.msgs : []
        for (const raw of msgs) {
          const fromUserId = String(raw.from_user_id ?? '')
          const contextToken = String(raw.context_token ?? '')
          if (!fromUserId) continue

          if (!this.isUserAllowed(fromUserId)) {
            this.logger?.debug?.('[dsh-link:wechat] 忽略未授权用户消息：%s', fromUserId)
            continue
          }

          const items = raw.item_list ?? []
          const textParts = items
            .map((it) => it.text_item?.text ?? '')
            .filter(Boolean)
          const text = textParts.join('\n').trim()

          const imageItems = items
            .filter((it) => (it.type === 2 || Boolean(it.image_item)) && it.image_item)
            .map((it) => it.image_item!)

          if (!text && imageItems.length === 0) continue

          const images: InboundImImage[] = []
          for (let i = 0; i < imageItems.length; i++) {
            const downloaded = await this.downloadImageItem(imageItems[i]!, String(raw.message_id ?? Date.now()), i)
            if (downloaded) images.push(downloaded)
          }

          if (!text && images.length === 0) continue

          const inbound: InboundImMessage = {
            channel: 'wechat',
            messageId: String(raw.message_id ?? crypto.randomUUID()),
            fromUserId,
            contextToken,
            text,
            urls: extractUrlsFromText(text),
            ...(images.length > 0 ? { images } : {}),
            receivedAt: new Date().toISOString(),
            reply: (replyText: string) => this.sendMessage(fromUserId, contextToken, replyText),
            sendTyping: () => this.sendTyping(fromUserId, contextToken),
          }

          void this.onMessage(inbound).catch((err) => {
            this.logger?.warn('[dsh-link:wechat] 处理消息失败：%s', err instanceof Error ? err.message : String(err))
          })
        }
      } catch (err) {
        if (signal.aborted) break
        const msg = err instanceof Error ? err.message : String(err)
        // 正常长轮询超时直接进入下一轮
        if (/TimeoutError|aborted/i.test(msg)) continue
        this.lastError = msg
        this.logger?.warn('[dsh-link:wechat] 轮询异常（%dms 后重试）：%s', backoffMs, msg)
        await new Promise((r) => setTimeout(r, backoffMs))
        backoffMs = Math.min(backoffMs * 2, 30_000)
      }
    }
    this.polling = false
  }

  private async downloadImageItem(
    item: WechatImageItemPayload,
    msgId: string,
    index: number,
  ): Promise<InboundImImage | null> {
    const url = buildWechatCdnDownloadUrl(item)
    if (!url) {
      this.logger?.warn('[dsh-link:wechat] 图片消息缺少 CDN 下载参数，已跳过')
      return null
    }
    try {
      const resp = await fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(25_000),
      })
      if (!resp.ok) {
        this.logger?.warn('[dsh-link:wechat] 下载微信图片失败：HTTP %d', resp.status)
        return null
      }
      const rawBuf = Buffer.from(await resp.arrayBuffer())
      if (rawBuf.length === 0) return null

      let plainBuf: Buffer = rawBuf
      const aesKey = parseWechatAesKey(item.aeskey, item.media?.aes_key)
      if (aesKey) {
        try {
          plainBuf = decryptWechatMedia(rawBuf, aesKey)
        } catch (err) {
          // 如果原始字节本身已经是未加密图片，则直接保留；否则记录告警并跳过
          if (!detectImageFormat(rawBuf)) {
            this.logger?.warn('[dsh-link:wechat] 解密微信图片失败：%s', err instanceof Error ? err.message : String(err))
            return null
          }
        }
      }

      const fmt = detectImageFormat(plainBuf) ?? { mimeType: 'image/jpeg', ext: '.jpg' }
      return {
        id: `${msgId}_${index}`,
        mimeType: fmt.mimeType,
        filename: `wx_${msgId}_${index + 1}${fmt.ext}`,
        dataBase64: plainBuf.toString('base64'),
        sizeBytes: plainBuf.length,
      }
    } catch (err) {
      this.logger?.warn('[dsh-link:wechat] 获取微信图片异常：%s', err instanceof Error ? err.message : String(err))
      return null
    }
  }

  async sendTyping(toUserId: string, contextToken: string): Promise<void> {
    if (!this.creds?.botToken) return
    try {
      await fetch(`${this.creds.baseUrl}/ilink/bot/sendtyping`, {
        method: 'POST',
        headers: this.apiHeaders(this.creds.botToken),
        body: JSON.stringify({
          ilink_user_id: toUserId,
          typing_ticket: contextToken,
          status: 1,
          base_info: { channel_version: '1.0.0' },
        }),
        signal: AbortSignal.timeout(5_000),
      })
    } catch {
      /* typing indicator is best-effort */
    }
  }

  async sendMessage(toUserId: string, contextToken: string, text: string): Promise<void> {
    if (!this.creds?.botToken || !text.trim()) return
    const chunks = splitChunks(text.trim(), 1800)
    for (const chunk of chunks) {
      const resp = await fetch(`${this.creds.baseUrl}/ilink/bot/sendmessage`, {
        method: 'POST',
        headers: this.apiHeaders(this.creds.botToken),
        body: JSON.stringify({
          msg: {
            from_user_id: '',
            to_user_id: toUserId,
            client_id: `dsh-link-${crypto.randomUUID()}`,
            message_type: 2,
            message_state: 2,
            context_token: contextToken,
            item_list: [{ type: 1, text_item: { text: chunk } }],
          },
          base_info: { channel_version: '1.0.0' },
        }),
        signal: AbortSignal.timeout(15_000),
      })
      if (!resp.ok) {
        throw new Error(`sendmessage HTTP ${resp.status}: ${await resp.text()}`)
      }
    }
  }

  dispose(): void {
    this.stopPolling()
  }
}
