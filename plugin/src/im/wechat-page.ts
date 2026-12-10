/**
 * `/dsh-link/wechat` 本机微信机器人扫码绑定与分发状态页。
 */

export function renderWeChatSetupPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DSH Link · 微信机器人与链接分发</title>
  <style>
    :root { --bg:#16161e; --card:#1a1b26; --card2:#24283b; --line:#3b4261; --text:#c0caf5; --muted:#787c99; --accent:#7aa2f7; --green:#9ece6a; --amber:#e0af68; --red:#f7768e; }
    * { box-sizing:border-box; }
    body { margin:0; font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; background:var(--bg); color:var(--text); padding:28px 18px; }
    .wrap { max-width:760px; margin:0 auto; display:flex; flex-direction:column; gap:16px; }
    .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:18px 20px; display:flex; flex-direction:column; gap:12px; }
    .row { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; }
    .badge { padding:2px 9px; border-radius:999px; font-size:12px; border:1px solid var(--line); background:var(--card2); }
    .badge.ok { color:var(--green); border-color:rgba(158,206,106,.45); }
    .badge.warn { color:var(--amber); border-color:rgba(224,175,104,.45); }
    .btn { height:34px; padding:0 14px; border-radius:8px; border:1px solid var(--line); background:var(--card2); color:var(--text); cursor:pointer; font-size:13px; }
    .btn.primary { background:var(--accent); color:#11131a; border-color:var(--accent); font-weight:600; }
    .btn.danger { color:var(--red); border-color:rgba(247,118,142,.45); }
    .qr-box { display:flex; flex-direction:column; align-items:center; gap:10px; padding:16px; background:#fff; color:#111; border-radius:10px; width:fit-content; margin:0 auto; }
    .qr-box svg { width:220px; height:220px; display:block; }
    input { background:var(--card2); border:1px solid var(--line); border-radius:8px; color:var(--text); padding:7px 10px; font-size:13px; width:100%; }
    .muted { color:var(--muted); font-size:12.5px; }
    .log-item { padding:8px 10px; border-radius:8px; background:var(--card2); border:1px solid var(--line); font-size:12.5px; }
    .hidden { display:none !important; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="row">
        <div>
          <strong style="font-size:17px;">🤖 DSH Link · 微信机器人（iLink 官方长轮询）</strong>
          <div class="muted">一次扫码绑定：发抖音/B站链接自动进视频知识库队列，发普通文字直接聊 DSH</div>
        </div>
        <span id="statusBadge" class="badge warn">检测中...</span>
      </div>
      <div id="statusMeta" class="muted">正在读取状态...</div>
      <div class="row" style="justify-content:flex-start;">
        <button class="btn primary" id="btnStartQr" onclick="startQr()">生成微信登录二维码</button>
        <button class="btn" onclick="refreshStatus()">刷新状态</button>
        <button class="btn danger hidden" id="btnLogout" onclick="logoutWechat()">解绑退出</button>
      </div>
      <div id="qrWrap" class="hidden" style="text-align:center;">
        <div class="qr-box">
          <div id="qrSvg"></div>
          <div id="qrHint" style="font-size:12.5px;font-weight:600;">请用手机微信扫码确认授权</div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="row">
        <strong>🔌 已接入的跨插件链接分发器</strong>
        <span class="muted">通过 dshLinkRouter 软服务自动发现</span>
      </div>
      <div id="handlersList" style="display:flex;flex-direction:column;gap:8px;"></div>
    </div>

    <div class="card">
      <div class="row">
        <strong>🛡️ 安全白名单（默认仅响应扫码本人）</strong>
      </div>
      <div class="muted">如需允许其他联系人发链接，可让对方发 <code>/whoami</code> 获取微信 ID 后用逗号填入：</div>
      <div class="row">
        <input id="allowInput" placeholder="例如：user_id_1, user_id_2（留空=仅自己）" style="flex:1;" />
        <button class="btn primary" onclick="saveWhitelist()">保存白名单</button>
      </div>
    </div>

    <div class="card">
      <div class="row">
        <strong>📋 最近消息分发记录</strong>
      </div>
      <div id="logsList" style="display:flex;flex-direction:column;gap:6px;"></div>
    </div>
  </div>
  <script>
    let qrTimer = null
    async function refreshStatus() {
      const r = await fetch('/dsh-link/wechat/status').then(x => x.json())
      const st = r.status || {}
      const badge = document.getElementById('statusBadge')
      badge.textContent = st.connected ? (st.polling ? '✅ 在线长轮询中' : '已绑定（已暂停）') : '未绑定'
      badge.className = 'badge ' + (st.connected ? 'ok' : 'warn')
      document.getElementById('btnLogout').classList.toggle('hidden', !st.connected)
      document.getElementById('statusMeta').textContent = st.connected
        ? ('绑定账号：' + (st.ownerUserId || '-') + ' · Bot ID：' + (st.botId || '-') + (st.lastError ? ' · 最近异常：' + st.lastError : ''))
        : (st.lastError ? ('最近异常：' + st.lastError) : '尚未扫码绑定，点击下方按钮生成二维码（需微信已开通「我 → 设置 → 插件」机器人入口）')
      document.getElementById('allowInput').value = (st.allowedUserIds || []).join(', ')

      const handlers = r.handlers || []
      document.getElementById('handlersList').innerHTML = handlers.length
        ? handlers.map(h => '<div class="log-item"><strong>✅ ' + h.name + '</strong> <span class="muted">(' + h.id + ' · 优先级 ' + h.priority + ')</span><div class="muted">' + (h.description || '') + '</div></div>').join('')
        : '<div class="muted">暂未检测到已挂载的链接处理插件（安装并启用 dsh-video-kb 后会自动出现）</div>'

      const logs = r.logs || []
      document.getElementById('logsList').innerHTML = logs.length
        ? logs.map(l => '<div class="log-item"><strong>[' + l.handlerName + ']</strong> ' + (l.deduplicated ? '(去重) ' : '') + l.summary + '<div class="muted">' + l.at + ' · ' + l.fromUserId + '</div></div>').join('')
        : '<div class="muted">暂无转发记录</div>'
    }

    async function startQr() {
      if (qrTimer) { clearInterval(qrTimer); qrTimer = null }
      const btn = document.getElementById('btnStartQr')
      btn.disabled = true; btn.textContent = '生成中...'
      try {
        const r = await fetch('/dsh-link/wechat/qr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(x => x.json())
        if (r.error) { alert(r.error); return }
        document.getElementById('qrSvg').innerHTML = r.svg || ''
        document.getElementById('qrHint').textContent = '请用手机微信扫描二维码并确认授权'
        document.getElementById('qrWrap').classList.remove('hidden')
        const code = r.qrcode
        qrTimer = setInterval(async () => {
          const sr = await fetch('/dsh-link/wechat/qr/status?qrcode=' + encodeURIComponent(code)).then(x => x.json())
          if (sr.status === 'scaned') {
            document.getElementById('qrHint').textContent = '📱 已扫码，请在手机上点击确认...'
          } else if (sr.status === 'confirmed') {
            clearInterval(qrTimer); qrTimer = null
            document.getElementById('qrWrap').classList.add('hidden')
            refreshStatus()
          } else if (sr.status === 'expired') {
            clearInterval(qrTimer); qrTimer = null
            document.getElementById('qrHint').textContent = '二维码已过期，请重新生成'
          }
        }, 2000)
      } finally {
        btn.disabled = false; btn.textContent = '生成微信登录二维码'
      }
    }

    async function logoutWechat() {
      if (!confirm('确定要解绑并退出当前微信机器人吗？')) return
      await fetch('/dsh-link/wechat/logout', { method: 'POST' })
      refreshStatus()
    }

    async function saveWhitelist() {
      const ids = document.getElementById('allowInput').value.split(/[,，\\s]+/).map(s => s.trim()).filter(Boolean)
      await fetch('/dsh-link/wechat/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowedUserIds: ids }),
      })
      refreshStatus()
      alert('白名单已保存并立即生效')
    }

    refreshStatus()
  </script>
</body>
</html>`
}
