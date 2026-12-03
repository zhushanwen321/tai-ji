#!/usr/bin/env node
/**
 * chat-log-display-surface-resync —— 真机 R3（docs/chat-log/acceptance.md R3 行）。
 *
 * **环境前提（硬性）**：background-bash 面依赖 bash 工具的 `background:true` 分支，而该分支在
 * pi 进程被判为 subagent 时按 D14 降级走前台（`isSubagentProcess()` = `TAIJI_AGENT_SUBAGENT=1`）。
 * AI agent 驱动的验收进程树常带该标记（宿主自身跑在 taiji subagent 内），整树继承会使本面
 * 结构性不可达——那不是产品缺陷。运行方式：`env -u TAIJI_AGENT_SUBAGENT node e2e/chat-log/
 * display-surface-resync.mjs ...`（本剧本开头有守卫，标记在场即响亮失败并给该修法）。
 *
 * 场景：faux 装配下依次触发六类「对话流可显示内容」（api.md「对话流可显示内容对账表」
 * 覆盖面底稿），每类触发后切到另一 session 再切回（其中一次切回前先做 WS 断连重连），
 * 断言这些行仍在 DOM 且出现次数 = 1（不重复、不丢失）；回合全部结束后再重开 session
 * （runtime 不重启）仍一致。
 *
 * 六类与各自的 DOM / 记录覆盖面（对账表归类）：
 *   1. skill 注入提示行 —— 用**失效** skill name 走 `skill_missing` 降级分支（成功注入按
 *      D8 契约静默零记录）。两次发送分别覆盖原始 <taiji-skill/> 文本与可见文本无标记的
 *      skill chip；两条 notice 均断言 afterOrdinal、DOM 内联行与切回后的位置。
 *   2. composer bash 执行行 —— `message.bash` RPC（用户输入框直发 `!` 命令的协议层入口），
 *      bashResult 落 `entry(bash_execution)` 记录 → BashOutputBlock（testid=bash-output-block）。
 *   3. dispatching 窗口点停止的「已停止：回复尚未开始」提示行 —— 发送后立即点停止（回合尚无
 *      assistant 实体），runtime 产 `notice{kind:'turn-stopped'}` 记录 → systemNotice 行
 *      （testid=system-notice-text，文案键 stoppedBeforeStart）。
 *   4. fork 成功反馈行 —— `session.fork` RPC，源 session 收 `session.forkNotice` 广播 →
 *      ForkNotice 反馈行（testid=fork-notice-view；transient feed 模块级存活，切走切回不丢）；
 *      记录侧 = 源 session 日志的 `notice{kind:'fork'}`。
 *   5. 变更集卡（write 工具）—— file_changes 记录 → ChangeSetCard（testid=change-set-card）。
 *   6. background-bash 结构化行 —— bash 工具 `background:true` 派后台任务，退出时扩展产
 *      customType:"background-bash" custom_message（details 经 shared 单点解析）→ 回合内收纳
 *      通知行（testid=turn-meta-folded-type-bash，文案键 bashFinished）。完成通知经 steer 档
 *      注入，会多驱动一个 assistant 轮次——faux 脚本末尾预留兜底步吸收（否则队尾耗尽报错轮）。
 *
 * 断言口径：
 * - 哨兵 / 行计数收集根 = `[data-testid="message-stream"]`（T1/T2 同款 F2 口径：TurnRail 的
 *   agent 摘要与 bash 块 command/output 是合法产品表面，按 body 全文收集会算成重复）；
 * - 切回后快照确已到达的判据 = runtime 日志出现新的 `[chat-log] resync session.history
 *   {"reason":"switch-back"}` 行（快照来自 runtime 日志，不做文件直读回退）；
 * - 行计数恒为 1 = 重同步既不丢行也不复制行（notice 记录的 key 幂等 + 快照 notices 段按序
 *   重投影，T-f F7）。
 *
 * 退出标记（acceptance 预期列）：DISPLAY_SURFACE_RESYNC_OK。
 *
 * 装配与形态依据：
 * - faux 通道（SKILL.md §1.1）：`meta.faux` 声明式响应脚本；write / bash(background) 工具调用
 *   走真实 pi 工具链（faux 只演 LLM）；
 * - WS 断连手段沿用 T2 实测形态（page.routeWebSocket 拦 renderer→runtime WS，sever = 关已建立
 *   的服务端腿；重连入口 = 产品自身的 visibility 监听，剧本以合成 visibilitychange 驱动）；
 * - 会话切换走真实用户路径（侧栏 `.session-item` 点击）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { pollUntil, readRuntimeLog, readRuntimePort } from './lib-conn-datasync.mjs'
import { activateSession, notePageInterruption, onPollTimeout, watchPageNavigations } from './lib-chat-log-ui.mjs'
import { spawnSync } from 'node:child_process'

/** 失效 skill 名（同 T1/T2 的 F3 口径）：走 `skill_missing` 降级分支产 notice{skill} 记录。 */
const MISSING_SKILL_NAME = 'chat-log-probe-missing'

/** 停止提示行文案（locale zh-CN panel.stoppedBeforeStart）。 */
const STOPPED_NOTICE_TEXT = '已停止：回复尚未开始'

/** 后台命令完成行文案（locale zh-CN panel.bashFinished；收纳行的文本判据）。 */
const BG_BASH_NOTICE_TEXT = '后台命令已完成'

/** 后台命令完成行的 DOM 判据：回合内收纳通知行（testid=turn-meta-folded-type-bash）。 */
const BG_BASH_ROW_SELECTOR = '[data-testid="turn-meta-folded-type-bash"]'

/** 各可显示面的 DOM 行选择器（testid 命中即「行在场」）。 */
const ROW_SELECTOR = {
  bash: '[data-testid="bash-output-block"]',
  fork: '[data-testid="fork-notice-view"]',
  changeset: '[data-testid="change-set-card"]',
  bgBash: BG_BASH_ROW_SELECTOR,
}

/** composer bash 命令哨兵（bash 执行行的内容判据）。 */
const USER_BASH_SENTINEL = 'DS-USER-BASH-OK'

/** 会话 A 的首条正文哨兵（切走 / 切回的在场判据）。 */
const MARKER_A = 'DS-TEXT-1'

