/**
 * chat-log-identity-bind —— 真机 I1（docs/chat-log/acceptance.md I1 行）。
 *
 * 场景：faux 实例跑一轮含 toolUse + text 的回合；prompt 经 composer 真实用户路径下发并
 * **带 `$` 文件引用 chip**（file segment → renderer 的 needsBackfill 分支给发送文本尾附
 * `<!--taiji:msg:u-<clientUuid>-->` 标记，即 msg-id-mapper input 钩子认的形态）。回合结束后：
 * - `session.logDump` 中每个 assistant `message_end` 记录带 durableKey = pi 文件
 *   `entry.message.taijiMsgId`，`agent_end` 后每个消息有 `bind` 记录且 piEntryId = pi 文件
 *   entry.id；
 * - user 消息：bind 记录 durableKey 与 UI 用户气泡 key 同值（= segments.json sidecar 记的
 *   clientUuid，composer 乐观气泡 id 即该值），piEntryId = pi 文件 user entry.id；
 * - 分区内 durableKey 唯一；
 * - pi 文件中零 `taiji:assistant-entry-id` / 零 `taiji.client-msg-id` custom entry；
 * - DOM 侧 user 气泡与 assistant 正文在场（排除「记录在、投影丢」假阳性），bash 工具结果
 *   经 pi 会话文件的 toolResult entry 断言（折叠态下工具输出不进 DOM）。
 *
 * 断言口径（design.md 契约要点 6 / api.md「消息体字段」节）：
 * - durableKey 的来源是 host-internals 的 pi `message_end` **替换钩子**写进消息体的
 *   `taijiMsgId`（随 entry 持久化）——runtime 只透传，不做任何 join；
 * - piEntryId 的来源是 host-internals `agent_end` 钩子按对象身份在
 *   `ctx.sessionManager.getBranch()` 查到的 entry id，随 public `agent_end` 帧到达；
 * - 「UI 用户气泡 key」= composer 乐观气泡 id（`u-<clientUuid>`，appendUser 第三参）。DOM
 *   不暴露消息 id，故同值判定取磁盘侧的同一事实源：segments.json sidecar 的 clientUuid
 *   （renderer 提交时与气泡 id 同值写入）。
 *
 * 退出标记（acceptance 预期列）：BIND_OK / ZERO_CUSTOM_ENTRY。
 *
 * 装配与形态依据：
 * - faux 通道（SKILL.md §1.1）：`meta.faux` 声明式响应脚本；
 * - 会话切换 / 发送走真实用户路径（侧栏 `.session-item` 点击 + composer 输入 + `$` 文件浮层）；
 * - pi 会话文件取证 = <dataDir>/agent/sessions/<编码cwd目录>/<sessionId>.jsonl（pi
 *   SessionManager 落盘，AGENTS.md 关键规则 6：首条 user 消息即建文件）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { pollUntil, readRuntimeLog } from './lib-conn-datasync.mjs'

const USER_SENTINEL = 'IB-PROMPT-USER-1'
const TEXT_SENTINEL = 'IB-TEXT-1'
const TOOL_SENTINEL = 'IB-TOOL-BASH-OK'
/** `$` 文件引用 chip 的候选源文件（file segment → needsBackfill → u- 标记尾附）。 */
const TARGET_FILE = 'ib-target.txt'

/** clientUuid 形态（投递内核 / appendUser 的 `u-` + 36 hex，msg-id-mapper TAG_MATCH 同构）。 */
const CLIENT_UUID_RE = /^u-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** assistant durableKey 形态（host-internals 生成的 `a-` + uuid）。 */
const ASSISTANT_KEY_RE = /^a-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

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

/**
 * 定位 session JSONL。pi SessionManager 文件名 = `<fileTimestamp>_<sessionId>.jsonl`
 * （pi session-manager.js 实码，带毫秒时间戳前缀）——按「文件名含 sessionId」匹配，不按精确名。
 * 目录：<dataDir>/agent/sessions/<编码cwd>/（cwd 编码规则是 pi 内部实现，不进剧本——按会话
 * id 递归查找）。
 */
function findSessionJsonl(dataDir, sessionId) {
  const root = path.join(dataDir, 'agent', 'sessions')
  if (!fs.existsSync(root)) return null
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let names = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    const hit = names.find((n) => n.endsWith('.jsonl') && n.includes(sessionId))
    if (hit) return path.join(dir, hit)
    for (const n of names) {
      const full = path.join(dir, n)
      try {
        if (fs.statSync(full).isDirectory()) stack.push(full)
      } catch {
        /* 竞态删除跳过 */
      }
    }
  }
  return null
}

