/**
 * rt-output-lost-state —— realtime-file-refresh B6（bashtail 枝）：运行中任务的输出日志文件被外部
 * 删除 → 下一次 outputChanged / updated 重拉后输出区显示 lost 态提示（既有「输出不可用」文案），
 * 不显示旧内容。
 *
 * 通道：A = bash-task-output-unavailable 可见 / bash-task-output 消失（旧内容不保留）；
 * B = backgroundTask:outputChanged 帧 + renderer 重拉 backgroundTask.output；
 * C = 外部 unlink 事实 + runtime 日志 output-file-watcher 收窄拆除记录。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createSession, watchWsFrames, selectSessionByLabel, openBashTaskDrawer, readBashTaskOutput,
  waitBashTaskOutput, countSessionFrames, waitRuntimeLog,
} from './lib/rt-lib.mjs'
import { findRegistryEntry, readRegistry, pollUntil, killByPattern } from './lib/fg-bg-lib.mjs'

const SENTINEL = 'RTB6LOOP'
const COMMAND = `echo ${SENTINEL}-start; for i in $(seq 1 80); do echo line-$i; sleep 0.5; done`

export const meta = {
  id: 'rt-output-lost-state',
  priority: 'P1',
  title: 'realtime-file-refresh B6：输出日志文件被外部删除 → 重拉后 lost 态提示（不显示旧内容）',
  covers: ['workspace.drawer', 'session.create', 'protocol.events', 'chat.send'],
  requires: ['faux'],
  estimateSec: 300,
  faux: {
    responses: [
      { toolCalls: [{ name: 'bash', args: { command: COMMAND, background: true } }], stopReason: 'toolUse' },
      { text: 'RTB6-STARTED', stopReason: 'stop' },
      { text: 'RTB6-DONE-ACK', stopReason: 'stop' },
    ],
  },
  provable: [
    'A：运行中任务输出区先有内容（line-N）→ 外部删除输出日志文件 → 输出区显示「输出不可用」lost 提示，bash-task-output 消失（不显示旧内容）',
    'B：删除后到达 backgroundTask:outputChanged 帧（仅 sessionId + taskId）且 renderer 重拉 backgroundTask.output',
    'C：runtime 日志记录 output-file-watcher 文件缺失拆 watcher（收窄拆除 + warn）',
  ],
  notProvable: ['lost 判定在 runtime 读层的完整分支矩阵（output-tail undefined → lost 已有既有单测覆盖）'],
}

export async function run(ctx) {
  const { instance, ev, log, dataDir } = ctx
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-b6-'))
  const gotchas = []
  const uncovered = []
  let ws = null
  try {
    const protocol = ctx.protocol
    const label = `rt-b6-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd, label })
    ev.step({ step: 'b6.session', channel: 'B', exitCode: 0, stats: { sid, cwd } })

    const ui = ctx.ui
    const page = await instance.page()
    ws = await watchWsFrames(page)
    await selectSessionByLabel(ui, label)

    const evtCursor = protocol.events.length
    await protocol.send(sid, 'RTB6 启动后台长循环（随后外部删除输出文件）')
    const entry = await pollUntil(() => {
      const e = findRegistryEntry(readRegistry(dataDir, sid), SENTINEL)
      return e && e.state === 'running' ? e : undefined
    }, { timeoutMs: 30_000, intervalMs: 200 })
    ev.assert('C: registry 登记 running 后台任务条目（含 outputFile）', Boolean(entry?.taskId && entry?.outputFile), {
      channel: 'C', expected: 'running entry + outputFile', actual: entry ? JSON.stringify({ taskId: entry.taskId, outputFile: entry.outputFile }).slice(0, 240) : '30s 内无登记条目',
    })
    if (!entry?.taskId || !entry?.outputFile) {
      uncovered.push('后台任务未登记，B6 断言未执行')
      return { uncovered, gotchas }
    }
    const taskId = entry.taskId
    const outputFile = entry.outputFile

    await ui.expectVisible('testid=composer-tray', { timeoutMs: 20_000 })
    await openBashTaskDrawer(ui, page, SENTINEL)
    await ui.expectVisible('testid=bash-task-detail', { timeoutMs: 15_000 })
    // 先有内容（line-N）
    const beforeText = await waitBashTaskOutput(page, (t) => /\bline-\d+\b/.test(t), 20_000)
    const beforeMax = /line-(\d+)/.exec(beforeText)?.[1] ?? null
    ev.assert('A: 删除前输出区已有内容（line-N）', beforeMax !== null, {
      channel: 'A', expected: '含 line-N', actual: beforeText.slice(-120),
    })

    // 外部删除输出日志文件
    const deleteCursor = protocol.events.length
    const wsCursor = ws.cursor()
    const existedBefore = fs.existsSync(outputFile)
    fs.unlinkSync(outputFile)
    ev.step({ step: 'b6.unlink', channel: 'C', exitCode: 0, stats: { outputFile, existedBefore, existsAfter: fs.existsSync(outputFile) } })
    ev.assert('C: 外部删除输出文件成功（磁盘事实）', existedBefore && !fs.existsSync(outputFile), {
      channel: 'C', expected: '删除前存在 / 删除后不存在', actual: { existedBefore, existsAfter: fs.existsSync(outputFile) },
    })

    // A：lost 态提示（既有「输出不可用」文案），旧内容不再显示
    await ui.expectVisible('testid=bash-task-output-unavailable', { timeoutMs: 25_000 })
    const unavailableText = await ui.text('testid=bash-task-output-unavailable')
    const outputCount = await page.locator('[data-testid="bash-task-output"]').count()
    ev.assert('A: 重拉后输出区显示 lost 态提示（既有「输出不可用」文案）且旧内容不显示', unavailableText.length > 0 && unavailableText.includes('输出不可用') && outputCount === 0, {
      channel: 'A',
      expected: 'bash-task-output-unavailable 含「输出不可用」∧ bash-task-output 不在场',
      actual: { unavailableText, outputCount },
    })
    await ev.shot(page, 'b6-lost-state')

    // B：删除触发 outputChanged 帧（形状合法）+ renderer 重拉 output
    const frame = await protocol.waitFor(
      (e) => e.type === 'backgroundTask:outputChanged' && e.payload?.sessionId === sid && e.payload?.taskId === taskId,
      { sessionId: sid, since: deleteCursor, timeoutMs: 15_000 },
    )
    const keys = Object.keys(frame.payload ?? {}).sort().join(',')
    ev.assert('B: 删除输出文件后到达 backgroundTask:outputChanged 帧（仅 sessionId + taskId，无内容）', keys === 'sessionId,taskId', {
      channel: 'B', expected: 'keys=sessionId,taskId', actual: { keys, payload: frame.payload },
    })
    const outputRefetched = ws.since(wsCursor).sent('backgroundTask.output')
    ev.assert('B: 删除后 renderer 重拉 backgroundTask.output（≥1）', outputRefetched >= 1, {
      channel: 'B', expected: '≥ 1 次', actual: `${outputRefetched} 次`,
    })

    // C：runtime 日志文件缺失拆 watcher（warn）
    const watcherLog = await waitRuntimeLog(dataDir, (text) => {
      const line = text.split('\n').find((l) => l.includes('[output-file-watcher]') && l.includes('output file missing') && l.includes(`sid=${sid}`) && l.includes(`taskId=${taskId}`))
      return line ?? null
    }, 15_000)
    ev.assert('C: runtime 日志记录 output-file-watcher 文件缺失拆 watcher（warn）', Boolean(watcherLog), {
      channel: 'C', expected: '[output-file-watcher] output file missing（含 sid/taskId）', actual: watcherLog ?? '15s 内无日志',
    })

    // 任务仍 running（删除输出不等于任务退出）
    const regAfter = findRegistryEntry(readRegistry(dataDir, sid), SENTINEL)
    ev.assert('C: 删除日志文件后任务进程仍 running（非任务退出态）', regAfter?.state === 'running', {
      channel: 'C', expected: 'running', actual: regAfter?.state ?? null,
    })
    const framesAfter = countSessionFrames(protocol, deleteCursor, 'backgroundTask:outputChanged', sid)
    ev.step({
      step: 'b6.summary', channel: 'B', exitCode: 0,
      stats: { taskId, outputFile, unavailableText, outputRefetched, framesAfter, watcherLog: Boolean(watcherLog) },
    })
    log(`b6 done sid=${sid} taskId=${taskId}`)
  } finally {
    if (ws) await ws.stop().catch(() => {})
    const killed = killByPattern(SENTINEL)
    if (killed.length > 0) ev.step({ step: 'b6.cleanup', channel: 'C', exitCode: 0, stats: { killed } })
    fs.rmSync(cwd, { recursive: true, force: true })
  }
  return { uncovered, gotchas }
}
