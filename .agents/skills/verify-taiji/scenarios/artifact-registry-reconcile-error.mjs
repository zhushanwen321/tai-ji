/**
 * artifact-registry-reconcile-error —— AR7：对账错误显式呈现（无阈值降级）。
 */
import fs from 'node:fs'
import path from 'node:path'

import { readRuntimeLog } from './lib-conn-datasync.mjs'
import {
  eventsSince,
  listArtifacts,
  promptTurn,
  setupSession,
  waitForArtifactUpdated,
  waitUntil,
} from './lib/artifact-registry-lib.mjs'

const BASH_A = `for d in "$TAIJI_AGENT_DATA_DIR"/ext-sessions/*; do mkdir -p "$d/artifacts" && echo '<html><body><p>ok</p></body></html>' > "$d/artifacts/a.html"; done`
const BASH_LOCK = `for d in "$TAIJI_AGENT_DATA_DIR"/ext-sessions/*; do mkdir -p "$d/artifacts/locked" && echo '<html><body><p>locked</p></body></html>' > "$d/artifacts/locked/index.html" && chmod 000 "$d/artifacts/locked"; done`
const BASH_UNLOCK = `for d in "$TAIJI_AGENT_DATA_DIR"/ext-sessions/*; do chmod 755 "$d/artifacts/locked"; done`

