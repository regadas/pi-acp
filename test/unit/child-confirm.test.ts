import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { openChildConfirmation } from '../../src/pi-rpc/child-confirm.js'

test('rejects an invalid token and aborts when the requesting child disconnects', { timeout: 4000 }, async t => {
  const bridge = await openChildConfirmation()
  t.after(() => bridge.close())
  const [port, token] = bridge.endpoint.split(':')
  let accepted = 0
  const events = new EventTarget()
  bridge.setHandler(async (_request, signal) => {
    const abort = once(signal, 'abort')
    accepted += 1
    events.dispatchEvent(new Event('accepted'))
    await abort
    events.dispatchEvent(new Event('aborted'))
    return false
  })

  const invalid = createConnection({ host: '127.0.0.1', port: Number(port) })
  t.after(() => invalid.destroy())
  await once(invalid, 'connect')
  const data = once(invalid, 'data')
  const request = { runId: 'run', index: 0, title: 'Confirm', message: 'No effects' }
  invalid.write(JSON.stringify({ ...request, token: 'invalid' }) + '\n')
  const [reply] = await data
  assert.equal(String(reply), 'false\n')
  assert.equal(accepted, 0)

  const received = once(events, 'accepted')
  const aborted = once(events, 'aborted')
  const child = createConnection({ host: '127.0.0.1', port: Number(port) })
  t.after(() => child.destroy())
  await once(child, 'connect')
  child.write(JSON.stringify({ ...request, token }) + '\n')
  await received
  child.destroy()
  await aborted
  assert.equal(accepted, 1)
})
