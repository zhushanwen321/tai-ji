/**
 * artifact-comment-must-respond —— CM5：必响应（ThreadView 事实 + agent_settled onTurnEnded）。
 */
import {
  assertConsistent,
  commentsFileState,
  deliverThread,
  getThreadState,
  threadAction,
  waitThread,
} from './lib/artifact-comment-lib.mjs'
import {
  promptTurn,
  setupSession,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const HTML = `<!doctype html><html><body style="margin:0"><div id="cta" style="height:600px">立即预约</div></body></html>`

export const meta = {
  id: 'artifact-comment-must-respond',
  priority: 'P0',
  title: 'CM5：delivered→applying 后 faux 只回文本不 respond → agent_settled onTurnEnded → ThreadView turnEndedAfterDelivery=true + 面板「agent 未响应」→ resolve',
  covers: ['comment.list', 'comment.execute', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 150,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'cm5.html' } } }], stopReason: 'toolUse' },
      { text: 'setup done', stopReason: 'stop' },
      // deliver 后只回文本，不调 artifact_comment_respond
      { text: 'only text no respond', stopReason: 'stop' },
    ],
  },
  provable: [
    'delivered → applying 后 faux 只回文本不调 respond；run 级结束 agent_settled → onTurnEnded 入队',
    "comment.list views[threadId] = {badgeKey:'待响应', pendingResponse:true, turnEndedAfterDelivery:true, actions:[resend, resolve]}",
    '面板标「agent 未响应」',
    '用户 action resolve → resolved',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev, page, dataDir } = ctx
  const { sid, artifactsRoot, page: p } = await setupSession(ctx, 'cm5')
  const pg = p ?? page
  writeArtifact(artifactsRoot, 'cm5.html', HTML)
  const artifactId = `${sid}/cm5.html`

  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present cm5.html')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })

  const add = await protocol.call('comment.execute', {
    sessionId: sid,
    command: {
      type: 'add',
      key: { sessionId: sid, providerId: 'file', artifactId },
      anchor: { kind: 'element', selector: '#cta', text: '立即预约' },
      body: '按钮颜色改一下',
    },
  }, { timeoutMs: 30_000 })
  const threadId = add?.thread?.threadId
  if (!threadId) throw new Error(`add failed: ${JSON.stringify(add)}`)
  await ui.expectVisible(`testid=artifact-thread-${threadId}`, { timeoutMs: 15_000 })

  const delivered = await deliverThread(protocol, sid, 'cm5.html', threadId)
  ev.assert('deliver 返回 accepted', typeof delivered?.accepted?.deliveryId === 'string', {
    channel: 'B', expected: 'accepted', actual: JSON.stringify(delivered),
  })

  let st = await waitThread(protocol, sid, threadId, (s) => s.view?.turnEndedAfterDelivery === true, {
    label: 'agent_settled → onTurnEnded → turnEndedAfterDelivery=true',
  })
  const v = st.view
  ev.assert(
    "ThreadView = {badgeKey:'待响应', pendingResponse:true, turnEndedAfterDelivery:true, actions:[resend, resolve]}",
    v?.badgeKey === 'awaiting_response' &&
      v?.pendingResponse === true &&
      v?.turnEndedAfterDelivery === true &&
      Array.isArray(v?.actions) &&
      v.actions.length === 2 &&
      v.actions[0]?.id === 'resend' &&
      v.actions[1]?.id === 'resolve',
    { channel: 'B', expected: '待响应/true/true/[resend,resolve]', actual: JSON.stringify(v) },
  )
  assertConsistent(ev, 'agent 未响应时', {
    listState: st,
    fileState: commentsFileState(dataDir, sid, threadId),
    expectedState: 'applying',
    expectedBadge: 'awaiting_response',
  })

  // 面板标「agent 未响应」
  await pg.locator(`[data-testid="artifact-thread-unanswered-${threadId}"]`).waitFor({ state: 'visible', timeoutMs: 15_000 })
  const unansweredText = await pg.locator(`[data-testid="artifact-thread-unanswered-${threadId}"]`).innerText()
  ev.assert('面板标「agent 未响应」', unansweredText.includes('agent 未响应'), {
    channel: 'A', expected: 'agent 未响应', actual: unansweredText,
  })

  // 用户 action resolve → resolved
  await threadAction(protocol, sid, 'cm5.html', threadId, 'resolve')
  st = await getThreadState(protocol, sid, threadId)
  assertConsistent(ev, 'action resolve', {
    listState: st,
    fileState: commentsFileState(dataDir, sid, threadId),
    expectedState: 'resolved',
    expectedBadge: 'resolved',
  })

  console.log('ARTIFACT-CM5-OK')
  return { ok: true }
}
