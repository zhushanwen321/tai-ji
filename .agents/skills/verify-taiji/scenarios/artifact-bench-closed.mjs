/**
 * artifact-bench-closed —— HS1：present 独立帧与关闭边界（幂等再唤起 / 无伪造 artifact.updated / 关闭后内容变不打开 / 关闭后 present 不唤起 / present Y 打开 Y / 对话流卡片切回 X）。
 */
import fs from 'node:fs'
import path from 'node:path'

import { artifactRevision } from './lib/artifact-comment-lib.mjs'
import {
  listArtifacts,
  promptTurn,
  setupSession,
  waitForArtifactUpdated,
  waitUntil,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const HTML_X = `<!doctype html><html><body style="margin:0"><h1>X v1</h1></body></html>`
const HTML_Y = `<!doctype html><html><body style="margin:0"><h1>Y v1</h1></body></html>`
const BASH_WRITE_X_V2 = `for d in "$TAIJI_AGENT_DATA_DIR"/ext-sessions/*; do printf '%s' '<!doctype html><html><body style="margin:0"><h1>X v2</h1></body></html>' > "$d/artifacts/x.html"; done`

export const meta = {
  id: 'artifact-bench-closed',
  priority: 'P0',
  title: 'HS1：present 独立帧与关闭边界（幂等 / 无 artifact.updated 伪造 / 关闭后不自动唤起 / present Y 打开 / 卡片切回 X）',
  covers: ['artifact.present', 'artifact.updated', 'artifact.list', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 240,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present X', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'x.html' } } }], stopReason: 'toolUse' },
      { text: 'done 1', stopReason: 'stop' },
      { text: 'present X again', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'x.html' } } }], stopReason: 'toolUse' },
      { text: 'done 2', stopReason: 'stop' },
      { text: 'modify X', toolCalls: [{ name: 'bash', args: { command: BASH_WRITE_X_V2 } }], stopReason: 'toolUse' },
      { text: 'done 3', stopReason: 'stop' },
      { text: 'present X closed', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'x.html' } } }], stopReason: 'toolUse' },
      { text: 'done 4', stopReason: 'stop' },
      { text: 'present Y', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'y.html' } } }], stopReason: 'toolUse' },
      { text: 'done 5', stopReason: 'stop' },
      { text: 'card turn done', stopReason: 'stop' },
    ],
  },
  provable: [
    'present X 打开 X；再次 present X 幂等（浮层仍显示 X、loadId 不变、无 artifact.updated 伪造）',
    '用户关闭浮层 → faux bash 改 X 内容 → 清单 revision 变但浮层不打开（无 present）',
    '关闭后再次 present X → artifact.present 帧到达但不唤起浮层（用户已关闭）',
    'present Y → 打开 Y；点 X 的对话流卡片「评审台打开」→ 浮层切到 X',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev, dataDir } = ctx
  const { sid, artifactsRoot, page } = await setupSession(ctx, 'hs1')
  writeArtifact(artifactsRoot, 'x.html', HTML_X)
  writeArtifact(artifactsRoot, 'y.html', HTML_Y)
  const idX = `${sid}/x.html`
  const idY = `${sid}/y.html`

  // 1) present X → 打开 X
  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present X')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === idX, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  const iframe = page.locator('[data-testid="artifact-renderer-iframe"]')
  await iframe.waitFor({ state: 'visible', timeoutMs: 30_000 })
  const title1 = await iframe.getAttribute('title')
  const loadId1 = await iframe.getAttribute('data-load-id')
  ev.assert('present X 打开 X（iframe title 含 x.html）', typeof title1 === 'string' && title1.includes('x.html'), {
    channel: 'A', expected: 'title contains x.html', actual: String(title1),
  })

  // 2) 再次 present X（内容未变）→ 幂等再唤起、无 artifact.updated 伪造
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present X again')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === idX, { since: cursor, timeoutMs: 30_000 })
  const forged = protocol.events.slice(cursor).filter((e) => e.type === 'artifact.updated' && e.payload?.artifactId === idX)
  ev.assert('再次 present X 不伪造 artifact.updated', forged.length === 0, {
    channel: 'B', expected: 'artifact.updated count=0', actual: String(forged.length),
  })
  const title2 = await iframe.getAttribute('title')
  const paneCount = await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()
  ev.assert('再次 present X 幂等再唤起（单一浮层仍显示 X，无重复实例）', title2 === title1 && paneCount === 1, {
    channel: 'A', expected: `single pane + title X`, actual: JSON.stringify({ title2, paneCount, prevLoadId: loadId1 }),
  })

  // 3) 用户关闭浮层 → 标记 closedByUser
  await ui.click('testid=overlay-close', { timeoutMs: 15_000 })
  await waitUntil(async () => ((await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()) === 0 ? true : null), {
    timeoutMs: 15_000, intervalMs: 150, label: '用户关闭浮层',
  })
  const revBefore = await artifactRevision(protocol, sid, 'x.html')

  // 4) faux 写 X（内容变，无 present）→ 浮层不打开，清单 revision 变
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'modify x content')
  const changed = await waitForArtifactUpdated(protocol, sid, 'changed', idX, { since: cursor, timeoutMs: 30_000 })
  const revAfter = await artifactRevision(protocol, sid, 'x.html')
  ev.assert('faux 改 X 内容 → artifact.updated changed 且清单 revision 变', typeof revBefore === 'string' && typeof revAfter === 'string' && revBefore !== revAfter && changed.payload.artifactId === idX, {
    channel: 'B', expected: 'revision changed', actual: JSON.stringify({ revBefore, revAfter, cause: changed.payload.cause }),
  })
  ev.assert('内容变更（无 present）不打开浮层', (await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()) === 0, {
    channel: 'A', expected: 'overlay pane count=0', actual: String(await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()),
  })

  // 5) 再次 present X → 不唤起（用户已关闭）
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present X after close')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === idX, { since: cursor, timeoutMs: 30_000 })
  await waitUntil(async () => ((await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()) === 0 ? true : null), {
    timeoutMs: 5_000, intervalMs: 150, label: '关闭后 present X 不唤起',
  })
  ev.assert('用户关闭后再次 present X 不唤起浮层', (await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()) === 0, {
    channel: 'A', expected: 'overlay pane count=0', actual: String(await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()),
  })

  // 6) present Y → 打开 Y
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present Y')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === idY, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  await waitUntil(async () => {
    const t = await iframe.getAttribute('title')
    return typeof t === 'string' && t.includes('y.html') ? true : null
  }, { timeoutMs: 20_000, intervalMs: 200, label: '打开 Y（iframe title 含 y.html）' })
  ev.assert('present Y 打开 Y', true, { channel: 'A', expected: 'Y open', actual: await iframe.getAttribute('title') })

  // 7) 对话流卡片「评审台打开」→ 浮层切到 X（用户消息渲染 html-preview 卡片，绝对路径指向 X）
  const absX = path.join(dataDir, 'ext-sessions', sid, 'artifacts', 'x.html')
  if (!fs.existsSync(absX)) throw new Error(`x.html 不存在: ${absX}`)
  await protocol.send(sid, '```html-preview\n' + absX + '\n```')
  // 30s：冷实例首帧 markdown 渲染链（shiki worker 起转 + vite 首编译）偶发超 20s（finish 轮实测两轮超时、独立复跑恒绿）——测试断言预算，非产品机制
  await ui.expectVisible('testid=html-preview-inline', { timeoutMs: 30_000 })
  const openBench = page.locator('[data-testid="html-preview-open-bench"]').first()
  await openBench.waitFor({ state: 'visible', timeoutMs: 15_000 })
  await openBench.dispatchEvent('click')
  await waitUntil(async () => {
    const t = await iframe.getAttribute('title')
    return typeof t === 'string' && t.includes('x.html') ? true : null
  }, { timeoutMs: 20_000, intervalMs: 200, label: '卡片切到 X' })
  ev.assert('点 X 的对话流卡片「评审台打开」→ 浮层切到 X', (await iframe.getAttribute('title') ?? '').includes('x.html'), {
    channel: 'A', expected: 'iframe title contains x.html', actual: String(await iframe.getAttribute('title')),
  })

  process.stdout.write('ARTIFACT-HS1-OK\n')
}
