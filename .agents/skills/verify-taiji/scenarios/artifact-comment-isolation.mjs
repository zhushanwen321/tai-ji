/**
 * artifact-comment-isolation —— CM6：会话隔离（A 建线程 → 切 B 面板空且无 comments.json → 切回 A 线程可见）。
 */
import fs from 'node:fs'
import path from 'node:path'

import { addThread, commentList } from './lib/artifact-comment-lib.mjs'
import {
  promptTurn,
  setupSession,
  waitUntil,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'
import { activateSession } from './lib-chat-log-ui.mjs'

const HTML = `<!doctype html><html><body style="margin:0"><div style="height:600px"><button id="cta">立即预约</button></div></body></html>`

export const meta = {
  id: 'artifact-comment-isolation',
  priority: 'P0',
  title: 'CM6：会话隔离（A 线程切到 B 面板空、B 无 comments.json；切回 A 线程可见）',
  covers: ['comment.list', 'comment.execute', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 180,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'a.html' } } }], stopReason: 'toolUse' },
      { text: 'turn done', stopReason: 'stop' },
      { text: 'search 2', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present 2', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'a.html' } } }], stopReason: 'toolUse' },
      { text: 'turn done 2', stopReason: 'stop' },
    ],
  },
  provable: [
    '会话 A 建线程后切到 B：B 的 comment.list 空、comments.json 不存在、B 面板空（count=0 + empty 提示）',
    '切回 A：线程仍在且面板可见（count=1 + artifact-thread-*）',
    '会话语义隔离：A/B 两棵 comments 树互不串写',
  ],
  notProvable: [],
}

async function switchSessionBypassOverlay(page, sid) {
  // 评审台浮层覆盖侧栏会拦截 pointer 命中；直接对会话项派发 click（等价用户切会话、不关浮层）
  const item = page.locator(`.session-item[data-session-id="${sid}"]`).first()
  await item.dispatchEvent('click')
}

export async function run(ctx) {
  const { protocol, ui, ev, dataDir } = ctx
  const A = await setupSession(ctx, 'cm6-a')
  const { sid: sidA, artifactsRoot: rootA, page } = A
  writeArtifact(rootA, 'a.html', HTML)
  const artifactIdA = `${sidA}/a.html`

  // 先建 B（独立会话与 artifact 树），再切回 A 开评审台
  const B = await setupSession(ctx, 'cm6-b')
  const { sid: sidB, artifactsRoot: rootB } = B
  writeArtifact(rootB, 'a.html', HTML)
  const artifactIdB = `${sidB}/a.html`
  await activateSession(ui, page, { sid: sidA })

  const thread = await addThread(protocol, sidA, 'a.html', { body: '会话 A 的线程' })
  const threadId = thread.threadId

  let cursor = protocol.events.length
  await promptTurn(protocol, sidA, 'present a.html')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactIdA, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  await ui.expectVisible(`testid=artifact-thread-${threadId}`, { timeoutMs: 15_000 })
  ev.assert('A 建线程后评论面板可见且 count=1', (await page.locator('[data-testid="artifact-comment-count"]').innerText()).trim() === '1', {
    channel: 'A', expected: '1', actual: await page.locator('[data-testid="artifact-comment-count"]').innerText(),
  })

  // 切到会话 B（不动浮层）：B present 打开 B 的评审台 → 面板空 + 无 comments.json
  await switchSessionBypassOverlay(page, sidB)
  cursor = protocol.events.length
  await promptTurn(protocol, sidB, 'present a.html')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactIdB, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  await waitUntil(async () => {
    const cnt = (await page.locator('[data-testid="artifact-comment-count"]').innerText()).trim()
    return cnt === '0' ? true : null
  }, { timeoutMs: 15_000, intervalMs: 200, label: 'B 面板 count=0' })
  await ui.expectVisible('testid=artifact-comment-empty', { timeoutMs: 10_000 })
  const listB = await commentList(protocol, sidB)
  ev.assert('B 的 comment.list threads 为空', Array.isArray(listB.threads) && listB.threads.length === 0, {
    channel: 'B', expected: 'threads=[]', actual: JSON.stringify(listB.threads),
  })
  const fileB = path.join(dataDir, 'ext-sessions', sidB, 'comments', 'comments.json')
  ev.assert('B 的 comments.json 不存在（未被 A 的写入串写）', !fs.existsSync(fileB), {
    channel: 'C', expected: `${fileB} 不存在`, actual: `exists=${fs.existsSync(fileB)}`,
  })
  ev.assert('B 面板不显示 A 的线程卡片', (await page.locator(`[data-testid="artifact-thread-${threadId}"]`).count()) === 0, {
    channel: 'A', expected: 'count=0', actual: String(await page.locator(`[data-testid="artifact-thread-${threadId}"]`).count()),
  })

  // 切回 A（不动浮层）：再 present 一次打开 A 评审台（A 的 pi 队列续用下一组 faux 步骤）
  await switchSessionBypassOverlay(page, sidA)
  cursor = protocol.events.length
  await promptTurn(protocol, sidA, 'present a.html again')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactIdA, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  await ui.expectVisible(`testid=artifact-thread-${threadId}`, { timeoutMs: 15_000 })
  const listA = await commentList(protocol, sidA)
  ev.assert('切回 A 后线程仍在且仅 A 树有 comments.json', listA.threads?.some((t) => t.threadId === threadId) && fs.existsSync(path.join(dataDir, 'ext-sessions', sidA, 'comments', 'comments.json')), {
    channel: 'B', expected: 'thread 存在 + A comments.json 存在', actual: JSON.stringify({ threads: listA.threads?.length, fileA: fs.existsSync(path.join(dataDir, 'ext-sessions', sidA, 'comments', 'comments.json')) }),
  })

  process.stdout.write('ARTIFACT-CM6-OK\n')
}
