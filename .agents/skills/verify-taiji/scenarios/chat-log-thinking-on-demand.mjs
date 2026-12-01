/**
 * chat-log-thinking-on-demand —— 真机 P4（docs/chat-log/acceptance.md P4 行）。
 *
 * 场景：低速长思考流式中，思考卡只有 header + 进度 chip（DOM 无思考正文）；点开后
 * `body.subscribe` 推来正文并持续增长；`block_end{thinking}` 后折叠卡含全文，重开
 * session 仍在。
 *
 * 断言口径（design.md 契约要点 5 / streaming-perf-design §3.1 / api.md body.subscribe 行）：
 * - 流式期未点开：`agg-thinking-toggle`（header）与 `agg-thinking-progress`（进度 chip）在场，
 *   `agg-thinking-text`（正文）**不在 DOM**——正文进 DOM 就会进 markdown 管线，那是流式期
 *   思考链最大的隐性成本；
 * - 点开（真实用户路径：点卡头活动 chip 或思考行 toggle）→ `body.subscribe` reply 推来
 *   from:0 全量体，正文进场且随流式持续增长（两次采样后者更长）；
 * - `block_end{thinking}` 后：折叠卡含全文（展开态断言全文，收起态只断 header——折叠是
 *   现行产品形态）；
 * - 重开 session（切走再切回，runtime 不重启）后思考全文仍在（权威体随记录回放）。
 *
 * 退出标记（acceptance 预期列）：THINKING_ON_DEMAND_OK。
 *
 * 装配与形态依据：
 * - faux 通道（SKILL.md §1.1）+ `TAIJI_FAUX_TPS` 低速流控（把长思考的流式窗口稳定拉开）；
 * - 过程卡 / 思考行的展开走真实用户路径（点击 testid），不经内部 setter；
 * - 协议侧从 `message.block_end{thinking}` 记录帧断言权威全量体（filelog 的 logDump 只导出文件确认序列）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pollUntil } from './lib-conn-datasync.mjs'


let page0 = null
let ui0 = null
let ev0 = null
let console0 = null

/** 采样管道库的动态装载（repo 相对路径；`.agents` 是 workspace symlink，静态相对 import 会跑偏）。 */
async function loadSamplingLib(root) {
  const { pathToFileURL } = await import('node:url')
  return import(pathToFileURL(path.join(root, 'scripts', 'render-sampling', 'lib.mjs')).href)
}

const THINKING_SENTINEL = 'THD-THINK'
const TEXT_SENTINEL = 'THD-TEXT'
const PROMPT_SENTINEL = 'THD-PROMPT-1'

/** 长思考正文（faux 默认 chunk = 12~20 字符，故 delta 数 ≈ 字符数/16；低速流控拉开窗口）。 */
function thinkingText() {
  let out = ''
  let i = 0
  while (out.length < 4800) {
    i += 1
    out += `${THINKING_SENTINEL}-${i} 逐步核对采样管道的六个环节，确认连接、定位、注入、等待、采样、落盘各自的事实源。`
  }
  return out
}

export const meta = {
  id: 'chat-log-thinking-on-demand',
  priority: 'P0',
  title: 'P4：思考链按需——流式期 DOM 无正文、点开才拉全文、闭合后含全文且重开仍在',
  covers: ['chat.send', 'chat.stream', 'render.thinking'],
  requires: ['faux'],
  estimateSec: 360,
  env: { TAIJI_FAUX_TPS: '20' },
  faux: {
    responses: [
      {
        thinking: thinkingText(),
        text: `${TEXT_SENTINEL} 结论：按需拉取已生效，流式期思考正文不进 DOM，点开后才推送全文。`,
        stopReason: 'stop',
      },
    ],
  },
  provable: [
    '流式期未点开：思考卡 DOM 只有 header + 进度 chip（无 agg-thinking-text 正文节点）',
    '点开后 body.subscribe reply 推来 from:0 全量体，正文进场且随流式持续增长',
    'block_end{thinking} 记录带权威全量体（session.logDump）',
    '重开 session 后思考全文仍在（记录回放）',
  ],
  notProvable: [
    'runtime 出站过滤的逐连接形态（多窗口各开各的思考卡）：本剧本只驱动单一窗口，过滤侧由单测 delta-batch-coalescer.test.ts 覆盖',
  ],
}

