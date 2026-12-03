/**
 * chat-log-switch-back —— 真机 T1（docs/chat-log/acceptance.md T1 行）。
 *
 * 场景：faux 实例低速流式（TAIJI_FAUX_TPS 固定）长回合生成中切到另一 session 再切回；
 * 断言对话流不重复、轮头 outputTokens = 各 step 之和（非 2 倍）、在飞消息仍在且流继续；
 * 回合结束后重开 session 对话流一致（live ≡ reload）；runtime 日志侧证明快照来自 pi
 * 会话文件（切回期间无 get_entries、快照 watermark 等于文件行号减一、有 reason=switch-back
 * 的重同步诊断记录）。覆盖面含 bash 执行行与 skill 注入提示行。
 *
 * 断言口径（宿主裁决 2026-11-29，docs/chat-log/t1-rootcause.md §4 F1/F2/F3）：
 * - F1 折叠形态按**折叠态 + 展开态两步**立：折叠是现行产品形态（chat-turn-fold-redesign
 *   2026-11-08 裁决，不得回退）→ 回合落成后只断末位正文；过程卡与中间正文的计数断言放
 *   展开态，展开态由剧本自己点开产品折叠开关（TurnMeta chevron）。
 * - F2 哨兵收集根 = `[data-testid="message-stream"]`：TurnRail 的 agent 摘要（第一条非空
 *   assistant 正文）与 bash 块的 command/output 是合法产品表面，按 body 全文收集会把它们
 *   算成消息重复；bash 行按容器级（`turn-inline-bash`）计。
 * - F3 skill 覆盖面改用**失效 skill**（不存在的 name → `skill_missing` 降级分支）：成功注入
 *   按 D8 契约静默不产提示行，成功面没有可断言的 DOM 行。
 *
 * 退出标记（acceptance 预期列）：SWITCH_BACK_NO_DUPLICATE / SNAPSHOT_FROM_FILE / ALIAS_STABLE。
 *
 * 装配与形态依据：
 * - faux 通道（SKILL.md §1.1）：`meta.faux` 声明式响应脚本 + tps 流控；
 * - 会话切换走真实用户路径（侧栏 `.session-item` 点击），不经内部 setter；
 * - runtime 日志取证 = <dataDir>/logs/runtime-*.log（console.info tee 落盘，logger.ts
 *   monkey-patch）；`[rpc] send: type=get_entries` 是 pi 侧 entry 拉取的唯一可观测标记。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { pollUntil, readRuntimeLog } from './lib-conn-datasync.mjs'
import { activateSession, notePageInterruption, onPollTimeout, watchPageNavigations } from './lib-chat-log-ui.mjs'

/** 脚本步数（faux responses 长度）= 过程卡（聚合段）计数的期望值。 */
const STEP_COUNT = 5

/** assistant 正文哨兵（每步一个，切回后各出现恰好一次）。 */
const TEXT_SENTINELS = ['SWB-TEXT-1', 'SWB-TEXT-2', 'SWB-TEXT-3', 'SWB-TEXT-4', 'SWB-FINAL']

/** composer bash 执行行哨兵（bash 执行面的覆盖）。 */
const BASH_SENTINEL = 'SWB-BASH-LINE-OK'

/**
 * 失效 skill 名（F3）：刻意取不存在的 name 走 `skill_missing` 降级分支——成功注入按 D8
 * 契约静默（不产 notice、无 DOM 行），成功面没有可断言的提示行。保留 `chat-log-probe`
 * 前缀约定便于在证据里辨认本剧本的覆盖面。
 */
const MISSING_SKILL_NAME = 'chat-log-probe-missing'

