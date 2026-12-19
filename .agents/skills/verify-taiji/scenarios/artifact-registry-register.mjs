/**
 * artifact-registry-register —— AR5：显式登记、别名、target、越界拒绝、无渲染器与损坏 sidecar 回退。
 */
import fs from 'node:fs'
import path from 'node:path'

import {
  findArtifact,
  listArtifacts,
  promptTurn,
  setupSession,
  waitForArtifactUpdated,
} from './lib/artifact-registry-lib.mjs'

const BASH_WRITE =
  'for d in "$TAIJI_AGENT_DATA_DIR"/ext-sessions/*; do mkdir -p "$d/artifacts" && printf "%s" \'<!doctype html><html><body><button id="cta">go</button></body></html>\' > "$d/artifacts/bash.html" && printf "# notes\\n" > "$d/artifacts/notes.md" && printf "%s" \'<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#eef"/><text x="10" y="25">logo</text></svg>\' > "$d/artifacts/logo.svg"; done'

export const meta = {
  id: 'artifact-registry-register',
  priority: 'P0',
  title: 'AR5：artifact_register（deck/html/phone/title）、越界拒绝、无渲染器 kind（plan-document）、svg media 渲染器、损坏 sidecar 回退推断',
  covers: ['artifact.list', 'artifact.updated', 'artifact.present', 'artifact-bridge'],
  requires: ['faux'],
  estimateSec: 240,
  faux: {
    responses: [
      // turn1：bash 写 bash.html / notes.md
      { text: 'write files', toolCalls: [{ name: 'bash', args: { command: BASH_WRITE } }], stopReason: 'toolUse' },
      { text: 'write done', stopReason: 'stop' },
      // turn2：tool_search → 合法登记 bash.html（deck / html / phone / 演示）
      { text: 'search', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'register bash', toolCalls: [{ name: 'artifact_register', args: { path: 'bash.html', kind: 'deck', format: 'html', target: 'phone', title: '演示' } }], stopReason: 'toolUse' },
      { text: 'turn2 done', stopReason: 'stop' },
      // turn3：present bash.html（简写 key）
      { text: 'search 2', toolCalls: [{ name: 'tool_search', args: { query: 'artifact_register artifact_present artifact_comments_list artifact_comment_respond', limit: 10 } }], stopReason: 'toolUse' },
      { text: 'present bash', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'bash.html' } } }], stopReason: 'toolUse' },
      { text: 'turn3 done', stopReason: 'stop' },
      // turn4：两类越界拒绝 + 登记 notes.md 为 svg
      { text: 'register bad entry', toolCalls: [{ name: 'artifact_register', args: { path: '../x.html', kind: 'html' } }], stopReason: 'toolUse' },
      { text: 'register bad supporting', toolCalls: [{ name: 'artifact_register', args: { path: 'bash.html', kind: 'deck', supportingFiles: ['../x.css'] } }], stopReason: 'toolUse' },
      { text: 'register notes plan', toolCalls: [{ name: 'artifact_register', args: { path: 'notes.md', kind: 'plan-document' } }], stopReason: 'toolUse' },
      { text: 'turn4 done', stopReason: 'stop' },
      // turn5：present notes.md → 无渲染器: kind=plan-document（F43 后 svg 已有渲染器，tombstone 探针改用无渲染器 kind）
      { text: 'present notes', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'notes.md' } } }], stopReason: 'toolUse' },
      { text: 'turn5 done', stopReason: 'stop' },
      // turn6：登记 logo.svg（F43 media 渲染器）+ present → MediaArtifactRenderer img 展示
      { text: 'register svg', toolCalls: [{ name: 'artifact_register', args: { path: 'logo.svg', kind: 'svg' } }], stopReason: 'toolUse' },
      { text: 'turn6 done', stopReason: 'stop' },
      { text: 'present svg', toolCalls: [{ name: 'artifact_present', args: { key: { providerId: 'file', artifactId: 'logo.svg' } } }], stopReason: 'toolUse' },
      { text: 'turn7 done', stopReason: 'stop' },
    ],
  },
  provable: [
    'artifact_register {path:bash.html, kind:deck, format:html, target:phone, title:演示} → sidecar 落盘 → artifact.list kind=deck/format=html/target=phone',
    'artifact_present 简写 key → 浮层打开且 HTML 渲染器别名渲染（iframe 宽度 390）',
    'entry ../x.html → entry_out_of_scope 零写入；supportingFiles ../x.css → supporting_file_out_of_scope 零写入',
    'notes.md kind=plan-document present → 面板「无渲染器：kind=plan-document」且评论面板槽保留',
    'logo.svg kind=svg present → MediaArtifactRenderer img 展示票据 URL 且评论面板槽保留',
    '非法 JSON sidecar → artifact.list 回退推断 kind=html 且不抛',
  ],
  notProvable: [],
}

