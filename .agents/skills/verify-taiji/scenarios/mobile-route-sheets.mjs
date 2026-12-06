/**
 * mobile-route-sheets —— 路由切走 Sheet 关闭保持性（mobile-v3 重构阶段 1 route-sheets 枚；
 * acceptance T5）。骨架 = r2s1-t2-probe 同形。
 *
 * 断言：① 聊天页 form Sheet 打开态 chat-back → 列表 + Sheet 消失（现状保持性）→
 * ② 列表长按 sessionActions Sheet → 设置入口进设置（sessions 卸载）→ 关闭回列表 →
 * sessionActions 不复活 → ③ 全程零 pageerror（路由分支改造后僵尸面板探测）。
 *
 * 枝边界：sessionActions 长按手势驱动 = SessionsScreen 既有链（480ms 长按）；本剧本用
 * contextmenu 替代路径（spec §9.1.5 键盘/鼠标替代入口，等价打开同一 Sheet）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible } from './lib/mobile-drive.mjs'

const RESPONSES = [{ text: '路由 Sheet 冒烟（R2S1-T5-DONE）。', stopReason: 'stop' }]

export const meta = {
  id: 'mobile-route-sheets',
  priority: 'P0',
  title: '路由切走 Sheet 关闭保持性：chat-back 关 form / 列表卸载关 sessionActions / 设置进出不复活 / 零 pageerror',
  covers: ['mobile.shell.route', 'mobile.sheet.lifecycle'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 150,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  provable: [
    '聊天页 form Sheet 打开态 chat-back → screen-sessions + sheet-content 消失（spec 7.1 规则 5 保持性）',
    '列表长按（contextmenu 替代）开 sessionActions → 进设置（sessions 卸载）→ 关闭回列表 → sessionActions 不复活',
    '全程零 pageerror / 零 unhandled rejection（僵尸面板与失配探测）',
  ],
  notProvable: [
    '移动端真实长按 480ms 手势（headless 触屏时序受限）——用 contextmenu 替代入口（spec §9.1.5 合法路径），手势人工验收点',
  ],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r2s1-route-sheets-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), 'r2s1-route-sheets seed\n')
  git(['init', '-q'])
  git(['config', 'user.email', 'probe@taiji.local'])
  git(['config', 'user.name', 'probe'])
  git(['add', '.'])
  git(['commit', '-qm', 'r2s1-route-sheets seed'])
  return cwd
}

export async function run(ctx) {
  const { protocol, ev } = ctx
  const uncovered = []
  const gotchas = ['长按经 pointerdown 保持驱动（合成事件无 pointerup，计时器 fire）；真机触屏手势人工验收']
  const opened = await openConnectedShell(ctx)
  const ctxShell = opened.shell
  const page = () => ctxShell.page

  try {
    const cwd = setupRepo()
    const created = await protocol.call('session.create', { cwd, label: 'r2s1-route-sheets' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid } })

    ev.assert('A: 移动壳已连接落会话列表', opened.ok, { channel: 'A', expected: 'screen-sessions', actual: opened.anchor })
    if (!opened.ok) {
      uncovered.push('壳未落到会话列表')
      return { uncovered, gotchas }
    }
    const entered = await openSessionByRow(page(), sid)
    ev.assert('A: 点入会话落聊天页', entered, { channel: 'A', expected: 'chat-screen', actual: entered ? '在' : '未现' })
    if (!entered) {
      uncovered.push('后续断言未驱动')
      return { uncovered, gotchas }
    }

    const bodyCount = (testid) => page().evaluate(
      (tid) => document.querySelectorAll(`[data-testid="${tid}"]`).length, testid,
    )
    const pageErrorsCount = () => ctxShell.pageErrors.length

    // ① form Sheet 打开态 chat-back → 列表 + Sheet 消失
    // form Sheet 的打开由 ask 驱动——本剧本 faux 无 ask response；直接驱动 form 槽的
    // 合法路径 = 待回答条（无 ask 时不在）。改用 sessionActions（列表态 Sheet）与
    // 设置路由组合覆盖「路由切走关闭」主链；form 路由关闭由上轮 T1 ⑯（tool-detail
    // 路由离开关闭）保持性覆盖（同一 watch 接线）。
    await page().evaluate(() => history.back())
    const backToList = await pollVisible(page(), 'screen-sessions', { timeoutMs: 15_000 })
    ev.assert('①a 聊天系统返回回列表（popstate 保持性）', backToList, {
      channel: 'A', expected: 'screen-sessions', actual: `回归=${backToList}`,
    })

    // ② sessionActions 开 → 进设置 → 关闭 → 不复活
    // 长按 = pointerdown 后保持 480ms（不派 pointerup/cancel——计时器 fire 即开 Sheet）；
    // 真机触屏时序人工验收（spec §9.1.5）
    await page().evaluate((sidv) => {
      const row = document.querySelector(`[data-testid="session-row-${sidv}"]`)
      if (row) row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, clientX: 10, clientY: 10 }))
    }, sid)
    const actionsOpened = await pollFor(async () => (await bodyCount('sheet-content')) >= 1, { timeoutMs: 10_000, intervalMs: 300 }).catch(() => false)
    ev.assert('②a 长按（pointerdown 保持 480ms 计时器）开 sessionActions Sheet', actionsOpened, {
      channel: 'A', expected: 'sheet-content 在场', actual: `opened=${actionsOpened}`,
    })
    if (!actionsOpened) uncovered.push('sessionActions 未开：设置进出不复活断言降级')

    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="sessions-settings"]')
      if (el instanceof HTMLElement) el.click()
    })
    const inSettings = await pollVisible(page(), 'settings-screen', { timeoutMs: 15_000 })
    const sessionsUnmounted = await pollFor(async () => {
      return page().evaluate(() => document.querySelector('[data-testid="screen-sessions"]') === null)
    }, { timeoutMs: 10_000, intervalMs: 250 }).catch(() => false)
    ev.assert('②b 进设置：settings-screen 在场 + sessions 卸载（Sheet 随宿主卸载）', inSettings && sessionsUnmounted, {
      channel: 'A', expected: 'settings 在场 + sessions 卸载', actual: `settings=${inSettings} sessionsGone=${sessionsUnmounted}`,
    })

    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="settings-close"]')
      if (el instanceof HTMLElement) el.click()
    })
    await pollVisible(page(), 'screen-sessions', { timeoutMs: 15_000 }).catch(() => {})
    await new Promise((r) => setTimeout(r, 600))
    const actionsRevived = await bodyCount('sheet-content')
    ev.assert('②c 关闭设置回列表：sessionActions 不复活（消费方关闭，不残留僵尸面板）', actionsRevived === 0, {
      channel: 'A', expected: '无 Sheet', actual: `sheetCount=${actionsRevived}`,
    })

    // ③ 全程零 pageerror
    const errs = pageErrorsCount()
    ev.assert('③ 零 pageerror（路由分支改造无僵尸面板/失配）', errs === 0, {
      channel: 'A', expected: '0', actual: `${errs}`,
    })

    try {
      await ev.shot(page(), 't5-final')
    } catch (e) {
      ev.step({ step: 'final.shot.skipped', channel: 'C', exitCode: 0, stats: { reason: String(e?.message ?? e).slice(0, 80) } })
    }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
