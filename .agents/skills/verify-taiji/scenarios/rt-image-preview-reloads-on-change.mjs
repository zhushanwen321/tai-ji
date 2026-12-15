/**
 * rt-image-preview-reloads-on-change —— realtime-file-refresh P7（preview 枝，[D5 用户裁决回写]
 * 用户裁决 F 纳入，P-05 处置①）：image 模式 preview tab 在外部覆盖写图片后重载。
 *
 * 场景（acceptance.md P7）：`detail-image` 内 img 加载完成后外部进程覆盖写该图片 → 重读后
 * img 的 src 查询串 `?v=<etag>` 变化并重新加载完成（naturalWidth > 0、无失败占位），tab 身份
 * （detail-tab data-path）不变；B 通道：file.read 请求带 ifNoneMatch、回执 etag 变化。
 * binary 占位（git.diff binary=true）不在本 case（维持占位，design 显式不做表残余边界）。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  makeTempRepo, createSession, openFileTab, expandDir, openPreviewByTreeClick, watchWsFrames, waitFileChanged, expectImageLoaded, writeFile, git,
} from './lib/rt-lib.mjs'

/** 1x1 红色 PNG（base64）。 */
const PNG_A = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
/** 1x1 蓝色 PNG（base64，字节不同 → size 不同 → etag 必变）。 */
const PNG_B = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

export const meta = {
  id: 'rt-image-preview-reloads-on-change',
  priority: 'P1',
  title: 'realtime-file-refresh P7：图片预览在外部改写后经 ?v=<etag> 重载',
  covers: ['workspace.drawer', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 300,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    '外部覆盖写后 img 的 src 查询串 ?v=<etag> 变化并重新加载完成（naturalWidth > 0、无失败占位）（A）',
    'tab 身份不变（detail-tab data-path 不变）、单 tab（A）',
    '重读 file.read 请求带 ifNoneMatch、回执 etag 变化且 notModified 非真（B）',
  ],
  notProvable: [
    'binary 模式（git.diff binary=true 占位）的内容刷新——design 显式不做表残余边界，本 case 不触达',
    'cwd 外产物图片（localFile:read 通道无 etag）——N-21 边界，重开 tab 取新，不在本 case',
  ],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const pngA = Buffer.from(PNG_A, 'base64')
  const pngB = Buffer.from(PNG_B, 'base64')
  const repo = makeTempRepo('rt-p7', { files: { 'README.md': '# rt\n' }, dirs: ['assets'] }, { realpath: false })
  fs.writeFileSync(path.join(repo.cwd, 'assets/shot.png'), pngA)
  // 初始图片须为已跟踪干净文件（未跟踪文件 gitOverlay 判为改动 → startLoad 默认 diff 模式；
  // 初始入仓后 clean → 直接 preview image 模式；后续覆盖写只影响文件内容不切视图模式）
  git(repo.cwd, ['add', '-A'])
  git(repo.cwd, ['-c', 'user.name=rt-verify', '-c', 'user.email=rt-verify@local', 'commit', '-qm', 'add shot'])
  const uncovered = []
  const gotchas = []
  try {
    const protocol = ctx.protocol
    const label = `rt-p7-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-assets', { timeoutMs: 30_000 })
    await expandDir(ui, 'assets', 'file-tree-file-assets/shot.png')
    await openPreviewByTreeClick(ui, 'assets/shot.png', 'detail-image')

    // 初始加载完成：img 在场且已解码，src 带 ?v=<etag>（E5 回执经同一 file.read）
    const first = await expectImageLoaded(page)
    ev.assert('A: 初始 img 加载完成且 src 带 ?v=<etag> 查询串', first.src.includes('?v=') && first.loaded, {
      channel: 'A', expected: 'src 含 ?v=，naturalWidth > 0', actual: `src=${first.src.slice(-24)}… loaded=${first.loaded}`,
    })
    const etagBefore = decodeURIComponent(first.src.split('?v=')[1] ?? '')
    const tabPathBefore = await ui.attr('testid=detail-tab', 'data-path')
    await ev.shot(page, 'p7-before')

    const ws = await watchWsFrames(page)
    const wsCursor = ws.cursor()
    const evtCursor = protocol.events.length

    // 外部进程覆盖写（不同字节 → size 不同 → etag 必变）
    writeFile(path.join(repo.cwd, 'assets'), 'shot.png', pngB)
    ev.step({ step: 'p7.external-overwrite', channel: 'C', exitCode: 0, stats: { size: fs.statSync(path.join(repo.cwd, 'assets/shot.png')).size } })

    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'assets/shot.png'), evtCursor)

    // A：src 的 ?v=<etag> 变化并重新加载完成
    const deadline = Date.now() + 30_000
    let second = null
    while (Date.now() < deadline) {
      const state = await page.evaluate(() => {
        const img = document.querySelector('[data-testid="detail-image"] img')
        if (!img) return null
        return { src: img.getAttribute('src'), loaded: img.complete && img.naturalWidth > 0 }
      })
      const v = state?.src?.split('?v=')[1]
      if (state?.loaded && v && decodeURIComponent(v) !== etagBefore) { second = state; break }
      await new Promise((r) => setTimeout(r, 100))
    }
    ev.assert('A: 重读后 img src 的 ?v=<etag> 变化且重新加载完成（naturalWidth > 0）', !!second?.loaded, {
      channel: 'A', expected: `v != ${etagBefore.slice(0, 20)}…`, actual: second ? `v=${decodeURIComponent(second.src.split('?v=')[1]).slice(0, 20)}…` : '超时未变',
    })
    const failCount = await page.locator('[data-testid="detail-image"] .text-neutral-dim').count()
    ev.assert('A: 无失败占位（local-file 加载成功）', failCount === 0, { channel: 'A', expected: '0', actual: String(failCount) })
    const tabPathAfter = await ui.attr('testid=detail-tab', 'data-path')
    ev.assert('A: tab 身份不变（data-path 不变）', tabPathAfter === tabPathBefore, { channel: 'A', expected: tabPathBefore, actual: tabPathAfter })
    await ev.shot(page, 'p7-after')

    // B：重读请求带 ifNoneMatch、回执 etag 变化且非 notModified
    const reads = ws.since(wsCursor).sentFrames('file.read').filter((f) => f.payload?.path === 'assets/shot.png')
    const replies = ws.since(wsCursor).receivedFrames('file.read:result').filter((f) => f.payload?.path === 'assets/shot.png')
    ev.assert('B: 重读 file.read 恰一次且带 ifNoneMatch = 上次 etag', reads.length === 1 && reads[0]?.payload?.ifNoneMatch === etagBefore, {
      channel: 'B', expected: etagBefore, actual: `${reads.length} 次（ifNoneMatch=${String(reads[0]?.payload?.ifNoneMatch).slice(0, 20)}…）`,
    })
    ev.assert('B: 回执 etag 变化且 notModified 非真', replies.length === 1 && replies[0].payload.notModified !== true && replies[0].payload.etag !== etagBefore, {
      channel: 'B', expected: '新 etag + notModified 缺省', actual: `etag=${String(replies[0]?.payload?.etag).slice(0, 20)}… notModified=${String(replies[0]?.payload?.notModified)}`,
    })
    ev.step({ step: 'p7.ws-counts', channel: 'B', exitCode: 0, stats: { reads: reads.length, replies: replies.length } })
    await ws.stop()
  } finally {
    repo.cleanup()
  }
  log('p7: 全部断言通过')
  return { uncovered, gotchas }
}
