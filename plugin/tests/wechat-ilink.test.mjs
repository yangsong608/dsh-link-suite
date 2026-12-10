import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { LinkDispatcher } from '../lib/im/dispatcher.js'
import {
  WeChatIlinkBot,
  decryptWechatMedia,
  detectImageFormat,
  parseWechatAesKey,
} from '../lib/im/wechat-ilink.js'

describe('im/wechat-ilink: QR login, long polling, whitelist, and context_token reply', () => {
  it('completes QR login, enforces owner-only whitelist, polls messages, and echoes context_token', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-link-wx-'))
    const sentPayloads = []
    let pollCount = 0

    const mockServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}

      res.writeHead(200, { 'content-type': 'application/json' })
      if (url.pathname === '/ilink/bot/get_bot_qrcode') {
        res.end(JSON.stringify({ qrcode: 'qr-tok-1', qrcode_img_content: 'https://weixin.qq.com/x/qr-tok-1' }))
        return
      }
      if (url.pathname === '/ilink/bot/get_qrcode_status') {
        res.end(JSON.stringify({
          status: 'confirmed',
          bot_token: 'bot-secret-token',
          ilink_bot_id: 'bot-001',
          ilink_user_id: 'owner-wx-001',
          baseurl: `http://127.0.0.1:${mockServer.address().port}`,
        }))
        return
      }
      if (url.pathname === '/ilink/bot/getupdates') {
        pollCount += 1
        if (pollCount === 1) {
          res.end(JSON.stringify({
            ret: 0,
            get_updates_buf: 'cursor-2',
            msgs: [
              // Unauthorized user should be ignored
              {
                message_id: 'm-stranger',
                from_user_id: 'stranger-999',
                context_token: 'ctx-stranger',
                item_list: [{ type: 1, text_item: { text: 'https://v.douyin.com/stranger/' } }],
              },
              // Owner message should be delivered
              {
                message_id: 'm-owner',
                from_user_id: 'owner-wx-001',
                context_token: 'ctx-owner-abc',
                item_list: [{ type: 1, text_item: { text: '看这个 https://v.douyin.com/owner123/' } }],
              },
            ],
          }))
          return
        }
        // Subsequent polls wait briefly
        await new Promise((r) => setTimeout(r, 80))
        res.end(JSON.stringify({ ret: 0, get_updates_buf: 'cursor-2', msgs: [] }))
        return
      }
      if (url.pathname === '/ilink/bot/sendmessage') {
        sentPayloads.push(body)
        res.end(JSON.stringify({ ret: 0 }))
        return
      }
      res.end(JSON.stringify({ ret: 0 }))
    })

    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${mockServer.address().port}`

    const received = []
    const bot = new WeChatIlinkBot({
      stateDir: tmpDir,
      apiBaseUrl: baseUrl,
      enabled: true,
      allowedUserIds: [],
      onMessage: async (msg) => {
        received.push(msg)
        await msg.reply('已收到链接！')
      },
    })

    try {
      const qr = await bot.requestQrCode()
      assert.equal(qr.qrcode, 'qr-tok-1')

      const st = await bot.pollQrStatus(qr.qrcode)
      assert.equal(st.status, 'confirmed')
      assert.equal(st.connected, true)

      // Wait for first poll + reply
      for (let i = 0; i < 30 && sentPayloads.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 40))
      }

      assert.equal(received.length, 1)
      assert.equal(received[0].fromUserId, 'owner-wx-001')
      assert.deepEqual(received[0].urls, ['https://v.douyin.com/owner123/'])
      assert.equal(sentPayloads.length, 1)
      assert.equal(sentPayloads[0].msg.context_token, 'ctx-owner-abc')
      assert.equal(sentPayloads[0].msg.to_user_id, 'owner-wx-001')

      // Credentials & cursor persisted with 0600 permissions
      const credsPath = path.join(tmpDir, 'wechat-bot.json')
      const mode = fs.statSync(credsPath).mode & 0o777
      assert.equal(mode, 0o600)
      const saved = JSON.parse(fs.readFileSync(credsPath, 'utf8'))
      assert.equal(saved.getUpdatesBuf, 'cursor-2')
    } finally {
      bot.dispose()
      mockServer.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('parses WeChat AES keys, decrypts AES-128-ECB image media, and dispatches image-only messages', async () => {
    const rawKey = crypto.randomBytes(16)
    const hexKey = rawKey.toString('hex')
    assert.deepEqual(parseWechatAesKey(hexKey), rawKey)
    assert.deepEqual(parseWechatAesKey(undefined, rawKey.toString('base64')), rawKey)
    assert.deepEqual(parseWechatAesKey(undefined, Buffer.from(hexKey, 'ascii').toString('base64')), rawKey)

    const samplePng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ])
    const cipher = crypto.createCipheriv('aes-128-ecb', rawKey, null)
    const encrypted = Buffer.concat([cipher.update(samplePng), cipher.final()])
    const decrypted = decryptWechatMedia(encrypted, rawKey)
    assert.deepEqual(decrypted, samplePng)
    assert.deepEqual(detectImageFormat(decrypted), { mimeType: 'image/png', ext: '.png' })

    // LinkDispatcher should route image-only messages to matching handlers and never fallback empty text
    let fallbackCalled = false
    const handledImages = []
    const dispatcher = new LinkDispatcher({
      fallbackHandler: async () => { fallbackCalled = true },
    })
    dispatcher.registerHandler({
      id: 'img-handler',
      name: 'Image Handler',
      priority: 10,
      match: (m) => Array.isArray(m.images) && m.images.length > 0,
      handle: async (m) => {
        handledImages.push(...(m.images ?? []))
        return { handled: true, immediateReply: 'saved' }
      },
    })

    const replies = []
    const res = await dispatcher.dispatch({
      channel: 'wechat',
      messageId: 'm-img-1',
      fromUserId: 'u-1',
      contextToken: 'ctx-img-1',
      text: '',
      urls: [],
      images: [{
        id: 'img-1',
        mimeType: 'image/png',
        filename: 'wx_1.png',
        dataBase64: samplePng.toString('base64'),
        sizeBytes: samplePng.length,
      }],
      receivedAt: new Date().toISOString(),
      reply: async (t) => { replies.push(t) },
    })
    assert.equal(res.handled, true)
    assert.equal(res.handlerId, 'img-handler')
    assert.equal(handledImages.length, 1)
    assert.deepEqual(replies, ['saved'])
    assert.equal(fallbackCalled, false)
  })
})
