import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import net from 'node:net'
import path from 'node:path'
import { cmdOf, ownedElectronPids, portOwners } from './instance.mjs'

const repo = path.resolve('/tmp/verify-taiji-instance-repo')
const cdpPort = 19222
const commands = new Map([
  ['101', `${repo}/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron --remote-debugging-port=${cdpPort} ${repo}`],
  ['102', `${repo}/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron --remote-debugging-port=19223 ${repo}`],
  ['103', `/tmp/another-repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron --remote-debugging-port=${cdpPort}`],
])
assert.deepEqual(ownedElectronPids(repo, cdpPort, ['101', '101', '102', '103'], (pid) => commands.get(pid) ?? ''), ['101'])

const probe = net.createServer()
await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
const port = probe.address().port
await new Promise((resolve) => probe.close(resolve))

const child = spawn(process.execPath, [
  '-e',
  `const net=require('node:net');const server=net.createServer();server.listen(${port},'127.0.0.1',()=>process.send({ready:true}));process.on('SIGTERM',()=>server.close(()=>process.exit(0)));`,
  '--',
  `--remote-debugging-port=${port}`,
  repo,
], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })

try {
  await once(child, 'message')
  const owners = portOwners(port)
  assert.ok(owners.includes(String(child.pid)), `child PID ${child.pid} not found in port owners: ${owners.join(',')}`)
  assert.deepEqual(ownedElectronPids(repo, port, owners), [String(child.pid)], cmdOf(child.pid))
  console.log('INSTANCE_STOP_HELPER_OK')
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
  await once(child, 'exit')
}
