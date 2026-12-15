/**
 * rt-etag-not-modified —— realtime-file-refresh P4（preview 枝）：聚焦补偿边沿的 etag 两段。
 *
 * 场景（acceptance.md P4）：
 * ① 未变短路——两个 preview tab（text 类）打开、均带 etag 后，不动文件触发补偿边沿
 *   （E17 预览面切片：window focus）→ 两 tab 各一次 file.read 带 ifNoneMatch = 上次 etag →
 *   runtime 判 notModified：回执 notModified=true、content 空串、etag 等于请求值 →
 *   detail-content 文本与 scrollTop 不变、tab 身份不变（零内容重传）；
 * ② 全量重读——外部 touch 其中一个文件（mtime 变、内容不变）→ 再触发边沿 → 该 tab 请求带旧
 *   etag、runtime stat 得新 etag ≠ 请求值 → 回执全量 content 与新 etag、notModified 非真；
 *   未 touch 的 tab 仍 notModified=true。
 *
 * 边沿驱动形态：CDP page.evaluate 派发 window focus 事件（E17 消费监听的确定性同步点，
 * 不经 OS 焦点；真实焦点语义由 compensate 枝 C1 承载——本 case 断言的是 etag 协议往返）。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  makeTempRepo, createSession, openFileTab, openPreviewByTreeClick, scrollDetailContent, readDetailScroll,
  watchWsFrames, touchFile, dispatchWindowFocus,
} from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-etag-not-modified',
  priority: 'P1',
  title: 'realtime-file-refresh P4：聚焦补偿边沿的 etag 未变短路 / touch 全量重读',
  covers: ['workspace.drawer', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 360,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    '① 两 tab 各一次 file.read 带 ifNoneMatch = 上次回执 etag；回执 notModified=true、content 空串、etag 等于请求值（B）',
    '① detail-content 文本与 scrollTop 前后差 ≤ 2px 不变、tab 身份不变（A）',
    '② 被 touch 的 tab 请求带旧 etag、回执全量 content（= 磁盘文本）与新 etag（≠ 旧）、notModified 非真；未 touch 的 tab 仍 notModified=true（B/C）',
  ],
  notProvable: [
    'OS 级真实焦点事件的派发（本 case 用 window focus 事件驱动消费监听；真实失焦补偿由 compensate 枝 C1 验证）',
    'runtime 侧「一次 stat 零读」的 IO 计数（协议面只能观测零内容重传）',
  ],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const bodyA = '# rt p4 notes\n\nalpha body line\nsecond line\nthird line\nfourth line\nfifth line\nsixth line\nseventh line\neighth line\nninth line\ntenth line\n'
  const repo = makeTempRepo('rt-p4', { files: { 'README.md': '# rt\n', 'docs/a.md': bodyA, 'src/b.ts': 'const b = 1\nconst c = 2\n' } })
  const uncovered = []
  const gotchas = []
  try {
    const protocol = ctx.protocol
    const label = `rt-p4-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)

    // 打开两个 preview tab（第二个点击后激活 b，但两个 tab 实例都在）
    await openPreviewByTreeClick(ui, 'docs/a.md')
    await ui.expectVisible('testid=detail-markdown', { timeoutMs: 30_000 })
    await openPreviewByTreeClick(ui, 'src/b.ts')
    await ui.expectVisible('testid=detail-code', { timeoutMs: 30_000 })
    const tabCount = await page.locator('[data-testid="detail-tab"]').count()
    ev.assert('A: 两个 preview tab 已开', tabCount === 2, { channel: 'A', expected: '2', actual: String(tabCount) })

    // 激活 a.md 并滚动到中部（滚动保持断言对象）；等初始加载回执均已带 etag
    await ui.click('testid=detail-tab[data-path="docs/a.md"]', { timeoutMs: 15_000 })
    await ui.expectVisible('testid=detail-markdown', { timeoutMs: 15_000 })
    const scrollTopBefore = await scrollDetailContent(page, 0.5)

    const ws = await watchWsFrames(page)
    const initialReplies = ws.frames.filter((f) => f.dir === 'received' && f.type === 'file.read:result')
    const etagOf = {}
    for (const f of initialReplies) {
      if (f.payload?.path === 'docs/a.md' && f.payload?.etag) etagOf['docs/a.md'] = f.payload.etag
      if (f.payload?.path === 'src/b.ts' && f.payload?.etag) etagOf['src/b.ts'] = f.payload.etag
    }
    ev.assert('B: 两个 tab 的初始 file.read 回执均已带 etag（E5 存 per-tab）', !!etagOf['docs/a.md'] && !!etagOf['src/b.ts'], {
      channel: 'B', expected: '两 path 均有 etag', actual: JSON.stringify(etagOf),
    })
    await ev.shot(page, 'p4-before')

    // ── ① 未变短路：不动文件，触发补偿边沿 ──
    const cursor1 = ws.cursor()
    dispatchWindowFocus(page)
    const deadline1 = Date.now() + 30_000
    let pair1 = null
    while (Date.now() < deadline1) {
      const sends = ws.since(cursor1).sentFrames('file.read')
      const recvs = ws.since(cursor1).receivedFrames('file.read:result')
      if (sends.length >= 2 && recvs.length >= 2) { pair1 = { sends, recvs }; break }
      await new Promise((r) => setTimeout(r, 100))
    }
    ev.assert('B: ① 补偿边沿 → 两 tab 各一次 file.read', !!pair1, { channel: 'B', expected: '≥2 请求 + ≥2 回执', actual: pair1 ? `${pair1.sends.length} / ${pair1.recvs.length}` : '超时' })
    const sendByPath1 = Object.fromEntries((pair1?.sends ?? []).map((f) => [f.payload.path, f.payload]))
    const recvByPath1 = Object.fromEntries((pair1?.recvs ?? []).map((f) => [f.payload.path, f.payload]))
    ev.assert('B: ① 两请求均带 ifNoneMatch = 上次回执 etag', sendByPath1['docs/a.md']?.ifNoneMatch === etagOf['docs/a.md'] && sendByPath1['src/b.ts']?.ifNoneMatch === etagOf['src/b.ts'], {
      channel: 'B',
      expected: `docs/a.md→${etagOf['docs/a.md']} src/b.ts→${etagOf['src/b.ts']}`,
      actual: `docs/a.md→${sendByPath1['docs/a.md']?.ifNoneMatch} src/b.ts→${sendByPath1['src/b.ts']?.ifNoneMatch}`,
    })
    ev.assert('B: ① 两回执 notModified=true、content 空串、etag 等于请求值（零内容重传）',
      recvByPath1['docs/a.md']?.notModified === true && recvByPath1['docs/a.md']?.content === '' && recvByPath1['docs/a.md']?.etag === etagOf['docs/a.md'] &&
      recvByPath1['src/b.ts']?.notModified === true && recvByPath1['src/b.ts']?.content === '' && recvByPath1['src/b.ts']?.etag === etagOf['src/b.ts'],
      {
        channel: 'B', expected: 'notModified=true + content="" + etag=请求值（两 tab）',
        actual: JSON.stringify({ a: recvByPath1['docs/a.md'], b: recvByPath1['src/b.ts'] }).slice(0, 400),
      })
    await ui.expectText('testid=detail-content', 'alpha body line', { timeoutMs: 10_000 })
    const scrollTopAfter1 = await readDetailScroll(page)
    ev.assert('A: ① detail-content 文本不变、scrollTop 前后差 ≤ 2px、tab 身份不变',
      Math.abs(scrollTopAfter1 - scrollTopBefore) <= 2 && (await page.locator('[data-testid="detail-tab"]').count()) === 2,
      { channel: 'A', expected: `scrollTop≈${scrollTopBefore} tabs=2`, actual: `scrollTop=${scrollTopAfter1} tabs=${await page.locator('[data-testid="detail-tab"]').count()}` })
    await ev.shot(page, 'p4-shortcircuit')

    // ── ② 全量重读：外部 touch a.md（mtime 变、内容不变）→ 再触发边沿 ──
    touchFile(repo.cwd, 'docs/a.md')
    ev.step({ step: 'p4.external-touch', channel: 'C', exitCode: 0, stats: { mtimeMs: fs.statSync(path.join(repo.cwd, 'docs/a.md')).mtimeMs } })
    const cursor2 = ws.cursor()
    dispatchWindowFocus(page)
    const deadline2 = Date.now() + 30_000
    let pair2 = null
    while (Date.now() < deadline2) {
      const sends = ws.since(cursor2).sentFrames('file.read')
      const recvs = ws.since(cursor2).receivedFrames('file.read:result')
      if (sends.length >= 2 && recvs.length >= 2) { pair2 = { sends, recvs }; break }
      await new Promise((r) => setTimeout(r, 100))
    }
    ev.assert('B: ② touch 后边沿 → 两 tab 各一次 file.read', !!pair2, { channel: 'B', expected: '≥2 / ≥2', actual: pair2 ? `${pair2.sends.length} / ${pair2.recvs.length}` : '超时' })
    const sendByPath2 = Object.fromEntries((pair2?.sends ?? []).map((f) => [f.payload.path, f.payload]))
    const recvByPath2 = Object.fromEntries((pair2?.recvs ?? []).map((f) => [f.payload.path, f.payload]))
    const newEtag = recvByPath2['docs/a.md']?.etag
    ev.assert('B: ② 被 touch 的 tab 请求带旧 etag、回执全量 content + 新 etag（≠ 旧）、notModified 非真',
      sendByPath2['docs/a.md']?.ifNoneMatch === etagOf['docs/a.md'] && recvByPath2['docs/a.md']?.notModified !== true &&
      recvByPath2['docs/a.md']?.content === bodyA && typeof newEtag === 'string' && newEtag !== etagOf['docs/a.md'],
      {
        channel: 'B', expected: `ifNoneMatch=${etagOf['docs/a.md']} 全量 content + 新 etag`,
        actual: `ifNoneMatch=${sendByPath2['docs/a.md']?.ifNoneMatch} notModified=${String(recvByPath2['docs/a.md']?.notModified)} etag=${newEtag} contentLen=${recvByPath2['docs/a.md']?.content?.length}`,
      })
    ev.assert('C: ② 回执 content = 磁盘文本（未重写仅 touch）', recvByPath2['docs/a.md']?.content === fs.readFileSync(path.join(repo.cwd, 'docs/a.md'), 'utf8'), {
      channel: 'C', expected: '与磁盘逐字一致', actual: `len=${recvByPath2['docs/a.md']?.content?.length}`,
    })
    ev.assert('B: ② 未 touch 的 tab 仍 notModified=true', recvByPath2['src/b.ts']?.notModified === true, {
      channel: 'B', expected: 'true', actual: String(recvByPath2['src/b.ts']?.notModified),
    })
    await ui.expectText('testid=detail-content', 'alpha body line', { timeoutMs: 10_000 })
    const scrollTopAfter2 = await readDetailScroll(page)
    ev.assert('A: ② 就地重渲染为磁盘内容、scrollTop 前后差 ≤ 2px、tab 身份不变（验证重读路径而非短路）',
      Math.abs(scrollTopAfter2 - scrollTopBefore) <= 2 && (await page.locator('[data-testid="detail-tab"]').count()) === 2,
      { channel: 'A', expected: `scrollTop≈${scrollTopBefore} tabs=2`, actual: `scrollTop=${scrollTopAfter2} tabs=${await page.locator('[data-testid="detail-tab"]').count()}` })
    await ev.shot(page, 'p4-fullreload')

    ev.step({ step: 'p4.ws-counts', channel: 'B', exitCode: 0, stats: { etags: etagOf, round1: pair1?.sends.length ?? 0, round2: pair2?.sends.length ?? 0 } })
    await ws.stop()
  } finally {
    repo.cleanup()
  }
  log('p4: 全部断言通过')
  return { uncovered, gotchas }
}
