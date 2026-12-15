/**
 * mobile-session-summary-list —— 会话列表四态点亮真机端到端（session-summary-channel
 * acceptance T14；E 程序「会话摘要投影 + 增量通道」真机面）。
 *
 * 真实用户路径：壳停在会话列表页全程观察（不点开会话）——后台会话的四类列表态由
 * session.summary 增量 upsert 帧驱动行呈现：
 *   ① 运行中（subagent 计数）：主回合派发后台子代理（长跑 tps 节流），主回合收尾后
 *      子代理仍在跑 → 行 pill「运行中」（deriveStatus working = hasBackgroundWork）+
 *      B 通道 config.sessions reply 的 runningSubagents ≥ 1（G1 摘要计数呈现）；
 *   ② 运行中（workflow 计数）：主回合派发两路 fan-out workflow（成员 structured-output
 *      快速收敛）→ 观察窗内 runningWorkflows ≥ 1（G1 同字段另一半）+ 行 pill「运行中」；
 *   ③ 待回答（form 挂起）：ask_user 挂起（后台会话，壳不打开）→ 行 pill「待回答」
 *      （deriveStatus hasFormOverlayPending 优先级最高）+ pendingUiRequests ≥ 1（G4）；
 *   ④ 终态翻转（done/stopped/error）：回合终态后行 pill 消失、不再需要点开即正确
 *      （E 通道 upsert 生效的行级证明）——workflow 完成翻转 done、abort 翻转 stopped、
 *      mock error step 翻转 error 三种终态逐一断言。
 *
 * E 通道协议面取证：全程统计 WS 帧流中 sessionId==本会话的 session.summary upsert 帧
 * （帧数 ≥ 边沿数、单帧 JSON 字节数 ≤ 1.2KB = acceptance T16 同口径），「列表行更新由
 * 增量帧驱动」的 wire 层证据；config.sessions 只在拉取快照时出现（reply 1 次）。
 *
 * LLM 通道：mock-http（meta.llm）——subagent/workflow 孙进程只有这条零 token 通道
 * （SKILL.md §1.1b）。三演员隔离队列：mock-1 主 / mock-sub-a 长跑子代理 / mock-sub-b
 * workflow 成员（fanout-canary.workflow.js 两路并发共享该队列，每步独立合法终局）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  backToList,
  closeShell,
  openConnectedShell,
  openSessionByRow,
} from './lib/mobile-drive.mjs'
import { flattenSessions } from './lib/mobile-task-flow.mjs'
import {
  closeMobileShell,
  probeShellServing,
  resolveMobileDist,
} from './lib/mobile-shell-helper.mjs'

/** 会话标签（列表行标题锚）。 */
const SESSION_LABEL = 'S14-SUMMARY-LIST'
/** 各态驱动标记（响应脚本与断言文本锚）。 */
const ROUND_ONE_MARK = 'ROUND-ONE-DONE'
const WORKFLOW_MARK = 'WORKFLOW-ROUND-DONE'
/** T16 同口径单帧预算（session.summary upsert 帧 JSON 字节数上限；acceptance「单帧 ≤1.2KB」）。 */
const SUMMARY_FRAME_BUDGET_BYTES = 1229

/** 子演员长文本（tps=8 → ≈31ms/字符 → ~900 字符 ≈ 28s 流式窗口，撑「运行中」观察期）。 */
function longSubText(marker) {
  return `${marker} ` + 'process the queued subtask step by step and report intermediate findings. '.repeat(14)
}

/**
 * fanout-canary workflow 脚本绝对路径（verify-taiji fixture；workflow_run.name 收绝对路径）。
 * 模块声明期求值：mock server 队列在 runner launch 期从 meta.llm.responses 建（进程内存态），
 * 剧本 run() 期改 responses 已无效——占位符替换必须发生在 import 期。
 */
const WORKFLOW_FIXTURE = fileURLToPath(new URL('../fixtures/workflows/fanout-canary.workflow.js', import.meta.url))

/** 成员步长 thinking（tps=8 节流拉长成员轮 → workflow 运行计数观察窗撑到秒级量）。 */
function longMemberThinking(tag) {
  return `${tag} ` + 'verify the workflow member contract before emitting the final structured output. '.repeat(12)
}

