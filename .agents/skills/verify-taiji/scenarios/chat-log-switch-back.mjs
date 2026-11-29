/**
 * chat-log-switch-back —— 真机 T1（docs/chat-log/acceptance.md T1 行）。
 *
 * 场景：faux 实例低速流式（TAIJI_FAUX_TPS 固定）长回合生成中切到另一 session 再切回；
 * 断言对话流不重复、过程卡计数 = 脚本步数、轮头 outputTokens = 各 step 之和（非 2 倍）、
 * 在飞消息仍在且流继续；回合结束后重开 session 对话流一致（live ≡ reload）；runtime 日志
 * 侧证明快照来自 runtime 日志（切回期间无 get_entries、无 epoch 0 文件直读回退、有
 * reason=switch-back 的重同步诊断记录）。覆盖面含 bash 执行行与 skill 注入提示行。
 *
 * 退出标记（acceptance 预期列）：SWITCH_BACK_NO_DUPLICATE / SNAPSHOT_FROM_LOG。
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

/** 脚本步数（faux responses 长度）= 过程卡（聚合段）计数的期望值。 */
const STEP_COUNT = 5

/** assistant 正文哨兵（每步一个，切回后各出现恰好一次）。 */
const TEXT_SENTINELS = ['SWB-TEXT-1', 'SWB-TEXT-2', 'SWB-TEXT-3', 'SWB-TEXT-4', 'SWB-FINAL']

/** composer bash 执行行哨兵（bash 执行面的覆盖）。 */
const BASH_SENTINEL = 'SWB-BASH-LINE-OK'

export const meta = {
  id: 'chat-log-switch-back',
  priority: 'P0',
  title: 'T1：回合生成中切走再切回——对话流零重复 + 快照来自 runtime 日志',
  covers: ['chat.send', 'chat.stream', 'session.switch', 'session.history', 'render.tool-call', 'evidence.logs'],
  requires: ['faux'],
  estimateSec: 360,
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
    '切回后每个正文哨兵在对话流出现次数 = 1（零重复）',
    '回合落成后过程卡（agg-summary-row）计数 = 脚本步数',
    '轮头已生成 tokens = 日志侧各 assistant usage.outputTokens 之和（非 2 倍）',
    '切回瞬间在飞消息仍在且正文继续增长（流未重启）',
    '回合结束后切走再切回，对话流哨兵序与 session.history 快照一致（live ≡ reload）',
    '切回期间 runtime 无 get_entries 调用、无 epoch 0 文件直读回退、有 reason=switch-back 重同步诊断记录',
    'bash 执行行与 skill 注入提示行切回后仍在且出现次数 = 1',
  ],
  notProvable: [
    '「切回期间无会话文件读取」的文件系统级证明（无文件读审计点）：本剧本以「无 get_entries + 诊断记录 epoch≥1/watermark>0 + logDump 非空」三证据反证快照来自 runtime 日志，不做 strace 级取证',
  ],
}

/** 元素直接文本子节点包含 needle 的次数（正文在分区出现次数的 DOM 判据）。 */
async function countOwnText(page, needle) {
  return page.evaluate((n) => {
    let count = 0
    for (const el of Array.from(document.querySelectorAll('*'))) {
      const own = Array.from(el.childNodes)
        .filter((c) => c.nodeType === Node.TEXT_NODE)
        .map((c) => c.textContent ?? '')
        .join('')
      if (own.includes(n)) count += 1
    }
    return count
  }, needle)
}

/** 文档序收集命中的哨兵（live ≡ reload 的序列判据）。 */
async function orderedSentinels(page, needles) {
  return page.evaluate((list) => {
    const out = []
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      const t = node.textContent ?? ''
      for (const n of list) if (t.includes(n)) out.push(n)
    }
    return out
  }, needles)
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

/** 在侧栏点击指定 label 的 session 行（真实用户路径）。 */
async function clickSessionItem(ui, label) {
  await ui.click(`css=.session-item:has-text("${label}")`, { timeoutMs: 20_000 })
}

