/**
 * artifact-bench-boundaries —— HS2：不抢焦点与归属会话（canvas tab 不被同会话 present 抢；A present 不唤 B 前台；B 前台自己 present 唤起）。
 */
import {
  promptTurn,
  setupSession,
  waitUntil,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'
import { activateSession } from './lib-chat-log-ui.mjs'

const HTML = `<!doctype html><html><body style="margin:0"><h1>artifact</h1></body></html>`

export const meta = {
  id: 'artifact-bench-boundaries',
  priority: 'P0',
  title: 'HS2：不抢焦点与归属会话（canvas tab 保持 / 跨会话 present 不唤起 / 前台 B 自己 present 唤起）',
  covers: ['artifact.present', 'artifact.list', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 240,
  faux: {
    responses: [
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present x', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'x.html' } } }], stopReason: 'toolUse' },
      { text: 'done 1', stopReason: 'stop' },
      { text: 'present z', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'z.html' } } }], stopReason: 'toolUse' },
      { text: 'done 2', stopReason: 'stop' },
    ],
  },
  provable: [
    '先打开 canvas tab（画布由 session A 新建）→ A present X → 浮层不切（overlay-l1-canvas 仍选中、无 artifact pane）',
    '切到会话 B 前台 → 会话 A present Z → 不唤起（无 artifact pane）',
    'B 前台自己 present → 唤起 artifact 浮层并显示 B 自己的产物（不串 A）',
  ],
  notProvable: [],
}

async function switchSessionBypassOverlay(page, sid) {
  const item = page.locator(`.session-item[data-session-id="${sid}"]`).first()
  await item.dispatchEvent('click')
}

