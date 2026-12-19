/**
 * artifact-comment-loop —— CM1：评论状态机全程（两阶段投递）。
 */
import {
  assertConsistent,
  artifactRevision,
  commentsFileState,
  deliverThread,
  getThreadState,
  threadAction,
  waitThread,
} from './lib/artifact-comment-lib.mjs'
import {
  promptTurn,
  setupSession,
  waitUntil,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const HTML = `<!doctype html><html><body style="margin:0"><div style="height:600px"><button id="cta" style="padding:8px 16px">立即预约</button></div></body></html>`

export const meta = {
  id: 'artifact-comment-loop',
  priority: 'P0',
  title: 'CM1：评论状态机全程（open→deliver accepted→delivered→applying→respond adopted→needs_review→accept→resolved→reopen→open）',
  covers: ['comment.execute', 'comment.list', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 180,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'index.html' } } }], stopReason: 'toolUse' },
      { text: 'setup done', stopReason: 'stop' },
      // deliver 后：只回文本（不 respond），让线程停在 applying
      { text: 'comments received', stopReason: 'stop' },
      // respond prompt
      { text: 'search 2', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'respond', toolCalls: [{ name: 'artifact_comment_respond', args: { verdict: 'adopted' } }], stopReason: 'toolUse' },
      { text: 'responded', stopReason: 'stop' },
    ],
  },
  provable: [
    'present（调用会话缺省 key）→ pick() 回传 AnchorSelection → 提交线程 open（baseRevision 记录）',
    'deliver accepted（deliveryId）→ 线程仍 open / activeDeliveryId 指向它 / 徽标「投递中」；accepted 与 delivered 之间不进 applying',
    'delivered 回执（onSettled 裸标记回查）→ applying；用户消息含评论块与 deliveryId',
    'faux artifact_comment_respond adopted（thread_id 省略）→ needs_review',
    'action accept → resolved；action reopen → open；每步 comment.list、views.badgeKey、comments.json 一致',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev, page, dataDir } = ctx
  const { sid, artifactsRoot, page: p } = await setupSession(ctx, 'cm1')
  const pg = p ?? page
  writeArtifact(artifactsRoot, 'index.html', HTML)
  const artifactId = `${sid}/index.html`

  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present index.html')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  const iframe = pg.locator('[data-testid="artifact-renderer-iframe"]')
  await iframe.waitFor({ state: 'visible', timeoutMs: 30_000 })
  await waitUntil(async () => ((await pg.locator('[data-testid="artifact-bridge-unnegotiated"]').count()) === 0 ? true : null), {
    timeoutMs: 20_000, intervalMs: 200, label: '桥 hello 完成',
  })

  // pick() → 草稿 → 提交（UI 全链）
  await ui.click('testid=artifact-comment-mode', { timeoutMs: 20_000 })
  const frame = pg.frameLocator('[data-testid="artifact-renderer-iframe"]')
  await frame.locator('#cta').click({ timeoutMs: 20_000 })
  await ui.expectVisible('testid=artifact-comment-draft-input', { timeoutMs: 20_000 })
  const draftAnchor = await pg.locator('[data-testid="artifact-comment-draft-anchor"]').innerText()
  ev.assert('pick() 回传 AnchorSelection（草稿锚点摘要含 #cta）', draftAnchor.includes('#cta'), {
    channel: 'A', expected: '#cta', actual: draftAnchor,
  })
  await ui.type('testid=artifact-comment-draft-input', '按钮颜色改一下')
  await ui.click('testid=artifact-comment-draft-submit', { timeoutMs: 20_000 })
  let threadId = null
  await waitUntil(async () => {
    const res = await protocol.call('comment.list', { sessionId: sid }, { timeoutMs: 30_000 })
    const t = (res.threads ?? []).find((x) => x.artifactId === artifactId)
    if (t) threadId = t.threadId
    return t ?? null
  }, { timeoutMs: 20_000, intervalMs: 200, label: '线程创建（open）' })
  const rev = await artifactRevision(protocol, sid, 'index.html')
  let st = await getThreadState(protocol, sid, threadId)
  ev.assert('提交后线程 open 且 baseRevision = 当前 revision', st.thread?.state === 'open' && st.thread?.baseRevision === rev, {
    channel: 'B', expected: `open + baseRevision=${rev}`, actual: JSON.stringify(st.thread),
  })
  assertConsistent(ev, '初始提交', {
    listState: st,
    fileState: commentsFileState(dataDir, sid, threadId),
    expectedState: 'open',
    expectedBadge: 'pending_send',
  })

  // deliver：accepted 两阶段（立即断言仍 open / activeDeliveryId / 投递中）
  const deliverCursor = protocol.events.length
  const delivered = await deliverThread(protocol, sid, 'index.html', threadId)
  const deliveryId = delivered?.accepted?.deliveryId
  ev.assert('execute deliver 返回 accepted + deliveryId', typeof deliveryId === 'string' && deliveryId.startsWith('u-'), {
    channel: 'B', expected: 'accepted {deliveryId: u-*}', actual: JSON.stringify(delivered),
  })
  const stAccepted = await getThreadState(protocol, sid, threadId)
  ev.assert('accepted 与 delivered 之间线程仍 open（不进 applying）', stAccepted.thread?.state === 'open' && stAccepted.thread?.activeDeliveryId === deliveryId, {
    channel: 'B', expected: `open + active=${deliveryId}`, actual: JSON.stringify(stAccepted.thread),
  })
  assertConsistent(ev, 'deliver accepted', {
    listState: stAccepted,
    fileState: commentsFileState(dataDir, sid, threadId),
    expectedState: 'open',
    expectedBadge: 'delivering',
  })

  // 等 delivered 回执 → applying
  st = await waitThread(protocol, sid, threadId, (s) => s.thread?.state === 'applying', { label: 'delivered 回执 → applying' })
  assertConsistent(ev, 'delivered 回执', {
    listState: st,
    fileState: commentsFileState(dataDir, sid, threadId),
    expectedState: 'applying',
    expectedBadge: 'awaiting_response',
  })
  const rec = st.thread.deliveries.find((d) => d.deliveryId === deliveryId)
  ev.assert('投递记录转为 delivered 且仅一条', st.thread.deliveries.length === 1 && rec?.status === 'delivered', {
    channel: 'B', expected: '1 record delivered', actual: JSON.stringify(st.thread.deliveries),
  })

  // 用户消息含评论块与 deliveryId
  const history = await protocol.call('session.history', { sessionId: sid }, { timeoutMs: 30_000 })
  const histText = JSON.stringify(history)
  ev.assert('用户消息含 <attached-artifact-comments 与 deliveryId', histText.includes('<attached-artifact-comments') && histText.includes(deliveryId), {
    channel: 'B', expected: 'attached-artifact-comments + deliveryId', actual: 'checked history',
  })

  // 等 delivered 后的文本回合结束（agent_settled）
  const endTurn = await protocol.waitTurnEnd(sid, { since: deliverCursor, timeoutMs: 60_000 })
  ev.assert('deliver 后 faux 文本回合正常结束', endTurn.ok, { channel: 'B', expected: 'ok', actual: JSON.stringify(endTurn) })

  // faux respond adopted（thread_id 省略）→ needs_review
  await promptTurn(protocol, sid, 'respond to comments now')
  st = await waitThread(protocol, sid, threadId, (s) => s.thread?.state === 'needs_review', { label: 'respond adopted → needs_review' })
  assertConsistent(ev, 'respond adopted', {
    listState: st,
    fileState: commentsFileState(dataDir, sid, threadId),
    expectedState: 'needs_review',
    expectedBadge: 'needs_review',
  })

  // 用户 action accept → resolved
  await threadAction(protocol, sid, 'index.html', threadId, 'accept')
  st = await getThreadState(protocol, sid, threadId)
  assertConsistent(ev, 'action accept', {
    listState: st,
    fileState: commentsFileState(dataDir, sid, threadId),
    expectedState: 'resolved',
    expectedBadge: 'resolved',
  })

  // 用户 action reopen → open
  await threadAction(protocol, sid, 'index.html', threadId, 'reopen')
  st = await getThreadState(protocol, sid, threadId)
  assertConsistent(ev, 'action reopen', {
    listState: st,
    fileState: commentsFileState(dataDir, sid, threadId),
    expectedState: 'open',
    expectedBadge: 'pending_send',
  })

  console.log('ARTIFACT-CM1-OK')
  return { ok: true }
}