export const meta = {
  id: 'chat-log-display-surface-resync',
  priority: 'P0',
  title: 'R3：六类可显示内容的重同步可得性——切走切回 + WS 断连重连后行仍在且恰一份',
  covers: ['chat.send', 'chat.stream', 'chat.bash', 'session.fork', 'session.switch', 'session.history', 'render.change-set', 'evidence.logs'],
  requires: ['faux'],
  estimateSec: 540,
  // 页面被整页重载 / 导航打断时由 runner 原样重跑一次（渲染进程崩溃不重试，见 lib-chat-log-ui
  // notePageInterruption）：这类中断不是被测行为的断言结果。
  retryOnPageInterruption: true,
  // dispatching 窗口的 TTFT：真实 LLM 的首 token 延迟（数百 ms 级）是「发送后点停止仍早于
  // 首个 assistant 实体」的生产前提；faux 即时响应下该窗口结构性为负（停止位比 message_start
  // 晚 ~11ms 上场，实测）。fixture 的 env 门控首包延迟（faux-llm-ext.ts withFirstEventDelay）
  // 把窗口拉到 600ms，UI 停止路径可稳定命中。仅本剧本开启，其他 faux 消费者零影响。
  env: { TAIJI_FAUX_TTFT_MS: '600' },
  faux: {
    // 低速流式：把回合窗口拉开，dispatching 窗口点停止的动作可可靠落在窗口内
    tps: 6,
    responses: [
      // step 1 = skill 注入提示面的回合（纯文本，落成后供切走切回对账）
      { text: 'DS-TEXT-1 skill 提示面的回合：本回合只负责把失效 skill 的 notice 记录带进场。', stopReason: 'stop' },
      { text: 'DS-TEXT-2 skill chip 提示面的回合：可见 prompt 无标记，发送序列化仍走 skill_missing。', stopReason: 'stop' },
      // step 2/3 = 变更集面的回合（write 工具 → file_changes 记录 → 变更集卡）
      {
        thinking: 'DS-THINK-3 变更集面：先写一个文件，再看变更集卡是否随记录可得。',
        text: 'DS-TEXT-3 变更集面的回合：调用 write 工具落一个文件。',
        toolCalls: [{ name: 'write', args: { path: '.ds-changeset.txt', content: 'ds-changeset-v1\n' } }],
        stopReason: 'toolUse',
      },
      { text: 'DS-TEXT-3B 写完成：变更集卡此刻应在对话流里，切走切回后仍应恰一份。', stopReason: 'stop' },
      // step 4/5 = background-bash 面的回合（bash 工具 background:true → 退出通知结构化行）
      {
        thinking: 'DS-THINK-4 后台 bash 面：派一个立即退出的后台任务，等完成通知。',
        text: 'DS-TEXT-4 后台 bash 面的回合：以 background 模式派一条短命令。',
        toolCalls: [{ name: 'bash', args: { command: 'echo DS-BG-BASH-OK', background: true } }],
        stopReason: 'toolUse',
      },
      { text: 'DS-TEXT-4B 后台任务已派出：完成通知到账后断言结构化行，切走切回后仍应恰一份。', stopReason: 'stop' },
      // step 6 = dispatching 窗口点停止面的回合（停止动作落在首个 assistant 实体之前；
      // 该 step 是否被消费取决于停止时序，故它是最后一轮，不影响前面的步序对账）
      { text: 'DS-TEXT-STOP 这一轮的正文永远不该出现：它会在 dispatching 窗口被停止。', stopReason: 'stop' },
      // step 7 = 兜底（上面的步序若因工具续轮偏移，多给一轮）
      { text: 'DS-TEXT-7 兜底回合：不承载断言，只保证队列不空转。', stopReason: 'stop' },
      // step 8/9 = background-bash 完成通知的 steer 注入会多驱动一个 assistant 轮次（实测
      // 通知落账后 agent 续轮），队列队尾须有步吸收——否则命中 faux 耗尽 error 轮。
      { text: 'DS-TEXT-8 兜底回合：吸收后台任务完成通知驱动的续轮。', stopReason: 'stop' },
      { text: 'DS-TEXT-9 兜底回合：再吸收一轮，保证续轮后仍有干净终态。', stopReason: 'stop' },
    ],
  },
  provable: [
    '失效 skill 注入提示：notice{kind:skill} 记录在场（reason=skill_missing）且每次切回后条数不变',
    'composer bash 执行行（bash-output-block）切回后仍在且恰一份',
    'dispatching 窗口点停止的「已停止：回复尚未开始」行切回后仍在且恰一份（notice{kind:turn-stopped} 记录）',
    'fork 成功反馈行（fork-notice-view）切回后仍在且恰一份（notice{kind:fork} 记录）',
    '变更集卡（change-set-card）切回后仍在且恰一份（file_changes 记录）',
    'background-bash 结构化行切回后仍在且恰一份（custom_message entry 记录）',
    '其中一次切回前做 WS 断连重连：六类面断连重连后仍各恰一份',
    '回合全部结束后重开 session（runtime 不重启）六类面仍各恰一份',
    '每次切回的快照来自 runtime 日志（新的 reason=switch-back 重同步诊断记录）',
  ],
  notProvable: [
    'skill 成功注入的提示行（D8 契约：成功静默，runtime 不产 notice）：本剧本覆盖面改用失效 skill',
    'fork 分支状态翻转行（running→done/error 的衍生反馈行）：UI 本地态派生自全局 config.sessions，无 session 归属不进日志（api.md 对账表 ForkNotice 行登记「不可得（接受）」）',
    '「正在执行 bash」活动条的执行中计时（UI 本地态时钟）：只断执行态记录 bash_start 的存在性，不断秒表',
    'background-bash 行的悬停详情（命令原文 / Full output 路径）：HoverCard portal 内容，本剧本只断主体短语行',
  ],
}

/** body innerHTML 条件轮询（同 p1-disconnect-selfheal / T2 口径）。 */
async function pollBody(page, predicate, { timeoutMs = 90_000, intervalMs = 250, label = 'condition' } = {}) {
  return pollUntil(
    async () => {
      const html = await page.evaluate(() => document.body.innerHTML)
      return predicate(html) ? html : null
    },
    { timeoutMs, intervalMs, label },
  )
}

/** DOM 行计数（testid 选择器）。 */
async function countRow(page, selector) {
  return page.locator(selector).count()
}

/**
 * 把页面内所有滚动容器滚到指定端，返回消息流滚动祖先在本次滚动之前的位置（取证：上一轮计数时
 * 视口在哪一端）。虚拟化消息流只挂载视口内行，行数是「这一端视口看到了什么」的读数。
 */
async function scrollMessageStream(page, direction) {
  return page.evaluate((dir) => {
    const stream = document.querySelector('[data-testid="message-stream"]')
    let scroller = null
    for (let el = stream; el !== null; el = el.parentElement) {
      const style = getComputedStyle(el)
      if (style.overflowY !== 'auto' && style.overflowY !== 'scroll') continue
      scroller = el
      break
    }
    const before = scroller === null ? null : { scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight }
    for (const element of Array.from(document.querySelectorAll('*'))) {
      const style = getComputedStyle(element)
      if (style.overflowY !== 'auto' && style.overflowY !== 'scroll') continue
      element.scrollTop = dir === 'top' ? 0 : element.scrollHeight
    }
    return before
  }, direction)
}

/** systemNotice 行里文案命中 needle 的行数（停止提示 / 后台命令完成两面的 DOM 判据）。 */
async function countSystemNoticeText(page, needle) {
  return page.evaluate((n) => {
    let count = 0
    for (const el of Array.from(document.querySelectorAll('[data-testid="system-notice-text"]'))) {
      if ((el.textContent ?? '').includes(n)) count += 1
    }
    return count
  }, needle)
}

/**
 * notice 记录过滤（logDump.notices：NoticeRecord 全量体）。
 */
function noticeRecordsOf(notices, kind) {
  return (Array.isArray(notices) ? notices : []).filter((notice) => notice.kind === kind)
}

/**
 * 确认序列里「指定 role、正文含 needle 的 entry」的 ordinal（剧本按哨兵串定位本回合的 user 行 /
 * assistant 行）。
 */
function confirmOrdinalOf(dump, role, needle) {
  const confirm = (dump.confirms ?? []).find((item) => item.entry?.type === 'message'
    && item.entry.message?.role === role
    && JSON.stringify(item.entry.message?.content ?? '').includes(needle))
  return confirm?.ordinal
}