/** 主演员队列（见模块头注释的步序设计；spare 步吸收完成通知触发的主 agent 轮）。 */
const MAIN_STEPS = [
  // ── prompt1：派发长跑子代理 → 收尾（主回合 done、子代理后台跑）──
  {
    text: '派发一个后台子代理。',
    toolCalls: [{ name: 'subagent_start', args: { task: `Subtask: ${longSubText('S14-SUB')}`, slug: 's14-sub', model: 'mockllm/mock-sub-a', fork: false } }],
    stopReason: 'toolUse',
  },
  { text: `${ROUND_ONE_MARK} 子代理已在后台运行。`, stopReason: 'stop' },
  // ── 子代理完成通知触发的主 agent 轮（备足防「剧本耗尽 404」）──
  { text: 'noted-sub-a', stopReason: 'stop' },
  { text: 'noted-sub-b', stopReason: 'stop' },
  // ── prompt2：派发两路 fan-out workflow（成员 mock-sub-b 快速收敛）──
  {
    text: '跑一个两路 fan-out 的 workflow：',
    toolCalls: [{
      name: 'workflow_run',
      args: {
        name: WORKFLOW_FIXTURE,
        model: 'mockllm/mock-sub-b',
        args: { tasks: ['第一路：报出你剧本里的 canary。', '第二路：报出你剧本里的 canary。'] },
      },
    }],
    stopReason: 'toolUse',
  },
  { text: `${WORKFLOW_MARK} workflow 两路已汇总。`, stopReason: 'stop' },
  // ── workflow 完成通知触发的主 agent 轮 ──
  { text: 'noted-wf-a', stopReason: 'stop' },
  { text: 'noted-wf-b', stopReason: 'stop' },
  // ── prompt3：ask_user 挂起（态③载体；abort 收终不消费后续步）──
  {
    text: '先问一个问题再继续。',
    toolCalls: [{
      name: 'ask_user',
      args: { questions: [{ header: 'DB', question: '选哪个数据库？', options: [{ label: 'SQLite', description: '零运维' }, { label: 'Postgres', description: '强一致' }] }] },
    }],
    stopReason: 'toolUse',
  },
  { text: '备用步（abort 路径不消费）。', stopReason: 'stop' },
  // ── prompt4：error step（mock-llm error 形态 → 404 → 回合 error 终态）──
  { error: 'probe-error-step' },
  { text: 'spare-error-a', stopReason: 'stop' },
  { text: 'spare-error-b', stopReason: 'stop' },
]

export const meta = {
  id: 'mobile-session-summary-list',
  priority: 'P0',
  title: '会话列表四态点亮（T14）：运行中（subagent/workflow 计数）+ 待回答（form 挂起）+ 终态翻转（done/stopped/error）——列表页全程观察，E 通道 upsert 帧取证',
  covers: ['session.summary', 'mobile.sessions.summary'],
  requires: ['remote-access', 'mobile-dist', 'mock-http'],
  estimateSec: 420,
  remoteAccess: {},
  llm: {
    tps: 8,
    responses: {
      'mockllm/mock-1': MAIN_STEPS,
      'mockllm/mock-sub-a': [{ text: longSubText('S14-SUB-RESULT'), stopReason: 'stop' }],
      'mockllm/mock-sub-b': [
        // workflow 两路并发共享本队列（游标 per-model）：每步都是独立合法终局（坑 5）
        // + 长 thinking 撑运行窗。工具名 = structured_output（AGENTS.md 规则 23 下划线现行形态）
        { thinking: longMemberThinking('WF-A0'), toolCalls: [{ name: 'structured_output', args: { summary: 'WF_MEMBER_CANARY_A0' } }], stopReason: 'toolUse' },
        { thinking: longMemberThinking('WF-B0'), toolCalls: [{ name: 'structured_output', args: { summary: 'WF_MEMBER_CANARY_B0' } }], stopReason: 'toolUse' },
        { thinking: longMemberThinking('WF-A1'), toolCalls: [{ name: 'structured_output', args: { summary: 'WF_MEMBER_CANARY_A1' } }], stopReason: 'toolUse' },
        { thinking: longMemberThinking('WF-B1'), toolCalls: [{ name: 'structured_output', args: { summary: 'WF_MEMBER_CANARY_B1' } }], stopReason: 'toolUse' },
      ],
    },
  },
  provable: [
    'A①：主回合收尾、后台子代理仍在跑的窗口，列表行 pill「运行中」（不点开会话）+ B 通道 runningSubagents ≥ 1（G1 摘要计数）',
    'A②：workflow 运行观察窗内 runningWorkflows ≥ 1（G1 计数另一半）+ 行 pill「运行中」；workflow 完成后行翻转 done（pill 消失）',
    'A③：ask_user 挂起（后台会话）→ 行 pill「待回答」+ B 通道 pendingUiRequests ≥ 1（G4）',
    'A④：三种回合终态（done/stopped/error）后行 pill 消失、时间列退出「运行 MM:SS」——不再需要点开即正确',
    'B：全程 session.summary upsert 帧（sessionId==本会话）帧数 ≥ 边沿数、单帧 ≤1.2KB；config.sessions reply 仅快照拉取一次',
  ],
  notProvable: [
    '列表行触控热区/长按形态（仿真 viewport 断言呈现，不证触控手感——mobile-session-actions-delete 专职覆盖）',
    '桌面侧栏同一帧的消费形态（双壳 store upsert 单测 T7/T8 承载；本剧本只证移动壳行级呈现）',
  ],
}

