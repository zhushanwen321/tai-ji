/**
 * rt-preview-live-update-scroll-kept —— realtime-file-refresh P1（preview 枝）：打开中的
 * preview 模式 tab 外部修改后就地更新且滚动位置保持。
 *
 * 场景（acceptance.md P1）：markdown 文件以 preview 模式打开、容器滚动到中部后外部追加一行 →
 * `detail-content` 文本 = 磁盘新内容、scrollTop 前后差 ≤ 2px、viewMode 仍 preview（detail-text /
 * detail-markdown 在场、detail-diff 不在场）、tab 不新增不重挂（detail-tab data-path 不变）。
 *
 * 通道三角：A = DetailPane DOM（testid + scrollTop + tab data-path）；B = 协议客户端 file:changed 帧 +
 * CDP WS 帧计数（renderer 发出的 file.read 请求带 ifNoneMatch、回执 etag）；C = 临时仓库读文件对照。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  makeTempRepo, createSession, openFileTab, expandDir, openPreviewByTreeClick, scrollDetailContent, readDetailScroll,
  waitDetailWidthStable, watchWsFrames, waitFileChanged, writeFile,
} from './lib/rt-lib.mjs'

export const meta = {
  id: 'rt-preview-live-update-scroll-kept',
  priority: 'P1',
  title: 'realtime-file-refresh P1：preview 模式 tab 外部修改后就地更新且滚动位置保持',
  covers: ['workspace.drawer', 'workspace.filetree', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 300,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    '外部追加一行后 detail-content 文本 = 磁盘新内容（A/C）',
    'scrollTop 前后差 ≤ 2px、viewMode 仍 preview、tab 身份不变且 count=1（A）',
    '重读 file.read 请求带 ifNoneMatch、回执带新 etag 且 notModified 非真（B）',
  ],
  notProvable: [
    'text / markdown / code 三 FileKind 全覆盖（本剧本取 markdown 代表；同构读链由单测覆盖）',
  ],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const lines = [
    '# rt p1 notes',
    '',
    'line-one alpha',
    'line-two bravo',
    'line-three charlie',
    'line-four delta',
    'line-five echo',
    'line-six foxtrot',
    'line-seven golf',
    'line-eight hotel',
    'line-nine india',
    'line-ten juliet',
    'line-eleven kilo',
    'line-twelve lima',
    'line-thirteen mike',
    'line-fourteen november',
    'line-fifteen oscar',
    'line-sixteen papa',
    'line-seventeen quebec',
    'line-eighteen romeo',
    'line-nineteen sierra',
    'line-twenty tango',
    '',
  ]
  // 足量追加行使抽屉宽度过渡结束（50%）后内容仍可滚动——scrollTop 断言前提
  for (let i = 21; i <= 90; i += 1) lines.push(`line-${i} filler content`)
  const body = lines.join('\n') + '\n'
  const repo = makeTempRepo('rt-p1', { files: { 'README.md': '# rt\n', 'docs/notes.md': body } })
  const uncovered = []
  const gotchas = []
  try {
    const protocol = ctx.protocol
    const label = `rt-p1-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    ev.step({ step: 'p1.session', channel: 'B', exitCode: 0, stats: { sid, cwd: repo.cwd } })

    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-docs', { timeoutMs: 30_000 })
    await expandDir(ui, 'docs', 'file-tree-file-docs/notes.md')
    await openPreviewByTreeClick(ui, 'docs/notes.md')
    await ui.expectVisible('testid=detail-markdown', { timeoutMs: 30_000 })
    await ui.expectText('testid=detail-content', 'line-one alpha', { timeoutMs: 10_000 })
    await waitDetailWidthStable(page)

    const tabCountBefore = await page.locator('[data-testid="detail-tab"]').count()
    const tabPathBefore = await ui.attr('testid=detail-tab', 'data-path')
    const scrollTopBefore = await scrollDetailContent(page, 0.5)
    await ev.shot(page, 'p1-before')
    ev.assert('A: 初始内容可滚动（scrollTop > 0，滚动保持断言有效）', scrollTopBefore > 0, {
      channel: 'A', expected: '> 0', actual: String(scrollTopBefore),
    })
    ev.assert('A: 打开即 preview 模式（detail-markdown 在场、detail-diff 不在场）、单 tab', tabCountBefore === 1 && (await page.locator('[data-testid="detail-diff"]').count()) === 0, {
      channel: 'A', expected: 'tab=1 diff=0', actual: `tab=${tabCountBefore} diff=${await page.locator('[data-testid="detail-diff"]').count()}`,
    })

    const ws = await watchWsFrames(page)
    const wsCursor = ws.cursor()
    const evtCursor = protocol.events.length

    // 外部进程追加一行（markdown 末尾新增可见行）
    const marker = 'line-twenty-one NEW-MARKER'
    writeFile(repo.cwd, 'docs/notes.md', `${body}${marker}\n`)
    ev.step({ step: 'p1.external-write', channel: 'C', exitCode: 0, stats: { onDisk: fs.readFileSync(path.join(repo.cwd, 'docs/notes.md'), 'utf8').includes(marker) } })

    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'docs/notes.md'), evtCursor)

    // A：就地更新（不切视图不重挂）
    await ui.expectText('testid=detail-content', marker, { timeoutMs: 30_000 })
    ev.assert('A: detail-content 文本 = 磁盘新内容（新标记行出现）', true, { channel: 'A', expected: marker, actual: '可见' })
    const scrollTopAfter = await readDetailScroll(page)
    ev.assert('A: scrollTop 前后差 ≤ 2px', Math.abs(scrollTopAfter - scrollTopBefore) <= 2, {
      channel: 'A', expected: `≈${scrollTopBefore}`, actual: String(scrollTopAfter),
    })
    const tabCountAfter = await page.locator('[data-testid="detail-tab"]').count()
    const tabPathAfter = await ui.attr('testid=detail-tab', 'data-path')
    ev.assert('A: tab 身份不变（data-path 不变、count 恒 1 = 不新增不重挂）', tabPathAfter === tabPathBefore && tabCountAfter === 1, {
      channel: 'A', expected: `${tabPathBefore} / 1`, actual: `${tabPathAfter} / ${tabCountAfter}`,
    })
    ev.assert('A: viewMode 仍 preview（detail-markdown 在场、detail-diff 仍不在场）', (await page.locator('[data-testid="detail-markdown"]').count()) === 1 && (await page.locator('[data-testid="detail-diff"]').count()) === 0, {
      channel: 'A', expected: 'markdown=1 diff=0', actual: `markdown=${await page.locator('[data-testid="detail-markdown"]').count()} diff=${await page.locator('[data-testid="detail-diff"]').count()}`,
    })
    await ev.shot(page, 'p1-after')

    // B：重读请求带 ifNoneMatch（E5），回执全量 + 新 etag
    const reads = ws.since(wsCursor).sentFrames('file.read').filter((f) => f.payload?.path === 'docs/notes.md')
    const replies = ws.since(wsCursor).receivedFrames('file.read:result').filter((f) => f.payload?.path === 'docs/notes.md')
    ev.assert('B: 失效重读 file.read 请求恰一次且带 ifNoneMatch（E5 etag 语义）', reads.length === 1 && typeof reads[0]?.payload?.ifNoneMatch === 'string' && reads[0].payload.ifNoneMatch.length > 0, {
      channel: 'B', expected: '1 次且 ifNoneMatch 非空', actual: `${reads.length} 次（ifNoneMatch=${reads[0]?.payload?.ifNoneMatch ?? '无'}）`,
    })
    ev.assert('B: 回执全量内容 + 新 etag（notModified 非真）', replies.length === 1 && replies[0].payload.notModified !== true && typeof replies[0].payload.etag === 'string' && replies[0].payload.etag.length > 0, {
      channel: 'B', expected: 'notModified 缺省 + etag 在场', actual: `notModified=${String(replies[0]?.payload?.notModified)} etag=${String(replies[0]?.payload?.etag)}`,
    })
    ev.step({ step: 'p1.ws-counts', channel: 'B', exitCode: 0, stats: { reads: reads.length, replies: replies.length, total: ws.cursor() - wsCursor } })
    await ws.stop()

    // C：磁盘对照
    const onDisk = fs.readFileSync(path.join(repo.cwd, 'docs/notes.md'), 'utf8')
    ev.assert('C: 磁盘文件含新标记行（重读内容 = 磁盘真值）', onDisk.includes(marker), { channel: 'C', expected: marker, actual: `len=${onDisk.length}` })
  } finally {
    repo.cleanup()
  }
  log('p1: 全部断言通过')
  return { uncovered, gotchas }
}
