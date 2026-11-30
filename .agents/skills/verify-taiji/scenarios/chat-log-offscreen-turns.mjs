/**
 * G3：长会话滚离正在流式的回合后，屏外子树跳过渲染且动画暂停；回到视口即恢复。
 * 两轮都由真实 composer 发送，faux 零 token；观察信号只取 IntersectionObserver 产生的类。
 */
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

function longText(prefix, chars) {
  const unit = `${prefix} 长会话屏外暂停验收：回合内容必须足够长，使上一回合与流式末回合能同时存在于虚拟滚动窗口。`
  let out = ''
  while (out.length < chars) out += unit
  return out.slice(0, chars)
}

export const meta = {
  id: 'chat-log-offscreen-turns',
  priority: 'P0',
  title: 'G3：屏外 turn content-visibility 与动画暂停，视口内不受影响',
  covers: ['chat.send', 'chat.stream', 'render.thinking'],
  requires: ['faux'],
  estimateSec: 300,
  env: { TAIJI_FAUX_TPS: '60' },
  faux: {
    responses: [
      { text: longText('G3-FIRST', 6000), stopReason: 'stop' },
      { text: longText('G3-SECOND', 12000), stopReason: 'stop' },
    ],
  },
  provable: ['屏外 turn computed content-visibility', '屏外动画 computed animation-play-state', '视口内 turn 不受影响'],
  notProvable: ['浏览器内部跳过绘制的次数；本剧本断言 CSS 与动画状态的事实'],
}

