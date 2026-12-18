/**
 * artifact-comment-receipt-idempotent —— CM10：同 deliveryId 重复 delivered 回执幂等。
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
  id: 'artifact-comment-receipt-idempotent',
  priority: 'P0',
  title: 'CM10：同 deliveryId 重复 delivered 回执幂等（线程只转态一次、记录仍一条、第二次返回成功无副作用、日志含幂等命中）',
  covers: ['comment.execute', 'comment.list', 'comment.injectDeliveryReceipt'],
  requires: ['faux'],
  estimateSec: 180,
  faux: {
    responses: [
      { text: 'received', stopReason: 'stop' },
    ],
  },
  provable: [
    'deliver accepted → 注入 delivered 回执 → 线程 applying、deliveries 仍一条 delivered',
    '第二次注入同 deliveryId 的 delivered → 返回 ok（幂等成功、无错误）',
    '第二次后 comments.json 内容不变（无副作用）、线程仍 applying、记录仍一条',
    'runtime 日志含 delivery receipt idempotent hit',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ev, dataDir } = ctx
  const { sid, artifactsRoot } = await setupSession(ctx, 'cm10')
  writeArtifact(artifactsRoot, 'index.html', HTML)
  const thread = await addThread(protocol, sid, 'index.html', { body: '幂等回执线程' })
  const threadId = thread.threadId

  const delivered = await deliverThread(protocol, sid, 'index.html', threadId)
  const deliveryId = delivered?.accepted?.deliveryId
  ev.assert('deliver 返回 accepted', typeof deliveryId === 'string' && deliveryId.startsWith('u-'), {
    channel: 'B', expected: 'accepted u-*', actual: JSON.stringify(delivered),
  })

  const receipt = { sessionId: sid, threadId, deliveryId, status: 'delivered' }
  const r1 = await injectReceipt(protocol, sid, receipt)
  ev.assert('首次注入 delivered 回执成功', r1?.ok === true, {
    channel: 'B', expected: '{ok:true}', actual: JSON.stringify(r1),
  })
  const afterFirst = await getThreadState(protocol, sid, threadId)
  ev.assert('首次回执后线程进入 applying 且投递记录仍一条 delivered', afterFirst.thread?.state === 'applying' && afterFirst.thread?.deliveries?.length === 1 && afterFirst.thread.deliveries[0].status === 'delivered' && afterFirst.thread.activeDeliveryId === deliveryId, {
    channel: 'B', expected: 'applying + 1 delivered record', actual: JSON.stringify(afterFirst.thread),
  })
  const fileAfterFirst = JSON.stringify(commentsFileState(dataDir, sid, threadId).thread)

  const r2 = await injectReceipt(protocol, sid, receipt)
  ev.assert('同 deliveryId 第二次注入 delivered 返回幂等成功（无错误）', r2?.ok === true && !('error' in (r2 ?? {})), {
    channel: 'B', expected: '{ok:true} 无 error', actual: JSON.stringify(r2),
  })
  const afterSecond = await getThreadState(protocol, sid, threadId)
  const fileAfterSecond = JSON.stringify(commentsFileState(dataDir, sid, threadId).thread)
  ev.assert('第二次注入无副作用：线程仍 applying、记录仍一条 delivered、comments.json 未变', afterSecond.thread?.state === 'applying' && afterSecond.thread?.deliveries?.length === 1 && afterSecond.thread.deliveries[0].status === 'delivered' && fileAfterSecond === fileAfterFirst, {
    channel: 'B', expected: 'unchanged applying + 1 record + same file state', actual: JSON.stringify({ state: afterSecond.thread?.state, deliveries: afterSecond.thread?.deliveries?.length, sameFile: fileAfterSecond === fileAfterFirst }),
  })

  await waitUntil(async () => (runtimeLogText(dataDir).includes('delivery receipt idempotent hit') ? true : null), {
    timeoutMs: 10_000, intervalMs: 150, label: 'runtime 日志含幂等命中',
  })
  const log = runtimeLogText(dataDir)
  const hitCount = (log.match(/delivery receipt idempotent hit/g) ?? []).length
  ev.assert('日志含一次幂等命中（>=1 条 delivery receipt idempotent hit）', hitCount >= 1, {
    channel: 'C', expected: 'idempotent hit log >=1', actual: String(hitCount),
  })

  process.stdout.write('ARTIFACT-CM10-OK\n')
}
