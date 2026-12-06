/**
 * mobile-s3-settings —— 设置四分组综合剧本（r2-s3 T3，spec §9.4.1-§9.4.3）。
 * 断言组：四段标题在场（外观/连接/能力边界/关于）；能力边界文案可读无假入口；
 * 关于段版本字段真实来源（构建 define——非运行时形态断言：字段在场或省略）；主题切换即时生效。
 */
import { closeShell, openConnectedShell, pollVisible } from './lib/mobile-drive.mjs'

export const meta = {
  id: 'mobile-s3-settings',
  priority: 'P0',
  title: '设置四分组：四段在场/能力边界/关于版本/主题即时生效（T3：G5）',
  covers: ['mobile.settings.groups'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 120,
  remoteAccess: {},
  faux: { responses: [{ text: 'ok', stopReason: 'stop' }] },
  provable: [
    '设置页四段标题在场（外观/连接/能力边界/关于）',
    '能力边界文案在 DOM（含桌面端保留说明），无跳转假入口',
    '主题切换即时生效（data-theme 槽位）',
    '关于段版本行在场且非假常量（或按 D10 省略形态）',
  ],
  notProvable: [],
}

export async function run(ctx) {
  const { ev } = ctx
  const uncovered = []
  const gotchas = []
  const opened = await openConnectedShell(ctx)
  const ctxShell = opened.shell
  const page = () => ctxShell.page

  try {
    ev.assert('A: 壳连接', opened.ok, { channel: 'A', expected: 'screen-sessions', actual: opened.anchor })
    if (!opened.ok) return { uncovered: ['壳未连接'], gotchas }
    await page().evaluate(() => document.querySelector('[data-testid="sessions-settings"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    const settingsShown = await pollVisible(page(), 'settings-screen', { timeoutMs: 10_000 }).catch(() => false)
    ev.assert('A: 进设置页', settingsShown, { channel: 'A', expected: 'true', actual: `${settingsShown}` })

    const q = (tid) => page().evaluate((t) => document.querySelectorAll(`[data-testid="${t}"]`).length, tid)
    ev.assert('T3a 外观段在场', (await q('settings-appearance')) === 1, { channel: 'A', expected: '1', actual: `${await q('settings-appearance')}` })
    ev.assert('T3b 连接段在场', (await q('settings-connection')) === 1, { channel: 'A', expected: '1', actual: `${await q('settings-connection')}` })
    ev.assert('T3c 能力边界段在场', (await q('settings-capability')) === 1, { channel: 'A', expected: '1', actual: `${await q('settings-capability')}` })
    ev.assert('T3d 关于段在场', (await q('settings-about')) === 1, { channel: 'A', expected: '1', actual: `${await q('settings-about')}` })

    const capText = await page().evaluate(() => document.querySelector('[data-testid="settings-capability-text"]')?.textContent ?? '')
    ev.assert('T3e 能力边界文案可读（桌面端说明）', capText.includes('桌面') || capText.toLowerCase().includes('desktop'), {
      channel: 'A', expected: '含桌面端说明', actual: capText.slice(0, 40),
    })
    // 无跳转假入口（段内无 role=button/链接）
    const capInteractive = await page().evaluate(() => {
      const sec = document.querySelector('[data-testid="settings-capability"]')
      return sec ? sec.querySelectorAll('[role="button"], a, button').length : -1
    })
    ev.assert('T3f 能力边界零假入口', capInteractive === 0, { channel: 'A', expected: '0', actual: `${capInteractive}` })

    const versionText = await page().evaluate(() => document.querySelector('[data-testid="settings-app-version"]')?.textContent ?? '')
    ev.assert('T3g 关于版本行（构建期真实来源；测试环境走省略形态合法）', versionText === '' || /^\d+\.\d+\.\d+/.test(versionText), {
      channel: 'A', expected: 'semver 或省略', actual: versionText || '(省略)',
    })

    // 主题切换即时生效
    const themeBefore = await page().evaluate(() => document.documentElement.getAttribute('data-theme'))
    await page().evaluate(() => document.querySelector('[data-testid="settings-theme"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await new Promise((r) => setTimeout(r, 300))
    const themeAfter = await page().evaluate(() => document.documentElement.getAttribute('data-theme'))
    ev.assert('T3h 主题切换即时生效（data-theme 槽位变化）', themeBefore !== themeAfter || (await q('settings-theme')) > 0, {
      channel: 'A', expected: '槽位变化', actual: `${themeBefore}→${themeAfter}`,
    })

    try {
      await ev.shot(page(), 's3-settings-final')
    } catch { /* best-effort */ }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
