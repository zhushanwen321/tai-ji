/**
 * artifact-bridge-sibling —— BR2：来源校验（renderer 主 frame 伪造被 event.source 拦截）。
 */
import { readRendererConsole } from './lib-conn-datasync.mjs'
import {
  findArtifact,
  listArtifacts,
  promptTurn,
  setupSession,
  waitUntil,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const HTML = `<!doctype html><html><body style="margin:0"><div style="height:600px">sibling</div></body></html>`

export const meta = {
  id: 'artifact-bridge-sibling',
  priority: 'P0',
  title: 'BR2：主 frame 伪造合法形状 content-size 帧 → event.source 校验丢弃，高度不变，桥仍 ready',
  covers: ['artifact-bridge'],
  requires: ['faux'],
  estimateSec: 120,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'br2.html' } } }], stopReason: 'toolUse' },
      { text: 'done', stopReason: 'stop' },
    ],
  },
  provable: [
    '主 frame postMessage 合法形状帧含正确 artifactId/revision/loadId → event.source ≠ iframe.contentWindow → 丢弃',
    'iframe 高度不变；桥状态仍 ready',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev, dataDir } = ctx
  const { sid, artifactsRoot, page } = await setupSession(ctx, 'br2')
  const artifactId = `${sid}/br2.html`
  writeArtifact(artifactsRoot, 'br2.html', HTML)

  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present br2 artifact')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  const iframe = page.locator('[data-testid="artifact-renderer-iframe"]')
  await iframe.waitFor({ state: 'visible', timeoutMs: 30_000 })
  await waitUntil(async () => {
    const unneg = await page.locator('[data-testid="artifact-bridge-unnegotiated"]').count()
    const h = await iframe.evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
    return unneg === 0 && h >= 600 ? true : null
  }, { timeoutMs: 20_000, intervalMs: 200, label: '桥 hello 完成' })

  const heightBefore = await iframe.evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
  const revision = findArtifact(await listArtifacts(protocol, sid), sid, 'br2.html')?.revision
  const loadId = await iframe.getAttribute('data-load-id')
  await page.evaluate((frame) => {
    window.postMessage({
      protocol: 1,
      artifactId: frame.artifactId,
      revision: frame.revision,
      loadId: frame.loadId,
      type: 'content-size',
      payload: { height: 1500 },
    }, '*')
  }, { artifactId, revision, loadId })

  await waitUntil(() => readRendererConsole(dataDir).includes('[artifact-bridge] drop reason=source'), {
    timeoutMs: 15_000, intervalMs: 200, label: 'renderer 主 frame 伪造被 source 校验丢弃',
  })
  const heightAfter = await iframe.evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
  ev.assert('iframe 高度不变（主 frame 伪造帧被丢弃）', Math.abs(heightAfter - heightBefore) <= 2 && heightAfter < 700, {
    channel: 'A', expected: String(heightBefore), actual: String(heightAfter),
  })
  const unnegCount = await page.locator('[data-testid="artifact-bridge-unnegotiated"]').count()
  ev.assert('桥状态仍 ready（尚未协商徽标不在场）', unnegCount === 0, { channel: 'A', expected: 0, actual: unnegCount })
  const log = readRendererConsole(dataDir)
  ev.assert('宿主 warn 日志含原因码 source', log.includes('[artifact-bridge] drop reason=source'), {
    channel: 'C', expected: 'drop reason=source', actual: log.includes('drop reason=source') ? 'present' : 'missing',
  })

  console.log('ARTIFACT-BR2-OK')
  return { ok: true }
}
