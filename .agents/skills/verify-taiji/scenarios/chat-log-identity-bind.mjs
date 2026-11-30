/**
 * chat-log-identity-bind —— 真机 I1（docs/chat-log/acceptance.md I1 行）。
 *
 * 场景：faux 实例跑一轮含 toolUse + text 的回合（composer 真实用户路径下发带哨兵的
 * prompt，投递内核自动附 `<!--taiji:msg:u-<clientUuid>-->` 标记）；回合结束后：
 * - `session.logDump` 中有 `bind` 记录，durableKey 与 UI 用户气泡 key 同值、piEntryId 与
 *   pi 会话文件中该 user entry 的 id 一致；
 * - 每个 assistant `message_end` 记录带 durableKey = pi 文件 `entry.message.taijiMsgId`，
 *   且 assistant 也有 bind 记录（piEntryId = pi 文件 entry.id）；
 * - 分区内 durableKey 唯一（至多一次）；
 * - pi 会话文件中零 `taiji:assistant-entry-id` / 零新增 `taiji.client-msg-id` custom entry。
 *
 * 断言口径（design.md 契约要点 6 / api.md「消息体字段」节）：
 * - durableKey 的来源是 host-internals 的 pi `message_end` **替换钩子**写进消息体的
 *   `taijiMsgId`（随 entry 持久化）——runtime 只透传，不做任何 join；
 * - piEntryId 的来源是 host-internals `agent_end` 钩子按对象身份在
 *   `ctx.sessionManager.getBranch()` 查到的 entry id，随 public `agent_end` 帧到达；
 * - 「UI 用户气泡 key」= composer 路径的乐观气泡 id（`u-<clientUuid>`，投递内核
 *   withDeliveryMarker 与 appendUser 同源）。DOM 不暴露消息 id（无 id 承载属性），故
 *   同值判定经两条协议级证据合取：① `session.history` 快照里该 user 消息的 durableKey
 *   （快照即 UI 的渲染源）；② durableKey 的 `u-<36hex>` 形态 = clientUuid 原形。
 *
 * 退出标记（acceptance 预期列）：BIND_OK / ZERO_CUSTOM_ENTRY。
 *
 * 装配与形态依据：
 * - faux 通道（SKILL.md §1.1）：`meta.faux` 声明式响应脚本；
 * - 会话切换 / 发送走真实用户路径（侧栏 `.session-item` 点击 + composer 输入）；
 * - pi 会话文件取证 = <dataDir>/agent/sessions/**/<sessionId>.jsonl（pi SessionManager
 *   落盘，AGENTS.md 关键规则 6：首条 user 消息即建文件）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { pollUntil, readRuntimeLog } from './lib-conn-datasync.mjs'

const USER_SENTINEL = 'IB-PROMPT-USER-1'
const TEXT_SENTINEL = 'IB-TEXT-1'
const TOOL_SENTINEL = 'IB-TOOL-BASH-OK'

/** clientUuid 形态（投递内核 withDeliveryMarker 的 `u-` + 36 hex，msg-id-mapper TAG_MATCH 同构）。 */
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

export const meta = {
  id: 'chat-log-identity-bind',
  priority: 'P0',
  title: 'I1：bind 回填——durableKey 与用户气泡 key 同值、piEntryId 与 pi 文件 entry id 一致、零 custom entry',
  covers: ['chat.send', 'chat.stream', 'session.history', 'render.tool-call', 'evidence.logs'],
  requires: ['faux'],
  estimateSec: 360,
  faux: {
    responses: [
      {
        thinking: 'IB-THINK-1 先确认目录与入口文件，再执行一条 bash 验证执行面。',
        text: `${TEXT_SENTINEL} 第一段：先读目录与入口文件，确认模块边界。`,
        toolCalls: [{ name: 'bash', args: { command: `echo ${TOOL_SENTINEL}` } }],
        stopReason: 'toolUse',
      },
      { text: `${TEXT_SENTINEL} 收尾结论：工具执行面已确认，回合可以结束。`, stopReason: 'stop' },
    ],
  },
  provable: [
    'user 消息：bind 记录存在，durableKey 与 UI 用户气泡 key 同值（快照消息 durableKey + clientUuid 形态合取），piEntryId = pi 会话文件该 user entry 的 id',
    'assistant 消息：message_end 记录带 durableKey = pi 文件 entry.message.taijiMsgId，且有 bind 记录且 piEntryId = pi 文件 entry.id',
    '分区内 durableKey 唯一（bind 记录按 durableKey 至多一条）',
    'pi 会话文件中零 taiji:assistant-entry-id custom entry、零 taiji.client-msg-id custom entry',
    'DOM 侧 user 气泡与 assistant 正文在场（排除「记录在、投影丢」假阳性）',
  ],
  notProvable: [
    'DOM 直接暴露消息 id（消息行无 id 承载属性）：「durableKey 与 UI 用户气泡 key 同值」经 session.history 快照消息的 durableKey（快照即 UI 渲染源）+ clientUuid 形态两条协议级证据合取，不做 DOM id 注入',
    'bind 记录先于 message_end 记录到达的时序形态（runtime 发布序恒使 message_end 在前）：该边界由轻量探针 I2（packages/core/probes/chat-log/bind-conflict.mts）覆盖',
  ],
}

