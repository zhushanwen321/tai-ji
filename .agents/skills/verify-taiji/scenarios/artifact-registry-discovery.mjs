/**
 * artifact-registry-discovery —— AR1：自动发现 = discovered（基线后）。
 */
import {
  countSidecars,
  findArtifact,
  listArtifacts,
  promptTurn,
  setupSession,
  waitForArtifactUpdated,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

export const meta = {
  id: 'artifact-registry-discovery',
  priority: 'P0',
  title: 'AR1：自动发现 = discovered（基线后；site/index.html + 支撑文件 + scratch.txt）',
  covers: ['artifact.list', 'artifact.updated'],
  requires: ['faux'],
  estimateSec: 120,
  faux: {
    responses: [
      { text: 'trigger reconcile', toolCalls: [{ name: 'bash', args: { command: 'ls' } }], stopReason: 'toolUse' },
      { text: 'turn done', stopReason: 'stop' },
    ],
  },
  provable: [
    '基线后写入 site/index.html + site/style.css + scratch.txt → artifact.updated {cause: discovered}（artifactId=<sid>/site/index.html、providerId=file）',
    'artifact.list 恰 1 条（kind=html / format=html / revision 非空摘要字符串）且 diagnostics 空',
    'scratch.txt 不在清单；artifacts 树内零 .artifact.json；浮层未打开',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ev } = ctx
  const { sid, artifactsRoot, page } = await setupSession(ctx, 'ar1')

  const baseline = await listArtifacts(protocol, sid)
  ev.assert('基线 artifact.list 为空', (baseline.artifacts ?? []).length === 0, {
    channel: 'B',
    expected: '[]',
    actual: JSON.stringify(baseline.artifacts),
  })

  writeArtifact(artifactsRoot, 'site/index.html', '<!doctype html><html><body><h1>site</h1></body></html>')
  writeArtifact(artifactsRoot, 'site/style.css', 'body{margin:0}')
  writeArtifact(artifactsRoot, 'scratch.txt', 'not an artifact')

  const cursor = protocol.events.length
  await promptTurn(protocol, sid, 'trigger reconcile')
  const discovered = await waitForArtifactUpdated(protocol, sid, 'discovered', `${sid}/site/index.html`, { since: cursor })
  ev.assert('对账边沿发 artifact.updated {cause: discovered}', discovered.payload.providerId === 'file' && discovered.payload.artifactId === `${sid}/site/index.html`, {
    channel: 'B',
    expected: `file ${sid}/site/index.html discovered`,
    actual: JSON.stringify(discovered.payload),
  })

  const listed = await listArtifacts(protocol, sid)
  const entry = findArtifact(listed, sid, 'site/index.html')
  ev.assert('artifact.list 恰 1 条且为 site/index.html', (listed.artifacts ?? []).length === 1 && entry !== undefined, {
    channel: 'B',
    expected: '1 entry site/index.html',
    actual: JSON.stringify(listed.artifacts),
  })
  ev.assert('kind=html / format=html / revision 非空摘要字符串', entry?.kind === 'html' && entry?.format === 'html' && typeof entry?.revision === 'string' && entry.revision.length > 0, {
    channel: 'B',
    expected: 'kind=html format=html revision non-empty',
    actual: JSON.stringify(entry),
  })
  ev.assert('diagnostics 为空', (listed.diagnostics ?? []).length === 0, {
    channel: 'B',
    expected: '[]',
    actual: JSON.stringify(listed.diagnostics),
  })
  ev.assert('scratch.txt 不在清单', (listed.artifacts ?? []).every((a) => !a.artifactId.endsWith('scratch.txt')), {
    channel: 'B',
    expected: 'scratch.txt absent',
    actual: JSON.stringify(listed.artifacts),
  })
  ev.assert('artifacts 树内零 .artifact.json', countSidecars(artifactsRoot) === 0, {
    channel: 'C',
    expected: 0,
    actual: countSidecars(artifactsRoot),
  })
  const overlayCount = await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()
  ev.assert('浮层未打开（无 present）', overlayCount === 0, { channel: 'A', expected: 0, actual: overlayCount })

  console.log('ARTIFACT-AR1-OK')
  return { ok: true }
}
