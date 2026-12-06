/**
 * mobile-run-in-chat —— 运行现场并入聊天主链（mobile-v3 重构阶段 1 run-in-chat 枝；acceptance T2）。
 *
 * 真实用户路径：发送 faux 长回合 → 页头状态行「生成中 + 已观察 MM:SS」→ 运行带
 * `第 N 轮 · 已完成 M / K 步`（子代理段 faux 环境省略 = 正确行为，单测承载）→ 点击运行带
 * 开 subagentList → 关闭运行带仍在 → 协议 abort → 运行带消失 + 状态行「已停止」+ 计时冻结
 * → 刷新重进：无运行带、状态行非运行中（停止态恢复一致）。
 *
 * 装配：faux 零 token + mkdtemp 仓库；长回合用阻塞 bash（.release 文件释放）驱动翻转。
 *
 * 枝边界（诚实登记）：会话行 pill / 时间列归 T4（session-row）；待处理条归 T3（pending-ia）；
 * 真子代理运行带「S 个子代理」段 = 人工验收点（faux 无子代理引擎产物）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible } from './lib/mobile-drive.mjs'

const RESPONSES = [
  {
    toolCalls: [
      { name: 'bash', args: { command: 'while [ ! -e .release ]; do sleep 0.1; done; echo r2s1-released-ok' } },
      { name: 'read', args: { path: 'README.md' } },
    ],
    stopReason: 'toolUse',
  },
  { text: '运行现场冒烟完成（R2S1-T2-DONE）。', stopReason: 'stop' },
]

export const meta = {
  id: 'mobile-run-in-chat',
  priority: 'P0',
  title: '运行现场并入聊天：页头状态行生成中 + 运行带轮次/步数文案 / 点击开 subagentList / 停止后运行带消失 + 状态行已停止 + 计时冻结 / 刷新恢复一致',
  covers: ['chat.send', 'chat.abort', 'render.run-band', 'mobile.run.scene'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 240,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  provable: [
    '生成中：页头状态行含「生成中」+ MM:SS 读数（本端观察计时）；运行带在场且匹配 第 \\d+ 轮 + 已完成 M / K 步',
    '运行带点击 → subagentList Sheet 打开；关闭 Sheet 运行带仍在（不顶掉运行现场）',
    'abort：运行带消失不占位 + 状态行「已停止」+ 计时冻结（前后两次读数相等）',
    '无子代理时运行带不含「个子代理」段（无源段省略，显示假段才违规）',
    '刷新后重进：运行带不存在、状态行非运行中（停止态恢复一致）',
  ],
  notProvable: [
    '真子代理「S 个子代理」段端到端——faux 无子代理引擎产物，人工验收点（真模型会话核对）；省略/渲染逻辑由 run-band.test.ts 单测承载',
    '会话行时间列（运行 MM:SS ↔ 挂钟冻结）——归 T4（session-row 枝）',
  ],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r2s1-run-in-chat-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), 'r2s1-run-in-chat seed\n')
  fs.writeFileSync(path.join(cwd, '.gitignore'), '.release\n')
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
    '长回合经阻塞 bash（.release 释放）驱动 running → completed 翻转；abort 走协议 message.abort',
    '子代理段 faux 不可达（无子代理引擎产物）——本剧本断言其省略侧；渲染侧 run-band.test.ts 承载',
  ]
  const page = () => ctxShell.page

  let ctxShell = null
  try {
    const cwd = setupRepo()
    const created = await protocol.call('session.create', { cwd, label: 'r2s1-run-in-chat' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid, cwd: path.basename(cwd) } })

    const opened = await openConnectedShell(ctx)
    ctxShell = opened.shell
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

    // ── 发送触发长回合（阻塞 bash 在途）──
    await page().evaluate(() => {
      const input = document.querySelector('[data-testid="mobile-composer"] textarea, [data-testid="mobile-composer"] input')
      if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
        input.value = 'run scene smoke'
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    const sendBtn = page().evaluate(() => {
      const btn = document.querySelector('[data-testid="mobile-composer-send"]')
      if (btn instanceof HTMLElement) btn.click()
      return btn !== null
    })
    const sent = await sendBtn
    if (!sent) {
      uncovered.push('发送未驱动：composer-send 不在场（Composer 形态变化）')
      return { uncovered, gotchas }
    }

    // ① 生成中：状态行 + 运行带（predicate 返回布尔——pollFor 以 truthy 判就绪）
    const runningReady = await pollFor(async () => {
      const status = await textOf('chat-status-line')
      const band = await bodyCount('mobile-run-band')
      return (status ?? '').includes('生成中') && band === 1
    }, { timeoutMs: 30_000, intervalMs: 400 }).catch(() => false)
    const statusText = await textOf('chat-status-line')
    const bandText = (await textOf('mobile-run-band-count')) ?? ''
    const bandOk = runningReady
      && /第 \d+ 轮/.test(bandText) && bandText.includes('已完成')
      && !bandText.includes('个子代理') // faux 无子代理：段省略 = 正确（假段才违规）
    ev.assert('① 生成中：状态行「生成中 + MM:SS」+ 运行带 第 N 轮 · 已完成 M / K 步（子代理段 faux 省略=正确）', bandOk, {
      channel: 'A', expected: '生成中 + 第 N 轮 + 已完成段 + 无子代理段', actual: `status=${JSON.stringify(statusText)} band=${JSON.stringify(bandText)}`,
    })

    // ② 运行带点击开 subagentList；关闭后运行带仍在
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="mobile-run-band"]')
      if (el instanceof HTMLElement) el.click()
    })
    const sheetOpened = await pollFor(async () => (await bodyCount('sheet-content')) >= 1, { timeoutMs: 10_000, intervalMs: 300 }).catch(() => false)
    const sheetTitle = await page().evaluate(() => document.querySelector('[data-testid="sheet-title"]')?.textContent ?? '')
    ev.assert('②a 运行带点击打开子代理列表 Sheet（空态可表达）', sheetOpened === true, {
      channel: 'A', expected: 'sheet-content 恰一份', actual: `title=${JSON.stringify(sheetTitle)}`,
    })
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
    const frozenBefore = await textOf('chat-status-line')
    await protocol.call('message.abort', { sessionId: sid }, { timeoutMs: 30_000 }).catch(() => {})
    const stoppedOk = await pollFor(async () => {
      const band = await bodyCount('mobile-run-band')
      const status = await textOf('chat-status-line')
      return band === 0 && (status ?? '').includes('已停止')
    }, { timeoutMs: 30_000, intervalMs: 400 }).catch(() => false)
    const stoppedStatus = await textOf('chat-status-line')
    ev.assert('③a abort：运行带消失（不占位）+ 状态行「已停止」', stoppedOk, {
      channel: 'A', expected: '无运行带 + 已停止', actual: `status=${JSON.stringify(stoppedStatus)}`,
    })
    const frozenAfter = await textOf('chat-status-line')
    ev.assert('③b 计时冻结：停止后状态行前后两次读数相等（不再走表）', frozenBefore === frozenAfter, {
      channel: 'A', expected: '两次读数相等（冻结）', actual: `before=${JSON.stringify(frozenBefore)} after=${JSON.stringify(frozenAfter)}`,
    })

    // ④⑤ 刷新后重进：停止态恢复一致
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
