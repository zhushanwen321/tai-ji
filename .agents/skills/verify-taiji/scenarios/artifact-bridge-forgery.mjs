/**
 * artifact-bridge-forgery —— BR1：伪造与超界丢弃（hello 前伪造 + 超界帧全部丢弃）。
 */
import fs from 'node:fs'
import path from 'node:path'

import { readRendererConsole } from './lib-conn-datasync.mjs'
import {
  listArtifacts,
  promptTurn,
  setupSession,
  waitUntil,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const HTML = `<!doctype html><html><body style="margin:0">
<div style="height:700px">forgery</div>
<script>
(function () {
  function send(data) {
    var c = window.__TAIJI_ARTIFACT__
    if (!c) return
    window.parent.postMessage(Object.assign({ protocol: 1, artifactId: c.artifactId, revision: c.revision, loadId: c.loadId }, data), '*')
  }
  document.addEventListener('DOMContentLoaded', function () {
    // hello 前：合法形状 element-picked（应被 before-hello 丢弃）
    send({ type: 'element-picked', payload: { selection: { anchorId: 'forged-pre', anchor: { kind: 'element', selector: '#x' } } } })
    // 词表外
    send({ type: 'comment-create', payload: {} })
    // protocol != 1
    send({ protocol: 99, type: 'content-size', payload: { height: 1300 } })
    // 超界高度（>20000）
    send({ type: 'content-size', payload: { height: 100000 } })
    // 超界文本（>160）
    send({ type: 'element-picked', payload: { selection: { anchorId: 'forged-text', anchor: { kind: 'element', selector: '#x', text: 'x'.repeat(1000) } } } })
    // 超界数组（>500）
    send({ type: 'anchors-resolved', payload: { results: Array.from({ length: 600 }, function (_, i) { return { anchorId: 'a' + i, match: 'anchored' } }) } })
  })
  window.addEventListener('message', function (ev) {
    if (ev.data && ev.data.type === 'hello-ack') {
      // 握手后再发一批超界/词表外帧（确保 ready 态下仍被限界丢弃）
      setTimeout(function () {
        send({ type: 'content-size', payload: { height: 100000 } })
        send({ type: 'comment-create', payload: {} })
      }, 60)
    }
  })
})()
<\/script>
</body></html>`

export const meta = {
  id: 'artifact-bridge-forgery',
  priority: 'P0',
  title: 'BR1：产物脚本伪造与超界帧全部丢弃；真桥 hello 到达 → ready',
  covers: ['artifact-bridge'],
  requires: ['faux'],
  estimateSec: 120,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'forgery.html' } } }], stopReason: 'toolUse' },
      { text: 'done', stopReason: 'stop' },
    ],
  },
  provable: [
    'hello 前伪造 element-picked / 词表外 comment-create / protocol=99 / height 100000 / text 1000 字 / results 600 项全部丢弃',
    '面板零草稿、comments.json 不存在或零线程、iframe 高度未被任何伪造/超界帧改变',
    '真桥 hello 到达 → 桥 ready（尚未协商徽标消失）',
    '宿主 warn 日志含原因码（invalid-or-out-of-bounds / element-picked-before-hello）',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev, dataDir } = ctx
  const { sid, artifactsRoot, page } = await setupSession(ctx, 'br1')
  const artifactId = `${sid}/forgery.html`
  writeArtifact(artifactsRoot, 'forgery.html', HTML)

  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present forgery artifact')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  const iframe = page.locator('[data-testid="artifact-renderer-iframe"]')
  await iframe.waitFor({ state: 'visible', timeoutMs: 30_000 })

  // 真桥 hello 到达 → ready；等待真实内容高度（700px 内容）
  await waitUntil(async () => {
    const unneg = await page.locator('[data-testid="artifact-bridge-unnegotiated"]').count()
    const h = await iframe.evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
    return unneg === 0 && Number.isFinite(h) && h >= 700 ? h : null
  }, { timeoutMs: 20_000, intervalMs: 200, label: '桥 hello 到达且高度自适应生效' })

  // 等握手后的第二批伪造帧被处理（日志出现 invalid-or-out-of-bounds 至少 2 次）
  await waitUntil(() => {
    const log = readRendererConsole(dataDir)
    const hits = log.split('drop reason=invalid-or-out-of-bounds').length - 1
    return hits >= 2 && log.includes('drop reason=element-picked-before-hello')
  }, { timeoutMs: 20_000, intervalMs: 200, label: '宿主 warn 日志含原因码' })

  const height = await iframe.evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
  ev.assert('iframe 高度未被伪造/超界帧改变（≈700px，非 480/100000）', height >= 690 && height <= 720, {
    channel: 'A', expected: '≈700px', actual: String(height),
  })
  const unnegCount = await page.locator('[data-testid="artifact-bridge-unnegotiated"]').count()
  ev.assert('真桥 hello 到达 → 桥 ready（尚未协商徽标消失）', unnegCount === 0, {
    channel: 'A', expected: 0, actual: unnegCount,
  })
  const draftCount = await page.locator('[data-testid="artifact-comment-draft"]').count()
  ev.assert('面板零草稿', draftCount === 0, { channel: 'A', expected: 0, actual: draftCount })

  const cl = await protocol.call('comment.list', { sessionId: sid }, { timeoutMs: 30_000 })
  const commentsFile = path.join(dataDir, 'ext-sessions', sid, 'comments', 'comments.json')
  const fileThreads = fs.existsSync(commentsFile) ? (JSON.parse(fs.readFileSync(commentsFile, 'utf8')).threads ?? []).length : 0
  ev.assert('comments.json 不存在或零线程', (cl.threads ?? []).length === 0 && fileThreads === 0, {
    channel: 'B', expected: '0 threads', actual: `list=${(cl.threads ?? []).length} file=${fileThreads}`,
  })

  const consoleLog = readRendererConsole(dataDir)
  ev.assert('宿主 warn 日志含原因码 invalid-or-out-of-bounds', consoleLog.includes('[artifact-bridge] drop reason=invalid-or-out-of-bounds'), {
    channel: 'C', expected: 'drop reason=invalid-or-out-of-bounds', actual: consoleLog.includes('drop reason=invalid-or-out-of-bounds') ? 'present' : 'missing',
  })
  ev.assert('宿主 warn 日志含原因码 element-picked-before-hello', consoleLog.includes('[artifact-bridge] drop reason=element-picked-before-hello'), {
    channel: 'C', expected: 'drop reason=element-picked-before-hello', actual: consoleLog.includes('drop reason=element-picked-before-hello') ? 'present' : 'missing',
  })

  console.log('ARTIFACT-BR1-OK')
  return { ok: true }
}
