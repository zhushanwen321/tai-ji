#!/usr/bin/env node
/**
 * chat-log-revoke-refresh —— 真机 S1（docs/chat-log/acceptance.md S1 行）。
 *
 * 场景：faux 实例落成两个回合后撤回第二回合 user；断言撤回点之后消失、之前零重复、
 * 原文回填草稿；撤回后 logDump/history 的 pathVersion.n 与 watermark 各 +1，leafEntryId
 * 等于文件末行 entry.id，并产生 reason=revoke 的重同步诊断记录。
 *
 * 机制链（revoke → 文件 → 投影）：
 * - `RevokeOrchestrator.revokeMessage` 成功（pi navigateTree 回退 + label entry 落文件尾）；
 * - TailReader 观察到新路径/文件尾推进，pathVersion.n 与 watermark 各 +1；
 * - renderer 收到成功回执后以 reason=revoke 主动拉 history，core 按新 pathVersion 整体替换。
 *
 * 断言口径：
 * - 哨兵收集根 = `[data-testid="message-stream"]`；撤回原文回填 composer，不计入消息流；
 * - runtime 侧证据 = logDump/history 的 pathVersion.n、watermark、leafEntryId + reason=revoke 诊断行。
 *
 * 退出标记（acceptance 预期列）：REVOKE_REFRESH_OK。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { pollUntil, readRuntimeLog } from './lib-conn-datasync.mjs'

/** 两个回合的正文哨兵（回合 2 被撤回：其 user/assistant 哨兵都应消失）。 */
const TEXT_SENTINEL_1 = 'S1-TEXT-1'
const TEXT_SENTINEL_2 = 'S1-TEXT-2'
/** 撤回点之前的判据哨兵（回合 1 的 user 提示词）。 */
const PROMPT_SENTINEL_1 = 'S1-PROMPT-1'
const PROMPT_SENTINEL_2 = 'S1-PROMPT-2'

export const meta = {
  id: 'chat-log-revoke-refresh',
  priority: 'P0',
  title: 'F-S3：撤回后刷新——pathVersion.n/watermark 各 +1，leafEntryId 等于文件末行',
  covers: ['chat.revoke', 'chat.send', 'session.history', 'chat.reload-equiv', 'evidence.logs'],
  requires: ['faux'],
  estimateSec: 300,
  faux: {
    tps: 6,
    responses: [
      { text: 'S1-TEXT-1 第一回合的回复：这一回合在撤回点之前，撤回后仍应恰一份。', stopReason: 'stop' },
      { text: 'S1-TEXT-2 第二回合的回复：这一整个回合会被撤回，正文与用户气泡都应消失。', stopReason: 'stop' },
    ],
  },
  provable: [
    '撤回成功（UI 驱动：user 气泡消失 + 原文回填 composer 草稿）',
    '撤回点之后消失（第二回合的 user/assistant 哨兵不在消息流）',
    '撤回点之前零重复（第一回合的 user/assistant 哨兵在消息流各恰一份）',
    '重同步诊断记录 reason=revoke + 撤回后 history 快照带新 pathVersion/watermark/leafEntryId',
    'pathVersion.n 与 watermark 各较撤回前 +1，leafEntryId 等于文件末行 entry.id',
  ],
  notProvable: [
    '「模型上下文是否真的不再引用被撤内容」——faux 不读上下文，只能间接（下一轮回复不提及）；pi 侧 entry 树回退由 runtime 七步编排的 get_entries 校验承载',
    '撤回后 notice 记录的一次性语义（revoke 重种子从文件读、pi 无 notice entry → notices 段为空）：本剧本不触发 notice 面，该语义归 T2/R3 覆盖面',
  ],
}

/** 消息流内元素直接文本子节点包含 needle 的次数（F2 收集根口径）。 */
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

/** 在侧栏点击指定 label 的 session 行（真实用户路径；分组可能折叠，未现时先展开）。 */
async function clickSessionItem(ui, label) {
  try {
    await ui.click(`css=.session-item:has-text("${label}")`, { timeoutMs: 10_000 })
  } catch {
    await ui.click('css=[data-testid="default-project-head"]', { timeoutMs: 10_000 })
    await ui.click(`css=.session-item:has-text("${label}")`, { timeoutMs: 20_000 })
  }
}

