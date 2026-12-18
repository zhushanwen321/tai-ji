/**
 * artifact-registry-bash —— AR3：bash 写入一律 discovered（S11），浮层不动。
 */
import fs from 'node:fs'
import path from 'node:path'

import {
  findArtifact,
  listArtifacts,
  promptTurn,
  setupSession,
  waitForArtifactUpdated,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const BASH_WRITE =
  'for d in "$TAIJI_AGENT_DATA_DIR"/ext-sessions/*; do mkdir -p "$d/artifacts" && echo \'<html><body><h1>from bash</h1></body></html>\' > "$d/artifacts/bash.html"; done'

export const meta = {
  id: 'artifact-registry-bash',
  priority: 'P0',
  title: 'AR3：faux bash 写入 bash.html → discovered（与 write 工具同语义），artifact.list 2 条，浮层不动',
  covers: ['artifact.list', 'artifact.updated'],
  requires: ['faux'],
  estimateSec: 120,
  faux: {
    responses: [
      // turn1：先建立一个基线后已有产物（base.html）+ 触发对账
      { text: 'trigger base', toolCalls: [{ name: 'bash', args: { command: 'ls' } }], stopReason: 'toolUse' },
      { text: 'base done', stopReason: 'stop' },
      // turn2：bash 运行期拼 $TAIJI_AGENT_DATA_DIR 写 bash.html
      { text: 'write bash.html', toolCalls: [{ name: 'bash', args: { command: BASH_WRITE } }], stopReason: 'toolUse' },
      { text: 'bash done', stopReason: 'stop' },
    ],
  },
  provable: [
    'bash 工具结束边沿发 artifact.updated {cause: discovered}（artifactId=<sid>/bash.html）',
    'artifact.list 2 条（base.html + bash.html）',
    '浮层不动（无 present）',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ev, dataDir } = ctx
  const { sid, artifactsRoot, page } = await setupSession(ctx, 'ar3')

  await listArtifacts(protocol, sid)
  writeArtifact(artifactsRoot, 'base.html', '<html><body><p>base</p></body></html>')

  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'trigger base')
  await waitForArtifactUpdated(protocol, sid, 'discovered', `${sid}/base.html`, { since: cursor })
  const baselineList = await listArtifacts(protocol, sid)
  ev.assert('基线后首个产物 base.html 已发现', findArtifact(baselineList, sid, 'base.html') !== undefined && (baselineList.artifacts ?? []).length === 1, {
    channel: 'B', expected: '1 entry base.html', actual: JSON.stringify(baselineList.artifacts),
  })

  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'bash write artifact')
  const discovered = await waitForArtifactUpdated(protocol, sid, 'discovered', `${sid}/bash.html`, { since: cursor })
  ev.assert('bash 写入工具结束边沿发 discovered（不因工具名而异）', discovered.payload.providerId === 'file' && discovered.payload.artifactId === `${sid}/bash.html`, {
    channel: 'B', expected: `file ${sid}/bash.html discovered`, actual: JSON.stringify(discovered.payload),
  })
  const bashAbs = path.join(artifactsRoot, 'bash.html')
  ev.assert('bash.html 确实经 bash 运行期写入 artifacts 树', fs.existsSync(bashAbs), {
    channel: 'C', expected: 'exists', actual: fs.existsSync(bashAbs) ? 'exists' : 'missing',
  })

  const listed = await listArtifacts(protocol, sid)
  const entries = listed.artifacts ?? []
  ev.assert('artifact.list 2 条（base.html + bash.html）', entries.length === 2 && findArtifact(listed, sid, 'base.html') !== undefined && findArtifact(listed, sid, 'bash.html') !== undefined, {
    channel: 'B', expected: '2 entries base.html + bash.html', actual: JSON.stringify(entries),
  })
  const overlayCount = await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()
  ev.assert('浮层不动（未打开）', overlayCount === 0, { channel: 'A', expected: 0, actual: overlayCount })
  void dataDir

  console.log('ARTIFACT-AR3-OK')
  return { ok: true }
}
