import test from 'node:test'
import assert from 'node:assert/strict'

import {
  bashExitCode,
  bashOrderedContent,
  bashOutputDelta,
  bashOutputSnapshot,
  bashOutputUpdate,
  bashResultFields,
  encodeTerminalOutputBase64,
  type BashOutputSnapshot
} from '../../src/acp/translate/bash.js'

function textContent(result: unknown): string {
  const content = bashOrderedContent(result)
  assert.equal(content.length, 1)
  assert.equal(content[0]?.type, 'content')
  const block = content[0] as { type: 'content'; content: { type: string; text?: string } }
  assert.equal(block.content.type, 'text')
  assert.equal(typeof block.content.text, 'string')
  return block.content.text!
}

test('bashOrderedContent: preserves whitespace-only content text', () => {
  assert.equal(textContent({ content: [{ type: 'text', text: '   ' }] }), '```console\n   \n```')
})

test('bashOrderedContent: preserves trailing spaces and newlines', () => {
  assert.equal(textContent({ content: [{ type: 'text', text: 'value  \n\n' }] }), '```console\nvalue  \n\n```')
})

test('bashOrderedContent: uses a fence longer than embedded backtick runs', () => {
  const text = 'before\n``````\nafter'
  assert.equal(textContent({ content: [{ type: 'text', text }] }), '```````console\nbefore\n``````\nafter\n```````')
})

test('bashOrderedContent: preserves whitespace-only details fallback', () => {
  assert.equal(textContent({ content: [], details: { stdout: ' \n' } }), '```console\n \n```')
})

test('bashResultFields: details/top-level extraction with the shared fallback chain', () => {
  assert.equal(bashResultFields({ details: { stdout: 'a', stderr: 'b' } }).stdout, 'a')
  assert.equal(bashResultFields({ details: { stdout: 'a' }, stdout: 'shadowed' }).stdout, 'a')
  assert.equal(bashResultFields({ stdout: 'top' }).stdout, 'top')
  assert.equal(bashResultFields({ stdout: 'top', details: { output: 'd' } }).stdout, 'top')
  assert.equal(bashResultFields({ details: { output: 'out' } }).stdout, 'out')
  assert.equal(bashResultFields({ output: 'top-out' }).stdout, 'top-out')
  assert.equal(bashResultFields({ details: { stderr: 'd' }, stderr: 'shadowed' }).stderr, 'd')
  assert.equal(bashResultFields({ stderr: 'top-err' }).stderr, 'top-err')
  assert.equal(bashResultFields({}).exitCode, undefined)
  const exitCodes: Array<[unknown, number]> = [
    [{ details: { exitCode: 0 } }, 0],
    [{ exitCode: 2 }, 2],
    // A non-number in an earlier slot no longer shadows a valid later value.
    [{ details: { exitCode: 'x' }, exitCode: 2 }, 2],
    [{ details: { code: 3 } }, 3],
    [{ code: 4 }, 4],
    [{ details: { exitCode: 1 }, code: 5 }, 1],
    [{ exitCode: 6, details: { code: 7 } }, 6]
  ]
  for (const [result, expected] of exitCodes) assert.equal(bashResultFields(result).exitCode, expected)
})

test('bashExitCode: falls back to the error status without a numeric exit', () => {
  assert.equal(bashExitCode({ details: { exitCode: 'x' }, exitCode: 2 }, true), 2)
  assert.equal(bashExitCode({}, true), 1)
  assert.equal(bashExitCode({}, false), 0)
})

const complete = (text: string): BashOutputSnapshot => ({ text })

function truncated(text: string, totalBytes = 500): BashOutputSnapshot {
  return bashOutputSnapshot({
    content: [{ type: 'text', text }],
    details: { truncation: { truncated: true, totalBytes } }
  })
}

function deltaSequence(snapshots: BashOutputSnapshot[]): string[] {
  const deltas: string[] = []
  let previous: BashOutputSnapshot | undefined
  for (const snapshot of snapshots) {
    deltas.push(bashOutputDelta(previous, snapshot))
    previous = snapshot
  }
  return deltas
}

test('bashOutputSnapshot: records text, truncation flag, and valid totalBytes', () => {
  assert.deepEqual(bashOutputSnapshot({ content: [{ type: 'text', text: 'plain\n' }] }), { text: 'plain\n' })
  assert.deepEqual(bashOutputSnapshot({ content: [] }), { text: '' })
  assert.deepEqual(
    bashOutputSnapshot({
      content: [{ type: 'text', text: 'tail\n[truncated]' }],
      details: { truncation: { truncated: true, totalBytes: 16902 } }
    }),
    { text: 'tail\n[truncated]', truncated: true, totalBytes: 16902 }
  )
  assert.deepEqual(
    bashOutputSnapshot({
      content: [{ type: 'text', text: 'tail' }],
      details: { truncation: { truncated: true, totalBytes: -1 } }
    }),
    { text: 'tail', truncated: true }
  )
  // Stale totalBytes smaller than text byte length is dropped so coalescing can still flush on text growth.
  const largeText = 'a'.repeat(1_024)
  assert.deepEqual(
    bashOutputSnapshot({
      content: [{ type: 'text', text: largeText }],
      details: { truncation: { truncated: true, totalBytes: 512 } }
    }),
    { text: largeText, truncated: true }
  )
})

