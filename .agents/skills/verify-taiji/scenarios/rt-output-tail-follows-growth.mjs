/**
 * rt-output-tail-follows-growth —— realtime-file-refresh B1（bashtail 枝）：后台命令运行期间
 * 输出尾部随输出增长事件驱动更新（打开 bashTask tab 后输出区在命令运行期间至少两次出现新的 line-N）。
 *
 * 通道三角：A = drawer bashTask 输出区 DOM（bash-task-output 文本里的 line-N 编号 + bash-task-kill 运行态）；
 * B = 协议客户端 backgroundTask:outputChanged 帧计数 / 形状 + CDP WS 帧计数（renderer 发 outputWatch / output）；
 * C = registry 条目 state=running + 输出文件行号。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createSession, watchWsFrames, selectSessionByLabel, openBashTaskDrawer, readBashTaskOutput,
  waitBashTaskOutput, maxLineNumber, countSessionFrames,
} from './lib/rt-lib.mjs'
import { findRegistryEntry, readRegistry, pollUntil, killByPattern } from './lib/fg-bg-lib.mjs'

const SENTINEL = 'RTB1LOOP'
const COMMAND = `echo ${SENTINEL}-start; for i in $(seq 1 30); do echo line-$i; sleep 0.5; done`

export const meta = {
  id: 'rt-output-tail-follows-growth',
  priority: 'P1',
  title: 'realtime-file-refresh B1：后台命令运行期间输出尾部随输出增长事件驱动更新',
  covers: ['workspace.drawer', 'session.create', 'protocol.events', 'chat.send'],
  requires: ['faux'],
  estimateSec: 300,
  faux: {
    responses: [
      { toolCalls: [{ name: 'bash', args: { command: COMMAND, background: true } }], stopReason: 'toolUse' },
      { text: 'RTB1-STARTED', stopReason: 'stop' },
      { text: 'RTB1-DONE-ACK', stopReason: 'stop' },
    ],
  },
  provable: [
    'B/C：bash background 工具调用后 registry 登记 running 条目',
    'A：打开 bashTask tab 后输出区在任务仍 running 期间至少两次出现新的 line-N（事件驱动，非退出后才有）',
    'B：backgroundTask:outputChanged 提示帧到达（形状仅 sessionId + taskId，无 content / text）；renderer 发出 backgroundTask.outputWatch 且多次重拉 backgroundTask.output',
  ],
  notProvable: ['renderer 内部尾随重拉队列的合并轮次（单测覆盖）；帧在 runtime 内的合帧轮次归属（单测/X2 覆盖）'],
}

export async function run(ctx) {
  const { instance, ev, log, dataDir } = ctx
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-b1-'))
  const gotchas = []
  const uncovered = []
  let ws = null
  try {
    const protocol = ctx.protocol
    const label = `rt-b1-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd, label })
    ev.step({ step: 'b1.session', channel: 'B', exitCode: 0, stats: { sid, cwd } })

    const sendSince = protocol.events.length
    const ui = ctx.ui
    const page = await instance.page()
    ws = await watchWsFrames(page)
    const wsCursor = ws.cursor()
    await selectSessionByLabel(ui, label)
    await protocol.send(sid, 'RTB1 启动后台循环命令')

    const entry = await pollUntil(() => {
      const e = findRegistryEntry(readRegistry(dataDir, sid), SENTINEL)
      return e && e.state === 'running' ? e : undefined
    }, { timeoutMs: 30_000, intervalMs: 200 })
    ev.assert('C: registry 登记 running 后台任务条目（命令含哨兵）', Boolean(entry?.taskId), {
      channel: 'C',
      expected: 'running entry（command 含哨兵）',
      actual: entry ? JSON.stringify({ taskId: entry.taskId, state: entry.state }).slice(0, 200) : '30s 内无登记条目',
    })
    if (!entry?.taskId) {
      uncovered.push('后台任务未登记（bash background 工具调用链路不可达），B1 真机断言未执行')
      return { uncovered, gotchas }
    }
    const taskId = entry.taskId

    await ui.expectVisible('testid=composer-tray', { timeoutMs: 20_000 })
    await openBashTaskDrawer(ui, page, SENTINEL)
    await ui.expectVisible('testid=bash-task-kill', { timeoutMs: 10_000 })

    const evtCursor = protocol.events.length
    const firstText = await waitBashTaskOutput(page, (t) => maxLineNumber(t) >= 1, 20_000)
    let currentMax = maxLineNumber(firstText)
    ev.assert('A: 输出区出现输出内容（line-N 起点）', currentMax >= 1, {
      channel: 'A', expected: '≥ line-1', actual: `max=line-${currentMax}`,
    })

    // 至少两次增长，每次增长时任务仍 running（drawer 打开中、无任何用户交互）
    for (let i = 0; i < 2; i += 1) {
      const target = currentMax + 2
      const text = await waitBashTaskOutput(page, (t) => maxLineNumber(t) >= target, 25_000)
      const reg = findRegistryEntry(readRegistry(dataDir, sid), SENTINEL)
      const killVisible = await page.locator('[data-testid="bash-task-kill"]').isVisible().catch(() => false)
      const max = maxLineNumber(text)
      ev.assert(
        `A/C: 第 ${i + 1} 次增长（line-${currentMax} → line-${max}）期间任务仍 running（事件驱动更新，非退出后才有）`,
        max >= target && reg?.state === 'running' && killVisible,
        {
          channel: 'A/C',
          expected: `max>=line-${target} ∧ registry state=running ∧ kill 按钮在场`,
          actual: { max: `line-${max}`, state: reg?.state ?? null, killVisible },
        },
      )
      ev.step({
        step: `b1.growth-${i + 1}`, channel: 'A', exitCode: max >= target ? 0 : 1,
        stats: { from: currentMax, to: max, state: reg?.state ?? null },
      })
      currentMax = max
    }
    await ev.shot(page, 'b1-running-growth')

    // B：提示帧计数 / 形状 + renderer 订阅与重拉请求计数
    const outputChangedFrames = protocol.events
      .slice(evtCursor)
      .filter((e) => e.type === 'backgroundTask:outputChanged' && e.payload?.sessionId === sid)
    const frameCount = countSessionFrames(protocol, evtCursor, 'backgroundTask:outputChanged', sid)
    ev.assert('B: 运行期间到达 backgroundTask:outputChanged 提示帧（≥2）', frameCount >= 2, {
      channel: 'B', expected: '≥ 2 帧', actual: `${frameCount} 帧（自 ${evtCursor} 起）`,
    })
    const shapeViolations = []
    for (const f of outputChangedFrames) {
      const keys = Object.keys(f.payload ?? {}).sort()
      if (f.payload?.sessionId !== sid) shapeViolations.push('sessionId 不符')
      if (f.payload?.taskId !== taskId) shapeViolations.push('taskId 不符')
      if (keys.join(',') !== 'sessionId,taskId') shapeViolations.push(`多余/缺字段: ${keys.join(',')}`)
      if ('text' in (f.payload ?? {}) || 'content' in (f.payload ?? {})) shapeViolations.push('携带输出内容')
    }
    ev.assert('B: outputChanged 帧形状合法（仅 sessionId + taskId，不带内容）', outputChangedFrames.length > 0 && shapeViolations.length === 0, {
      channel: 'B', expected: 'keys=sessionId,taskId', actual: { frames: outputChangedFrames.length, violations: shapeViolations.slice(0, 5) },
    })
    const watchSent = ws.since(wsCursor).sent('backgroundTask.outputWatch')
    const outputSent = ws.since(wsCursor).sent('backgroundTask.output')
    const outputChangedReceived = ws.since(wsCursor).received('backgroundTask:outputChanged')
    ev.assert('B: renderer 发出 backgroundTask.outputWatch 且按帧多次重拉 backgroundTask.output', watchSent >= 1 && outputSent >= 3, {
      channel: 'B',
      expected: 'outputWatch ≥ 1 ∧ output ≥ 3（初始 + 两次以上重拉）',
      actual: { outputWatch: watchSent, output: outputSent, outputChangedReceived },
    })
    ev.step({
      step: 'b1.ws-counts', channel: 'B', exitCode: 0,
      stats: { outputWatch: watchSent, output: outputSent, outputChangedReceived, protocolFrames: frameCount },
    })
    log(`b1 done sid=${sid} taskId=${taskId} maxLine=${currentMax}`)
  } finally {
    if (ws) await ws.stop().catch(() => {})
    const killed = killByPattern(SENTINEL)
    if (killed.length > 0) ev.step({ step: 'b1.cleanup', channel: 'C', exitCode: 0, stats: { killed } })
    fs.rmSync(cwd, { recursive: true, force: true })
  }
  return { uncovered, gotchas }
}
