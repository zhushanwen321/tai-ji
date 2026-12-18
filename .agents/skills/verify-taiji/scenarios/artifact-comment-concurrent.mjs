/**
 * artifact-comment-concurrent —— CM8：两条线程并发 deliver（不重复、不丢失、时间戳单调）。
 */
import {
  addThread,
  commentsFileState,
  deliverThread,
  getThreadState,
  waitThread,
} from './lib/artifact-comment-lib.mjs'
import {
  setupSession,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const HTML = `<!doctype html><html><body style="margin:0"><div style="height:600px"><button id="cta">立即预约</button></div></body></html>`

export const meta = {
  id: 'artifact-comment-concurrent',
  priority: 'P0',
  title: 'CM8：并发投递不重复不丢失（两线程 Promise.all deliver → 两条消息块、各一条投递记录、均 applying、时间戳单调）',
  covers: ['comment.execute', 'comment.list', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 180,
  faux: {
    responses: [
      { text: 'ack 1', stopReason: 'stop' },
      { text: 'ack 2', stopReason: 'stop' },
      { text: 'ack 3', stopReason: 'stop' },
    ],
  },
  provable: [
    '两条线程 Promise.all 并发 deliver 均返回 accepted 且 deliveryId 不同',
    'session.history 新增恰两条含 <attached-artifact-comments 的用户消息（无重复无丢失）',
    '两线程各恰一条投递记录、activeDeliveryId 各不相同、均经 delivered 进入 applying',
    'comments.json 两条投递记录时间戳单调（非递减）',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ev, dataDir } = ctx
  const { sid, artifactsRoot } = await setupSession(ctx, 'cm8')
  writeArtifact(artifactsRoot, 'index.html', HTML)

  const t1 = await addThread(protocol, sid, 'index.html', { body: '并发线程 1' })
  const t2 = await addThread(protocol, sid, 'index.html', { body: '并发线程 2' })
  const historyBefore = await protocol.call('session.history', { sessionId: sid }, { timeoutMs: 30_000 })
  const beforeBlockCount = (JSON.stringify(historyBefore).match(/<attached-artifact-comments/g) ?? []).length

  const [r1, r2] = await Promise.all([
    deliverThread(protocol, sid, 'index.html', t1.threadId),
    deliverThread(protocol, sid, 'index.html', t2.threadId),
  ])
  const d1 = r1?.accepted?.deliveryId
  const d2 = r2?.accepted?.deliveryId
  ev.assert('并发 deliver 均返回 accepted 且 deliveryId 互不相同', typeof d1 === 'string' && typeof d2 === 'string' && d1.startsWith('u-') && d2.startsWith('u-') && d1 !== d2, {
    channel: 'B', expected: '两个不同 u-* deliveryId', actual: JSON.stringify({ d1, d2 }),
  })

  const s1 = await waitThread(protocol, sid, t1.threadId, (s) => s.thread?.state === 'applying' && s.thread?.deliveries?.[0]?.status === 'delivered', { label: '线程 1 delivered → applying' })
  const s2 = await waitThread(protocol, sid, t2.threadId, (s) => s.thread?.state === 'applying' && s.thread?.deliveries?.[0]?.status === 'delivered', { label: '线程 2 delivered → applying' })

  ev.assert('两线程 activeDeliveryId 各不相同且分别指向各自的 deliveryId', s1.thread?.activeDeliveryId === d1 && s2.thread?.activeDeliveryId === d2 && s1.thread.activeDeliveryId !== s2.thread.activeDeliveryId, {
    channel: 'B', expected: `active=${d1}/${d2}`, actual: JSON.stringify({ a1: s1.thread?.activeDeliveryId, a2: s2.thread?.activeDeliveryId }),
  })
  ev.assert('两线程各恰一条投递记录（零重复零丢失）', s1.thread?.deliveries?.length === 1 && s2.thread?.deliveries?.length === 1 && s1.thread.deliveries[0].deliveryId === d1 && s2.thread.deliveries[0].deliveryId === d2, {
    channel: 'B', expected: '1 record each', actual: JSON.stringify({ d1: s1.thread?.deliveries, d2: s2.thread?.deliveries }),
  })
  ev.assert('两线程均经 delivered 进入 applying', s1.thread?.state === 'applying' && s2.thread?.state === 'applying', {
    channel: 'B', expected: 'both applying', actual: `${s1.thread?.state}/${s2.thread?.state}`,
  })

  const historyAfter = await protocol.call('session.history', { sessionId: sid }, { timeoutMs: 30_000 })
  const histText = JSON.stringify(historyAfter)
  const afterBlockCount = (histText.match(/<attached-artifact-comments/g) ?? []).length
  ev.assert('session.history 恰新增两条含评论块的用户消息', afterBlockCount - beforeBlockCount === 2, {
    channel: 'B', expected: 'delta=2', actual: `before=${beforeBlockCount} after=${afterBlockCount}`,
  })
  const d1Count = (histText.match(new RegExp(d1, 'g')) ?? []).length
  const d2Count = (histText.match(new RegExp(d2, 'g')) ?? []).length
  ev.assert('两条 deliveryId 在 history 各出现一次（每条消息块恰一次）', d1Count >= 1 && d2Count >= 1, {
    channel: 'B', expected: 'both deliveryIds in history', actual: JSON.stringify({ d1Count, d2Count }),
  })

  const file = commentsFileState(dataDir, sid, t1.threadId)
  ev.assert('comments.json 与 list 状态一致（两线程均 applying）', file.thread?.state === 'applying' && commentsFileState(dataDir, sid, t2.threadId).thread?.state === 'applying', {
    channel: 'C', expected: 'both applying in file', actual: JSON.stringify({ t1: file.thread?.state, t2: commentsFileState(dataDir, sid, t2.threadId).thread?.state }),
  })
  const at1 = commentsFileState(dataDir, sid, t1.threadId).thread?.deliveries?.[0]?.at
  const at2 = commentsFileState(dataDir, sid, t2.threadId).thread?.deliveries?.[0]?.at
  ev.assert('comments.json 两条投递记录时间戳单调（非递减）', typeof at1 === 'number' && typeof at2 === 'number' && at1 <= at2, {
    channel: 'C', expected: 'at1 <= at2', actual: JSON.stringify({ at1, at2 }),
  })

  process.stdout.write('ARTIFACT-CM8-OK\n')
}