/** body innerHTML 条件轮询。 */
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
  const ui = ctx.ui
  const page = await instance.page()
  const gotchas = [
    'revoke 的 targetId 两套空间（live 乐观气泡 u-<clientUuid> / reload 后 pi entryId）：UI 驱动最稳——按钮内部选对 id，协议直发要自己选',
    '撤回后 history 重拉是主路径（session_tree 无事件可订阅）：UI 变了但日志没翻 = 重拉失败（warn：post-revoke history refresh failed）',
    '动作钮需要 hover：msg-revoke-button 在 user-bubble-actions 槽内，默认 opacity-0 + pointer-events-none，先 hover 再点',
    '生成中按钮是「伪禁用」（aria-disabled + click 检查，不是 disabled attribute）：本剧本在回合落成后撤回，不触及该态',
    'revoke 重种子从 pi 文件读（notice 记录无文件侧对应）→ 翻转后 notices 段为空属一次性通知语义，本剧本不触发 notice 面',
  ]

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-chatlog-rvk-'))
  log(`临时 cwd=${cwd}`)

  try {
    // ── 段 1：建会话 + 激活 ─────────────────────────────────────────────
    const created = await protocol.call('session.create', { cwd, label: 'chatlog-revoke' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    const sessionFile = created.session?.sessionFile
    if (!sid || !sessionFile) throw new Error('session.create 未返回 sessionId/sessionFile')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid } })

    await clickSessionItem(ui, 'chatlog-revoke')
    ev.step({ step: 'ui.activate', channel: 'A', exitCode: 0, stats: { sid } })

    /** composer 发送一条提示词并等回合落成（真实用户路径：skill 注入的内联锚点依赖投递标记）。 */
    const sendTurn = async (prompt, sentinel) => {
      const since = protocol.events.length
      await page.click('[data-testid="composer-box"] [contenteditable="true"]', { timeoutMs: 20_000 })
      await page.keyboard.type(prompt, { delay: 15 })
      await ui.click('testid=composer-send-btn', { timeoutMs: 20_000 })
      await pollBody(page, (h) => h.includes(sentinel), { timeoutMs: 120_000, label: `回合正文启动（${sentinel}）` })
      const end = await protocol.waitTurnEnd(sid, { since, timeoutMs: 240_000 })
      ev.assert(`B: 回合落成（${sentinel}）`, end.ok === true, {
        channel: 'B', expected: 'message.complete 非 error', actual: `${end.type} ${end.payload?.stopReason ?? ''}`,
      })
      return end
    }

    // ── 段 2：两个回合（撤回点前 / 撤回点）─────────────────────────────
    await sendTurn('S1-PROMPT-1 第一回合：这一回合在撤回点之前。', TEXT_SENTINEL_1)
    await sendTurn('S1-PROMPT-2 第二回合：这一整个回合将被撤回。', TEXT_SENTINEL_2)

    // 撤回前的基线（消息流各哨兵恰一份）
    const beforeRevoke = {
      p1: await countOwnText(page, PROMPT_SENTINEL_1),
      t1: await countOwnText(page, TEXT_SENTINEL_1),
      p2: await countOwnText(page, PROMPT_SENTINEL_2),
      t2: await countOwnText(page, TEXT_SENTINEL_2),
    }
    ev.assert('A: 撤回前两个回合的哨兵在消息流各恰一份', beforeRevoke.p1 === 1 && beforeRevoke.t1 === 1 && beforeRevoke.p2 === 1 && beforeRevoke.t2 === 1, {
      channel: 'A', expected: '各 1', actual: JSON.stringify(beforeRevoke),
    })
    ev.attach('before-revoke-counts', JSON.stringify(beforeRevoke))
    const beforeDump = await protocol.call('session.logDump', { sessionId: sid }, { timeoutMs: 60_000 })

    // ── 段 3：UI 驱动撤回第二回合的 user 消息 ───────────────────────────
    // 定位第二回合（精确 testid：`turn-<index>` 前缀选择器会误命中 turn-meta-* /
    // turn-actions-anchor 等同前缀元素，.last() 取到的可能不含 user 气泡——实测 hover 超时），
    // 先校验该 turn 确实含第二回合提示词，再 hover 其 user 气泡 → 动作槽可命中 → 点撤回。
    const targetTurn = page.locator('[data-testid="turn-2"]')
    const turn2Text = await targetTurn.textContent().catch(() => '')
    ev.assert('A: 第二回合定位（turn-2 含 S1-PROMPT-2）', turn2Text.includes(PROMPT_SENTINEL_2), {
      channel: 'A', expected: `turn-2 含 ${PROMPT_SENTINEL_2}`, actual: turn2Text.slice(0, 60) || '(空)',
    })
    await targetTurn.locator('.group\\/user').first().hover({ timeoutMs: 20_000 })
    const revokeBtn = targetTurn.locator('[data-testid="msg-revoke-button"]').first()
    await revokeBtn.waitFor({ state: 'visible', timeoutMs: 20_000 })
    await revokeBtn.click({ timeoutMs: 20_000 })
    ev.step({ step: 'ui.revoke', channel: 'A', exitCode: 0, stats: { sid } })

    // 撤回点之后消失：第二回合的 user/assistant 哨兵不在消息流（草稿回填在 composer，不计）
    const gone2 = await pollUntil(
      async () => {
        const p2 = await countOwnText(page, PROMPT_SENTINEL_2)
        const t2 = await countOwnText(page, TEXT_SENTINEL_2)
        return p2 === 0 && t2 === 0 ? { p2, t2 } : null
      },
      { timeoutMs: 60_000, intervalMs: 250, label: '撤回点之后消失（第二回合哨兵不在消息流）' },
    ).then((m) => m).catch(() => null)
    ev.assert('A: 撤回点之后消失（第二回合 user/assistant 都不在消息流）', gone2 !== null, {
      channel: 'A', expected: 'p2=0 且 t2=0', actual: gone2 ? JSON.stringify(gone2) : '未消失（60s 超时）',
    })

    // 撤回点之前零重复：第一回合哨兵仍各恰一份
    const afterRevoke = {
      p1: await countOwnText(page, PROMPT_SENTINEL_1),
      t1: await countOwnText(page, TEXT_SENTINEL_1),
    }
    ev.assert('A: 撤回点之前零重复（第一回合哨兵各恰一份）', afterRevoke.p1 === 1 && afterRevoke.t1 === 1, {
      channel: 'A', expected: '各 1', actual: JSON.stringify(afterRevoke),
    })

    // 原文回填 composer 草稿（capability 的期望终态）
    const draftRefilled = await pollUntil(
      async () => {
        const text = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="composer-box"] [contenteditable="true"]')
          return el ? (el.textContent ?? '') : ''
        })
        return text.includes(PROMPT_SENTINEL_2) ? text : null
      },
      { timeoutMs: 30_000, intervalMs: 250, label: '撤回原文回填草稿' },
    ).then((t) => t).catch(() => '')
    ev.assert('A: 撤回原文回填 composer 草稿', draftRefilled.includes(PROMPT_SENTINEL_2), {
      channel: 'A', expected: `草稿含 ${PROMPT_SENTINEL_2}`, actual: draftRefilled.slice(0, 80) || '(空)',
    })

    // ── 段 4：runtime 侧路径/水位/叶子证据 ────────────────────────────────
    const dump = await protocol.call('session.logDump', { sessionId: sid }, { timeoutMs: 60_000 })
    const fileLines = fs.readFileSync(sessionFile, 'utf8').split('\n').filter((line) => line.trim() !== '')
    const fileLeaf = JSON.parse(fileLines.at(-1)).id
    ev.assert('C: 撤回后 pathVersion.n 较撤回前 +1', dump.pathVersion?.n === beforeDump.pathVersion?.n + 1, {
      channel: 'C', expected: beforeDump.pathVersion?.n + 1, actual: dump.pathVersion?.n,
    })
    ev.assert('C: 撤回后 watermark 较撤回前 +1（label entry 追加一行）', dump.watermark === beforeDump.watermark + 1, {
      channel: 'C', expected: beforeDump.watermark + 1, actual: dump.watermark,
    })
    ev.assert('C: 撤回后 leafEntryId 等于文件末行 entry.id', dump.leafEntryId === fileLeaf, {
      channel: 'C', expected: fileLeaf, actual: dump.leafEntryId,
    })
    ev.assert('C: logDump 确认序列覆盖文件全部物理行', (dump.confirms ?? []).length === fileLines.length - 1, {
      channel: 'C', expected: fileLines.length - 1, actual: (dump.confirms ?? []).length,
    })
    ev.attach('revoke-logDump-summary', JSON.stringify({
      sid,
      before: { watermark: beforeDump.watermark, pathVersion: beforeDump.pathVersion, leafEntryId: beforeDump.leafEntryId },
      after: { watermark: dump.watermark, pathVersion: dump.pathVersion, leafEntryId: dump.leafEntryId },
      confirms: (dump.confirms ?? []).length,
      fileLines: fileLines.length,
      fileLeaf,
    }, null, 2))

    // 重同步诊断记录 reason=revoke（renderer 的 post-revoke 主动拉取）
    const revokeLines = [...readRuntimeLog(dataDir).matchAll(/\[chat-log\] resync [a-z.]+ \{[\s\S]*?\n/g)]
      .map((m) => m[0])
      .filter((l) => l.includes('"reason":"revoke"'))
    ev.assert('C: 重同步诊断记录带 reason=revoke', revokeLines.length > 0, {
      channel: 'C', expected: '至少一条 [chat-log] resync {"reason":"revoke", ... }', actual: `${revokeLines.length} 条`,
    })
    ev.attach('revoke-resync-lines', revokeLines.slice(-3).join('\n'))

    // 撤回后 history 快照与 logDump 同水位/路径/叶子
    const history = await protocol.call('session.history', { sessionId: sid, reason: 'revoke' }, { timeoutMs: 60_000 })
    ev.assert('C: 撤回后 history 带新 pathVersion/watermark/leafEntryId', history.pathVersion?.n === dump.pathVersion?.n
      && history.watermark === dump.watermark && history.leafEntryId === dump.leafEntryId, {
      channel: 'C',
      expected: JSON.stringify({ pathVersion: dump.pathVersion, watermark: dump.watermark, leafEntryId: dump.leafEntryId }),
      actual: JSON.stringify({ pathVersion: history.pathVersion, watermark: history.watermark, leafEntryId: history.leafEntryId }),
    })
    // 新快照整体替换的投影面：history 的 messages 只剩第一回合（树回退真值）
    const historyTexts = JSON.stringify(history.messages ?? [])
    ev.assert('B: history 快照 = 回退后真值（含第一回合、不含第二回合）', historyTexts.includes(TEXT_SENTINEL_1) && !historyTexts.includes(TEXT_SENTINEL_2), {
      channel: 'B', expected: `${TEXT_SENTINEL_1} 在场且 ${TEXT_SENTINEL_2} 不在场`, actual: `messages=${(history.messages ?? []).length}`,
    })

    // ── 段 5：撤回后投影的稳定性（切走再切回仍零重复）────────────────────
    await clickSessionItem(ui, 'chatlog-revoke')
    await pollBody(page, (h) => h.includes(TEXT_SENTINEL_1), { timeoutMs: 60_000, label: '重切后第一回合正文在场' })
    const reopen = {
      p1: await countOwnText(page, PROMPT_SENTINEL_1),
      t1: await countOwnText(page, TEXT_SENTINEL_1),
      p2: await countOwnText(page, PROMPT_SENTINEL_2),
      t2: await countOwnText(page, TEXT_SENTINEL_2),
    }
    ev.assert('A: 撤回后重开会话：之前恰一份、之后仍不在场', reopen.p1 === 1 && reopen.t1 === 1 && reopen.p2 === 0 && reopen.t2 === 0, {
      channel: 'A', expected: 'p1=1 t1=1 p2=0 t2=0', actual: JSON.stringify(reopen),
    })

    await ui.screenshot('s1-final')
    log('REVOKE_REFRESH_OK')
    log('PATH_VERSION_BUMPED')

    return { uncovered: [], gotchas }
  } catch (e) {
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