/**
 * 带现场保全的思考行点击：失败时先把 DOM 形状 + console 落证据再抛（verify-taiji §3.1）。
 */
async function clickThinkingToggle() {
  try {
    await ui0.click('testid=agg-thinking-toggle', { timeoutMs: 20_000 })
  } catch (e) {
    ev0.attach('click-toggle-debug', JSON.stringify({
      dom: await page0.evaluate(() => ({
        messageStream: document.querySelectorAll('[data-testid="message-stream"]').length,
        rows: document.querySelectorAll('[data-testid="agg-thinking-row"]').length,
        toggles: document.querySelectorAll('[data-testid="agg-thinking-toggle"]').length,
        tapes: document.querySelectorAll('[data-testid="agg-tape"]').length,
        summaries: document.querySelectorAll('[data-testid="agg-summary-row"]').length,
        turnMetas: document.querySelectorAll('button.turn-meta').length,
        rowRects: [...document.querySelectorAll('[data-testid="agg-thinking-row"]')].map((el) => {
          const r = el.getBoundingClientRect()
          return { w: r.width, h: r.height, hasToggle: el.querySelector('[data-testid="agg-thinking-toggle"]') !== null }
        }),
        activeSession: document.querySelector('.session-item.is-active')?.textContent?.slice(0, 30) ?? null,
        sessionItems: [...document.querySelectorAll('.session-item')].map((el) => el.textContent?.slice(0, 24)),
      })),
      console: console0.flush(),
    }, null, 2))
    throw e
  }
}

/**
 * 从协议事件里取思考块锚点（key + contentIndex）。
 *
 * 必须在 renderer 订阅**之前**取：订阅后出站过滤只给未订阅连接发 text delta + progress，
 * 思考 delta 不再出现在本连接的事件流里。
 */
function thinkingAnchorFrom(events, sid) {
  for (const evt of events) {
    if (evt.type !== 'message.delta_batch' || evt.payload?.sessionId !== sid) continue
    const hit = (evt.payload?.deltas ?? []).find((d) => d.type === 'thinking')
    if (hit !== undefined) return { key: hit.key, contentIndex: hit.contentIndex }
  }
  return null
}

/** 基准之后本连接累计收到的同块思考正文字符数。 */
function thinkingDeltaCharsSince(events, sid, anchor) {
  let chars = 0
  for (const evt of events) {
    if (evt.type !== 'message.delta_batch' || evt.payload?.sessionId !== sid) continue
    for (const d of evt.payload?.deltas ?? []) {
      if (d.type !== 'thinking') continue
      if (d.key !== anchor.key || d.contentIndex !== anchor.contentIndex) continue
      chars += (d.text ?? '').length
    }
  }
  return chars
}

/** 读思考正文节点的字符数（节点不在 = 0）。 */
async function readBodyLen() {
  return page0.evaluate(() => {
    const el = document.querySelector('[data-testid="agg-thinking-text"]')
    return el === null ? 0 : (el.textContent ?? '').length
  })
}

/**
 * 确保过程卡窗口展开（回合落成后自动收成一行；流式期默认展开）。
 *
 * 幂等：已在场直接返回，未展开才点卡头。禁「无条件点卡头」——流式期卡头点击会把默认展开的
 * 窗口收起，思考行随之离场（首跑实测 60s 等不到 agg-thinking-row 的根因）。
 */
async function ensureCardExpanded() {
  const visible = await page0.evaluate(
    () => document.querySelector('[data-testid="agg-thinking-row"]') !== null,
  )
  if (visible) return
  await ui0.click('testid=agg-summary-row', { timeoutMs: 20_000 })
}

/**
 * 确保思考行可见（卡窗口展开 + 回合展开的后置判据）。
 *
 * 回合落成后折叠是现行产品形态（chat-turn-fold-redesign 2026-11-08 裁决）——切走后切回，
 * 末位回合整段收成一行，过程卡不在 DOM。故先点产品的 TurnMeta chevron（button.turn-meta）
 * 展开回合，再点卡头展开过程卡窗口。
 */
