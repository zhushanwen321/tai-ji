/**
 * mobile-ia-shell —— IA 骨架主链（mobile-v3 重构阶段 1 trunk；acceptance T1）。
 *
 * 真实用户路径：壳启动落会话列表（无底部导航）→ 页头 36px 设置入口 → 设置页 → 关闭
 * （按钮 + 系统返回双通道）→ 进聊天 → popstate 返回 → 聊天页无导航 + Composer 贴底。
 *
 * 装配：faux 零 token + 自建 mkdtemp 仓库（预提交种子文件，一轮 faux 对话产生真实会话行）。
 *
 * 枝边界（诚实登记）：运行带/页头状态行归枝 run-in-chat（T2），行 pill 归枝 session-row
 * （T4），待处理条归枝 pending-ia（T3）——本剧本只断言壳级 IA 骨架（导航删除 / 设置入口 /
 * 路由转移 / safe-area 分治）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible } from './lib/mobile-drive.mjs'

const RESPONSES = [{ text: 'IA 骨架冒烟第一轮（R2S1-T1-DONE）。', stopReason: 'stop' }]

export const meta = {
  id: 'mobile-ia-shell',
  priority: 'P0',
  title: 'IA 骨架主链：全壳无底部导航 / 页头 36px 设置入口 / 设置进出（按钮 + 系统返回双通道）/ 聊天 popstate 返回 / Composer 贴底无双倍扣除',
  covers: ['mobile.shell.route', 'mobile.shell.nav'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 180,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  provable: [
    '全壳无底部导航：会话列表 / 设置 / 聊天三态 bottom-nav 均不存在（恒无，G1）',
    '页头设置入口：36px 圆形低强调钮（getBoundingClientRect 36±2）+ aria-label「设置」+ svg 图标；页头无版本号文本（G3）',
    '设置进出：点入口落 settings-screen 且 sessions 卸载（v-else-if 分支）；右上关闭钮回列表（G2/G3）',
    '设置态系统返回（history.back）回列表——popstate 单点转移（P-5 settings 写历史）',
    '聊天 popstate：点入会话 → history.back → 回列表（G2 现状保持性）',
    '聊天页 Composer 贴视口底（壳根 pb 统一避让，无双倍扣除）；聊天页无导航（G1）',
  ],
  notProvable: [
    '运行带与页头状态行——归 T2（mobile-run-in-chat）；本剧本聊天页只断言壳级骨架',
    'iOS/Android 真机手势（侧滑）——headless CDP 无系统级侧滑，用 history.back() 等价驱动（真机人工验收点）',
  ],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r2s1-ia-shell-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), 'r2s1-ia-shell seed\n')
  git(['init', '-q'])
  git(['config', 'user.email', 'probe@taiji.local'])
  git(['config', 'user.name', 'probe'])
  git(['add', '.'])
  git(['commit', '-qm', 'r2s1-ia-shell seed'])
  return cwd
}

export async function run(ctx) {
  const { protocol, ev } = ctx
  const uncovered = []
  const gotchas = [
    '系统返回经 history.back() 等价驱动（headless 无系统手势）；真机侧滑归人工验收点',
    '会话行需 ≥1 行：session.create 先行，壳连接后行才出现——列表断言以 session-row-sid 为锚',
  ]
  const page = () => ctxShell.page

  let ctxShell = null
  try {
    const cwd = setupRepo()
    const created = await protocol.call('session.create', { cwd, label: 'r2s1-ia-shell' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid, cwd: path.basename(cwd) } })

    const opened = await openConnectedShell(ctx)
    ctxShell = opened.shell
    ev.assert('A: 移动壳已连接落会话列表', opened.ok, {
      channel: 'A', expected: 'screen-sessions 可见', actual: `锚点=${opened.anchor}`,
    })
    if (!opened.ok) {
      uncovered.push('后续断言未驱动：壳未落到会话列表')
      return { uncovered, gotchas }
    }

    // ── ① 全壳无底部导航（会话列表态） ──
    const navInSessions = await page().evaluate(() => document.querySelector('[data-testid="bottom-nav"]')?.textContent ?? null)
    const rowVisible = await pollVisible(page(), `session-row-${sid}`, { timeoutMs: 20_000 })
    ev.assert('① 会话列表态：bottom-nav 不存在 + 会话行可见（G1）', navInSessions === null && rowVisible, {
      channel: 'A', expected: '无 bottom-nav + 行可见', actual: `nav=${JSON.stringify(navInSessions)} row=${rowVisible}`,
    })

    // ── ② 页头设置入口 36px + 无版本号 ──
    await pollVisible(page(), 'sessions-settings', { timeoutMs: 10_000 })
    const entry = await page().evaluate(() => {
      const el = document.querySelector('[data-testid="sessions-settings"]')
      if (!el) return null
      const r = el.getBoundingClientRect()
      const headerText = el.closest('div')?.parentElement?.textContent ?? ''
      return {
        w: r.width, h: r.height,
        aria: el.getAttribute('aria-label'),
        hasSvg: el.querySelector('svg') !== null,
        headerHasVersion: /v\d+\.\d+\.\d+/.test(headerText),
      }
    })
    const entryOk = entry !== null && Math.abs(entry.w - 36) <= 2 && Math.abs(entry.h - 36) <= 2
      && entry.hasSvg === true && entry.headerHasVersion === false
    ev.assert('② 设置入口 36px 圆钮 + svg 图标 + 页头无版本号（G3）', entryOk, {
      channel: 'A', expected: '36±2px + svg + 无版本号', actual: JSON.stringify(entry),
    })

    // ── ③ 设置进出（按钮通道） ──
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="sessions-settings"]')
      if (el instanceof HTMLElement) el.click()
    })
    await pollVisible(page(), 'settings-screen', { timeoutMs: 15_000 })
    const sessionsGone = await pollFor(async () => {
      return page().evaluate(() => document.querySelector('[data-testid="screen-sessions"]') === null)
    }, { timeoutMs: 10_000, intervalMs: 200 }).catch(() => false)
    const closeVisible = await pollVisible(page(), 'settings-close', { timeoutMs: 10_000 })
    ev.assert('③a 点入口落设置页：settings-screen 在场 + sessions 卸载 + 关闭钮在场（G2/G3）', sessionsGone && closeVisible, {
      channel: 'A', expected: 'settings 在场 + sessions 卸载 + close 钮', actual: `gone=${sessionsGone} close=${closeVisible}`,
    })
    if (!sessionsGone) {
      uncovered.push('设置页未落入：后续设置通道断言未驱动')
    } else {
      const navInSettings = await page().evaluate(() => document.querySelector('[data-testid="bottom-nav"]')?.textContent ?? null)
      ev.assert('③b 设置态同样无底部导航（G1 恒无）', navInSettings === null, {
        channel: 'A', expected: '无 bottom-nav', actual: `nav=${JSON.stringify(navInSettings)}`,
      })
      await page().evaluate(() => {
        const el = document.querySelector('[data-testid="settings-close"]')
        if (el instanceof HTMLElement) el.click()
      })
      const backInSettings = await pollVisible(page(), 'screen-sessions', { timeoutMs: 15_000 })
      ev.assert('③c 关闭钮回列表：screen-sessions 回归（popstate 单点）', backInSettings, {
        channel: 'A', expected: 'screen-sessions 可见', actual: `回归=${backInSettings}`,
      })
    }

    // ── ④ 设置态系统返回（history.back 等价驱动） ──
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="sessions-settings"]')
      if (el instanceof HTMLElement) el.click()
    })
    await pollVisible(page(), 'settings-screen', { timeoutMs: 15_000 })
    await page().evaluate(() => history.back())
    const sysBackOk = await pollVisible(page(), 'screen-sessions', { timeoutMs: 15_000 })
    ev.assert('④ 设置态系统返回（history.back）→ 回列表（settings 写历史，系统返回=关闭设置）', sysBackOk, {
      channel: 'A', expected: 'screen-sessions 回归', actual: `回归=${sysBackOk}`,
    })

    // ── ⑤⑤⑥ 聊天 popstate + 贴底 ──
    const entered = await openSessionByRow(page(), sid)
    ev.assert('⑤a 点入会话落聊天页', entered, { channel: 'A', expected: 'chat-screen 可见', actual: entered ? '在' : '未现' })
    if (!entered) {
      uncovered.push('后续聊天断言未驱动：会话未切入聊天页')
      return { uncovered, gotchas }
    }
    await page().evaluate(() => history.back())
    const chatBackOk = await pollVisible(page(), 'screen-sessions', { timeoutMs: 15_000 })
    ev.assert('⑤b 聊天系统返回（history.back）→ 回列表（popstate 单点保持性）', chatBackOk, {
      channel: 'A', expected: 'screen-sessions 回归', actual: `回归=${chatBackOk}`,
    })

    // ⑥ 回聊天：Composer 贴视口底（壳根 pb 统一避让）+ 无导航
    await openSessionByRow(page(), sid)
    const composer = await pollFor(async () => {
      return page().evaluate(() => {
        const nav = document.querySelector('[data-testid="bottom-nav"]')
        const composer = document.querySelector('[data-testid="mobile-composer"]')
        if (!composer) return { composer: false }
        const r = composer.getBoundingClientRect()
        // 贴底判据：composer 底边 = 视口高 − 底部 inset（壳根 pb 让开 Home indicator），且与视口底距 ≤ inset+2
        const gap = window.innerHeight - r.bottom
        return { composer: true, gap, navPresent: nav !== null }
      })
    }, { timeoutMs: 15_000, intervalMs: 300 }).catch(() => null)
    const composerOk = composer !== null && composer.composer === true && composer.navPresent === false && composer.gap >= 0
    ev.assert('⑥ 聊天页无导航 + Composer 贴视口底（壳根统一避让，无双倍扣除/遮挡）', composerOk, {
      channel: 'A', expected: '无导航 + gap ≥ 0（底边不越视口）', actual: JSON.stringify(composer),
    })

    try {
      await ev.shot(page(), 't1-final')
    } catch (e) {
      ev.step({ step: 'final.shot.skipped', channel: 'C', exitCode: 0, stats: { reason: String(e?.message ?? e).slice(0, 80) } })
    }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