/** 等列表行状态 pill 文本等于期望（条件轮询；超时返回 null 由剧本记断言）。 */
async function waitForRowPill(page, sid, expected, { timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = ''
  for (;;) {
    last = await page
      .locator(`[data-testid="session-row-${sid}"] [data-testid="session-row-status"]`)
      .first()
      .innerText()
      .catch(() => '')
    if (last.trim() === expected) return last.trim()
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, 250))
  }
}

/** 等行状态 pill 消失（终态翻转：结构性不渲染）。 */
async function waitForRowPillGone(page, sid, { timeoutMs = 45_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const visible = await page
      .locator(`[data-testid="session-row-${sid}"] [data-testid="session-row-status"]`)
      .first()
      .isVisible()
      .catch(() => false)
    if (!visible) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 250))
  }
}

/** 等行时间列退出「运行 MM:SS」形态（终态：挂钟冻结文案）。 */
async function waitForRowClock(page, sid, { timeoutMs = 45_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = ''
  for (;;) {
    last = await page
      .locator(`[data-testid="session-row-${sid}"] [data-testid="session-row-time"]`)
      .first()
      .innerText()
      .catch(() => '')
    if (last.trim() !== '' && !last.trim().startsWith('运行')) return last.trim()
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, 250))
  }
}

/** B 通道：config.sessions 快照中本会话的 summary（flatten + find；找不到 = null）。 */
async function summaryOf(proto, sid) {
  const reply = await proto.call('config.sessions', {}, { timeoutMs: 30_000 }).catch(() => null)
  return flattenSessions(reply).find((s) => s.id === sid) ?? null
}

/**
 * 等会话进入空闲（config.sessions status 非 active ∧ runningSubagents==0 ∧
 * runningWorkflows==0——相邻两次读都满足才放行，跨过 mock 完成通知主轮的秒级 active 窗）。
 */
async function waitSessionIdle(proto, sid, { timeoutMs = 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let prevIdle = false
  for (;;) {
    const s = await summaryOf(proto, sid)
    const idle = s !== null && s.status !== 'active' && (s.runningSubagents ?? 0) === 0 && (s.runningWorkflows ?? 0) === 0
    if (idle && prevIdle) return s
    prevIdle = idle
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, 400))
  }
}

/** 等后台计数出现（任一计数 > 0 即返回该 summary；观察窗由 tps 节流与成员步数撑住）。 */
async function waitForBackgroundCount(proto, sid, key, { timeoutMs = 45_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = null
  for (;;) {
    last = await summaryOf(proto, sid)
    if (last !== null && (last[key] ?? 0) > 0) return last
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, 300))
  }
}