export const meta = {
  id: 'chat-log-switch-back',
  priority: 'P0',
  title: 'T1：回合生成中切走再切回——对话流零重复 + 快照来自 runtime 日志',
  covers: ['chat.send', 'chat.stream', 'session.switch', 'session.history', 'render.tool-call', 'evidence.logs'],
  requires: ['faux'],
  estimateSec: 360,
  // 页面被整页重载 / 导航打断时由 runner 原样重跑一次（渲染进程崩溃不重试，见 lib-chat-log-ui
  // notePageInterruption）：这类中断不是被测行为的断言结果。
  retryOnPageInterruption: true,
  faux: {
    // 低速流式：把「长回合生成中」的窗口稳定拉开，切走/切回动作可可靠落在窗口内
    tps: 6,
    responses: [
      {
        thinking: 'SWB-THINK-1 先看目录结构与入口文件，确认模块边界再动手。',
        text: 'SWB-TEXT-1 开场结论：先读目录与入口文件，确认聚合块的段边界由正文切分决定，这一步故意写长一点把流式窗口拉开。',
        toolCalls: [{ name: 'ls', args: { path: '.' } }],
        stopReason: 'toolUse',
      },
      {
        thinking: 'SWB-THINK-2 读取 package.json 确认依赖与脚本。',
        text: 'SWB-TEXT-2 第二段：依赖与脚本已确认，继续读规范文档。',
        toolCalls: [{ name: 'read', args: { path: 'package.json' } }],
        stopReason: 'toolUse',
      },
      {
        thinking: 'SWB-THINK-3 执行一条 bash 确认执行面。',
        text: 'SWB-TEXT-3 第三段：执行面确认完毕，进入检索步骤。',
        toolCalls: [{ name: 'bash', args: { command: 'echo SWB-TOOL-BASH-OK' } }],
        stopReason: 'toolUse',
      },
      {
        thinking: 'SWB-THINK-4 检索关键符号确认写点。',
        text: 'SWB-TEXT-4 第四段：写点已定位，准备收尾。',
        toolCalls: [{ name: 'grep', args: { pattern: '"name"', path: 'package.json' } }],
        stopReason: 'toolUse',
      },
      { text: 'SWB-FINAL 收尾结论：切回后对话流应恰好一份，过程卡计数等于脚本步数。', stopReason: 'stop' },
    ],
  },
  provable: [
    '折叠态（回合落成后）：消息流只显末位正文且各一次（现行折叠形态，不得回退）',
    '展开态（剧本点开末位回合）：5 个正文各一次、过程卡（agg-summary-row）计数 = 脚本步数、哨兵序 = 脚本序',
    '轮头已生成 tokens = 日志侧各 assistant usage.outputTokens 之和（非 2 倍）',
    '切回瞬间在飞消息仍在且正文继续增长（流未重启）',
    '回合结束后切走再切回，对话流哨兵序与 session.history 快照一致（live ≡ reload）',
    '切回期间 get_entries 仅限 leafId 核对（D-08 异步段，≤ reply 数）、快照 watermark 等于文件行号减一、pathVersion.n 不变、有 reason=switch-back 重同步诊断记录',
    'bash 执行行切回后仍在且容器级计数 = 1（command/output 双元素不计为两份）',
    '失效 skill 注入提示在场（skill_missing 降级分支 → notice{kind:skill} 记录，成功注入按 D8 静默零记录）',
    '失效 skill 注入的 notice{kind:skill} 记录切回后仍在且恰一条（不重复）',
  ],
  notProvable: [
    '「切回期间无会话文件读取」的文件系统级证明（无文件读审计点）：本剧本以「get_entries 仅限 leafId 核对（D-08 异步段，不承载快照正文）+ 快照 watermark 与文件行号对拍 + pathVersion/leafEntryId 诊断字段」反证快照来自文件，不做 strace 级取证',
    'skill 成功注入的提示行（D8 契约：成功静默，runtime 不产 notice）：本剧本覆盖面改用失效 skill，成功面无 DOM 行可断',
    'skill 注入提示的 DOM 面（toast / skill-notice-inline 内联行）：含 `<taiji-skill/>` 的文本按 skill-input-marker-pollution 裁决不走投递标记（session-delivery-registry isUnmarkedEntry → SKILL_MARKER_OPEN_RE），publishSkillNotices 从发送文本提取不到 clientUuid → 无内联锚；本剧本的 skill 覆盖面断在 runtime notice{kind:skill} 记录上（api.md 对账表 SkillNoticeInline 行归类「记录（新）」），toast 是 8s 瞬态面不立断言（会为等它吃掉流式窗口）',
    'turn 展开态跨快照保持（回合稳定键随首条消息身份重算）：展开态由剧本在每次断言前重新点开，不把「展开态自己记住」当契约',
  ],
}

/**
 * 消息流投影根（F2 断言口径）：哨兵收集与正文计数只认 message-stream（选择器字面见各
 * evaluate 内——page.evaluate 在浏览器上下文求值，不吃外层常量）。
 *
 * 排除的合法产品表面（按 body 全文收集会把它们算成消息重复）：TurnRail 浮层的 agent
 * 摘要（summarize-turn 取第一条非空 assistant 正文，常驻 DOM）、侧栏悬浮卡。
 */

/** 元素直接文本子节点包含 needle 的次数（正文在消息流出现次数的 DOM 判据）。 */
async function countOwnText(page, needle) {
  return page.evaluate((n) => {
    const root = document.querySelector('[data-testid="message-stream"]')
    if (root === null) return -1
    let count = 0
    for (const el of Array.from(root.querySelectorAll('*'))) {
      const own = Array.from(el.childNodes)
        .filter((c) => c.nodeType === Node.TEXT_NODE)
        .map((c) => c.textContent ?? '')
        .join('')
      if (own.includes(n)) count += 1
    }
    return count
  }, needle)
}

/** 消息流内文档序收集命中的哨兵（live ≡ reload 的序列判据）。 */
async function orderedSentinels(page, needles) {
  return page.evaluate((list) => {
    const root = document.querySelector('[data-testid="message-stream"]')
    if (root === null) return []
    const out = []
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      const t = node.textContent ?? ''
      for (const n of list) if (t.includes(n)) out.push(n)
    }
    return out
  }, needles)
}

/**
 * bash 执行行计数（F2 断言口径）：按容器级计——一个 bash 行的 command `<span>` 与 output
 * `<pre>` 是两个都含哨兵的元素，「含哨兵的元素数」会把同一行算成两份。容器 testid
 * （turn-inline-bash）一行一个。
 */
async function countBashRows(page, needle) {
  return page.evaluate((n) => {
    const rows = Array.from(document.querySelectorAll('[data-testid="turn-inline-bash"]'))
    return {
      rows: rows.length,
      withSentinel: rows.filter((r) => (r.textContent ?? '').includes(n)).length,
    }
  }, needle)
}