export async function run(ctx) {
  const { protocol, ui, ev, instance, dataDir } = ctx
  const A = await setupSession(ctx, 'hs2-a')
  const B = await setupSession(ctx, 'hs2-b')
  const page = A.page ?? (await instance.page())
  const sidA = A.sid
  const sidB = B.sid
  writeArtifact(A.artifactsRoot, 'x.html', HTML)
  writeArtifact(A.artifactsRoot, 'z.html', HTML)
  writeArtifact(B.artifactsRoot, 'x.html', HTML)
  await activateSession(ui, page, { sid: sidA })

  // 会话 A 新建画布（canvas.mutate = 托盘新建画布同一 RPC）→ canvas tab 打开；
  // 画布事件通知会驱动 A 的 faux 队列消费第 1 组响应（tool_search + present X），
  // 正是 HS2 的「canvas tab 已开 → present X 不抢」边界。
  const beforeCreate = protocol.events.length
  const create = await protocol.call('canvas.mutate', {
    actor: 'user',
    sessionId: sidA,
    action: 'create',
    params: { statement: 'HS2 边界画布', criterias: ['判据一'], scopeExclusions: [] },
  }, { timeoutMs: 30_000 })
  ev.assert('canvas.mutate create 成功', create?.ok === true && typeof create?.canvasId === 'string', {
    channel: 'B', expected: 'ok + canvasId', actual: JSON.stringify(create),
  })
  await waitUntil(async () => {
    const root = await page.locator('[data-testid="overlay-root"]').count()
    const sel = await page.locator('[data-testid="overlay-l1-canvas"]').getAttribute('aria-selected').catch(() => null)
    return root > 0 && sel === 'true' ? true : null
  }, { timeoutMs: 20_000, intervalMs: 200, label: 'canvas tab 打开' })
  await ui.expectVisible('testid=overlay-l1-canvas', { timeoutMs: 10_000 })
  ev.assert('先打开 canvas tab（overlay-l1-canvas aria-selected=true）', (await page.locator('[data-testid="overlay-l1-canvas"]').getAttribute('aria-selected')) === 'true', {
    channel: 'A', expected: 'canvas selected', actual: String(await page.locator('[data-testid="overlay-l1-canvas"]').getAttribute('aria-selected')),
  })

  // present X（由画布事件通知回合内的 faux artifact_present 发出）→ 浮层不切（canvas tab 仍在）
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === `${sidA}/x.html`, { since: beforeCreate, timeoutMs: 30_000 })
  const createEnd = await protocol.waitTurnEnd(sidA, { since: beforeCreate, timeoutMs: 60_000 })
  ev.assert('画布通知回合正常结束', createEnd.ok, { channel: 'B', expected: 'turn end ok', actual: JSON.stringify({ ok: createEnd.ok, type: createEnd.type }) })
  const canvasSelectedAfterX = await page.locator('[data-testid="overlay-l1-canvas"]').getAttribute('aria-selected')
  const artifactPaneAfterX = await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()
  ev.assert('canvas tab 打开时同会话 present X 不切浮层（canvas tab 仍在）', canvasSelectedAfterX === 'true' && artifactPaneAfterX === 0, {
    channel: 'A', expected: 'canvas selected + artifact pane=0', actual: JSON.stringify({ canvasSelectedAfterX, artifactPaneAfterX }),
  })

  // 切到会话 B 前台（不关浮层）→ A 的 faux present Z → 不唤起
  await switchSessionBypassOverlay(page, sidB)
  await waitUntil(async () => {
    const cls = await page.locator(`.session-item[data-session-id="${sidB}"]`).first().evaluate((el) => (typeof el.className === 'string' ? el.className : '')).catch(() => '')
    return cls.includes('bg-surface-hover') ? true : null
  }, { timeoutMs: 10_000, intervalMs: 150, label: 'B 会话行激活态' })
  // 会话切换是 13 步异步链：等 B 面板真正接管（composer-tray 的 data-session-id = B）
  await waitUntil(async () => ((await page.locator(`[data-testid="composer-tray"][data-session-id="${sidB}"]`).count()) > 0 ? true : null), {
    timeoutMs: 20_000, intervalMs: 200, label: 'B 面板接管（composer-tray sessionId=B）',
  })
  ev.assert('切换后会话 B 为前台激活态', true, { channel: 'A', expected: 'B active', actual: 'active' })
  let cursor = protocol.events.length
  await promptTurn(protocol, sidA, 'present z.html')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === `${sidA}/z.html`, { since: cursor, timeoutMs: 30_000 })
  await waitUntil(async () => (await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()) === 0 ? true : null, {
    timeoutMs: 5_000, intervalMs: 150, label: 'A 非前台 present Z 不唤起',
  })
  ev.assert('切到会话 B 前台后 A present Z 不唤起（artifact pane=0）', (await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()) === 0, {
    channel: 'A', expected: 'artifact pane=0', actual: String(await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()),
  })

  // B 前台自己 present → 唤起（显示 B 自己的产物）
  cursor = protocol.events.length
  await promptTurn(protocol, sidB, 'present x.html')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === `${sidB}/x.html`, { since: cursor, timeoutMs: 30_000 })
  await waitUntil(async () => {
    const selCanvas = await page.locator('[data-testid="overlay-l1-canvas"]').getAttribute('aria-selected').catch(() => null)
    const selArt = await page.locator('[data-testid="overlay-l1-artifact"]').getAttribute('aria-selected').catch(() => null)
    const pane = await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()
    const root = await page.locator('[data-testid="overlay-root"]').count()
    return pane > 0 ? true : null
  }, { timeoutMs: 8_000, intervalMs: 400, label: 'B present 唤起' }).catch(() => {})
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 10_000 })
  const iframe = page.locator('[data-testid="artifact-renderer-iframe"]')
  await iframe.waitFor({ state: 'visible', timeoutMs: 30_000 })
  const title = await iframe.getAttribute('title')
  ev.assert('B 前台自己 present 唤起，且产物归属 B（iframe title 含 B 的 sid）', typeof title === 'string' && title.includes(`${sidB}/x.html`) && !title.includes(`${sidA}/`), {
    channel: 'A', expected: `title contains ${sidB}/x.html`, actual: String(title),
  })
  void dataDir

  process.stdout.write('ARTIFACT-HS2-OK\n')
}