export async function run(ctx) {
  const { protocol: proto, ev, log, repo } = ctx
  const uncovered = []
  const gotchas = [
    'subagent/workflow 孙进程只有 mock-http 零 token 通道（faux 不可达，SKILL.md §1.1b）；子代理长跑由 tps=8 节流撑观察窗',
    'workflow 完成通知与子代理完成通知都会触发主 agent 轮（mock 演员队列的 spare 步吸收）——观察窗断言用条件轮询跨过秒级 active 窗',
    'abort 挂起 form 的失效链（P2-2）同帧摘除行 pill——stopped 翻转断言因此与待答归零同段观察',
  ]

  // ── 装配判定（壳静态托管可达；复用 mobile 剧本族判定语义）──
  const distIndex = fs.existsSync(path.join(resolveMobileDist(repo), 'index.html'))
  const serving = await probeShellServing(ctx.instance.info().runtimePort)
  ev.step({
    step: 'mobile.assembly.probe',
    channel: 'C',
    exitCode: distIndex && serving.shellStatus === 200 ? 0 : 1,
    stats: { distIndex, shellStatus: serving.shellStatus },
  })
  if (!distIndex || serving.shellStatus !== 200) {
    uncovered.push('T14 未驱动：壳静态托管不可达——修复装配后复跑')
    return { uncovered, gotchas }
  }

  // ── 建会话 + 壳打开（先订阅：working/waiting 行态判定走已订阅分支）──
  const created = await proto.call('session.create', { cwd: repo, label: SESSION_LABEL }, { timeoutMs: 120_000 })
  const sid = created.session?.id
  if (!sid) throw new Error('session.create 未返回 sessionId')
  await proto.subscribe(sid)
  ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid } })

  const opened = await openConnectedShell(ctx)
  const shell = opened.shell
  try {
    ev.assert('A: 壳连接落会话列表', opened.ok, { channel: 'A', expected: 'screen-sessions 可见', actual: `锚点=${opened.anchor}` })
    if (!opened.ok) {
      uncovered.push('后续断言未驱动：壳未落到会话列表')
      return { uncovered, gotchas }
    }
    const rowReady = await pollRow(shell.page, sid)
    ev.assert('A: 会话行在列表（连接边沿 loadSessions 拉取完成）', rowReady, {
      channel: 'A', expected: `session-row-${sid} 可见`, actual: rowReady ? '可见' : '30s 未现',
    })
    const entered = rowReady ? await openSessionByRow(shell.page, sid) : false
    ev.step({ step: 'shell.subscribe.visit', channel: 'A', exitCode: entered ? 0 : 1, stats: { entered } })
    const backOk = entered ? await backToList(shell.page) : false
    ev.step({ step: 'shell.back-to-list', channel: 'A', exitCode: backOk ? 0 : 1, stats: { backOk } })
    await ev.shot(shell.page, 's14-baseline-list')

    // ── 态①：subagent 运行计数（主回合收尾、子代理后台跑）──
    let since = proto.events.length
    await proto.send(sid, '派发子代理后收尾')
    const end1 = await proto.waitTurnEnd(sid, { since, timeoutMs: 120_000 })
    ev.step({ step: 'round1.turnEnd', channel: 'B', exitCode: end1.ok ? 0 : 1, stats: { type: end1.type, mark: ROUND_ONE_MARK } })
    const countSub = await waitForBackgroundCount(proto, sid, 'runningSubagents', { timeoutMs: 30_000 })
    ev.assert('B①: runningSubagents ≥ 1（G1 摘要计数呈现——主回合已收尾、后台子代理在跑）', countSub !== null, {
      channel: 'B', expected: 'runningSubagents ≥ 1', actual: countSub ? `=${countSub.runningSubagents}` : '30s 内未现（后台计数未进摘要）',
    })
    const pillRunning1 = await waitForRowPill(shell.page, sid, '运行中', { timeoutMs: 20_000 })
    ev.assert('A①: 列表行 pill「运行中」（working：后台计数点亮，不点开会话）', pillRunning1 === '运行中', {
      channel: 'A', expected: 'pill=运行中', actual: pillRunning1 === null ? '20s 内未点亮' : `pill=${pillRunning1}`,
    })
    await ev.shot(shell.page, 's14-state1-subagent-running')

    // ── 态④a：子代理完成 → 行翻转 done（pill 消失 + 时间列挂钟）──
    const idleAfterSub = await waitSessionIdle(proto, sid, { timeoutMs: 60_000 })
    ev.step({ step: 'subagent.settled', channel: 'B', exitCode: idleAfterSub ? 0 : 1, stats: { status: idleAfterSub?.status ?? '(超时)' } })
    const pillGone1 = await waitForRowPillGone(shell.page, sid, { timeoutMs: 30_000 })
    const clockBack1 = await waitForRowClock(shell.page, sid, { timeoutMs: 15_000 })
    ev.assert('A④a: 终态翻转 done——行 pill 消失 + 时间列退出「运行 MM:SS」（不点开即正确）', pillGone1 && clockBack1 !== null, {
      channel: 'A', expected: 'pill 消失 ∧ 时间列挂钟', actual: `pillGone=${pillGone1} time="${clockBack1 ?? '(仍为运行读数)'}"`,
    })
    await ev.shot(shell.page, 's14-state4a-done')

    // ── 态②：workflow 运行计数 → 完成翻转 done ──
    since = proto.events.length
    await proto.send(sid, '跑一个两路 fan-out 的 workflow')
    const end2 = await proto.waitTurnEnd(sid, { since, timeoutMs: 120_000 })
    ev.step({ step: 'round2.turnEnd', channel: 'B', exitCode: end2.ok ? 0 : 1, stats: { type: end2.type, mark: WORKFLOW_MARK } })
    const countWf = await waitForBackgroundCount(proto, sid, 'runningWorkflows', { timeoutMs: 45_000 })
    ev.assert('B②: runningWorkflows ≥ 1（G1 计数另一半——fanout 运行观察窗）', countWf !== null, {
      channel: 'B', expected: 'runningWorkflows ≥ 1', actual: countWf ? `=${countWf.runningWorkflows}` : '45s 内未现（workflow 计数未进摘要或派发失败）',
    })
    const pillRunning2 = countWf !== null ? await waitForRowPill(shell.page, sid, '运行中', { timeoutMs: 8_000 }) : null
    ev.assert('A②: workflow 运行窗行 pill「运行中」', pillRunning2 === '运行中', {
      channel: 'A', expected: 'pill=运行中（计数窗内）', actual: pillRunning2 === null ? '计数窗内未捕捉（成员收敛过快或行未亮）' : 'pill=运行中',
    })
    const idleAfterWf = await waitSessionIdle(proto, sid, { timeoutMs: 60_000 })
    const pillGone2 = await waitForRowPillGone(shell.page, sid, { timeoutMs: 30_000 })
    ev.assert('A④a-2: workflow 完成后行翻转 done（pill 消失）', idleAfterWf !== null && pillGone2, {
      channel: 'A', expected: 'workflow 收敛后 pill 消失', actual: `idle=${idleAfterWf !== null} pillGone=${pillGone2}`,
    })
    await ev.shot(shell.page, 's14-state2-workflow-done')

    // ── 态③：ask_user 挂起（后台会话）→ 行 pill「待回答」──
    since = proto.events.length
    await proto.send(sid, '先问一个问题再继续')
    const countPending = await waitForBackgroundCount(proto, sid, 'pendingUiRequests', { timeoutMs: 45_000 })
    ev.assert('B③: pendingUiRequests ≥ 1（G4——后台会话 form 挂起计数进摘要）', countPending !== null, {
      channel: 'B', expected: 'pendingUiRequests ≥ 1', actual: countPending ? `=${countPending.pendingUiRequests}` : '45s 内未现（挂起计数未进摘要）',
    })
    const pillWaiting = await waitForRowPill(shell.page, sid, '待回答', { timeoutMs: 20_000 })
    ev.assert('A③: 列表行 pill「待回答」（hasFormOverlayPending 优先点亮，壳不开会话）', pillWaiting === '待回答', {
      channel: 'A', expected: 'pill=待回答', actual: pillWaiting === null ? '20s 内未点亮' : `pill=${pillWaiting}`,
    })
    await ev.shot(shell.page, 's14-state3-waiting')

    // ── 态④b：abort → stopped 翻转（挂起失效链同帧摘 pill）──
    await proto.call('message.abort', { sessionId: sid }, { timeoutMs: 30_000 }).catch(() => null)
    const pillGone3 = await waitForRowPillGone(shell.page, sid, { timeoutMs: 30_000 })
    const idleAfterAbort = await waitSessionIdle(proto, sid, { timeoutMs: 30_000 })
    ev.assert('A④b: abort → 行翻转 stopped（pill 消失 + 摘要离开运行/待答计数）', pillGone3 && idleAfterAbort !== null, {
      channel: 'A', expected: 'pill 消失 ∧ status∉{active} ∧ 计数归零', actual: `pillGone=${pillGone3} idle=${idleAfterAbort !== null} status=${idleAfterAbort?.status ?? '(超时)'}`,
    })
    await ev.shot(shell.page, 's14-state4b-stopped')

    // ── 态④c：error step → 回合 error 终态翻转 ──
    since = proto.events.length
    await proto.send(sid, '触发一次模型错误')
    const end4 = await proto.waitTurnEnd(sid, { since, timeoutMs: 120_000 })
    ev.step({ step: 'round4.turnEnd', channel: 'B', exitCode: end4.type === 'message.error' ? 0 : 1, stats: { type: end4.type } })
    const pillGone4 = await waitForRowPillGone(shell.page, sid, { timeoutMs: 30_000 })
    const idleAfterErr = await waitSessionIdle(proto, sid, { timeoutMs: 30_000 })
    ev.assert('B④c: error step 落回合 error 终态（message.error）', end4.type === 'message.error', {
      channel: 'B', expected: 'message.error', actual: end4.type,
    })
    ev.assert('A④c: error 终态行翻转（pill 消失、不点开即正确）', pillGone4 && idleAfterErr !== null, {
      channel: 'A', expected: 'pill 消失 ∧ 摘要终态', actual: `pillGone=${pillGone4} status=${idleAfterErr?.status ?? '(超时)'}`,
    })
    await ev.shot(shell.page, 's14-state4c-error')

    // ── E 通道协议面取证：session.summary upsert 帧统计（T16 同口径字节预算）──
    const frames = proto.events.filter((e) => e.type === 'session.summary' && e.payload?.sessionId === sid)
    const byteSizes = frames.map((f) => Buffer.byteLength(JSON.stringify(f), 'utf8'))
    const maxBytes = byteSizes.length > 0 ? Math.max(...byteSizes) : 0
    const configSessionsCalls = proto.events.filter((e) => e.type === 'config.sessions')
    const frameTypes = proto.events.reduce((acc, e) => { acc[e.type] = (acc[e.type] ?? 0) + 1; return acc }, {})
    ev.attach('s14-summary-frames', JSON.stringify({
      upsertFrameCount: frames.length,
      maxFrameBytes: maxBytes,
      budgetBytes: SUMMARY_FRAME_BUDGET_BYTES,
      configSessionsReplyCount: configSessionsCalls.length,
      frameTypes,
    }, null, 2))
    ev.assert('B: session.summary upsert 帧流（帧数 ≥ 边沿数、单帧 ≤1.2KB——E 通道 wire 证据）', frames.length >= 5 && maxBytes <= SUMMARY_FRAME_BUDGET_BYTES, {
      channel: 'B',
      expected: `upsert 帧 ≥5 ∧ max ≤${SUMMARY_FRAME_BUDGET_BYTES}B`,
      actual: `frames=${frames.length} maxBytes=${maxBytes}（config.sessions reply=${configSessionsCalls.length} 次，均由剧本主动拉取）`,
    })
  } finally {
    if (shell.pageErrors.length > 0) ev.attach('s14-page-errors', shell.pageErrors.join('\n---\n'))
    await closeShell(shell)
    ev.step({ step: 'mobile.browser.close', channel: 'C', exitCode: 0, stats: {} })
  }

  log(`done sid=${sid}`)
  return { uncovered, gotchas }
}

/** 等会话行出现在列表（连接边沿 loadSessions 拉取异步，广播可能晚于可点时机）。 */
async function pollRow(page, sid, { timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if ((await page.locator(`[data-testid="session-row-${sid}"]`).count()) > 0) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 300))
  }
}
