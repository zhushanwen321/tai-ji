/**
 * mobile-run-in-chat —— 运行现场并入聊天主链（mobile-v3 重构阶段 1 run-in-chat 枝；acceptance T2）。
 *
 * 骨架与 r2s1-t2-probe 同形（该探针在同 build 验证过全链：send → stopBtn true → 状态行
 * 「生成中 · 已观察 MM:SS · 已完成 M / K 步」→ 运行带「第 1 轮 · 已完成 0 / 1 步」）。
 *
 * 断言：① 生成中状态行 + 运行带三段（子代理段 faux 省略=正确）→ ② 点击运行带开
 * subagentList、关闭运行带仍在 → ③ abort：运行带消失 + 状态行「已停止」+ 计时冻结 →
 * ⑤ 刷新重进：停止态恢复一致。
 *
 * 枝边界：会话行 pill/时间列归 T4；待处理条归 T3；真子代理段 = 人工验收点。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible } from './lib/mobile-drive.mjs'

const RESPONSES = [
  { toolCalls: [{ name: 'bash', args: { command: 'sleep 30' } }], stopReason: 'toolUse' },
  { text: '运行现场冒烟完成（R2S1-T2-DONE）。', stopReason: 'stop' },
]

export const meta = {
  id: 'mobile-run-in-chat',
  priority: 'P0',
  title: '运行现场并入聊天：页头状态行生成中 + 运行带轮次/步数文案 / 点击开 subagentList / 停止后运行带消失 + 状态行已停止 + 计时冻结 / 刷新恢复一致',
  covers: ['chat.send', 'chat.abort', 'render.run-band', 'mobile.run.scene'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 180,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  provable: [
    '生成中：页头状态行含「生成中」+ MM:SS；运行带含 第 N 轮 + 已完成 M / K 步；无子代理段（省略=正确）',
    '运行带点击 → subagentList Sheet 打开；关闭运行带仍在',
    'abort：运行带消失不占位 + 状态行「已停止」+ 计时冻结（前后读数相等）',
    '刷新重进：运行带不存在 + 状态行非运行中',
  ],
  notProvable: [
    '真子代理「S 个子代理」段——faux 无子代理引擎产物，人工验收点；省略/渲染逻辑由 run-band.test.ts 承载',
    '会话行时间列——归 T4（session-row 枝）',
  ],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r2s1-run-in-chat-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), 'r2s1-run-in-chat seed\n')
  git(['init', '-q'])
  git(['config', 'user.email', 'probe@taiji.local'])
  git(['config', 'user.name', 'probe'])
  git(['add', '.'])
  git(['commit', '-qm', 'r2s1-run-in-chat seed'])
  return cwd
}

export async function run(ctx) {
  const { protocol, ev } = ctx
  const uncovered = []
  const gotchas = [
    '子代理段 faux 不可达（无子代理引擎产物）——本剧本断言其省略侧；渲染侧 run-band.test.ts 承载',
    'abort 走协议 message.abort；计时冻结断言在 abort 后立即取两个读数对比',
  ]
  const opened = await openConnectedShell(ctx)
  const ctxShell = opened.shell
  const page = () => ctxShell.page

  try {
    const cwd = setupRepo()
    const created = await protocol.call('session.create', { cwd, label: 'r2s1-run-in-chat' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid, cwd: path.basename(cwd) } })

    ev.assert('A: 移动壳已连接落会话列表', opened.ok, {
      channel: 'A', expected: 'screen-sessions 可见', actual: `锚点=${opened.anchor}`,
    })
    if (!opened.ok) {
      uncovered.push('后续断言未驱动：壳未落到会话列表')
      return { uncovered, gotchas }
    }
    const entered = await openSessionByRow(page(), sid)
    ev.assert('A: 点入会话落聊天页', entered, { channel: 'A', expected: 'chat-screen 可见', actual: entered ? '在' : '未现' })
    if (!entered) {
      uncovered.push('后续断言未驱动：会话未切入聊天页')
      return { uncovered, gotchas }
    }

    const textOf = (testid) => page().evaluate(
      (tid) => document.querySelector(`[data-testid="${tid}"]`)?.textContent ?? null, testid,
    )
    const bodyCount = (testid) => page().evaluate(
      (tid) => document.querySelectorAll(`[data-testid="${tid}"]`).length, testid,
    )

    // ── 发送（protocol.send 协议直发，壳经订阅收流——与探针/上轮 T1 同驱动形态）──
    let since = protocol.events.length
    await protocol.send(sid, 'run scene smoke')

    // ① 生成中：状态行 + 运行带（predicate 返回布尔）
    const runningReady = await pollFor(async () => {
      const status = await textOf('chat-status-line')
      return (status ?? '').includes('生成中') && (await bodyCount('mobile-run-band')) === 1
    }, { timeoutMs: 30_000, intervalMs: 400 }).catch(() => false)
    const statusText = await textOf('chat-status-line')
    const bandText = (await textOf('mobile-run-band-count')) ?? ''
    if (!runningReady) {
      const diag = await page().evaluate(() => ({
        stopBtn: document.querySelector('[data-testid="mobile-composer-stop"]') !== null,
        statusEl: document.querySelector('[data-testid="chat-status-line"]')?.textContent ?? '(no-el)',
        bandEl: document.querySelector('[data-testid="mobile-run-band"]')?.textContent ?? '(no-el)',
        streamHead: document.querySelector('[data-testid="mobile-message-stream"]')?.textContent?.slice(0, 120) ?? '(no-el)',
      }))
      ev.step({ step: 'debug.diag-after-1', channel: 'C', exitCode: 0, stats: diag })
    }
    const bandOk = runningReady
      && /第 \d+ 轮/.test(bandText) && bandText.includes('已完成')
      && !bandText.includes('个子代理')
    ev.assert('① 生成中：状态行「生成中 + MM:SS」+ 运行带 第 N 轮 · 已完成 M / K 步（子代理段 faux 省略=正确）', bandOk, {
      channel: 'A', expected: '生成中 + 第 N 轮 + 已完成段 + 无子代理段', actual: `status=${JSON.stringify(statusText)} band=${JSON.stringify(bandText)}`,
    })

    // ② 运行带点击开 runSettings（r2-s3 G4 设计裁决：运行管理主页；子代理段跳 subagentList）；
    // 关闭后运行带仍在
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="mobile-run-band"]')
      if (el instanceof HTMLElement) el.click()
    })
    const sheetOpened = await pollFor(async () => (await bodyCount('sheet-content')) >= 1, { timeoutMs: 10_000, intervalMs: 300 }).catch(() => false)
    const sheetTitle = await page().evaluate(() => document.querySelector('[data-testid="sheet-title"]')?.textContent ?? '')
    const runSheetOpened = await pollFor(async () => (await bodyCount('mobile-run-settings-sheet')) >= 1, { timeoutMs: 10_000, intervalMs: 300 }).catch(() => false)
    ev.assert('②a 运行带点击打开运行设置 Sheet（数值段可表达）', runSheetOpened === true, {
      channel: 'A', expected: 'run-settings-sheet 恰一份', actual: `title=${JSON.stringify(sheetTitle)}`,
    })
    await page().evaluate(() => {
      // 关闭路径：点子代理段换槽 subagentList（其 close 钮可关）——同时验证 P-4A 换槽语义
      document.querySelector('[data-testid="mobile-run-settings-subagents"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await pollFor(async () => (await bodyCount('subagent-sheet-close')) >= 1, { timeoutMs: 10_000, intervalMs: 300 }).catch(() => {})
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="subagent-sheet-close"]')
      if (el instanceof HTMLElement) el.click()
    })
    await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000, intervalMs: 250 }).catch(() => {})
    const bandAfterSheet = await textOf('mobile-run-band-count')
    ev.assert('②b 关闭 Sheet 运行带仍在（运行现场不被顶掉）', (bandAfterSheet ?? '') !== null && (await bodyCount('mobile-run-band')) === 1, {
      channel: 'A', expected: '运行带仍在', actual: `band=${JSON.stringify(bandAfterSheet)}`,
    })

    // ③ abort：运行带消失 + 状态行已停止 + 计时冻结
    await protocol.call('message.abort', { sessionId: sid }, { timeoutMs: 30_000 }).catch(() => {})
    const stoppedOk = await pollFor(async () => {
      const band = await bodyCount('mobile-run-band')
      const status = await textOf('chat-status-line')
      return band === 0 && (status ?? '').includes('已停止')
    }, { timeoutMs: 30_000, intervalMs: 400 }).catch(() => false)
    const frozenBefore = await textOf('chat-status-line')
    await new Promise((r) => setTimeout(r, 2000))
    const frozenAfter = await textOf('chat-status-line')
    ev.assert('③a abort：运行带消失（不占位）+ 状态行「已停止」', stoppedOk, {
      channel: 'A', expected: '无运行带 + 已停止', actual: `status=${JSON.stringify(frozenBefore)}`,
    })
    ev.assert('③b 计时冻结：停止后状态行前后两次读数相等（2s 间隔不再走表）', frozenBefore !== null && frozenBefore === frozenAfter, {
      channel: 'A', expected: '两次读数相等（冻结）', actual: `before=${JSON.stringify(frozenBefore)} after=${JSON.stringify(frozenAfter)}`,
    })

    // ⑤ 刷新后重进：停止态恢复一致
    await page().reload({ waitUntil: 'domcontentloaded' })
    await pollVisible(page(), 'screen-sessions', { timeoutMs: 30_000 }).catch(() => {})
    const reentered = await openSessionByRow(page(), sid)
    const reloadOk = reentered === true && await pollFor(async () => {
      const band = await bodyCount('mobile-run-band')
      const status = await textOf('chat-status-line')
      return band === 0 && !(status ?? '').includes('生成中')
    }, { timeoutMs: 15_000, intervalMs: 400 }).catch(() => false)
    const afterReloadStatus = await textOf('chat-status-line')
    ev.assert('⑤ 刷新后重进：运行带不存在 + 状态行非运行中（停止态恢复一致）', reloadOk, {
      channel: 'A', expected: '无运行带 + 非生成中', actual: `entered=${reentered} status=${JSON.stringify(afterReloadStatus)}`,
    })

    try {
      await ev.shot(page(), 't2-final')
    } catch (e) {
      ev.step({ step: 'final.shot.skipped', channel: 'C', exitCode: 0, stats: { reason: String(e?.message ?? e).slice(0, 80) } })
    }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
