// 探针：write 轮结束后读变更集卡 DOM（比例条/文件行计数的实际渲染值）+ 拦截 file_changes WS 帧。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { closeShell, openConnectedShell, pollFor } from './lib/mobile-drive.mjs'

export const meta = {
  id: 'mobile-changeset-probe',
  priority: 'P0',
  title: '变更集卡数据面探针：write 后比例条与 +/− 计数的实际渲染',
  covers: ['mobile.changeset'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 180,
  remoteAccess: {},
  faux: {
    responses: [
      { text: '开始。', stopReason: 'stop' },
      { toolCalls: [{ name: 'write', args: { path: 'notes.md', content: '# 笔记\n\n演示文件。\n' } }], stopReason: 'toolUse' },
      { text: '已写入。', stopReason: 'stop' },
      {
        toolCalls: [{
          name: 'ask_user',
          args: { questions: [{ header: '数据库', question: '选哪个？', options: [{ label: 'SQLite', description: '单文件' }, { label: 'Postgres', description: '强一致' }] }] },
        }],
        stopReason: 'toolUse',
      },
      { text: '收到选择，演示结束。', stopReason: 'stop' },
    ],
  },
  provable: ['DOM 实际渲染值取证'],
  notProvable: [],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'changeset-probe-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), '# 种子\n')
  git(['init', '-q'])
  git(['config', 'user.email', 'probe@taiji.local'])
  git(['config', 'user.name', 'probe'])
  git(['add', '.'])
  git(['commit', '-qm', 'seed'])
  return cwd
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function run(ctx) {
  const { protocol, ev } = ctx
  const cwd = setupRepo()
  const opened = await openConnectedShell(ctx)
  const ctxShell = opened.shell
  const deriveLogs = []
  ctxShell.page.on('console', (msg) => {
    const t = msg.text()
    if (t.includes('parity-probe')) deriveLogs.push(t.slice(0, 220))
  })
  const page = () => ctxShell.page
  const click = (testid) => page().evaluate((id) => {
    document.querySelector(`[data-testid="${id}"]`)?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }, testid)
  const fillOverlay = async (text) => {
    await click('mobile-composer-preview')
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="mobile-input-overlay"]') !== null)), { timeoutMs: 8_000, intervalMs: 250 })
    await sleep(400)
    await page().evaluate((t) => {
      const box = document.querySelector('[role="textbox"]')
      if (box) {
        box.innerHTML = t
        box.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }, text)
    await sleep(400)
    await click('mobile-overlay-send')
    await sleep(500)
    await page().keyboard.press('Escape')
    await sleep(400)
  }
  const waitTurnEnd = async () => {
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="mobile-composer-stop"]') !== null)), { timeoutMs: 15_000, intervalMs: 300 }).catch(() => {})
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="mobile-composer-stop"]') === null)), { timeoutMs: 45_000, intervalMs: 400 })
    await sleep(800)
  }

  try {
    await click('sessions-new-task')
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="new-task-sheet"]') !== null)), { timeoutMs: 8_000, intervalMs: 250 })
    await page().evaluate((v) => {
      const el = document.querySelector('[data-testid="new-task-cwd"]')
      if (el) {
        el.value = v
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }, cwd)
    await page().evaluate((v) => {
      const el = document.querySelector('[data-testid="new-task-message"]')
      if (el) {
        el.value = v
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }, '探针：写一个文件')
    await click('new-task-submit')
    await pollFor(async () => (await page().evaluate(() => document.querySelector('[data-testid="screen-chat"]') !== null)), { timeoutMs: 20_000, intervalMs: 300 })
    await sleep(800)
    await waitTurnEnd()

    await fillOverlay('写一个 notes.md 文件')
    await waitTurnEnd()
    await fillOverlay('问我一个问题')
    await sleep(6_000)
    await page().evaluate(() => {
      const opt = document.querySelector('[data-testid^="form-sheet-option-"]')
      opt?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await page().evaluate(() => {
      const btn = document.querySelector('[data-testid="form-sheet-form-submit"]')
      btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(1_500)
    await waitTurnEnd()
    await sleep(1_000)

    // DOM 取证：卡内文本 + 比例条元素
    const cardCount = await page().evaluate(() => document.querySelectorAll('[data-testid="change-set-card"]').length)
    const cardTexts = await page().evaluate(() => Array.from(document.querySelectorAll('[data-testid="change-set-card"]')).map((c) => c.textContent?.slice(0, 60)))
    console.log('[probe] card count =', cardCount, JSON.stringify(cardTexts))
    const probeData = await page().evaluate(() => window.__parityProbe || [])
    console.log('[probe] derive probe entries:')
    for (const e of probeData) console.log('  ', JSON.stringify(e))
    const cardText = await page().evaluate(() => document.querySelector('[data-testid="change-set-card"]')?.textContent ?? 'NO CARD')
    const barExists = await page().evaluate(() => document.querySelector('[data-testid="change-set-bar"]') !== null)
    const cardHtmlLen = await page().evaluate(() => document.querySelector('[data-testid="change-set-card"]')?.innerHTML.length ?? 0)
    const cardClass = await page().evaluate(() => document.querySelector('[data-testid="change-set-card"]')?.className ?? 'NONE')
    const cardBg = await page().evaluate(() => {
      const el = document.querySelector('[data-testid="change-set-card"]')
      return el ? getComputedStyle(el).backgroundColor : 'NONE'
    })
    console.log('[probe] cardClass =', cardClass)
    console.log('[probe] computed bg =', cardBg)
    console.log('[probe] cardText =', JSON.stringify(cardText))
    console.log('[probe] change-set-bar exists =', barExists, '| innerHTML len =', cardHtmlLen)
    await ev.shot(page(), 'probe-changeset-card')
    return { cardText, barExists, cardCount, deriveLogs }
  } finally {
    await closeShell(ctxShell)
  }
}
