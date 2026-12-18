/**
 * artifact-registry-revision —— AR6：内容事实不是 mtime（touch / ls 无帧，内容追加才 changed）。
 */
import {
  eventsSince,
  findArtifact,
  listArtifacts,
  promptTurn,
  setupSession,
  waitForArtifactUpdated,
} from './lib/artifact-registry-lib.mjs'

const BASH_WRITE = `for d in "$TAIJI_AGENT_DATA_DIR"/ext-sessions/*; do mkdir -p "$d/artifacts" && echo '<html><body><p>v1</p></body></html>' > "$d/artifacts/a.html"; done`
const BASH_TOUCH = `for f in "$TAIJI_AGENT_DATA_DIR"/ext-sessions/*/artifacts/a.html; do touch "$f"; done`
const BASH_LS = 'ls "$TAIJI_AGENT_DATA_DIR"/ext-sessions/*/artifacts/'
const BASH_APPEND = `for f in "$TAIJI_AGENT_DATA_DIR"/ext-sessions/*/artifacts/a.html; do echo '<p>x</p>' >> "$f"; done`

export const meta = {
  id: 'artifact-registry-revision',
  priority: 'P0',
  title: 'AR6：内容事实不是 mtime（touch/ls 无帧 → 追加内容 changed 且 revision 变化）',
  covers: ['artifact.list', 'artifact.updated'],
  requires: ['faux'],
  estimateSec: 150,
  faux: {
    responses: [
      { text: 'write a.html', toolCalls: [{ name: 'bash', args: { command: BASH_WRITE } }], stopReason: 'toolUse' },
      { text: 'write done', stopReason: 'stop' },
      { text: 'touch a.html', toolCalls: [{ name: 'bash', args: { command: BASH_TOUCH } }], stopReason: 'toolUse' },
      { text: 'touch done', stopReason: 'stop' },
      { text: 'ls artifacts', toolCalls: [{ name: 'bash', args: { command: BASH_LS } }], stopReason: 'toolUse' },
      { text: 'ls done', stopReason: 'stop' },
      { text: 'append content', toolCalls: [{ name: 'bash', args: { command: BASH_APPEND } }], stopReason: 'toolUse' },
      { text: 'append done', stopReason: 'stop' },
    ],
  },
  provable: [
    'bash 写入 a.html → discovered，revision r1',
    'touch a.html → 无 artifact.updated 帧，revision 仍 r1',
    'bash ls → 无 artifact.updated 帧',
    'bash 追加内容 → changed，revision r2 ≠ r1，且非 changed 帧数为 0',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ev } = ctx
  const { sid } = await setupSession(ctx, 'ar6')
  const artifactId = `${sid}/a.html`

  await listArtifacts(protocol, sid)
  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'write a.html via bash')
  const discovered = await waitForArtifactUpdated(protocol, sid, 'discovered', artifactId, { since: cursor })
  const r1 = discovered.payload.revision
  ev.assert('bash 写入 a.html → discovered 且 revision r1 非空', typeof r1 === 'string' && r1.length > 0, {
    channel: 'B', expected: 'discovered + non-empty revision', actual: JSON.stringify(discovered.payload),
  })

  // touch + ls：两次工具边沿均不应产生任何帧
  const nonChangeCursor = protocol.events.length
  await promptTurn(protocol, sid, 'touch a.html')
  await promptTurn(protocol, sid, 'ls artifacts')
  const framesAfterTouchLss = eventsSince(protocol, nonChangeCursor, 'artifact.updated')
  const listAfterTouch = await listArtifacts(protocol, sid)
  const refAfterTouch = findArtifact(listAfterTouch, sid, 'a.html')
  ev.assert('touch + ls 后无 artifact.updated 帧', framesAfterTouchLss.length === 0, {
    channel: 'B', expected: 0, actual: JSON.stringify(framesAfterTouchLss.map((e) => e.payload)),
  })
  ev.assert('touch + ls 后 revision 仍 r1', refAfterTouch?.revision === r1, {
    channel: 'B', expected: r1, actual: JSON.stringify(refAfterTouch),
  })

  // 追加内容 → changed，revision r2 != r1，且这整段窗口只有这一条 updated 帧
  const appendCursor = protocol.events.length
  await promptTurn(protocol, sid, 'append to a.html')
  const changed = await waitForArtifactUpdated(protocol, sid, 'changed', artifactId, { since: appendCursor })
  const r2 = changed.payload.revision
  ev.assert('追加内容 → changed 且 revision r2 ≠ r1', typeof r2 === 'string' && r2.length > 0 && r2 !== r1, {
    channel: 'B', expected: `changed ≠ ${r1}`, actual: JSON.stringify(changed.payload),
  })
  const listFinal = await listArtifacts(protocol, sid)
  const refFinal = findArtifact(listFinal, sid, 'a.html')
  ev.assert('artifact.list revision = r2', refFinal?.revision === r2, {
    channel: 'B', expected: r2, actual: JSON.stringify(refFinal),
  })
  const allUpdated = eventsSince(protocol, nonChangeCursor, 'artifact.updated')
  ev.assert('touch/ls/append 全窗口仅 1 条 artifact.updated（append → changed）', allUpdated.length === 1 && allUpdated[0].payload?.cause === 'changed' && allUpdated[0].payload?.revision === r2, {
    channel: 'B', expected: '1 changed frame', actual: JSON.stringify(allUpdated.map((e) => e.payload)),
  })

  console.log('ARTIFACT-AR6-OK')
  return { ok: true }
}
