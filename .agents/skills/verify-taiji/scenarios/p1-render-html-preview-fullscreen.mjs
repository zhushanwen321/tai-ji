/**
 * p1-render-html-preview-fullscreen —— HTML 内联预览的全屏 Dialog 与「在浏览器打开」一键入口
 * （chat-html-support 续作：fix-chat-html-full-screen）。
 *
 * 装配：faux（真 Electron + 真 pi 子进程 + 假 LLM 演员，零 token）。会话 cwd 用 mkdtemp
 * 自建临时目录，HTML 落在 `<cwd>/.tmp/`（会话项目 `.tmp/` 子树是读/预检通道的白名单域，
 * 与 artifacts 产物子树同族）——避免产物 sessionId 在 faux 脚本里不可知的时序问题。
 *
 * cwd 用 `os.tmpdir()`：macOS 上它是 `/var/...`，而真实路径是 `/private/var/...`（符号
 * 链接父目录）——本剧本同时充当 `.tmp` 准入 realpath 复核的回归样本：复核必须按同一会话
 * cwd 的真实形态比对，而不是用真实路径重算 encodeCwd（后者会与 pi 会话目录名不匹配）。
 *
 * 覆盖链路：
 *   A：html-preview-inline 正常态（非降级）→ html-preview-frame 挂载（sandbox=allow-scripts）
 *   A：点全屏 → html-preview-fullscreen-dialog 出现、内联 iframe 卸载；关闭 → 内联恢复
 *   A：点「在浏览器打开」→ 无 html-preview-open-error（主进程 IPC 回执 ok）
 *   C：`.tmp/verify-fullscreen.html` 落盘（内容 = 场景写入）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>verify-fullscreen</title></head>
<body style="font-family: system-ui; padding: 24px">
  <h1 data-verify="fullscreen">HTML-PREVIEW-FULLSCREEN-OK</h1>
  <p>inline preview + fullscreen dialog verification artifact.</p>
</body></html>
`

export const meta = {
  id: 'p1-render-html-preview-fullscreen',
  priority: 'P1',
  title: 'HTML 预览：全屏 Dialog + 在浏览器打开（A 通道交互 + 主进程 IPC 回执）',
  covers: [
    'env.launch', 'env.ready', 'env.isolation',
    'session.create', 'chat.send', 'chat.wait',
    'render.markdown', 'render.html-preview',
  ],
  requires: ['faux'],
  estimateSec: 120,
  faux: {
    responses: [
      {
        text: 'HTML-PREVIEW-FULLSCREEN-END\n\n```html-preview\n.tmp/verify-fullscreen.html\n```',
        stopReason: 'stop',
      },
    ],
  },
  provable: [
    'A：html-preview-inline 正常态（预检通过，非 html-preview-degraded）',
    'A：html-preview-frame 挂载且 sandbox = allow-scripts（不含 allow-same-origin）',
    'A：点全屏 → html-preview-fullscreen-dialog 可见、html-preview-fullscreen-frame 挂载、内联 iframe 卸载（单实例）',
    'A：关闭全屏 → Dialog 消失、内联 iframe 恢复',
    'A：点「在浏览器打开」→ 无 html-preview-open-error（主进程 open-in-browser 返回 ok）',
    'C：<cwd>/.tmp/verify-fullscreen.html 落盘且内容 = 场景写入',
  ],
  notProvable: [
    'iframe 内脚本执行结果（opaque origin，父页面读不到 contentDocument）',
    '系统浏览器真的把 HTML 渲染出来（只能证 shell.openPath 回执 ok，浏览器侧归人工/系统日志）',
    '全屏 Dialog 的像素级视觉（归 e2e-visual 像素轨）',
  ],
}

async function pollBodyHtml(ui, needle, { timeoutMs = 30_000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs
  let html = ''
  while (Date.now() < deadline) {
    html = await ui.html('css=body')
    if (html.includes(needle)) return html
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return html
}

export async function run(ctx) {
  const { protocol, ev, log, instance } = ctx
  const ui = ctx.ui
  const page = await instance.page()
  const gotchas = [
    'html-preview 围栏内容只是路径（不是 HTML 源码）；相对路径按 resourceBaseDir ?? session cwd 解析',
    '读/预检通道白名单 = 会话产物子树 + 会话项目 .tmp/ 子树；cwd 其它路径会 out_of_whitelist 降级',
    '协议建的 session 不改变 renderer 激活态：A 通道断言前必须点侧栏会话行（css=.session-item）',
    'faux 队列 per-pi 进程一次加载：本剧本单步响应，首轮消费后耗尽',
  ]

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'taiji-verify-html-preview-'))
  const artifactPath = path.join(cwd, '.tmp', 'verify-fullscreen.html')
  fs.mkdirSync(path.dirname(artifactPath), { recursive: true })
  fs.writeFileSync(artifactPath, HTML, 'utf8')
  log(`临时会话 cwd=${cwd} artifact=${artifactPath}`)

  try {
    const created = await protocol.call('session.create', { cwd, label: 'p1-render-html-preview' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error(`session.create 未返回 sessionId：${JSON.stringify(created).slice(0, 200)}`)
    await protocol.subscribe(sid)
    // 侧栏默认项目区默认收起（会话行在收起区内不可见）：先展开默认项目区再点会话行。
    // data-expanded 是事实源（不线性猜测开合态）；仅在收起时点 anchor 展开。
    await ui.expectVisible('testid=default-project-head', { timeoutMs: 30_000 })
    const defaultHead = page.locator('[data-testid="default-project-head"]')
    const defaultExpanded = await defaultHead.getAttribute('data-expanded')
    if (defaultExpanded !== 'true') {
      await ui.click('testid=default-project-anchor')
    }
    await ui.click('css=.session-item', { timeoutMs: 30_000 })
    ev.step({ step: 'ui.activate', channel: 'A', exitCode: 0, stats: { sid } })

    const since = protocol.events.length
    await protocol.send(sid, 'HTML 预览全屏与浏览器打开验证')
    const end = await protocol.waitTurnEnd(sid, { since, timeoutMs: 180_000 })
    ev.assert('B: HTML 预览轮正常收尾', end.type === 'message.complete' && end.ok, {
      channel: 'B',
      expected: 'message.complete 非 error',
      actual: `${end.type} stop=${end.payload?.stopReason ?? 'n/a'}`,
    })

    const body = await pollBodyHtml(ui, 'HTML-PREVIEW-FULLSCREEN-END')
    ev.assert('A: 正文哨兵可见', body.includes('HTML-PREVIEW-FULLSCREEN-END'), {
      channel: 'A',
      expected: 'HTML-PREVIEW-FULLSCREEN-END',
      actual: `len=${body.length}`,
    })

    // ── 内联容器正常态（预检通过） ─────────────────────────
    await ui.expectVisible('testid=html-preview-inline', { timeoutMs: 15_000 })
    const degraded = await page.locator('[data-testid="html-preview-degraded"]').isVisible().catch(() => false)
    ev.assert('A: 内联预览非降级态', !degraded, {
      channel: 'A',
      expected: 'html-preview-degraded 不出现',
      actual: degraded ? '降级占位出现（读 html-preview-meta 取原因）' : '正常态',
    })
    await ui.expectVisible('testid=html-preview-frame', { timeoutMs: 15_000 })
    // iframe 元素可见 ≠ 文档已加载：用 frameLocator 跨 frame 断正文（白屏 = 服务/白名单失败）
    await page.frameLocator('[data-testid="html-preview-frame"]').locator('[data-verify="fullscreen"]')
      .waitFor({ state: 'visible', timeout: 15_000 })
    ev.assert('A: iframe 内文档真的加载（正文节点可见）', true, {
      channel: 'A',
      expected: 'frame 内 [data-verify=fullscreen] 可见',
      actual: '可见',
    })
    const inlineSandbox = await ui.attr('testid=html-preview-frame', 'sandbox')
    const inlineSrc = await ui.attr('testid=html-preview-frame', 'src')
    ev.assert('A: 内联 iframe sandbox = allow-scripts 单权限', inlineSandbox === 'allow-scripts', {
      channel: 'A',
      expected: 'sandbox=allow-scripts',
      actual: String(inlineSandbox),
    })
    ev.assert('A: 内联 iframe src 为 local-file 协议且指向 .tmp 产物', String(inlineSrc).startsWith('local-file:///') && String(inlineSrc).includes('.tmp/verify-fullscreen.html'), {
      channel: 'A',
      expected: 'local-file:///…/.tmp/verify-fullscreen.html?r=1',
      actual: String(inlineSrc).slice(0, 200),
    })
    await page.locator('[data-testid="html-preview-inline"]').scrollIntoViewIfNeeded()
    await ev.shot(await instance.page(), 'html-preview-inline-default')

    // ── 全屏 Dialog ────────────────────────────────────────
    await ui.click('testid=html-preview-fullscreen')
    await ui.expectVisible('testid=html-preview-fullscreen-dialog', { timeoutMs: 15_000 })
    await ui.expectVisible('testid=html-preview-fullscreen-frame', { timeoutMs: 15_000 })
    await page.frameLocator('[data-testid="html-preview-fullscreen-frame"]').locator('[data-verify="fullscreen"]')
      .waitFor({ state: 'visible', timeout: 15_000 })
    ev.assert('A: 全屏 iframe 内文档真的加载（正文节点可见）', true, {
      channel: 'A',
      expected: 'frame 内 [data-verify=fullscreen] 可见',
      actual: '可见',
    })
    const fullSandbox = await ui.attr('testid=html-preview-fullscreen-frame', 'sandbox')
    ev.assert('A: 全屏 iframe sandbox = allow-scripts 单权限', fullSandbox === 'allow-scripts', {
      channel: 'A',
      expected: 'sandbox=allow-scripts',
      actual: String(fullSandbox),
    })
    // 等入场过渡落地（面板 opacity=1）再截图：元素“visible” 判定在过渡起始帧即成立，
    // 立即截图会拍到半透明中间态（本剧本首轮实测）
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="html-preview-fullscreen-dialog"]')
        return !!el && getComputedStyle(el).opacity === '1'
      },
      null,
      { timeout: 5_000 },
    )
    // 单实例不变量：全屏期间内联 iframe 卸载
    const inlineFrameDuringFullscreen = await page.locator('[data-testid="html-preview-frame"]').count()
    ev.assert('A: 全屏期间内联 iframe 卸载（单 iframe 实例执行）', inlineFrameDuringFullscreen === 0, {
      channel: 'A',
      expected: 'html-preview-frame count=0',
      actual: `count=${inlineFrameDuringFullscreen}`,
    })
    // 宽度回归锁：DialogContent 基类 max-w-lg 曾把「全屏」限成 512px（twMerge 里 w 与 max-w
    // 不同组）——全屏宽度必须接近视口
    const dialogBox = await page.locator('[data-testid="html-preview-fullscreen-dialog"]').boundingBox()
    // page.viewportSize() 在 CDP 直连 Electron 时为 null，取真实窗口内宽
    const viewportWidth = await page.evaluate(() => window.innerWidth)
    const widthRatio = dialogBox && viewportWidth ? dialogBox.width / viewportWidth : 0
    ev.assert('A: 全屏 Dialog 宽度 ≥ 视口 90%', widthRatio >= 0.9, {
      channel: 'A',
      expected: 'dialog.width / window.innerWidth ≥ 0.9',
      actual: `ratio=${widthRatio.toFixed(3)} (${dialogBox?.width ?? '?'}px / ${viewportWidth}px)`,
    })
    await ev.shot(await instance.page(), 'html-preview-fullscreen')

    // ── 关闭全屏 → 内联恢复 ────────────────────────────────
    await ui.click('testid=html-preview-fullscreen-close')
    await ui.expectGone('testid=html-preview-fullscreen-dialog', { timeoutMs: 15_000 })
    await ui.expectVisible('testid=html-preview-frame', { timeoutMs: 15_000 })
    ev.assert('A: 关闭全屏 → Dialog 消失、内联 iframe 恢复', true, {
      channel: 'A',
      expected: 'Dialog gone + html-preview-frame visible',
      actual: 'ok',
    })

    // ── 在浏览器打开（主进程 IPC 回执 ok → 无错误行） ────────
    await ui.click('testid=html-preview-open-browser')
    // 等待 IPC 回执落 DOM：以「按钮从 disabled 恢复」为事件信号（opening finally 解锁），
    // 不设盲等；失败会渲染 html-preview-open-error
    await page.waitForFunction(
      () => {
        const btn = document.querySelector('[data-testid="html-preview-open-browser"]')
        return !!btn && !btn.disabled
      },
      null,
      { timeout: 15_000 },
    )
    const openErrorVisible = await page
      .locator('[data-testid="html-preview-open-error"]')
      .isVisible()
      .catch(() => false)
    const openErrorText = openErrorVisible
      ? await page.locator('[data-testid="html-preview-open-error"]').innerText().catch(() => '')
      : ''
    ev.assert('A: 在浏览器打开 → 主进程 IPC 回执 ok（无错误行）', !openErrorVisible, {
      channel: 'A',
      expected: 'html-preview-open-error 不出现',
      actual: openErrorVisible ? openErrorText : '无错误行',
    })
    await ev.shot(await instance.page(), 'html-preview-open-browser')

    // ── C：产物落盘 ────────────────────────────────────────
    const exists = fs.existsSync(artifactPath)
    const content = exists ? fs.readFileSync(artifactPath, 'utf8') : ''
    ev.assert('C: .tmp 产物落盘且内容一致', exists && content === HTML, {
      channel: 'C',
      expected: `<cwd>/.tmp/verify-fullscreen.html 内容 = 场景写入`,
      actual: `exists=${exists} len=${content.length}`,
    })

    log(`done sid=${sid} cwd=${cwd}`)
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
  return { uncovered: [], gotchas }
}
