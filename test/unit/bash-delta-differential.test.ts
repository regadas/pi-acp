import test from 'node:test'
import assert from 'node:assert/strict'

import { bashOutputDelta, bashOutputUpdate, type BashOutputSnapshot } from '../../src/acp/translate/bash.js'

test('bashOutputDelta & bashOutputUpdate: prefix-append sequences reconstruct exact bytes including CRLF', () => {
  const chunks = ['first\r\n', 'mid', 'dle\r', '\nlast\r\n', 'πé']
  const snapshots: BashOutputSnapshot[] = []
  let acc = ''
  for (const chunk of chunks) {
    acc += chunk
    snapshots.push({ text: acc })
  }

  let prev: BashOutputSnapshot | undefined
  let v1 = ''
  let v2 = ''
  for (const snap of snapshots) {
    v1 += bashOutputDelta(prev, snap)
    const step = bashOutputUpdate(prev, snap)
    assert.equal(step.kind, 'append')
    v2 += step.data
    prev = snap
  }
  assert.equal(v1, acc)
  assert.equal(v2, acc)
})

test('bashOutputDelta & bashOutputUpdate: empty and identical snapshots emit no-op deltas', () => {
  assert.deepEqual(bashOutputUpdate(undefined, { text: '' }), { kind: 'append', data: '' })
  assert.equal(bashOutputDelta(undefined, { text: '' }), '')
  assert.deepEqual(bashOutputUpdate({ text: 'same\r\n' }, { text: 'same\r\n' }), { kind: 'append', data: '' })
  assert.equal(bashOutputDelta({ text: 'same\r\n' }, { text: 'same\r\n' }), '')
})

test('bashOutputUpdate & bashOutputDelta: truncated rolling tails and byte gaps replace on v2 and suppress on v1', () => {
  const s1: BashOutputSnapshot = { text: 'a\r\nb\r\n' }
  const t1: BashOutputSnapshot = { text: 'line50\r\nline51', truncated: true, totalBytes: 5000 }
  const t2: BashOutputSnapshot = { text: 'line51\r\nline52', truncated: true, totalBytes: 5010 }
  const t2Annotated: BashOutputSnapshot = {
    text: 'line51\r\nline52\n[truncated]',
    truncated: true,
    totalBytes: 5010
  }

  assert.deepEqual(bashOutputUpdate(undefined, t1), { kind: 'replace', data: t1.text })
  assert.equal(bashOutputDelta(undefined, t1), t1.text)
  assert.deepEqual(bashOutputUpdate(s1, t1), { kind: 'replace', data: t1.text })
  assert.equal(bashOutputDelta(s1, t1), '')
  assert.deepEqual(bashOutputUpdate(t1, t2), { kind: 'replace', data: t2.text })
  assert.equal(bashOutputDelta(t1, t2), '')
  assert.deepEqual(bashOutputUpdate(t2, t2Annotated), { kind: 'append', data: '\n[truncated]' })
  assert.equal(bashOutputDelta(t2, t2Annotated), '\n[truncated]')

  // Provable byte gap with matching prefix replaces on v2 and suppresses on v1 (never appends 'c').
  const g1: BashOutputSnapshot = { text: 'a\nb', truncated: true, totalBytes: 1_000 }
  const g2: BashOutputSnapshot = { text: 'a\nbc', truncated: true, totalBytes: 2_000 }
  assert.deepEqual(bashOutputUpdate(g1, g2), { kind: 'replace', data: 'a\nbc' })
  assert.equal(bashOutputDelta(g1, g2), '')
})