async function ensureThinkingRowVisible() {
  const rowVisible = async () => page0.evaluate(
    () => document.querySelector('[data-testid="agg-thinking-row"]') !== null,
  )
  if (await rowVisible()) return
  // 回合折叠 → 点末位回合的展开入口（产品既有折叠开关，不用受控入口）
  const chevron = page0.locator('button.turn-meta').last()
  if (await chevron.isVisible().catch(() => false)) {
    try {
      await chevron.click({ timeoutMs: 20_000 })
    } catch (e) {
      ev0.attach('chevron-debug', JSON.stringify(await page0.evaluate(() => ({
        metas: [...document.querySelectorAll('button.turn-meta')].map((el) => ({
          disabled: el.disabled,
          text: el.textContent?.slice(0, 60),
        })),
        tapes: document.querySelectorAll('[data-testid="agg-tape"]').length,
        streamTextLen: (document.querySelector('[data-testid="message-stream"]')?.textContent ?? '').length,
        hasThinkingSentinel: (document.querySelector('[data-testid="message-stream"]')?.textContent ?? '').includes('THD-THINK'),
      })), null, 2))
      throw e
    }
  }
  await ensureCardExpanded()
  await ui0.expectVisible('testid=agg-thinking-row', { timeoutMs: 60_000 })
}