/** 消息流内命中的哨兵集合（展开态就绪判据：markdown 渲染异步，块挂载≠正文可达）。 */
async function streamSentinelHits(page, needles) {
  return page.evaluate((list) => {
    const root = document.querySelector('[data-testid="message-stream"]')
    if (root === null) return []
    const out = new Set()
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      const t = node.textContent ?? ''
      for (const n of list) if (t.includes(n)) out.add(n)
    }
    return [...out]
  }, needles)
}

/**
 * 剧本自己点开末位回合的展开入口（TurnMeta chevron 按钮 = 产品既有折叠开关，不用受控入口）。
 * 折叠是现行产品形态（chat-turn-fold-redesign 2026-11-08 裁决）；回合稳定键随首条消息身份
 * 重算（快照整体替换后 user 消息换文件侧身份），每次切回后需重新探测再点。
 *
 * 就绪判据 = 全部正文哨兵在消息流可达（不是 agg-summary-row 在场）：MarkdownRenderer 的
 * markdown 渲染是异步的（shiki 高亮初始化），块挂载后正文要晚一个微任务批次才进 DOM——
 * 只看聚合行会在「行已在、正文未到」的窗口读到空计数。
 */
async function expandLastTurn(page, needles) {
  const ready = async () => (await streamSentinelHits(page, needles)).length === needles.length
  if (await ready()) return
  const toggle = page.locator('button.turn-meta').last()
  await toggle.waitFor({ state: 'visible', timeoutMs: 20_000 })
  await toggle.click({ timeoutMs: 20_000 })
  await pollUntil(async () => (await ready() ? true : null), {
    timeoutMs: 60_000,
    intervalMs: 250,
    label: '末位回合展开且全部正文块在场',
  })
}

/** body innerHTML 条件轮询（同 p1-disconnect-selfheal 口径）。 */
async function pollBody(page, predicate, { timeoutMs = 90_000, intervalMs = 250, label = 'condition' } = {}) {
  return pollUntil(
    async () => {
      const html = await page.evaluate(() => document.body.innerHTML)
      return predicate(html) ? html : null
    },
    { timeoutMs, intervalMs, label },
  )
}

