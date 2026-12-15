import test from 'node:test'
import assert from 'node:assert/strict'
import { resultHasDetailsDiff, ToolCallStateTracker } from '../../src/acp/translate/tool-call-state.js'

test('ToolCallStateTracker: emits minimal deltas, blocks status downgrades and post-terminal edits, and clears locations', () => {
  const tracker = new ToolCallStateTracker()
  const rawInput = { path: 'src/a.ts' }
  const initial = tracker.begin({
    toolCallId: 'tc-1',
    name: 'edit',
    title: 'edit src/a.ts',
    kind: 'edit',
    status: 'pending',
    locations: [{ path: '/repo/src/a.ts', line: 10 }],
    rawInput
  })
  assert.deepEqual(initial, {
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-1',
    name: 'edit',
    title: 'edit src/a.ts',
    kind: 'edit',
    status: 'pending',
    locations: [{ path: '/repo/src/a.ts', line: 10 }],
    rawInput: { path: 'src/a.ts' }
  })

  // Identical fields (including Object.is rawInput) suppress no-op deltas.
  assert.equal(
    tracker.delta('tc-1', {
      status: 'pending',
      title: 'edit src/a.ts',
      kind: 'edit',
      locations: [{ path: '/repo/src/a.ts', line: 10 }],
      rawInput
    }),
    null
  )

  // Distinct rawInput object reference is emitted.
  const nextRawInput = { path: 'src/a.ts' }
  assert.deepEqual(tracker.delta('tc-1', { rawInput: nextRawInput }), {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-1',
    rawInput: nextRawInput
  })

  // Advance status and clear locations explicitly with [].
  assert.deepEqual(tracker.delta('tc-1', { status: 'in_progress', clearLocations: true }), {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-1',
    status: 'in_progress',
    locations: []
  })

  // Repeating clearLocations once cleared is a no-op; status downgrade is ignored.
  assert.equal(tracker.delta('tc-1', { status: 'pending', clearLocations: true }), null)

  // Same rawOutput reference is omitted on subsequent progress deltas; terminal emits once then ignores late edits.
  const sharedOutput = { ok: true }
  assert.deepEqual(tracker.delta('tc-1', { rawOutput: sharedOutput }), {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-1',
    rawOutput: sharedOutput
  })
  assert.equal(tracker.delta('tc-1', { rawOutput: sharedOutput }), null)
  assert.deepEqual(tracker.delta('tc-1', { status: 'completed', rawOutput: sharedOutput }), {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-1',
    status: 'completed'
  })
  assert.equal(tracker.delta('tc-1', { status: 'failed', title: 'late' }), null)
  assert.equal(tracker.delta('unknown', { status: 'in_progress' }), null)
})

test('ToolCallStateTracker: tracks diff previews and details diff detection', () => {
  const tracker = new ToolCallStateTracker()
  tracker.begin({ toolCallId: 'tc-2', title: 'edit', kind: 'edit', status: 'in_progress' })
  assert.deepEqual(tracker.getDiffPreview('tc-2'), { hadDiffPreview: false, lastDiffContent: undefined })

  const preview = [{ type: 'content' as const, content: { type: 'text' as const, text: '@@ -1 +1 @@' } }]
  tracker.recordDiffPreview('tc-2', preview)
  assert.deepEqual(tracker.getDiffPreview('tc-2'), { hadDiffPreview: true, lastDiffContent: preview })

  tracker.delete('tc-2')
  assert.equal(tracker.getDiffPreview('tc-2'), undefined)

  assert.equal(resultHasDetailsDiff({ details: { diff: '--- a\n+++ b' } }), true)
  assert.equal(resultHasDetailsDiff({ details: { diff: '   ' } }), false)
  assert.equal(resultHasDetailsDiff(null), false)
})

test('ToolCallStateTracker: refreshLocations re-emits unchanged locations while omitting it deduplicates', () => {
  const tracker = new ToolCallStateTracker()
  const locations = [{ path: '/repo/new.txt' }]
  tracker.begin({
    toolCallId: 'tc-refresh',
    name: 'write',
    title: 'write',
    kind: 'edit',
    status: 'in_progress',
    locations
  })

  // Unchanged locations are suppressed by default.
  assert.equal(tracker.delta('tc-refresh', { locations: [{ path: '/repo/new.txt' }] }), null)

  // Explicit refreshLocations forces re-emission even when locationsKey matches.
  assert.deepEqual(
    tracker.delta('tc-refresh', {
      locations: [{ path: '/repo/new.txt' }],
      refreshLocations: true
    }),
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-refresh',
      locations: [{ path: '/repo/new.txt' }]
    }
  )

  // Subsequent delta without refreshLocations continues deduplicating.
  assert.equal(tracker.delta('tc-refresh', { locations: [{ path: '/repo/new.txt' }] }), null)

  // refreshLocations with an empty locations array does not emit.
  assert.equal(tracker.delta('tc-refresh', { locations: [], refreshLocations: true }), null)

  // Explicit clearLocations after a refresh still clears locations to [].
  assert.deepEqual(tracker.delta('tc-refresh', { clearLocations: true }), {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-refresh',
    locations: []
  })

  // refreshLocations works on terminal transition too, and late post-terminal refreshes are ignored.
  assert.deepEqual(
    tracker.delta('tc-refresh', {
      status: 'completed',
      locations: [{ path: '/repo/new.txt' }],
      refreshLocations: true
    }),
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-refresh',
      status: 'completed',
      locations: [{ path: '/repo/new.txt' }]
    }
  )
  assert.equal(
    tracker.delta('tc-refresh', {
      locations: [{ path: '/repo/new.txt' }],
      refreshLocations: true
    }),
    null
  )
})
