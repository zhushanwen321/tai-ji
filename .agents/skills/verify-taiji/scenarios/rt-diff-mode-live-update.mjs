/**
 * rt-diff-mode-live-update —— realtime-file-refresh P2（preview 枝）：打开中的 diff 模式 tab
 * 外部修改后 diff hunk 更新。
 *
 * 场景（acceptance.md P2）：有 git 改动的文件以 diff 模式打开（gitOverlay 判定默认 diff）→
 * 外部追加一行 → `detail-content` 内 DiffView 的 hunk 含新行，viewMode 仍 diff。
 *
 * 通道三角：A = DetailPane DOM（detail-diff 在场 + 新行文本）；B = file:changed 帧 + WS 帧计数
 * （renderer 发出的 git.diff 请求恰一次重读）；C = 临时仓库 git diff 对照。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { makeTempRepo, createSession, openFileTab, expandDir, openPreviewByTreeClick, watchWsFrames, waitFileChanged, writeFile } from './lib/rt-lib.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim()
}

export const meta = {
  id: 'rt-diff-mode-live-update',
  priority: 'P1',
  title: 'realtime-file-refresh P2：diff 模式 tab 外部修改后 diff hunk 更新',
  covers: ['workspace.drawer', 'workspace.filetree', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 300,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    '外部追加一行后 detail-diff 的 hunk 含该新行（A/C 对照）',
    'viewMode 仍 diff（detail-diff 在场）、tab 身份不变（A）',
    '失效重读 git.diff 请求恰一次（B；diff 模式无 etag——design 显式不做表）',
  ],
  notProvable: ['二进制 diff 的 binary 占位刷新（design 显式不做表残余边界，占位维持）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const base = ['const a = 1\n', 'const b = 2\n', 'const c = 3\n'].join('')
  const repo = makeTempRepo('rt-p2', { files: { 'README.md': '# rt\n', 'src/index.ts': base } })
  const uncovered = []
  const gotchas = []
  try {
    // 会话创建前先制造未暂存改动：loadTree 的 git.status 会把它带进 overlay → 点击文件默认 diff 模式
    writeFile(repo.cwd, 'src/index.ts', `${base}const d = 4\n`)
    git(repo.cwd, ['add', '-A'])
    git(repo.cwd, ['-c', 'user.name=rt-verify', '-c', 'user.email=rt-verify@local', 'commit', '-qm', 'init'])
    writeFile(repo.cwd, 'src/index.ts', `${base}const d = 4\nconst e = 55555\n`)

    const protocol = ctx.protocol
    const label = `rt-p2-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    ev.step({ step: 'p2.session', channel: 'B', exitCode: 0, stats: { sid } })

    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-src', { timeoutMs: 30_000 })
    await expandDir(ui, 'src', 'file-tree-file-src/index.ts')
    // 有改动的文件 → startLoad 按 gitOverlay 判定默认 diff
    await openPreviewByTreeClick(ui, 'src/index.ts', 'detail-content')
    await ui.expectVisible('testid=detail-diff', { timeoutMs: 30_000 })
    await ui.expectText('testid=detail-content', 'const e = 55555', { timeoutMs: 10_000 })
    const tabPathBefore = await ui.attr('testid=detail-tab', 'data-path')
    await ev.shot(page, 'p2-before')

    const ws = await watchWsFrames(page)
    const wsCursor = ws.cursor()
    const evtCursor = protocol.events.length

    // 外部进程再追加一行
    const marker = 'const f = 666666'
    writeFile(repo.cwd, 'src/index.ts', `${base}const d = 4\nconst e = 55555\n${marker}\n`)
    ev.step({ step: 'p2.external-write', channel: 'C', exitCode: 0, stats: { onDisk: fs.readFileSync(path.join(repo.cwd, 'src/index.ts'), 'utf8').includes(marker) } })

    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'src/index.ts'), evtCursor)

    // A：diff hunk 更新（新行进 patch）且仍 diff 模式
    await ui.expectText('testid=detail-content', marker, { timeoutMs: 30_000 })
    ev.assert('A: detail-diff 的 patch 含外部新增行', true, { channel: 'A', expected: marker, actual: '可见' })
    ev.assert('A: viewMode 仍 diff（detail-diff 在场）', (await page.locator('[data-testid="detail-diff"]').count()) === 1, {
      channel: 'A', expected: '1', actual: String(await page.locator('[data-testid="detail-diff"]').count()),
    })
    const tabPathAfter = await ui.attr('testid=detail-tab', 'data-path')
    ev.assert('A: tab 身份不变', tabPathAfter === tabPathBefore, { channel: 'A', expected: tabPathBefore, actual: tabPathAfter })
    await ev.shot(page, 'p2-after')

    // B：失效重读走 git.diff 恰一次（diff 模式无 etag——design 显式不做表）
    const diffs = ws.since(wsCursor).sentFrames('git.diff').filter((f) => f.payload?.path === 'src/index.ts')
    ev.assert('B: 失效重读 git.diff 请求恰一次', diffs.length === 1, { channel: 'B', expected: '1', actual: String(diffs.length) })
    const reads = ws.since(wsCursor).sentFrames('file.read').filter((f) => f.payload?.path === 'src/index.ts')
    ev.assert('B: diff 重读不发 file.read（读链按 viewMode 分流）', reads.length === 0, { channel: 'B', expected: '0', actual: String(reads.length) })
    ev.step({ step: 'p2.ws-counts', channel: 'B', exitCode: 0, stats: { diffs: diffs.length, reads: reads.length } })
    await ws.stop()

    // C：git diff 对照（新行在 +diff 中）
    const diskDiff = git(repo.cwd, ['diff', '--', 'src/index.ts'])
    ev.assert('C: git diff 含外部新增行（与 UI patch 同源）', diskDiff.includes(marker), { channel: 'C', expected: marker, actual: `diff lines=${diskDiff.split('\n').length}` })
  } finally {
    repo.cleanup()
  }
  log('p2: 全部断言通过')
  return { uncovered, gotchas }
}