export async function run(ctx) {
  const { protocol, ev, log, instance, dataDir } = ctx
  const ui = ctx.ui
  const page = await instance.page()
  const gotchas = [
    'faux 每 assistant 轮消费一个 step；stopReason toolUse 执行工具后开下一轮，stop 终止回合',
    'pi 会话文件按「文件名含 sessionId」递归查找（pi 文件名带毫秒时间戳前缀，不按精确名）',
    'DOM 不暴露消息 id：用户气泡 key 同值判定走 session.history 快照 durableKey + clientUuid 形态',
  ]
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-ib-'))
  log(`临时 cwd=${cwd}`)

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

    // ── 段 2：composer 真实用户路径发送（投递内核自动附 clientUuid 标记）────
    const since = protocol.events.length
    await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
    await page.keyboard.type(`IB-PROMPT 开始身份绑定验收 ${USER_SENTINEL}`, { delay: 15 })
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

    // ── 段 5：UI 用户气泡 key（session.history 快照 = UI 渲染源）─────────
    const history = await protocol.call('session.history', { sessionId: sid }, { timeoutMs: 60_000 })
    const historyMessages = Array.isArray(history.messages) ? history.messages : []
    const userMessage = historyMessages.find(
      (m) => m.role === 'user' && JSON.stringify(m.content ?? '').includes(USER_SENTINEL),
    )
    ev.assert('A: session.history 快照含该 user 消息（UI 渲染源）', userMessage !== undefined, {
      channel: 'A', expected: `content 含 ${USER_SENTINEL}`, actual: `${historyMessages.length} 条消息`,
    })
    const userDurableKey = userMessage?.durableKey
    ev.assert('A: user 消息 durableKey 是 clientUuid 形态（= composer 乐观气泡 key 原形）', CLIENT_UUID_RE.test(userDurableKey ?? ''), {
      channel: 'A',
      expected: 'u-<36hex>',
      actual: String(userDurableKey),
    })

    const userBind = bindRecords.find((r) => r.payload?.durableKey === userDurableKey)
    ev.assert('C: bind 记录 durableKey 与 UI 用户气泡 key 同值', userBind !== undefined, {
      channel: 'C',
      expected: userDurableKey,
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
      channel: 'C', expected: '<dataDir>/agent/sessions/**/<sid>.jsonl', actual: String(sessionFile),
    })
    const entries = sessionFile === null ? [] : readSessionEntries(sessionFile)
    ev.assert('C: pi 会话文件有 entry', entries.length > 0, {
      channel: 'C', expected: '> 0', actual: entries.length,
    })

    // user entry：message.taijiMsgId = durableKey，entry.id = bind.piEntryId
    const userEntryHit = entries.find(
      (e) => e.type === 'message' && e.message?.role === 'user' && e.message?.taijiMsgId === userDurableKey,
    )
    ev.assert('C: pi 文件中 user entry 带 taijiMsgId = durableKey', userEntryHit !== undefined, {
      channel: 'C',
      expected: `entry.message.taijiMsgId = ${userDurableKey}`,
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
    const domOk = await pollBody(
      page,
      (h) => h.includes(USER_SENTINEL) && h.includes(TEXT_SENTINEL) && h.includes(TOOL_SENTINEL),
      { timeoutMs: 60_000, label: 'user 气泡 / assistant 正文 / bash 执行行同场' },
    ).then(() => true).catch(() => false)
    ev.assert('A: DOM 侧 user 气泡 + assistant 正文 + bash 执行行同场', domOk, {
      channel: 'A', expected: '三哨兵同场', actual: domOk ? 'ok' : 'missing',
    })

    // ── 段 8：证据附件 ─────────────────────────────────────────────────
    ev.attach('bind-records', JSON.stringify(bindRecords, null, 2))
    ev.attach('durable-key-map', JSON.stringify({
      userDurableKey,
      userPiEntryId: userBind?.payload?.piEntryId ?? null,
      assistantDurableKeys,
      historyUserMessageId: userMessage?.id ?? null,
      historyUserDurableKey: userDurableKey ?? null,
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
