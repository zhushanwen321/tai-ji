/**
 * rt-running-timer-advances —— realtime-file-refresh B4（bashtail 枝）：运行中计时随输出到达
 * 事件边沿重算（无独立 timer）；drawer 不动。
 *
 * 判据：打开运行中任务 bashTask tab 后不做任何 UI 操作；每次等输出区新行到达（输出增长事件）
 * 后读 bash-task-meta-duration，时长秒数严格递增（至少两次：d1 < d2 < d3）。
 *
 * 通道：A = bash-task-output 增长 + bash-task-meta-duration 文本；B = outputChanged 帧计数；
 * C = registry 仍 running。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createSession, selectSessionByLabel, openBashTaskDrawer, waitBashTaskOutput, readBashTaskDuration,
  parseDurationSeconds, maxLineNumber, countSessionFrames,
} from './lib/rt-lib.mjs'
import { findRegistryEntry, readRegistry, pollUntil, killByPattern } from './lib/fg-bg-lib.mjs'

const SENTINEL = 'RTB4LOOP'
const COMMAND = `echo ${SENTINEL}-start; for i in $(seq 1 45); do echo line-$i; sleep 0.5; done`

export const meta = {
  id: 'rt-running-timer-advances',
  priority: 'P1',
  title: 'realtime-file-refresh B4：运行中计时随输出到达事件边沿重算（无独立 timer，drawer 不动）',
  covers: ['workspace.drawer', 'session.create', 'protocol.events', 'chat.send'],
  requires: ['faux'],
  estimateSec: 300,
  faux: {
    responses: [
      { toolCalls: [{ name: 'bash', args: { command: COMMAND, background: true } }], stopReason: 'toolUse' },
      { text: 'RTB4-STARTED', stopReason: 'stop' },
      { text: 'RTB4-DONE-ACK', stopReason: 'stop' },
    ],
  },
  provable: [
    'A/C：打开运行中任务 bashTask tab 后输出区持续出现新行，且每次输出到达之后 bash-task-meta-duration 秒数严格递增（≥2 次）',
    'A：期间无任何 UI 交互（drawer 不动、不切任务、不重开 tab），计时仅由输出到达事件推动（非独立 timer）',
  ],
  notProvable: ['无输出长跑命令的计时不跳（F6 简化代价，设计登记项）——本剧本只验有输出命令的事件边沿重算'],
}

export async function run(ctx) {
  const { instance, ev, log, dataDir } = ctx
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-b4-'))
  const gotchas = []
  const uncovered = []
  try {
    const protocol = ctx.protocol
    const label = `rt-b4-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd, label })
    ev.step({ step: 'b4.session', channel: 'B', exitCode: 0, stats: { sid, cwd } })

    const evtCursor = protocol.events.length
    const ui = ctx.ui
    const page = await instance.page()
    await selectSessionByLabel(ui, label)
    await protocol.send(sid, 'RTB4 启动后台循环（验证运行中计时事件边沿重算）')
    const entry = await pollUntil(() => {
      const e = findRegistryEntry(readRegistry(dataDir, sid), SENTINEL)
      return e && e.state === 'running' ? e : undefined
    }, { timeoutMs: 30_000, intervalMs: 200 })
    ev.assert('C: registry 登记 running 后台任务条目', Boolean(entry?.taskId), {
      channel: 'C', expected: 'running entry', actual: entry ? JSON.stringify({ taskId: entry.taskId, state: entry.state }).slice(0, 200) : '30s 内无登记条目',
    })
    if (!entry?.taskId) {
      uncovered.push('后台任务未登记，B4 断言未执行')
      return { uncovered, gotchas }
    }
    const taskId = entry.taskId

    await ui.expectVisible('testid=composer-tray', { timeoutMs: 20_000 })
    await openBashTaskDrawer(ui, page, SENTINEL)
    await ui.expectVisible('testid=bash-task-kill', { timeoutMs: 10_000 })

    // 先等首屏输出（保证面板已联通 output）
    let text = await waitBashTaskOutput(page, (t) => maxLineNumber(t) >= 1, 20_000)
    let maxSeen = maxLineNumber(text)
    const d1Text = await readBashTaskDuration(page)
    const d1 = parseDurationSeconds(d1Text)
    ev.assert('A: 初始时长文本可解析（MM:SS）', d1 !== null, { channel: 'A', expected: '含时长数字', actual: d1Text })

    // 两次「等输出增长 → 读时长」；期间零 UI 操作（drawer 不动）
    let prev = d1 ?? 0
    const samples = [{ text: d1Text, seconds: d1, maxLine: maxSeen }]
    for (let i = 0; i < 2; i += 1) {
      const target = maxSeen + 3
      text = await waitBashTaskOutput(page, (t) => maxLineNumber(t) >= target, 25_000)
      maxSeen = maxLineNumber(text)
      const durText = await readBashTaskDuration(page)
      const secs = parseDurationSeconds(durText)
      const reg = findRegistryEntry(readRegistry(dataDir, sid), SENTINEL)
      const detailVisible = await page.locator('[data-testid="bash-task-detail"]').isVisible().catch(() => false)
      ev.assert(
        `A: 第 ${i + 1} 次输出到达（line-${maxSeen}）后时长文本递增（${prev}s → ${secs}s，drawer 未动）`,
        secs !== null && secs > prev && reg?.state === 'running' && detailVisible,
        {
          channel: 'A',
          expected: `seconds > ${prev} ∧ registry=running ∧ bash-task-detail 在场`,
          actual: { durText, seconds: secs, state: reg?.state ?? null, detailVisible },
        },
      )
      samples.push({ text: durText, seconds: secs, maxLine: maxSeen })
      prev = secs ?? prev
    }
    await ev.shot(page, 'b4-timer-edges')

    const changed = countSessionFrames(protocol, evtCursor, 'backgroundTask:outputChanged', sid)
    ev.assert('B: 输出到达提示帧到达（计时重算的事件源，≥2）', changed >= 2, {
      channel: 'B', expected: '≥ 2 帧', actual: `${changed} 帧`,
    })
    ev.step({
      step: 'b4.summary', channel: 'A', exitCode: 0,
      stats: { taskId, samples, outputChangedFrames: changed },
    })
    log(`b4 done sid=${sid} taskId=${taskId} samples=${JSON.stringify(samples)}`)
  } finally {
    const killed = killByPattern(SENTINEL)
    if (killed.length > 0) ev.step({ step: 'b4.cleanup', channel: 'C', exitCode: 0, stats: { killed } })
    fs.rmSync(cwd, { recursive: true, force: true })
  }
  return { uncovered, gotchas }
}
