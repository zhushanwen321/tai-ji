/**
 * artifact-comment-orphan —— CM9：孤儿 UI 态（不新增线程状态）、tombstone 形态、provider list 失败 orphan:'unknown'。
 */
import fs from 'node:fs'
import path from 'node:path'

import {
  addThread,
  commentsFileState,
  commentList,
  getThreadState,
  keyOf,
  threadAction,
  waitThread,
} from './lib/artifact-comment-lib.mjs'
import {
  listArtifacts,
  promptTurn,
  setupSession,
  waitUntil,
  writeArtifact,
  waitForArtifactUpdated,
} from './lib/artifact-registry-lib.mjs'

const HTML = `<!doctype html><html><body style="margin:0"><div style="height:600px"><button id="cta">立即预约</button></div></body></html>`

const BASH_WRITE_A = `for d in "$TAIJI_AGENT_DATA_DIR"/ext-sessions/*; do mkdir -p "$d/artifacts" && echo '${HTML}' > "$d/artifacts/a.html"; done`
const BASH_MV_A_TO_B = `cd "$TAIJI_AGENT_DATA_DIR"/ext-sessions/*/artifacts && mv a.html b.html`

export const meta = {
  id: 'artifact-comment-orphan',
  priority: 'P0',
  title: 'CM9：孤儿 UI 态与 tombstone（a.html→b.html 孤儿分组可 resolve、无效 key tombstone、provider 失败 orphan:unknown）',
  covers: ['comment.list', 'comment.execute', 'artifact.list', 'artifact.updated', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 240,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'write a', toolCalls: [{ name: 'bash', args: { command: BASH_WRITE_A } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'a.html' } } }], stopReason: 'toolUse' },
      { text: 'setup done', stopReason: 'stop' },
      { text: 'rename', toolCalls: [{ name: 'bash', args: { command: BASH_MV_A_TO_B } }], stopReason: 'toolUse' },
      { text: 'renamed', stopReason: 'stop' },
    ],
  },
  provable: [
    'faux bash 写 a.html → present → 建线程；faux bash mv a.html b.html → 对账边沿 removed + discovered',
    'artifact.list 无 a.html；comment.list 该线程 orphan:true、state 仍 open（无新状态值）',
    '面板孤儿分组显示（artifact-thread-group-orphan）、线程卡片可见、无锚点定位（定位禁用）、点 action resolve → resolved，线程未被删除',
    '以失效 ArtifactKey（a.html）调 openArtifactOverlay → ArtifactPane 仍挂评论面板槽 + 「产物不可用」提示（tombstone）',
    'provider list 失败（chmod artifacts 不可读）→ 其线程 orphan:"unknown"，不冒充孤儿、不冒充空',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev, dataDir, page } = ctx
  const { sid, artifactsRoot, page: p } = await setupSession(ctx, 'cm9')
  const pg = p ?? page
  const artifactIdA = `${sid}/a.html`

  // 分组断言助手：分组 testid = 标签兄弟节点（非卡片容器），卡片归属 = DOM 顺序上卡片
  // 紧跟对应分组标签之后（normal 组无标签在最前；orphan / unknown 依次排列）
  const cardAfterGroupLabel = async (labelKey, tid) => pg.evaluate(({ label, card }) => {
    const l = document.querySelector(`[data-testid="${label}"]`)
    const c = document.querySelector(`[data-testid="${card}"]`)
    if (!l || !c) return 'missing'
    return (c.compareDocumentPosition(l) & Node.DOCUMENT_POSITION_PRECEDING) ? 'after-label' : 'before-label'
  }, { label: `artifact-thread-group-${labelKey}`, card: `artifact-thread-${tid}` })
  const artifactIdB = `${sid}/b.html`

  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'write and present a.html')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactIdA, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  ev.assert('faux bash 运行期写出 a.html 且 present 打开评审台', fs.existsSync(path.join(artifactsRoot, 'a.html')), {
    channel: 'C', expected: 'a.html exists', actual: `${fs.existsSync(path.join(artifactsRoot, 'a.html'))}`,
  })

  const thread = await addThread(protocol, sid, 'a.html', { body: '孤儿线程（改名后）' })
  const threadId = thread.threadId
  await ui.expectVisible(`testid=artifact-thread-${threadId}`, { timeoutMs: 15_000 })
  const before = await getThreadState(protocol, sid, threadId)
  const orphanGroupBefore = await pg.locator('[data-testid="artifact-thread-group-orphan"]').count()
  ev.assert('改名前线线程 open 且未入孤儿分组（孤儿差集由渲染侧派生，RPC 不携带 orphan 字段）', before.thread?.state === 'open' && orphanGroupBefore === 0, {
    channel: 'A', expected: 'open + orphan group absent', actual: JSON.stringify({ state: before.thread?.state, orphanGroup: orphanGroupBefore }),
  })

  // faux bash mv a.html b.html → 对账边沿 removed + discovered
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'rename a.html to b.html')
  const removed = await waitForArtifactUpdated(protocol, sid, 'removed', artifactIdA, { since: cursor, timeoutMs: 30_000 })
  const discovered = await waitForArtifactUpdated(protocol, sid, 'discovered', artifactIdB, { since: cursor, timeoutMs: 30_000 })
  ev.assert('对账边沿 removed(a.html) + discovered(b.html)', removed.payload.artifactId === artifactIdA && discovered.payload.artifactId === artifactIdB, {
    channel: 'B', expected: 'removed + discovered edges', actual: JSON.stringify({ removed: removed.payload, discovered: discovered.payload }),
  })

  const listed = await listArtifacts(protocol, sid)
  const hasA = (listed.artifacts ?? []).some((a) => a.artifactId === artifactIdA)
  const hasB = (listed.artifacts ?? []).some((a) => a.artifactId === artifactIdB)
  ev.assert('artifact.list 无 a.html、有 b.html', !hasA && hasB, {
    channel: 'B', expected: 'a=false b=true', actual: JSON.stringify({ hasA, hasB }),
  })

  // 孤儿差集在渲染侧派生（E70/E80）：断言面 = UI 孤儿分组，RPC 只验 state 不新增状态值
  await ui.expectVisible('testid=artifact-thread-group-orphan', { timeoutMs: 15_000 })
  await waitUntil(async () => ((await cardAfterGroupLabel('orphan', threadId)) === 'after-label' ? true : null), {
    timeoutMs: 15_000, intervalMs: 150, label: '线程卡入孤儿分组（渲染侧派生）',
  })
  const st = await getThreadState(protocol, sid, threadId)
  ev.assert('孤儿派生后线程仍 open（不新增状态）且线程未被删除', st.thread?.state === 'open' && commentsFileState(dataDir, sid, threadId).thread !== null, {
    channel: 'B', expected: 'open + thread present', actual: JSON.stringify({ state: st.thread?.state, fileState: commentsFileState(dataDir, sid, threadId).thread?.state }),
  })

  // 面板孤儿分组 / 线程可见 / 无锚点定位（定位禁用）
  await ui.expectVisible('testid=artifact-thread-group-orphan', { timeoutMs: 15_000 })
  await ui.expectVisible(`testid=artifact-thread-${threadId}`, { timeoutMs: 15_000 })
  await ui.expectVisible('testid=artifact-unavailable', { timeoutMs: 15_000 })
  const anchorBadgeCount = await pg.locator(`[data-testid="artifact-anchor-badge-${threadId}"]`).count()
  const anchorStripCount = await pg.locator(`[data-testid="artifact-anchor-strip-${threadId}"]`).count()
  ev.assert('孤儿线程定位禁用（无锚点徽标 / 锚点带）', anchorBadgeCount === 0 && anchorStripCount === 0, {
    channel: 'A', expected: 'anchor badge=0 strip=0', actual: `${anchorBadgeCount}/${anchorStripCount}`,
  })
  const resolveBtn = `artifact-thread-action-resolve-${threadId}`
  await ui.expectVisible(`testid=${resolveBtn}`, { timeoutMs: 10_000 })
  await ui.click(`testid=${resolveBtn}`, { timeoutMs: 10_000 })
  const resolved = await waitThread(protocol, sid, threadId, (s) => s.thread?.state === 'resolved', { label: '孤儿线程 action resolve → resolved' })
  const resolvedStillGrouped = await cardAfterGroupLabel('orphan', threadId)
  ev.assert('孤儿线程可由面板 action resolve → resolved（仍在孤儿分组、无新状态值）', resolved.thread?.state === 'resolved' && resolvedStillGrouped === 'after-label', {
    channel: 'A', expected: 'resolved + still in orphan group', actual: JSON.stringify({ state: resolved.thread?.state, grouped: resolvedStillGrouped }),
  })
  await ui.expectVisible(`testid=artifact-thread-${threadId}`, { timeoutMs: 10_000 })
  ev.assert('resolve 后线程未被删除（comments.json 仍含线程）', commentsFileState(dataDir, sid, threadId).thread?.state === 'resolved', {
    channel: 'C', expected: 'resolved in comments.json', actual: JSON.stringify(commentsFileState(dataDir, sid, threadId).thread?.state),
  })

  // 无效 ArtifactKey 调 openArtifactOverlay → 关闭浮层后手动打开 tombstone Pane（评论面板槽 + 产物不可用）
  await ui.click('testid=overlay-close', { timeoutMs: 15_000 })
  await waitUntil(async () => ((await pg.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()) === 0 ? true : null), {
    timeoutMs: 15_000, intervalMs: 150, label: '用户关闭浮层',
  })
  const repoAbs = path.resolve(process.cwd())
  await pg.evaluate(async ({ repo, key, sessionId }) => {
    const mod = await import(`/@fs${repo}/packages/core/src/domain/overlay/index.ts`)
    mod.openArtifactOverlay(key, sessionId)
  }, { repo: repoAbs, key: keyOf(sid, 'a.html'), sessionId: sid })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 20_000 })
  await ui.expectVisible('testid=artifact-unavailable', { timeoutMs: 15_000 })
  await ui.expectVisible('testid=artifact-comment-panel-slot', { timeoutMs: 10_000 })
  await ui.expectVisible(`testid=artifact-thread-${threadId}`, { timeoutMs: 10_000 })
  ev.assert('无效 ArtifactKey 打开 → ArtifactPane tombstone 挂载评论面板槽 + 「产物不可用」', (await pg.locator('[data-testid="artifact-comment-panel-slot"]').count()) === 1 && (await pg.locator('[data-testid="artifact-unavailable"]').count()) === 1, {
    channel: 'A', expected: 'panel slot + unavailable', actual: JSON.stringify({ slot: await pg.locator('[data-testid="artifact-comment-panel-slot"]').count(), unavailable: await pg.locator('[data-testid="artifact-unavailable"]').count() }),
  })

  // 模拟 provider list 失败：chmod artifacts 根不可读 → 渲染侧派生 orphan:'unknown'
  //（diagnostics artifact_list_failed → 「状态未知」分组，不冒充孤儿/空）。
  // 触发面：chmod 后经 core 刷新入口重拉清单 + 评论（渲染侧重派生）
  const rootForProvider = path.join(dataDir, 'ext-sessions', sid, 'artifacts')
  try {
    fs.chmodSync(rootForProvider, 0o000)
    await pg.evaluate(async ({ repo, sessionId }) => {
      const mod = await import(`/@fs${repo}/packages/core/src/domain/artifact/index.ts`)
      await mod.refreshArtifactsFor(sessionId)
      await mod.refreshCommentsFor(sessionId)
    }, { repo: repoAbs, sessionId: sid })
    await ui.expectVisible('testid=artifact-thread-group-unknown', { timeoutMs: 15_000 })
    await waitUntil(async () => ((await cardAfterGroupLabel('unknown', threadId)) === 'after-label' ? true : null), {
      timeoutMs: 15_000, intervalMs: 150, label: '线程卡入状态未知分组',
    })
    const failed = await commentList(protocol, sid)
    const t = (failed.threads ?? []).find((x) => x.threadId === threadId)
    ev.assert('provider list 失败 → 线程入「状态未知」分组（不冒充孤儿、不冒充空）', Array.isArray(failed.threads) && failed.threads.length > 0 && t?.state === 'resolved', {
      channel: 'A', expected: "unknown group + state=resolved", actual: JSON.stringify({ count: failed.threads?.length, state: t?.state }),
    })
  } finally {
    fs.chmodSync(rootForProvider, 0o755)
  }

  process.stdout.write('ARTIFACT-CM9-OK\n')
}
