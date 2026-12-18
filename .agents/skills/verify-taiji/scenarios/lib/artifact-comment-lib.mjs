/**
 * artifact-comment 剧本共享小工具（CM1–CM12）。
 */
import fs from 'node:fs'
import path from 'node:path'

import { listArtifacts, waitUntil } from './artifact-registry-lib.mjs'

export function keyOf(sid, entry) {
  return { sessionId: sid, providerId: 'file', artifactId: `${sid}/${entry}` }
}

export async function commentList(protocol, sid, key) {
  return protocol.call('comment.list', { sessionId: sid, ...(key !== undefined ? { key } : {}) }, { timeoutMs: 30_000 })
}

export async function addThread(protocol, sid, entry, { selector = '#cta', text = '立即预约', body = '评论内容' } = {}) {
  const res = await protocol.call('comment.execute', {
    sessionId: sid,
    command: {
      type: 'add',
      key: keyOf(sid, entry),
      anchor: { kind: 'element', selector, ...(text !== undefined ? { text } : {}) },
      body,
    },
  }, { timeoutMs: 30_000 })
  if (!res?.thread?.threadId) throw new Error(`comment add failed: ${JSON.stringify(res)}`)
  return res.thread
}

export async function executeCommand(protocol, sid, command) {
  return protocol.call('comment.execute', { sessionId: sid, command }, { timeoutMs: 30_000 })
}

export async function deliverThread(protocol, sid, entry, threadId) {
  return executeCommand(protocol, sid, { type: 'deliver', key: keyOf(sid, entry), threadId })
}

export async function resendThread(protocol, sid, entry, threadId) {
  return executeCommand(protocol, sid, { type: 'resend', key: keyOf(sid, entry), threadId })
}

export async function threadAction(protocol, sid, entry, threadId, actionId) {
  return executeCommand(protocol, sid, { type: 'action', key: keyOf(sid, entry), threadId, actionId })
}

export async function getThreadState(protocol, sid, threadId) {
  const res = await commentList(protocol, sid)
  const thread = (res.threads ?? []).find((t) => t.threadId === threadId) ?? null
  return { thread, view: res.views?.[threadId] ?? null, reply: res }
}

export async function waitThread(protocol, sid, threadId, predicate, { timeoutMs = 30_000, intervalMs = 200, label = 'thread condition' } = {}) {
  return waitUntil(async () => {
    const state = await getThreadState(protocol, sid, threadId)
    return predicate(state) ? state : null
  }, { timeoutMs, intervalMs, label })
}

export function readCommentsFile(dataDir, sid) {
  const file = path.join(dataDir, 'ext-sessions', sid, 'comments', 'comments.json')
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function commentsFileState(dataDir, sid, threadId) {
  const doc = readCommentsFile(dataDir, sid)
  const thread = (doc?.threads ?? []).find((t) => t.threadId === threadId) ?? null
  return { fileExists: doc !== null, schemaVersion: doc?.schemaVersion ?? null, thread }
}

/** 断言 comment.list 线程状态、views badgeKey 与 comments.json 一致。 */
export function assertConsistent(ev, label, { listState, fileState, expectedState, expectedBadge }) {
  const stateOk = listState.thread?.state === expectedState && fileState.thread?.state === expectedState
  ev.assert(`${label}：comment.list 状态=${expectedState} 且与 comments.json 一致`, stateOk, {
    channel: 'B',
    expected: `${expectedState} (list=comments.json)`,
    actual: `list=${listState.thread?.state} file=${fileState.thread?.state}`,
  })
  if (expectedBadge !== undefined) {
    ev.assert(`${label}：views.badgeKey=${expectedBadge}`, listState.view?.badgeKey === expectedBadge, {
      channel: 'B', expected: expectedBadge, actual: String(listState.view?.badgeKey),
    })
  }
}

export async function artifactRevision(protocol, sid, entry) {
  const listed = await listArtifacts(protocol, sid)
  const item = (listed.artifacts ?? []).find((a) => a.artifactId === `${sid}/${entry}`)
  return item?.revision
}

export async function injectReceipt(protocol, sessionId, receipt) {
  return protocol.call('comment.injectDeliveryReceipt', { sessionId, receipt }, { timeoutMs: 30_000 })
}
