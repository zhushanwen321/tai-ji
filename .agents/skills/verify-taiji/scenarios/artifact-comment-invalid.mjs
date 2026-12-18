/**
 * artifact-comment-invalid —— CM3：表外转移与归属拒绝 / adapter 拒绝 / 无 applying 线程 respond。
 */
import {
  commentsFileState,
  threadAction,
  executeCommand,
  keyOf,
  threadAction as _action,
} from './lib/artifact-comment-lib.mjs'
import { setupSession, writeArtifact } from './lib/artifact-registry-lib.mjs'

export const meta = {
  id: 'artifact-comment-invalid',
  priority: 'P0',
  title: 'CM3：表外转移 invalid_transition / 错误 sessionId ownership_mismatch / 无 adapter adapter_not_registered / 无 applying thread_not_found',
  covers: ['comment.execute', 'comment.list'],
  requires: ['faux'],
  estimateSec: 120,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'respond', toolCalls: [{ name: 'artifact_comment_respond', args: { verdict: 'adopted' } }], stopReason: 'toolUse' },
      { text: 'done', stopReason: 'stop' },
    ],
  },
  provable: [
    'open 线程 action accept → invalid_transition，状态不变',
    'deliver 带错误 sessionId → ownership_mismatch，零发送、状态不变',
    'providerId 无 adapter → adapter_not_registered，零写入',
    '无 applying 线程时 artifact_comment_respond（thread_id 省略）→ thread_not_found',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ev, dataDir } = ctx
  const { sid, artifactsRoot } = await setupSession(ctx, 'cm3')
  writeArtifact(artifactsRoot, 'cm3.html', '<!doctype html><html><body><button id="cta">go</button></body></html>')
  const key = keyOf(sid, 'cm3.html')

  const add = await executeCommand(protocol, sid, {
    type: 'add',
    key,
    anchor: { kind: 'element', selector: '#cta', text: 'go' },
    body: 'CM3 thread',
  })
  const threadId = add?.thread?.threadId
  if (!threadId) throw new Error(`add failed: ${JSON.stringify(add)}`)
  const fileBefore = commentsFileState(dataDir, sid, threadId)

  // 表外转移：open 线程 action accept → invalid_transition
  const illegal = await threadAction(protocol, sid, 'cm3.html', threadId, 'accept')
  ev.assert('open 线程 action accept → invalid_transition', illegal?.error?.code === 'invalid_transition', {
    channel: 'B', expected: 'invalid_transition', actual: JSON.stringify(illegal),
  })
  let st = await protocol.call('comment.list', { sessionId: sid }, { timeoutMs: 30_000 })
  let t = (st.threads ?? []).find((x) => x.threadId === threadId)
  ev.assert('invalid_transition 后线程状态不变（open）', t?.state === 'open' && t?.deliveries?.length === 0, {
    channel: 'B', expected: 'open + zero deliveries', actual: JSON.stringify(t),
  })

  // deliver 带错误 sessionId → ownership_mismatch，零发送
  const historyBefore = JSON.stringify(await protocol.call('session.history', { sessionId: sid }, { timeoutMs: 30_000 }))
  const wrongOwnership = await executeCommand(protocol, sid, {
    type: 'deliver',
    key: { ...key, sessionId: 'other-session-id' },
    threadId,
  })
  ev.assert('deliver 带错误 sessionId → ownership_mismatch', wrongOwnership?.error?.code === 'ownership_mismatch', {
    channel: 'B', expected: 'ownership_mismatch', actual: JSON.stringify(wrongOwnership),
  })
  const historyAfter = JSON.stringify(await protocol.call('session.history', { sessionId: sid }, { timeoutMs: 30_000 }))
  const fileAfterOwn = commentsFileState(dataDir, sid, threadId)
  ev.assert('ownership_mismatch 零发送且状态不变', historyAfter === historyBefore && fileAfterOwn.thread?.state === 'open' && fileAfterOwn.thread?.deliveries?.length === 0, {
    channel: 'B', expected: 'history unchanged + open + 0 deliveries', actual: `historySame=${historyAfter === historyBefore} state=${fileAfterOwn.thread?.state}`,
  })

  // providerId 无 adapter → adapter_not_registered，零写入
  const noAdapter = await executeCommand(protocol, sid, {
    type: 'add',
    key: { sessionId: sid, providerId: 'plan-document', artifactId: `${sid}/plan.md` },
    anchor: { kind: 'plan-item', itemId: 'p1' },
    body: 'x',
  })
  ev.assert('providerId 无 adapter → adapter_not_registered', noAdapter?.error?.code === 'adapter_not_registered', {
    channel: 'B', expected: 'adapter_not_registered', actual: JSON.stringify(noAdapter),
  })
  const fileAfterNoAdapter = commentsFileState(dataDir, sid, threadId)
  ev.assert('adapter_not_registered 零写入', JSON.stringify(fileAfterNoAdapter.thread) === JSON.stringify(fileBefore.thread), {
    channel: 'C', expected: 'comments.json unchanged', actual: JSON.stringify(fileAfterNoAdapter.thread)?.slice(0, 120),
  })

  // 无 applying 线程时 artifact_comment_respond（thread_id 省略）→ thread_not_found
  const cursor = protocol.events.length
  await protocol.send(sid, 'call respond without applying thread')
  await protocol.waitTurnEnd(sid, { since: cursor, timeoutMs: 60_000 })
  const resultFrame = protocol.events
    .slice(cursor)
    .find((e) => e.type === 'message.tool_call_end' && JSON.stringify(e.payload ?? {}).includes('thread_not_found'))
  ev.assert('无 applying 线程时 artifact_comment_respond（thread_id 省略）→ thread_not_found', resultFrame !== undefined, {
    channel: 'B', expected: 'tool result contains thread_not_found', actual: resultFrame ? 'found' : 'missing',
  })

  console.log('ARTIFACT-CM3-OK')
  return { ok: true }
}
