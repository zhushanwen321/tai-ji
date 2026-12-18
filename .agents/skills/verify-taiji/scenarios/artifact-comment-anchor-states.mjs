/**
 * artifact-comment-anchor-states —— CM4：锚点 match × outdated 四种呈现。
 */
import {
  artifactRevision,
  commentsFileState,
  getThreadState,
} from './lib/artifact-comment-lib.mjs'
import {
  promptTurn,
  setupSession,
  waitForArtifactUpdated,
  waitUntil,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const html = (body) => `<!doctype html><html><body style="margin:0"><div style="height:600px">${body}</div></body></html>`

export const meta = {
  id: 'artifact-comment-anchor-states',
  priority: 'P0',
  title: 'CM4：锚点 match × outdated 四种呈现（当前 / 基于旧版本 / 模糊匹配 / 未找到锚点）',
  covers: ['comment.list', 'artifact-bridge', 'artifact.updated'],
  requires: ['faux'],
  estimateSec: 180,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'cm4.html' } } }], stopReason: 'toolUse' },
      { text: 'setup done', stopReason: 'stop' },
      { text: 'reconcile 1', toolCalls: [{ name: 'bash', args: { command: 'ls' } }], stopReason: 'toolUse' },
      { text: 'done 1', stopReason: 'stop' },
      { text: 'reconcile 2', toolCalls: [{ name: 'bash', args: { command: 'ls' } }], stopReason: 'toolUse' },
      { text: 'done 2', stopReason: 'stop' },
      { text: 'reconcile 3', toolCalls: [{ name: 'bash', args: { command: 'ls' } }], stopReason: 'toolUse' },
      { text: 'done 3', stopReason: 'stop' },
      { text: 'reconcile 4', toolCalls: [{ name: 'bash', args: { command: 'ls' } }], stopReason: 'toolUse' },
      { text: 'done 4', stopReason: 'stop' },
    ],
  },
  provable: [
    '① 内容无关改动（改 other.html）→ cm4 revision 不变、baseRevision=当前 revision（outdated false），锚点 anchored → 当前',
    '② 同 id 改文字 → revision 变（outdated true），锚点 anchored → 基于旧版本',
    '③ 删 id 保留同文字 button → 锚点 stale → 模糊匹配',
    '④ 删掉 button → 锚点 lost → 未找到锚点',
    '四步线程数不变（1）',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev, page, dataDir } = ctx
  const { sid, artifactsRoot, page: p } = await setupSession(ctx, 'cm4')
  const pg = p ?? page
  const entry = 'cm4.html'
  writeArtifact(artifactsRoot, entry, html('<button id="cta">立即预约</button>'))
  writeArtifact(artifactsRoot, 'other.html', html('<p>other v1</p>'))
  const artifactId = `${sid}/${entry}`

  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present cm4.html')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  const iframe = pg.locator('[data-testid="artifact-renderer-iframe"]')
  await iframe.waitFor({ state: 'visible', timeoutMs: 30_000 })
  await waitUntil(async () => ((await pg.locator('[data-testid="artifact-bridge-unnegotiated"]').count()) === 0 ? true : null), {
    timeoutMs: 20_000, intervalMs: 200, label: '桥 hello 完成',
  })

  const add = await protocol.call('comment.execute', {
    sessionId: sid,
    command: {
      type: 'add',
      key: { sessionId: sid, providerId: 'file', artifactId },
      anchor: { kind: 'element', selector: '#cta', text: '立即预约' },
      body: 'CM4 anchor thread',
    },
  }, { timeoutMs: 30_000 })
  const threadId = add?.thread?.threadId
  if (!threadId) throw new Error(`add failed: ${JSON.stringify(add)}`)
  const baseRevision = add.thread.baseRevision
  const badgeSel = `[data-testid="artifact-anchor-badge-${threadId}"]`
  const waitBadge = (text, label) => waitUntil(async () => {
    const got = await pg.locator(badgeSel).innerText({ timeout: 500 }).catch(() => '')
    return got === text ? got : null
  }, { timeoutMs: 20_000, intervalMs: 250, label })
  const waitReconcileEdge = async (targetArtifactId) => {
    const cur = protocol.events.length
    const prompt = `trigger reconcile ${cur}`
    // 用固定队列顺序，prompt 文本不影响
    void prompt
  }

  // 初始：精确当前
  await waitBadge('当前', '初始 anchored + outdated false → 当前')

  // ① 内容无关改动（改 other.html）
  writeArtifact(artifactsRoot, 'other.html', html('<p>other v2</p>'))
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'reconcile 1')
  await waitForArtifactUpdated(protocol, sid, 'changed', `${sid}/other.html`, { since: cursor })
  let curRev = await artifactRevision(protocol, sid, entry)
  let st = await getThreadState(protocol, sid, threadId)
  ev.assert('① other.html 改动后 cm4 revision 不变 → outdated false', curRev === baseRevision && st.thread.baseRevision === curRev, {
    channel: 'B', expected: `revision=${baseRevision}`, actual: `current=${curRev} base=${st.thread.baseRevision}`,
  })
  let badge = await waitBadge('当前', '① 当前')
  ev.assert('① 锚点呈现「当前」（anchored + outdated false）', badge === '当前', { channel: 'A', expected: '当前', actual: badge })

  // ② 同 id 改文字
  writeArtifact(artifactsRoot, entry, html('<button id="cta">立即预约（改文字）</button>'))
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'reconcile 2')
  await waitForArtifactUpdated(protocol, sid, 'changed', artifactId, { since: cursor })
  curRev = await artifactRevision(protocol, sid, entry)
  st = await getThreadState(protocol, sid, threadId)
  ev.assert('② 同 id 改文字后 outdated true', curRev !== baseRevision && st.thread.baseRevision !== curRev, {
    channel: 'B', expected: `current ≠ ${baseRevision}`, actual: `current=${curRev}`,
  })
  badge = await waitBadge('基于旧版本', '② 基于旧版本')
  ev.assert('② 锚点呈现「基于旧版本」（anchored + outdated true）', badge === '基于旧版本', { channel: 'A', expected: '基于旧版本', actual: badge })

  // ③ 删 id 保留同文字 button
  writeArtifact(artifactsRoot, entry, html('<button>立即预约</button>'))
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'reconcile 3')
  await waitForArtifactUpdated(protocol, sid, 'changed', artifactId, { since: cursor })
  badge = await waitBadge('模糊匹配', '③ 模糊匹配')
  curRev = await artifactRevision(protocol, sid, entry)
  st = await getThreadState(protocol, sid, threadId)
  ev.assert('③ 删 id 保留同文字 → stale（模糊匹配）且 outdated true', badge === '模糊匹配' && st.thread.baseRevision !== curRev, {
    channel: 'A', expected: '模糊匹配 + outdated', actual: `badge=${badge} base=${st.thread.baseRevision} current=${curRev}`,
  })

  // ④ 删掉 button
  writeArtifact(artifactsRoot, entry, html('<p>no button any more</p>'))
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'reconcile 4')
  await waitForArtifactUpdated(protocol, sid, 'changed', artifactId, { since: cursor })
  badge = await waitBadge('未找到锚点', '④ 未找到锚点')
  curRev = await artifactRevision(protocol, sid, entry)
  st = await getThreadState(protocol, sid, threadId)
  ev.assert('④ 删掉 button → lost（未找到锚点）且 outdated true', badge === '未找到锚点' && st.thread.baseRevision !== curRev, {
    channel: 'A', expected: '未找到锚点 + outdated', actual: `badge=${badge}`,
  })

  // 线程数不变
  const listFinal = await protocol.call('comment.list', { sessionId: sid }, { timeoutMs: 30_000 })
  ev.assert('四步改动后线程数不变（1）', (listFinal.threads ?? []).length === 1 && listFinal.threads[0].threadId === threadId, {
    channel: 'B', expected: '1 thread', actual: JSON.stringify((listFinal.threads ?? []).map((t) => t.threadId)),
  })
  ev.assert('comments.json 线程状态与列表一致', commentsFileState(dataDir, sid, threadId).thread?.state === st.thread.state, {
    channel: 'C', expected: st.thread.state, actual: commentsFileState(dataDir, sid, threadId).thread?.state,
  })

  console.log('ARTIFACT-CM4-OK')
  return { ok: true }
}
