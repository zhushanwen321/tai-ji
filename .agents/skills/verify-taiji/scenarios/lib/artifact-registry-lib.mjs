/**
 * artifact-registry 剧本共享小工具（AR1–AR7）。
 * 只做驱动与读取事实，不定义业务语义。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { activateSession } from '../lib-chat-log-ui.mjs'

export async function setupSession(ctx, label) {
  const { instance, protocol, ui, ev, dataDir } = ctx
  const page = await instance.page()
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `verify-${label}-`))
  const created = await protocol.call('session.create', { cwd, label }, { timeoutMs: 120_000 })
  const sid = created.session?.id
  if (!sid) throw new Error('session.create 未返回 sessionId')
  await protocol.subscribe(sid)
  const activation = await activateSession(ui, page, { sid })
  ev.step({ step: 'session.activate', channel: 'A', exitCode: 0, stats: { sid, via: activation.via } })
  const artifactsRoot = path.join(dataDir, 'ext-sessions', sid, 'artifacts')
  return { sid, cwd, page, artifactsRoot, created }
}

export function writeArtifact(artifactsRoot, rel, content) {
  const abs = path.join(artifactsRoot, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, 'utf8')
  return abs
}

export async function listArtifacts(protocol, sid) {
  return protocol.call('artifact.list', { sessionId: sid }, { timeoutMs: 30_000 })
}

/** 发一条 prompt 并等回合结束（确定性 turn 边界）；返回发消息前的帧游标。 */
export async function promptTurn(protocol, sid, text, { timeoutMs = 60_000 } = {}) {
  const since = protocol.events.length
  await protocol.send(sid, text)
  const end = await protocol.waitTurnEnd(sid, { since, timeoutMs })
  if (!end.ok) {
    throw new Error(`faux turn 非正常结束: type=${end.type} payload=${JSON.stringify(end.payload)}`)
  }
  return since
}

export function eventsSince(protocol, since, type) {
  return protocol.events.slice(since).filter((e) => (type === undefined ? true : e.type === type))
}

export async function waitForArtifactUpdated(protocol, sid, cause, artifactId, { since = 0, timeoutMs = 30_000 } = {}) {
  return protocol.waitFor(
    (e) => {
      if (e.type !== 'artifact.updated') return false
      const p = e.payload
      if (!p || p.sessionId !== sid) return false
      if (cause !== undefined && p.cause !== cause) return false
      if (artifactId !== undefined && p.artifactId !== artifactId) return false
      return true
    },
    { since, timeoutMs },
  )
}

export function countSidecars(artifactsRoot) {
  if (!fs.existsSync(artifactsRoot)) return 0
  let count = 0
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(p)
      else if (ent.isFile() && ent.name.endsWith('.artifact.json')) count += 1
    }
  }
  walk(artifactsRoot)
  return count
}

export function findArtifact(reply, sid, entry) {
  return (reply.artifacts ?? []).find((a) => a.providerId === 'file' && a.artifactId === `${sid}/${entry}`)
}

export function waitUntil(fn, { timeoutMs = 30_000, intervalMs = 250, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const value = await fn()
        if (value) return resolve(value)
      } catch {
        /* 重试到 deadline */
      }
      if (Date.now() >= deadline) return reject(new Error(`waitUntil 超时: ${label}`))
      setTimeout(tick, intervalMs)
    }
    void tick()
  })
}
