/**
 * mobile-session-summary-list —— 会话列表四态点亮真机端到端（session-summary-channel
 * acceptance T14；E 程序「会话摘要投影 + 增量通道」真机面）。
 *
 * 真实用户路径：壳停在会话列表页观察（不点开目标会话）——后台会话的四类列表态由
 * session.summary 增量 upsert 帧驱动行呈现：
 *   段① 运行中（subagent 计数）：主回合派发后台子代理（长跑 tps 节流），主回合收尾后
 *      子代理仍在跑 → 行 pill「运行中」（deriveStatus working = hasBackgroundWork）+
 *      B 通道 config.sessions reply 的 runningSubagents ≥ 1（G1 摘要计数呈现）；
 *   段② 运行中（workflow 计数）：帧游标先落（观察起点）→ 派发两路 fan-out workflow →
 *      计数轮询 / DOM 轮询 / turnEnd 三路并行观察（观察先于派发收尾，无空窗）→
 *      runningWorkflows ≥ 1 的 upsert 帧在案（wire 正向取证，帧级断言为主）+
 *      行 pill「运行中」（DOM 辅助）；成员长 text 撑 ~31s 确定性运行窗；
 *   段③ 待回答（form 挂起）：ask_user 挂起（后台会话，壳不打开）→ 行 pill「待回答」
 *      （deriveStatus hasFormOverlayPending 优先级最高）+ pendingUiRequests ≥ 1（G4）；
 *   段④ 终态翻转（done/stopped/error）：回合终态后行 pill 消失、不再需要点开即正确
 *      （E 通道 upsert 生效的行级证明）——workflow 完成翻转 done、abort 翻转 stopped、
 *      mock 队列耗尽 404 翻转 error 三种终态逐一断言。
 *
 * E 通道协议面取证：全程统计 WS 帧流中本组会话的 session.summary upsert 帧（帧数 ≥ 边沿
 * 数、单帧 JSON 字节数 ≤ 1.2KB = acceptance T16 同口径）——「列表行更新由增量帧驱动」的
 * wire 层证据；config.sessions 只在拉取快照时出现。
 *
 * 演员编排（首跑教训 2026-12-15）：四段各自独立会话 + 独立 model 队列（mock-1..4），
 * 结构性消除「固定队列 × 完成通知轮数不可预知」的步错位（首跑单会话单队列时 round2 起
 * 拿到错位步，workflow/ask_user/error 三个工具步从未被消费）。error 段不进固定队列——
 * 直接消费「队列耗尽 404」路径（mock-llm selectQueue 耗尽 → 404 error JSON → pi
 * APIError → 回合 error），这是确定性错误注入。
 *
 * LLM 通道：mock-http（meta.llm）——subagent/workflow 孙进程只有这条零 token 通道
 * （SKILL.md §1.1b）。演员：mock-1..4 四段主队列 / mock-sub-a 长跑子代理 / mock-sub-b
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

/** 四段会话标签（列表行标题锚；evidence 与行定位共用）。 */
const LABELS = {
  sub: 'S14-SUBAGENT',
  wf: 'S14-WORKFLOW',
  form: 'S14-FORM',
  err: 'S14-ERROR',
}
/** 各段驱动标记（响应脚本与断言文本锚）。 */
const ROUND_SUB_MARK = 'ROUND-SUB-DONE'
const ROUND_WF_MARK = 'ROUND-WF-DONE'
/** T16 同口径单帧预算（session.summary upsert 帧 JSON 字节数上限；acceptance「单帧 ≤1.2KB」）。 */
const SUMMARY_FRAME_BUDGET_BYTES = 1229

/** 子演员长文本（tps=8 → ≈31ms/字符 → ~900 字符 ≈ 28s 流式窗口，撑「运行中」观察期）。 */
function longSubText(marker) {
  return `${marker} ` + 'process the queued subtask step by step and report intermediate findings. '.repeat(14)
}

