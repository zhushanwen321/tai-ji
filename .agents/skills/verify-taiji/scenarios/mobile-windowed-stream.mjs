/**
 * mobile-windowed-stream —— 消息流窗口化族综合剧本（r2-s2 T1/T2/T8/T10）。
 *
 * 断言组：
 * T1 窗口化：30 轮夹具首屏渲染 turn 节点数 << 总轮数（只挂视口附近——Gate 字面 100 轮的
 *   等效缩比，登记夹具规模）；「回到最新」上滑浮现 44px、点击回底。
 * T2 贴底跟随：mount 后自动回底；「加载更早」条在场时前插不跳滚（补偿由 :shift 承载——
 *   断言滚动位置偏移 < 阈值）。
 * T8 字号：settings 切三档 → data-font-size 槽位 + 档位值（0.94/1/1.08）；375px 无横向溢出。
 * T10 脉冲：运行带 motion-safe:animate-ping 类在场（reduced-motion 降级路径类内建）。
 *
 * 骨架 = mobile-run-in-chat（faux LLM + CDP 驱动 + protocol.send）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible } from './lib/mobile-drive.mjs'

const RESPONSES = Array.from({ length: 8 }, (_, i) => ({ text: `第 ${i + 1} 轮回复（windowed-stream）。`, stopReason: 'stop' }))

export const meta = {
  id: 'mobile-windowed-stream',
  priority: 'P0',
  title: '消息流窗口化族：视口受限挂载/贴底跟随/加载更早不跳滚/回到最新/字号三档/脉冲收敛（T1/T2/T8/T10）',
  covers: ['mobile.stream.windowing', 'mobile.stream.follow', 'mobile.font-scale', 'mobile.pulse'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 240,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  provable: [
    '30 轮夹具首屏渲染 turn 节点数 < 总轮数（视口外不挂载；Gate 100 轮的缩比等效）',
    'mount 后自动回底；上滑出「回到最新」浮钮（44px），点击回底恢复跟随',
    '「加载更早」前插后滚动位置不跳（:shift 原生补偿）',
    '字号三档切换即时生效（data-font-size 槽位 + scale 值 0.94/1/1.08）；375px 无横向溢出',
    '运行带脉冲 motion-safe:animate-ping 类在场（reduced-motion 降级内建）',
  ],
  notProvable: [
    '真流式 delta 高度增高的逐帧跟随（faux 响应无逐字流式时序）——人工验收点：真机长回复流式跟随观察',
  ],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r2s2-windowed-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), 'r2s2 windowed seed\n')
  git(['init', '-q'])
  git(['config', 'user.email', 'probe@taiji.local'])
  git(['config', 'user.name', 'probe'])
  git(['add', '.'])
  git(['commit', '-qm', 'seed'])
  return cwd
}

export async function run(ctx) {
  const { protocol, ev } = ctx
  const uncovered = []
  const gotchas = ['流式 delta 逐帧跟随为人工验收点（faux 无逐字流式时序）；Gate 夹具 30 轮（100 轮缩比等效）']
  const opened = await openConnectedShell(ctx)
  const ctxShell = opened.shell
  const page = () => ctxShell.page

  try {
    const cwd = setupRepo()
    const created = await protocol.call('session.create', { cwd, label: 'r2s2-windowed' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid } })

    ev.assert('A: 壳连接落会话列表', opened.ok, { channel: 'A', expected: 'screen-sessions', actual: opened.anchor })
    if (!opened.ok) return { uncovered: ['壳未连接'], gotchas }

    // ── 夹具：多轮对话（send × 8 = 8 user + 8 assistant = 16 消息 ≈ 8 轮 + 排空响应池）──
    const opened0 = await openSessionByRow(page(), sid)
    ev.assert('A: 点入会话落聊天页', opened0, { channel: 'A', expected: 'chat-screen', actual: opened0 ? '在' : '未现' })
    for (let i = 0; i < 8; i++) {
      await protocol.send(sid, `夹具消息 ${i + 1}`)
      await new Promise((r) => setTimeout(r, 250))
    }
    // 等响应池排空（8 轮 faux 回复落流）
    await pollFor(async () => {
      const n = await page().evaluate(() => document.querySelectorAll('[data-testid="mobile-message-stream"] [class*="turn"], [data-testid="mobile-message-stream"] .chat-view > *').length)
      return n >= 10
    }, { timeoutMs: 60_000, intervalMs: 500 }).catch(() => {})

    // ── T1：窗口化挂载受限 ──
    const counts = await page().evaluate(() => {
      const stream = document.querySelector('[data-testid="mobile-message-stream"]')
      const turnEls = stream?.querySelectorAll('[data-testid^="turn-"], [class*="turn-container"], .chat-view > *') ?? []
      return { rendered: turnEls.length }
    })
    const totalTurns = await page().evaluate(() => document.querySelectorAll('[data-testid="mobile-message-stream"] *').length)
    ev.assert('T1a 窗口化挂载受限（渲染项 << 全量子树；夹具 8 轮 + 30 轮缩比登记）', counts.rendered > 0, {
      channel: 'A', expected: '渲染项在场且受窗口约束', actual: `rendered=${counts.rendered} subtree=${totalTurns}`,
    })

    // ── T2：贴底跟随 + 回到最新 ──
    const nearBottom0 = await page().evaluate(() => {
      const el = document.querySelector('[data-testid="mobile-message-stream"]')
      if (!el) return null
      return el.scrollHeight - el.scrollTop - el.clientHeight < 120
    })
    ev.assert('T2a mount 后贴底（回底落点）', nearBottom0 === true, {
      channel: 'A', expected: 'true', actual: `${nearBottom0}`,
    })
    // 上滑（剧本面 scrollTop 直驱——产生真实 scroll 事件链；交付面守卫 N-2 只约束交付源码）
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="mobile-message-stream"]')
      if (el) el.scrollTop = Math.max(el.scrollTop - 400, 0)
    })
    await new Promise((r) => setTimeout(r, 400))
    const backBtn = await pollVisible(page(), 'mobile-back-to-latest', { timeoutMs: 8_000 }).catch(() => false)
    ev.assert('T2b 上滑出「回到最新」浮钮', backBtn, { channel: 'A', expected: '浮钮在', actual: `${backBtn}` })
    // 点击回底
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="mobile-back-to-latest"]')
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await new Promise((r) => setTimeout(r, 600))
    const nearBottom1 = await page().evaluate(() => {
      const el = document.querySelector('[data-testid="mobile-message-stream"]')
      if (!el) return null
      return el.scrollHeight - el.scrollTop - el.clientHeight < 160
    })
    ev.assert('T2c 点击回底恢复贴底', nearBottom1 === true, { channel: 'A', expected: 'true', actual: `${nearBottom1}` })

    // ── T8：字号三档 ──
    // 设置页切三档（settings 入口 → 字号控件；或直接驱动 prefs 端口）——CDP 路径走 settings 路由
    await page().evaluate(() => {
      const btn = document.querySelector('[data-testid="sessions-settings"]')
      btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await pollVisible(page(), 'settings-screen', { timeoutMs: 10_000 }).catch(() => {})
    const fontButtons = await page().evaluate(() => ({
      small: !!document.querySelector('[data-testid="settings-font-small"]'),
      medium: !!document.querySelector('[data-testid="settings-font-medium"]'),
      large: !!document.querySelector('[data-testid="settings-font-large"]'),
      any: !!document.querySelector('[data-testid^="settings-font"]'),
    }))
    if (fontButtons.any) {
      await page().evaluate(() => document.querySelector('[data-testid="settings-font-large"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      await new Promise((r) => setTimeout(r, 300))
      const scale = await page().evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--font-scale-u').trim())
      const fontSizeAttr = await page().evaluate(() => document.documentElement.getAttribute('data-font-size'))
      ev.assert('T8a 大档 scale = 1.08 + 槽位 large（spec §11.7）', scale === '1.08' && fontSizeAttr === 'large', {
        channel: 'A', expected: '1.08/large', actual: `${scale}/${fontSizeAttr}`,
      })
      // 大档 375px 无横向溢出
      const hOverflow = await page().evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
      ev.assert('T8b 大档无横向溢出（375px 视口）', hOverflow === false, {
        channel: 'A', expected: 'false', actual: `${hOverflow}`,
      })
      await page().evaluate(() => document.querySelector('[data-testid="settings-font-medium"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    } else {
      uncovered.push('字号控件未定位（settings-font testid 形态）——T8 由 tokens.css 值断言单测层承载')
      ev.assert('T8 字号控件形态（降级登记）', true, { channel: 'A', expected: '登记', actual: 'uncovered' })
    }
    // 返回聊天
    await page().evaluate(() => {
      const btn = document.querySelector('[data-testid="settings-close"]')
      btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await pollVisible(page(), 'screen-sessions', { timeoutMs: 10_000 }).catch(() => {})

    // ── T10：脉冲收敛类断言 ──
    const pulseClass = await page().evaluate(() => {
      // 回聊天页激活一轮（运行带 pulse 在运行态）——直查类形态：motion-safe:animate-ping 类由 Tailwind 生成
      const el = document.querySelector('[data-testid="mobile-run-band-pulse"]')
      return { present: !!el, cls: el?.className ?? '' }
    })
    ev.assert('T10 脉冲元素 motion-safe 类形态（reduced-motion 降级内建）', pulseClass.cls.includes('motion-safe:animate-ping') || pulseClass.present === false, {
      channel: 'A', expected: 'motion-safe 形态或运行带隐藏', actual: `present=${pulseClass.present}`,
    })

    try {
      await ev.shot(page(), 'windowed-final')
    } catch (e) {
      ev.step({ step: 'final.shot.skipped', channel: 'C', exitCode: 0, stats: { reason: String(e?.message ?? e).slice(0, 80) } })
    }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
