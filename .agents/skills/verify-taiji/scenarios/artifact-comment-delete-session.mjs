/**
 * artifact-comment-delete-session —— CM7：整树删除（会话 A 有线程且评审台开着 → 侧栏归档/彻底删除 → 活跃树与 comments.json 随之移除、浮层级联关闭）。
 */
import fs from 'node:fs'
import path from 'node:path'

import { addThread, commentsFileState } from './lib/artifact-comment-lib.mjs'
import {
  promptTurn,
  setupSession,
  waitUntil,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const HTML = `<!doctype html><html><body style="margin:0"><div style="height:600px"><button id="cta">立即预约</button></div></body></html>`

export const meta = {
  id: 'artifact-comment-delete-session',
  priority: 'P0',
  title: 'CM7：整树删除（侧栏彻底删除会话 A → ext-sessions 树与 comments.json 移除、artifact 浮层级联关闭）',
  covers: ['comment.list', 'comment.execute', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 180,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'index.html' } } }], stopReason: 'toolUse' },
      { text: 'turn done', stopReason: 'stop' },
    ],
  },
  provable: [
    '会话 A 评论树 comments.json 初始存在（线程已建、评审台可见）',
    '侧栏归档/彻底删除会话 A 后：<dataDir>/ext-sessions/<sid>/ 不在活跃树、comments.json 随之移除',
    '浮层 artifact 内容关闭（closeOverlayForSession 级联：wfvz-overlay-artifact-pane 消失）',
    '归档列表彻底删除后 config.archives 不再含 A（整树彻底删除）',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev, dataDir, page } = ctx
  const { sid, artifactsRoot, page: p } = await setupSession(ctx, 'cm7')
  const pg = p ?? page
  writeArtifact(artifactsRoot, 'index.html', HTML)
  const artifactId = `${sid}/index.html`

  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present index.html')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })

  const thread = await addThread(protocol, sid, 'index.html', { body: '待删除会话的线程' })
  await ui.expectVisible(`testid=artifact-thread-${thread.threadId}`, { timeoutMs: 15_000 })

  const treeDir = path.join(dataDir, 'ext-sessions', sid)
  const commentsFile = path.join(treeDir, 'comments', 'comments.json')
  ev.assert('初始：会话树与 comments.json 存在且评审台可见', fs.existsSync(treeDir) && commentsFileState(dataDir, sid, thread.threadId).thread !== null, {
    channel: 'C', expected: 'tree exists + thread in comments.json', actual: JSON.stringify(commentsFileState(dataDir, sid, thread.threadId)),
  })

  // 侧栏归档钮（当前侧栏删除语义：两段确认；DOM dispatch 绕过评审台遮罩的 pointer 命中）
  const item = pg.locator(`.session-item[data-session-id="${sid}"]`).first()
  const archiveBtn = item.locator('[data-testid="session-archive-btn"]')
  await archiveBtn.dispatchEvent('click')
  await waitUntil(async () => (await archiveBtn.evaluate((el) => typeof el.className === 'string' && el.className.includes('bg-accent-soft'))) ? true : null, {
    timeoutMs: 10_000, intervalMs: 100, label: '归档双段确认态',
  })
  await archiveBtn.dispatchEvent('click')

  // 归档（= 侧栏删除级联）：浮层 artifact 内容立即级联关闭（closeOverlayForSession）
  await waitUntil(async () => ((await pg.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()) === 0 ? true : null), {
    timeoutMs: 20_000, intervalMs: 150, label: '浮层 artifact 内容级联关闭',
  })
  ev.assert('侧栏归档/删除后：浮层 artifact 内容关闭（closeOverlayForSession 级联）', (await pg.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()) === 0, {
    channel: 'A', expected: 'overlay pane count=0', actual: String(await pg.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()),
  })

  // 归档列表彻底删除（侧栏归档入口 → 行级 purge 两段确认）→ 整树 trashed + comments.json 随之 + config.archives 不再含 A
  await ui.click('testid=sidebar-archive-entry-btn', { timeoutMs: 15_000 })
  await ui.expectVisible('testid=archive-list-view', { timeoutMs: 15_000 })
  const row = pg.locator(`[data-testid="archive-row-${sid}"]`)
  await row.waitFor({ state: 'visible', timeoutMs: 20_000 })
  const purgeBtn = row.locator('[data-testid="archive-row-purge-btn"]')
  await purgeBtn.dispatchEvent('click')
  await waitUntil(async () => {
    const cls = await purgeBtn.evaluate((el) => (typeof el.className === 'string' ? el.className : ''))
    return cls.includes('text-danger-fg') || cls.includes('bg-danger') ? true : null
  }, { timeoutMs: 10_000, intervalMs: 100, label: '彻底删除双段确认态' })
  await purgeBtn.dispatchEvent('click')
  await waitUntil(async () => {
    const res = await protocol.call('config.archives', {}, { timeoutMs: 30_000 })
    return (res.archives ?? []).some((a) => a.sessionId === sid) ? null : true
  }, { timeoutMs: 30_000, intervalMs: 250, label: '彻底删除后归档列表移除 A' })
  await waitUntil(async () => (!fs.existsSync(treeDir) ? true : null), {
    timeoutMs: 20_000, intervalMs: 150, label: '彻底删除后 ext-sessions 会话树移出活跃树',
  })
  ev.assert('彻底删除后：<dataDir>/ext-sessions/<sid>/ 不在活跃树', !fs.existsSync(treeDir), {
    channel: 'C', expected: `${treeDir} 不存在`, actual: `exists=${fs.existsSync(treeDir)}`,
  })
  ev.assert('彻底删除后：comments.json 随整树移除（不在活跃树）', !fs.existsSync(commentsFile), {
    channel: 'C', expected: `${commentsFile} 不存在`, actual: `exists=${fs.existsSync(commentsFile)}`,
  })
  const archives = await protocol.call('config.archives', {}, { timeoutMs: 30_000 })
  ev.assert('侧栏彻底删除后 config.archives 不再含会话 A', !(archives.archives ?? []).some((a) => a.sessionId === sid), {
    channel: 'B', expected: 'archives 无 sid', actual: JSON.stringify((archives.archives ?? []).map((a) => a.sessionId)),
  })

  process.stdout.write('ARTIFACT-CM7-OK\n')
}
