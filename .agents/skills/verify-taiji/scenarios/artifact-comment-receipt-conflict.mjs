/**
 * artifact-comment-receipt-conflict —— CM11：冲突终态拒绝（delivered 后注入同 deliveryId rejected → delivery_conflict）。
 */
import fs from 'node:fs'
import path from 'node:path'

import {
  addThread,
  commentsFileState,
  deliverThread,
  getThreadState,
  injectReceipt,
} from './lib/artifact-comment-lib.mjs'
import {
  setupSession,
  waitUntil,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const HTML = `<!doctype html><html><body style="margin:0"><div style="height:600px"><button id="cta">立即预约</button></div></body></html>`

function runtimeLogText(dataDir) {
  const dir = path.join(dataDir, 'logs')
  if (!fs.existsSync(dir)) return ''
  let out = ''
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('runtime-') && name.endsWith('.log')) {
      out += fs.readFileSync(path.join(dir, name), 'utf8')
    }
  }
  return out
}

export const meta = {
  id: 'artifact-comment-receipt-conflict',
  priority: 'P0',
  title: 'CM11：冲突终态拒绝（delivered → 注入同 deliveryId rejected → 返回 delivery_conflict + warn 日志；记录仍 delivered、线程仍 applying）',
  covers: ['comment.execute', 'comment.list', 'comment.injectDeliveryReceipt'],
  requires: ['faux'],
  estimateSec: 180,
  faux: {
    responses: [
      { text: 'received', stopReason: 'stop' },
    ],
  },
  provable: [
    'deliver accepted → 注入 delivered → 线程 applying',
    '注入同 deliveryId rejected → 返回 ok:false + error.code=delivery_conflict',
    'runtime 日志含 delivery_conflict warn',
    '投递记录状态仍 delivered；线程仍 applying（未被冲突回执改写）',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ev, dataDir } = ctx
  const { sid, artifactsRoot } = await setupSession(ctx, 'cm11')
  writeArtifact(artifactsRoot, 'index.html', HTML)
  const thread = await addThread(protocol, sid, 'index.html', { body: '冲突回执线程' })
  const threadId = thread.threadId

  const delivered = await deliverThread(protocol, sid, 'index.html', threadId)
  const deliveryId = delivered?.accepted?.deliveryId
  ev.assert('deliver 返回 accepted', typeof deliveryId === 'string' && deliveryId.startsWith('u-'), {
    channel: 'B', expected: 'accepted u-*', actual: JSON.stringify(delivered),
  })

  const okReceipt = await injectReceipt(protocol, sid, { sessionId: sid, threadId, deliveryId, status: 'delivered' })
  ev.assert('注入 delivered 回执成功', okReceipt?.ok === true, {
    channel: 'B', expected: '{ok:true}', actual: JSON.stringify(okReceipt),
  })
  const stBefore = await getThreadState(protocol, sid, threadId)
  ev.assert('注入 delivered 后线程 applying', stBefore.thread?.state === 'applying', {
    channel: 'B', expected: 'applying', actual: String(stBefore.thread?.state),
  })

  const conflict = await injectReceipt(protocol, sid, { sessionId: sid, threadId, deliveryId, status: 'rejected' })
  ev.assert('注入同 deliveryId rejected → 拒绝并返回 delivery_conflict', conflict?.ok === false && conflict?.error?.code === 'delivery_conflict', {
    channel: 'B', expected: "ok:false error.code=delivery_conflict", actual: JSON.stringify(conflict),
  })

  const stAfter = await getThreadState(protocol, sid, threadId)
  const rec = stAfter.thread?.deliveries?.find((d) => d.deliveryId === deliveryId)
  ev.assert('冲突被拒后记录状态仍 delivered', rec?.status === 'delivered' && stAfter.thread?.deliveries?.length === 1, {
    channel: 'B', expected: 'delivered + 1 record', actual: JSON.stringify(stAfter.thread?.deliveries),
  })
  ev.assert('冲突被拒后线程仍 applying', stAfter.thread?.state === 'applying', {
    channel: 'B', expected: 'applying', actual: String(stAfter.thread?.state),
  })
  const fileThread = commentsFileState(dataDir, sid, threadId).thread
  ev.assert('comments.json 记录仍 delivered、线程仍 applying（无写入副作用）', fileThread?.state === 'applying' && fileThread?.deliveries?.[0]?.status === 'delivered', {
    channel: 'C', expected: 'file applying + delivered', actual: JSON.stringify({ state: fileThread?.state, rec: fileThread?.deliveries?.[0]?.status }),
  })

  await waitUntil(async () => (runtimeLogText(dataDir).includes('delivery_conflict') ? true : null), {
    timeoutMs: 10_000, intervalMs: 150, label: 'runtime 日志含 delivery_conflict',
  })
  const log = runtimeLogText(dataDir)
  ev.assert('runtime 日志含 delivery_conflict warn', /delivery_conflict/.test(log), {
    channel: 'C', expected: 'delivery_conflict in runtime log', actual: 'present',
  })

  process.stdout.write('ARTIFACT-CM11-OK\n')
}
