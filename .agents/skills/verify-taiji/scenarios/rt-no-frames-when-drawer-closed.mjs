/**
 * rt-no-frames-when-drawer-closed —— realtime-file-refresh B5（bashtail 枝）：drawer 从未打开过
 * 运行中任务 → 该任务期间零 backgroundTask:outputChanged 帧（B 通道计数），
 * backgroundTask:updated 仍到达（既有行为不变）。
 *
 * 通道：B = 协议客户端帧计数（outputChanged / updated）+ CDP WS 帧计数（renderer 从未发
 * backgroundTask.outputWatch）；C = registry 终态。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createSession, watchWsFrames, selectSessionByLabel, countSessionFrames, waitTaskTerminal,
} from './lib/rt-lib.mjs'
import { findRegistryEntry, readRegistry, pollUntil, killByPattern } from './lib/fg-bg-lib.mjs'

const SENTINEL = 'RTB5LOOP'
const COMMAND = `echo ${SENTINEL}-start; for i in $(seq 1 10); do echo line-$i; sleep 0.5; done`

export const meta = {
  id: 'rt-no-frames-when-drawer-closed',
  priority: 'P1',
  title: 'realtime-file-refresh B5：drawer 从未打开 → 零 outputChanged 帧，updated 仍到达',
  covers: ['workspace.drawer', 'session.create', 'protocol.events', 'chat.send'],
  requires: ['faux'],
  estimateSec: 300,
  faux: {
    responses: [
      { toolCalls: [{ name: 'bash', args: { command: COMMAND, background: true } }], stopReason: 'toolUse' },
      { text: 'RTB5-STARTED', stopReason: 'stop' },
      { text: 'RTB5-DONE-ACK', stopReason: 'stop' },
    ],
  },
  provable: [
    'B：任务全生命周期（running → exited）协议客户端零 backgroundTask:outputChanged 帧（无订阅者零观测）',
    'B：backgroundTask:updated 帧仍到达（既有广播行为不变）',
    'B：CDP WS 帧计数 renderer 从未发送 backgroundTask.outputWatch / 收到 outputChanged；A 通道 bash-task-detail 从未渲染（drawer 从未打开）',
  ],
  notProvable: ['runtime 内部 fs.watch 句柄数量（以零帧 + 未订阅作等价旁证）'],
}

export async function run(ctx) {
  const { instance, ev, log, dataDir } = ctx
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-b5-'))
  const gotchas = []
  const uncovered = []
  let ws = null
  try {
    const protocol = ctx.protocol
    const label = `rt-b5-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd, label })
    ev.step({ step: 'b5.session', channel: 'B', exitCode: 0, stats: { sid, cwd } })

    // 激活会话渲染 composer（但不打开 bash 托盘面板 / drawer）
    const ui = ctx.ui
    const page = await instance.page()
    ws = await watchWsFrames(page)
    const wsCursor = ws.cursor()
    await selectSessionByLabel(ui, label)

    const evtCursor = protocol.events.length
    await protocol.send(sid, 'RTB5 启动后台循环（全程不打开 drawer）')
    const entry = await pollUntil(() => {
      const e = findRegistryEntry(readRegistry(dataDir, sid), SENTINEL)
      return e && e.state === 'running' ? e : undefined
    }, { timeoutMs: 30_000, intervalMs: 200 })
    ev.assert('C: registry 登记 running 后台任务条目', Boolean(entry?.taskId), {
      channel: 'C', expected: 'running entry', actual: entry ? JSON.stringify({ taskId: entry.taskId, state: entry.state }).slice(0, 200) : '30s 内无登记条目',
    })
    if (!entry?.taskId) {
      uncovered.push('后台任务未登记，B5 断言未执行')
      return { uncovered, gotchas }
    }
    const taskId = entry.taskId

    // 等任务自然退出（期间 drawer 从未打开）
    const terminal = await waitTaskTerminal(dataDir, sid, SENTINEL, 60_000)
    ev.assert('C: 任务自然退出（registry 终态）', Boolean(terminal), {
      channel: 'C', expected: 'state ∈ exited/orphaned', actual: terminal ? `${terminal.state}/${terminal.reason ?? ''}` : '60s 内未退出',
    })

    // B：outputChanged 零帧（协议 + CDP）
    const outputChangedProto = countSessionFrames(protocol, evtCursor, 'backgroundTask:outputChanged', sid)
    const outputChangedCdp = ws.since(wsCursor).received('backgroundTask:outputChanged')
    const watchSent = ws.since(wsCursor).sent('backgroundTask.outputWatch')
    ev.assert('B: 任务期间零 backgroundTask:outputChanged 帧（协议通道）+ renderer 从未发 outputWatch', outputChangedProto === 0 && outputChangedCdp === 0 && watchSent === 0, {
      channel: 'B',
      expected: 'outputChanged=0 ∧ outputChanged(CDP)=0 ∧ outputWatch=0',
      actual: { outputChangedProto, outputChangedCdp, watchSent },
    })

    // B：updated 仍到达（含终态条目）
    const updatedFrames = protocol.events.slice(evtCursor).filter((e) => e.type === 'backgroundTask:updated' && e.payload?.sessionId === sid)
    const hasTerminal = updatedFrames.some((e) =>
      Array.isArray(e.payload?.tasks) && e.payload.tasks.some((t) => t.taskId === taskId && t.state !== 'running' && t.state !== 'killing'),
    )
    ev.assert('B: backgroundTask:updated 仍到达（既有行为不变，含终态条目）', updatedFrames.length >= 1 && hasTerminal, {
      channel: 'B', expected: 'updated ≥1 且含终态条目', actual: { frames: updatedFrames.length, hasTerminal },
    })

    // A：drawer 从未打开
    const detailCount = await page.locator('[data-testid="bash-task-detail"]').count()
    const panelCount = await page.locator('[data-testid="tray-native-panel"]').count()
    ev.assert('A: drawer / bashTask 面板从未渲染（drawer 从未打开）', detailCount === 0 && panelCount === 0, {
      channel: 'A', expected: 'bash-task-detail=0 ∧ tray-native-panel=0', actual: { detailCount, panelCount },
    })
    await ev.shot(page, 'b5-no-drawer')

    ev.step({
      step: 'b5.summary', channel: 'B', exitCode: 0,
      stats: { taskId, outputChangedProto, outputChangedCdp, watchSent, updatedFrames: updatedFrames.length, hasTerminal },
    })
    log(`b5 done sid=${sid} taskId=${taskId}`)
  } finally {
    if (ws) await ws.stop().catch(() => {})
    const killed = killByPattern(SENTINEL)
    if (killed.length > 0) ev.step({ step: 'b5.cleanup', channel: 'C', exitCode: 0, stats: { killed } })
    fs.rmSync(cwd, { recursive: true, force: true })
  }
  return { uncovered, gotchas }
}
