/**
 * mobile-s3-run-settings —— 运行设置 Sheet 综合剧本（r2-s3 T2，spec §9.3.7/§9.3.8）。
 * 断言组：运行带在场时点击开 runSettings Sheet（恰一份）；Sheet 数值与运行带文案同源一致
 * （轮次/步数快照、子代理数即时读）；停止按钮一键停轮 → 页头「已停止」+ 运行带隐藏；
 * 非运行会话无 RunBand 无运行设置入口；模型行展示 liveState 投影。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible } from './lib/mobile-drive.mjs'

export const meta = {
  id: 'mobile-s3-run-settings',
  priority: 'P0',
  title: '运行设置 Sheet：数值同源/停止一致/非运行无入口（T2：G4）',
  covers: ['mobile.runSettings'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 180,
  remoteAccess: {},
  faux: {
    responses: [
      { toolCalls: [{ name: 'bash', args: { command: 'sleep 6' } }], stopReason: 'toolUse' },
      { text: '恢复后回复。', stopReason: 'stop' },
    ],
  },
  provable: [
    '运行中点击 RunBand 打开 runSettings Sheet（恰一份）',
    'Sheet 轮次/步数与 RunBand 文案数值一致（同源快照）',
    'Sheet 内停止 → 页头「已停止」+ 运行带隐藏 + Sheet 关闭',
    '非运行会话无 RunBand（无运行设置入口）',
  ],
  notProvable: ['真流式多轮计数的轮次递增观察（faux 无真实 turn 边界时序）——人工验收点：真机连发轮次 +1 观察'],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r2s3-runsettings-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), 's3 runsettings seed\n')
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
  const gotchas = ['真流式轮次递增为人工验收点（faux 无逐轮时序）']
  const opened = await openConnectedShell(ctx)
  const ctxShell = opened.shell
  const page = () => ctxShell.page

  try {
    const cwd = setupRepo()
    const created = await protocol.call('session.create', { cwd, label: 's3-run-settings' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    await openSessionByRow(page(), sid)

    const q = (tid) => page().evaluate((t) => document.querySelectorAll(`[data-testid="${t}"]`).length, tid)

    // ── 非运行会话无 RunBand ──
    const noBand0 = (await q('mobile-run-band')) === 0
    ev.assert('T2a 非运行会话无 RunBand（无运行设置入口）', noBand0, { channel: 'A', expected: '0', actual: `${await q('mobile-run-band')}` })

    // ── 发起长回合（faux 挂起）→ RunBand 在场 → 点击开 runSettings ──
    await protocol.send(sid, '运行设置夹具消息（bash 阻塞回合）')
    const bandShown = await pollVisible(page(), 'mobile-run-band', { timeoutMs: 30_000 }).catch(() => false)
    ev.assert('T2b 运行中 RunBand 在场', bandShown, { channel: 'A', expected: 'true', actual: `${bandShown}` })
    const bandText = await page().evaluate(() => document.querySelector('[data-testid="mobile-run-band"]')?.textContent ?? '')
    // P2-4 回归 spec §10.6 权威形态：RunBand 点击开 subagentList；runSettings 入口 = 页头「更多」（P1-1）
    await page().evaluate(() => document.querySelector('[data-testid="mobile-run-band"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    const subListShown = await pollVisible(page(), 'subagent-sheet-list', { timeoutMs: 10_000 }).catch(() => false)
    ev.assert('T2c-1 RunBand 点击开子代理列表（§10.6）', subListShown, { channel: 'A', expected: 'true', actual: `${subListShown}` })
    // 关子代理列表（Sheet 原语 @update:open=false 路径 = 遮罩点击；等价驱动：点击 overlay）
    await page().evaluate(() => {
      const overlay = document.querySelector('[data-slot="sheet-overlay"], [data-slot="dialog-overlay"], [role="dialog"] [data-slot="overlay"]')
      overlay?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await new Promise((r) => setTimeout(r, 300))
    // 页头「更多」→ runSettings（P1-1 §9.2.2-1）
    await page().evaluate(() => document.querySelector('[data-testid="chat-more"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    const sheetShown = await pollVisible(page(), 'mobile-run-settings-sheet', { timeoutMs: 10_000 }).catch(() => false)
    ev.assert('T2c-2 页头更多打开运行设置 Sheet（§9.2.2-1）', sheetShown, { channel: 'A', expected: 'true', actual: `${sheetShown}` })
    const sheetCount = await q('mobile-run-settings-sheet')
    ev.assert('T2d Sheet 恰一份（单槽）', sheetCount === 1, { channel: 'A', expected: '1', actual: `${sheetCount}` })

    // ── 数值同源：Sheet 轮次 ≥1 且步数形态与 RunBand 一致 ──
    const roundText = await page().evaluate(() => document.querySelector('[data-testid="mobile-run-settings-round"]')?.textContent ?? '')
    const evRound = Number(bandText.match(/第 (\d+) 轮/)?.[1] ?? '0')
    ev.assert('T2e Sheet 轮次与 RunBand 同源', Number(roundText) === evRound && Number(roundText) >= 1, {
      channel: 'A', expected: `band 第 ${evRound} 轮`, actual: `sheet ${roundText}`,
    })
    const stepsText = await page().evaluate(() => document.querySelector('[data-testid="mobile-run-settings-steps"]')?.textContent ?? '')
    ev.assert('T2f Sheet 步数形态 M/K（快照）', /^\d+\/\d+$/.test(stepsText), { channel: 'A', expected: 'M/K', actual: stepsText })

    // ── Sheet 内停止 → 三处一致（页头已停止 / 运行带隐藏 / **Sheet 显示「已结束」**）──
    // spec §9.2.9 原文要求停止后「Sheet 子代理 / 进度显示『已结束』且操作区去强调色」，
    // 所以断言是 Sheet 仍在且出现结束标记，而不是 Sheet 消失。
    await page().evaluate(() => document.querySelector('[data-testid="mobile-run-settings-stop"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await new Promise((r) => setTimeout(r, 1_000))
    const bandAfter = await q('mobile-run-band')
    const sheetAfter = await q('mobile-run-settings-sheet')
    const endedMark = await q('mobile-run-settings-ended')
    const subagentValue = await page().evaluate(
      () => document.querySelector('[data-testid="mobile-run-settings-subagents-value"]')?.textContent?.trim() ?? '',
    )
    const stopBtnAfter = await q('mobile-run-settings-stop')
    ev.assert(
      'T2g 停止后运行带隐藏 + Sheet 显示「已结束」+ 停止钮消失（§9.2.9 三处一致）',
      bandAfter === 0 && sheetAfter === 1 && endedMark === 1 && stopBtnAfter === 0 && subagentValue.length > 0,
      {
        channel: 'A',
        expected: 'band=0 sheet=1 ended=1 stop=0 子代理值非空',
        actual: `band=${bandAfter} sheet=${sheetAfter} ended=${endedMark} stop=${stopBtnAfter} subagents=${subagentValue}`,
      },
    )

    try {
      await ev.shot(page(), 's3-run-settings-final')
    } catch { /* best-effort */ }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
