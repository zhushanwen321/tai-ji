/**
 * artifact-registry-supporting —— AR2：支撑文件变更（目录约定归属）+ 已 present 时 iframe 重导航。
 */
import {
  findArtifact,
  listArtifacts,
  promptTurn,
  setupSession,
  waitForArtifactUpdated,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

export const meta = {
  id: 'artifact-registry-supporting',
  priority: 'P0',
  title: 'AR2：支撑文件 style.css 变更 → changed（目录约定归属）+ iframe 重导航',
  covers: ['artifact.list', 'artifact.updated', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 180,
  faux: {
    responses: [
      // turn1：触发首次发现
      { text: 'trigger discover', toolCalls: [{ name: 'bash', args: { command: 'ls' } }], stopReason: 'toolUse' },
      { text: 'discover done', stopReason: 'stop' },
      // turn2：present（deferred 先 tool_search）
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'site/index.html' } } }], stopReason: 'toolUse' },
      { text: 'present done', stopReason: 'stop' },
      // turn3：触发支撑文件变更对账
      { text: 'trigger change', toolCalls: [{ name: 'bash', args: { command: 'ls' } }], stopReason: 'toolUse' },
      { text: 'change done', stopReason: 'stop' },
    ],
  },
  provable: [
    '改 site/style.css 后对账边沿发 artifact.updated {cause: changed}，payload ArtifactKey = {sessionId, providerId:file, artifactId:<sid>/site/index.html}',
    'revision 与改前不同（前后取值对比）',
    '评审台已 present 时 iframe 重导航（loadId 变化）',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev } = ctx
  const { sid, artifactsRoot, page } = await setupSession(ctx, 'ar2')
  const artifactId = `${sid}/site/index.html`

  await listArtifacts(protocol, sid)
  writeArtifact(artifactsRoot, 'site/index.html', '<!doctype html><html><body><h1>site</h1><p>v1</p></body></html>')
  writeArtifact(artifactsRoot, 'site/style.css', 'body{margin:0;color:#111}')

  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'trigger discover')
  await waitForArtifactUpdated(protocol, sid, 'discovered', artifactId, { since: cursor })
  const before = await listArtifacts(protocol, sid)
  const ref1 = findArtifact(before, sid, 'site/index.html')
  const rev1 = ref1?.revision
  ev.assert('首次发现 revision 非空', typeof rev1 === 'string' && rev1.length > 0, {
    channel: 'B', expected: 'non-empty revision', actual: JSON.stringify(ref1),
  })

  // present 打开评审台并记录旧 iframe loadId
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present artifact')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  const iframe = page.locator('[data-testid="artifact-renderer-iframe"]')
  await iframe.waitFor({ state: 'visible', timeoutMs: 30_000 })
  const loadId1 = await iframe.getAttribute('data-load-id')

  // 改支撑文件（目录约定归属）：revision 变化 → changed → iframe 重导航
  writeArtifact(artifactsRoot, 'site/style.css', 'body{margin:0;color:#ff0000}')
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'trigger change')
  const changed = await waitForArtifactUpdated(protocol, sid, 'changed', artifactId, { since: cursor })
  ev.assert('支撑文件变更发 changed 且 ArtifactKey 精确一致', changed.payload.sessionId === sid && changed.payload.providerId === 'file' && changed.payload.artifactId === artifactId, {
    channel: 'B',
    expected: JSON.stringify({ sessionId: sid, providerId: 'file', artifactId }),
    actual: JSON.stringify(changed.payload),
  })
  const after = await listArtifacts(protocol, sid)
  const ref2 = findArtifact(after, sid, 'site/index.html')
  ev.assert('changed 帧与清单 revision 与改前不同', typeof ref2?.revision === 'string' && ref2.revision !== rev1 && changed.payload.revision === ref2.revision, {
    channel: 'B',
    expected: `≠ ${rev1} and matches list`,
    actual: `${ref2?.revision} / frame=${changed.payload.revision}`,
  })

  let loadId2 = null
  for (let i = 0; i < 80; i += 1) {
    const cur = await iframe.getAttribute('data-load-id')
    if (cur && cur !== loadId1) { loadId2 = cur; break }
    await new Promise((r) => setTimeout(r, 250))
  }
  ev.assert('评审台 iframe 重导航（loadId 变化）', typeof loadId2 === 'string' && loadId2 !== loadId1, {
    channel: 'A', expected: `new loadId ≠ ${loadId1}`, actual: String(loadId2),
  })

  console.log('ARTIFACT-AR2-OK')
  return { ok: true }
}
