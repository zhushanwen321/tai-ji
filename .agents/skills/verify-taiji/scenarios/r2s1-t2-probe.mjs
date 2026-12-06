/**
 * r2s1-t2-probe —— T2 失败诊断探针（临时；诊断后删除）。
 * 事实链：create → subscribe → open → send → dump DOM 与 isActive 证据。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { closeShell, openConnectedShell, openSessionByRow, pollFor } from './lib/mobile-drive.mjs'

const RESPONSES = [
  { toolCalls: [{ name: 'bash', args: { command: 'sleep 8' } }], stopReason: 'toolUse' },
  { text: 'PROBE-DONE', stopReason: 'stop' },
]

export const meta = {
  id: 'r2s1-t2-probe',
  priority: 'P0',
  title: 'T2 诊断探针',
  covers: ['probe'],
  requires: ['faux', 'remote-access', 'mobile-dist'],
  estimateSec: 60,
  remoteAccess: {},
  faux: { responses: RESPONSES },
  provable: ['探针事实收集'],
  notProvable: [],
}

export async function run(ctx) {
  const { protocol, ev } = ctx
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r2s1-probe-'))
  const git = (args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  fs.writeFileSync(path.join(cwd, 'README.md'), 'probe\n')
  git(['init', '-q']); git(['config', 'user.email', 'p@t']); git(['config', 'user.name', 'p'])
  git(['add', '.']); git(['commit', '-qm', 'seed'])

  const created = await protocol.call('session.create', { cwd, label: 'r2s1-probe' }, { timeoutMs: 120_000 })
  const sid = created.session?.id
  await protocol.subscribe(sid)

  const opened = await openConnectedShell(ctx)
  const page = () => opened.shell.page
  const entered = await openSessionByRow(page(), sid)
  ev.step({ step: 'opened', channel: 'C', exitCode: 0, stats: { entered, sid } })

  let since = protocol.events.length
  await protocol.send(sid, 'probe turn')
  ev.step({ step: 'sent', channel: 'C', exitCode: 0, stats: { since, eventsTotal: protocol.events.length } })

  // 等 3s 后 dump 事实
  await new Promise((r) => setTimeout(r, 3000))
  const dump1 = await page().evaluate((sidv) => ({
    rowPill: document.querySelector(`[data-testid="session-row-${sidv}"] [data-testid="session-row-status"]`)?.textContent ?? '(no-pill)',
    rowTime: document.querySelector(`[data-testid="session-row-${sidv}"] [data-testid="session-row-time"]`)?.textContent ?? '(no-time)',
    rowGroup: document.querySelector(`[data-testid="session-row-${sidv}"]`)?.closest('section')?.getAttribute('data-testid') ?? '(no-row)',
    stopBtn: document.querySelector('[data-testid="mobile-composer-stop"]') !== null,
    sendBtn: document.querySelector('[data-testid="mobile-composer-send"]') !== null,
    statusLine: document.querySelector('[data-testid="chat-status-line"]')?.textContent ?? '(no-el)',
    runBand: document.querySelector('[data-testid="mobile-run-band"]')?.textContent ?? '(no-el)',
    streamChildren: document.querySelector('[data-testid="mobile-message-stream"]')?.children.length ?? -1,
    streamHead: document.querySelector('[data-testid="mobile-message-stream"]')?.textContent?.slice(0, 150) ?? '(no-el)',
  }), sid)
  ev.step({ step: 'dump.t3s', channel: 'C', exitCode: 0, stats: dump1 })

  // 等 turn 结束（sleep 8 + 文本）
  const ended = await pollFor(async () => {
    const evs = protocol.events.slice(since)
    return evs.some((e) => JSON.stringify(e).includes('PROBE-DONE'))
  }, { timeoutMs: 60_000, intervalMs: 500 }).catch(() => false)
  const dump2 = await page().evaluate(() => ({
    streamChildren: document.querySelector('[data-testid="mobile-message-stream"]')?.children.length ?? -1,
    streamHead: document.querySelector('[data-testid="mobile-message-stream"]')?.textContent?.slice(0, 200) ?? '(no-el)',
  }))
  ev.step({ step: 'dump.after', channel: 'C', exitCode: 0, stats: { ended, ...dump2 } })
  await closeShell(opened.shell)
  return { uncovered: [], gotchas: [`ended=${ended} dump1=${JSON.stringify(dump1)}`] }
}
