/**
 * artifact-bench-view-state —— HS4：视图状态按 (ArtifactKey, owner) 分槽（X 滚动位置 + 未提交草稿，切 Y 再切回 X 恢复；Y 独立 scrollTop=0）。
 */
import {
  promptTurn,
  setupSession,
  waitUntil,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

function tallHtml(label, buttonTop) {
  return `<!doctype html><html><body style="margin:0"><div style="height:${buttonTop}px"></div><button id="cta" style="padding:8px 16px">${label}</button><div style="height:1800px"></div></body></html>`
}

const HTML_X = tallHtml('X 预约', 1000)
const HTML_Y = tallHtml('Y 预约', 1000)
const DRAFT_TEXT = 'HS4 草稿文本（未提交）'

export const meta = {
  id: 'artifact-bench-view-state',
  priority: 'P0',
  title: 'HS4：视图状态按 (ArtifactKey, owner) 分槽（切 Y 再回 X 恢复 scrollTop ≤2px 与草稿；Y scrollTop=0）',
  covers: ['artifact.present', 'artifact.list', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 240,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present x', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'x.html' } } }], stopReason: 'toolUse' },
      { text: 'done', stopReason: 'stop' },
    ],
  },
  provable: [
    'present X → 渲染器槽滚动到中部（scrollTop>0）→ 打开评论模式点元素输入草稿（未提交）',
    '切换到 Y：Y 的渲染器槽独立（scrollTop=0），无 X 的草稿',
    '切回 X：renderer 槽 scrollTop 与切换前相差 ≤2px；comment-panel 槽草稿文本恢复且未提交',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev } = ctx
  const { sid, artifactsRoot, page } = await setupSession(ctx, 'hs4')
  writeArtifact(artifactsRoot, 'x.html', HTML_X)
  writeArtifact(artifactsRoot, 'y.html', HTML_Y)
  const idX = `${sid}/x.html`
  const idY = `${sid}/y.html`

  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present x.html')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === idX, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  await ui.expectVisible('testid=artifact-renderer-scroll', { timeoutMs: 20_000 })
  // 等桥握手 + content-size 把 iframe 高度撑开（滚动容器出现可滚动范围）
  await waitUntil(async () => ((await page.locator('[data-testid="artifact-bridge-unnegotiated"]').count()) === 0 ? true : null), {
    timeoutMs: 20_000, intervalMs: 200, label: 'X 桥 hello',
  })
  const scroll = page.locator('[data-testid="artifact-renderer-scroll"]')
  await waitUntil(async () => {
    const dims = await scroll.evaluate((el) => ({ sh: el.scrollHeight, ch: el.clientHeight }))
    return dims.sh - dims.ch > 400 ? true : null
  }, { timeoutMs: 20_000, intervalMs: 200, label: 'X 渲染器槽可滚动' })

  // 滚动到中部
  await scroll.evaluate((el) => { el.scrollTop = 900 })
  const scrollBeforeComment = await scroll.evaluate((el) => el.scrollTop)
  ev.assert('X 渲染器槽滚动到中部（scrollTop>0）', scrollBeforeComment > 100, {
    channel: 'A', expected: 'scrollTop > 100', actual: String(scrollBeforeComment),
  })

  // 开评论模式点元素输入草稿（不提交）
  await ui.click('testid=artifact-comment-mode', { timeoutMs: 20_000 })
  const frame = page.frameLocator('[data-testid="artifact-renderer-iframe"]')
  await frame.locator('#cta').click({ timeoutMs: 20_000 })
  await ui.expectVisible('testid=artifact-comment-draft-input', { timeoutMs: 20_000 })
  await ui.type('testid=artifact-comment-draft-input', DRAFT_TEXT)
  const draftBefore = await page.locator('[data-testid="artifact-comment-draft-input"]').inputValue()
  ev.assert('X 输入草稿（未提交）', draftBefore === DRAFT_TEXT, {
    channel: 'A', expected: DRAFT_TEXT, actual: draftBefore,
  })
  const scrollBeforeSwitch = await scroll.evaluate((el) => el.scrollTop)
  ev.assert('评论动作后 X 渲染器槽仍在中部（scrollTop>0）', scrollBeforeSwitch > 100, {
    channel: 'A', expected: 'scrollTop > 100', actual: String(scrollBeforeSwitch),
  })

  // 切到 Y：Y 的渲染器槽独立（scrollTop=0），无 X 的草稿
  await ui.click('testid=artifact-switch-button', { timeoutMs: 15_000 })
  await ui.expectVisible('testid=artifact-switch-menu', { timeoutMs: 10_000 })
  await ui.click(`testid=artifact-switch-item-${idY}`, { timeoutMs: 15_000 })
  await waitUntil(async () => {
    const t = await page.locator('[data-testid="artifact-renderer-iframe"]').getAttribute('title').catch(() => null)
    return typeof t === 'string' && t.includes('y.html') ? true : null
  }, { timeoutMs: 20_000, intervalMs: 200, label: '切到 Y（iframe title）' })
  await waitUntil(async () => {
    const t = await page.locator('[data-testid="artifact-renderer-iframe"]').getAttribute('title').catch(() => null)
    const scrollCount = await page.locator('[data-testid="artifact-renderer-scroll"]').count()
    const draftCount = await page.locator('[data-testid="artifact-comment-draft-input"]').count()
    return typeof t === 'string' && t.includes('y.html') && scrollCount === 1 && draftCount === 0 ? true : null
  }, { timeoutMs: 20_000, intervalMs: 200, label: 'Y 渲染器槽就绪且无草稿' })
  const yScroll = await page.locator('[data-testid="artifact-renderer-scroll"]').evaluate((el) => el.scrollTop)
  ev.assert('切到 Y：Y 的渲染器槽独立（scrollTop=0）', yScroll === 0, {
    channel: 'A', expected: '0', actual: String(yScroll),
  })
  ev.assert('切到 Y：不显示 X 的草稿', (await page.locator('[data-testid="artifact-comment-draft-input"]').count()) === 0, {
    channel: 'A', expected: 'draft input count=0', actual: String(await page.locator('[data-testid="artifact-comment-draft-input"]').count()),
  })

  // 切回 X：scrollTop 与草稿恢复
  await ui.click('testid=artifact-switch-button', { timeoutMs: 15_000 })
  await ui.expectVisible('testid=artifact-switch-menu', { timeoutMs: 10_000 })
  await ui.click(`testid=artifact-switch-item-${idX}`, { timeoutMs: 15_000 })
  await waitUntil(async () => {
    const t = await page.locator('[data-testid="artifact-renderer-iframe"]').getAttribute('title').catch(() => null)
    const draftCount = await page.locator('[data-testid="artifact-comment-draft-input"]').count()
    return typeof t === 'string' && t.includes('x.html') && draftCount === 1 ? true : null
  }, { timeoutMs: 20_000, intervalMs: 200, label: '切回 X（iframe + 草稿恢复）' })
  const draftAfter = await page.locator('[data-testid="artifact-comment-draft-input"]').inputValue()
  ev.assert('切回 X：comment-panel 槽草稿文本恢复', draftAfter === DRAFT_TEXT, {
    channel: 'A', expected: DRAFT_TEXT, actual: draftAfter,
  })
  await waitUntil(async () => {
    const st = await page.locator('[data-testid="artifact-renderer-scroll"]').evaluate((el) => el.scrollTop)
    return Math.abs(st - scrollBeforeSwitch) <= 2 ? true : null
  }, { timeoutMs: 20_000, intervalMs: 200, label: '切回 X scrollTop 恢复' })
  const scrollAfter = await page.locator('[data-testid="artifact-renderer-scroll"]').evaluate((el) => el.scrollTop)
  ev.assert('切回 X：renderer 槽 scrollTop 与切换前相差 ≤2px', Math.abs(scrollAfter - scrollBeforeSwitch) <= 2, {
    channel: 'A', expected: `≈${scrollBeforeSwitch} (±2px)`, actual: String(scrollAfter),
  })

  process.stdout.write('ARTIFACT-HS4-OK\n')
}