/** 读 session JSONL 的全部 entry（逐行 JSON.parse；坏行跳过——pi 写入中可能截断）。 */
function readSessionEntries(file) {
  const text = fs.readFileSync(file, 'utf8')
  const out = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      out.push(JSON.parse(line))
    } catch {
      /* 半写行跳过 */
    }
  }
  return out
}

/** entry 文本化（user / toolResult 的 content 两种形态）。 */
function entryText(entry) {
  const content = entry?.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
    .join('')
}

/** segments.json sidecar 的 clientUuid（renderer 提交时与乐观气泡 id 同值写入）。 */
function readSidecarClientUuid(dataDir, sessionId) {
  const file = path.join(dataDir, 'ext-sessions', sessionId, 'attachments', 'segments.json')
  if (!fs.existsSync(file)) return undefined
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : []
    const hit = entries.find((e) => Array.isArray(e?.segments) && e.segments.some((s) => s?.type === 'file'))
    return typeof hit?.clientUuid === 'string' ? hit.clientUuid : undefined
  } catch {
    return undefined
  }
}

export const meta = {
  id: 'chat-log-identity-bind',
  priority: 'P0',
  title: 'I1：bind 回填——durableKey 与用户气泡 key 同值、piEntryId 与 pi 文件 entry id 一致、零 custom entry',
  covers: ['chat.send', 'chat.stream', 'session.history', 'render.tool-call', 'evidence.logs'],
  requires: ['faux'],
  estimateSec: 420,
  faux: {
    responses: [
      {
        thinking: 'IB-THINK-1 先确认引用文件，再执行一条 bash 验证执行面。',
        text: `${TEXT_SENTINEL} 第一段：先看引用的目标文件，确认模块边界。`,
        toolCalls: [{ name: 'bash', args: { command: `echo ${TOOL_SENTINEL}` } }],
        stopReason: 'toolUse',
      },
      { text: `${TEXT_SENTINEL} 收尾结论：工具执行面已确认，回合可以结束。`, stopReason: 'stop' },
    ],
  },
  provable: [
    'user 消息：bind 记录存在，durableKey 与 UI 用户气泡 key 同值（segments.json sidecar 的 clientUuid = composer 乐观气泡 id），piEntryId = pi 会话文件该 user entry 的 id',
    'assistant 消息：message_end 记录带 durableKey = pi 文件 entry.message.taijiMsgId，且有 bind 记录且 piEntryId = pi 文件 entry.id',
    '分区内 durableKey 唯一（bind 记录按 durableKey 至多一条）',
    'pi 会话文件中零 taiji.client-msg-id custom entry、零 taiji:assistant-entry-id custom entry',
    'bash 工具结果经 pi 会话文件 toolResult entry 断言（回合内工具执行面覆盖）',
    'DOM 侧 user 气泡与 assistant 正文在场（排除「记录在、投影丢」假阳性）',
  ],
  notProvable: [
    'DOM 直接暴露消息 id（消息行无 id 承载属性）：「durableKey 与 UI 用户气泡 key 同值」取磁盘侧同一事实源——segments.json sidecar 的 clientUuid（renderer 提交时与 appendUser 的气泡 id 同值写入），不做 DOM id 注入',
    '折叠态下 agent 执行的 bash 工具输出 DOM 可见性（过程卡收进折叠）：工具覆盖面断在 pi 会话文件 toolResult entry 上',
    'bind 先于 message_end 记录到达的时序形态（runtime 发布序恒使 message_end 在前）：该边界由轻量探针 I2（packages/core/probes/chat-log/bind-conflict.mts）覆盖',
  ],
}

