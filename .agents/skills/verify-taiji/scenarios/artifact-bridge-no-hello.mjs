/**
 * artifact-bridge-no-hello —— BR4：「尚未协商」不判死 + 对照产物 hello 后徽标消失。
 */
import {
  listArtifacts,
  promptTurn,
  setupSession,
  waitUntil,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

const BROKEN = `<!doctype html><html><body style="margin:0"><div style="height:900px">broken</div>
<script>
document.addEventListener('DOMContentLoaded', function () {
  document.open()
  document.write('<!doctype html><html><body style="margin:0"><div style="height:900px">wiped bridge</div></body></html>')
  document.close()
})
<\/script>
</body></html>`

const CONTROL = `<!doctype html><html><body style="margin:0"><div style="height:650px">control</div></body></html>`

export const meta = {
  id: 'artifact-bridge-no-hello',
  priority: 'P0',
  title: 'BR4：脚本抹桥 → 尚未协商徽标/固定高度 480/评论模式禁用（刷新/切产物/turn 结束均不判死）；对照产物 hello 后徽标消失',
  covers: ['artifact-bridge'],
  requires: ['faux'],
  estimateSec: 150,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present broken', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'broken.html' } } }], stopReason: 'toolUse' },
      { text: 'done', stopReason: 'stop' },
      // 一个普通回合（turn 结束事实）——不判「无桥」
      { text: 'noop turn done', stopReason: 'stop' },
      { text: 'present control', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'control.html' } } }], stopReason: 'toolUse' },
      { text: 'done2', stopReason: 'stop' },
    ],
  },
  provable: [
    'broken 产物 document.open/write/close 抹桥 → 尚未协商徽标在场、iframe 高度 480、评论模式禁用',
    '刷新重导航、普通回合结束（turn 结束）后仍尚未协商（无超时/turn 结束判无桥）',
    '切到对照产物（有桥）→ hello 后尚未协商徽标消失、高度自适应、评论模式可用',
    '切回 broken → 仍尚未协商/480/禁用',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev } = ctx
  const { sid, artifactsRoot, page } = await setupSession(ctx, 'br4')
  const brokenId = `${sid}/broken.html`
  const controlId = `${sid}/control.html`
  writeArtifact(artifactsRoot, 'broken.html', BROKEN)
  writeArtifact(artifactsRoot, 'control.html', CONTROL)
  await listArtifacts(protocol, sid)

  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present broken artifact')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === brokenId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  const iframe = page.locator('[data-testid="artifact-renderer-iframe"]')
  await iframe.waitFor({ state: 'visible', timeoutMs: 30_000 })
  await ui.expectVisible('testid=artifact-bridge-unnegotiated', { timeoutMs: 20_000 })
  const checkUnnegotiated = async () => ({
    badge: await page.locator('[data-testid="artifact-bridge-unnegotiated"]').innerText({ timeout: 500 }).catch(() => ''),
    height: await page.locator('[data-testid="artifact-renderer-iframe"]').evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0')),
    disabled: await page.locator('[data-testid="artifact-comment-mode"]').isDisabled(),
  })
  const s1 = await checkUnnegotiated()
  ev.assert('broken 产物显示「尚未协商」', s1.badge === '尚未协商', { channel: 'A', expected: '尚未协商', actual: s1.badge })
  ev.assert('broken 产物 iframe 高度 = 固定回退值 480', Math.abs(s1.height - 480) <= 1, { channel: 'A', expected: 480, actual: String(s1.height) })
  ev.assert('broken 产物评论模式按钮禁用', s1.disabled === true, { channel: 'A', expected: true, actual: String(s1.disabled) })

  // 普通回合结束（turn 结束）后不判「无桥」
  await promptTurn(protocol, sid, 'noop turn')
  const s2 = await checkUnnegotiated()
  ev.assert('turn 结束后仍「尚未协商」（无 turn 结束判无桥）', s2.badge === '尚未协商' && s2.height === 480 && s2.disabled, {
    channel: 'A', expected: '尚未协商 / 480 / disabled', actual: JSON.stringify(s2),
  })

  // 刷新重导航（新 loadId）后仍「尚未协商」
  const loadId1 = await iframe.getAttribute('data-load-id')
  await ui.click('testid=artifact-refresh-button', { timeoutMs: 20_000 })
  let loadId2 = null
  for (let i = 0; i < 80; i += 1) {
    const cur = await page.locator('[data-testid="artifact-renderer-iframe"]').getAttribute('data-load-id')
    if (cur && cur !== loadId1) { loadId2 = cur; break }
    await new Promise((r) => setTimeout(r, 250))
  }
  ev.assert('刷新重导航生成新 loadId', typeof loadId2 === 'string' && loadId2 !== loadId1, {
    channel: 'A', expected: `≠ ${loadId1}`, actual: String(loadId2),
  })
  await page.locator('[data-testid="artifact-renderer-iframe"]').waitFor({ state: 'visible', timeoutMs: 20_000 })
  const s3 = await checkUnnegotiated()
  ev.assert('刷新重导航后仍「尚未协商」/480/禁用', s3.badge === '尚未协商' && Math.abs(s3.height - 480) <= 1 && s3.disabled, {
    channel: 'A', expected: '尚未协商 / 480 / disabled', actual: JSON.stringify(s3),
  })

  // 切到对照产物（有桥）→ hello 后徽标消失
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present control artifact')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === controlId, { since: cursor, timeoutMs: 30_000 })
  await waitUntil(async () => {
    const unneg = await page.locator('[data-testid="artifact-bridge-unnegotiated"]').count()
    const h = await page.locator('[data-testid="artifact-renderer-iframe"]').evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
    return unneg === 0 && h >= 650 ? h : null
  }, { timeoutMs: 20_000, intervalMs: 200, label: '对照产物 hello 完成' })
  const ctrl = await checkUnnegotiated()
  ev.assert('对照产物 hello 后「尚未协商」徽标消失', ctrl.badge === '', { channel: 'A', expected: '', actual: ctrl.badge })
  ev.assert('对照产物高度自适应且评论模式可用', ctrl.height >= 640 && ctrl.disabled === false, {
    channel: 'A', expected: 'height>=640 + enabled', actual: JSON.stringify(ctrl),
  })

  // 切回 broken → 仍「尚未协商」/480/禁用
  await page.locator('[data-testid="artifact-switch-button"]').click()
  const brokenItem = page.locator(`[data-testid="artifact-switch-item-${brokenId}"]`)
  await brokenItem.waitFor({ state: 'visible', timeoutMs: 10_000 })
  await brokenItem.click()
  await page.locator('[data-testid="artifact-renderer-iframe"]').waitFor({ state: 'visible', timeoutMs: 20_000 })
  await ui.expectVisible('testid=artifact-bridge-unnegotiated', { timeoutMs: 20_000 })
  const s4 = await checkUnnegotiated()
  ev.assert('切回 broken 后仍「尚未协商」/480/禁用', s4.badge === '尚未协商' && Math.abs(s4.height - 480) <= 1 && s4.disabled, {
    channel: 'A', expected: '尚未协商 / 480 / disabled', actual: JSON.stringify(s4),
  })

  console.log('ARTIFACT-BR4-OK')
  return { ok: true }
}
