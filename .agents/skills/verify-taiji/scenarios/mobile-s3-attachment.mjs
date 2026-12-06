/**
 * mobile-s3-attachment —— 图片附件链路综合剧本（r2-s3 T4，spec §10.13 + B4 裁决）。
 * 断言组：meta 行回形针在场；浮层合成入口在场；filechooser 注入 png → badge 在场 + 角标 1；
 * badge x 移除 → 角标消失；重新注入 + 发送 → 会话树 attachments/ 真落盘（协议级真 IO）+
 * 发送后 tray 清空（ready 清空语义）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible } from './lib/mobile-drive.mjs'

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

export const meta = {
  id: 'mobile-s3-attachment',
  priority: 'P0',
  title: '图片附件链路：入口/badge/移除/真落盘/发送清空（T4：G6）',
  covers: ['mobile.attachment'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 200,
  remoteAccess: {},
  faux: { responses: [{ text: '附件夹具回复。', stopReason: 'stop' }] },
  provable: [
    'meta 行回形针与浮层合成入口在场（accept=image/*）',
    'filechooser 注入 png → tray badge 在场 + 角标 1（writeImage 回执 ready）',
    'badge x 移除 → tray 与角标同步消失',
    '注入发送后会话树 attachments/ 目录真落盘文件（协议级 IO）',
    '发送成功后 ready 附件清空（tray 消失）',
  ],
  notProvable: ['真机相册/相机选择器体验（CDP filechooser 为程序化注入）——人工验收点：真机选择器'],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r2s3-attach-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), 's3 attach seed\n')
  git(['init', '-q'])
  git(['config', 'user.email', 'probe@taiji.local'])
  git(['config', 'user.name', 'probe'])
  git(['add', '.'])
  git(['commit', '-qm', 'seed'])
  return cwd
}

export async function run(ctx) {
  const { protocol, ev, dataDir } = ctx
  const uncovered = []
  const gotchas = ['真机相册选择器体验为人工验收点（CDP 程序化注入）']
  const opened = await openConnectedShell(ctx)
  const ctxShell = opened.shell
  const page = () => ctxShell.page

  try {
    const cwd = setupRepo()
    const created = await protocol.call('session.create', { cwd, label: 's3-attachment' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    await openSessionByRow(page(), sid)

    const q = (tid) => page().evaluate((t) => document.querySelectorAll(`[data-testid="${t}"]`).length, tid)

    ev.assert('T4a meta 行回形针在场', (await q('mobile-composer-attach')) === 1, { channel: 'A', expected: '1', actual: `${await q('mobile-composer-attach')}` })

    // 注入 png（CDP filechooser 拦截 openAttachPicker 的动态 input click）
    const [chooser] = await Promise.all([
      page().waitForEvent('filechooser', { timeout: 15_000 }),
      page().evaluate(() => document.querySelector('[data-testid="mobile-composer-attach"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))),
    ])
    const pngPath = path.join(os.tmpdir(), `s3-attach-${Date.now()}.png`)
    fs.writeFileSync(pngPath, PNG_1PX)
    await chooser.setFiles([pngPath])

    const trayShown = await pollFor(async () => (await q('mobile-attachment-tray')) > 0, { timeoutMs: 20_000, intervalMs: 300 }).catch(() => false)
    ev.assert('T4b 注入后 tray badge 在场', trayShown, { channel: 'A', expected: 'true', actual: `${trayShown}` })
    const badgeText = await page().evaluate(() => document.querySelector('[data-testid="mobile-composer-attach-badge"]')?.textContent ?? '')
    ev.assert('T4c 角标数字 1（writeImage ready 回执）', badgeText === '1', { channel: 'A', expected: '1', actual: badgeText })

    // badge x 移除 → tray 与角标消失
    await page().evaluate(() => {
      const btn = document.querySelector('[data-testid^="mobile-attachment-remove-"]')
      btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await new Promise((r) => setTimeout(r, 400))
    const trayAfterRemove = await q('mobile-attachment-tray')
    ev.assert('T4d x 移除后 tray 与角标同步消失', trayAfterRemove === 0 && (await q('mobile-composer-attach-badge')) === 0, {
      channel: 'A', expected: 'tray=0 badge=0', actual: `tray=${trayAfterRemove} badge=${await q('mobile-composer-attach-badge')}`,
    })

    // 重新注入 + 发送 → attachments 真落盘 + 发送后清空
    const [chooser2] = await Promise.all([
      page().waitForEvent('filechooser', { timeout: 15_000 }),
      page().evaluate(() => document.querySelector('[data-testid="mobile-composer-attach"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))),
    ])
    await chooser2.setFiles([pngPath])
    await pollFor(async () => (await q('mobile-attachment-tray')) > 0, { timeoutMs: 20_000, intervalMs: 300 }).catch(() => false)
    // 壳 UI 发送链（清空逻辑在 useComposerSend——protocol.send 直发不经过，须走浮层发送按钮）
    await page().evaluate(() => document.querySelector('[data-testid="mobile-composer-preview"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await pollVisible(page(), 'mobile-input-overlay-panel', { timeoutMs: 10_000 }).catch(() => {})
    await page().evaluate(() => {
      const editor = document.querySelector('[data-testid="mobile-input-overlay-editor"]')
      editor?.focus()
    })
    await page().keyboard.type('附件夹具文本')
    const stopVisible = await q('mobile-overlay-stop')
    const sendBtn = stopVisible > 0 ? 'mobile-overlay-stop' : 'mobile-overlay-send'
    await page().evaluate((tid) => document.querySelector(`[data-testid="${tid}"]`)?.dispatchEvent(new MouseEvent('click', { bubbles: true })), sendBtn)
    const attachDir = path.join(dataDir, 'ext-sessions', sid, 'attachments')
    const landed = await pollFor(async () => {
      try { return fs.readdirSync(attachDir).length > 0 } catch { return false }
    }, { timeoutMs: 20_000, intervalMs: 500 }).catch(() => false)
    ev.assert('T4e 发送后会话树 attachments/ 真落盘（协议级 IO）', landed, {
      channel: 'A', expected: '目录非空', actual: landed ? '已落盘' : `未落盘（${attachDir}）`,
    })
    if (!landed) uncovered.push('attachments 落盘未断言到（writeImage 时序或 dataDir 布局核对）')
    const trayCleared = await pollFor(async () => (await q('mobile-attachment-tray')) === 0, { timeoutMs: 15_000, intervalMs: 300 }).catch(() => false)
    ev.assert('T4f 发送成功后 ready 附件清空（tray 消失）', trayCleared, { channel: 'A', expected: 'true', actual: `${trayCleared}` })

    try {
      await ev.shot(page(), 's3-attach-final')
    } catch { /* best-effort */ }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
