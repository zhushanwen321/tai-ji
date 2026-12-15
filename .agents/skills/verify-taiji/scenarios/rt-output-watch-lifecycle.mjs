/**
 * rt-output-watch-lifecycle —— realtime-file-refresh B3（bashtail 枝）：outputWatch 订阅生命周期。
 *
 * 判据：
 * 1) 打开运行中任务 bashTask tab → 收到 backgroundTask:outputChanged 帧（renderer 发 outputWatch）；
 * 2) 关闭 drawer → renderer 发 outputUnwatch，帧计数停止增长（输出文件继续写入 3+3 行期间零帧）；
 * 3) 重开再关两次 → runtime 日志该 (sid, taskId) 末条订阅记录 subscribers=0（订阅表无该任务）；
 * 4) 再打开并等任务自然退出 → runtime 自动释放订阅（日志 outputWatch release ... reason=task-ended）。
 *
 * 通道：A = drawer/托盘 DOM 开合；B = 协议帧 + CDP WS 帧计数 + runtime 日志探针；C = registry / 输出文件行数。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createSession, watchWsFrames, selectSessionByLabel, openBashTaskDrawer, closeDrawer,
  countSessionFrames, waitWsSent, outputLineCount, waitOutputLines, readRuntimeLogText,
  waitRuntimeLog, lastOutputWatchLogLine, waitTaskTerminal,
} from './lib/rt-lib.mjs'
import { findRegistryEntry, readRegistry, pollUntil, killByPattern } from './lib/fg-bg-lib.mjs'

const SENTINEL = 'RTB3LOOP'
const COMMAND = `echo ${SENTINEL}-start; for i in $(seq 1 80); do echo line-$i; sleep 0.5; done`

export const meta = {
  id: 'rt-output-watch-lifecycle',
  priority: 'P1',
  title: 'realtime-file-refresh B3：outputWatch 订阅生命周期（关闭停帧 / 归零退订 / 退出自动清理）',
  covers: ['workspace.drawer', 'session.create', 'protocol.events', 'chat.send'],
  requires: ['faux'],
  estimateSec: 360,
  faux: {
    responses: [
      { toolCalls: [{ name: 'bash', args: { command: COMMAND, background: true } }], stopReason: 'toolUse' },
      { text: 'RTB3-STARTED', stopReason: 'stop' },
      { text: 'RTB3-DONE-ACK', stopReason: 'stop' },
    ],
  },
  provable: [
    'A/B：打开 bashTask tab 后收到 backgroundTask:outputChanged 帧且 renderer 发出 backgroundTask.outputWatch',
    'B：关闭 drawer 后 renderer 发 backgroundTask.outputUnwatch；随后输出文件继续写入 3+3 行期间零 outputChanged 帧（协议 + CDP 双通道）',
    'B/C：重开再关两次后 runtime 日志该任务末条订阅记录 subscribers=0（runtime 订阅表无该任务）',
    'B/C：任务自然退出后 runtime 日志出现 outputWatch release reason=task-ended subscribers=0（订阅自动清理）',
  ],
  notProvable: ['fs.watch 句柄级计数探针（以 runtime 日志订阅表记录 + 帧计数停止增长作旁证）'],
}

export async function run(ctx) {
  const { instance, ev, log, dataDir } = ctx
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-b3-'))
  const gotchas = []
  const uncovered = []
  let ws = null
  try {
    const protocol = ctx.protocol
    const label = `rt-b3-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd, label })
    ev.step({ step: 'b3.session', channel: 'B', exitCode: 0, stats: { sid, cwd } })

    const evtCursor = protocol.events.length
    const ui = ctx.ui
    const page = await instance.page()
    ws = await watchWsFrames(page)
    await selectSessionByLabel(ui, label)
    await protocol.send(sid, 'RTB3 启动后台长循环（验证订阅生命周期）')
    const entry = await pollUntil(() => {
      const e = findRegistryEntry(readRegistry(dataDir, sid), SENTINEL)
      return e && e.state === 'running' ? e : undefined
    }, { timeoutMs: 30_000, intervalMs: 200 })
    ev.assert('C: registry 登记 running 后台任务条目', Boolean(entry?.taskId), {
      channel: 'C', expected: 'running entry', actual: entry ? JSON.stringify({ taskId: entry.taskId, state: entry.state }).slice(0, 200) : '30s 内无登记条目',
    })
    if (!entry?.taskId) {
      uncovered.push('后台任务未登记，B3 断言未执行')
      return { uncovered, gotchas }
    }
    const taskId = entry.taskId
    const runEntry = entry

    // ── 1. 打开 drawer：订阅建立 + outputChanged 帧到达 ──
    await ui.expectVisible('testid=composer-tray', { timeoutMs: 20_000 })
    await openBashTaskDrawer(ui, page, SENTINEL)
    await ui.expectVisible('testid=bash-task-detail', { timeoutMs: 15_000 })
    const frameEvt = await protocol.waitFor(
      (e) => e.type === 'backgroundTask:outputChanged' && e.payload?.sessionId === sid && e.payload?.taskId === taskId,
      { sessionId: sid, since: evtCursor, timeoutMs: 25_000 },
    )
    const watchSent = await waitWsSent(ws, 0, 'backgroundTask.outputWatch', (p) => p.sessionId === sid && p.taskId === taskId, 15_000)
    ev.assert('A/B: 打开 bashTask tab 后收到 outputChanged 帧且 renderer 发出 outputWatch', Boolean(frameEvt && watchSent), {
      channel: 'B', expected: 'outputChanged 帧 + outputWatch 请求', actual: { frame: Boolean(frameEvt), watchSent: Boolean(watchSent) },
    })

    // ── 2. 关闭 drawer：outputUnwatch → 帧计数停止增长（事件驱动：以输出文件继续写入为观测窗口） ──
    const beforeCloseCursor = ws.cursor()
    await closeDrawer(ui)
    const unwatchSent = await waitWsSent(ws, beforeCloseCursor, 'backgroundTask.outputUnwatch', (p) => p.taskId === taskId, 15_000)
    ev.assert('B: 关闭 drawer 后 renderer 发出 backgroundTask.outputUnwatch', Boolean(unwatchSent), {
      channel: 'B', expected: 'outputUnwatch(sid,taskId)', actual: JSON.stringify(unwatchSent?.payload ?? null),
    })

    const baseLines = outputLineCount(runEntry)
    const grown1 = await waitOutputLines(runEntry, baseLines + 3, 25_000)
    ev.assert('C: drawer 关闭后任务继续输出（输出文件增长 3 行——零帧观测窗前提）', grown1 >= baseLines + 3, {
      channel: 'C', expected: `≥ ${baseLines + 3} 行`, actual: `${grown1} 行`,
    })
    const protoCursorClosed = protocol.events.length
    const wsCursorClosed = ws.cursor()
    const grown2 = await waitOutputLines(runEntry, baseLines + 6, 25_000)
    const framesWhileClosed = countSessionFrames(protocol, protoCursorClosed, 'backgroundTask:outputChanged', sid)
    const cdpWhileClosed = ws.since(wsCursorClosed).received('backgroundTask:outputChanged')
    const watchWhileClosed = ws.since(wsCursorClosed).sent('backgroundTask.outputWatch')
    ev.assert(
      'B: drawer 关闭后输出继续写入 3 行期间零 backgroundTask:outputChanged 帧（协议 + CDP 双通道）零重订阅',
      grown2 >= baseLines + 6 && framesWhileClosed === 0 && cdpWhileClosed === 0 && watchWhileClosed === 0,
      {
        channel: 'B',
        expected: 'outputChanged(协议)=0 ∧ outputChanged(CDP)=0 ∧ outputWatch=0（输出继续增长）',
        actual: { grown2, baseLines, framesWhileClosed, cdpWhileClosed, watchWhileClosed },
      },
    )
    await ev.shot(page, 'b3-drawer-closed')

    // ── 3. 重开再关两次 → runtime 订阅表归零 ──
    for (let i = 0; i < 2; i += 1) {
      const reg = findRegistryEntry(readRegistry(dataDir, sid), SENTINEL)
      ev.assert(`C: 第 ${i + 1} 轮重开前任务仍 running`, reg?.state === 'running', {
        channel: 'C', expected: 'running', actual: reg?.state ?? null,
      })
      const openCursor = ws.cursor()
      await openBashTaskDrawer(ui, page, SENTINEL)
      await waitWsSent(ws, openCursor, 'backgroundTask.outputWatch', (p) => p.taskId === taskId, 15_000)
      const closeCursor = ws.cursor()
      await closeDrawer(ui)
      await waitWsSent(ws, closeCursor, 'backgroundTask.outputUnwatch', (p) => p.taskId === taskId, 15_000)
      await ui.expectGone('testid=bash-task-detail', { timeoutMs: 10_000 })
    }
    const zeroLog = await waitRuntimeLog(dataDir, (text) => {
      const last = lastOutputWatchLogLine(text, sid, taskId)
      return last && last.includes('subscribers=0') ? last : null
    }, 15_000)
    ev.assert('B: 重开再关两次后 runtime 订阅表无该任务（日志末条订阅记录 subscribers=0）', Boolean(zeroLog), {
      channel: 'B',
      expected: '末条 outputWatch/outputUnwatch 记录含 subscribers=0',
      actual: zeroLog ?? lastOutputWatchLogLine(readRuntimeLogText(dataDir), sid, taskId),
    })

    // ── 4. 再打开并等任务自然退出 → runtime 自动清理订阅 ──
    await openBashTaskDrawer(ui, page, SENTINEL)
    await ui.expectVisible('testid=bash-task-detail', { timeoutMs: 15_000 })
    const terminal = await waitTaskTerminal(dataDir, sid, SENTINEL, 90_000)
    ev.assert('C: 任务自然退出（registry 终态）', Boolean(terminal), {
      channel: 'C', expected: 'state ∈ exited/orphaned', actual: terminal ? `${terminal.state}/${terminal.reason ?? ''}` : '90s 内未退出',
    })
    const releaseLine = `outputWatch release sid=${sid} taskId=${taskId} reason=task-ended subscribers=0`
    const released = await waitRuntimeLog(dataDir, (text) => {
      const hit = text.split('\n').find((l) => l.includes(releaseLine))
      return hit ?? null
    }, 20_000)
    ev.assert('B/C: 任务退出后 runtime 自动释放订阅（日志 reason=task-ended subscribers=0）', Boolean(released), {
      channel: 'B',
      expected: releaseLine,
      actual: released ?? lastOutputWatchLogLine(readRuntimeLogText(dataDir), sid, taskId),
    })
    const lastLine = lastOutputWatchLogLine(readRuntimeLogText(dataDir), sid, taskId)
    ev.assert('B: 退出收尾后该任务末条订阅记录 subscribers=0（订阅表无残留）', Boolean(lastLine && lastLine.includes('subscribers=0')), {
      channel: 'B', expected: '含 subscribers=0', actual: lastLine,
    })
    ev.step({
      step: 'b3.summary', channel: 'B', exitCode: 0,
      stats: { taskId, grown1, grown2, framesWhileClosed, releaseLine: Boolean(released), lastLine },
    })
    log(`b3 done sid=${sid} taskId=${taskId}`)
  } finally {
    if (ws) await ws.stop().catch(() => {})
    const killed = killByPattern(SENTINEL)
    if (killed.length > 0) ev.step({ step: 'b3.cleanup', channel: 'C', exitCode: 0, stats: { killed } })
    fs.rmSync(cwd, { recursive: true, force: true })
  }
  return { uncovered, gotchas }
}