export async function run(ctx) {
  const { protocol, ev, log, instance, dataDir } = ctx
  const gotchas = [
    'faux 每 assistant 轮消费一个 step；stopReason toolUse 执行工具后开下一轮，stop 终止回合',
    '折叠态（现行产品形态）只显末位正文：过程卡与中间正文的计数断言必须在展开态立，展开态由剧本点开 TurnMeta chevron',
    '哨兵收集根 = message-stream：TurnRail 的 agent 摘要（第一条非空 assistant 正文）是合法产品表面，按 body 收会把摘要算成消息重复',
    'bash 行按容器（turn-inline-bash）计：command 与 output 是同一行的两个元素，按含哨兵元素数计会翻倍',
    'skill 覆盖面用失效 skill（chat-log-probe-missing）：成功注入按 D8 静默不产提示；含 <taiji-skill/> 的文本不走投递标记 → 提示行只有 toast + notice 记录，没有内联行',
    '切换走侧栏会话行点击（按 session id 定位）；默认项目区默认收起，目标行不在场时先展开（lib-chat-log-ui activateSession）',
  ]
  const ui = ctx.ui
  const page = await instance.page()
  // 主框架导航 / 渲染进程崩溃事件的时间线：剧本中途被整页重载打断时，它是归因的主证据。
  const navigations = watchPageNavigations(page)
  /** 当前段名（中断取证用：scenario.interruption 步骤记下被打断的是哪一段）。 */
  let stage = 'session.create'
  /** 切换到指定会话（真实用户路径；行被折叠时先展开所在区）。 */
  const switchTo = async (sid) => activateSession(ui, page, { sid })

  // ── 段 0：临时 cwd（skill 覆盖面用失效 skill，不落项目级 skill 目录）────────
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-swb-'))
  log(`临时 cwd=${cwd}（无 .taiji/skills：skill 覆盖面走失效分支 ${MISSING_SKILL_NAME}）`)

  try {
    // ── 段 1：建两个会话（A = 被测，B = 切走目标）──────────────────────
    const createdA = await protocol.call('session.create', { cwd, label: 'chatlog-A' }, { timeoutMs: 120_000 })
    const sidA = createdA.session?.id
    const createdB = await protocol.call('session.create', { cwd, label: 'chatlog-B' }, { timeoutMs: 120_000 })
    const sidB = createdB.session?.id
    if (!sidA || !sidB) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sidA)
    await protocol.subscribe(sidB)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sidA, sidB, cwd } })

    // 激活 A。就绪事实 = 目标会话行可见（按 session id 定位），行不在场时先展开默认项目区：
    // 「有任意 .session-item 可见」只在项目表加载在途的降级形态里成立，不能拿来判就绪
    // （见 lib-chat-log-ui activateSession 注；历次通过轮都是首探超时 10s 后才走展开分支）。
    stage = 'activate.A'
    const activation = await switchTo(sidA)
    ev.step({ step: 'ui.activate.A', channel: 'A', exitCode: 0, stats: { sidA, via: activation.via } })

    // ── 段 2：composer 发送（真实用户路径）→ 等流式启动 ──────────────────
    // 走 composer 而非协议直发：skill 注入提示行的内联锚点是 renderer 的乐观气泡 id
    // （`u-<clientUuid>`，notice.clientUuid 同源），协议直发不建乐观气泡 → 提示行只有 toast
    // 没有内联行，覆盖面断不到 DOM。chat-log 机制（投递 / 记录 / 快照）两条路径同构。
    const since = protocol.events.length
    await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
    await page.keyboard.type(
      `SWB-PROMPT 开始切回验收 <taiji-skill name="${MISSING_SKILL_NAME}"/> 请按步骤推进。`,
      { delay: 15 },
    )
    await ui.click('testid=composer-send-btn', { timeoutMs: 20_000 })
    // 分级定位：先用户气泡（投递记录投影）→ 再 assistant 正文（流式记录投影）
    const userBubble = await pollBody(page, (h) => h.includes('SWB-PROMPT'), { timeoutMs: 60_000, label: '用户气泡在场' })
      .then(() => true)
      .catch(onPollTimeout(false))
    ev.assert('A: 用户气泡在场（投递记录投影）', userBubble, {
      channel: 'A', expected: 'SWB-PROMPT 在 DOM', actual: `hit=${userBubble}`,
    })

    await pollBody(page, (h) => h.includes('SWB-TEXT-1'), { timeoutMs: 120_000, label: '首段正文流式启动' })
    ev.step({ step: 'chat.stream.started', channel: 'A', exitCode: 0, stats: { sidA } })

    // ── 段 3：生成中切到 B（切走）──────────────────────────────────────
    stage = 'switch-away:B'
    await switchTo(sidB)
    await pollBody(page, (h) => !h.includes('SWB-TEXT-1'), { timeoutMs: 30_000, label: '面板切到 B（A 的正文不在场）' })
    // 确认 A 的回合仍在生成（协议侧无终态帧）
    const turnEnded = protocol.events.slice(since).some((e) => e.type === 'message.complete' || e.type === 'message.error')
    ev.assert('A: 切走期间回合仍在生成（无终态帧）', turnEnded === false, {
      channel: 'A', expected: '切走窗口内无 message.complete/error', actual: `turnEnded=${turnEnded}`,
    })

    // ── 段 4：切回（窗口起点 = 点击前的 runtime 日志长度）────────────────
    const logLenBeforeSwitchBack = readRuntimeLog(dataDir).length
    let sessionFile = createdA.session?.sessionFile
    if (typeof sessionFile !== 'string') {
      const listed = await protocol.call('session.list', {}, { timeoutMs: 60_000 })
      sessionFile = (listed.groups ?? []).flatMap((group) => group.sessions ?? []).find((item) => item.id === sidA)?.sessionFile
    }
    if (typeof sessionFile !== 'string' || !fs.existsSync(sessionFile)) {
      throw new Error(`session.create 未返回可读 sessionFile，无法对拍文件行号：${String(sessionFile)}`)
    }
    const fileLineCount = () => fs.readFileSync(sessionFile, 'utf8').split('\n').filter((line) => line.trim() !== '').length
    const beforeSwitchHistory = await protocol.call('session.history', { sessionId: sidA, reason: 'switch-back' }, { timeoutMs: 60_000 })
    stage = 'switch-back:A'
    await switchTo(sidA)
    await pollBody(page, (h) => h.includes('SWB-TEXT-1'), { timeoutMs: 60_000, label: '切回后 A 的正文回场' })
    const afterSwitchHistory = await protocol.call('session.history', { sessionId: sidA, reason: 'switch-back' }, { timeoutMs: 60_000 })
    const linesAtSnapshot = fileLineCount()
    ev.assert('C: 切回快照 watermark = 文件行数 - 1', Number(afterSwitchHistory.watermark) === linesAtSnapshot - 1, {
      channel: 'C', expected: linesAtSnapshot - 1, actual: `${afterSwitchHistory.watermark}（文件行数=${linesAtSnapshot}）`,
    })
    ev.assert('C: 切回前后 pathVersion.n 不变', afterSwitchHistory.pathVersion?.n === beforeSwitchHistory.pathVersion?.n, {
      channel: 'C', expected: beforeSwitchHistory.pathVersion?.n, actual: afterSwitchHistory.pathVersion?.n,
    })
    ev.assert('C: 切回快照 inflight.state = known-present', afterSwitchHistory.inflight?.state === 'known-present', {
      channel: 'C', expected: 'known-present', actual: afterSwitchHistory.inflight?.state,
    })
    const idsBefore = (beforeSwitchHistory.messages ?? []).map((message) => message.id)
    const idsAfter = (afterSwitchHistory.messages ?? []).map((message) => message.id)
    ev.assert('C: 切回前后消息 id 列表一致（键别名稳定）', JSON.stringify(idsAfter) === JSON.stringify(idsBefore), {
      channel: 'C', expected: `${idsBefore.length} 个稳定 id`, actual: `${idsAfter.length} 个 id`,
    })
    ev.step({ step: 'ui.switch.back', channel: 'A', exitCode: 0, stats: { logLenBeforeSwitchBack } })
    stage = 'switch-back-window-evidence'

    // 在飞消息仍在：切回瞬间应能看到流式中的正文（活动条 / 进行中标记）
    const liveAfterBack = await pollBody(
      page,
      (h) => h.includes('SWB-TEXT-1') && (h.includes('activity-strip') || h.includes('（进行中）')),
      { timeoutMs: 30_000, label: '切回后仍在生成中（活动条/进行中标记）' },
    ).then(() => true).catch(onPollTimeout(false))
    ev.assert('A: 切回后回合仍在生成中（活动条或「（进行中）」在场）', liveAfterBack, {
      channel: 'A', expected: '流式进行中的 DOM 信号', actual: `hit=${liveAfterBack}`,
    })

    // 流继续：在飞正文长度增长（同一消息继续接收 delta，不是重启）
    const textLenOf = async () =>
      page.evaluate(() => {
        const root = document.querySelector('[data-testid="message-stream"]')
        if (root === null) return 0
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
        let node
        let total = 0
        while ((node = walker.nextNode())) {
          const t = node.textContent ?? ''
          if (t.includes('SWB-TEXT-1')) total += t.length
        }
        return total
      })
    const lenAtBack = await textLenOf()
    const grew = await pollUntil(
      async () => ((await textLenOf()) > lenAtBack ? true : null),
      { timeoutMs: 60_000, intervalMs: 250, label: '在飞正文继续增长' },
    ).then(() => true).catch(onPollTimeout(false))
    ev.assert('A: 在飞消息仍在且流继续（切回后正文长度增长）', grew, {
      channel: 'A', expected: `> ${lenAtBack}`, actual: grew ? 'grew' : 'no growth',
    })

    // ── 段 5：切回窗口的 runtime 日志取证（SNAPSHOT_FROM_FILE）────────────
    // [chat-log filelog D-08] 快照装配两段式：同步段（快照本体）恒从文件切；异步段对活跃
    // session 做一次 leafId 核对（get_entries，序列化量与窗口无关）——该核对是设计既定
    // 调用，不承载快照正文。断言改为「get_entries 调用数 ≤ 快照/订阅 reply 数（每次 reply
    // 至多一次 leafId 核对）」，快照来自文件的证据由 watermark 对拍与诊断字段承担。
    const windowLog = readRuntimeLog(dataDir).slice(logLenBeforeSwitchBack)
    const getEntriesInWindow = [...windowLog.matchAll(/\[rpc\] send: type=get_entries/g)].length
    const resyncLines = [...windowLog.matchAll(/\[chat-log\] resync session\.history \{[\s\S]*?\n/g)].map((m) => m[0])
    const subscribeResyncLines = [...windowLog.matchAll(/\[chat-log\] resync session\.subscribe \{[\s\S]*?\n/g)].map((m) => m[0])
    const historyLines = resyncLines.length
    const switchBackLine = resyncLines.find((l) => /(?:"reason"|reason):\s*"switch-back"/.test(l))
    const leafVerifyBudget = resyncLines.length + subscribeResyncLines.length
    ev.assert('C: 切回期间 get_entries 仅限 leafId 核对（≤ 快照/订阅 reply 数；快照正文不拉 pi entry 树）', getEntriesInWindow <= leafVerifyBudget, {
      channel: 'C', expected: `<= ${leafVerifyBudget}`, actual: getEntriesInWindow,
    })
    ev.assert('C: 切回的重同步诊断记录带 reason=switch-back', Boolean(switchBackLine), {
      channel: 'C',
      expected: "[chat-log] resync session.history { reason: 'switch-back', ... }",
      actual: switchBackLine ? switchBackLine.split('\n')[0] : `窗口内 ${historyLines} 条 history 诊断记录`,
    })
    ev.assert('C: 切回诊断记录带 watermark/pathVersion/leafEntryId', Boolean(switchBackLine)
      && /(?:"watermark"|watermark):/.test(switchBackLine)
      && /(?:"pathVersion"|pathVersion):/.test(switchBackLine)
      && /(?:"leafEntryId"|leafEntryId):/.test(switchBackLine), {
      channel: 'C',
      expected: 'watermark + pathVersion + leafEntryId',
      actual: switchBackLine ? switchBackLine.split('\n')[0] : '(无 switch-back 诊断)',
    })
    ev.assert('C: 协议连接无 message.epoch 帧', protocol.events.slice(since).every((event) => event.type !== 'message.epoch'), {
      channel: 'C', expected: 0, actual: protocol.events.slice(since).filter((event) => event.type === 'message.epoch').length,
    })
    ev.attach('switch-back-window-log', windowLog.split('\n').filter((l) => /chat-log|rpc\] send/.test(l)).join('\n'))

    // logDump 侧第二证据：确认序列覆盖文件行且 ordinal 唯一。
    const dump = await protocol.call('session.logDump', { sessionId: sidA }, { timeoutMs: 60_000 })
    const dumpConfirms = Array.isArray(dump.confirms) ? dump.confirms : []
    const confirmOrdinals = dumpConfirms.map((entry) => entry.ordinal)
    const fileOrdinals = new Set(Array.from({ length: fileLineCount() }, (_, index) => index))
    ev.assert('C: session.logDump 确认序号唯一且 ⊆ 文件行号', confirmOrdinals.length === new Set(confirmOrdinals).size
      && confirmOrdinals.every((ordinal) => fileOrdinals.has(ordinal)), {
      channel: 'C', expected: '唯一序号且均为文件行号', actual: `confirms=${confirmOrdinals.length} unique=${new Set(confirmOrdinals).size}`,
    })

    // ── 段 6：等回合结束 ───────────────────────────────────────────────
    stage = 'turn-end'
    const end = await protocol.waitTurnEnd(sidA, { since, timeoutMs: 240_000 })
    ev.assert('A: 回合正常落成（message.complete 非 error）', end.ok === true, {
      channel: 'A', expected: 'message.complete', actual: `${end.type} ${JSON.stringify(end.payload?.stopReason ?? '')}`,
    })

    // ── 段 6.5：失效 skill 注入提示「在场」（notice 记录侧）──────────────
    // F3 覆盖面：name 不存在 → skill-injector 走 skill_missing 失效分支 → runtime 产
    // notice{kind:'skill'} 记录（成功注入按 D8 静默、零记录——这正是覆盖面改用失效 skill
    // 的理由）。断言点放在回合落成后：notice 在 prompt 受理后发布，此刻必已在日志里，
    // 且不占流式窗口（切走必须赶在首段正文写完前，见段 3）。
    const noticeBodyOf = (record) => record?.payload ?? record ?? {}
    const skillNoticeRecordsOf = (dump) => {
      const records = [
        ...(Array.isArray(dump?.notices) ? dump.notices : []),
        ...(Array.isArray(dump?.records) ? dump.records : []),
      ]
      const matched = records.filter((record) =>
        record?.kind === 'skill' || (record?.kind === 'notice' && noticeBodyOf(record).kind === 'skill'),
      )
      const byKey = new Map()
      for (const record of matched) {
        const key = record?.key ?? noticeBodyOf(record).key
        if (typeof key === 'string' && key !== '') byKey.set(key, record)
        else byKey.set(Symbol(), record)
      }
      return [...byKey.values()]
    }
    const earlyDump = await protocol.call('session.logDump', { sessionId: sidA }, { timeoutMs: 60_000 })
    const earlySkillNotices = skillNoticeRecordsOf(earlyDump)
    const earlySkillDetails = noticeBodyOf(earlySkillNotices[0]).details
    ev.assert(`A: 失效 skill 注入提示在场（${MISSING_SKILL_NAME} → skill_missing 降级分支，notice{kind:skill} 记录）`, earlySkillNotices.length === 1 && earlySkillDetails?.reason === 'skill_missing' && (earlySkillDetails?.skills ?? []).includes(MISSING_SKILL_NAME), {
      channel: 'A',
      expected: `1 条 notice{skill}，reason=skill_missing，skills 含 ${MISSING_SKILL_NAME}`,
      actual: `${earlySkillNotices.length} 条${earlySkillNotices[0] ? `（reason=${earlySkillDetails?.reason}）` : ''}`,
    })

    // ── 段 7：落成态断言（折叠态 = 现行产品形态）+ 轮头 tokens ─────────────
    stage = 'settled-state'
    // F1 第一步：折叠态。chat-turn-fold-redesign（2026-11-08 裁决）后非工作回合的 trace 区
    // 只渲染末位正文块，中间正文与聚合段不产出渲染单元——折叠是现行形态，不得回退。
    const lastSentinel = TEXT_SENTINELS[TEXT_SENTINELS.length - 1]
    for (const s of TEXT_SENTINELS) {
      const n = await countOwnText(page, s)
      const expected = s === lastSentinel ? 1 : 0
      ev.assert(`A: 折叠态正文 ${s} 在消息流出现次数 = ${expected}`, n === expected, {
        channel: 'A', expected, actual: n,
      })
    }
    const foldedSummaryRows = await page.locator('[data-testid="agg-summary-row"]').count()
    ev.assert('A: 折叠态过程卡不渲染（agg-summary-row = 0，聚合段收进折叠）', foldedSummaryRows === 0, {
      channel: 'A', expected: 0, actual: foldedSummaryRows,
    })

    // 轮头 tokens = 快照侧各 assistant usage.outputTokens 之和（独立事实源 = session.history
    // 的 runtime 侧折叠；渲染侧若重复计数会翻倍）
    const historyForTokens = await protocol.call('session.history', { sessionId: sidA }, { timeoutMs: 60_000 })
    const expectedTokens = (historyForTokens.messages ?? []).reduce((sum, m) => {
      if (m.role !== 'assistant') return sum
      const out = m.usage?.outputTokens
      return sum + (typeof out === 'number' ? out : 0)
    }, 0)
    const tokensText = await page.locator('[data-testid="turn-meta-tokens"]').first().innerText().catch(() => '')
    const shownTokens = Number((tokensText.replace(/[^\d]/g, '') || '0'))
    ev.assert('A: 轮头 outputTokens = 各 step 之和（非 2 倍）', expectedTokens > 0 && shownTokens === expectedTokens, {
      channel: 'A',
      expected: expectedTokens,
      actual: `${shownTokens}（DOM 原文 "${tokensText.trim()}"）`,
    })

    // ── 段 7b：展开态断言（F1 第二步：剧本自己点开末位回合展开入口）─────────
    await expandLastTurn(page, TEXT_SENTINELS)
    for (const s of TEXT_SENTINELS) {
      const n = await countOwnText(page, s)
      ev.assert(`A: 展开态正文 ${s} 在消息流出现次数 = 1`, n === 1, { channel: 'A', expected: 1, actual: n })
    }
    const summaryRows = await page.locator('[data-testid="agg-summary-row"]').count()
    ev.assert('A: 展开态过程卡计数 = 脚本步数', summaryRows === STEP_COUNT, {
      channel: 'A', expected: STEP_COUNT, actual: summaryRows,
    })
    const expandedOrder = await orderedSentinels(page, TEXT_SENTINELS)
    ev.assert('A: 展开态哨兵序 = 脚本序', JSON.stringify(expandedOrder) === JSON.stringify(TEXT_SENTINELS), {
      channel: 'A',
      expected: TEXT_SENTINELS.join(' → '),
      actual: expandedOrder.join(' → ') || '(空)',
    })

    // ── 段 8：live ≡ reload（切走再切回 vs session.history 快照）────────
    stage = 'live-reload-switch:B'
    const liveBefore = await orderedSentinels(page, TEXT_SENTINELS)
    await switchTo(sidB)
    await pollBody(page, (h) => !h.includes('SWB-TEXT-1'), { timeoutMs: 30_000, label: '再次切到 B' })
    stage = 'live-reload-switch:A'
    await switchTo(sidA)
    await pollBody(page, (h) => h.includes('SWB-FINAL'), { timeoutMs: 60_000, label: '再次切回 A（末段正文在场）' })
    // 回合稳定键随首条消息身份重算（快照整体替换后 user 消息换文件侧身份）→ 展开态不跨快照
    // 保持，重新点开后再比序列（折叠态只有末位正文，无从比序）。
    await expandLastTurn(page, TEXT_SENTINELS)
    const liveAfter = await orderedSentinels(page, TEXT_SENTINELS)
    ev.assert('A: 重开 session 对话流一致（切走再切回哨兵序不变、各一次）', JSON.stringify(liveBefore) === JSON.stringify(liveAfter) && liveAfter.length === TEXT_SENTINELS.length, {
      channel: 'A',
      expected: TEXT_SENTINELS.join(' → '),
      actual: liveAfter.join(' → ') || '(空)',
    })

    const history = await protocol.call('session.history', { sessionId: sidA }, { timeoutMs: 60_000 })
    const reloadOrder = []
    for (const m of history.messages ?? []) {
      const body = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
      for (const s of TEXT_SENTINELS) if (body.includes(s)) reloadOrder.push(s)
    }
    ev.assert('A: live ≡ reload（DOM 哨兵序 ≡ session.history 快照序）', JSON.stringify(liveAfter) === JSON.stringify(reloadOrder) && reloadOrder.length === TEXT_SENTINELS.length, {
      channel: 'A',
      expected: TEXT_SENTINELS.join(' → '),
      actual: reloadOrder.join(' → ') || '(空)',
    })
    ev.assert('C: session.history 快照来自文件（watermark 与行号对拍 + pathVersion 在场）', Number(history.watermark) === fileLineCount() - 1 && Boolean(history.pathVersion), {
      channel: 'C', expected: `watermark=${fileLineCount() - 1} 且 pathVersion 在场`, actual: `watermark=${history.watermark} pathVersion=${JSON.stringify(history.pathVersion)}`,
    })

    // ── 段 9：bash 执行行 + 失效 skill 注入提示行（切回后仍在、不重复）────────
    stage = 'bash-and-skill-coverage'
    const bashSince = protocol.events.length
    await protocol.call(
      'message.bash',
      { sessionId: sidA, command: `echo ${BASH_SENTINEL}`, excludeFromContext: false },
      { replyType: 'message.status', timeoutMs: 120_000 },
    )
    await pollBody(page, (h) => h.includes(BASH_SENTINEL), { timeoutMs: 60_000, label: 'bash 执行行在场' })
    const bashBefore = await countBashRows(page, BASH_SENTINEL)
    ev.assert('A: bash 执行行容器级计数 = 1（command/output 双元素不计两份）', bashBefore.rows === 1 && bashBefore.withSentinel === 1, {
      channel: 'A',
      expected: 'rows=1 且含哨兵行=1',
      actual: `rows=${bashBefore.rows} withSentinel=${bashBefore.withSentinel}`,
    })

    // 失效 skill 注入提示行（段 2.5 已立「在场」；此处对账切回后仍在且不重复）
    // 切走再切回：两个覆盖面的行都应在场且恰好一份
    stage = 'coverage-switch:B'
    await switchTo(sidB)
    await pollBody(page, (h) => !h.includes('SWB-FINAL'), { timeoutMs: 30_000, label: '覆盖面部切到 B' })
    const logLenBeforeFinalBack = readRuntimeLog(dataDir).length
    stage = 'coverage-switch:A'
    await switchTo(sidA)
    await pollBody(page, (h) => h.includes(BASH_SENTINEL), { timeoutMs: 60_000, label: '覆盖面切回 A' })

    const bashAfter = await countBashRows(page, BASH_SENTINEL)
    ev.assert('A: bash 执行行切回后仍在且容器级计数 = 1', bashAfter.rows === 1 && bashAfter.withSentinel === 1, {
      channel: 'A',
      expected: 'rows=1 且含哨兵行=1',
      actual: `rows=${bashAfter.rows} withSentinel=${bashAfter.withSentinel}（切回前 rows=${bashBefore.rows}）`,
    })
    // 「切回后仍在且不重复」：notice{kind:'skill'} 记录驻留 runtime 日志，随快照与
    // records 回放可得（api.md 对账表 SkillNoticeInline 行归类「记录（新）」）；DOM 内联行
    // 本形态结构性不可达（段 2.5 注释），不重复由记录条数承担。
    const finalDump = await protocol.call('session.logDump', { sessionId: sidA }, { timeoutMs: 60_000 })
    const finalPendingCount = Array.isArray(finalDump.pending) ? finalDump.pending.length : 0
    const skillNoticeRecords = skillNoticeRecordsOf(finalDump)
    ev.assert('C: 最终 pending 收敛为 0', finalPendingCount === 0, {
      channel: 'C', expected: 0, actual: finalPendingCount,
    })
    ev.assert('A: 失效 skill 注入提示切回后仍在且不重复（notice{kind:skill} 记录恰一条）', skillNoticeRecords.length === 1, {
      channel: 'A',
      expected: 1,
      actual: `${skillNoticeRecords.length}${skillNoticeRecords[0] ? `（reason=${noticeBodyOf(skillNoticeRecords[0]).details?.reason}）` : ''}`,
    })
    // [chat-log filelog D-08] 覆盖面切回：get_entries 仅限 leafId 核对（同上段断言口径）
    const finalWindow = readRuntimeLog(dataDir).slice(logLenBeforeFinalBack)
    const getEntriesFinal = [...finalWindow.matchAll(/\[rpc\] send: type=get_entries/g)].length
    const finalReplyBudget = [...finalWindow.matchAll(/\[chat-log\] resync session\.(?:history|subscribe) \{/g)].length
    ev.assert('C: 覆盖面切回期间 get_entries 仅限 leafId 核对（≤ reply 数）', getEntriesFinal <= finalReplyBudget, {
      channel: 'C', expected: `<= ${finalReplyBudget}`, actual: getEntriesFinal,
    })
    void bashSince

    stage = 'final-evidence'
    await ui.screenshot('t1-final')
    const domShape = await page.evaluate(() => {
      const units = Array.from(document.querySelectorAll('.trace-blk')).map((n) => ({
        cls: n.className,
        text: (n.innerText ?? '').slice(0, 60),
      }))
      return {
        units,
        testids: Array.from(document.querySelectorAll('[data-testid]')).map((n) => n.getAttribute('data-testid')),
        bodyHas: (needle) => document.body.innerHTML.includes(needle),
      }
    })
    ev.attach('dom-shape', JSON.stringify(domShape, null, 2))
    ev.attach('logDump-summary', JSON.stringify({
      sid: sidA,
      watermark: dump.watermark,
      pathVersion: dump.pathVersion,
      leafEntryId: dump.leafEntryId,
      confirms: dumpConfirms.length,
      aliases: (dump.aliases ?? []).length,
      pending: finalPendingCount,
      expectedTokens,
      shownTokens,
      skillNoticeRecords: skillNoticeRecords.length,
      bashRows: bashAfter.rows,
    }, null, 2))
    ev.attach('anchor-probe', JSON.stringify({
      snapshotLeafEntryId: history.leafEntryId ?? null,
      logDumpLeafEntryId: dump.leafEntryId,
      firstMessageFileSideId: (() => {
        const first = (history.messages ?? [])[0]
        return first === undefined ? null : (first.piEntryId ?? first.id)
      })(),
    }, null, 2))

    log('SWITCH_BACK_NO_DUPLICATE')
    log('SNAPSHOT_FROM_FILE')
    log('ALIAS_STABLE')
    return { uncovered: [], gotchas }
  } catch (e) {
    // 页面被整页重载 / 渲染进程崩溃打断：先归类落证（runner 据此决定是否重跑一次），再走原有诊断。
    notePageInterruption({ ev, dataDir, error: e, navigations, stage })
    try {
      const diag = await page.evaluate(() => ({
        url: location.href,
        bodyLen: document.body.innerHTML.length,
        testids: Array.from(document.querySelectorAll('[data-testid]')).map((n) => n.getAttribute('data-testid')),
        mainHtml: (document.querySelector('main') ?? document.body).innerHTML.slice(-6000),
      }))
      ev.attach('failure-dom-diag', JSON.stringify(diag, null, 2))
    } catch (e2) {
      ev.attach('failure-dom-diag', `evaluate failed: ${e2 instanceof Error ? e2.message : String(e2)}`)
    }
    try {
      await ui.screenshot('failure-state')
    } catch {
      /* 截图失败不掩盖原错 */
    }
    try {
      ev.attach('failure-runtime-log-tail', readRuntimeLog(dataDir).slice(-12000))
    } catch {
      /* 日志不可用 */
    }
    throw e
  }
}