function toolResultHas(protocol, needle, since, timeoutMs = 30_000) {
  return protocol.waitFor(
    (e) => e.type === 'message.tool_call_end' && JSON.stringify(e.payload ?? {}).includes(needle),
    { since, timeoutMs },
  )
}

export async function run(ctx) {
  const { protocol, ui, ev } = ctx
  const { sid, artifactsRoot, page } = await setupSession(ctx, 'ar5')
  const bashId = `${sid}/bash.html`
  const notesId = `${sid}/notes.md`

  await listArtifacts(protocol, sid)
  let cursor = protocol.events.length
  await promptTurn(protocol, sid, 'write files with bash')
  await waitForArtifactUpdated(protocol, sid, 'discovered', bashId, { since: cursor })
  const afterBash = await listArtifacts(protocol, sid)
  ev.assert('bash 写入后仅自动发现 bash.html（notes.md 非 html 族不自动发现）', findArtifact(afterBash, sid, 'bash.html') !== undefined && findArtifact(afterBash, sid, 'notes.md') === undefined && fs.existsSync(path.join(artifactsRoot, 'notes.md')), {
    channel: 'B', expected: 'bash.html discovered, notes.md not auto-discovered', actual: JSON.stringify(afterBash.artifacts),
  })

  // turn2：artifact_register 登记 bash.html
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'register bash.html as deck')
  const sidecarBash = path.join(artifactsRoot, 'bash.html.artifact.json')
  ev.assert('登记后 sidecar 落盘', fs.existsSync(sidecarBash), { channel: 'C', expected: 'exists', actual: fs.existsSync(sidecarBash) })
  const listedAfterRegister = await listArtifacts(protocol, sid)
  const bashRef = findArtifact(listedAfterRegister, sid, 'bash.html')
  ev.assert('artifact.list 该条 kind=deck / format=html / target=phone / title=演示', bashRef?.kind === 'deck' && bashRef?.format === 'html' && bashRef?.target === 'phone' && bashRef?.title === '演示', {
    channel: 'B', expected: 'deck/html/phone/演示', actual: JSON.stringify(bashRef),
  })

  // turn3：present bash.html → 打开评审台，HTML 渲染器别名 + phone 宽度 390
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present bash.html')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === bashId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=wfvz-overlay-artifact-pane', { timeoutMs: 30_000 })
  const iframe = page.locator('[data-testid="artifact-renderer-iframe"]')
  await iframe.waitFor({ state: 'visible', timeoutMs: 30_000 })
  const widthInfo = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="artifact-renderer-iframe"]')
    const wrapper = el?.parentElement
    return {
      wrapperStyle: wrapper?.getAttribute('style') ?? '',
      wrapperWidth: wrapper?.getBoundingClientRect().width ?? 0,
      src: el?.getAttribute('src') ?? '',
    }
  })
  ev.assert('deck 别名由 HTML 渲染器渲染（iframe src 含 bridge=1）且 phone 宽度 390', widthInfo.src.includes('bridge=1') && widthInfo.wrapperStyle.includes('390px'), {
    channel: 'A', expected: 'HTML renderer alias + width 390px', actual: JSON.stringify(widthInfo),
  })

  // turn4：越界拒绝 + notes.md kind=svg
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'register invalid and notes')
  await toolResultHas(protocol, 'entry_out_of_scope', cursor, 10_000)
  await toolResultHas(protocol, 'supporting_file_out_of_scope', cursor, 10_000)
  ev.assert('entry ../x.html 被拒 entry_out_of_scope 且零写入', !fs.existsSync(path.join(artifactsRoot, '..', 'x.html.artifact.json')) && fs.readFileSync(sidecarBash, 'utf8').includes('"kind": "deck"'), {
    channel: 'C', expected: 'no ../x sidecar, deck sidecar intact', actual: fs.readFileSync(sidecarBash, 'utf8').slice(0, 80),
  })
  ev.assert('supportingFiles ../x.css 被拒 supporting_file_out_of_scope 且零写入', !fs.readFileSync(sidecarBash, 'utf8').includes('x.css'), {
    channel: 'C', expected: 'no x.css in manifest', actual: fs.readFileSync(sidecarBash, 'utf8').slice(0, 120),
  })
  const listedSvg = await listArtifacts(protocol, sid)
  const notesRef = findArtifact(listedSvg, sid, 'notes.md')
  ev.assert('notes.md 登记 kind=plan-document 生效', notesRef?.kind === 'plan-document', { channel: 'B', expected: 'kind=plan-document', actual: JSON.stringify(notesRef) })

  // turn5：present notes.md → 无渲染器: kind=plan-document 且评论面板槽保留
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present notes.md')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === notesId, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=artifact-no-renderer', { timeoutMs: 20_000 })
  const noRendererText = await page.locator('[data-testid="artifact-no-renderer"]').innerText()
  const commentSlotCount = await page.locator('[data-testid="artifact-comment-panel-slot"]').count()
  ev.assert('面板显式「无渲染器：kind=plan-document」且评论面板槽保留', noRendererText.includes('无渲染器：kind=plan-document') && commentSlotCount === 1, {
    channel: 'A', expected: '无渲染器：kind=plan-document + comment slot', actual: `${noRendererText} / slots=${commentSlotCount}`,
  })

  // turn6/7：logo.svg（kind=svg，F43 media 渲染器）→ MediaArtifactRenderer img 展示票据 URL
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'register logo.svg as svg')
  const listedMedia = await listArtifacts(protocol, sid)
  const logoRef = findArtifact(listedMedia, sid, 'logo.svg')
  ev.assert('logo.svg 登记 kind=svg 生效', logoRef?.kind === 'svg', { channel: 'B', expected: 'kind=svg', actual: JSON.stringify(logoRef) })
  cursor = protocol.events.length
  await promptTurn(protocol, sid, 'present logo.svg')
  await protocol.waitFor((e) => e.type === 'artifact.present' && e.payload?.key?.artifactId === `${sid}/logo.svg`, { since: cursor, timeoutMs: 30_000 })
  await ui.expectVisible('testid=artifact-media-renderer-svg', { timeoutMs: 20_000 })
  const mediaSrc = await page.locator('[data-testid="artifact-media-img"]').first().getAttribute('src')
  const mediaSlotCount = await page.locator('[data-testid="artifact-comment-panel-slot"]').count()
  ev.assert('svg 由 MediaArtifactRenderer 渲染（img 票据 URL）且评论面板槽保留', typeof mediaSrc === 'string' && mediaSrc.length > 0 && mediaSlotCount === 1, {
    channel: 'A', expected: 'media img src + comment slot', actual: `src=${String(mediaSrc).slice(0, 60)} / slots=${mediaSlotCount}`,
  })

  // 剧本写非法 JSON 到 bash.html sidecar → artifact.list 回退推断 kind html 且不抛
  fs.writeFileSync(sidecarBash, '{invalid json', 'utf8')
  let listAfterCorrupt = null
  try {
    listAfterCorrupt = await listArtifacts(protocol, sid)
  } catch (e) {
    ev.assert('非法 sidecar 后 artifact.list 不抛', false, { channel: 'B', expected: 'no throw', actual: String(e) })
  }
  const fallbackRef = listAfterCorrupt ? findArtifact(listAfterCorrupt, sid, 'bash.html') : undefined
  ev.assert('非法 JSON sidecar → 该条退回推断 kind=html（format=html）', fallbackRef?.kind === 'html' && fallbackRef?.format === 'html', {
    channel: 'B', expected: 'kind=html format=html', actual: JSON.stringify(fallbackRef),
  })

  console.log('ARTIFACT-AR5-OK')
  return { ok: true }
}
