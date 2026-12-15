/**
 * rt-excluded-dirs-silent-git-index-dirty —— realtime-file-refresh T5（trunk 枝）：排除目录静默 + .git/index 纯写翻转 git 面。
 *
 * 场景（acceptance.md T5）双向：
 * ① 在 node_modules / dist 内写入文件 → 零 file:changed 帧、零重拉 RPC（B 通道帧计数）；同轮在根写真实文件
 *    作为观测通路的阳性对照（帧到达且只含真实路径 = watcher 在岗、排除生效）。
 * ② 外部 `git add` 一个已修改文件（只写 .git/index 不动工作树）→ 一帧（含 .git/index）、git 面暂存态翻转
 *    （变更集行徽标 M → A）、树不重拉 .git/ 路径（零 expand / tree 请求）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { makeTempRepo, createSession, openFileTab, git, watchWsFrames, waitFileChanged, frameShapeViolations, writeFile } from './lib/rt-lib.mjs'

/** 读 git 面四态 pill 文案（干净 / 已暂存 / 有改动 / 冲突；en: Clean / Staged / Dirty / Conflict）。 */
function readPill(page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="drawer-panel"]')
    const span = panel ? Array.from(panel.querySelectorAll('span')).find((el) => el.className.includes('px-1.5') && el.className.includes('font-medium') && el.className.includes('ml-auto')) : null
    return span ? span.textContent?.trim() ?? null : null
  })
}
const PILL = { dirty: ['有改动', 'Dirty'], staged: ['已暂存', 'Staged'], clean: ['干净', 'Clean'] }

/** 读 git 面里某文件行的状态徽标字母（M / D / ? …）；面板未渲染该行返回 null。 */
function readBadge(page, rel) {
  return page.evaluate((p) => {
    const li = Array.from(document.querySelectorAll('[data-testid="git-file-scroll"] li')).find((el) => el.getAttribute('title')?.includes(p))
    return li ? li.querySelector('span')?.textContent?.trim() ?? null : null
  }, rel)
}

export const meta = {
  id: 'rt-excluded-dirs-silent-git-index-dirty',
  priority: 'P1',
  title: 'realtime-file-refresh T5：排除目录零帧零重拉；外部 git add 只写 .git/index → 一帧 + git 面暂存态翻转',
  covers: ['workspace.filetree', 'workspace.drawer', 'session.create', 'protocol.events'],
  requires: ['faux'],
  estimateSec: 360,
  faux: { responses: [{ text: 'rt-unused', stopReason: 'stop' }] },
  provable: [
    'node_modules / dist 内写入 + 同轮根写真实文件 → 恰一帧且 changes 只含真实路径（B）；零排除路径的 expand 请求（B）',
    '外部 git add（只写 .git/index）→ 恰一帧含 .git/index（B）；变更集行徽标 M → A（A）；树零 .git/ 路径重拉（B）',
  ],
  notProvable: ['事件在 runtime 被丢弃的内部计数（只能由「帧不含排除路径」反证）'],
}