/**
 * 成员步长旁白 text（tps=8 → ≈31ms/字符 → ~1000 字符 ≈ 31s 流式窗口 → workflow run 存活
 * ≥ 31s，计数观察窗稳稳覆盖）。
 *
 * 为什么不用 thinking 撑窗（上轮教训 20261215-100220，B②/A② fail 根因）：mock-llm 的
 * tps 节流只作用于 delta.content 逐字符切块（scripts/lib/mock-llm.mjs 节流段），
 * thinking / tool_calls 帧整帧直发零延迟——长 thinking 瞬时下发，成员轮秒级收敛，
 * 观察窗起跑前 run 已 done，计数永远读不到。text（content）是唯一被节流的通道。
 */
function longMemberNarration(tag) {
  return `${tag} ` + 'verify the workflow member contract before emitting the final structured output. '.repeat(12)
}

/**
 * fanout-canary workflow 脚本绝对路径（verify-taiji fixture；workflow_run.name 收绝对路径）。
 * 模块声明期求值：mock server 队列在 runner launch 期从 meta.llm.responses 建（进程内存态），
 * 剧本 run() 期改 responses 已无效——占位符替换必须发生在 import 期。
 */
const WORKFLOW_FIXTURE = fileURLToPath(new URL('../fixtures/workflows/fanout-canary.workflow.js', import.meta.url))

/** 四段主队列（每段独立 model；见模块头注释的编排设计）。 */
const MAIN_STEPS = {
  // 段①：subagent 派发（spare 吸收子代理完成通知触发的主 agent 轮）
  'mockllm/mock-1': [
    {
      text: '派发一个后台子代理。',
      toolCalls: [{ name: 'subagent_start', args: { task: `Subtask: ${longSubText('S14-SUB')}`, slug: 's14-sub', model: 'mockllm/mock-sub-a', fork: false } }],
      stopReason: 'toolUse',
    },
    { text: `${ROUND_SUB_MARK} 子代理已在后台运行。`, stopReason: 'stop' },
    { text: 'noted-sub-a', stopReason: 'stop' },
    { text: 'noted-sub-b', stopReason: 'stop' },
    { text: 'noted-sub-c', stopReason: 'stop' },
  ],
  // 段②：workflow fan-out 派发（spare 吸收 workflow 完成通知轮）
  'mockllm/mock-2': [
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
    { text: `${ROUND_WF_MARK} workflow 两路已汇总。`, stopReason: 'stop' },
    { text: 'noted-wf-a', stopReason: 'stop' },
    { text: 'noted-wf-b', stopReason: 'stop' },
    { text: 'noted-wf-c', stopReason: 'stop' },
  ],
  // 段③：ask_user 挂起（abort 收终不消费后续步）
  'mockllm/mock-3': [
    {
      text: '先问一个问题再继续。',
      toolCalls: [{
        name: 'ask_user',
        args: { questions: [{ header: 'DB', question: '选哪个数据库？', options: [{ label: 'SQLite', description: '零运维' }, { label: 'Postgres', description: '强一致' }] }] },
      }],
      stopReason: 'toolUse',
    },
  ],
  // 段④：首回合正常收尾（订阅 + done 基线）→ 第二回合走「队列耗尽 404」确定性 error
  'mockllm/mock-4': [
    { text: 'ROUND-ERR-BASELINE 正常收尾。', stopReason: 'stop' },
  ],
}

