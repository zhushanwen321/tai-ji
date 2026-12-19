/**
 * artifact-comment-resend —— CM12：resend 切换 activeDeliveryId（新投递徽标、迟到旧回执不改状态、D2 delivered、respond adopted → needs_review；open 态 resend 等价 deliver）。
 */
import {
  addThread,
  deliverThread,
  getThreadState,
  injectReceipt,
  resendThread,
  waitThread,
} from './lib/artifact-comment-lib.mjs'
import {
  promptTurn,
  setupSession,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const HTML = `<!doctype html><html><body style="margin:0"><div style="height:600px"><button id="cta">立即预约</button></div></body></html>`

export const meta = {
  id: 'artifact-comment-resend',
  priority: 'P0',
  title: 'CM12：resend 切换 activeDeliveryId（D2 徽标投递中、迟到 D1 回执不改状态、D2 delivered 不进重复态、respond adopted → needs_review；open resend 等价 deliver）',
  covers: ['comment.execute', 'comment.list', 'comment.injectDeliveryReceipt', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 240,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'index.html' } } }], stopReason: 'toolUse' },
      { text: 'setup done', stopReason: 'stop' },
      { text: 'deliver ack', stopReason: 'stop' },
      { text: 'resend ack', stopReason: 'stop' },
      { text: 'search 2', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'respond adopted', toolCalls: [{ name: 'artifact_comment_respond', args: { verdict: 'adopted' } }], stopReason: 'toolUse' },
      { text: 'responded', stopReason: 'stop' },
      { text: 'resend 2 ack', stopReason: 'stop' },
    ],
  },
  provable: [
    'applying（活跃 D1）→ resend → activeDeliveryId=D2、deliveries 追加 D2 accepted、线程仍 applying、徽标「投递中」指向新投递',
    '注入 D1 delivered 迟到旧回执 → 线程状态不变（D1 已 delivered 幂等）、记录仍 2 条',
    '注入 D2 delivered → ok、线程仍 applying（无重复转态）、D2 记录 delivered',
    'faux respond adopted → needs_review',
    '另一条 open 无活跃投递线程 resend → 等价 deliver（追加新 D 记录并激活）',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev } = ctx
  const { sid, artifactsRoot } = await setupSession(ctx, 'cm12')
  writeArtifact(artifactsRoot, 'index.html', HTML)
  const artifactId = `${sid}/index.html`

  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present index.html')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })

  const t1 = await addThread(protocol, sid, 'index.html', { body: 'resend 线程' })
  await ui.expectVisible(`testid=artifact-thread-${t1.threadId}`, { timeoutMs: 15_000 })

  // D1 deliver → applying
  let deliverCursor = protocol.events.length
  const d1Res = await deliverThread(protocol, sid, 'index.html', t1.threadId)
  const d1 = d1Res?.accepted?.deliveryId
  ev.assert('首次 deliver 返回 accepted D1', typeof d1 === 'string' && d1.startsWith('u-'), {
    channel: 'B', expected: 'accepted u-*', actual: JSON.stringify(d1Res),
  })
  await waitThread(protocol, sid, t1.threadId, (s) => s.thread?.state === 'applying' && s.thread?.deliveries?.[0]?.status === 'delivered', { label: 'D1 delivered → applying' })
  const deliverEnd = await protocol.waitTurnEnd(sid, { since: deliverCursor, timeoutMs: 60_000 })
  ev.assert('deliver 回合正常结束', deliverEnd.ok, { channel: 'B', expected: 'turn end ok', actual: JSON.stringify({ ok: deliverEnd.ok, type: deliverEnd.type }) })

  // resend → D2 accepted、线程仍 applying、徽标「投递中」
  const resendCursor = protocol.events.length
  const resendRes = await resendThread(protocol, sid, 'index.html', t1.threadId)
  const d2 = resendRes?.accepted?.deliveryId
  ev.assert('resend 返回 accepted 新 deliveryId D2', typeof d2 === 'string' && d2.startsWith('u-') && d2 !== d1, {
    channel: 'B', expected: 'accepted new u-*', actual: JSON.stringify(resendRes),
  })
  let st = await getThreadState(protocol, sid, t1.threadId)
  const d2Rec = st.thread?.deliveries?.find((d) => d.deliveryId === d2)
  ev.assert('resend 后 activeDeliveryId=D2、deliveries 追加 D2 accepted 记录、线程仍 applying', st.thread?.activeDeliveryId === d2 && st.thread?.state === 'applying' && st.thread?.deliveries?.length === 2 && d2Rec?.status === 'accepted', {
    channel: 'B', expected: `applying + active=${d2} + D2 accepted record`, actual: JSON.stringify({ state: st.thread?.state, active: st.thread?.activeDeliveryId, deliveries: st.thread?.deliveries }),
  })
  ev.assert('resend 后徽标指向 D2「投递中」', st.view?.badgeKey === 'delivering', {
    channel: 'B', expected: 'delivering', actual: String(st.view?.badgeKey),
  })

  // 注入 D1 迟到旧回执（已 delivered 幂等）→ 状态不变、记录仍 2 条
  const late = await injectReceipt(protocol, sid, { sessionId: sid, threadId: t1.threadId, deliveryId: d1, status: 'delivered' })
  ev.assert('迟到旧回执 D1 delivered 返回成功（幂等）', late?.ok === true, {
    channel: 'B', expected: '{ok:true}', actual: JSON.stringify(late),
  })
  st = await getThreadState(protocol, sid, t1.threadId)
  ev.assert('D1 迟到回执后线程状态不变（仍 applying、D1 仍 delivered、记录仍 2 条、active 仍 D2）', st.thread?.state === 'applying' && st.thread?.deliveries?.length === 2 && st.thread.deliveries.find((d) => d.deliveryId === d1)?.status === 'delivered' && st.thread.activeDeliveryId === d2, {
    channel: 'B', expected: 'unchanged applying/active D2/2 records', actual: JSON.stringify(st.thread),
  })

  // 注入 D2 delivered → 线程仍 applying（无重复转态）
  const d2Receipt = await injectReceipt(protocol, sid, { sessionId: sid, threadId: t1.threadId, deliveryId: d2, status: 'delivered' })
  ev.assert('注入 D2 delivered 返回成功', d2Receipt?.ok === true, {
    channel: 'B', expected: '{ok:true}', actual: JSON.stringify(d2Receipt),
  })
  st = await getThreadState(protocol, sid, t1.threadId)
  ev.assert('D2 delivered 后线程仍 applying（无重复转态）、D2 记录 delivered、总记录 2 条', st.thread?.state === 'applying' && st.thread?.deliveries?.length === 2 && st.thread.deliveries.find((d) => d.deliveryId === d2)?.status === 'delivered', {
    channel: 'B', expected: 'applying + D2 delivered + 2 records', actual: JSON.stringify(st.thread),
  })

  // 等 resend 回合结束（若尚未结束），再 faux respond adopted → needs_review
  const resendEnd = await protocol.waitTurnEnd(sid, { since: resendCursor, timeoutMs: 60_000 })
  ev.assert('resend 回合正常结束', resendEnd.ok, { channel: 'B', expected: 'turn end ok', actual: JSON.stringify({ ok: resendEnd.ok, type: resendEnd.type }) })
  await promptTurn(protocol, sid, 'respond to comment now')
  st = await waitThread(protocol, sid, t1.threadId, (s) => s.thread?.state === 'needs_review', { label: 'respond adopted → needs_review' })
  ev.assert('respond adopted → needs_review（待复核）', st.thread?.state === 'needs_review' && st.view?.badgeKey === 'needs_review', {
    channel: 'B', expected: 'needs_review + 待复核', actual: JSON.stringify({ state: st.thread?.state, badge: st.view?.badgeKey }),
  })

  // 另一条 open 无活跃投递线程 resend → 等价 deliver（新 D 记录）
  const t2 = await addThread(protocol, sid, 'index.html', { body: 'open 态 resend 线程' })
  const openBefore = await getThreadState(protocol, sid, t2.threadId)
  ev.assert('线程 2 初始 open 且无活跃投递', openBefore.thread?.state === 'open' && openBefore.thread?.activeDeliveryId === null, {
    channel: 'B', expected: 'open + active null', actual: JSON.stringify(openBefore.thread),
  })
  const openResend = await resendThread(protocol, sid, 'index.html', t2.threadId)
  const d3 = openResend?.accepted?.deliveryId
  ev.assert('open 态 resend 返回 accepted 新 D3（等价 deliver）', typeof d3 === 'string' && d3.startsWith('u-') && d3 !== d2, {
    channel: 'B', expected: 'accepted new u-*', actual: JSON.stringify(openResend),
  })
  const st2 = await getThreadState(protocol, sid, t2.threadId)
  ev.assert('open 态 resend 追加新 D3 记录并激活 activeDeliveryId', st2.thread?.deliveries?.length === 1 && st2.thread.deliveries[0].deliveryId === d3 && st2.thread.activeDeliveryId === d3, {
    channel: 'B', expected: '1 record D3 + active D3', actual: JSON.stringify(st2.thread),
  })

  process.stdout.write('ARTIFACT-CM12-OK\n')
}
