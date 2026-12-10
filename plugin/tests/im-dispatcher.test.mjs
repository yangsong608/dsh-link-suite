import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { extractUrlsFromText, LinkDispatcher } from '../lib/im/dispatcher.js'

describe('im/dispatcher: pluggable LinkDispatcher', () => {
  it('routes by priority, deduplicates URLs within 5 min, handles builtins, and falls back to agent', async () => {
    const replies = []
    let resetUser = ''
    let fallbackText = ''

    const dispatcher = new LinkDispatcher({
      dedupWindowMs: 300_000,
      onResetSession: (uid) => { resetUser = uid },
      fallbackHandler: async (msg) => {
        fallbackText = msg.text
        await msg.reply('agent-ok')
      },
    })

    let videoCalls = 0
    dispatcher.registerHandler({
      id: 'dsh-video-kb',
      name: '视频知识库',
      description: '自动收录抖音/B站视频',
      priority: 10,
      match: (m) => m.urls.some((u) => /douyin\.com|bilibili\.com/i.test(u)),
      handle: async () => {
        videoCalls += 1
        return { handled: true, immediateReply: '✅ 已入队' }
      },
    })

    const mkMsg = (text, fromUserId = 'owner-1') => ({
      channel: 'wechat',
      messageId: 'm-' + Math.random(),
      fromUserId,
      contextToken: 'ctx-1',
      text,
      urls: extractUrlsFromText(text),
      receivedAt: new Date().toISOString(),
      reply: async (t) => { replies.push(t) },
    })

    // 1. Video link -> routed to dsh-video-kb
    const r1 = await dispatcher.dispatch(mkMsg('快看 https://v.douyin.com/abc123/ 干货'))
    assert.equal(r1.handled, true)
    assert.equal(r1.handlerId, 'dsh-video-kb')
    assert.equal(videoCalls, 1)
    assert.equal(replies.at(-1), '✅ 已入队')

    // 2. Duplicate URL within 5 min -> deduplicated without re-enqueuing
    const r2 = await dispatcher.dispatch(mkMsg('再发一次 https://v.douyin.com/abc123/'))
    assert.equal(r2.deduplicated, true)
    assert.equal(videoCalls, 1)
    assert.match(replies.at(-1), /去重/)

    // 3. Builtin /help, /whoami, /new
    await dispatcher.dispatch(mkMsg('/help'))
    assert.match(replies.at(-1), /视频知识库/)
    await dispatcher.dispatch(mkMsg('/whoami', 'wx_u_99'))
    assert.match(replies.at(-1), /wx_u_99/)
    await dispatcher.dispatch(mkMsg('/new', 'wx_u_99'))
    assert.equal(resetUser, 'wx_u_99')

    // 4. Plain text -> falls back to DSH Agent
    const r4 = await dispatcher.dispatch(mkMsg('帮我总结一下今天的任务'))
    assert.equal(r4.handlerId, 'dsh-agent')
    assert.equal(fallbackText, '帮我总结一下今天的任务')
    assert.equal(replies.at(-1), 'agent-ok')
  })
})
