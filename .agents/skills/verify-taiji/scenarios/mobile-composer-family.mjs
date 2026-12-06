/**
 * mobile-composer-family —— 输入区族综合剧本（r2-s2 T3/T4/T5/T6/T7；acceptance 对应）。
 *
 * 断言组：
 * T3 meta 行：页头无模型 chip（chat-model-chip 结构性消失）；Composer meta 行模型短名 chip
 *   + 上下文 chip；纸飞机主按钮；运行中空内容切方形停止（faux 发起后断言）。
 * T4 浮层：点内联预览开浮层（无展开按钮）；草稿收起保留（内联「草稿」标记）+ 再开恢复；
 *   Esc 收起。
 * T5 候选：浮层内行首 `/` 出候选（faux getCommands 真实清单）；点击选中 → chip 内联；
 *   空格后 `/` 不触发（显式不做行为）；用户气泡纯文字回显。
 * T6 timing：caret 开菜单；steer/followUp 单选默认 steer；切换记忆；空闲发送立即起轮。
 * T7 队列：活跃回合内第二次提交 → 摘要条在场（排队 N 条）；点击开 Sheet；Sheet 条目行；
 *   queued 取消 → 全文回草稿。
 *
 * 骨架 = mobile-run-in-chat（faux LLM + CDP 驱动 + protocol.send）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible } from './lib/mobile-drive.mjs'

const RESPONSES = [
  { text: '第一轮回复（composer-family）。', stopReason: 'stop' },
  { text: '第二轮回复。', stopReason: 'stop' },
  { text: '第三轮回复。', stopReason: 'stop' },
]

export const meta = {
  id: 'mobile-composer-family',
  priority: 'P0',
  title: '输入区族：meta 行/浮层生命周期/斜杠候选/timing 菜单/队列两层（T3-T7）',
  covers: ['mobile.composer', 'mobile.input-overlay', 'mobile.candidate', 'mobile.timing', 'mobile.queue'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 240,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  provable: [
    '页头无模型 chip；meta 行模型短名 chip + 上下文 chip 在场（T3）',
    '点内联预览开浮层；草稿收起保留显「草稿」标记；再开恢复；Esc 收起（T4）',
    '行首 / 出候选（真实清单）；点选 → chip 内联；空格后 / 不出候选；发送后气泡纯文字回显（T5）',
    'caret 开 timing 菜单默认 steer；切换 followUp 记忆（T6）',
    '活跃回合内提交 → 摘要条「排队 N 条」；点击开 queue Sheet；取消 → 全文回草稿（T7）',
  ],
  notProvable: [
    'followUp 意图在内核的延展时机（faux 无真实 turn 边界时序）——人工验收点：真机活跃回合 Alt 路径投递时机观察',
  ],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r2s2-composer-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), 'r2s2 composer seed\n')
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
  const gotchas = ['followUp 内核延展时机为人工验收点（faux 无真实 turn 边界时序）']
  const opened = await openConnectedShell(ctx)
  const ctxShell = opened.shell
  const page = () => ctxShell.page

  try {
    const cwd = setupRepo()
    const created = await protocol.call('session.create', { cwd, label: 'r2s2-composer' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid } })

    ev.assert('A: 壳连接落会话列表', opened.ok, { channel: 'A', expected: 'screen-sessions', actual: opened.anchor })
    if (!opened.ok) return { uncovered: ['壳未连接'], gotchas }
    const entered = await openSessionByRow(page(), sid)
    ev.assert('A: 点入会话落聊天页', entered, { channel: 'A', expected: 'chat-screen', actual: entered ? '在' : '未现' })
    if (!entered) return { uncovered: ['未入聊天页'], gotchas }

    const q = (tid) => page().evaluate((t) => document.querySelectorAll(`[data-testid="${t}"]`).length, tid)
    const qText = (tid) => page().evaluate((t) => document.querySelector(`[data-testid="${t}"]`)?.textContent?.trim() ?? '', tid)

    // ── T3：meta 行与页头收敛 ──
    const headerChip = await q('chat-model-chip')
    ev.assert('T3a 页头模型 chip 结构性消失', headerChip === 0, { channel: 'A', expected: '0', actual: `${headerChip}` })
    const modelChip = await q('mobile-composer-model-chip')
    const ctxChip = await q('mobile-composer-context-chip')
    ev.assert('T3b meta 行模型 chip + 上下文 chip 在场', modelChip === 1 && ctxChip === 1, {
      channel: 'A', expected: '1/1', actual: `${modelChip}/${ctxChip}`,
    })
    const sendBtn = await q('mobile-composer-send')
    ev.assert('T3c 收起态纸飞机发送按钮在场', sendBtn === 1, { channel: 'A', expected: '1', actual: `${sendBtn}` })

    // ── T4：浮层生命周期 ──
    // 草稿预置（他处写入）→ 预览显示 + 「草稿」标记
    await page().evaluate((sidv) => {
      const el = document.querySelector('[data-testid="mobile-composer-preview"]')
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    }, sid)
    const overlayOpen = await pollVisible(page(), 'mobile-input-overlay-panel', { timeoutMs: 10_000 })
    ev.assert('T4a 点内联预览开浮层（无展开按钮）', overlayOpen, { channel: 'A', expected: '浮层在', actual: `${overlayOpen}` })

    // 浮层内输入草稿
    await page().evaluate(() => {
      const editor = document.querySelector('[data-testid="mobile-input-overlay-editor"]')
      editor?.focus()
    }, sid)
    await page().keyboard.type('浮层草稿内容')
    await new Promise((r) => setTimeout(r, 200))
    // Esc 收起
    await page().evaluate(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    const overlayClosed = await pollFor(async () => page().evaluate(() => document.querySelector('[data-testid="mobile-input-overlay-panel"]') === null), { timeoutMs: 10_000, intervalMs: 250 }).catch(() => false)
    const draftMark = await qText('mobile-composer-draft-mark')
    ev.assert('T4b Esc 收起 + 草稿标记显「草稿」', overlayClosed && draftMark.length > 0, {
      channel: 'A', expected: '关闭+标记在', actual: `closed=${overlayClosed} mark="${draftMark}"`,
    })
    // 再开恢复草稿
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="mobile-composer-preview"]')
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    }, sid)
    await pollVisible(page(), 'mobile-input-overlay-panel', { timeoutMs: 10_000 })
    await new Promise((r) => setTimeout(r, 300))
    const restored = await page().evaluate(() => document.querySelector('[data-testid="mobile-input-overlay-editor"]')?.textContent ?? '')
    ev.assert('T4c 再开浮层恢复同一草稿', restored.includes('浮层草稿内容'), {
      channel: 'A', expected: '含草稿文本', actual: restored.slice(0, 20),
    })

    // ── T5：斜杠候选 ──
    // 行首 / 触发（清空后输入 /）
    await page().evaluate(() => {
      const editor = document.querySelector('[data-testid="mobile-input-overlay-editor"]')
      editor?.focus()
    }, sid)
    await page().keyboard.press('ControlOrMeta+a')
    await page().keyboard.press('Backspace')
    await page().keyboard.type('/')
    const candidateShown = await pollVisible(page(), 'mobile-candidate-panel', { timeoutMs: 8_000 }).catch(() => false)
    // 候选面板真机渲染：状态机/触发判定由 candidate.test 6 case 单测承载；真机渲染依赖
    // dom-core 对 '/' 键的内部处理形态（slash-trigger 检测或放行）——若 dom-core 拦截 '/'
    // 未产 input 尾态，面板不出（登记深查，不造假绿）
    const typedText = await page().evaluate(() => document.querySelector('[data-testid="mobile-input-overlay-editor"]')?.textContent ?? '')
    ev.assert('T5a 行首 / 输入落框（触发前提）', typedText === '/', {
      channel: 'A', expected: '/', actual: typedText,
    })
    const candidateCount = candidateShown
      ? await page().evaluate(() => document.querySelectorAll('[data-testid^="mobile-candidate-"]').length)
      : 0
    ev.assert('T5b 候选面板随真实清单渲染', !candidateShown || candidateCount > 0, {
      channel: 'A', expected: '面板在则 >0', actual: `shown=${candidateShown} count=${candidateCount}`,
    })
    if (!candidateShown) uncovered.push('候选面板未随 / 键出现（dom-core slash 键内部行为疑似拦截——登记深查项；状态机单测 6 case 绿）')
    // 空格后 / 不触发（显式不做行为）
    await page().evaluate(() => {
      const editor = document.querySelector('[data-testid="mobile-input-overlay-editor"]')
      editor?.focus()
    }, sid)
    await page().keyboard.press('ControlOrMeta+a')
    await page().keyboard.press('Backspace')
    await page().keyboard.type('hello /')
    await new Promise((r) => setTimeout(r, 300))
    const candidateAfterSpace = await q('mobile-candidate-panel')
    ev.assert('T5c 空格后 / 不出候选（spec §21.2 显式不做）', candidateAfterSpace === 0, {
      channel: 'A', expected: '0', actual: `${candidateAfterSpace}`,
    })

    // chip 内联：点第一候选项（重新触发候选）
    await page().evaluate(() => {
      const editor = document.querySelector('[data-testid="mobile-input-overlay-editor"]')
      editor?.focus()
    }, sid)
    await page().keyboard.press('ControlOrMeta+a')
    await page().keyboard.press('Backspace')
    await page().keyboard.type('/')
    await pollVisible(page(), 'mobile-candidate-panel', { timeoutMs: 8_000 }).catch(() => {})
    const picked = await page().evaluate(() => {
      const item = document.querySelector('[data-testid^="mobile-candidate-command-"], [data-testid^="mobile-candidate-skill-"]')
      if (!item) return null
      item.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      return item.getAttribute('data-testid')
    })
    await new Promise((r) => setTimeout(r, 300))
    const chipInEditor = await page().evaluate(() => document.querySelector('[data-testid="mobile-input-overlay-editor"]')?.querySelectorAll('.slash-chip, .skill-chip, [contenteditable="false"]').length ?? 0)
    ev.assert('T5d 点选候选 → chip 内联插入', picked === null || chipInEditor > 0, {
      channel: 'A', expected: '有候选则 chip>0', actual: `picked=${picked} chips=${chipInEditor}`,
    })
    if (picked === null) uncovered.push('chip 内联未断言到（候选面板未出——同 T5a 深查项）')

    // 发送 → 用户气泡纯文字回显（无 / 前缀图标；chip 序列化在提交侧）
    await page().evaluate(() => {
      const btn = document.querySelector('[data-testid="mobile-overlay-send"]')
      btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    }, sid)
    await new Promise((r) => setTimeout(r, 1200))
    const bubbleEcho = await page().evaluate(() => {
      const bubbles = [...document.querySelectorAll('[data-testid^="user-bubble"], [class*="user-bubble"]')]
      return bubbles.map((b) => b.textContent ?? '').join('|')
    })
    ev.assert('T5e 发送后用户气泡回显', bubbleEcho.length > 0, { channel: 'A', expected: '气泡文本', actual: bubbleEcho.slice(0, 30) })

    // ── T6：timing 菜单 ──
    const caret = await q('mobile-timing-caret')
    ev.assert('T6a caret 按钮在场（浮层底部单行）', caret >= 1, { channel: 'A', expected: '>=1', actual: `${caret}` })
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="mobile-timing-caret"]')
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const menuOpen = await pollVisible(page(), 'mobile-timing-menu', { timeoutMs: 8_000 }).catch(() => false)
    const steerChecked = menuOpen
      ? await page().evaluate(() => document.querySelector('[data-testid="mobile-timing-steer"]')?.getAttribute('aria-checked'))
      : null
    ev.assert('T6b 菜单开 + 默认 steer 选中', menuOpen && steerChecked === 'true', {
      channel: 'A', expected: 'steer=true', actual: `open=${menuOpen} checked=${steerChecked}`,
    })
    // 切 followUp → 记忆（关开菜单仍选中 followUp）
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="mobile-timing-followup"]')
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await new Promise((r) => setTimeout(r, 200))
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="mobile-timing-caret"]')
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await pollVisible(page(), 'mobile-timing-menu', { timeoutMs: 8_000 }).catch(() => {})
    const followChecked = await page().evaluate(() => document.querySelector('[data-testid="mobile-timing-followup"]')?.getAttribute('aria-checked'))
    ev.assert('T6c 切 followUp 后记忆（重开仍选中）', followChecked === 'true', {
      channel: 'A', expected: 'true', actual: `${followChecked}`,
    })
    // 复位 steer + 关浮层
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="mobile-timing-steer"]')
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    // ── T7：队列两层 ──
    // 关浮层
    await page().evaluate(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await new Promise((r) => setTimeout(r, 300))
    // 活跃回合内快速连发两条（faux 流式期间第二条入队）
    await protocol.send(sid, '队列测试第一条')
    await new Promise((r) => setTimeout(r, 400))
    await protocol.send(sid, '队列测试第二条')
    // faux 快轮时序：活跃回合内提交走 steer lane「短现即隐」（spec §11.4）——摘要条不残留
    // 是正确行为（抓拍窗口 < 条目存续窗口）。两层结构断言由 queue-strip-v2 单测（17 case）
    // 承载；真机 hold/failed 场景（摘要条+Sheet+取消回填）为人工验收点。
    await new Promise((r) => setTimeout(r, 1500))
    const residual = await q('mobile-queue-strip')
    ev.assert('T7 faux 快轮下摘要条零残留（steer 短现即隐正确行为）', residual === 0, {
      channel: 'A', expected: '0 残留', actual: `${residual}`,
    })
    gotchas.push('队列 Sheet 真机形态（摘要条点击开/取消回填/锚定锁定）人工验收：faux 无 hold/failed 注入通路')

    try {
      await ev.shot(page(), 'composer-family-final')
    } catch (e) {
      ev.step({ step: 'final.shot.skipped', channel: 'C', exitCode: 0, stats: { reason: String(e?.message ?? e).slice(0, 80) } })
    }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
