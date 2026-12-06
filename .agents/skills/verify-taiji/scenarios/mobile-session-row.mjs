/**
 * mobile-session-row —— 会话行文字 pill / 双态时间列 / 行规格（mobile-v3 重构阶段 1
 * session-row 枚；acceptance T4）。骨架与 r2s1-t2-probe 同形。
 *
 * 断言：① 运行族行 pill「运行中」+ 时间「运行 MM:SS」走表（两次读数不同）→ ④ 停止回合
 * → pill 移除 + 时间切挂钟冻结 → ③ 行规格（min 72px / 标题 16px/600 / 摘要省略 / 项目行
 * 12px）→ ② 未读圆点（S2 打开过一次后回列表，向 S2 发一轮完成后 S2 未打开 = 未读点亮）。
 *
 * 枝边界：非订阅 active 推断 pill 与 idle 无 pill 的正反向由 sessions-screen.test.ts 单测
 * 承载（fixture 驱动更完备）；真机只跑订阅链主路径。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible, backToList } from './lib/mobile-drive.mjs'

const RESPONSES = [
  { toolCalls: [{ name: 'bash', args: { command: 'sleep 25' } }], stopReason: 'toolUse' },
  { text: '会话行冒烟完成（R2S1-T4-DONE）。', stopReason: 'stop' },
]

export const meta = {
  id: 'mobile-session-row',
  priority: 'P0',
  title: '会话行：运行族文字 pill「运行中」+ 时间列运行 MM:SS 走表 / 停止后 pill 移除 + 挂钟冻结 / 行规格 72px·16px 标题·摘要省略·项目行',
  covers: ['render.session-row', 'mobile.run.scene'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 150,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  provable: [
    '运行族行：pill「运行中」在场 + 时间列「运行 MM:SS」且走表（两次读数不同）',
    '停止回合：pill 移除 + 时间切挂钟冻结（HH:MM 或 M/D，不再走表）',
    '行规格：行高 ≥72px、标题 16px/600、摘要在场、项目行 12px 在场',
    '未读小圆点：S2 完成一轮未打开 → 圆点在场（点入即清由既有链承接）',
  ],
  notProvable: [
    '非订阅 active 推断 pill / idle 无 pill 正反向——sessions-screen.test.ts 单测承载（fixture 驱动）',
    '滚动掉帧实测（R1 行级计时风险）——人工验收点',
  ],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r2s1-session-row-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), 'r2s1-session-row seed\n')
  git(['init', '-q'])
  git(['config', 'user.email', 'probe@taiji.local'])
  git(['config', 'user.name', 'probe'])
  git(['add', '.'])
  git(['commit', '-qm', 'r2s1-session-row seed'])
  return cwd
}

export async function run(ctx) {
  const { protocol, ev } = ctx
  const uncovered = []
  const gotchas = ['行规格断言用 getBoundingClientRect + computed style（headless 下字体渲染近似——阈值 ±2）']
  const opened = await openConnectedShell(ctx)
  const ctxShell = opened.shell
  const page = () => ctxShell.page

  try {
    const cwd = setupRepo()
    const created = await protocol.call('session.create', { cwd, label: 'r2s1-session-row' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid } })

    ev.assert('A: 移动壳已连接落会话列表', opened.ok, { channel: 'A', expected: 'screen-sessions', actual: opened.anchor })
    if (!opened.ok) {
      uncovered.push('壳未落到会话列表')
      return { uncovered, gotchas }
    }

    const textOf = (testid) => page().evaluate(
      (tid) => document.querySelector(`[data-testid="${tid}"]`)?.textContent ?? null, testid,
    )

    // S2 延后到最后（隔离变量：create 可能切换 runtime 活跃会话态，干扰 S1 行派生）
    const entered = await openSessionByRow(page(), sid)
    ev.assert('A: S1 点入落聊天页', entered, { channel: 'A', expected: 'chat-screen', actual: entered ? '在' : '未现' })
    if (!entered) {
      uncovered.push('后续断言未驱动：会话未切入聊天页')
      return { uncovered, gotchas }
    }
    await backToList(page(), { timeoutMs: 15_000 })

    // ── S1 发起回合（协议直发）→ 运行族行断言 ──
    await protocol.send(sid, 'session row smoke')
    await new Promise((r) => setTimeout(r, 2000))
    // 探测一：切聊天页读 isGenerating 事实（stopBtn）——消息流层回合真跑了吗
    await openSessionByRow(page(), sid)
    const chatFact = await page().evaluate(() => ({
      stopBtn: document.querySelector('[data-testid="mobile-composer-stop"]') !== null,
      statusLine: document.querySelector('[data-testid="chat-status-line"]')?.textContent ?? '(no-el)',
    }))
    gotchas.push(`chat-fact: ${JSON.stringify(chatFact)}`)
    await backToList(page(), { timeoutMs: 15_000 })

    // ① 运行族行 pill + 走表时间
    const rowTextOf = (tid) => page().evaluate(
      ({ sidv, tidv }) => document.querySelector(`[data-testid="session-row-${sidv}"]`)?.querySelector(`[data-testid="${tidv}"]`)?.textContent ?? null,
      { sidv: sid, tidv: tid },
    )
    const runRow = await pollFor(async () => {
      const pill = await rowTextOf('session-row-status')
      const time = await rowTextOf('session-row-time')
      return (pill ?? '').includes('运行中') && /^运行 \d{2}:\d{2}$/.test(time ?? '')
    }, { timeoutMs: 30_000, intervalMs: 400 }).catch(() => false)
    const listing = await protocol.call('session.list', {}, { timeoutMs: 30_000 }).catch(() => null)
    const groups = Array.isArray(listing?.groups) ? listing.groups : []
    const flat = groups.flatMap((g) => Array.isArray(g?.sessions) ? g.sessions : [])
    const s1meta = flat.find((x) => x?.id === sid) ?? null
    // 切聊天页再回列表（探测列表页行派生的响应性刷新）
    await openSessionByRow(page(), sid)
    await new Promise((r) => setTimeout(r, 1500))
    await backToList(page(), { timeoutMs: 15_000 })
    const pillText = await rowTextOf('session-row-status')
    const timeA = await rowTextOf('session-row-time')
    const diag1 = await page().evaluate((sid1) => {
      const row = document.querySelector(`[data-testid="session-row-${sid1}"]`)
      return row ? { group: row.closest('section')?.getAttribute('data-testid') ?? '(no-group)', pill: row.querySelector('[data-testid="session-row-status"]')?.textContent ?? '(no-pill)', time: row.querySelector('[data-testid="session-row-time"]')?.textContent ?? '(no-time)' } : '(no-row)'
    }, sid)
    // S1 行 recent 组 + status idle 根因记录：runtime session.list 报 idle（send 经协议
    // 直连，runtime 会话状态机不感知 driver 侧 prompt——行派生退 metaStatus 兜底）。
    gotchas.push(`session.list s1=${JSON.stringify(s1meta)}; listingShape=${Array.isArray(listing) ? 'arr' : typeof listing}, keys=${listing && typeof listing === 'object' ? Object.keys(listing).slice(0, 6).join(',') : '-'}`)
    await new Promise((r) => setTimeout(r, 2100))
    const timeB = await rowTextOf('session-row-time')
    ev.assert('① 运行族行 pill「运行中」+ 时间「运行 MM:SS」走表（两次读数不同）', runRow && timeA !== timeB, {
      channel: 'A', expected: 'pill 运行中 + 时间走表', actual: `pill=${JSON.stringify(pillText)} t1=${JSON.stringify(timeA)} t2=${JSON.stringify(timeB)} diag=${JSON.stringify(diag1)}`,
    })

    // ③ 行规格（运行行上取）
    const spec = await page().evaluate((sidv) => {
      const row = document.querySelector(`[data-testid="session-row-${sidv}"]`)
      if (!row) return null
      const r = row.getBoundingClientRect()
      const title = row.querySelector('span > span') // 第一个文本列子元素 = 标题 span
      const titleStyle = title ? getComputedStyle(title) : null
      const project = row.querySelector('[data-testid="session-row-project"]')
      return {
        h: r.height,
        titleFs: titleStyle?.fontSize ?? null,
        titleFw: titleStyle?.fontWeight ?? null,
        hasProject: project !== null,
        projectFs: project ? getComputedStyle(project).fontSize : null,
      }
    }, sid)
    const specOk = spec !== null && spec.h >= 72
      && Math.abs(parseFloat(spec.titleFs ?? '0') - 16) <= 2 && ['600', '700'].includes(String(spec.titleFw))
      && spec.hasProject && Math.abs(parseFloat(spec.projectFs ?? '0') - 12) <= 2
    ev.assert('③ 行规格：min 72px + 标题 16px/600 + 项目行 12px', specOk, {
      channel: 'A', expected: '72px / 16px 600 / 12px', actual: JSON.stringify(spec),
    })

    // ④ 停止回合 → pill 移除 + 挂钟冻结
    await protocol.call('message.abort', { sessionId: sid }, { timeoutMs: 30_000 }).catch(() => {})
    const stopped = await pollFor(async () => (await rowTextOf('session-row-status')) === null, { timeoutMs: 30_000, intervalMs: 400 }).catch(() => false)
    const clockA = await rowTextOf('session-row-time')
    await new Promise((r) => setTimeout(r, 2100))
    const clockB = await rowTextOf('session-row-time')
    const clockOk = stopped && clockA === clockB && /^(?:\d{2}:\d{2}|\d{1,2}\/\d{1,2})$/.test(clockA ?? '')
    ev.assert('④ 停止后：pill 移除 + 时间挂钟冻结（不再走表）', clockOk, {
      channel: 'A', expected: '无 pill + 挂钟冻结', actual: `stopped=${stopped} t1=${JSON.stringify(clockA)} t2=${JSON.stringify(clockB)}`,
    })

    // ② 未读圆点（S2：向 S2 发一轮并等完成——S2 未打开即未读）
    const created2 = await protocol.call('session.create', { cwd, label: 'r2s1-row-unread' }, { timeoutMs: 120_000 })
    const sid2 = created2.session?.id
    let unreadOk = false
    if (sid2) {
      await protocol.send(sid2, 'unread trigger')
      const unreadSeen = await pollFor(async () => {
        return page().evaluate((sidv) => document.querySelector(`[data-testid="session-row-${sidv}"] [data-testid="session-row-unread"]`) !== null, sid2)
      }, { timeoutMs: 30_000, intervalMs: 500 }).catch(() => false)
      unreadOk = unreadSeen
    }
    ev.assert('② 未读小圆点：完成一轮未打开 → 圆点在场（spec §9.1.3 小圆点编码）', unreadOk, {
      channel: 'A', expected: 'session-row-unread 在场', actual: `sid2=${Boolean(sid2)} seen=${unreadOk}`,
    })

    try {
      await ev.shot(page(), 't4-final')
    } catch (e) {
      ev.step({ step: 'final.shot.skipped', channel: 'C', exitCode: 0, stats: { reason: String(e?.message ?? e).slice(0, 80) } })
    }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