test('bashOutputDelta: prefix appends, empty/identical no-ops, and discontinuous fallback', () => {
  assert.equal(bashOutputDelta(undefined, complete('partial\n')), 'partial\n')
  assert.equal(bashOutputDelta(complete(''), complete('partial\n')), 'partial\n')
  assert.equal(bashOutputDelta(complete('partial\n'), complete('partial\nmore\n')), 'more\n')
  assert.equal(bashOutputDelta(complete('out\npartial'), complete('out\npartial line\n')), ' line\n')
  assert.equal(bashOutputDelta(complete('same\n'), complete('same\n')), '')
  assert.equal(bashOutputDelta(complete('abc\n'), complete('xyz\n')), 'xyz\n')
  assert.equal(bashOutputDelta(complete('anything'), complete('')), '')

  // Truncated snapshot extended with a final annotation appends only the annotation.
  const base = truncated('line5\nline6', 500)
  const annotated = truncated('line5\nline6\n[truncated]', 500)
  assert.equal(bashOutputDelta(base, annotated), '\n[truncated]')

  // First truncated snapshot still emits on v1, while subsequent discontinuous rolling tails suppress duplication.
  assert.equal(bashOutputDelta(undefined, base), 'line5\nline6')
  assert.equal(bashOutputDelta(base, truncated('line6\nline7', 510)), '')
  // Provable byte-gap on truncated prefix suppresses v1 append instead of emitting a misleading suffix.
  assert.equal(bashOutputDelta(truncated('a\nb', 1_000), truncated('a\nbc', 2_000)), '')

  // Contiguous append after an empty truncated tail emits on v1 (v2 still replaces), while a byte gap suppresses v1.
  const emptyTrunc = truncated('', 300_001)
  const contiguousNext = truncated('v\n', 300_003)
  assert.equal(bashOutputDelta(emptyTrunc, contiguousNext), 'v\n')
  assert.deepEqual(bashOutputUpdate(emptyTrunc, contiguousNext), { kind: 'replace', data: 'v\n' })
  assert.equal(bashOutputDelta(emptyTrunc, truncated('v\n', 300_010)), '')
})

test('bashOrderedContent & bashOutputDelta: preserve CRLF bytes across fences and split boundaries', () => {
  assert.equal(
    textContent({ content: [{ type: 'text', text: 'line1\r\nline2\r\n' }] }),
    '```console\nline1\r\nline2\r\n```'
  )
  assert.equal(textContent({ content: [], details: { stdout: 'out\r\n' } }), '```console\nout\r\n```')

  const splitDeltas = deltaSequence([complete('a\r'), complete('a\r\nb\r\n')])
  assert.equal(splitDeltas.join(''), 'a\r\nb\r\n')
})

test('bashOutputUpdate & encodeTerminalOutputBase64: clean incremental deltas append, truncation/discontinuities replace, CRLF preserved', () => {
  const s1 = complete('line1\r\n')
  const s2 = complete('line1\r\nline2\r\n')
  assert.deepEqual(bashOutputUpdate(undefined, s1), { kind: 'append', data: 'line1\r\n' })
  assert.deepEqual(bashOutputUpdate(s1, s2), { kind: 'append', data: 'line2\r\n' })
  assert.deepEqual(bashOutputUpdate(s2, complete('line1\r\nline2\r\n')), { kind: 'append', data: '' })
  assert.equal(Buffer.from(encodeTerminalOutputBase64('line1\r\n'), 'base64').toString('utf8'), 'line1\r\n')

  // Discontinuous non-truncated rewrite falls back to authoritative replace.
  assert.deepEqual(bashOutputUpdate(s2, complete('different output\n')), {
    kind: 'replace',
    data: 'different output\n'
  })

  // Already-truncated first snapshot emits an authoritative replacement.
  const firstTrunc = truncated('line5\nline6', 500)
  assert.deepEqual(bashOutputUpdate(undefined, firstTrunc), { kind: 'replace', data: 'line5\nline6' })

  // Transitioning from complete output into a truncated snapshot replaces.
  assert.deepEqual(bashOutputUpdate(s2, firstTrunc), { kind: 'replace', data: 'line5\nline6' })
  assert.deepEqual(bashOutputUpdate(complete('line5'), firstTrunc), { kind: 'replace', data: 'line5\nline6' })

  // Rolling truncated tail replaces; identical truncated snapshot is a no-op; final annotation appends cleanly.
  const rolled = truncated('line6\nline7', 510)
  assert.deepEqual(bashOutputUpdate(firstTrunc, rolled), { kind: 'replace', data: 'line6\nline7' })
  assert.deepEqual(bashOutputUpdate(rolled, truncated('line6\nline7', 510)), { kind: 'append', data: '' })
  assert.deepEqual(bashOutputUpdate(rolled, truncated('line6\nline7\n[truncated]', 510)), {
    kind: 'append',
    data: '\n[truncated]'
  })

  // Provable byte-gap forces authoritative replace even when next.text starts with previous.text.
  assert.deepEqual(bashOutputUpdate(truncated('a\nb', 1_000), truncated('a\nbc', 2_000)), {
    kind: 'replace',
    data: 'a\nbc'
  })
  assert.deepEqual(bashOutputUpdate(truncated('a\nb', 1_000), truncated('a\nb', 2_000)), {
    kind: 'replace',
    data: 'a\nb'
  })
})