function stopOwnElectron(repo, dataDir) {
  // 只匹配本 worktree 的 dev Electron 主进程；不按端口猜、不宽泛 pkill。
  try {
    const rows = execFileSync('ps', ['eww', '-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n')
    const appPath = path.join(repo, 'apps/electron/.dev-electron')
    for (const row of rows) {
      const ownRuntime = row.includes(`TAIJI_AGENT_DATA_DIR=${dataDir}`) && row.includes('/packages/runtime/src/index.ts')
      if (!ownRuntime && (!row.includes(appPath) || !row.includes('/Electron'))) continue
      const pid = Number(row.trim().split(/\s+/)[0])
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL')
    }
  } catch { /* 进程已退出时 ps/kill 的 ESRCH 属正常收尾 */ }
}

async function probes(page) {
  return page.evaluate(() => {
    const read = (index) => {
      const el = [...document.querySelectorAll('.content-col[data-testid^="turn-"]')].find((node) => node.textContent?.includes(index === 0 ? 'G3 第一回合' : 'G3 第二回合'))
      if (!el) return { found: false }
      const cs = getComputedStyle(el)
      const rect = el.getBoundingClientRect()
      const animated = [...el.querySelectorAll('*')].filter((node) => getComputedStyle(node).animationName !== 'none')
      return {
        found: true,
        id: el.getAttribute('data-testid'),
        className: el.className,
        contentVisibility: cs.contentVisibility,
        animationPlayState: cs.animationPlayState,
        rect: { top: rect.top, bottom: rect.bottom, height: rect.height },
        offscreen: rect.bottom <= 0 || rect.top >= window.innerHeight,
        animated: animated.slice(0, 8).map((node) => ({ tag: node.tagName, cls: node.getAttribute('class'), state: getComputedStyle(node).animationPlayState, name: getComputedStyle(node).animationName })),
      }
    }
    return { first: read(0), second: read(1), viewportHeight: window.innerHeight }
  })
}

export async function run(ctx) {
  const { protocol, ev, log, instance, repo, dataDir } = ctx
  const ui = ctx.ui
  const page = await instance.page()
  const lib = await import(pathToFileURL(path.join(repo, 'scripts/render-sampling/lib.mjs')).href)
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-offscreen-'))
  try {
    const created = await protocol.call('session.create', { cwd, label: 'chatlog-G3' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    const projectHead = page.locator('[data-testid="default-project-head"]')
    await projectHead.waitFor({ state: 'visible', timeoutMs: 30_000 })
    if (await projectHead.getAttribute('data-expanded') === 'false') await projectHead.click({ timeoutMs: 10_000 })
    await ui.click('css=.session-item:has-text("chatlog-G3")', { timeoutMs: 30_000 })

    async function send(text) {
      await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
      await page.keyboard.type(text, { delay: 4 })
      await ui.click('testid=composer-send-btn', { timeoutMs: 20_000 })
    }
    let since = protocol.events.length
    await send('G3 第一回合')
    const firstEnd = await protocol.waitTurnEnd(sid, { since, timeoutMs: 180_000 })
    ev.assert('A: 第一回合落成', firstEnd.ok === true, { channel: 'A', expected: 'message.complete', actual: firstEnd.type })
    await page.locator('[data-testid="message-stream"]').evaluate((el) => {
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    try {
      await page.locator('.content-col[data-testid^="turn-"]:has-text("G3 第一回合")').waitFor({ state: 'attached', timeoutMs: 30_000 })
    } catch (e) {
      ev.attach('g3-first-turn-debug', JSON.stringify(await page.evaluate(() => ({
        turns: [...document.querySelectorAll('[data-testid^="turn-"]')].map((el) => el.getAttribute('data-testid')),
        stream: document.querySelector('[data-testid="message-stream"]')?.textContent?.slice(0, 500),
        scrollTop: document.querySelector('[data-testid="message-stream"]')?.scrollTop,
      })), null, 2))
      throw e
    }

    since = protocol.events.length
    await send('G3 第二回合')
    await page.locator('.content-col[data-testid^="turn-"]:has-text("G3 第二回合")').waitFor({ state: 'attached', timeoutMs: 60_000 })
    await page.waitForFunction(() => [...document.querySelectorAll('.content-col[data-testid^="turn-"]')].some((el) => el.textContent?.includes('G3 第二回合') && el.textContent?.includes('G3-SECOND')), null, { timeout: 60_000 })
    const visible = await probes(page)
    ev.assert('A: 滚动前末回合未标屏外', visible.second.found && !visible.second.className.includes('turn-offscreen'), { channel: 'A', expected: 'visible', actual: visible.second })

    const stream = page.locator('[data-testid="message-stream"]')
    await stream.evaluate((el) => { el.tabIndex = 0 })
    await stream.focus()
    await page.keyboard.press('Home')
    await stream.evaluate((el) => {
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await page.waitForFunction(() => document.querySelector('[data-testid="message-stream"]').scrollTop < 100, null, { timeout: 30_000 })
    await page.locator('.content-col[data-testid^="turn-"]:has-text("G3 第一回合")').waitFor({ state: 'attached', timeoutMs: 30_000 })
    ev.attach('g3-before-offscreen-wait', JSON.stringify(await probes(page), null, 2))
    await page.waitForFunction(() => {
      const el = [...document.querySelectorAll('.content-col[data-testid^="turn-"]')].find((node) => node.textContent?.includes('G3 第二回合'))
      if (!el?.classList.contains('turn-offscreen')) return false
      const rect = el.getBoundingClientRect()
      const animated = [...el.querySelectorAll('*')].filter((node) => getComputedStyle(node).animationName !== 'none')
      window.__g3OffscreenSnapshot = {
        found: true,
        id: el.getAttribute('data-testid'),
        className: el.className,
        contentVisibility: getComputedStyle(el).contentVisibility,
        rect: { top: rect.top, bottom: rect.bottom, height: rect.height },
        offscreen: rect.bottom <= 0 || rect.top >= window.innerHeight,
        animated: animated.slice(0, 8).map((node) => ({ tag: node.tagName, cls: node.getAttribute('class'), state: getComputedStyle(node).animationPlayState, name: getComputedStyle(node).animationName })),
      }
      return true
    }, null, { timeout: 30_000 })
    const offscreen = { ...(await probes(page)), second: await page.evaluate(() => window.__g3OffscreenSnapshot) }
    ev.assert('A: 第一回合位于视口内且 content-visibility 为 visible', offscreen.first.found && !offscreen.first.offscreen && offscreen.first.contentVisibility === 'visible', { channel: 'A', expected: 'visible', actual: offscreen.first })
    ev.assert('C: 屏外末回合 content-visibility 为 auto', offscreen.second.offscreen && offscreen.second.contentVisibility === 'auto', { channel: 'C', expected: 'auto', actual: offscreen.second })
    ev.assert('C: 屏外 running 动画全部 paused', offscreen.second.animated.length > 0 && offscreen.second.animated.every((item) => item.state === 'paused'), { channel: 'C', expected: 'all paused', actual: offscreen.second.animated })
    const shape = await lib.sampleDomShape(page, {
      rootSelector: '[data-testid="message-stream"]',
      styleProbeSelectors: [visible.first.id, visible.second.id].map((id) => `[data-testid="${id}"]`),
      styleProbeProps: ['content-visibility', 'animation-play-state', 'contain-intrinsic-size'],
    })
    await lib.saveArtifacts(path.join(ev.runDir, 'g3-evidence'), 'offscreen', { page, domShape: shape })
    if (!offscreen.first.found || offscreen.first.offscreen || offscreen.first.contentVisibility !== 'visible' || !offscreen.second.offscreen || offscreen.second.contentVisibility !== 'auto' || offscreen.second.animated.length === 0 || !offscreen.second.animated.every((item) => item.state === 'paused')) throw new Error('G3 屏外状态断言失败')
    ev.attach('viewport-probes', JSON.stringify({ visible, offscreen }, null, 2))
    await page.screenshot({ path: path.join(ev.runDir, 'g3-offscreen.png') })
    console.log('OFFSCREEN_OK')
    return { visible, offscreen }
  } finally {
    log(`G3 cwd=${cwd}`)
    // 先走 Electron 的优雅退出，避免 dispose 只剩无子进程的主进程占着 CDP 端口。
    stopOwnElectron(repo, dataDir)
  }
}
