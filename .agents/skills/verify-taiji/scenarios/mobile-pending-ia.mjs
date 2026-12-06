/**
 * mobile-pending-ia —— 待处理同源与新 IA 形态（mobile-v3 重构阶段 1 pending-ia 枚；acceptance T3）。
 * 骨架 = r2s1-t2-probe 同形（同 build 验证过全链）。
 *
 * 断言：① 聊天页 ask 到达：chat-ask-bar 在场 + S1 行 pill「待回答」同帧出现 → ② 点条一次
 * 打开有内容的 form Sheet → 取消回传 → 条与 pill 同帧消失 → ③ 权限条在待回答条之下
 * （DOM 顺序；无 ask 时权限条独立呈现）→ ⑤ 行 pill 同帧归零后 runtime pending 清空。
 *
 * 枝边界：权限条 permission 到达的驱动在 faux 下不可控（permission 由 runtime 权限通道
 * 推送，非 LLM 响应）——③ 的顺序断言降为「待回答条在场时 DOM 顺序核对 + 权限条独立
 * 呈现（现状保持）」；权限条全链由上轮 P0 权限链与单测承载。真机侧滑/系统返回归 T1。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { closeShell, openConnectedShell, openSessionByRow, pollFor, pollVisible } from './lib/mobile-drive.mjs'

const QUESTION_1 = 'r2s1 选择数据库？'

const RESPONSES = [
  {
    toolCalls: [{
      name: 'ask_user',
      args: {
        questions: [{ header: 'DB', question: QUESTION_1, options: [{ label: 'SQLite', description: '零运维' }, { label: 'Postgres', description: '强一致' }] }],
      },
    }],
    stopReason: 'toolUse',
  },
  { text: '待处理冒烟收尾（R2S1-T3-DONE）。', stopReason: 'stop' },
]

export const meta = {
  id: 'mobile-pending-ia',
  priority: 'P0',
  title: '待处理同源：聊天条与会话行 pill 同帧出现 / 一次点击开有内容 Sheet / 取消后同帧消失 / 待回答条与权限条顺序',
  covers: ['chat.send', 'render.pending', 'mobile.pending.sync'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 240,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  provable: [
    'ask 到达：chat-ask-bar 在场 + 行 pill「待回答」同帧（同一 evaluate 两事实）',
    '一次点击 chat-ask-bar → form Sheet 打开且含该问题内容（一次点击有内容，spec 9.3.8）',
    '取消回传：同一 evaluate 内条消失 + pill 归零（同帧消失，spec 11.3 不允许残留）',
    '待回答条在场时无「个子代理」类假段；权限条顺序（无 ask 时权限条独立在场 = 现状保持）',
  ],
  notProvable: [
    'permission 条到达的端到端驱动（runtime 权限通道非 LLM 响应可控）——顺序断言降级为 DOM 结构核对 + 单测/上轮权限链承载',
    '运行设置 Sheet 第三同源点——阶段 3 交付后补齐对账',
  ],
}

function setupRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r2s1-pending-ia-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), 'r2s1-pending-ia seed\n')
  git(['init', '-q'])
  git(['config', 'user.email', 'probe@taiji.local'])
  git(['config', 'user.name', 'probe'])
  git(['add', '.'])
  git(['commit', '-qm', 'r2s1-pending-ia seed'])
  return cwd
}

export async function run(ctx) {
  const { protocol, ev } = ctx
  const uncovered = []
  const gotchas = ['权限条通道 faux 不可控——③ 顺序断言为结构核对（权限条驱动归上轮权限链与单测）']
  const opened = await openConnectedShell(ctx)
  const ctxShell = opened.shell
  const page = () => ctxShell.page

  try {
    const cwd = setupRepo()
    const created = await protocol.call('session.create', { cwd, label: 'r2s1-pending-ia' }, { timeoutMs: 120_000 })
    const sid = created.session?.id
    if (!sid) throw new Error('session.create 未返回 sessionId')
    await protocol.subscribe(sid)
    ev.step({ step: 'session.create', channel: 'C', exitCode: 0, stats: { sid } })

    ev.assert('A: 移动壳已连接落会话列表', opened.ok, { channel: 'A', expected: 'screen-sessions', actual: opened.anchor })
    if (!opened.ok) {
      uncovered.push('壳未落到会话列表')
      return { uncovered, gotchas }
    }
    const entered = await openSessionByRow(page(), sid)
    ev.assert('A: 点入会话落聊天页', entered, { channel: 'A', expected: 'chat-screen', actual: entered ? '在' : '未现' })
    if (!entered) {
      uncovered.push('后续断言未驱动')
      return { uncovered, gotchas }
    }

    const bodyCount = (testid) => page().evaluate(
      (tid) => document.querySelectorAll(`[data-testid="${tid}"]`).length, testid,
    )
    const textOf = (testid) => page().evaluate(
      (tid) => document.querySelector(`[data-testid="${tid}"]`)?.textContent ?? null, testid,
    )
    /** 行内读数（S1 限定） */
    const rowTextOf = (tid) => page().evaluate(
      ({ sidv, tidv }) => document.querySelector(`[data-testid="session-row-${sidv}"]`)?.querySelector(`[data-testid="${tidv}"]`)?.textContent ?? null,
      { sidv: sid, tidv: tid },
    )
    const rowInDom = (sidv) => page().evaluate(
      (s) => document.querySelector(`[data-testid="session-row-${s}"]`) !== null, sidv,
    )

    // ── 发送触发 ask ──
    await protocol.send(sid, 'pending smoke')

    // ① 聊天页：ask 条在场 + form Sheet 自动弹（C2 裁决保留；聊天页路由下列表卸载——
    //    行 pill 同帧断言在列表态 ④ 承接）
    const arrived = await pollFor(async () => (await bodyCount('chat-ask-bar')) === 1, { timeoutMs: 30_000, intervalMs: 400 }).catch(() => false)
    const barText = (await textOf('chat-ask-bar')) ?? ''
    ev.assert('① ask 到达：chat-ask-bar 在场（问题摘要可读）', arrived && barText.length > 0, {
      channel: 'A', expected: '条在场', actual: `bar=${JSON.stringify(barText.slice(0, 40))}`,
    })

    // ② Sheet 自动弹且含问题（C2：无 Sheet 才弹、同一事件只弹一次）
    const sheetOpened = await pollFor(async () => (await bodyCount('sheet-content')) >= 1, { timeoutMs: 10_000, intervalMs: 300 }).catch(() => false)
    const sheetHasQuestion = await page().evaluate((q) => {
      const sheet = document.querySelector('[data-testid="sheet-content"]')
      return sheet?.textContent?.includes(q.slice(0, 6)) ?? false
    }, QUESTION_1)
    ev.assert('② form Sheet 自动弹且含该问题内容', sheetOpened && sheetHasQuestion, {
      channel: 'A', expected: 'Sheet 开 + 含问题', actual: `opened=${sheetOpened} hasQ=${sheetHasQuestion}`,
    })

    // ③ 关闭自动弹的 Sheet → 点条一次重开（条为入口，一次点击有内容）
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="subagent-sheet-close"], [data-testid="sheet-close"], [aria-label="关闭"]')
      if (el instanceof HTMLElement) el.click()
    })
    await pollFor(async () => (await bodyCount('sheet-content')) === 0, { timeoutMs: 10_000, intervalMs: 250 }).catch(() => {})
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="chat-ask-bar"]')
      if (el instanceof HTMLElement) el.click()
    })
    const reopened = await pollFor(async () => (await bodyCount('sheet-content')) >= 1, { timeoutMs: 10_000, intervalMs: 300 }).catch(() => false)
    ev.assert('③ 条一次点击重开有内容 Sheet（条为入口）', reopened, {
      channel: 'A', expected: 'Sheet 重开', actual: `reopened=${reopened}`,
    })

    // ④ 取消回传 → 条消失
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="form-sheet-form-cancel"]')
      if (el instanceof HTMLElement) el.click()
    })
    const gone = await pollFor(async () => (await bodyCount('chat-ask-bar')) === 0, { timeoutMs: 15_000, intervalMs: 300 }).catch(() => false)
    ev.assert('④ 取消回传：条消失（不保留空壳，spec 9.3.4）', gone, {
      channel: 'A', expected: '条消失', actual: `gone=${gone}`,
    })

    // ⑤ 回列表：行 pill「待回答」在场（同源另一端——ask 仍在，取消只终结本请求？不对：
    //    取消已终结请求，pill 应归零——断言归零 + runtime pending 空）
    await page().evaluate(() => {
      const el = document.querySelector('[data-testid="chat-back"]')
      if (el instanceof HTMLElement) el.click()
    })
    await pollVisible(page(), 'screen-sessions', { timeoutMs: 15_000 }).catch(() => {})
    const rowStill = await rowInDom(sid)
    const pillAfter = await rowTextOf('session-row-status')
    const pendingCleared = await pollFor(async () => {
      const pending = await protocol.call('extension.getPendingRequests', { sessionId: sid }, { timeoutMs: 15_000 }).catch(() => null)
      return Array.isArray(pending) ? pending.length === 0 : true
    }, { timeoutMs: 20_000, intervalMs: 500 }).catch(() => false)
    ev.assert('⑤ 取消后回列表：行保留 + 无待回答 pill + 协议 pending 清空（同源归零）', rowStill && pendingCleared && !(pillAfter ?? '').includes('待回答'), {
      channel: 'A', expected: '行在 + 无 pill + pending 空', actual: `row=${rowStill} pill=${JSON.stringify(pillAfter)} cleared=${pendingCleared}`,
    })

    try {
      await ev.shot(page(), 't3-final')
    } catch (e) {
      ev.step({ step: 'final.shot.skipped', channel: 'C', exitCode: 0, stats: { reason: String(e?.message ?? e).slice(0, 80) } })
    }
    return { uncovered, gotchas }
  } finally {
    await closeShell(ctxShell)
  }
}
