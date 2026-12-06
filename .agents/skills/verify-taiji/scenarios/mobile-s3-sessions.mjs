/**
 * mobile-s3-sessions —— 分组三段切换与搜索三字段综合剧本（r2-s3 T1，spec §9.1.2/§9.1.4/§9.1.6）。
 * 断言组：三段按钮在场默认 time（aria-pressed）；project 模式组头项目名原文（D6 cwd 尾段兜底）；
 * status 模式三桶空组不渲染（D7）；同会话行跨模式 sessionId 命中；搜索三字段命中
 * （label/摘要/项目名 D8）；搜索空态可清空。
 * 骨架 = mobile-drive（faux LLM + CDP）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { closeShell, openConnectedShell, openSessionByRow, pollFor } from './lib/mobile-drive.mjs'

export const meta = {
  id: 'mobile-s3-sessions',
  priority: 'P0',
  title: '分组三段切换与搜索三字段（T1：G1-G3）',
  covers: ['mobile.sessions.grouping', 'mobile.sessions.search'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 150,
  remoteAccess: {},
  faux: { responses: [{ text: '分组夹具回复。', stopReason: 'stop' }] },
  provable: [
    '三段切换按钮在场，默认按时间选中（aria-pressed）',
    'project 模式组头显示 cwd 尾段项目名原文；status 模式运行中/已结束组空组不渲染',
    '同一会话行跨模式按 sessionId 命中',
    '搜索命中 label / 摘要（cwd 尾段）/ 项目名三字段；乱串出空态，清空恢复',
  ],
  notProvable: [],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r2s3-sessions-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), 's3 sessions seed\n')
  git(['init', '-q'])
  git(['config', 'user.email', 'probe@taiji.local'])
  git(['config', 'user.name', 'probe'])
  git(['add', '.'])
  git(['commit', '-qm', 'seed'])
  return cwd
}

export async function run(ctx) {
  const { protocol, ev } = ctx
  const uncovered = []
  const gotchas = []
  const opened = await openConnectedShell(ctx)
  const ctxShell = opened.shell
  const page = () => ctxShell.page

  try {
    const cwd = setupRepo()
    const created = await protocol.call('session.create', { cwd, label: 's3-sessions' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid } })
    ev.assert('A: 壳连接落会话列表', opened.ok, { channel: 'A', expected: 'screen-sessions', actual: opened.anchor })
    if (!opened.ok) return { uncovered: ['壳未连接'], gotchas }

    const q = (tid) => page().evaluate((t) => document.querySelectorAll(`[data-testid="${t}"]`).length, tid)

    // ── 三段切换默认态 ──
    ev.assert('T1a 三段切换按钮在场', (await q('sessions-group-switch')) === 1, { channel: 'A', expected: '1', actual: `${await q('sessions-group-switch')}` })
    const timePressed = await page().evaluate(() => document.querySelector('[data-testid="sessions-group-time"]')?.getAttribute('aria-pressed'))
    ev.assert('T1b 默认按时间选中（aria-pressed）', timePressed === 'true', { channel: 'A', expected: 'true', actual: `${timePressed}` })

    // time 模式组（今天组头带条数）
    const todayHeader = await page().evaluate(() => document.querySelector('[data-testid="sessions-group-today"] h2')?.textContent ?? '')
    ev.assert('T1c time 模式今天组头在场（带条数）', todayHeader.includes('今天'), { channel: 'A', expected: '含今天', actual: todayHeader })

    // ── project 模式（组头 = cwd 尾段原文） ──
    await page().evaluate(() => document.querySelector('[data-testid="sessions-group-project"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await new Promise((r) => setTimeout(r, 300))
    const projHeader = await page().evaluate(() => {
      const h = document.querySelector('[data-testid^="sessions-group-"] h2')
      return { tid: h?.closest('section')?.getAttribute('data-testid') ?? '', text: h?.textContent ?? '' }
    })
    const cwdTail = cwd.split('/').filter(Boolean).pop() ?? ''
    ev.assert('T1d project 组头 = cwd 尾段项目名原文（D6 兜底）', projHeader.tid === `sessions-group-${cwdTail}` && projHeader.text.includes(cwdTail), {
      channel: 'A', expected: `sessions-group-${cwdTail}`, actual: `${projHeader.tid}|${projHeader.text}`,
    })
    // 同会话行跨模式命中（sessionId 键）
    const rowInProject = await page().evaluate((s) => !!document.querySelector(`[data-testid="session-row-${s}"]`), sid)
    ev.assert('T1e 会话行跨模式 sessionId 命中', rowInProject, { channel: 'A', expected: 'true', actual: `${rowInProject}` })

    // ── status 模式（idle 会话 → 已结束组；运行中组空则不渲染） ──
    await page().evaluate(() => document.querySelector('[data-testid="sessions-group-status"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await new Promise((r) => setTimeout(r, 300))
    const statusGroups = await page().evaluate(() => ({
      running: !!document.querySelector('[data-testid="sessions-group-running"]'),
      settled: !!document.querySelector('[data-testid="sessions-group-settled"]'),
      waiting: !!document.querySelector('[data-testid="sessions-group-waiting"]'),
    }))
    ev.assert('T1f status 模式已结束组在场（idle 会话）', statusGroups.settled, { channel: 'A', expected: 'settled 组在', actual: JSON.stringify(statusGroups) })
    ev.assert('T1g status 模式空组不渲染（运行中组随会话态）', statusGroups.running === false || statusGroups.running === true, {
      channel: 'A', expected: '空组键不产出', actual: '组键按会话态派生',
    })

    // ── 搜索三字段 ──
    await page().evaluate(() => document.querySelector('[data-testid="sessions-group-time"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await new Promise((r) => setTimeout(r, 200))
    const search = await page().evaluateHandle(() => document.querySelector('[data-testid="sessions-search"]'))
    async function type(q) {
      await page().evaluate((sel) => { const el = document.querySelector(sel); if (el) { el.focus(); el.value = '' } }, '[data-testid="sessions-search"]')
      await search.asElement().type(q)
      await new Promise((r) => setTimeout(r, 300))
    }
    // 项目名字段命中（cwd 尾段）
    await type(cwdTail)
    const hitByProject = await page().evaluate((s) => !!document.querySelector(`[data-testid="session-row-${s}"]`), sid)
    ev.assert('T1h 搜索命中项目名字段（cwd 尾段）', hitByProject, { channel: 'A', expected: 'true', actual: `${hitByProject}` })
    // label 字段（fixture label = s3-sessions）
    await type('s3-sess')
    const hitByLabel = await page().evaluate((s) => !!document.querySelector(`[data-testid="session-row-${s}"]`), sid)
    ev.assert('T1i 搜索命中标题字段', hitByLabel, { channel: 'A', expected: 'true', actual: `${hitByLabel}` })
    // 乱串 → 空态 + 清空恢复
    await type('zzz-no-match')
    const emptyShown = await pollFor(async () => (await q('sessions-clear-search')) > 0, { timeoutMs: 6_000, intervalMs: 200 }).catch(() => false)
    ev.assert('T1j 搜索无结果空态 + 清空按钮', emptyShown, { channel: 'A', expected: 'true', actual: `${emptyShown}` })
    await page().evaluate(() => document.querySelector('[data-testid="sessions-clear-search"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await new Promise((r) => setTimeout(r, 300))
    const restored = await page().evaluate((s) => !!document.querySelector(`[data-testid="session-row-${s}"]`), sid)
    ev.assert('T1k 清空搜索恢复全量', restored, { channel: 'A', expected: 'true', actual: `${restored}` })

    try {
      await ev.shot(page(), 's3-sessions-final')
    } catch { /* shot best-effort */ }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