export async function run(ctx) {
  const { protocol, ev, log, instance, dataDir } = ctx
  const gotchas = [
    'faux 每 assistant 轮消费一个 step；stopReason toolUse 执行工具后开下一轮，stop 终止回合',
    '过程卡（聚合段）以正文块为段边界：脚本每步都带正文 → 段数 = 步数（思考与工具并入段内）',
    '切换走侧栏 .session-item 点击；分组可能折叠，未现时先点 default-project-head 展开',
  ]
  const ui = ctx.ui
  const page = await instance.page()

  // ── 段 0：临时 cwd + 项目级 skill（skill 注入提示行的覆盖面前提）──────────
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-swb-'))
  const skillDir = path.join(cwd, '.taiji', 'skills', 'chat-log-probe')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: chat-log-probe\ndescription: chat-log 切回验收探针技能\n---\n\n# chat-log-probe\n\n本技能只用于真机验收的 skill 注入提示行覆盖。\n',
    'utf8',
  )
  log(`临时 cwd=${cwd}（含 .taiji/skills/chat-log-probe）`)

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

    // 侧栏可见 + 激活 A（组可能折叠）
    try {
      await ui.expectVisible('css=.session-item', { timeoutMs: 10_000 })
    } catch {
      await ui.click('css=[data-testid="default-project-head"]', { timeoutMs: 10_000 })
      await ui.expectVisible('css=.session-item', { timeoutMs: 30_000 })
    }
    await clickSessionItem(ui, 'chatlog-A')
    ev.step({ step: 'ui.activate.A', channel: 'A', exitCode: 0, stats: { sidA } })

    // ── 段 2：发送（带 skill 注入标记）→ 等流式启动 ────────────────────
    const since = protocol.events.length
    await protocol.send(sidA, 'SWB-PROMPT 开始切回验收 <taiji-skill name="chat-log-probe"/> 请按步骤推进。')
    // 分级定位：先用户气泡（投递记录投影）→ 再 assistant 正文（流式记录投影）
    const userBubble = await pollBody(page, (h) => h.includes('SWB-PROMPT'), { timeoutMs: 60_000, label: '用户气泡在场' })
      .then(() => true)
      .catch(() => false)
    ev.assert('A: 用户气泡在场（投递记录投影）', userBubble, {
      channel: 'A', expected: 'SWB-PROMPT 在 DOM', actual: `hit=${userBubble}`,
    })
    await pollBody(page, (h) => h.includes('SWB-TEXT-1'), { timeoutMs: 120_000, label: '首段正文流式启动' })
    ev.step({ step: 'chat.stream.started', channel: 'A', exitCode: 0, stats: { sidA } })

    // ── 段 3：生成中切到 B（切走）──────────────────────────────────────
    await clickSessionItem(ui, 'chatlog-B')
    await pollBody(page, (h) => !h.includes('SWB-TEXT-1'), { timeoutMs: 30_000, label: '面板切到 B（A 的正文不在场）' })
    // 确认 A 的回合仍在生成（协议侧无终态帧）
    const turnEnded = protocol.events.slice(since).some((e) => e.type === 'message.complete' || e.type === 'message.error')
    ev.assert('A: 切走期间回合仍在生成（无终态帧）', turnEnded === false, {
      channel: 'A', expected: '切走窗口内无 message.complete/error', actual: `turnEnded=${turnEnded}`,
    })

    // ── 段 4：切回（窗口起点 = 点击前的 runtime 日志长度）────────────────
    const logLenBeforeSwitchBack = readRuntimeLog(dataDir).length
    await clickSessionItem(ui, 'chatlog-A')
    await pollBody(page, (h) => h.includes('SWB-TEXT-1'), { timeoutMs: 60_000, label: '切回后 A 的正文回场' })
    ev.step({ step: 'ui.switch.back', channel: 'A', exitCode: 0, stats: { logLenBeforeSwitchBack } })

    // 在飞消息仍在：切回瞬间应能看到流式中的正文（活动条 / 进行中标记）
    const liveAfterBack = await pollBody(
      page,
      (h) => h.includes('SWB-TEXT-1') && (h.includes('activity-strip') || h.includes('（进行中）')),
      { timeoutMs: 30_000, label: '切回后仍在生成中（活动条/进行中标记）' },
    ).then(() => true).catch(() => false)
    ev.assert('A: 切回后回合仍在生成中（活动条或「（进行中）」在场）', liveAfterBack, {
      channel: 'A', expected: '流式进行中的 DOM 信号', actual: `hit=${liveAfterBack}`,
    })

    // 流继续：在飞正文长度增长（同一消息继续接收 delta，不是重启）
    const textLenOf = async () =>
      page.evaluate(() => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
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
    ).then(() => true).catch(() => false)
    ev.assert('A: 在飞消息仍在且流继续（切回后正文长度增长）', grew, {
      channel: 'A', expected: `> ${lenAtBack}`, actual: grew ? 'grew' : 'no growth',
    })

    // ── 段 5：切回窗口的 runtime 日志取证（SNAPSHOT_FROM_LOG）────────────
    const windowLog = readRuntimeLog(dataDir).slice(logLenBeforeSwitchBack)
    const getEntriesInWindow = [...windowLog.matchAll(/\[rpc\] send: type=get_entries/g)].length
    const resyncLines = [...windowLog.matchAll(/\[chat-log\] resync session\.history \{[\s\S]*?\n/g)].map((m) => m[0])
    const historyLines = resyncLines.length
    const switchBackLine = resyncLines.find((l) => l.includes('"reason":"switch-back"'))
    const epochZeroLine = resyncLines.find((l) => /"epoch":0[,\s}]/.test(l))
    ev.assert('C: 切回期间无 get_entries 调用（不拉 pi entry 树）', getEntriesInWindow === 0, {
      channel: 'C', expected: 0, actual: getEntriesInWindow,
    })
    ev.assert('C: 切回的重同步诊断记录带 reason=switch-back', Boolean(switchBackLine), {
      channel: 'C',
      expected: "[chat-log] resync session.history { reason: 'switch-back', ... }",
      actual: switchBackLine ? switchBackLine.split('\n')[0] : `窗口内 ${historyLines} 条 history 诊断记录`,
    })
    ev.assert('C: 切回快照来自日志（诊断记录 epoch≥1 / watermark>0，零 epoch 0 文件直读回退）', Boolean(switchBackLine) && !epochZeroLine, {
      channel: 'C',
      expected: 'switch-back 行 epoch≥1 且窗口内无 epoch 0 回退',
      actual: epochZeroLine ? '出现 epoch 0 回退' : '无回退',
    })
    ev.attach('switch-back-window-log', windowLog.split('\n').filter((l) => /chat-log|rpc\] send/.test(l)).join('\n'))

    // logDump 侧第二证据：日志驻留记录非空 + epoch≥1
    const dump = await protocol.call('session.logDump', { sessionId: sidA }, { timeoutMs: 60_000 })
    const dumpRecords = Array.isArray(dump.records) ? dump.records : []
    ev.assert('C: session.logDump 证明 runtime 日志已种子化（记录非空 + epoch≥1）', dumpRecords.length > 0 && Number(dump.epoch) >= 1, {
      channel: 'C', expected: 'records>0 且 epoch>=1', actual: `records=${dumpRecords.length} epoch=${dump.epoch} watermark=${dump.watermark}`,
    })

    // ── 段 6：等回合结束 ───────────────────────────────────────────────
    const end = await protocol.waitTurnEnd(sidA, { since, timeoutMs: 240_000 })
    ev.assert('A: 回合正常落成（message.complete 非 error）', end.ok === true, {
      channel: 'A', expected: 'message.complete', actual: `${end.type} ${JSON.stringify(end.payload?.stopReason ?? '')}`,
    })

    // ── 段 7：落成态断言（零重复 + 过程卡计数 + 轮头 tokens）────────────
    for (const s of TEXT_SENTINELS) {
      const n = await countOwnText(page, s)
      ev.assert(`A: 正文 ${s} 在分区出现次数 = 1`, n === 1, { channel: 'A', expected: 1, actual: n })
    }
    const summaryRows = await page.locator('[data-testid="agg-summary-row"]').count()
    ev.assert('A: 过程卡计数 = 脚本步数', summaryRows === STEP_COUNT, {
      channel: 'A', expected: STEP_COUNT, actual: summaryRows,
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

    // ── 段 8：live ≡ reload（切走再切回 vs session.history 快照）────────
    const liveBefore = await orderedSentinels(page, TEXT_SENTINELS)
    await clickSessionItem(ui, 'chatlog-B')
    await pollBody(page, (h) => !h.includes('SWB-TEXT-1'), { timeoutMs: 30_000, label: '再次切到 B' })
    await clickSessionItem(ui, 'chatlog-A')
    await pollBody(page, (h) => h.includes('SWB-FINAL'), { timeoutMs: 60_000, label: '再次切回 A（末段正文在场）' })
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
    ev.assert('C: session.history 快照来自日志（epoch≥1 / watermark>0）', Number(history.epoch) >= 1 && Number(history.watermark) > 0, {
      channel: 'C', expected: 'epoch>=1 且 watermark>0', actual: `epoch=${history.epoch} watermark=${history.watermark}`,
    })

    // ── 段 9：bash 执行行 + skill 注入提示行（切回后仍在、不重复）────────
    const bashSince = protocol.events.length
    await protocol.call(
      'message.bash',
      { sessionId: sidA, command: `echo ${BASH_SENTINEL}`, excludeFromContext: false },
      { replyType: 'message.status', timeoutMs: 120_000 },
    )
    await pollBody(page, (h) => h.includes(BASH_SENTINEL), { timeoutMs: 60_000, label: 'bash 执行行在场' })
    const bashCountBefore = await countOwnText(page, BASH_SENTINEL)

    // skill 注入提示行（发送时带 <taiji-skill/> 标记 → runtime 产 notice）
    const skillNoticeCount = await page.locator('[data-testid="skill-notice-inline"]').count()
    ev.assert('A: skill 注入提示行在场（首轮发送即注入）', skillNoticeCount >= 1, {
      channel: 'A', expected: '>=1', actual: skillNoticeCount,
    })

    // 切走再切回：两个覆盖面的行都应在场且恰好一份
    await clickSessionItem(ui, 'chatlog-B')
    await pollBody(page, (h) => !h.includes('SWB-FINAL'), { timeoutMs: 30_000, label: '覆盖面部切到 B' })
    const logLenBeforeFinalBack = readRuntimeLog(dataDir).length
    await clickSessionItem(ui, 'chatlog-A')
    await pollBody(page, (h) => h.includes(BASH_SENTINEL), { timeoutMs: 60_000, label: '覆盖面切回 A' })

    const bashCountAfter = await countOwnText(page, BASH_SENTINEL)
    ev.assert('A: bash 执行行切回后仍在且出现次数 = 1', bashCountAfter === 1 && bashCountBefore >= 1, {
      channel: 'A', expected: 1, actual: `${bashCountAfter}（切回前 ${bashCountBefore}）`,
    })
    const skillNoticeAfter = await page.locator('[data-testid="skill-notice-inline"]').count()
    ev.assert('A: skill 注入提示行切回后仍在且出现次数 = 1', skillNoticeAfter === 1, {
      channel: 'A', expected: 1, actual: skillNoticeAfter,
    })
    // 覆盖面切回同样不得拉 pi entry 树
    const finalWindow = readRuntimeLog(dataDir).slice(logLenBeforeFinalBack)
    const getEntriesFinal = [...finalWindow.matchAll(/\[rpc\] send: type=get_entries/g)].length
    ev.assert('C: 覆盖面切回期间同样无 get_entries 调用', getEntriesFinal === 0, {
      channel: 'C', expected: 0, actual: getEntriesFinal,
    })
    void bashSince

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
      epoch: dump.epoch,
      watermark: dump.watermark,
      anchorEntryId: dump.anchorEntryId,
      records: dumpRecords.length,
      kinds: dumpRecords.reduce((acc, r) => ({ ...acc, [r.kind]: (acc[r.kind] ?? 0) + 1 }), {}),
      expectedTokens,
      shownTokens,
    }, null, 2))

    log('SWITCH_BACK_NO_DUPLICATE')
    log('SNAPSHOT_FROM_LOG')
    return { uncovered: [], gotchas }
  } catch (e) {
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
