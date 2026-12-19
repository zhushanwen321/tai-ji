/**
 * artifact-t1 —— 主干 T1 真机验收（artifacts + preview + comment 基建）。
 *
 * 脚本自带幂等清理（runner 负责实例与数据目录生命周期）。产物写入 = 剧本直写
 * `<dataDir>/ext-sessions/<sid>/artifacts/`，再经 faux 任意工具步骤（bash echo trigger）
 * 触发对账边沿（faux 无变量替换，L15）。
 *
 * 通过时 stdout 打印哨兵行 ARTIFACT-TRUNK-OK。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { activateSession } from './lib-chat-log-ui.mjs'

export const meta = {
  id: 'artifact-trunk',
  priority: 'P0',
  title: 'T1：产物发现/登记/present → 桥 hello/高度/拾取 → 评论投递两阶段 → respond → 改稿重导航旧版锚点',
  covers: ['artifact.list', 'artifact.updated', 'artifact.present', 'artifact-bridge', 'comment.execute', 'comment.list'],
  requires: ['faux'],
  estimateSec: 600,
  faux: {
    responses: [
      // turn1（触发对账边沿）
      { text: 'trigger reconcile 1', toolCalls: [{ name: 'bash', args: { command: 'echo trigger-1' } }], stopReason: 'toolUse' },
      { text: 'turn1 done', stopReason: 'stop' },
      // turn2（先 tool_search 激活 deferred 的 artifact 四工具，再 artifact_register）
      { text: 'search tools', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'register', toolCalls: [{ name: 'artifact_register', args: { path: 'index.html', kind: 'html' } }], stopReason: 'toolUse' },
      { text: 'turn2 done', stopReason: 'stop' },
      // turn3（tool_search 兜底激活 + artifact_present）
      { text: 'search tools 2', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'index.html' } } }], stopReason: 'toolUse' },
      { text: 'turn3 done', stopReason: 'stop' },
      // turn4（deliver 后：tool_search 兜底激活 + comment respond adopted）
      { text: 'search tools 3', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'respond', toolCalls: [{ name: 'artifact_comment_respond', args: { verdict: 'adopted' } }], stopReason: 'toolUse' },
      { text: 'responded', stopReason: 'stop' },
      // turn5（改稿对账边沿）
      { text: 'trigger reconcile 2', toolCalls: [{ name: 'bash', args: { command: 'echo trigger-2' } }], stopReason: 'toolUse' },
      { text: 'rewrite done', stopReason: 'stop' },
    ],
  },
  provable: [
    '发现：artifact.updated {cause: discovered}，浮层不动',
    '登记：artifact_register 相对路径 → sidecar 落盘 + reconfigured',
    'present：独立 artifact.present 帧 → 浮层自动打开切到产物 L1（wfvz-overlay-artifact-pane）',
    'iframe src 含 bridge=1 / revision= / loadId= → 桥 hello → 高度 ≥ 1500',
    '评论模式 → 拾取 #cta → 草稿 → 提交 open（baseRevision = 当前 revision）',
    'deliver accepted（deliveryId = clientUuid，线程仍 open）+ 用户消息含 <attached-artifact-comments + delivered → applying → respond adopted → needs_review',
    '改稿 → changed → iframe 新 loadId → 锚点重算 anchored + outdated → 「基于旧版本」徽标',
    '磁盘源码不含桥标记 __TAIJI_ARTIFACT__',
  ],
  notProvable: [
    '桌面链真实 CSP 下 loopback 端点 hello（BR6/T1 S14）独立端点行为由 BR6 case 覆盖',
    '内联预览 iframe src 不含 bridge=1 的运行时字节断言（由 HtmlPreviewInline 不注入 + BR6 端点行为覆盖）',
  ],
}

const HTML_1 = `<!doctype html><html><body style="margin:0"><div style="height:1500px;background:#f7f7f7;padding:40px"><h1>预约 Demo</h1><button id="cta" style="padding:12px 24px">立即预约</button></div></body></html>`
const HTML_2 = HTML_1.replace('立即预约</button>', '立即预约（已改）</button>')
const ARTIFACT_KEY = (sid) => ({ sessionId: sid, providerId: 'file', artifactId: `${sid}/index.html` })

export async function run(ctx) {
  const { instance, protocol, ui, ev, dataDir, log } = ctx
  const page = await instance.page()
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-artifact-t1-'))
  log(`artifact-t1 cwd=${cwd}`)

  const created = await protocol.call('session.create', { cwd, label: 'artifact-t1' }, { timeoutMs: 120_000 })
  const sid = created.session?.id
  if (!sid) throw new Error('session.create 未返回 sessionId')
  await protocol.subscribe(sid)
  const activation = await activateSession(ui, page, { sid })
  ev.step({ step: 'session.activate', channel: 'A', exitCode: 0, stats: { sid, via: activation.via } })

  const artifactsRoot = path.join(dataDir, 'ext-sessions', sid, 'artifacts')
  const entryFile = path.join(artifactsRoot, 'index.html')

  // 基线建立（先 list 一次静默建立基线）
  const baseline = await protocol.call('artifact.list', { sessionId: sid }, { timeoutMs: 30_000 })
  ev.assert('基线 artifact.list 为空', Array.isArray(baseline.artifacts) && baseline.artifacts.length === 0, {
    channel: 'B', expected: '[]', actual: JSON.stringify(baseline.artifacts),
  })

  // ── 段 1：直写产物 + 工具步骤触发对账边沿 → discovered，浮层不动 ──
  fs.mkdirSync(artifactsRoot, { recursive: true })
  fs.writeFileSync(entryFile, HTML_1, 'utf8')
  await protocol.send(sid, 'trigger reconcile 1')
  const discovered = await protocol.waitFor((e) => e.type === 'artifact.updated' && e.payload?.sessionId === sid && e.payload?.cause === 'discovered', { timeoutMs: 60_000 })
  ev.assert('发现帧 cause=discovered 且 artifactId 正确', discovered.payload.artifactId === `${sid}/index.html` && discovered.payload.providerId === 'file', {
    channel: 'B', expected: `${sid}/index.html`, actual: JSON.stringify(discovered.payload),
  })
  const listed = await protocol.call('artifact.list', { sessionId: sid }, { timeoutMs: 30_000 })
  const ref = listed.artifacts.find((a) => a.artifactId === `${sid}/index.html`)
  ev.assert('artifact.list 含 index.html（kind/html/format/html/revision）', ref && ref.kind === 'html' && ref.format === 'html' && typeof ref.revision === 'string' && ref.revision.length > 0, {
    channel: 'B', expected: 'kind=html format=html revision non-empty', actual: JSON.stringify(ref),
  })
  const overlayBefore = await page.locator('[data-testid="wfvz-overlay-artifact-pane"]').count()
  ev.assert('发现后浮层未自动打开', overlayBefore === 0, { channel: 'A', expected: 0, actual: overlayBefore })

  // ── 段 2：artifact_register → sidecar + reconfigured ──
  await protocol.send(sid, 'please register artifact')
  const reconfigured = await protocol.waitFor((e) => e.type === 'artifact.updated' && e.payload?.sessionId === sid && e.payload?.cause === 'reconfigured', { timeoutMs: 60_000 })
  ev.assert('登记后对账帧 cause=reconfigured', reconfigured.payload.artifactId === `${sid}/index.html`, {
    channel: 'B', expected: 'reconfigured', actual: reconfigured.payload.cause,
  })
  ev.assert('manifest sidecar 已落盘', fs.existsSync(`${entryFile}.artifact.json`), { channel: 'C', expected: 'exists', actual: fs.existsSync(`${entryFile}.artifact.json`) })

  // ── 段 3：artifact_present → 浮层打开 / 产物 L1 / iframe src / 桥 hello / 高度自适应 ──
  await protocol.send(sid, 'please present artifact')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.sessionId === sid, { timeoutMs: 60_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  ev.step({ step: 'overlay.opened', channel: 'A', exitCode: 0, stats: {} })
  const iframe = page.locator('[data-testid="artifact-renderer-iframe"]')
  await iframe.waitFor({ state: 'visible', timeoutMs: 30_000 })
  const src1 = await iframe.getAttribute('src')
  const okSrc1 = typeof src1 === 'string' && src1.includes('bridge=1') && src1.includes('revision=') && src1.includes('loadId=')
  ev.assert('iframe src 含 bridge=1&revision&loadId', okSrc1, { channel: 'A', expected: 'bridge=1 + revision + loadId', actual: String(src1) })
  const loadId1 = await iframe.getAttribute('data-load-id')
  // 等桥 hello → 高度 ≥ 1500
  let heightOk = false
  for (let i = 0; i < 60; i += 1) {
    const h = await iframe.evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
    if (Number.isFinite(h) && h >= 1500) { heightOk = true; break }
    await new Promise((r) => setTimeout(r, 250))
  }
  const finalHeight = await iframe.evaluate((el) => Number.parseFloat(getComputedStyle(el).height || '0'))
  ev.assert('桥 hello 后 iframe 高度 ≥ 1500（内容自适应）', heightOk, { channel: 'A', expected: '>=1500', actual: String(finalHeight) })

  // ── 段 4：评论模式 → 拾取 #cta → 草稿 → 提交（open, baseRevision = 当前 revision）──
  await ui.click('testid=artifact-comment-mode', { timeoutMs: 20_000 })
  const frame = page.frameLocator('[data-testid="artifact-renderer-iframe"]')
  await frame.locator('#cta').click({ timeoutMs: 20_000 })
  await ui.expectVisible('testid=artifact-comment-draft-input', { timeoutMs: 20_000 })
  const draftAnchor = await page.locator('[data-testid="artifact-comment-draft-anchor"]').innerText()
  ev.assert('草稿锚点摘要含 #cta', draftAnchor.includes('#cta'), { channel: 'A', expected: '#cta', actual: draftAnchor })
  await ui.type('testid=artifact-comment-draft-input', '把按钮改成品牌色')
  await ui.click('testid=artifact-comment-draft-submit', { timeoutMs: 20_000 })
  // 等线程出现
  let thread = null
  for (let i = 0; i < 40; i += 1) {
    const cl = await protocol.call('comment.list', { sessionId: sid }, { timeoutMs: 30_000 })
    thread = (cl.threads ?? []).find((t) => t.artifactId === `${sid}/index.html`)
    if (thread) break
    await new Promise((r) => setTimeout(r, 250))
  }
  const listedNow = await protocol.call('artifact.list', { sessionId: sid }, { timeoutMs: 30_000 })
  const currentRef = listedNow.artifacts.find((a) => a.artifactId === `${sid}/index.html`)
  ev.assert('提交后线程 open 且 baseRevision = 当前 revision', thread && thread.state === 'open' && thread.baseRevision === currentRef?.revision, {
    channel: 'B', expected: `open + baseRevision=${currentRef?.revision}`, actual: JSON.stringify(thread),
  })
  if (!thread) throw new Error('comment thread missing')

  // ── 段 5：deliver（协议驱动）→ accepted + 仍 open + activeDeliveryId ──
  const key = ARTIFACT_KEY(sid)
  const deliverRes = await protocol.call('comment.execute', {
    sessionId: sid,
    command: { type: 'deliver', key, threadId: thread.threadId },
  }, { timeoutMs: 60_000 })
  const deliveryId = deliverRes?.accepted?.deliveryId
  ev.assert('deliver 返回 accepted + deliveryId 形如 u-<uuid>', typeof deliveryId === 'string' && deliveryId.startsWith('u-'), {
    channel: 'B', expected: 'accepted { deliveryId: u-* }', actual: JSON.stringify(deliverRes),
  })
  const clAfterDeliver = await protocol.call('comment.list', { sessionId: sid }, { timeoutMs: 30_000 })
  const tAfterDeliver = (clAfterDeliver.threads ?? []).find((t) => t.threadId === thread.threadId)
  ev.assert('deliver 受理后线程仍 open 且 activeDeliveryId = deliveryId', tAfterDeliver?.state === 'open' && tAfterDeliver?.activeDeliveryId === deliveryId, {
    channel: 'B', expected: `open + active=${deliveryId}`, actual: JSON.stringify(tAfterDeliver),
  })
  ev.assert('deliver 受理后徽标=投递中', clAfterDeliver.views?.[thread.threadId]?.badgeKey === 'delivering', {
    channel: 'B', expected: 'delivering', actual: clAfterDeliver.views?.[thread.threadId]?.badgeKey,
  })

  // 用户消息含评论块与 deliveryId
  let history = null
  for (let i = 0; i < 80; i += 1) {
    const h = await protocol.call('session.history', { sessionId: sid }, { timeoutMs: 30_000 })
    const text = JSON.stringify(h)
    if (text.includes('<attached-artifact-comments') && text.includes(deliveryId)) { history = h; break }
    await new Promise((r) => setTimeout(r, 300))
  }
  ev.assert('session.history 含 <attached-artifact-comments 与 deliveryId', history !== null, {
    channel: 'B', expected: 'attached-artifact-comments + deliveryId', actual: history ? 'hit' : 'miss',
  })

  // 等 faux respond adopted → needs_review（delivered 回执率先发生）
  let needsReview = null
  for (let i = 0; i < 100; i += 1) {
    const cl = await protocol.call('comment.list', { sessionId: sid }, { timeoutMs: 30_000 })
    const t = (cl.threads ?? []).find((th) => th.threadId === thread.threadId)
    if (t?.state === 'needs_review') { needsReview = { t, views: cl.views }; break }
    if (t?.state === 'open') {
      // 可能 delivered 回执尚未到；继续等
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  ev.assert('delivered 回执 + respond adopted → needs_review', needsReview !== null, {
    channel: 'B', expected: 'needs_review', actual: JSON.stringify(needsReview?.t?.state ?? null),
  })
  if (needsReview) {
    const deliveries = needsReview.t.deliveries ?? []
    const record = deliveries.find((d) => d.deliveryId === deliveryId)
    ev.assert('投递记录单条且已转 delivered（accepted 已在受理步断言）', deliveries.length === 1 && record?.status === 'delivered', {
      channel: 'B', expected: '1 record deliveryId status=delivered', actual: JSON.stringify(deliveries),
    })
  }

  // ── 段 6：改稿 → changed → 重导航新 loadId → 锚点 anchored + outdated → 「基于旧版本」──
  fs.writeFileSync(entryFile, HTML_2, 'utf8')
  await protocol.send(sid, 'trigger reconcile 2')
  await protocol.waitFor((e) => e.type === 'artifact.updated' && e.payload?.sessionId === sid && e.payload?.cause === 'changed', { timeoutMs: 60_000 })
  let loadId2 = null
  for (let i = 0; i < 80; i += 1) {
    const cur = await page.locator('[data-testid="artifact-renderer-iframe"]').getAttribute('data-load-id')
    if (cur && cur !== loadId1) { loadId2 = cur; break }
    await new Promise((r) => setTimeout(r, 250))
  }
  ev.assert('改稿后 iframe 重导航（新 loadId）', typeof loadId2 === 'string' && loadId2 !== loadId1, {
    channel: 'A', expected: `new loadId != ${loadId1}`, actual: String(loadId2),
  })
  // 锚点重算：面板徽标出现「基于旧版本」
  let outdatedOk = false
  let outdatedBadge = ''
  for (let i = 0; i < 60; i += 1) {
    const badge = await page.locator(`[data-testid="artifact-anchor-badge-${thread.threadId}"]`).innerText({ timeout: 1000 }).catch(() => '')
    if (badge.includes('基于旧版本')) { outdatedOk = true; outdatedBadge = badge; break }
    await new Promise((r) => setTimeout(r, 250))
  }
  ev.assert('改稿后锚点呈现「基于旧版本」（anchored + outdated）', outdatedOk, {
    channel: 'A', expected: '基于旧版本', actual: outdatedBadge || 'no outdated badge',
  })

  // ── 段 7：源码态不含桥标记（磁盘字节不变）──
  const disk = fs.readFileSync(entryFile, 'utf8')
  ev.assert('磁盘源码不含桥标记 __TAIJI_ARTIFACT__', !disk.includes('__TAIJI_ARTIFACT__'), {
    channel: 'C', expected: 'no marker', actual: disk.includes('__TAIJI_ARTIFACT__') ? 'has marker' : 'clean',
  })

  console.log('ARTIFACT-TRUNK-OK')
  return { ok: true }
}