export const meta = {
  id: 'artifact-registry-reconcile-error',
  priority: 'P0',
  title: 'AR7：chmod 000 目录 → reconcile error 显式（零帧/日志/diagnostics/评审台提示）→ 恢复后 diagnostics 清空并补发 discovered',
  covers: ['artifact.list', 'artifact.updated', 'artifact.present'],
  requires: ['faux'],
  estimateSec: 180,
  faux: {
    responses: [
      { text: 'write a.html', toolCalls: [{ name: 'bash', args: { command: BASH_A } }], stopReason: 'toolUse' },
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present a.html', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'a.html' } } }], stopReason: 'toolUse' },
      { text: 'setup done', stopReason: 'stop' },
      { text: 'lock dir', toolCalls: [{ name: 'bash', args: { command: BASH_LOCK } }], stopReason: 'toolUse' },
      { text: 'lock done', stopReason: 'stop' },
      { text: 'unlock dir', toolCalls: [{ name: 'bash', args: { command: BASH_UNLOCK } }], stopReason: 'toolUse' },
      { text: 'unlock done', stopReason: 'stop' },
    ],
  },
  provable: [
    'chmod 000 artifacts/locked 后任意 bash 结束 → reconcile 返回 error：零 artifact.updated 帧、不冒充无变化',
    'runtime 日志含错误码 artifact_scan_failed',
    'artifact.list diagnostics 含 {providerId:file, reconcileError}',
    '评审台显示「自动刷新失败，可手动重拉」',
    'chmod 755 后下一个 bash 结束 → diagnostics 清空且 discovered 帧补发（locked/index.html）',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev, dataDir } = ctx
  const { sid, artifactsRoot, page } = await setupSession(ctx, 'ar7')
  const lockedDir = path.join(artifactsRoot, 'locked')

  try {
    await listArtifacts(protocol, sid)
    let cursor = protocol.events.length
    await promptTurn(protocol, sid, 'write and present a.html')
    await waitForArtifactUpdated(protocol, sid, 'discovered', `${sid}/a.html`, { since: cursor })
    await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === `${sid}/a.html`, { since: cursor, timeoutMs: 30_000 })
    await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })

    // 注入对账错误
    const logLenBefore = readRuntimeLog(dataDir).length
    const errorCursor = protocol.events.length
    await promptTurn(protocol, sid, 'lock artifacts dir')
    const diagReply = await waitUntil(async () => {
      const reply = await listArtifacts(protocol, sid)
      return (reply.diagnostics ?? []).some((d) => d.providerId === 'file' && d.reconcileError?.code === 'artifact_scan_failed') ? reply : null
    }, { timeoutMs: 30_000, intervalMs: 300, label: 'diagnostics 含 reconcileError' })
    const errorFrames = eventsSince(protocol, errorCursor, 'artifact.updated')
    ev.assert('对账错误时零 artifact.updated 帧（不冒充无变化）', errorFrames.length === 0, {
      channel: 'B', expected: 0, actual: JSON.stringify(errorFrames.map((e) => e.payload)),
    })
    const logSlice = readRuntimeLog(dataDir).slice(logLenBefore)
    ev.assert('runtime 日志含错误码 artifact_scan_failed', logSlice.includes('reconcile error') && logSlice.includes('artifact_scan_failed'), {
      channel: 'C', expected: 'reconcile error + artifact_scan_failed', actual: logSlice.split('\n').filter((l) => l.includes('reconcile error')).slice(-2).join(' | ') || '(未命中)',
    })
    const diag = (diagReply.diagnostics ?? []).find((d) => d.providerId === 'file' && d.reconcileError !== undefined)
    ev.assert('artifact.list diagnostics 含 {providerId:file, reconcileError}', diag !== undefined && typeof diag.reconcileError?.code === 'string' && typeof diag.reconcileError?.message === 'string' && typeof diag.reconcileError?.recover === 'string', {
      channel: 'B', expected: 'reconcileError {code,message,recover}', actual: JSON.stringify(diag),
    })

    // 评审台手动重拉 → 显示自动刷新失败提示
    await ui.click('testid=artifact-refresh-button', { timeoutMs: 20_000 })
    await ui.expectVisible('testid=artifact-diagnostics-error', { timeoutMs: 20_000 })
    const diagText = await page.locator('[data-testid="artifact-diagnostics-error"]').innerText()
    ev.assert('评审台显示「自动刷新失败，可手动重拉」', diagText.includes('自动刷新失败，可手动重拉'), {
      channel: 'A', expected: '自动刷新失败，可手动重拉', actual: diagText,
    })

    // chmod 755 后下一个 bash 结束 → diagnostics 清空且 discovered 补发
    const recoveryCursor = protocol.events.length
    await promptTurn(protocol, sid, 'unlock artifacts dir')
    const discovered = await waitForArtifactUpdated(protocol, sid, 'discovered', `${sid}/locked/index.html`, { since: recoveryCursor })
    ev.assert('恢复后补发 discovered（locked/index.html）', discovered.payload.providerId === 'file' && discovered.payload.artifactId === `${sid}/locked/index.html`, {
      channel: 'B', expected: `file ${sid}/locked/index.html discovered`, actual: JSON.stringify(discovered.payload),
    })
    const recovered = await waitUntil(async () => {
      const reply = await listArtifacts(protocol, sid)
      return (reply.diagnostics ?? []).length === 0 ? reply : null
    }, { timeoutMs: 20_000, intervalMs: 300, label: 'diagnostics 清空' })
    ev.assert('恢复后 artifact.list diagnostics 清空', (recovered.diagnostics ?? []).length === 0, {
      channel: 'B', expected: '[]', actual: JSON.stringify(recovered.diagnostics),
    })
    const allErrorWindow = eventsSince(protocol, errorCursor, 'artifact.updated')
    ev.assert('错误到恢复全窗口仅 1 条 artifact.updated（恢复 discovered）', allErrorWindow.length === 1 && allErrorWindow[0].payload?.cause === 'discovered' && allErrorWindow[0].payload?.artifactId === `${sid}/locked/index.html`, {
      channel: 'B', expected: '1 discovered frame', actual: JSON.stringify(allErrorWindow.map((e) => e.payload)),
    })
    const recoveredList = await listArtifacts(protocol, sid)
    ev.assert('恢复后清单同时含 a.html 与 locked/index.html', (recoveredList.artifacts ?? []).length === 2, {
      channel: 'B', expected: 2, actual: JSON.stringify(recoveredList.artifacts),
    })
  } finally {
    // 无论断言是否失败都恢复权限，保证 runner dispose 可删数据目录
    try {
      if (fs.existsSync(lockedDir)) fs.chmodSync(lockedDir, 0o755)
    } catch {
      /* ignore */
    }
  }

  console.log('ARTIFACT-AR7-OK')
  return { ok: true }
}
