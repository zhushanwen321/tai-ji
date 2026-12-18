/**
 * artifact-registry-restart —— AR4：重启后基线前静默 + revision 稳定 + 重新打开评审台 loadId 不同。
 */
import { pollUntil, readLaunchLog, readRuntimePort, runtimePidOf, signalPid } from './lib-conn-datasync.mjs'
import {
  findArtifact,
  listArtifacts,
  promptTurn,
  setupSession,
  waitForArtifactUpdated,
  writeArtifact,
} from './lib/artifact-registry-lib.mjs'

async function freshProtocol(dataDir) {
  const { createProtocol } = await import('../scripts/lib/protocol.mjs')
  return createProtocol({ dataDir, runtimePort: readRuntimePort(dataDir) })
}

export const meta = {
  id: 'artifact-registry-restart',
  priority: 'P0',
  title: 'AR4：SIGKILL runtime → 手动重试重连 → 基线静默（零 artifact.updated）+ revision 稳定 + 重新打开评审台 loadId 不同',
  covers: ['artifact.list', 'artifact.updated', 'artifact.present', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 300,
  env: { TAIJI_FAUX_RESEED_ON_RELOAD: '1' },
  faux: {
    responses: [
      // 重启前后各自新 pi 进程都会从队首消费同一组 faux 步骤（tool_search → artifact_present）
      { text: 'trigger reconcile', toolCalls: [{ name: 'bash', args: { command: 'ls' } }], stopReason: 'toolUse' },
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'site/index.html' } } }], stopReason: 'toolUse' },
      { text: 'turn done', stopReason: 'stop' },
    ],
  },
  provable: [
    '重启前发现 site/index.html 并 present 打开评审台（记下 revision 与 iframe loadId）',
    'SIGKILL runtime → runtime-failed 广播 → 连接屏 runtime-retry-btn → 手动重试重连成功',
    '重连后订阅期间零 artifact.updated 帧（基线静默建立）',
    'artifact.list 仍含 site/index.html 且 revision 字符串与重启前相同',
    '重新打开评审台 iframe src/loadId 与重启前不同',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ui, ev, instance, dataDir } = ctx
  const { sid, artifactsRoot, page } = await setupSession(ctx, 'ar4')
  const artifactId = `${sid}/site/index.html`

  await listArtifacts(protocol, sid)
  writeArtifact(artifactsRoot, 'site/index.html', '<!doctype html><html><body><h1>restart</h1></body></html>')
  writeArtifact(artifactsRoot, 'site/style.css', 'body{margin:0}')

  // 重启前：发现 + present 打开评审台
  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'discover and present')
  await waitForArtifactUpdated(protocol, sid, 'discovered', artifactId, { since: cursor })
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  const iframeBefore = page.locator('[data-testid="artifact-renderer-iframe"]')
  await iframeBefore.waitFor({ state: 'visible', timeoutMs: 30_000 })
  const loadId1 = await iframeBefore.getAttribute('data-load-id')
  const beforeList = await listArtifacts(protocol, sid)
  const refBefore = findArtifact(beforeList, sid, 'site/index.html')
  const revBefore = refBefore?.revision
  ev.assert('重启前已发现并 present（记录 revision 与 loadId）', typeof revBefore === 'string' && revBefore.length > 0 && typeof loadId1 === 'string' && loadId1.length > 0, {
    channel: 'B', expected: 'revision + loadId', actual: `rev=${revBefore} loadId=${loadId1}`,
  })

  // SIGKILL runtime → 等 runtime-failed → 连接屏点重试
  const rtPid = runtimePidOf(dataDir)
  if (!rtPid) throw new Error('未定位到 runtime 进程 PID')
  const launchLogLen = readLaunchLog(dataDir).length
  signalPid(rtPid, 'SIGKILL')
  ev.step({ step: 'runtime.kill9', channel: 'C', exitCode: 0, stats: { pid: rtPid } })
  const failedTail = await pollUntil(
    async () => {
      const tail = readLaunchLog(dataDir).slice(launchLogLen)
      return /Process exited unexpectedly \(code \d+\) — broadcasting runtime-failed/.test(tail) ? tail : null
    },
    { timeoutMs: 60_000, intervalMs: 250, label: 'supervisor 广播 runtime-failed（等手动重试）' },
  ).then((tail) => tail)
  ev.assert('SIGKILL 后广播 runtime-failed（等手动重试）', /broadcasting runtime-failed/.test(failedTail), {
    channel: 'C', expected: 'broadcasting runtime-failed', actual: failedTail.split('\n').slice(-2).join(' | '),
  })
  const RETRY_SEL = '[data-testid="runtime-retry-btn"]'
  await pollUntil(
    async () => ((await page.locator(RETRY_SEL).count()) >= 1 ? true : null),
    { timeoutMs: 60_000, intervalMs: 250, label: 'failed 屏 runtime-retry-btn 在场' },
  )
  await ui.click(`css=${RETRY_SEL}`, { timeoutMs: 30_000 })
  const readyAfter = await instance.waitReady({ timeoutMs: 180_000 })
  ev.step({ step: 'runtime.ready', channel: 'C', exitCode: 0, stats: { runtimePort: readyAfter.runtimePort } })
  await pollUntil(
    async () => ((await page.locator('[data-testid="composer-box"]').count()) >= 1 ? true : null),
    { timeoutMs: 120_000, intervalMs: 300, label: '重试后页面重连（composer-box 回场）' },
  )

  // 新协议连接（订阅先于任何拉取/触发，用于断言零 artifact.updated）
  const proto2 = await freshProtocol(dataDir)
  try {
    await proto2.subscribe(sid)
    const listed = await proto2.call('artifact.list', { sessionId: sid }, { timeoutMs: 30_000 })
    const refAfter = findArtifact(listed, sid, 'site/index.html')
    ev.assert('重启后 artifact.list 仍含 site/index.html 且 revision 与重启前相同', refAfter !== undefined && refAfter.revision === revBefore, {
      channel: 'B', expected: revBefore, actual: JSON.stringify(refAfter),
    })

    // 重新打开评审台（经 agent present 路径；新 pi 进程 faux 队列从队首消费）
    // 注：重连失败屏会卸载再重挂 AppShell（overlay 壳随之重挂），会话焦点保持原 sid；
    // 不点侧栏 session-item（overlay 打开态会拦截侧栏点击）。
    const since2 = proto2.events.length
    await proto2.send(sid, 'reopen bench after restart')
    const end = await proto2.waitTurnEnd(sid, { since: since2, timeoutMs: 60_000 })
    ev.assert('重启后 faux 回合正常结束', end.ok, { channel: 'B', expected: 'message.complete ok', actual: JSON.stringify(end) })
    await proto2.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === artifactId, { since: since2, timeoutMs: 30_000 })
    await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
    const iframeAfter = page.locator('[data-testid="artifact-renderer-iframe"]')
    await iframeAfter.waitFor({ state: 'visible', timeoutMs: 30_000 })
    let loadId2 = null
    for (let i = 0; i < 60; i += 1) {
      const cur = await iframeAfter.getAttribute('data-load-id')
      if (cur && cur !== loadId1) { loadId2 = cur; break }
      await new Promise((r) => setTimeout(r, 250))
    }
    ev.assert('重新打开评审台 iframe loadId 与重启前不同', typeof loadId2 === 'string' && loadId2 !== loadId1, {
      channel: 'A', expected: `≠ ${loadId1}`, actual: String(loadId2),
    })

    const updatedFrames = proto2.events.filter((e) => e.type === 'artifact.updated' && e.payload?.sessionId === sid)
    ev.assert('重连订阅期间零 artifact.updated 帧（基线前静默）', updatedFrames.length === 0, {
      channel: 'B', expected: 0, actual: JSON.stringify(updatedFrames.map((e) => e.payload)),
    })
  } finally {
    await proto2.close().catch(() => {})
  }

  console.log('ARTIFACT-AR4-OK')
  return { ok: true }
}
