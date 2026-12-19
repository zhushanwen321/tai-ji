/**
 * artifact-comment-rejected —— CM2：回执与驳回两路（归档后 deliver rejected → unarchive → resend → delivered → respond rejected → resolve）。
 */
import {
  assertConsistent,
  commentsFileState,
  deliverThread,
  getThreadState,
  resendThread,
  threadAction,
  waitThread,
} from './lib/artifact-comment-lib.mjs'
import {
  promptTurn,
  setupSession,
  waitUntil,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const HTML = `<!doctype html><html><body style="margin:0"><div style="height:600px"><button id="cta">立即预约</button></div></body></html>`

export const meta = {
  id: 'artifact-comment-rejected',
  priority: 'P0',
  title: 'CM2：归档后 deliver 被拒（rejected 回执）→ unarchive → resend → delivered → respond rejected（带 note）→ resolve',
  covers: ['comment.execute', 'comment.list', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 240,
  env: { TAIJI_FAUX_RESEED_ON_RELOAD: '1' },
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'cm2.html' } } }], stopReason: 'toolUse' },
      { text: 'setup done', stopReason: 'stop' },
      // resend 后 delivered 的文本回合（不调 respond）
      { text: 'resend received', stopReason: 'stop' },
      // respond 提示回合
      { text: 'search 2', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'respond rejected', toolCalls: [{ name: 'artifact_comment_respond', args: { verdict: 'rejected', note: '不采纳：按钮颜色符合品牌规范' } }], stopReason: 'toolUse' },
      { text: 'responded', stopReason: 'stop' },
    ],
  },
  provable: [
    'deliver accepted 后归档再 deliver → 归档闸门拒投，checked onDeliveryFailure 桥出 rejected 回执',
    '线程仍 open、投递记录带原因、activeDeliveryId 清空、徽标「投递被拒」',
    'unarchive → resend → accepted → delivered → applying',
    'faux artifact_comment_respond rejected（带 note、thread_id 省略）→ 线程回 open 且面板显示 agent 备注',
    '用户 action resolve → resolved',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev, dataDir } = ctx
  const { sid, artifactsRoot, page } = await setupSession(ctx, 'cm2')
  writeArtifact(artifactsRoot, 'cm2.html', HTML)
  const artifactId = `${sid}/cm2.html`
  let cursor = 0

  // 先 present 一次（建立 pi 会话文件，避免空会话归档损坏；同时验证面板打开）
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present cm2.html')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })

  // 建线程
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

  // 归档会话（空闲归档）→ 归档闸门下 deliver accepted 后经 checked onDeliveryFailure 桥出 rejected
  await protocol.call('session.archive', { sessionId: sid, force: true }, { replyType: 'session.archive', timeoutMs: 60_000 })
  ev.step({ step: 'session.archive', channel: 'B', exitCode: 0, stats: { sid } })

  const d1 = await deliverThread(protocol, sid, 'cm2.html', threadId)
  const d1Id = d1?.accepted?.deliveryId
  ev.assert('归档后首次 deliver 返回 accepted', typeof d1Id === 'string' && d1Id.startsWith('u-'), {
    channel: 'B', expected: 'accepted', actual: JSON.stringify(d1),
  })
  let st = await waitThread(protocol, sid, threadId, (s) => {
    const rec = s.thread?.deliveries?.find((d) => d.deliveryId === d1Id)
    return rec?.status === 'rejected' ? s : null
  }, { label: '归档闸门拒投 → 首次 rejected 回执' })

  // 归档会话再 deliver → 再次 accepted + rejected 回执
  const d2 = await deliverThread(protocol, sid, 'cm2.html', threadId)
  const d2Id = d2?.accepted?.deliveryId
  ev.assert('归档会话再 deliver 仍返回 accepted（受理回执）', typeof d2Id === 'string' && d2Id.startsWith('u-') && d2Id !== d1Id, {
    channel: 'B', expected: 'accepted with new deliveryId', actual: JSON.stringify(d2),
  })

  st = await waitThread(protocol, sid, threadId, (s) => {
    const rec = s.thread?.deliveries?.find((d) => d.deliveryId === d2Id)
    return rec?.status === 'rejected' ? s : null
  }, { label: '归档闸门拒投 → rejected 回执' })
  const recD2 = st.thread.deliveries.find((d) => d.deliveryId === d2Id)
  ev.assert('投递记录带原因且 activeDeliveryId 清空', typeof recD2?.reason === 'string' && recD2.reason.length > 0 && st.thread.activeDeliveryId === null, {
    channel: 'B', expected: 'reason non-empty + activeDeliveryId null', actual: JSON.stringify({ rec: recD2, active: st.thread.activeDeliveryId }),
  })
  ev.assert('线程仍 open 且徽标显式「投递被拒」', st.thread.state === 'open' && st.view?.badgeKey === 'delivery_rejected', {
    channel: 'B', expected: 'open + 投递被拒', actual: `state=${st.thread.state} badge=${st.view?.badgeKey}`,
  })
  assertConsistent(ev, '归档拒投后', {
    listState: st,
    fileState: commentsFileState(dataDir, sid, threadId),
    expectedState: 'open',
    expectedBadge: 'delivery_rejected',
  })

  // unarchive 恢复 → 重新 present 打开评审台（新 pi 进程 faux 队列从队首开始）→ resend → accepted → delivered → applying
  await protocol.call('session.unarchive', { sessionId: sid }, { replyType: 'session.unarchive', timeoutMs: 60_000 })
  ev.step({ step: 'session.unarchive', channel: 'B', exitCode: 0, stats: { sid } })
  await protocol.subscribe(sid)
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present cm2.html after unarchive')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  await ui.expectVisible(`testid=artifact-thread-${threadId}`, { timeoutMs: 15_000 })

  const d3 = await resendThread(protocol, sid, 'cm2.html', threadId)
  const d3Id = d3?.accepted?.deliveryId
  ev.assert('unarchive 后 resend 返回 accepted', typeof d3Id === 'string' && d3Id.startsWith('u-') && d3Id !== d2Id, {
    channel: 'B', expected: 'accepted new deliveryId', actual: JSON.stringify(d3),
  })
  st = await waitThread(protocol, sid, threadId, (s) => s.thread?.state === 'applying', { label: 'resend delivered → applying' })
  ev.assert('resend 经 delivered 进入 applying', st.thread.state === 'applying' && st.view?.badgeKey === 'awaiting_response', {
    channel: 'B', expected: 'applying + 待响应', actual: JSON.stringify({ state: st.thread.state, badge: st.view?.badgeKey }),
  })

  // 等 resend 后文本回合结束，再发 respond prompt（若队列偏移自动补一轮）
  let responded = false
  for (let attempt = 0; attempt < 2 && !responded; attempt += 1) {
    await promptTurn(protocol, sid, attempt === 0 ? 'respond to comment now' : 'respond again')
    const cur = await getThreadState(protocol, sid, threadId)
    const agentNote = cur.thread?.replies?.some((r) => r.author === 'agent' && r.body.includes('品牌规范'))
    if (cur.thread?.state === 'open' && agentNote) responded = true
  }
  ev.assert('respond rejected 后线程回 open 且带 agent 备注', responded, {
    channel: 'B', expected: 'open + agent reply note', actual: JSON.stringify(await getThreadState(protocol, sid, threadId)),
  })
  st = await getThreadState(protocol, sid, threadId)
  assertConsistent(ev, 'respond rejected', {
    listState: st,
    fileState: commentsFileState(dataDir, sid, threadId),
    expectedState: 'open',
    expectedBadge: 'pending_send',
  })

  // 面板显示 agent 备注（comment.updated 广播后的异步 refresh 是 UI 收敛通道：等备注上屏，
  // 不抢在 RPC 已回、renderer 分区尚未重拉完成的竞态窗口里读 innerText）
  const threadCard = page.locator(`[data-testid="artifact-thread-${threadId}"]`)
  await waitUntil(async () => {
    const text = await threadCard.innerText()
    return text.includes('不采纳：按钮颜色符合品牌规范') && !text.includes('agent 未响应') ? true : null
  }, { timeoutMs: 15_000, intervalMs: 150, label: '面板显示 agent 备注（comment.updated refresh 后）' })
  const cardText = await threadCard.innerText()
  ev.assert('面板显示 agent 备注（不采纳：按钮颜色符合品牌规范）', cardText.includes('不采纳：按钮颜色符合品牌规范'), {
    channel: 'A', expected: 'agent note in panel', actual: cardText.slice(0, 200),
  })

  // 用户 action resolve → resolved
  await threadAction(protocol, sid, 'cm2.html', threadId, 'resolve')
  st = await getThreadState(protocol, sid, threadId)
  assertConsistent(ev, 'action resolve', {
    listState: st,
    fileState: commentsFileState(dataDir, sid, threadId),
    expectedState: 'resolved',
    expectedBadge: 'resolved',
  })

  console.log('ARTIFACT-CM2-OK')
  return { ok: true }
}