export async function run(ctx) {
  const { protocol, ev, log, instance, dataDir } = ctx
  const ui = ctx.ui
  const page = await instance.page()
  const gotchas = [
    'faux 每 assistant 轮消费一个 step；stopReason toolUse 执行工具后开下一轮，stop 终止回合',
    'u- 形态标记只由 renderer 的 needsBackfill 分支追加（消息含非 text/slash segment 时）——纯文本 prompt 只有内核裸标记，durableKey 退化为 m-<uuid>；故本剧本用 `$` 文件引用 chip 造出 file segment',
    'pi 会话文件按「文件名含 sessionId」递归查找（pi 文件名带毫秒时间戳前缀，不按精确名）',
    'DOM 不暴露消息 id：用户气泡 key 同值判定走 segments.json sidecar 的 clientUuid',
  ]
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-ib-'))
  fs.writeFileSync(path.join(cwd, TARGET_FILE), 'identity-bind probe target\n')
  log(`临时 cwd=${cwd}（含 ${TARGET_FILE}）`)

  try {
    // ── 段 1：建会话 + 激活 ────────────────────────────────────────────
    const created = await protocol.call('session.create', { cwd, label: 'chatlog-IB' }, { timeoutMs: 120_000 })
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
    await ui.click(`css=.session-item:has-text("chatlog-IB")`, { timeoutMs: 20_000 })
    ev.step({ step: 'ui.activate', channel: 'A', exitCode: 0, stats: { sid } })

    // ── 段 2：composer 真实用户路径发送（`$` 文件引用 chip + 正文）──────
    const since = protocol.events.length
    await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
    // `$` 打开文件浮层（四符号体系的 file 路），输入文件名过滤后点候选行 → file chip
    await page.keyboard.type('$', { delay: 20 })
    await page.waitForSelector('.pop-item', { timeoutMs: 30_000 })
    await page.keyboard.type(TARGET_FILE, { delay: 20 })
    await page.locator('.pop-item').filter({ hasText: TARGET_FILE }).first().click({ timeoutMs: 20_000 })
    // chip 后输入正文（chip 与正文之间由序列化层补分隔）
    await page.keyboard.type(`IB-PROMPT 开始身份绑定验收 ${USER_SENTINEL}`, { delay: 15 })
    const draftHasChip = await page.evaluate(() =>
      document.querySelector('[data-testid="composer-box"] .mention-file') !== null,
    )
    ev.assert('A: composer 草稿含 `$` 文件引用 chip（file segment 前提）', draftHasChip, {
      channel: 'A', expected: '.mention-file 在场', actual: draftHasChip,
    })
    await ui.click('testid=composer-send-btn', { timeoutMs: 20_000 })

    // 用户气泡在场（乐观气泡 = u-<clientUuid>，bind 的 durableKey 与它同值）
    await pollBody(page, (h) => h.includes(USER_SENTINEL), { timeoutMs: 60_000, label: '用户气泡在场' })
    await pollBody(page, (h) => h.includes(TEXT_SENTINEL), { timeoutMs: 120_000, label: '首段正文流式启动' })
    ev.step({ step: 'chat.stream.started', channel: 'A', exitCode: 0, stats: { sid } })

    // ── 段 3：等回合结束 ───────────────────────────────────────────────
    const end = await protocol.waitTurnEnd(sid, { since, timeoutMs: 240_000 })
    ev.assert('A: 回合正常落成（message.complete 非 error）', end.ok === true, {
      channel: 'A',
      expected: 'message.complete',
      actual: `${end.type} ${JSON.stringify(end.payload?.stopReason ?? '')}`,
    })

    // ── 段 4：logDump 侧的 bind 记录 ───────────────────────────────────
    const dump = await protocol.call('session.logDump', { sessionId: sid }, { timeoutMs: 60_000 })
    const records = Array.isArray(dump.records) ? dump.records : []
    const bindRecords = records.filter((r) => r.kind === 'bind')
    const messageEndRecords = records.filter((r) => r.kind === 'message_end')
    ev.assert('C: logDump 有 bind 记录（identity-bind 生产点已接线）', bindRecords.length >= 2, {
      channel: 'C',
      expected: '>= 2（user + assistant）',
      actual: bindRecords.length,
    })
    ev.assert('C: logDump 有 message_end 记录（对照基准）', messageEndRecords.length >= 2, {
      channel: 'C', expected: '>= 2', actual: messageEndRecords.length,
    })

    // 分区内 durableKey 唯一（契约：durable key 分区内至多一次）
    const durableKeys = bindRecords.map((r) => r.payload?.durableKey)
    ev.assert('C: 分区内 durableKey 唯一', new Set(durableKeys).size === durableKeys.length, {
      channel: 'C',
      expected: 'unique',
      actual: `${durableKeys.length} 条 / ${new Set(durableKeys).size} 个不同值`,
    })

    // ── 段 5：UI 用户气泡 key（segments.json sidecar 的 clientUuid）──────
    const history = await protocol.call('session.history', { sessionId: sid }, { timeoutMs: 60_000 })
    const historyMessages = Array.isArray(history.messages) ? history.messages : []
    const userMessage = historyMessages.find(
      (m) => m.role === 'user' && JSON.stringify(m.content ?? '').includes(USER_SENTINEL),
    )
    ev.assert('A: session.history 快照含该 user 消息（UI 渲染源）', userMessage !== undefined, {
      channel: 'A', expected: `content 含 ${USER_SENTINEL}`, actual: `${historyMessages.length} 条消息`,
    })
    const clientUuid = readSidecarClientUuid(dataDir, sid)
    ev.assert('A: segments.json sidecar 记下 clientUuid（= composer 乐观气泡 key）', clientUuid !== undefined, {
      channel: 'A', expected: 'clientUuid 非空', actual: String(clientUuid),
    })
    ev.assert('A: user 消息 durableKey 是 clientUuid 形态（= UI 用户气泡 key）', CLIENT_UUID_RE.test(userMessage?.durableKey ?? ''), {
      channel: 'A',
      expected: 'u-<36hex>',
      actual: String(userMessage?.durableKey),
    })
    ev.assert('C: durableKey 与 UI 用户气泡 key 同值（= sidecar clientUuid）', userMessage?.durableKey === clientUuid, {
      channel: 'C',
      expected: clientUuid,
      actual: String(userMessage?.durableKey),
    })

    const userBind = bindRecords.find((r) => r.payload?.durableKey === clientUuid)
    ev.assert('C: bind 记录 durableKey 与 UI 用户气泡 key 同值', userBind !== undefined, {
      channel: 'C',
      expected: clientUuid,
      actual: durableKeys.join(', '),
    })

    // assistant：message_end 记录带 durableKey + bind 记录
    const assistantEnds = messageEndRecords.filter((r) => r.payload?.entry?.message?.role === 'assistant')
    const assistantDurableKeys = assistantEnds.map((r) => r.payload?.durableKey).filter((k) => typeof k === 'string')
    ev.assert('C: 每个 assistant message_end 记录带 durableKey', assistantEnds.length > 0 && assistantDurableKeys.length === assistantEnds.length, {
      channel: 'C',
      expected: `全部 ${assistantEnds.length} 条带 durableKey`,
      actual: `${assistantDurableKeys.length}/${assistantEnds.length}`,
    })
    ev.assert('C: assistant durableKey 是扩展生成的 a-<uuid> 形态', assistantDurableKeys.every((k) => ASSISTANT_KEY_RE.test(k)), {
      channel: 'C', expected: 'a-<uuid>', actual: assistantDurableKeys.join(', '),
    })
    const assistantBindCount = assistantDurableKeys.filter((k) => bindRecords.some((r) => r.payload?.durableKey === k)).length
    ev.assert('C: 每个 assistant 有 bind 记录', assistantBindCount === assistantDurableKeys.length, {
      channel: 'C',
      expected: assistantDurableKeys.length,
      actual: assistantBindCount,
    })

    // ── 段 6：pi 会话文件取证（piEntryId 对齐 + 零 custom entry）──────────
    const sessionFile = findSessionJsonl(dataDir, sid)
    ev.assert('C: pi 会话文件在场（首条 user 消息即建文件）', sessionFile !== null, {
      channel: 'C', expected: '<dataDir>/agent/sessions/<编码cwd>/<sid>.jsonl', actual: String(sessionFile),
    })
    const entries = sessionFile === null ? [] : readSessionEntries(sessionFile)
    ev.assert('C: pi 会话文件有 entry', entries.length > 0, {
      channel: 'C', expected: '> 0', actual: entries.length,
    })

    // user entry：message.taijiMsgId = durableKey，entry.id = bind.piEntryId
    const userEntryHit = entries.find(
      (e) => e.type === 'message' && e.message?.role === 'user' && e.message?.taijiMsgId === clientUuid,
    )
    ev.assert('C: pi 文件中 user entry 带 taijiMsgId = durableKey', userEntryHit !== undefined, {
      channel: 'C',
      expected: `entry.message.taijiMsgId = ${clientUuid}`,
      actual: entries.filter((e) => e.type === 'message' && e.message?.role === 'user').map((e) => e.message?.taijiMsgId).join(', '),
    })
    ev.assert('C: bind.piEntryId = pi 文件 user entry.id', userEntryHit !== undefined && userEntryHit.id === userBind?.payload?.piEntryId, {
      channel: 'C',
      expected: String(userBind?.payload?.piEntryId),
      actual: String(userEntryHit?.id),
    })

    // assistant entry：taijiMsgId = durableKey，entry.id = bind.piEntryId
    const assistantEntryHits = entries.filter(
      (e) => e.type === 'message' && e.message?.role === 'assistant' && assistantDurableKeys.includes(e.message?.taijiMsgId),
    )
    ev.assert('C: pi 文件中每个 assistant entry 带 taijiMsgId = durableKey', assistantEntryHits.length === assistantDurableKeys.length, {
      channel: 'C',
      expected: assistantDurableKeys.length,
      actual: assistantEntryHits.length,
    })
    const assistantBindIdsMatch = assistantEntryHits.every((e) => {
      const bind = bindRecords.find((r) => r.payload?.durableKey === e.message?.taijiMsgId)
      return bind !== undefined && bind.payload?.piEntryId === e.id
    })
    ev.assert('C: assistant bind.piEntryId = pi 文件 entry.id', assistantEntryHits.length > 0 && assistantBindIdsMatch, {
      channel: 'C',
      expected: '逐条相等',
      actual: assistantEntryHits.map((e) => `${e.message?.taijiMsgId}→${e.id}`).join(', '),
    })

    // bash 工具结果（toolResult entry 形态；折叠态下工具输出不进 DOM）
    const toolResultHit = entries.find((e) => e.type === 'message' && e.message?.role === 'toolResult' && entryText(e).includes(TOOL_SENTINEL))
    ev.assert('C: bash 工具结果落 pi 会话文件（toolResult entry 含哨兵）', toolResultHit !== undefined, {
      channel: 'C',
      expected: `toolResult 含 ${TOOL_SENTINEL}`,
      actual: entries.filter((e) => e.type === 'message' && e.message?.role === 'toolResult').map((e) => entryText(e).slice(0, 40)).join(' | '),
    })
    const toolCallRecords = records.filter((r) => r.kind === 'tool_call_start' || r.kind === 'tool_call_end')
    ev.assert('C: 日志侧有工具运行态记录（tool_call_start / end）', toolCallRecords.length >= 2, {
      channel: 'C', expected: '>= 2', actual: toolCallRecords.length,
    })

    // 零 custom entry（identity-bind 退役了 taiji.client-msg-id 写入路径）
    const customEntries = entries.filter((e) => e.type === 'custom')
    const clientMsgIdEntries = customEntries.filter((e) => e.customType === 'taiji.client-msg-id')
    const assistantEntryIdEntries = customEntries.filter((e) => e.customType === 'taiji:assistant-entry-id')
    ev.assert('C: pi 文件零 taiji.client-msg-id custom entry（旧写入路径已退役）', clientMsgIdEntries.length === 0, {
      channel: 'C', expected: 0, actual: clientMsgIdEntries.length,
    })
    ev.assert('C: pi 文件零 taiji:assistant-entry-id custom entry', assistantEntryIdEntries.length === 0, {
      channel: 'C', expected: 0, actual: assistantEntryIdEntries.length,
    })

    // ── 段 7：DOM 侧投影仍在（排除「记录在、投影丢」）───────────────────
    const domHits = await page.evaluate((needles) => {
      const html = document.body.innerHTML
      return Object.fromEntries(needles.map((n) => [n, html.includes(n)]))
    }, [USER_SENTINEL, TEXT_SENTINEL])
    const domOk = domHits[USER_SENTINEL] === true && domHits[TEXT_SENTINEL] === true
    ev.assert('A: DOM 侧 user 气泡 + assistant 正文同场', domOk, {
      channel: 'A',
      expected: `${USER_SENTINEL} 与 ${TEXT_SENTINEL} 同场`,
      actual: JSON.stringify(domHits),
    })

    // ── 段 8：证据附件 ─────────────────────────────────────────────────
    ev.attach('bind-records', JSON.stringify(bindRecords, null, 2))
    ev.attach('durable-key-map', JSON.stringify({
      clientUuid,
      userDurableKey: userMessage?.durableKey ?? null,
      userPiEntryId: userBind?.payload?.piEntryId ?? null,
      assistantDurableKeys,
      historyUserMessageId: userMessage?.id ?? null,
      sessionFile,
    }, null, 2))
    ev.attach('pi-session-entry-shape', JSON.stringify(
      entries.map((e) => ({
        type: e.type,
        id: e.id,
        ...(e.customType !== undefined ? { customType: e.customType } : {}),
        ...(e.message?.role !== undefined ? { role: e.message.role } : {}),
        ...(e.message?.taijiMsgId !== undefined ? { taijiMsgId: e.message.taijiMsgId } : {}),
      })),
      null,
      2,
    ))
    ev.attach('logDump-summary', JSON.stringify({
      sid,
      epoch: dump.epoch,
      watermark: dump.watermark,
      records: records.length,
      kinds: records.reduce((acc, r) => ({ ...acc, [r.kind]: (acc[r.kind] ?? 0) + 1 }), {}),
      bindRecords: bindRecords.length,
      customEntries: customEntries.length,
      sessionFile,
    }, null, 2))
    await ui.screenshot('i1-final')

    log('BIND_OK')
    log('ZERO_CUSTOM_ENTRY')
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
