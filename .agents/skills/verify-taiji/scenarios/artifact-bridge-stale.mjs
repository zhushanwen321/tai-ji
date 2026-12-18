/**
 * artifact-bridge-stale —— BR3：迟到帧 / 导航代次 / 边沿丢弃。
 */
import { readRendererConsole } from './lib-conn-datasync.mjs'
import {
  listArtifacts,
  promptTurn,
  setupSession,
  waitUntil,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const FORGED = `
  window.addEventListener('message', function (ev) {
    if (ev.data && ev.data.type === 'hello-ack') {
      var c = window.__TAIJI_ARTIFACT__
      function send(data) {
        window.parent.postMessage(Object.assign({ protocol: 1, artifactId: c.artifactId, revision: c.revision, loadId: c.loadId }, data), '*')
      }
      send({ type: 'content-size', payload: { height: 1500 }, revision: 'deadbeef' })
      send({ type: 'content-size', payload: { height: 1600 }, loadId: 'stale' })
    }
  })
`

const HTML_V1 = `<!doctype html><html><body style="margin:0">
<div style="height:600px">stale</div>
<button id="cta">go</button>
<script>
(function () {
  var origAdd = window.addEventListener.bind(window)
  window.addEventListener = function (type, fn, opts) {
    if (type === 'message' && typeof fn === 'function') {
      return origAdd(type, function (ev) {
        if (ev.data && ev.data.type === 'render-anchors') {
          window.__blockedRA = ev.data
          return
        }
        return fn(ev)
      }, opts)
    }
    return origAdd(type, fn, opts)
  }
})()
${FORGED}
<\/script>
</body></html>`

const HTML_V2 = `<!doctype html><html><body style="margin:0">
<div style="height:600px">stale-v2</div>
<button id="cta">go-v2</button>
<script>
${FORGED}
<\/script>
</body></html>`

export const meta = {
  id: 'artifact-bridge-stale',
  priority: 'P0',
  title: 'BR3：迟到帧（revision/loadId 错）丢弃 + 刷新新 loadId + 导航边沿丢弃未完成 resolve-anchors',
  covers: ['artifact-bridge'],
  requires: ['faux'],
  estimateSec: 150,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'br3.html' } } }], stopReason: 'toolUse' },
      { text: 'done', stopReason: 'stop' },
    ],
  },
  provable: [
    'revision=deadbeef / loadId=stale 的 content-size 帧被丢弃，高度不变',
    '刷新（新 loadId）后旧 loadId 帧被丢弃，新 iframe 高度不变',
    '刷新时旧文档未完成的 resolve-anchors 被导航边沿丢弃；钉层只反映新 loadId 解析结果',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev, dataDir } = ctx
  const { sid, artifactsRoot, page } = await setupSession(ctx, 'br3')
  const artifactId = `${sid}/br3.html`
  writeArtifact(artifactsRoot, 'br3.html', HTML_V1)

  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present br3 artifact')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  const iframe = page.locator('[data-testid="artifact-renderer-iframe"]')
  await iframe.waitFor({ state: 'visible', timeoutMs: 30_000 })
  await waitUntil(async () => {
    const unneg = await page.locator('[data-testid="artifact-bridge-unnegotiated"]').count()
    const h = await iframe.evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
    return unneg === 0 && h >= 600 ? h : null
  }, { timeoutMs: 20_000, intervalMs: 200, label: '桥 hello 完成' })
  const height1 = await iframe.evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
  const loadId1 = await iframe.getAttribute('data-load-id')

  // 迟到帧（revision / loadId 不符）应被丢弃：等 warn 日志出现
  await waitUntil(() => {
    const log = readRendererConsole(dataDir)
    return log.includes('[artifact-bridge] drop reason=revision') && log.includes('[artifact-bridge] drop reason=loadId')
  }, { timeoutMs: 20_000, intervalMs: 200, label: '迟到帧被 revision/loadId 校验丢弃' })
  const height2 = await iframe.evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
  ev.assert('revision=deadbeef / loadId=stale 帧未改变 iframe 高度', Math.abs(height2 - height1) <= 2, {
    channel: 'A', expected: String(height1), actual: String(height2),
  })

  // 阻塞旧文档的 resolve-anchors 响应（制造未完成请求）
  const oldFrame = page.frames().find((f) => f.url().includes('/artifact/'))
  if (!oldFrame) throw new Error('未定位到旧 iframe frame')
  await oldFrame.evaluate(() => { window.__blockedRA = null })
  const listBefore = await listArtifacts(protocol, sid)
  void listBefore
  const commentAdd = await protocol.call('comment.execute', {
    sessionId: sid,
    command: {
      type: 'add',
      key: { sessionId: sid, providerId: 'file', artifactId },
      anchor: { kind: 'element', selector: '#cta', text: 'go' },
      body: 'BR3 anchor',
    },
  }, { timeoutMs: 30_000 })
  const threadId = commentAdd?.thread?.threadId
  if (!threadId) throw new Error(`comment add failed: ${JSON.stringify(commentAdd)}`)
  await waitUntil(async () => Boolean(await oldFrame.evaluate(() => window.__blockedRA !== null)), {
    timeoutMs: 20_000, intervalMs: 200, label: '旧文档收到未完成的 resolve-anchors 请求',
  })
  const badgeBeforeRefresh = await page.locator(`[data-testid="artifact-anchor-badge-${threadId}"]`).count()
  ev.assert('未完成的 resolve-anchors 不产生钉层结果', badgeBeforeRefresh === 0, {
    channel: 'A', expected: 0, actual: badgeBeforeRefresh,
  })

  // 写 v2（去掉 blocker）并点击刷新 → 新 loadId 导航
  writeArtifact(artifactsRoot, 'br3.html', HTML_V2)
  await ui.click('testid=artifact-refresh-button', { timeoutMs: 20_000 })
  let loadId2 = null
  for (let i = 0; i < 80; i += 1) {
    const cur = await page.locator('[data-testid="artifact-renderer-iframe"]').getAttribute('data-load-id')
    if (cur && cur !== loadId1) { loadId2 = cur; break }
    await new Promise((r) => setTimeout(r, 250))
  }
  ev.assert('刷新后导航到新 loadId', typeof loadId2 === 'string' && loadId2 !== loadId1, {
    channel: 'A', expected: `≠ ${loadId1}`, actual: String(loadId2),
  })
  const iframe2 = page.locator('[data-testid="artifact-renderer-iframe"]')
  await waitUntil(async () => {
    const unneg = await page.locator('[data-testid="artifact-bridge-unnegotiated"]').count()
    const h = await iframe2.evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
    return unneg === 0 && h >= 600 ? h : null
  }, { timeoutMs: 20_000, intervalMs: 200, label: '刷新后新文档桥 hello 完成' })
  const height3 = await iframe2.evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
  ev.assert('刷新后新 iframe 高度不变（≈600px）', Math.abs(height3 - height1) <= 2, {
    channel: 'A', expected: String(height1), actual: String(height3),
  })

  // 钉层只反映新 loadId 的解析结果（新文档 #cta 可解析 → anchored；revision 因文件改写变旧 → 基于旧版本）
  let badgeText = ''
  await waitUntil(async () => {
    badgeText = await page.locator(`[data-testid="artifact-anchor-badge-${threadId}"]`).innerText({ timeout: 1000 }).catch(() => '')
    return badgeText.includes('基于旧版本') ? badgeText : null
  }, { timeoutMs: 20_000, intervalMs: 250, label: '新 loadId 解析结果落到钉层' })
  ev.assert('钉层只反映新 loadId 解析结果（anchored + 基于旧版本）', badgeText.includes('基于旧版本'), {
    channel: 'A', expected: '基于旧版本', actual: badgeText,
  })

  // 新 iframe 冒充旧 loadId 发帧 → 被 loadId 校验丢弃，高度不变
  const newFrame = page.frames().find((f) => f.url().includes('/artifact/') && f.url().includes(loadId2 ?? '__none__'))
  if (!newFrame) throw new Error('未定位到新 iframe frame')
  await newFrame.evaluate((oldLoadId) => {
    const c = window.__TAIJI_ARTIFACT__
    window.parent.postMessage({ protocol: 1, artifactId: c.artifactId, revision: c.revision, loadId: oldLoadId, type: 'content-size', payload: { height: 1700 } }, '*')
  }, loadId1)
  await waitUntil(() => {
    const log = readRendererConsole(dataDir)
    return log.split('[artifact-bridge] drop reason=loadId').length - 1 >= 3
  }, { timeoutMs: 15_000, intervalMs: 200, label: '旧 loadId 帧被丢弃（drop reason=loadId）' })
  const height4 = await iframe2.evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
  ev.assert('旧 loadId 帧被丢弃且高度不变', Math.abs(height4 - height1) <= 2, {
    channel: 'A', expected: String(height1), actual: String(height4),
  })

  console.log('ARTIFACT-BR3-OK')
  return { ok: true }
}
