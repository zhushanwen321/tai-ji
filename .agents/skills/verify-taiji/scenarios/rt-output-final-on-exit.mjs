/**
 * rt-output-final-on-exit —— realtime-file-refresh B2（bashtail 枝）：命令退出后 drawer 输出区
 * 呈现最终输出（末尾 = line-30，含 exit 边沿前的最后一次写入）。
 *
 * 通道三角：A = bash-task-output 末尾行 + bash-task-meta-exit 在场 / bash-task-kill 消失；
 * B = backgroundTask:updated（exit 边沿）帧 + backgroundTask.output 请求计数（初始 + 重拉）；
 * C = registry 终态（state=exited / exitCode=0）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createSession, watchWsFrames, selectSessionByLabel, openBashTaskDrawer, readBashTaskOutput,
  waitBashTaskOutput, waitTaskTerminal, countSessionFrames,
} from './lib/rt-lib.mjs'
import { findRegistryEntry, readRegistry, pollUntil, killByPattern } from './lib/fg-bg-lib.mjs'

const SENTINEL = 'RTB2LOOP'
const COMMAND = `echo ${SENTINEL}-start; for i in $(seq 1 30); do echo line-$i; sleep 0.5; done`

export const meta = {
  id: 'rt-output-final-on-exit',
  priority: 'P1',
  title: 'realtime-file-refresh B2：命令退出后 drawer 输出区呈现最终输出（末尾 line-30）',
  covers: ['workspace.drawer', 'session.create', 'protocol.events', 'chat.send'],
  requires: ['faux'],
  estimateSec: 300,
  faux: {
    responses: [
      { toolCalls: [{ name: 'bash', args: { command: COMMAND, background: true } }], stopReason: 'toolUse' },
      { text: 'RTB2-STARTED', stopReason: 'stop' },
      { text: 'RTB2-DONE-ACK', stopReason: 'stop' },
    ],
  },
  provable: [
    'A/C：运行期间打开 bashTask tab（输出区出现 line-N 且任务 running）→ 任务退出后输出区末尾 = line-30（最终输出）',
    'A：退出后 bash-task-meta-exit 出现、bash-task-kill 消失（终态渲染）',
    'B：backgroundTask:updated 帧到达且 payload 含终态条目；backgroundTask.output 请求计数 ≥2（初始 + exit 边沿/重拉）',
  ],
  notProvable: ['退出边沿 re-tail 与最后一帧 outputChanged 的先后归属（单测锁定 updated 帧也 re-tail；真机以最终输出 line-30 为准）'],
}

export async function run(ctx) {
  const { instance, ev, log, dataDir } = ctx
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-b2-'))
  const gotchas = []
  const uncovered = []
  let ws = null
  try {
    const protocol = ctx.protocol
    const label = `rt-b2-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd, label })
    ev.step({ step: 'b2.session', channel: 'B', exitCode: 0, stats: { sid, cwd } })

    const evtCursor = protocol.events.length
    const ui = ctx.ui
    const page = await instance.page()
    ws = await watchWsFrames(page)
    await selectSessionByLabel(ui, label)
    await protocol.send(sid, 'RTB2 启动后台循环命令（跑完后断言最终输出）')
    const entry = await pollUntil(() => {
      const e = findRegistryEntry(readRegistry(dataDir, sid), SENTINEL)
      return e && e.state === 'running' ? e : undefined
    }, { timeoutMs: 30_000, intervalMs: 200 })
    ev.assert('C: registry 登记 running 后台任务条目', Boolean(entry?.taskId), {
      channel: 'C', expected: 'running entry', actual: entry ? JSON.stringify({ taskId: entry.taskId, state: entry.state }).slice(0, 200) : '30s 内无登记条目',
    })
    if (!entry?.taskId) {
      uncovered.push('后台任务未登记，B2 真机断言未执行')
      return { uncovered, gotchas }
    }
    const taskId = entry.taskId

    await ui.expectVisible('testid=composer-tray', { timeoutMs: 20_000 })
    await openBashTaskDrawer(ui, page, SENTINEL)
    await ui.expectVisible('testid=bash-task-kill', { timeoutMs: 10_000 })

    // 运行期先行输出（证明 tab 在退出前已打开并跟随）
    await waitBashTaskOutput(page, (t) => /line-\d+/.test(t), 20_000)
    const wsCursor = ws.cursor()

    // 等退出（registry 终态）
    const terminal = await waitTaskTerminal(dataDir, sid, SENTINEL, 60_000)
    ev.assert('C: registry 条目终态落定（退出边沿）', Boolean(terminal && terminal.state !== 'running'), {
      channel: 'C', expected: 'state ∈ exited / orphaned', actual: terminal ? JSON.stringify({ state: terminal.state, exitCode: terminal.exitCode, reason: terminal.reason }).slice(0, 200) : '60s 内未转终态',
    })
    if (!terminal) {
      uncovered.push('任务未在 60s 内退出，B2 终态输出断言未执行')
      return { uncovered, gotchas }
    }

    // A：最终输出（line-30 为末尾行）
    const finalText = await waitBashTaskOutput(page, (t) => /\bline-30\b/.test(t), 25_000)
    const tailLines = finalText.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)
    const lastLine = tailLines[tailLines.length - 1] ?? ''
    ev.assert('A: 退出后输出区末尾 = line-30（最终输出，含退出前最后一次写入）', lastLine === 'line-30', {
      channel: 'A', expected: '最后非空行 = line-30', actual: { lastLine, tail: tailLines.slice(-4) },
    })
    const exitVisible = await page.locator('[data-testid="bash-task-meta-exit"]').isVisible().catch(() => false)
    const killVisible = await page.locator('[data-testid="bash-task-kill"]').isVisible().catch(() => false)
    ev.assert('A: 退出后 bash-task-meta-exit 出现、bash-task-kill 消失', exitVisible && !killVisible, {
      channel: 'A', expected: 'exit 可见 ∧ kill 不可见', actual: { exitVisible, killVisible },
    })
    await ev.shot(page, 'b2-final-output')

    // B：updated 帧（终态条目）+ 重拉请求计数 + 提示帧形状
    const updatedFrames = protocol.events
      .slice(evtCursor)
      .filter((e) => e.type === 'backgroundTask:updated' && e.payload?.sessionId === sid)
    const terminalUpdated = updatedFrames.find((e) =>
      Array.isArray(e.payload?.tasks) &&
      e.payload.tasks.some((t) => t.taskId === taskId && t.state !== 'running' && t.state !== 'killing'),
    )
    ev.assert('B: backgroundTask:updated 帧到达且携带终态条目（exit 边沿权威信号）', Boolean(terminalUpdated), {
      channel: 'B', expected: 'updated 帧含 taskId 终态条目', actual: `updated 帧数=${updatedFrames.length}`,
    })
    const outputSent = ws.since(wsCursor).sent('backgroundTask.output')
    ev.assert('B: 退出窗口 renderer 重拉 backgroundTask.output（≥1 次：exit 边沿/尾随帧触发）', outputSent >= 1, {
      channel: 'B', expected: '≥ 1 次', actual: `${outputSent} 次（自 ${wsCursor} 起）`,
    })
    const outputChangedFrames = protocol.events
      .slice(evtCursor)
      .filter((e) => e.type === 'backgroundTask:outputChanged' && e.payload?.sessionId === sid)
    const shapeViolations = []
    for (const f of outputChangedFrames) {
      const keys = Object.keys(f.payload ?? {}).sort().join(',')
      if (keys !== 'sessionId,taskId' || 'text' in (f.payload ?? {}) || 'content' in (f.payload ?? {})) shapeViolations.push(keys)
    }
    ev.assert('B: outputChanged 提示帧只带 sessionId + taskId（无输出内容）', shapeViolations.length === 0, {
      channel: 'B', expected: '零形状违规', actual: { frames: outputChangedFrames.length, violations: shapeViolations.slice(0, 5) },
    })
    ev.step({
      step: 'b2.summary', channel: 'B', exitCode: 0,
      stats: { lastLine, updatedFrames: updatedFrames.length, outputSent, outputChanged: outputChangedFrames.length, terminalState: terminal.state },
    })
    log(`b2 done sid=${sid} taskId=${taskId} lastLine=${lastLine}`)
  } finally {
    if (ws) await ws.stop().catch(() => {})
    const killed = killByPattern(SENTINEL)
    if (killed.length > 0) ev.step({ step: 'b2.cleanup', channel: 'C', exitCode: 0, stats: { killed } })
    fs.rmSync(cwd, { recursive: true, force: true })
  }
  return { uncovered, gotchas }
}
