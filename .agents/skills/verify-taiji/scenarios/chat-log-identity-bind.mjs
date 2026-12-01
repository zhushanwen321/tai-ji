/**
 * chat-log-identity-bind —— 真机 F-I1（docs/chat-log-filelog/acceptance.md F-I1 行）。
 *
 * faux 一轮 toolUse + text，composer 真实路径带 file segment。验证：
 * - live assistant message_start key 与 history assistant id 一致；
 * - live user message_end key = u-<clientUuid>，history user id 同值且无 u-u-；
 * - 每条 history 消息 piEntryId 对应 pi 文件 entry.id；
 * - pi 文件零 taijiMsgId / taijiEntryId / taiji:assistant-entry-id；
 * - 每条带标记 user 至多一条 taiji.client-msg-id custom entry；
 * - 乐观 user 气泡最终恰一份，Trace 视图能定位 live 消息。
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
  title: 'F-I1：live/reload user key 一致、piEntryId 对齐、消息体零身份字段、U1 custom entry 至多一条',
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
    'live assistant message_start key 与 history assistant id 一致，history.piEntryId 等于文件 entry.id',
    'live user message_end key = u-<clientUuid>，history user id 同值且无 u-u-',
    'segments.json sidecar clientUuid 与 live/reload user key 同值',
    'pi 文件零 taijiMsgId / taijiEntryId / taiji:assistant-entry-id',
    '每条带标记 user 至多一条 taiji.client-msg-id custom entry，且无其它身份映射 customType',
    '乐观 user 气泡最终恰一份，Trace 视图能定位 live 消息',
    'bash 工具结果落 pi 会话文件 toolResult entry',
  ],
  notProvable: [
    'DOM 不暴露消息 id：user key 同值判定取协议帧、history 与 segments.json sidecar',
    '折叠态下 bash 工具输出 DOM 可见性：工具覆盖面断在 pi 会话文件 toolResult entry',
  ],
}

export async function run(ctx) {
  const { protocol, ev, log, instance, dataDir } = ctx
  const ui = ctx.ui
  const page = await instance.page()
  const gotchas = [
    'faux 每 assistant 轮消费一个 step；stopReason toolUse 执行工具后开下一轮，stop 终止回合',
    'u- 形态标记只由 renderer 的 needsBackfill 分支追加（消息含非 text/slash segment 时）——纯文本 prompt 只有内核裸标记，live user key 退化为 m-<uuid>；故本剧本用 `$` 文件引用 chip 造出 file segment',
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
    const switched = await protocol.call('session.switch', { sessionId: sid }, { replyType: 'session.switched', timeoutMs: 120_000 })
    ev.assert('A: 会话按 sid 激活', switched?.sessionId === sid, {
      channel: 'A', expected: sid, actual: String(switched?.sessionId),
    })
    try {
      await ui.click(`css=.session-item[data-session-id="${sid}"]`, { timeoutMs: 20_000 })
    } catch {
      await ui.click('css=[data-testid="default-project-head"]', { timeoutMs: 10_000 })
      await ui.click(`css=.session-item[data-session-id="${sid}"]`, { timeoutMs: 20_000 })
    }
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

    // 用户气泡在场（乐观气泡 = u-<clientUuid>，与 live/reload key 同值）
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

    // ── 段 4：live 协议帧 key ────────────────────────────────────────────
    const liveEvents = protocol.events.slice(since)
    const liveAssistantKeys = liveEvents
      .filter((event) => event.type === 'message.message_start' && typeof event.payload?.key === 'string')
      .map((event) => event.payload.key)
    const liveUserEnds = liveEvents.filter((event) => event.type === 'message.message_end'
      && event.payload?.entry?.message?.role === 'user')
    ev.assert('C: live assistant message_start key 在场', liveAssistantKeys.length >= 2, {
      channel: 'C', expected: '>=2', actual: liveAssistantKeys.join(', '),
    })
    ev.assert('C: live assistant key 是 a-<uuid> 形态', liveAssistantKeys.every((key) => ASSISTANT_KEY_RE.test(key)), {
      channel: 'C', expected: 'a-<uuid>', actual: liveAssistantKeys.join(', '),
    })
    ev.assert('C: live user message_end key 是 u- 形态', liveUserEnds.length === 1
      && CLIENT_UUID_RE.test(liveUserEnds[0]?.payload?.key ?? ''), {
      channel: 'C', expected: 'u-<36hex>', actual: String(liveUserEnds[0]?.payload?.key),
    })
    const liveUserKey = liveUserEnds[0]?.payload?.key

    // ── 段 5：history key 与 live key / sidecar 同值 ─────────────────────
    const history = await protocol.call('session.history', { sessionId: sid }, { timeoutMs: 60_000 })
    const historyMessages = Array.isArray(history.messages) ? history.messages : []
    const userMessage = historyMessages.find(
      (message) => message.role === 'user' && JSON.stringify(message.content ?? '').includes(USER_SENTINEL),
    )
    ev.assert('A: session.history 快照含该 user 消息（UI 渲染源）', userMessage !== undefined, {
      channel: 'A', expected: `content 含 ${USER_SENTINEL}`, actual: `${historyMessages.length} 条消息`,
    })
    const clientUuid = readSidecarClientUuid(dataDir, sid)
    ev.assert('A: segments.json sidecar 记下 clientUuid（= composer 乐观气泡 key）', clientUuid !== undefined, {
      channel: 'A', expected: 'clientUuid 非空', actual: String(clientUuid),
    })
    ev.assert('C: live user key = sidecar clientUuid', liveUserKey === clientUuid, {
      channel: 'C', expected: clientUuid, actual: String(liveUserKey),
    })
    ev.assert('C: reload user id = live user key，且无 u-u-', userMessage?.id === liveUserKey
      && !String(userMessage?.id).startsWith('u-u-'), {
      channel: 'C', expected: liveUserKey, actual: String(userMessage?.id),
    })

    const assistantMessages = historyMessages.filter((message) => message.role === 'assistant')
    ev.assert('C: history assistant id 集合等于 live message_start key 集合',
      assistantMessages.length === liveAssistantKeys.length
      && assistantMessages.every((message) => liveAssistantKeys.includes(message.id)), {
      channel: 'C',
      expected: liveAssistantKeys.join(', '),
      actual: assistantMessages.map((message) => message.id).join(', '),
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

    const userEntryHit = entries.find((entry) => entry.type === 'message'
      && entry.message?.role === 'user' && entryText(entry).includes(USER_SENTINEL))
    ev.assert('C: pi 文件中带标记 user entry 在场', userEntryHit !== undefined, {
      channel: 'C', expected: `content 含 ${USER_SENTINEL}`, actual: userEntryHit === undefined ? 'not found' : userEntryHit.id,
    })
    const clientMsgIdEntries = entries.filter((entry) => entry.type === 'custom'
      && entry.customType === 'taiji.client-msg-id'
      && entry.data?.userEntryId === userEntryHit?.id)
    ev.assert('C: 每条带标记 user 至多一条 taiji.client-msg-id custom entry', clientMsgIdEntries.length === 1, {
      channel: 'C', expected: 1, actual: clientMsgIdEntries.length,
    })
    ev.assert('C: U1 custom entry clientUuid 与 live/reload key 同值', clientMsgIdEntries[0]?.data?.clientUuid === liveUserKey, {
      channel: 'C', expected: liveUserKey, actual: String(clientMsgIdEntries[0]?.data?.clientUuid),
    })
    const entryById = new Map(entries.filter((entry) => typeof entry.id === 'string').map((entry) => [entry.id, entry]))
    const piEntryIdMismatches = historyMessages.filter((message) => {
      const entry = entryById.get(message.piEntryId)
      return entry === undefined || entry.message?.role !== message.role
    })
    ev.assert('C: 每条 history 消息 piEntryId 指向同 role 的 pi 文件 entry', piEntryIdMismatches.length === 0, {
      channel: 'C', expected: '0 mismatches', actual: piEntryIdMismatches.map((message) => message.id).join(', '),
    })

    // bash 工具结果（toolResult entry 形态；折叠态下工具输出不进 DOM）
    const toolResultHit = entries.find((e) => e.type === 'message' && e.message?.role === 'toolResult' && entryText(e).includes(TOOL_SENTINEL))
    ev.assert('C: bash 工具结果落 pi 会话文件（toolResult entry 含哨兵）', toolResultHit !== undefined, {
      channel: 'C',
      expected: `toolResult 含 ${TOOL_SENTINEL}`,
      actual: entries.filter((e) => e.type === 'message' && e.message?.role === 'toolResult').map((e) => entryText(e).slice(0, 40)).join(' | '),
    })
    const rawSessionText = fs.readFileSync(sessionFile, 'utf8')
    ev.assert('C: pi 文件零 taijiMsgId 消息体字段', !rawSessionText.includes('taijiMsgId'), {
      channel: 'C', expected: '0 hits', actual: rawSessionText.includes('taijiMsgId') || rawSessionText.includes('taijiEntryId') ? 'found' : 'absent',
    })
    ev.assert('C: pi 文件零 taijiEntryId 消息体字段', !rawSessionText.includes('taijiEntryId'), {
      channel: 'C', expected: '0 hits', actual: rawSessionText.includes('taijiMsgId') || rawSessionText.includes('taijiEntryId') ? 'found' : 'absent',
    })
    const customEntries = entries.filter((entry) => entry.type === 'custom')
    const assistantEntryIdEntries = customEntries.filter((entry) => entry.customType === 'taiji:assistant-entry-id')
    ev.assert('C: pi 文件零 taiji:assistant-entry-id custom entry', assistantEntryIdEntries.length === 0, {
      channel: 'C', expected: 0, actual: assistantEntryIdEntries.length,
    })
    const otherIdentityEntries = customEntries.filter((entry) => entry.customType !== 'taiji.client-msg-id'
      && /(?:msg-id|entry-id|identity)/i.test(String(entry.customType)))
    ev.assert('C: 无其它身份映射 customType 写入', otherIdentityEntries.length === 0, {
      channel: 'C', expected: 0, actual: otherIdentityEntries.map((entry) => entry.customType).join(', '),
    })

    const streamText = await page.locator('[data-testid="message-stream"]').innerText()
    const userBubbleCount = streamText.split(USER_SENTINEL).length - 1
    ev.assert('A: 乐观 user 气泡按 live key 恰好收口为一份', userBubbleCount === 1, {
      channel: 'A', expected: 1, actual: userBubbleCount,
    })

    await ui.click('testid=trace-view-toggle-trace', { timeoutMs: 20_000 })
    await pollUntil(async () => (await page.locator('[data-testid^="trace-row-"]').count()) > 0 ? true : null, {
      timeoutMs: 60_000, intervalMs: 250, label: 'Trace 行在场',
    }).then(() => true).catch(() => false)
    await page.locator('[data-kind="ASSISTANT"]').first().click({ timeoutMs: 20_000 })
    const traceText = await pollBody(page, (html) => html.includes(TEXT_SENTINEL) ? html : null, {
      timeoutMs: 60_000, label: 'Trace inspector 定位 live 消息正文',
    }).then((html) => html).catch(() => '')
    ev.assert('A: Trace 视图能定位 live 消息正文', traceText.includes(TEXT_SENTINEL), {
      channel: 'A', expected: `Trace inspector 含 ${TEXT_SENTINEL}`, actual: traceText ? '在场' : '未在场',
    })
    await ui.click('testid=trace-view-toggle-chat', { timeoutMs: 20_000 })
    await pollBody(page, (html) => html.includes(USER_SENTINEL), { timeoutMs: 30_000, label: '切回对话视图' })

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
    ev.attach('identity-key-map', JSON.stringify({
      clientUuid,
      liveUserKey,
      reloadUserKey: userMessage?.id ?? null,
      userPiEntryId: userMessage?.piEntryId ?? null,
      liveAssistantKeys,
      historyAssistantKeys: assistantMessages.map((message) => message.id),
      sessionFile,
    }, null, 2))
    ev.attach('pi-session-entry-shape', JSON.stringify(
      entries.map((entry) => ({
        type: entry.type,
        id: entry.id,
        ...(entry.customType !== undefined ? { customType: entry.customType } : {}),
        ...(entry.message?.role !== undefined ? { role: entry.message.role } : {}),
        ...(entry.data?.clientUuid !== undefined ? { clientUuid: entry.data.clientUuid, userEntryId: entry.data.userEntryId } : {}),
      })),
      null,
      2,
    ))
    ev.attach('logDump-summary', JSON.stringify({
      sid,
      watermark: history.watermark,
      pathVersion: history.pathVersion,
      confirms: (await protocol.call('session.logDump', { sessionId: sid }, { timeoutMs: 60_000 })).confirms?.length ?? 0,
      customEntries: customEntries.length,
      sessionFile,
    }, null, 2))
    await ui.screenshot('i1-final')

    log('ALIAS_OK')
    log('ZERO_FILE_MARKER')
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