export const meta = {
  id: 'mobile-session-summary-list',
  priority: 'P0',
  title: '会话列表四态点亮（T14）：运行中（subagent/workflow 计数）+ 待回答（form 挂起）+ 终态翻转（done/stopped/error）——列表页观察，E 通道 upsert 帧取证',
  covers: ['session.summary', 'mobile.sessions.summary'],
  requires: ['remote-access', 'mobile-dist', 'mock-http'],
  estimateSec: 540,
  remoteAccess: {},
  llm: {
    tps: 8,
    models: ['mock-1', 'mock-2', 'mock-3', 'mock-4', 'mock-sub-a', 'mock-sub-b'],
    responses: {
      ...MAIN_STEPS,
      'mockllm/mock-sub-a': [{ text: longSubText('S14-SUB-RESULT'), stopReason: 'stop' }],
      'mockllm/mock-sub-b': [
        // workflow 两路并发共享本队列（游标 per-model）：每步都是独立合法终局（坑 5）。
        // 撑窗靠长 text（delta.content 逐字符节流，见 longMemberNarration 注释）——
        // 工具名 = structured_output（AGENTS.md 规则 23 下划线现行形态）
        { text: longMemberNarration('WF-A0'), toolCalls: [{ name: 'structured_output', args: { summary: 'WF_MEMBER_CANARY_A0' } }], stopReason: 'toolUse' },
        { text: longMemberNarration('WF-B0'), toolCalls: [{ name: 'structured_output', args: { summary: 'WF_MEMBER_CANARY_B0' } }], stopReason: 'toolUse' },
        { text: longMemberNarration('WF-A1'), toolCalls: [{ name: 'structured_output', args: { summary: 'WF_MEMBER_CANARY_A1' } }], stopReason: 'toolUse' },
        { text: longMemberNarration('WF-B1'), toolCalls: [{ name: 'structured_output', args: { summary: 'WF_MEMBER_CANARY_B1' } }], stopReason: 'toolUse' },
      ],
    },
  },
  provable: [
    'A①：主回合收尾、后台子代理仍在跑的窗口，列表行 pill「运行中」（不点开会话）+ B 通道 runningSubagents ≥ 1（G1 摘要计数）',
    'A②：workflow 运行观察窗内 runningWorkflows ≥ 1（G1 计数另一半）+ 行 pill「运行中」；workflow 完成后行翻转 done（pill 消失）',
    'A③：ask_user 挂起（后台会话）→ 行 pill「待回答」+ B 通道 pendingUiRequests ≥ 1（G4）',
    'A④：三种回合终态（done/stopped/error）后行 pill 消失、时间列退出「运行 MM:SS」——不再需要点开即正确',
    'B：全程 session.summary upsert 帧（本组会话）帧数 ≥ 边沿数、单帧 ≤1.2KB；config.sessions reply 仅快照拉取',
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

/** B 通道：config.sessions 快照中目标会话的 summary（flatten + find；找不到 = null）。 */
async function summaryOf(proto, sid) {
  const reply = await proto.call('config.sessions', {}, { timeoutMs: 30_000 }).catch(() => null)
  return flattenSessions(reply).find((s) => s.id === sid) ?? null
}

/**
 * 等会话进入空闲（config.sessions status 非 active ∧ 两计数归零——相邻两次读都满足才
 * 放行，跨过 mock 完成通知主轮的秒级 active 窗）。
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

/** 段前置：建会话（model 绑定）→ 壳点开订阅一次 → 回列表（后续边沿全部列表页观察）。 */
async function prepareSession(ctx, shell, label, model, { timeoutMs = 120_000 } = {}) {
  const created = await ctx.protocol.call('session.create', { cwd: ctx.repo, label, modelOverride: model }, { timeoutMs })
  const sid = created.session?.id
  if (!sid) throw new Error(`session.create 未返回 sessionId（label=${label}）: ${JSON.stringify(created).slice(0, 200)}`)
  await ctx.protocol.subscribe(sid)
  ctx.ev.step({ step: `session.create.${label}`, channel: 'C', exitCode: 0, stats: { sid, model } })
  const rowReady = await pollRow(shell.page, sid)
  if (!rowReady) throw new Error(`会话行未出现在列表（label=${label} sid=${sid}）——连接边沿 loadSessions 30s 未达`)
  const entered = await openSessionByRow(shell.page, sid)
  if (!entered) throw new Error(`会话切入失败（label=${label}）——订阅前置不成立`)
  const backOk = await backToList(shell.page)
  if (!backOk) throw new Error(`回列表失败（label=${label}）`)
  return sid
}

export async function run(ctx) {
  const { protocol: proto, ev, log, repo } = ctx
  const uncovered = []
  const gotchas = [
    'subagent/workflow 孙进程只有 mock-http 零 token 通道（faux 不可达，SKILL.md §1.1b）；撑窗唯一通道 = delta.content 逐字符节流（tps=8 ≈ 31ms/字符）——thinking/tool_calls 帧整帧直发不节流，不能用来撑窗（上轮教训：成员长 thinking 瞬时下发，run 秒级收敛，计数窗被错过）；子代理/成员步用长 text 撑窗（子代理 ~28s、成员 ~31s）',
    'workflow 观察窗先起观察再派发：帧游标先落 → 派发 → 计数轮询 / DOM 轮询 / turnEnd 三路并行——旧「turnEnd → 取证 → 轮询」串行前置链是空窗来源；帧级断言（payload.session.runningWorkflows ≥ 1 的 upsert 帧在案）为主，DOM pill 为辅',
    '四段各自独立会话 + 独立 model 队列（首跑教训：单会话单队列时完成通知轮数不可预知，步错位让后续工具步从未被消费）',
    'error 段走「队列耗尽 404」确定性注入（mock-llm selectQueue 耗尽 → 404 → pi APIError），不依赖 error step 的流内 error 帧语义（首跑实测该形态落 message.complete）',
    'workflow 完成通知与子代理完成通知都会触发主 agent 轮（各段队列 spare 步吸收）——工作流收敛断言（done 翻转）用条件轮询跨过秒级 active 窗',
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

  const opened = await openConnectedShell(ctx)
  const shell = opened.shell
  const sids = {}
  try {
    ev.assert('A: 壳连接落会话列表', opened.ok, { channel: 'A', expected: 'screen-sessions 可见', actual: `锚点=${opened.anchor}` })
    if (!opened.ok) {
      uncovered.push('后续断言未驱动：壳未落到会话列表')
      return { uncovered, gotchas }
    }

    // ── 段①：subagent 运行计数（主回合收尾、子代理后台跑）──
    sids.sub = await prepareSession(ctx, shell, LABELS.sub, 'mockllm/mock-1')
    let since = proto.events.length
    await proto.send(sids.sub, '派发子代理后收尾')
    const end1 = await proto.waitTurnEnd(sids.sub, { since, timeoutMs: 120_000 })
    ev.step({ step: 'round1.turnEnd', channel: 'B', exitCode: end1.ok ? 0 : 1, stats: { type: end1.type, mark: ROUND_SUB_MARK } })
    const countSub = await waitForBackgroundCount(proto, sids.sub, 'runningSubagents', { timeoutMs: 30_000 })
    ev.assert('B①: runningSubagents ≥ 1（G1 摘要计数呈现——主回合已收尾、后台子代理在跑）', countSub !== null, {
      channel: 'B', expected: 'runningSubagents ≥ 1', actual: countSub ? `=${countSub.runningSubagents}` : '30s 内未现（后台计数未进摘要）',
    })
    const pillRunning1 = await waitForRowPill(shell.page, sids.sub, '运行中', { timeoutMs: 20_000 })
    ev.assert('A①: 列表行 pill「运行中」（working：后台计数点亮，不点开会话）', pillRunning1 === '运行中', {
      channel: 'A', expected: 'pill=运行中', actual: pillRunning1 === null ? '20s 内未点亮' : `pill=${pillRunning1}`,
    })
    await ev.shot(shell.page, 's14-state1-subagent-running')

    // ── 段④a：子代理完成 → 行翻转 done（pill 消失 + 时间列挂钟）──
    const idleAfterSub = await waitSessionIdle(proto, sids.sub, { timeoutMs: 60_000 })
    ev.step({ step: 'subagent.settled', channel: 'B', exitCode: idleAfterSub ? 0 : 1, stats: { status: idleAfterSub?.status ?? '(超时)' } })
    const pillGone1 = await waitForRowPillGone(shell.page, sids.sub, { timeoutMs: 30_000 })
    const clockBack1 = await waitForRowClock(shell.page, sids.sub, { timeoutMs: 15_000 })
    ev.assert('A④a: 终态翻转 done——行 pill 消失 + 时间列退出「运行 MM:SS」（不点开即正确）', pillGone1 && clockBack1 !== null, {
      channel: 'A', expected: 'pill 消失 ∧ 时间列挂钟', actual: `pillGone=${pillGone1} time="${clockBack1 ?? '(仍为运行读数)'}"`,
    })
    await ev.shot(shell.page, 's14-state4a-done')

    // ── 段②：workflow 运行计数 → 完成翻转 done ──
    sids.wf = await prepareSession(ctx, shell, LABELS.wf, 'mockllm/mock-2')
    // 观察先于派发收尾（时序竞争根修，上轮 20261215-100220 教训）：帧游标先落（帧采集
    // 起点，localSeq 锚——events.length 索引在缓冲满载截断后漂移，勿用）→ 派发 → 计数轮询
    // / DOM 轮询 / turnEnd 三路并行——旧顺序「waitTurnEnd → dispatchEvidence → 计数轮询」
    // 的串行前置链让观察窗起跑时成员已收敛，runningWorkflows 永远读不到。成员长 text 撑
    // ~31s 运行窗，三路观察从派发后立即活跃，稳稳落在窗内。
    const wfFrameCursor = proto.eventCursor()
    await proto.send(sids.wf, '跑一个两路 fan-out 的 workflow')
    const [countWf, pillRunning2, end2] = await Promise.all([
      waitForBackgroundCount(proto, sids.wf, 'runningWorkflows', { timeoutMs: 60_000 }),
      waitForRowPill(shell.page, sids.wf, '运行中', { timeoutMs: 60_000 }),
      proto.waitTurnEnd(sids.wf, { since: wfFrameCursor, timeoutMs: 120_000 }),
    ])
    ev.step({ step: 'round2.turnEnd', channel: 'B', exitCode: end2.ok ? 0 : 1, stats: { type: end2.type, mark: ROUND_WF_MARK } })
    // 派发取证（区分「派发失败」vs「计数未现」两个失败面）——放在观察之后，不再构成
    // 观察窗的前置链：workflow run 记录 RPC + 主回合 history 里 workflow_run 工具结果
    // 文本。记录存在 = 派发成功；记录缺失 = 派发失败（剧本/fixture 问题，附详情）。
    const wfRecords = await proto.call('session.getWorkflows', { sessionId: sids.wf }, { timeoutMs: 30_000 }).catch(() => null)
    const wfHist = await proto.history(sids.wf, { limitTurns: 10 }).catch(() => null)
    const wfHistText = JSON.stringify(wfHist?.messages ?? [])
    const wfDispatchOk = wfHistText.includes('workflow_run') || JSON.stringify(wfRecords ?? {}).includes('fanout-canary')
    ev.attach('s14-wf-records', JSON.stringify({ records: wfRecords, historyHasWorkflowRun: wfHistText.includes('workflow_run') }, null, 2).slice(0, 4000))
    ev.step({ step: 'round2.dispatchEvidence', channel: 'B', exitCode: wfDispatchOk ? 0 : 1, stats: { recordsShape: wfRecords === null ? '(rpc 失败)' : JSON.stringify(wfRecords).slice(0, 120) } })
    // wire 正向取证：帧游标后 wf 会话的 session.summary upsert 帧中，捕获到
    // payload.session.runningWorkflows ≥ 1 的帧（帧级断言为主——E 通道 wire 层证据，
    // DOM pill 为辅）。帧摘录入附件，runningWorkflows=1 帧必须在案。
    const wfFrames = proto.events.filter((e) => e.localSeq > wfFrameCursor && e.type === 'session.summary' && e.payload?.sessionId === sids.wf)
    const wfRunningFrames = wfFrames.filter((e) => (e.payload?.session?.runningWorkflows ?? 0) >= 1)
    const wfFrameExcerpt = wfRunningFrames.map((f) => ({
      receivedAt: f.receivedAt, seq: f.seq,
      runningWorkflows: f.payload?.session?.runningWorkflows,
      status: f.payload?.session?.status,
      runningSubagents: f.payload?.session?.runningSubagents,
    }))
    ev.attach('s14-wf-running-frame', JSON.stringify({
      frameCursor: wfFrameCursor,
      wfSegmentFrames: wfFrames.length,
      runningWorkflowsFrames: wfRunningFrames.length,
      snapshotPollHit: countWf !== null ? { runningWorkflows: countWf.runningWorkflows } : null,
      frames: wfFrameExcerpt,
    }, null, 2))
    ev.assert('B②: runningWorkflows ≥ 1 的 upsert 帧在案（wire 正向取证——G1 计数另一半，观察先于派发无空窗）', wfRunningFrames.length >= 1, {
      channel: 'B',
      expected: 'session.summary upsert 帧 payload.session.runningWorkflows ≥ 1（帧游标后 wf 段）',
      actual: wfRunningFrames.length >= 1
        ? `running 帧=${wfRunningFrames.length}/${wfFrames.length}（快照轮询命中=${countWf ? `=${countWf.runningWorkflows}` : '否'}，摘录见 s14-wf-running-frame）`
        : wfDispatchOk
          ? `帧游标后 wf 段 summary 帧=${wfFrames.length} 均无运行计数，快照轮询命中=${countWf ? '是' : '否'}——计数链 wire 断裂，产品问题上报`
          : 'history 无 workflow_run 调用——派发失败（见 s14-wf-records 附件）',
    })
    ev.assert('A②: workflow 运行窗行 pill「运行中」（DOM 辅助证据——行呈现由同一摘要帧驱动）', pillRunning2 === '运行中', {
      channel: 'A', expected: 'pill=运行中（计数窗内）', actual: pillRunning2 === null ? '计数窗内未点亮' : 'pill=运行中',
    })
    // idle 预算 120s：两路成员各 ~32s（并发也在完成通知轮后若干秒；若引擎串行执行成员
    // 则 ~64s+）——60s 预算在 32s 成员窗下不够跨过完成通知轮的 active 窗（20261215-101546
    // 实测 idle=false 假红）。
    const idleAfterWf = await waitSessionIdle(proto, sids.wf, { timeoutMs: 120_000 })
    const pillGone2 = await waitForRowPillGone(shell.page, sids.wf, { timeoutMs: 30_000 })
    ev.assert('A④a-2: workflow 完成后行翻转 done（pill 消失）', idleAfterWf !== null && pillGone2, {
      channel: 'A', expected: 'workflow 收敛后 pill 消失', actual: `idle=${idleAfterWf !== null} pillGone=${pillGone2}`,
    })
    await ev.shot(shell.page, 's14-state2-workflow-done')

    // ── 段③：ask_user 挂起（后台会话）→ 行 pill「待回答」──
    sids.form = await prepareSession(ctx, shell, LABELS.form, 'mockllm/mock-3')
    since = proto.events.length
    await proto.send(sids.form, '先问一个问题再继续')
    const countPending = await waitForBackgroundCount(proto, sids.form, 'pendingUiRequests', { timeoutMs: 45_000 })
    ev.assert('B③: pendingUiRequests ≥ 1（G4——后台会话 form 挂起计数进摘要）', countPending !== null, {
      channel: 'B', expected: 'pendingUiRequests ≥ 1', actual: countPending ? `=${countPending.pendingUiRequests}` : '45s 内未现（挂起计数未进摘要）',
    })
    const pillWaiting = await waitForRowPill(shell.page, sids.form, '待回答', { timeoutMs: 20_000 })
    ev.assert('A③: 列表行 pill「待回答」（hasFormOverlayPending 优先点亮，壳不开会话）', pillWaiting === '待回答', {
      channel: 'A', expected: 'pill=待回答', actual: pillWaiting === null ? '20s 内未点亮' : `pill=${pillWaiting}`,
    })
    await ev.shot(shell.page, 's14-state3-waiting')

    // ── 段④b：abort → stopped 翻转（挂起失效链同帧摘 pill）──
    await proto.call('message.abort', { sessionId: sids.form }, { timeoutMs: 30_000 }).catch(() => null)
    const pillGone3 = await waitForRowPillGone(shell.page, sids.form, { timeoutMs: 30_000 })
    const idleAfterAbort = await waitSessionIdle(proto, sids.form, { timeoutMs: 30_000 })
    ev.assert('A④b: abort → 行翻转 stopped（pill 消失 + 摘要离开运行/待答计数）', pillGone3 && idleAfterAbort !== null, {
      channel: 'A', expected: 'pill 消失 ∧ status∉{active} ∧ 计数归零', actual: `pillGone=${pillGone3} idle=${idleAfterAbort !== null} status=${idleAfterAbort?.status ?? '(超时)'}`,
    })
    await ev.shot(shell.page, 's14-state4b-stopped')

    // ── 段④c：队列耗尽 404 → 回合 error 终态翻转 ──
    sids.err = await prepareSession(ctx, shell, LABELS.err, 'mockllm/mock-4')
    since = proto.events.length
    await proto.send(sids.err, '基线回合（队列最后一步）')
    const endBase = await proto.waitTurnEnd(sids.err, { since, timeoutMs: 120_000 })
    await waitSessionIdle(proto, sids.err, { timeoutMs: 30_000 })
    since = proto.events.length
    await proto.send(sids.err, '触发一次模型错误（队列已耗尽 → 404）')
    const end4 = await proto.waitTurnEnd(sids.err, { since, timeoutMs: 120_000 })
    const errStatus = await pollErrStatus(proto, sids.err)
    ev.step({ step: 'round4.turnEnd', channel: 'B', exitCode: errStatus === 'error' ? 0 : 1, stats: { type: end4.type, base: endBase.type, summaryStatus: errStatus } })
    const pillGone4 = await waitForRowPillGone(shell.page, sids.err, { timeoutMs: 30_000 })
    // 首跑实测（2026-12-15）：mock 404 后 pi 侧消息流事件为 message.complete，但 session_end
    // outcome=error → 摘要 status=error。终态投影事实（B 通道 status=error）是验收判据，
    // 事件类型仅作 step 记录——不把「事件词表形态」误当验收目标。
    ev.assert('B④c: 队列耗尽 404 落回合 error 终态（摘要 status=error——终态投影事实源）', errStatus === 'error', {
      channel: 'B', expected: 'summary.status=error', actual: `${errStatus ?? '(未取得)'}（endEvent=${end4.type}）`,
    })
    ev.assert('A④c: error 终态行翻转（pill 消失 + 摘要 status=error，不点开即正确）', pillGone4 && errStatus === 'error', {
      channel: 'A', expected: 'pill 消失 ∧ summary.status=error', actual: `pillGone=${pillGone4} status=${errStatus ?? '(未取得)'}`,
    })
    await ev.shot(shell.page, 's14-state4c-error')

    // ── E 通道协议面取证：session.summary upsert 帧统计（T16 同口径字节预算）──
    const frames = proto.events.filter((e) => e.type === 'session.summary' && Object.values(sids).includes(e.payload?.sessionId))
    const byteSizes = frames.map((f) => Buffer.byteLength(JSON.stringify(f), 'utf8'))
    const maxBytes = byteSizes.length > 0 ? Math.max(...byteSizes) : 0
    const configSessionsCalls = proto.events.filter((e) => e.type === 'config.sessions')
    const frameTypes = proto.events.reduce((acc, e) => { acc[e.type] = (acc[e.type] ?? 0) + 1; return acc }, {})
    ev.attach('s14-summary-frames', JSON.stringify({
      upsertFrameCount: frames.length,
      maxFrameBytes: maxBytes,
      budgetBytes: SUMMARY_FRAME_BUDGET_BYTES,
      configSessionsReplyCount: configSessionsCalls.length,
      sessions: sids,
      frameTypes,
      wfSegment: { frameCursor: wfFrameCursor, framesAfterCursor: wfFrames.length, runningWorkflowsFrames: wfRunningFrames.length },
    }, null, 2))
    ev.assert('B: session.summary upsert 帧流（帧数 ≥ 边沿数、单帧 ≤1.2KB——E 通道 wire 证据）', frames.length >= 8 && maxBytes <= SUMMARY_FRAME_BUDGET_BYTES, {
      channel: 'B',
      expected: `upsert 帧 ≥8 ∧ max ≤${SUMMARY_FRAME_BUDGET_BYTES}B`,
      actual: `frames=${frames.length} maxBytes=${maxBytes}（config.sessions reply=${configSessionsCalls.length} 次，均由剧本主动拉取）`,
    })
  } finally {
    if (shell.pageErrors.length > 0) ev.attach('s14-page-errors', shell.pageErrors.join('\n---\n'))
    await closeShell(shell)
    ev.step({ step: 'mobile.browser.close', channel: 'C', exitCode: 0, stats: {} })
  }

  log(`done sids=${JSON.stringify(sids)}`)
  return { uncovered, gotchas }
}

/** 等摘要 status 收敛为 error（终态投影；超时返回最后非 active 状态或 null）。 */
async function pollErrStatus(proto, sid, { timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = null
  for (;;) {
    const s = await summaryOf(proto, sid)
    if (s?.status === 'error') return 'error'
    if (s && s.status !== 'active') last = s.status
    if (Date.now() >= deadline) return last
    await new Promise((r) => setTimeout(r, 300))
  }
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
