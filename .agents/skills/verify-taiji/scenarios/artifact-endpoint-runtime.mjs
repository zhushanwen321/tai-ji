/**
 * artifact-endpoint-runtime —— BR6：runtime 产物 HTTP 端点行为（bridge=1 注入 + CSP + 磁盘不含标记 + 无 bridge 零注入）。
 */
import fs from 'node:fs'
import path from 'node:path'

import { readRuntimePort } from './lib-conn-datasync.mjs'
import { setupSession, writeArtifact } from './lib/artifact-registry-lib.mjs'

export const meta = {
  id: 'artifact-endpoint-runtime',
  priority: 'P0',
  title: 'BR6：真实 runtime 端点 GET bridge=1 注入桥脚本 + CSP + 磁盘不变；无 bridge 字节一致',
  covers: ['artifact-bridge', 'artifact.list'],
  requires: ['none'],
  estimateSec: 90,
  provable: [
    'WS artifact.ticket 取票成功',
    'GET /artifact/<sid>/<ticket>/index.html?bridge=1&revision=r&loadId=l → 响应含桥标记 __TAIJI_ARTIFACT__',
    '响应 Content-Security-Policy 含 script-src \'unsafe-inline\'',
    '磁盘文件不含桥标记',
    'GET 同路径不带 bridge=1 → 响应字节与磁盘完全一致（零注入）',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ev, dataDir } = ctx
  const { sid, artifactsRoot } = await setupSession(ctx, 'br6')
  const diskHtml = '<!doctype html><html><body><h1>endpoint</h1></body></html>'
  const absPath = writeArtifact(artifactsRoot, 'index.html', diskHtml)

  const ticketReply = await protocol.call('artifact.ticket', { sessionId: sid }, {
    replyType: 'artifact.ticket:result',
    timeoutMs: 30_000,
  })
  const ticket = ticketReply?.ticket
  ev.assert('WS artifact.ticket 取票成功', typeof ticket === 'string' && ticket.length > 0, {
    channel: 'B', expected: 'ticket string', actual: JSON.stringify(ticketReply),
  })
  if (typeof ticket !== 'string' || ticket.length === 0) {
    throw new Error(`artifact.ticket failed: ${JSON.stringify(ticketReply)}`)
  }

  const port = readRuntimePort(dataDir)
  if (!port) throw new Error('runtime.port 缺失')
  const base = `http://127.0.0.1:${port}/artifact/${sid}/${ticket}/index.html`

  const resBridge = await fetch(`${base}?bridge=1&revision=r1&loadId=l1`)
  const bridgeText = await resBridge.text()
  const csp = resBridge.headers.get('content-security-policy') ?? ''
  ev.assert('bridge=1 响应 200 且含桥标记 __TAIJI_ARTIFACT__', resBridge.status === 200 && bridgeText.includes('__TAIJI_ARTIFACT__'), {
    channel: 'B', expected: '200 + __TAIJI_ARTIFACT__', actual: `status=${resBridge.status} marker=${bridgeText.includes('__TAIJI_ARTIFACT__')}`,
  })
  ev.assert('响应 CSP 头含 script-src \'unsafe-inline\'', csp.includes("script-src 'unsafe-inline'"), {
    channel: 'B', expected: "script-src 'unsafe-inline'", actual: csp,
  })
  const diskText = fs.readFileSync(absPath, 'utf8')
  ev.assert('磁盘文件不含桥标记', !diskText.includes('__TAIJI_ARTIFACT__'), {
    channel: 'C', expected: 'no marker on disk', actual: diskText.includes('__TAIJI_ARTIFACT__') ? 'marker present' : 'clean',
  })

  const resPlain = await fetch(`${base}?r=1`)
  const plainBytes = Buffer.from(await resPlain.arrayBuffer())
  const diskBytes = fs.readFileSync(absPath)
  ev.assert('无 bridge=1 响应与磁盘字节完全一致（零注入）', resPlain.status === 200 && plainBytes.equals(diskBytes), {
    channel: 'B', expected: `status=200 bytes=${diskBytes.length}`, actual: `status=${resPlain.status} bytes=${plainBytes.length}`,
  })

  console.log('ARTIFACT-BR6-OK')
  return { ok: true }
}