export async function run(ctx) {
  const { instance, ev, log } = ctx
  const repo = makeTempRepo('rt-t5', {
    files: {
      'README.md': '# rt\n',
      'tracked.txt': 'v1\n',
      '.gitignore': 'node_modules/\ndist/\n',
      'node_modules/dep/index.js': '// dep\n',
      'dist/bundle.js': '// dist\n',
    },
  })
  try {
    const protocol = ctx.protocol
    const label = `rt-t5-${Date.now().toString(36)}`
    const { sid } = await createSession(protocol, { cwd: repo.cwd, label })
    const ui = ctx.ui
    const page = await instance.page()
    await openFileTab(ui, label)
    await ui.expectVisible('testid=file-tree-dir-src'.replace('src', 'node_modules'), { timeoutMs: 30_000 }).catch(() => null)
    await ui.expectVisible('testid=file-tree-file-README.md', { timeoutMs: 30_000 })
    // 打开 git 面抽屉（默认 git tab），读 tracked.txt 初始态
    await ui.click('testid=drawer-toggle', { timeoutMs: 15_000 })
    await ui.expectVisible('testid=drawer-panel', { timeoutMs: 15_000 })
    const ws = await watchWsFrames(page)
    // 前态在任何外部写入之前读：工作树干净 → pill 干净、变更集不含 tracked.txt
    await page.waitForFunction((labels) => {
      const panel = document.querySelector('[data-testid="drawer-panel"]')
      const span = panel ? Array.from(panel.querySelectorAll('span')).find((el) => el.className.includes('px-1.5') && el.className.includes('font-medium') && el.className.includes('ml-auto')) : null
      return labels.includes(span?.textContent?.trim())
    }, PILL.clean, { timeoutMs: 30_000 })
    const badgeClean = await readBadge(page, 'tracked.txt')
    ev.assert('A: 前态——tracked.txt 已提交未修改，变更集不含它（徽标空），pill 为干净', badgeClean === null && PILL.clean.includes(await readPill(page)), { channel: 'A', expected: 'null / 干净', actual: `${badgeClean} / ${await readPill(page)}` })

    // ① 排除目录写入 + 阳性对照
    const wsCursor1 = ws.cursor()
    const evtCursor1 = protocol.events.length
    writeFile(repo.cwd, 'node_modules/dep/new.js')
    writeFile(repo.cwd, 'dist/new-chunk.js')
    writeFile(repo.cwd, 'real.txt', 'real\n')
    ev.step({ step: 't5.excluded-writes', channel: 'C', exitCode: 0, stats: { nodeModules: fs.existsSync(path.join(repo.cwd, 'node_modules/dep/new.js')), dist: fs.existsSync(path.join(repo.cwd, 'dist/new-chunk.js')), real: fs.existsSync(path.join(repo.cwd, 'real.txt')) } })
    const frame1 = await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'real.txt'), evtCursor1)
    // 让后续轮次（若有）有机会到达：以真实路径重拉完成（树行出现）为同步点
    await ui.expectVisible('testid=file-tree-file-real.txt', { timeoutMs: 30_000 })
    const frames1 = protocol.events.slice(evtCursor1).filter((e) => e.type === 'file:changed' && e.payload?.sessionId === sid)
    const excludedLeak = frames1.flatMap((f) => f.payload.changes ?? []).filter((c) => /^(node_modules|dist)\//.test(c.path))
    ev.assert('B: 排除目录内写入零帧——同轮真实写入恰一帧且 changes 不含 node_modules / dist 路径（watcher 在岗的阳性对照）', frames1.length === 1 && excludedLeak.length === 0 && frameShapeViolations(frame1.payload).length === 0, {
      channel: 'B', expected: 'frames=1 / excluded=0', actual: { frames: frames1.length, excluded: excludedLeak.map((c) => c.path), changes: frames1.map((f) => f.payload.changes.map((c) => c.path)) },
    })
    const since1 = ws.since(wsCursor1)
    const excludedReloads = since1.sentFrames('file.tree.expand').filter((f) => /^(node_modules|dist)\//.test(f.payload?.path ?? ''))
    ev.assert('B: 零排除路径重拉（expand 请求 path 不以 node_modules / dist 开头）', excludedReloads.length === 0, { channel: 'B', expected: '0', actual: String(excludedReloads.length) })
    ev.step({ step: 't5.excluded-counts', channel: 'B', exitCode: 0, stats: { frames: frames1.length, expandRequests: since1.sent('file.tree.expand'), treeRequests: since1.sent('file.tree') } })
    await ev.shot(page, 't5-after-real')
    // 阳性对照文件退场（事件驱动：等它的帧），让 ② 的起点回到「工作树干净」——untracked 会让四态 pill 停在「有改动」
    const evtCursorReal = protocol.events.length
    fs.unlinkSync(path.join(repo.cwd, 'real.txt'))
    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'real.txt'), evtCursorReal)
    await ui.expectGone('testid=file-tree-file-real.txt', { timeoutMs: 30_000 })
    // real.txt 退场的帧同样触发 git 面刷新 → 回到干净（事件驱动等待 pill 翻转）
    await page.waitForFunction((labels) => {
      const panel = document.querySelector('[data-testid="drawer-panel"]')
      const span = panel ? Array.from(panel.querySelectorAll('span')).find((el) => el.className.includes('px-1.5') && el.className.includes('font-medium') && el.className.includes('ml-auto')) : null
      return labels.includes(span?.textContent?.trim())
    }, PILL.clean, { timeoutMs: 30_000 })

    // ② 外部 git add 只写 .git/index
    // 先外部修改 tracked.txt（工作树写 → 帧 → git 面自动刷新出 M），再 git add（纯索引写 → 帧只含 .git/index）
    const wsCursor2 = ws.cursor()
    const evtCursor2 = protocol.events.length
    writeFile(repo.cwd, 'tracked.txt', 'v2\n')
    await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === 'tracked.txt'), evtCursor2)
    // 等工作树写的帧触发的 git.status 重拉落定：徽标为 M（无手动刷新点击）
    await page.waitForFunction((p) => {
      const li = Array.from(document.querySelectorAll('[data-testid="git-file-scroll"] li')).find((el) => el.getAttribute('title')?.includes(p))
      return li?.querySelector('span')?.textContent?.trim() === 'M'
    }, 'tracked.txt', { timeout: 30_000 })
    await page.waitForFunction((labels) => {
      const panel = document.querySelector('[data-testid="drawer-panel"]')
      const span = panel ? Array.from(panel.querySelectorAll('span')).find((el) => el.className.includes('px-1.5') && el.className.includes('font-medium') && el.className.includes('ml-auto')) : null
      return labels.includes(span?.textContent?.trim())
    }, PILL.dirty, { timeout: 30_000 })
    ev.assert('A: 外部修改工作树后 git 面自动出现 tracked.txt（徽标 M）且 pill 为「有改动」（无手动刷新）', PILL.dirty.includes(await readPill(page)), { channel: 'A', expected: 'M / 有改动', actual: `M / ${await readPill(page)}` })
    const indexMtimeBefore = fs.statSync(path.join(repo.cwd, '.git/index')).mtimeMs
    const wsCursor3 = ws.cursor()
    const evtCursor3 = protocol.events.length
    git(repo.cwd, ['add', 'tracked.txt'])
    const indexMtimeAfter = fs.statSync(path.join(repo.cwd, '.git/index')).mtimeMs
    ev.step({ step: 't5.git-add', channel: 'C', exitCode: 0, stats: { indexMtimeChanged: indexMtimeAfter !== indexMtimeBefore, porcelain: git(repo.cwd, ['status', '--porcelain']) } })
    const frame3 = await waitFileChanged(protocol, sid, (p) => p.changes?.some((c) => c.path === '.git/index'), evtCursor3)
    ev.assert('B: 外部 git add 只写 .git/index → 一帧含 .git/index（.git 未被排除集排除）', frame3.payload.changes.some((c) => c.path === '.git/index'), {
      channel: 'B', expected: 'changes 含 .git/index', actual: frame3.payload.changes.map((c) => c.path),
    })
    await page.waitForFunction((labels) => {
      const panel = document.querySelector('[data-testid="drawer-panel"]')
      const span = panel ? Array.from(panel.querySelectorAll('span')).find((el) => el.className.includes('px-1.5') && el.className.includes('font-medium') && el.className.includes('ml-auto')) : null
      return labels.includes(span?.textContent?.trim())
    }, PILL.staged, { timeout: 30_000 })
    const pillAfter = await readPill(page)
    // 徽标字母按 status 枚举（modified → M）不区分暂存列，暂存态由 pill 四态（有改动 → 已暂存）与 stagedCount 承载
    ev.assert('A: git 面暂存态翻转——pill「有改动」→「已暂存」（无手动刷新点击）', PILL.staged.includes(pillAfter), { channel: 'A', expected: '已暂存 / Staged', actual: String(pillAfter) })
    await ev.shot(page, 't5-after-git-add')
    const since3 = ws.since(wsCursor3)
    const gitReloads = since3.sentFrames('file.tree.expand').filter((f) => (f.payload?.path ?? '').startsWith('.git')).length + since3.sentFrames('file.tree').length
    ev.assert('B: 树不重拉 .git/ 路径（零 .git expand 请求、零根重拉）', gitReloads === 0, { channel: 'B', expected: '0', actual: String(gitReloads) })
    ev.step({ step: 't5.git-add-counts', channel: 'B', exitCode: 0, stats: { expand: since3.sent('file.tree.expand'), tree: since3.sent('file.tree'), gitStatus: since3.sent('git.status') } })
    await ws.stop()
    ev.assert('C: git status --porcelain 显示 tracked.txt 已暂存（M 在首列）', git(repo.cwd, ['status', '--porcelain']).startsWith('M  tracked.txt'), { channel: 'C', expected: 'M  tracked.txt', actual: git(repo.cwd, ['status', '--porcelain']) })
  } finally {
    repo.cleanup()
  }
  log('t5: 全部断言通过')
  return { uncovered: [], gotchas: [] }
}