export async function run(ctx) {
  const { protocol, ev, log, instance, dataDir, repo } = ctx
  const ui = ctx.ui
  const page = await instance.page()
  const { captureConsole } = await loadSamplingLib(repo)
  const consoleCapture = captureConsole(page)
  // ensureCardExpanded / ensureThinkingRowVisible 的闭包绑定（模块级 helper 不持 ctx）
  page0 = page
  ui0 = ui
  ev0 = ev
  console0 = consoleCapture

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-thd-'))
  log(`临时 cwd=${cwd}`)

  try {
    // ── 段 1：建会话 + 激活 ────────────────────────────────────────────
    const created = await protocol.call('session.create', { cwd, label: 'chatlog-P4-main' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid, cwd } })

    try {
      await ui.expectVisible('css=.session-item', { timeoutMs: 10_000 })
    } catch {
      await ui.click('css=[data-testid="default-project-head"]', { timeoutMs: 10_000 })
      await ui.expectVisible('css=.session-item', { timeoutMs: 30_000 })
    }
    await ui.click(`css=.session-item:has-text("chatlog-P4-main")`, { timeoutMs: 20_000 })
    ev.step({ step: 'ui.activate', channel: 'A', exitCode: 0, stats: { sid } })

    // ── 段 2：发送（真实用户路径）──────────────────────────────────────
    const since = protocol.events.length
    await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
    await page.keyboard.type(`THD-PROMPT 开始思考链按需验收 ${PROMPT_SENTINEL}`, { delay: 8 })
    await ui.click('testid=composer-send-btn', { timeoutMs: 20_000 })
    ev.step({ step: 'chat.send', channel: 'A', exitCode: 0, stats: { via: 'composer-send-btn' } })

    // ── 段 3：流式期·未点开 —— header + 进度 chip，DOM 无正文 ───────────
    await ui.expectVisible('testid=agg-tape', { timeoutMs: 60_000 })
    await ensureThinkingRowVisible()

    // 进度 chip 随第一批 thinking delta 到达（40 tps ≈ 25ms 一拍）——轮询而非一次性快照，
    // 防「行刚可见、首批增量未到」的竞态把红灯判成缺陷。
    const progressText = await pollUntil(
      async () => {
        const text = await page.evaluate(
          () => document.querySelector('[data-testid="agg-thinking-progress"]')?.textContent ?? '',
        )
        return text !== '' ? text : null
      },
      { timeoutMs: 30_000, intervalMs: 200, label: '思考进度 chip 文本到场' },
    ).then((text) => text).catch(() => '')

    const progressEvents = protocol.events.slice(since)
      .filter((event) => event.type === 'message.delta_batch' && event.payload?.sessionId === sid)
      .flatMap((event) => Array.isArray(event.payload?.progress) ? event.payload.progress : [])
    ev.attach('thinking-progress-events', JSON.stringify(progressEvents.slice(-20), null, 2))

    const streamingShape = await page.evaluate(() => {
      const row = document.querySelector('[data-testid="agg-thinking-row"]')
      return {
        hasToggle: row?.querySelector('[data-testid="agg-thinking-toggle"]') !== null && row !== null,
        hasRunning: row?.querySelector('[data-testid="agg-thinking-running"]') !== null && row !== null,
        hasProgress: row?.querySelector('[data-testid="agg-thinking-progress"]') !== null && row !== null,
        hasBody: row?.querySelector('[data-testid="agg-thinking-text"]') !== null && row !== null,
      }
    })
    streamingShape.progressText = progressText
    ev.assert('A: 流式期思考卡有 header（toggle）与运行态词', streamingShape.hasToggle && streamingShape.hasRunning, {
      channel: 'A',
      expected: 'toggle + running',
      actual: streamingShape,
    })
    ev.assert('A: 流式期思考卡有进度 chip', streamingShape.hasProgress, {
      channel: 'A',
      expected: 'agg-thinking-progress 在场',
      actual: streamingShape,
    })
    ev.assert('A: 流式期未点开 → DOM 无思考正文（agg-thinking-text 不在场）', streamingShape.hasBody === false, {
      channel: 'A',
      expected: '无正文节点',
      actual: streamingShape,
    })
    ev.attach('streaming-shape', JSON.stringify(streamingShape, null, 2))
    await page.screenshot({ path: path.join(ev.runDir, 'p4-streaming-collapsed.png') })

    // ── 段 4：点开 → body.subscribe 推来正文并持续增长 ──────────────────
    await clickThinkingToggle()
    await ui.expectVisible('testid=agg-thinking-text', { timeoutMs: 30_000 })
    const firstLen = await readBodyLen()
    ev.assert('A: 点开后正文进场（body.snapshot 推来全量体）', firstLen > 0, {
      channel: 'A',
      expected: '> 0 chars',
      actual: firstLen,
    })

    // 持续增长的判据取**协议侧**而非 DOM：思考卡的展开态由 AggregateTape 本地持有，段封闭 /
    // 工作态回落都会把窗口收成一行（rows 离场），DOM 读数会被卡片折叠搅乱。协议侧读的是
    // 「body.subscribe 的 from:0 全量体 + 该连接后续收到的同块 delta」——正是 acceptance 字面的
    // 「点开后 body.snapshot 推来正文并持续增长」，且与卡片折叠正交。
    //
    // 本连接也发一次 body.subscribe：一是拿 from:0 全量体作基准，二是把自己登记成订阅者，
    // 否则出站过滤只给它 text delta + progress（未订阅连接不收思考正文），基准永远不动。
    const anchor = thinkingAnchorFrom(protocol.events.slice(since), sid)
    if (anchor === null) throw new Error('协议事件里找不到思考块锚点（key/contentIndex）')
    const snapshot = await protocol.call('body.subscribe', {
      sessionId: sid,
      key: anchor.key,
      contentIndex: anchor.contentIndex,
    }, { timeoutMs: 30_000 })
    const baseLen = typeof snapshot.text === 'string' ? snapshot.text.length : 0
    const growthCursor = protocol.events.length
    let secondLen = baseLen
    const growthDeadline = Date.now() + 60_000
    while (Date.now() < growthDeadline && secondLen <= Math.max(baseLen, firstLen)) {
      await page.waitForTimeout(400)
      const grown = baseLen + thinkingDeltaCharsSince(protocol.events.slice(growthCursor), sid, anchor)
      if (grown > secondLen) secondLen = grown
    }
    ev.assert('A: 点开后正文随流式持续增长', secondLen > Math.max(baseLen, firstLen), {
      channel: 'A',
      expected: `> ${Math.max(baseLen, firstLen)}`,
      actual: { snapshotLen: baseLen, domLen: firstLen, grownLen: secondLen, anchor },
    })
    ev.attach('body-growth', JSON.stringify({ firstLen, baseLen, secondLen, anchor }))
    await page.screenshot({ path: path.join(ev.runDir, 'p4-thinking-expanded.png') })

    // ── 段 5：等回合结束 → block_end 权威全量体 + 折叠卡含全文 ──────────
    const end = await protocol.waitTurnEnd(sid, { since, timeoutMs: 240_000 })
    ev.assert('A: 回合正常落成（message.complete 非 error）', end.ok === true, {
      channel: 'A',
      expected: 'message.complete',
      actual: `${end.type} ${JSON.stringify(end.payload?.stopReason ?? '')}`,
    })
    await page.waitForTimeout(1500)

    const blockEndEvents = protocol.events.filter((event) => event.type === 'message.block_end'
      && event.payload?.sessionId === sid
      && event.payload?.type === 'thinking')
    const thinkingTextOnRecord = blockEndEvents.map((event) => String(event.payload?.text ?? ''))
    ev.assert('C: block_end{thinking} 记录在场且带权威全量体', blockEndEvents.length >= 1 && thinkingTextOnRecord[0]?.includes(THINKING_SENTINEL), {
      channel: 'C',
      expected: `>= 1 条含 ${THINKING_SENTINEL}`,
      actual: { count: blockEndEvents.length, len: thinkingTextOnRecord[0]?.length ?? 0 },
    })

    // 折叠态：正文不在 DOM（收起 = 现行产品形态）；展开后含全文
    const collapsedHasBody = await page.evaluate(
      () => document.querySelector('[data-testid="agg-thinking-text"]') !== null,
    )
    ev.assert('A: 回合落成后思考行回到折叠态（无正文节点）', collapsedHasBody === false, {
      channel: 'A',
      expected: '折叠态无正文',
      actual: collapsedHasBody,
    })
    // 回合落成后折叠是现行产品形态 → 过程卡不在 DOM，先展开回合再展开思考行
    await ensureThinkingRowVisible()
    await clickThinkingToggle()
    await ui.expectVisible('testid=agg-thinking-text', { timeoutMs: 20_000 })
    const finalLen = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="agg-thinking-text"]')
      return (el?.textContent ?? '').length
    })
    const recordLen = thinkingTextOnRecord[0]?.length ?? 0
    ev.assert('A: 折叠卡含全文（展开后正文 = block_end 权威体）', finalLen >= recordLen && recordLen > 0, {
      channel: 'A',
      expected: `>= ${recordLen}`,
      actual: finalLen,
    })

    // ── 段 6：重开 session 仍在 ─────────────────────────────────────────
    //
    // 断言口径：重开（切走切回 / 重载 / 重连）的投影收敛入口恒为 `session.history` 快照
    // （core applySnapshot 是唯一快照路径），故在快照 messages 里断思考全文在场——断的是
    // 「全文不依赖 renderer 内存、由 runtime 日志承载」这个事实。UI 侧切走切回的投影一致性
    // （不重复 / 不丢）由 T1 专职覆盖，本剧本不重复立。
    const reopened = await protocol.history(sid, { timeoutMs: 60_000 })
    const reopenedThinking = (reopened.messages ?? [])
      .flatMap((m) => m.thinking ?? [])
      .map((t) => t.content ?? '')
    const reopenedLen = reopenedThinking.reduce((max, t) => Math.max(max, t.length), 0)
    ev.assert('A: 重开 session 后思考全文仍在（快照承载）', reopenedLen >= recordLen && recordLen > 0, {
      channel: 'A',
      expected: `>= ${recordLen}`,
      actual: { reopenedLen, blocks: reopenedThinking.length, epoch: reopened.epoch, watermark: reopened.watermark },
    })
    // 快照 inflight 取证：回合落成后应为空（在飞块 / 运行中工具都已闭合）。非空 = 回合落成后
    // 仍被判定在途（TurnMeta 的 chevron 会置 disabled），是回归信号。
    const inflight = reopened.inflight ?? { blocks: [], tools: [] }
    ev.assert('C: 回合落成后快照 inflight 为空（无滞留在飞态）', inflight.blocks.length === 0 && inflight.tools.length === 0, {
      channel: 'C',
      expected: 'blocks=0 tools=0',
      actual: { blocks: inflight.blocks.length, tools: inflight.tools.length },
    })
    ev.attach('reopen-snapshot', JSON.stringify({
      epoch: reopened.epoch,
      watermark: reopened.watermark,
      messages: (reopened.messages ?? []).map((m) => ({ id: m.id, role: m.role, status: m.status, len: (typeof m.content === 'string' ? m.content : '').length, thinking: (m.thinking ?? []).map((t) => t.content.length) })),
      inflight,
    }, null, 2))

    console.log(`[p4] firstLen=${firstLen} secondLen=${secondLen} recordLen=${recordLen} reopenedLen=${reopenedLen}`)
    console.log('THINKING_ON_DEMAND_OK')
    return { firstLen, secondLen, recordLen, reopenedLen }
  } finally {
    void dataDir
  }
}