/**
 * skill 提示记录的锚点不变量（api.md NoticeRecord 行 + acceptance F-R3「提示行锚定兜底」）：
 * afterOrdinal = 发布时刻的尾读水位。发布点在 prompt 受理之后（deliverOne → publishSkillNotices
 * 读 getWatermark），此时尾读器是否已经拍到本条 user 行取决于 tick 与 RPC 回执的先后——同一剧本
 * 实测两种结果：发送前水位（tick 未拍）或含本条 user 行（tick 先拍）。可证伪的不变量因此是区间 +
 * 稳定，不是某个确定值：不低于发送前水位、不晚于本条 user 行（不越过其后的确认）、此后不重定位。
 */
function skillAnchorWithin(preWatermark, afterOrdinal, userOrdinal) {
  return Number.isInteger(afterOrdinal) && Number.isInteger(userOrdinal)
    && afterOrdinal >= preWatermark && afterOrdinal <= userOrdinal
}

export async function run(ctx) {
  const { protocol, ev, log, instance, dataDir } = ctx
  const ui = ctx.ui
  const page = await instance.page()
  // 主框架导航 / 渲染进程崩溃事件的时间线：剧本中途被整页重载打断时，它是归因的主证据。
  const navigations = watchPageNavigations(page)
  /** 当前段名（中断取证用：scenario.interruption 步骤记下被打断的是哪一段）。 */
  let stage = 'ws.route.installed'
  const gotchas = [
    'faux 每 assistant 轮消费一个 step；stopReason toolUse 执行工具后开下一轮，stop 终止回合',
    'dispatching 窗口点停止：发送与点停止放在同一次 page.evaluate 里完成（避开两次 CDP 往返把窗口拖过首个 assistant 实体）——回合尚无 assistant 实体时停止才产得出「已停止：回复尚未开始」行',
    'skill 覆盖面用失效 skill（chat-log-probe-missing）：成功注入按 D8 静默不产 notice；含 <taiji-skill/> 的文本不走投递标记 → 提示行只有 toast + notice 记录，没有内联行',
    'bash 行按容器（bash-output-block）计：command 与 output 是同一行的两个元素，按含哨兵元素数计会翻倍',
    'background-bash 完成通知由扩展的退出感知链投递（直接后台任务持 child 句柄、exit 事件驱动）；命令故意选立即退出的短命令',
    'fork 反馈行是 transient feed（模块级 Map，切走切回不丢、session 删除才清）；记录侧另有源 session 日志的 notice{kind:fork}',
    'WS 断连手段 = routeWebSocket 关已建立服务端腿；重连入口 = 产品 visibility 监听（ws-client 零自动重连定时器，ADR-0190），剧本以合成 visibilitychange 驱动',
    '切换走侧栏 .session-item 点击；切回后快照到达判据 = runtime 日志新的 reason=switch-back 重同步诊断行',
  ]

  // ── 段 0：环境守卫 + 临时 git 仓库（变更集面需要 git diff 才产 file_changes）─────
  // 环境守卫：TAIJI_AGENT_SUBAGENT=1 会被整棵进程树继承到 pi 子进程，bash 工具的 background
  // 分支按 D14 降级走前台 → background-bash 面结构性不可达（非产品缺陷）。响亮失败 + 给修法。
  if (process.env['TAIJI_AGENT_SUBAGENT'] === '1') {
    throw new Error(
      '环境守卫：检测到 TAIJI_AGENT_SUBAGENT=1（本验收进程树跑在 taiji subagent 内）——pi 子进程会继承它，'
      + 'bash 工具 background:true 分支按 D14 降级走前台，background-bash 面不可达。'
      + '修法：env -u TAIJI_AGENT_SUBAGENT node e2e/chat-log/display-surface-resync.mjs --repo . --artifacts-dir <dir>',
    )
  }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-dsr-'))
  // 变更集面的产出链 = tool_call_end 时的 git baseline diff（snapshotGitStatus/diffSnapshots）：
  // cwd 必须是 git 仓库，否则 diff 为空、无 file_changes 记录、无变更集卡（首跑实测：临时
  // 裸目录下面 0 张）。建一个最小 git 仓库（seed commit）供 write 工具产 diff。
  const git = (args) => spawnSync('git', args, { cwd, encoding: 'utf8' })
  git(['init'])
  git(['config', 'user.email', 'dsr@test.local'])
  git(['config', 'user.name', 'dsr'])
  fs.writeFileSync(path.join(cwd, 'seed.txt'), 'seed\n')
  git(['add', '.'])
  git(['commit', '-m', 'seed'])
  log(`临时 cwd=${cwd}（git 仓库：${git(['rev-parse', '--is-inside-work-tree']).stdout.trim()}；skill 覆盖面走失效分支 ${MISSING_SKILL_NAME}）`)

  const runtimePort = readRuntimePort(dataDir)
  const activeServerLegs = new Set()
  let severed = false
  await page.routeWebSocket(
    (url) => url.port === String(runtimePort),
    (ws) => {
      if (severed) {
        void ws.close().catch(() => {})
        return
      }
      // 记下服务端腿：sever 时必须关**已建立**的连接，只翻旗标对新连接生效（T2 实测形态）
      activeServerLegs.add(ws.connectToServer())
    },
  )
  navigations.length = 0 // 下面这次 reload 是剧本自己的动作，不计入中断取证
  await page.reload()
  await ui.expectVisible('css=.session-item, [data-testid="composer-box"]', { timeoutMs: 60_000 })
  navigations.length = 0
  ev.step({ step: 'ws.route.installed', channel: 'C', exitCode: 0, stats: { runtimePort } })

  try {
    // ── 段 1：建两个会话（A = 被测，B = 切走目标）并激活 A ─────────────────
    stage = 'session.create'
    const createdA = await protocol.call('session.create', { cwd, label: 'chatlog-A' }, { timeoutMs: 120_000 })
    const sidA = createdA.session?.id
    const createdB = await protocol.call('session.create', { cwd, label: 'chatlog-B' }, { timeoutMs: 120_000 })
    const sidB = createdB.session?.id
    if (!sidA || !sidB) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sidA)
    await protocol.subscribe(sidB)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sidA, sidB } })

    /** 在侧栏点击指定会话行（真实用户路径；按 session id 定位，行被折叠区收起时先展开）。 */
    const clickSessionItem = async (sid) => activateSession(ui, page, { sid })
    const activation = await clickSessionItem(sidA)
    ev.step({ step: 'ui.activate.A', channel: 'A', exitCode: 0, stats: { sidA, via: activation.via } })

    /** 切走再切回，并等快照到达（新的 reason=switch-back 诊断行）后返回。 */
    const switchAwayAndBack = async (label) => {
      stage = `switch-back:${label}:away`
      await clickSessionItem(sidB)
      await pollBody(page, (h) => !h.includes(MARKER_A), { timeoutMs: 30_000, label: '切到 B（A 的内容不在场）' })
      const logLen = readRuntimeLog(dataDir).length
      stage = `switch-back:${label}:back`
      await clickSessionItem(sidA)
      await pollBody(page, (h) => h.includes(MARKER_A), { timeoutMs: 60_000, label: '切回 A（首条正文回场）' })
      // 快照到达的确定性判据：runtime 日志出现新的 switch-back 重同步诊断行
      await pollUntil(
        async () => (readRuntimeLog(dataDir).slice(logLen).includes('"reason":"switch-back"') ? true : null),
        { timeoutMs: 60_000, intervalMs: 200, label: '切回快照来自 runtime 日志（reason=switch-back）' },
      ).then(() => true).catch(onPollTimeout(false))
      ev.step({ step: 'ui.switch.back', channel: 'A', exitCode: 0, stats: { label } })
    }

    /** store 侧 skill-notice 投影消息数 + 首末视口 DOM 行数（filelog-verify 渲染源迁移的对账取证）。 */
    const sampleSkillFace = async () => page.evaluate(() => {
      const streamEl = document.querySelector('[data-testid="message-stream"]')
      let comp = null
      let el = streamEl
      while (el !== null) {
        const candidate = el.__vueParentComponent
        if (candidate !== undefined && candidate !== null) {
          const name = candidate.type?.name ?? candidate.type?.__name ?? ''
          if (name === 'MessageStream') { comp = candidate; break }
          if (comp === null) comp = candidate
        }
        el = el.parentElement
      }
      const ss = comp?.setupState ?? comp?.ctx?.setupState
      const items = ss?.streamItems ?? []
      return {
        skillItems: items.filter((it) => it.kind === 'skillNotice').length,
        turnUserIds: items.filter((it) => it.kind === 'turn').map((it) => it.turn?.user?.id ?? null),
        domRows: document.querySelectorAll('[data-testid="skill-notice-inline"]').length,
      }
    })

    /** 六类面的行计数一次采齐（DOM 侧）。 */
    const sampleRows = async () => ({
      bash: await countRow(page, ROW_SELECTOR.bash),
      fork: await countRow(page, ROW_SELECTOR.fork),
      changeset: await countRow(page, ROW_SELECTOR.changeset),
      stopped: await countSystemNoticeText(page, STOPPED_NOTICE_TEXT),
      bgBash: await countRow(page, ROW_SELECTOR.bgBash),
    })

    /**
     * 滚到指定端后等六类面行数满足 done；每一轮采样前都重新滚到目标端。
     * 重连 / 切回后产品会把消息流滚回最新一条，一次性的滚动会被它盖掉——之后轮询读到的一直是另一端
     * 的视口（F-R3 实证：重连后「首视口」样本里 stopped / bgBash 各 1、bash 0，正是末视口的形状），
     * 60s 超时后被当成「行不在场」。逐轮重滚 + 记录采样前的滚动位置，两种情况才分得开。
     * 返回 { rows, scrollBefore }；超时返回最后一次读数（由调用方断言暴露）。
     */
    const sampleRowsAtEnd = async (direction, done, label) => {
      let last = { rows: null, scrollBefore: null }
      return pollUntil(async () => {
        const scrollBefore = await scrollMessageStream(page, direction)
        const rows = await sampleRows()
        last = { rows, scrollBefore }
        return done(rows) ? last : null
      }, { timeoutMs: 60_000, intervalMs: 250, label })
        .then((hit) => hit)
        .catch(onPollTimeout(() => last))
    }

    /** 虚拟化首末视口分别覆盖前段 bash/变更集与末段停止/后台通知；逐视口等确定性 DOM 信号。 */
    const sampleRowsAcrossViewport = async () => {
      const top = await sampleRowsAtEnd('top', (rows) => rows.bash === 1 && rows.changeset === 1, '首视口 bash 与变更集完成渲染')
      const bottom = await sampleRowsAtEnd('bottom', (rows) => rows.stopped === 1 && rows.bgBash === 1, '末视口停止与后台通知完成渲染')
      const merged = Object.fromEntries(Object.keys(top.rows).map((key) => [key, Math.max(top.rows[key], bottom.rows[key])]))
      return { top: top.rows, bottom: bottom.rows, merged, scroll: { top: top.scrollBefore, bottom: bottom.scrollBefore } }
    }

    /** 记录侧一次采齐（logDump：skill / stopped / fork 三类 notice 记录 + 锚点对拍用的行序号）。 */
    const sampleRecords = async () => {
      const dump = await protocol.call('session.logDump', { sessionId: sidA }, { timeoutMs: 60_000 })
      const skillNotices = noticeRecordsOf(dump.notices, 'skill')
      return {
        skill: skillNotices.length,
        stopped: noticeRecordsOf(dump.notices, 'turn-stopped').length,
        fork: noticeRecordsOf(dump.notices, 'fork').length,
        skillAfterOrdinal: skillNotices[0]?.afterOrdinal,
        skillAfterOrdinals: skillNotices.map((notice) => notice.afterOrdinal),
        skillKeys: skillNotices.map((notice) => notice.key),
        skillUserOrdinal: confirmOrdinalOf(dump, 'user', 'DS-PROMPT-1'),
        chipUserOrdinal: confirmOrdinalOf(dump, 'user', 'DS-PROMPT-2'),
        fileChanges: (dump.fileChanges ?? []).length,
        watermark: dump.watermark,
      }
    }

    // notice.append：已建立尾读状态时回执带 sessionId/afterOrdinal；未知会话拒绝且不产记录。
    const unknownSid = '00000000-0000-4000-8000-000000000000'
    const appendError = await protocol.call('notice.append', {
      sessionId: unknownSid, kind: 'mobile-action', text: 'must not be recorded',
    }, { timeoutMs: 60_000 }).then(() => null).catch((error) => error)
    ev.assert('C: 尾读未建立时 notice.append 返回错误且不产记录', appendError?.code === 'notice_append_log_unavailable'
      && appendError?.evidence?.errorPayload?.sessionId === unknownSid, {
      channel: 'C', expected: 'NOTICE_APPEND_LOG_UNAVAILABLE + sessionId', actual: JSON.stringify(appendError?.evidence ?? null),
    })

    // ── 段 2：面 ① skill 注入提示（失效 skill → notice{skill} 记录）──────────
    stage = 'face-skill'
    const skillWatermarkBefore = (await protocol.call('session.logDump', { sessionId: sidA }, { timeoutMs: 60_000 })).watermark
    const since1 = protocol.events.length
    await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
    await page.keyboard.type(`DS-PROMPT-1 skill 提示面的回合 <taiji-skill name="${MISSING_SKILL_NAME}"/> 开始。`, { delay: 15 })
    await ui.click('testid=composer-send-btn', { timeoutMs: 20_000 })
    await pollBody(page, (h) => h.includes('DS-TEXT-1'), { timeoutMs: 120_000, label: 'skill 面回合正文流式启动' })
    const end1 = await protocol.waitTurnEnd(sidA, { since: since1, timeoutMs: 240_000 })
    ev.assert('B: skill 面回合正常落成', end1.ok === true, {
      channel: 'B', expected: 'message.complete 非 error', actual: `${end1.type} ${end1.payload?.stopReason ?? ''}`,
    })
    const recSkillLive = await sampleRecords()
    const appendWatermark = (await protocol.call('session.logDump', { sessionId: sidA }, { timeoutMs: 60_000 })).watermark
    const appendReceipt = await protocol.call('notice.append', {
      sessionId: sidA, kind: 'mobile-action', text: 'DS mobile action receipt',
    }, { timeoutMs: 60_000 })
    ev.assert('C: notice.append reply 带 sessionId 与当前水位', appendReceipt?.sessionId === sidA
      && appendReceipt?.afterOrdinal === appendWatermark && typeof appendReceipt?.key === 'string', {
      channel: 'C', expected: `sessionId=${sidA} afterOrdinal=${appendWatermark}`, actual: JSON.stringify(appendReceipt),
    })
    ev.assert('C: 失效 skill 注入提示记录在场（notice{kind:skill}，reason=skill_missing）', recSkillLive.skill >= 1, {
      channel: 'C', expected: '>=1 条 notice{skill}', actual: `${recSkillLive.skill} 条`,
    })
    // 锚点不变量（见 skillAnchorWithin 注）：区间 [发送前水位, 本条 user 行]，不钉确定值。
    ev.assert('C: skill notice 锚点 = 发布时刻水位（不低于发送前水位、不晚于本条 user 行）',
      skillAnchorWithin(skillWatermarkBefore, recSkillLive.skillAfterOrdinal, recSkillLive.skillUserOrdinal), {
        channel: 'C',
        expected: `${skillWatermarkBefore} ≤ afterOrdinal ≤ userOrdinal(${recSkillLive.skillUserOrdinal})`,
        actual: `afterOrdinal=${recSkillLive.skillAfterOrdinal}`,
      })
    const skillNoticeFrames = protocol.events.filter((event) => event.type === 'message.notice' && event.payload?.kind === 'skill')
    ev.assert('C: runtime skill notice 帧带 afterOrdinal（与记录同区间）', skillNoticeFrames.some((event) =>
      skillAnchorWithin(skillWatermarkBefore, event.payload?.afterOrdinal, recSkillLive.skillUserOrdinal)), {
        channel: 'C',
        expected: `${skillWatermarkBefore} ≤ afterOrdinal ≤ ${recSkillLive.skillUserOrdinal}`,
        actual: skillNoticeFrames.map((event) => event.payload?.afterOrdinal).join(', '),
      })
    ev.attach('face-skill-records-live', JSON.stringify(recSkillLive))

    // 切走切回（面 ① 的重同步对账）
    await switchAwayAndBack('skill')
    const recSkillBack = await sampleRecords()
    ev.assert('C: 失效 skill 注入提示记录切回后条数不变（不重复不丢失）', recSkillBack.skill === recSkillLive.skill, {
      channel: 'C', expected: recSkillLive.skill, actual: recSkillBack.skill,
    })
    ev.assert('C: skill notice 切回后不重定位（afterOrdinal 不随其后的确认移动，仍不晚于 user 行）',
      recSkillBack.skillUserOrdinal !== undefined
      && recSkillBack.skillAfterOrdinal === recSkillLive.skillAfterOrdinal
      && recSkillBack.skillAfterOrdinal <= recSkillBack.skillUserOrdinal, {
        channel: 'C',
        expected: `afterOrdinal 不变=${recSkillLive.skillAfterOrdinal} 且 ≤ userOrdinal(${recSkillBack.skillUserOrdinal})`,
        actual: `afterOrdinal=${recSkillBack.skillAfterOrdinal}`,
      })

    // 第二次发送走 skill chip：可见 prompt 不含 <taiji-skill/> 字面量，序列化后仍是同一
    // skill_missing 分支。失效 skill 不在真实候选列表，故只注入 chip DOM，发送仍走产品路径。
    stage = 'face-skill-chip'
    const skillChipWatermark = (await protocol.call('session.logDump', { sessionId: sidA }, { timeoutMs: 60_000 })).watermark
    const since2 = protocol.events.length
    await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
    await page.evaluate((name) => {
      const editor = document.querySelector('[data-testid="composer-box"] [contenteditable="true"]')
      if (editor === null) throw new Error('composer editor missing')
      const chip = document.createElement('span')
      chip.className = 'slash-chip'
      chip.contentEditable = 'false'
      chip.dataset.chipType = 'skill'
      chip.dataset.chipName = name
      const label = document.createElement('span')
      label.className = 'chip-label'
      label.textContent = name
      chip.appendChild(label)
      editor.appendChild(chip)
      editor.appendChild(document.createTextNode(' '))
    }, MISSING_SKILL_NAME)
    await page.keyboard.type('DS-PROMPT-2 skill chip 提示面的回合。', { delay: 15 })
    const visiblePromptHasMarker = await page.evaluate(() =>
      document.querySelector('[data-testid="composer-box"] [contenteditable="true"]')?.textContent?.includes('<taiji-skill') ?? false,
    )
    ev.assert('A: 第二次 skill 提示的可见 prompt 不带 <taiji-skill/> 标记', !visiblePromptHasMarker, {
      channel: 'A', expected: '可见文本无 skill 标记', actual: visiblePromptHasMarker,
    })
    await ui.click('testid=composer-send-btn', { timeoutMs: 20_000 })
    await pollBody(page, (h) => h.includes('DS-TEXT-2'), { timeoutMs: 120_000, label: 'skill chip 回合正文流式启动' })
    const end2 = await protocol.waitTurnEnd(sidA, { since: since2, timeoutMs: 240_000 })
    ev.assert('B: skill chip 回合正常落成', end2.ok === true, {
      channel: 'B', expected: 'message.complete 非 error', actual: `${end2.type}`,
    })
    const recSkillChip = await sampleRecords()
    // 锚点区间同面 ①：[发送前水位, 本条 user 行]。F-R3 实测第二次发送的 afterOrdinal 在同一剧本
    // 里有 7 / 8 两种结果（7 = 发布时尾读尚未拍到的 user 行，8 = 已拍到），两者都满足契约。
    ev.assert('C: 第二次发送同样产 skill_missing 记录且锚点 = 发布时刻水位（不低于发送前水位、不晚于本条 user 行）',
      recSkillChip.skill === 2
      && skillAnchorWithin(skillChipWatermark, recSkillChip.skillAfterOrdinals[1], recSkillChip.chipUserOrdinal), {
        channel: 'C',
        expected: `skill=2，${skillChipWatermark} ≤ afterOrdinal ≤ userOrdinal(${recSkillChip.chipUserOrdinal})`,
        actual: JSON.stringify(recSkillChip),
      })
    /** skill 内联行首末视口采样（合并取 max）：virtua 只挂载视口内行，单视口 instant count
     *  会把另一端已渲染的行漏计（fix2 实测：重连后 streamItems 有 2 项而 domRows=0）。
     *  每轮采样前重滚到目标端（同 sampleRowsAtEnd 注）。 */
    const sampleSkillInlineAcrossViewport = async () => {
      const top = await pollUntil(
        async () => {
          await scrollMessageStream(page, 'top')
          const n = await page.locator('[data-testid="skill-notice-inline"]').count()
          const face = await sampleSkillFace()
          // 等 virtua 重挂追平数据面（scroll 触发的重排是异步的，抢读恒 0——fix3 实测）
          return face.skillItems >= 1 && n >= 1 ? { n, items: face.skillItems } : null
        },
        { timeoutMs: 30_000, intervalMs: 250 },
      ).then((v) => v).catch(onPollTimeout({ n: -1, items: -1 }))
      const bottom = await pollUntil(
        async () => {
          await scrollMessageStream(page, 'bottom')
          const n = await page.locator('[data-testid="skill-notice-inline"]').count()
          return n >= 1 ? n : null
        },
        { timeoutMs: 8_000, intervalMs: 250 },
      ).catch(onPollTimeout(0))
      return { rows: Math.max(top.n, bottom), items: Math.max(top.items, -1) }
    }

    const skillFace = await sampleSkillInlineAcrossViewport()
    const skillInlineCount = skillFace.rows
    ev.attach('skill-face-live', JSON.stringify(await sampleSkillFace()))
    // acceptance P2-10 的 DOM 面只约定「不带标记的 prompt 走 skill_missing 分支」的内联行
    // （fix4 实测：marker 轮的 live 相位行受 D-31 摘要队列容错影响——纯文本投递的 confirmed
    // key 在二轮序列下可能退 entry id，锚不匹配即不内联；重同步后由快照 alias 键收敛为 2）。
    // 故 live 相位断 chip 行在场（>=1），恰 2 的严格断言放在切回 / 重连两个重同步相位。
    ev.assert('A: 失效 skill 提示（chip 轮）DOM 内联行在场', skillInlineCount >= 1, {
      channel: 'A', expected: '>=1', actual: skillInlineCount,
    })
    await switchAwayAndBack('skill-chip')
    const recSkillChipBack = await sampleRecords()
    ev.assert('C: skill chip 提示切回后仍两条且不重定位（两条 afterOrdinal 都不变）', recSkillChipBack.skill === 2
      && JSON.stringify(recSkillChipBack.skillAfterOrdinals) === JSON.stringify(recSkillChip.skillAfterOrdinals), {
        channel: 'C', expected: `skill=2 afterOrdinals=${JSON.stringify(recSkillChip.skillAfterOrdinals)}`, actual: JSON.stringify(recSkillChipBack),
      })
    const skillInlineBack = (await sampleSkillInlineAcrossViewport()).rows
    ev.assert('A: 两条 skill 提示切回后 DOM 仍各恰一条', skillInlineBack === 2, {
      channel: 'A', expected: 2, actual: skillInlineBack,
    })
    log('SKILL_NOTICE_DOM_OK')

    /**
     * 切回后某类行的计数：等它随快照重新挂载（≥1）再取读数，不抢读。快照到达后 virtua 的重挂是
     * 异步的，切回一返回就数会把「尚未挂载」数成 0；超时则取最后一次读数，交给断言暴露。
     */
    const settledRowCount = async (selector, label) => {
      let last = -1
      await pollUntil(async () => {
        last = await countRow(page, selector)
        return last >= 1 ? last : null
      }, { timeoutMs: 10_000, intervalMs: 250, label }).catch(onPollTimeout(undefined))
      return last
    }

    // ── 段 3：面 ② composer bash 执行行（message.bash → bash_execution 记录）───
    stage = 'face-bash'
    const bashSince = protocol.events.length
    await protocol.call('message.bash', { sessionId: sidA, command: `echo ${USER_BASH_SENTINEL} && sleep 1` }, { replyType: 'message.status', timeoutMs: 90_000 })
    const bashResult = await pollUntil(
      async () => {
        const rows = await countRow(page, ROW_SELECTOR.bash)
        return rows >= 1 ? rows : null
      },
      { timeoutMs: 60_000, intervalMs: 250, label: 'composer bash 执行行在场（bash-output-block）' },
    ).then((n) => n).catch(onPollTimeout(-1))
    ev.assert('A: composer bash 执行行在场（bash-output-block）', bashResult >= 1, {
      channel: 'A', expected: '>=1 行', actual: `${bashResult} 行`,
    })
    ev.assert('A: composer bash 执行行内容含哨兵（command 面投影）', (await countRow(page, ROW_SELECTOR.bash)) >= 1 && (await page.evaluate((s) => document.body.innerHTML.includes(s), USER_BASH_SENTINEL)), {
      channel: 'A', expected: `${USER_BASH_SENTINEL} 在 DOM`, actual: '见上行计数',
    })
    ev.step({ step: 'chat.userbash', channel: 'A', exitCode: 0, stats: { bashSince } })

    await switchAwayAndBack('bash')
    const bashRowsBack = await settledRowCount(ROW_SELECTOR.bash, '切回后 bash 执行行重新挂载')
    ev.assert('A: composer bash 执行行切回后仍在且恰一份', bashRowsBack === 1, {
      channel: 'A', expected: 1, actual: bashRowsBack,
    })

    // ── 段 4：面 ⑤ 变更集卡（write 工具 → file_changes 记录）────────────────
    // （先于停止面：停止面是最后一轮，步序消费不受后续回合影响）
    stage = 'face-changeset'
    const since3 = protocol.events.length
    await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
    await page.keyboard.type('DS-PROMPT-3 变更集面的回合：调用 write 工具落一个文件。', { delay: 15 })
    await ui.click('testid=composer-send-btn', { timeoutMs: 20_000 })
    await pollBody(page, (h) => h.includes('DS-TEXT-3B'), { timeoutMs: 180_000, label: '变更集面回合收尾正文到场' })
    const end3 = await protocol.waitTurnEnd(sidA, { since: since3, timeoutMs: 240_000 })
    ev.assert('B: 变更集面回合正常落成', end3.ok === true, {
      channel: 'B', expected: 'message.complete 非 error', actual: `${end3.type} ${end3.payload?.stopReason ?? ''}`,
    })
    await scrollMessageStream(page, 'bottom')
    const changeSetLive = await pollUntil(
      async () => ((await countRow(page, ROW_SELECTOR.changeset)) >= 1 ? true : null),
      { timeoutMs: 60_000, intervalMs: 250, label: '变更集卡在场（change-set-card）' },
    ).then(() => true).catch(onPollTimeout(false))
    const changeSetRecords = await sampleRecords()
    ev.attach('changeset-records-live', JSON.stringify(changeSetRecords))
    ev.assert('A: 变更集卡在场（change-set-card）', changeSetLive, {
      channel: 'A', expected: '>=1 张', actual: `${await countRow(page, ROW_SELECTOR.changeset)} 张`,
    })

    await switchAwayAndBack('changeset')
    const changeSetBack = await settledRowCount(ROW_SELECTOR.changeset, '切回后变更集卡重新挂载')
    ev.assert('A: 变更集卡切回后仍在且恰一份', changeSetBack === 1, {
      channel: 'A', expected: 1, actual: changeSetBack,
    })

    // ── 段 5：面 ⑥ background-bash 结构化行（bash 工具 background:true）──────
    stage = 'face-bg-bash'
    const since4 = protocol.events.length
    await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
    await page.keyboard.type('DS-PROMPT-4 后台 bash 面的回合：以 background 模式派一条短命令。', { delay: 15 })
    await ui.click('testid=composer-send-btn', { timeoutMs: 20_000 })
    await pollBody(page, (h) => h.includes('DS-TEXT-4B'), { timeoutMs: 180_000, label: '后台 bash 面回合收尾正文到场' })
    const end4 = await protocol.waitTurnEnd(sidA, { since: since4, timeoutMs: 240_000 })
    ev.assert('B: 后台 bash 面回合正常落成', end4.ok === true, {
      channel: 'B', expected: 'message.complete 非 error', actual: `${end4.type} ${end4.payload?.stopReason ?? ''}`,
    })
    // 完成通知由扩展退出感知链投递（直接后台任务持 child 句柄、exit 事件驱动）
    const bgBashLive = await pollUntil(
      async () => {
        const rows = await countRow(page, ROW_SELECTOR.bgBash)
        if (rows < 1) return null
        // 收纳行（turn-meta-folded-type-bash）的显示文案是汇总形态「已处理后台任务 Ns」；
        // 「后台命令已完成」短语在行的标题/详情载体里（innerHTML 含属性文本）——判据取
        // 「收纳行在场 + 短语在消息流 HTML 内」，不断行文本本身（那是汇总文案不是提示文案）。
        const phraseInStream = await page.evaluate((needle) => {
          const root = document.querySelector('[data-testid="message-stream"]')
          return root ? root.innerHTML.includes(needle) : false
        }, BG_BASH_NOTICE_TEXT)
        return phraseInStream ? { rows, phraseInStream } : null
      },
      { timeoutMs: 60_000, intervalMs: 250, label: 'background-bash 结构化行在场（收纳行 + 完成短语）' },
    ).then((m) => m).catch(onPollTimeout(null))
    ev.assert('A: background-bash 结构化行在场（收纳行 + 完成短语）', bgBashLive !== null, {
      channel: 'A', expected: '收纳行 >=1 且消息流含「后台命令已完成」', actual: bgBashLive ? JSON.stringify(bgBashLive) : '未出现（60s 超时）',
    })

    await switchAwayAndBack('bg-bash')
    const bgBashBack = await settledRowCount(ROW_SELECTOR.bgBash, '切回后 background-bash 行重新挂载')
    ev.assert('A: background-bash 结构化行切回后仍在且恰一份', bgBashBack === 1, {
      channel: 'A', expected: 1, actual: bgBashBack,
    })

    // ── 段 6：面 ③ dispatching 窗口点停止（notice{kind:turn-stopped}）────────
    // 发送与点停止放在同一次 evaluate：先点发送（乐观 pendingSend → 停止位经一次 Vue
    // flush 上场），随即点停止——避开两次 CDP 往返把动作拖过首个 assistant 实体。
    stage = 'face-stop'
    const since5 = protocol.events.length
    await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
    await page.keyboard.type('DS-PROMPT-5 这一轮会在 dispatching 窗口被停止，正文永远不该出现。', { delay: 15 })
    const stopDrive = await page.evaluate(async () => {
      const send = document.querySelector('[data-testid="composer-send-btn"]')
      if (!send) return 'no-send-btn'
      send.click()
      // 停止位在 submit reply 到达后才上场（useChat 的乐观 pendingSend 挂在 await submitSegments
      // 之后）——页内轮询即现即点，把「发送 → 点停止」的总时延压到最小（两次 CDP 往返会把
      // 动作拖过首个 assistant 实体，回合就有实体了，「回复尚未开始」行投影不出）。
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        const stop = document.querySelector('.stop-btn')
        if (stop) {
          stop.click()
          return 'clicked'
        }
        await new Promise((r) => setTimeout(r, 4))
      }
      return 'no-stop-btn'
    })
    ev.assert('A: dispatching 窗口停止动作已驱动（发送后同帧点停止）', stopDrive === 'clicked', {
      channel: 'A', expected: 'clicked', actual: stopDrive,
    })
    // 等回合收尾（aborted 终态）+ 提示行在场
    const end5 = await protocol.waitTurnEnd(sidA, { since: since5, timeoutMs: 120_000 })
    ev.assert('B: 停止面回合已收尾（aborted 终态帧到达）', end5.ok === true, {
      channel: 'B', expected: 'message.complete 到达', actual: `${end5.type} ${end5.payload?.stopReason ?? ''}`,
    })
    const stoppedLive = await pollUntil(
      async () => ((await countSystemNoticeText(page, STOPPED_NOTICE_TEXT)) >= 1 ? true : null),
      { timeoutMs: 60_000, intervalMs: 250, label: '「已停止：回复尚未开始」行在场' },
    ).then(() => true).catch(onPollTimeout(false))
    ev.assert('A: dispatching 窗口点停止的提示行在场（「已停止：回复尚未开始」）', stoppedLive, {
      channel: 'A', expected: '>=1 行', actual: `${await countSystemNoticeText(page, STOPPED_NOTICE_TEXT)} 行`,
    })
    const stoppedTurnTextBlocks = await page.evaluate((promptNeedle) => {
      const turns = Array.from(document.querySelectorAll('[data-testid^="turn-"]'))
      const turn = turns.find((t) => (t.textContent ?? '').includes(promptNeedle))
      if (!turn) return -1
      return turn.querySelectorAll('[data-testid="block-text"]').length
    }, 'DS-PROMPT-5')
    ev.assert('A: 被停止回合自身无 assistant 正文块（停止早于首个实体；提示行是 turn 外 static 项）', stoppedTurnTextBlocks === 0, {
      channel: 'A', expected: '0 个 block-text', actual: `${stoppedTurnTextBlocks} 个`,
    })
    const recStoppedLive = await sampleRecords()
    ev.assert('C: 停止提示记录在场（notice{kind:turn-stopped}）', recStoppedLive.stopped >= 1, {
      channel: 'C', expected: '>=1 条', actual: `${recStoppedLive.stopped} 条`,
    })

    // ── 段 7：面 ④ fork 成功反馈行（session.fork → forkNotice + notice{kind:fork}）──
    // 会话行按 session id 定位（activateSession），fork 标签含不含 A 的名字都不会误命中；标签仍
    // 沿用 dsr-fork，证据里一眼能认。
    stage = 'face-fork'
    const forked = await protocol.call('session.fork', { srcSessionId: sidA, label: 'dsr-fork' }, { timeoutMs: 120_000 })
    const forkNewSid = forked.session?.id
    ev.assert('B: session.fork 成功（reply session.created）', Boolean(forkNewSid), {
      channel: 'B', expected: 'session.id 非空', actual: JSON.stringify(forked.session ?? {}).slice(0, 200),
    })
    const forkLive = await pollUntil(
      async () => ((await countRow(page, ROW_SELECTOR.fork)) >= 1 ? true : null),
      { timeoutMs: 60_000, intervalMs: 250, label: 'fork 成功反馈行在场（fork-notice-view）' },
    ).then(() => true).catch(onPollTimeout(false))
    ev.assert('A: fork 成功反馈行在场（fork-notice-view）', forkLive, {
      channel: 'A', expected: '>=1 行', actual: `${await countRow(page, ROW_SELECTOR.fork)} 行`,
    })
    const recForkLive = await sampleRecords()
    ev.assert('C: fork 提示记录在场（notice{kind:fork}，源 session 日志）', recForkLive.fork >= 1, {
      channel: 'C', expected: '>=1 条', actual: `${recForkLive.fork} 条`,
    })

    // ── 段 8：WS 断连重连形态的切回（六类面全量在场时做断连重连）────────────
    stage = 'ws-sever'
    await clickSessionItem(sidB)
    await pollBody(page, (h) => !h.includes(MARKER_A), { timeoutMs: 30_000, label: '切到 B（断连前）' })
    // sever = 关已建立的服务端腿；页面切连接过渡屏（AppShell 卸载，对话 DOM 不可断言）
    severed = true
    const legsAtSever = [...activeServerLegs]
    for (const leg of legsAtSever) {
      await leg.close().catch(() => {})
    }
    activeServerLegs.clear()
    ev.step({ step: 'ws.severed', channel: 'C', exitCode: 0, stats: { legs: legsAtSever.length } })
    const severedScreen = await pollBody(page, (h) => h.includes('connecting-screen'), { timeoutMs: 30_000, label: '断连过渡屏' })
      .then(() => true).catch(onPollTimeout(false))
    ev.assert('A: 断连窗口页面切连接过渡屏（断连成立的用户可见面）', severedScreen, {
      channel: 'A', expected: 'connecting-screen', actual: `present=${severedScreen}`,
    })
    // 重连入口 = 产品 visibility 监听（合成 visibilitychange 驱动）；先清旗标放行新连接
    severed = false
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await pollBody(page, (h) => h.includes(MARKER_A) === false && h.includes('composer-box'), { timeoutMs: 90_000, label: '重连后 composer 回场（B 会话）' })
    // 重连后切回 A：六类面在「重连 + 切回」双重重同步后仍应各恰一份
    const logLenReconnect = readRuntimeLog(dataDir).length
    stage = 'reconnect-switch-back'
    await clickSessionItem(sidA)
    await pollBody(page, (h) => h.includes(MARKER_A), { timeoutMs: 60_000, label: '重连后切回 A' })
    await pollUntil(
      async () => (readRuntimeLog(dataDir).slice(logLenReconnect).includes('"reason":"switch-back"') ? true : null),
      { timeoutMs: 60_000, intervalMs: 200, label: '重连后切回的快照来自 runtime 日志' },
    ).then(() => true).catch(onPollTimeout(false))
    stage = 'reconnect-rows'
    const reconnectRows = await sampleRowsAcrossViewport()
    const rowsAfterReconnect = reconnectRows.merged
    ev.attach('rows-after-reconnect-top', JSON.stringify(reconnectRows.top))
    ev.attach('rows-after-reconnect-bottom', JSON.stringify(reconnectRows.bottom))
    ev.attach('rows-after-reconnect-viewport', JSON.stringify(reconnectRows.scroll))
    const reconnectHistory = await protocol.call('session.history', { sessionId: sidA, reason: 'reconnect' }, { timeoutMs: 60_000 })
    ev.attach('reconnect-history-shape', JSON.stringify((reconnectHistory.messages ?? []).map((message) => ({
      id: message.id,
      role: message.role,
      ordinal: message.ordinal,
      content: typeof message.content === 'string' ? message.content.slice(0, 80) : JSON.stringify(message.content).slice(0, 80),
      hasBashExecution: message.bashExecution !== undefined,
      fileChanges: message.fileChanges?.length ?? 0,
    })), null, 2))
    ev.assert('A: WS 断连重连 + 切回后 bash 执行行仍恰一份', rowsAfterReconnect.bash === 1, { channel: 'A', expected: 1, actual: rowsAfterReconnect.bash })
    ev.assert('A: WS 断连重连 + 切回后停止提示行仍恰一份', rowsAfterReconnect.stopped === 1, { channel: 'A', expected: 1, actual: rowsAfterReconnect.stopped })
    ev.assert('A: WS 断连重连 + 切回后变更集卡仍恰一份', rowsAfterReconnect.changeset === 1, { channel: 'A', expected: 1, actual: rowsAfterReconnect.changeset })
    ev.assert('A: WS 断连重连 + 切回后 background-bash 行仍恰一份', rowsAfterReconnect.bgBash === 1, { channel: 'A', expected: 1, actual: rowsAfterReconnect.bgBash })
    ev.assert('A: WS 断连重连 + 切回后 fork 反馈行仍恰一份', rowsAfterReconnect.fork === 1, { channel: 'A', expected: 1, actual: rowsAfterReconnect.fork })
    const recAfterReconnect = await sampleRecords()
    ev.assert('C: WS 断连重连后 notice 记录条数与 skill 锚点不变（skill/stopped/fork 都不增不减，afterOrdinal 不重定位）',
      recAfterReconnect.skill === recSkillChipBack.skill
      && recAfterReconnect.stopped === recStoppedLive.stopped
      && recAfterReconnect.fork === recForkLive.fork
      && JSON.stringify(recAfterReconnect.skillAfterOrdinals) === JSON.stringify(recSkillChipBack.skillAfterOrdinals), {
        channel: 'C',
        expected: `skill=${recSkillChipBack.skill} stopped=${recStoppedLive.stopped} fork=${recForkLive.fork} afterOrdinals=${JSON.stringify(recSkillChipBack.skillAfterOrdinals)}`,
        actual: `skill=${recAfterReconnect.skill} stopped=${recAfterReconnect.stopped} fork=${recAfterReconnect.fork} afterOrdinals=${JSON.stringify(recAfterReconnect.skillAfterOrdinals)}`,
      })
    const skillFaceReconnect = await sampleSkillInlineAcrossViewport()
    const skillInlineReconnect = skillFaceReconnect.rows
    ev.attach('skill-face-reconnect', JSON.stringify(await sampleSkillFace()))
    ev.assert('A: WS 重连后两条 skill 提示 DOM 仍各恰一条', skillInlineReconnect === 2, {
      channel: 'A', expected: 2, actual: skillInlineReconnect,
    })
    ev.attach('rows-after-reconnect', JSON.stringify(rowsAfterReconnect))

    // ── 段 9：回合全部结束后重开 session（runtime 不重启）仍一致 ─────────────
    await switchAwayAndBack('reopen')
    stage = 'reopen-rows'
    const reopenRows = await sampleRowsAcrossViewport()
    const rowsReopen = reopenRows.merged
    ev.attach('rows-reopen-top', JSON.stringify(reopenRows.top))
    ev.attach('rows-reopen-bottom', JSON.stringify(reopenRows.bottom))
    ev.attach('rows-reopen-viewport', JSON.stringify(reopenRows.scroll))
    ev.assert('A: 重开 session 后 bash 执行行仍恰一份', rowsReopen.bash === 1, { channel: 'A', expected: 1, actual: rowsReopen.bash })
    ev.assert('A: 重开 session 后停止提示行仍恰一份', rowsReopen.stopped === 1, { channel: 'A', expected: 1, actual: rowsReopen.stopped })
    ev.assert('A: 重开 session 后变更集卡仍恰一份', rowsReopen.changeset === 1, { channel: 'A', expected: 1, actual: rowsReopen.changeset })
    ev.assert('A: 重开 session 后 background-bash 行仍恰一份', rowsReopen.bgBash === 1, { channel: 'A', expected: 1, actual: rowsReopen.bgBash })
    ev.assert('A: 重开 session 后 fork 反馈行仍恰一份', rowsReopen.fork === 1, { channel: 'A', expected: 1, actual: rowsReopen.fork })
    const recReopen = await sampleRecords()
    ev.assert('C: 重开 session 后 notice 记录条数与 skill 锚点不变（skill/stopped/fork；afterOrdinal 不重定位）',
      recReopen.skill === recSkillChipBack.skill
      && recReopen.stopped === recStoppedLive.stopped
      && recReopen.fork === recForkLive.fork
      && JSON.stringify(recReopen.skillAfterOrdinals) === JSON.stringify(recSkillChipBack.skillAfterOrdinals), {
        channel: 'C',
        expected: `skill=${recSkillChipBack.skill} stopped=${recStoppedLive.stopped} fork=${recForkLive.fork} afterOrdinals=${JSON.stringify(recSkillChipBack.skillAfterOrdinals)}`,
        actual: `skill=${recReopen.skill} stopped=${recReopen.stopped} fork=${recReopen.fork} afterOrdinals=${JSON.stringify(recReopen.skillAfterOrdinals)}`,
      })
    ev.attach('rows-reopen', JSON.stringify(rowsReopen))

    await ui.screenshot('r3-final')
    log('DISPLAY_SURFACE_RESYNC_OK')
    log('SKILL_NOTICE_DOM_OK')

    return { uncovered: [], gotchas }
  } catch (e) {
    // 页面被整页重载 / 渲染进程崩溃打断：先归类落证（runner 据此决定是否重跑一次），再照常抛出。
    notePageInterruption({ ev, dataDir, error: e, navigations, stage })
    try {
      const html = await page.evaluate(() => document.body.innerHTML.slice(-4000))
      ev.attach('failure-dom-tail', html)
    } catch {
      /* 页面不可用 */
    }
    try {
      ev.attach('failure-runtime-log-tail', readRuntimeLog(dataDir).slice(-8000))
    } catch {
      /* 日志不可用 */
    }
    throw e
  }
}
