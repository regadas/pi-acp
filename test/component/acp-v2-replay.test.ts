import test from 'node:test'
import assert from 'node:assert/strict'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type { PiAcpAgent } from '../../src/acp/agent.js'
import { replayUpdate } from '../../src/acp/replay-entry-id.js'
import type { PiAcpSession } from '../../src/acp/session.js'
import {
  FakePiRpcProcess,
  FakeSessionStore,
  type Update,
  connectV2,
  connectV2Gated,
  createTempDir,
  fakeState,
  initializeV2,
  stubPiSpawn,
  waitFor,
  withStubbedSpawn,
  withTempStore,
  withTimeout
} from '../helpers/v2-harness.js'

test('v2 resume with replayFrom start replays history through the v2 shapes', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('s1', sessionFile))
  // pi history snapshot: one user and one assistant message on the active branch.
  proc.entrySnapshot = {
    entries: [
      { id: 'e1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'Hello' } },
      {
        id: 'e2',
        parentId: 'e1',
        timestamp: '',
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Hi there' }] }
      }
    ],
    leafId: 'e2'
  }

  // The store mapping the restore resolves through (the v1 component tests
  // inject the same seam).
  const { conn, updates, received } = connectV2(
    undefined,
    new FakeSessionStore({
      sessionId: 's1',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )
  try {
    await initializeV2(conn)

    const resumed = await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: cwd,
        replayFrom: { type: 'start' }
      }),
      'session/resume'
    )
    assert.ok(resumed.configOptions?.some(option => option.configId === 'model'))

    const userMessages = received('user_message')
    assert.equal(userMessages.length, 1)
    assert.deepEqual((userMessages[0]!.update as { content: Array<{ type: string; text: string }> }).content, [
      { type: 'text', text: 'Hello' }
    ])

    const agentMessages = received('agent_message')
    assert.equal(agentMessages.length, 1)
    assert.deepEqual((agentMessages[0]!.update as { content: Array<{ type: string; text: string }> }).content, [
      { type: 'text', text: 'Hi there' }
    ])
    assert.match((userMessages[0]!.update as { messageId: string }).messageId, /^replay:/)
    assert.notEqual(
      (userMessages[0]!.update as { messageId: string }).messageId,
      (agentMessages[0]!.update as { messageId: string }).messageId
    )

    // replay_complete follows all replayed updates and precedes the current-state snapshot.
    const replayCompletes = received('replay_complete')
    assert.equal(replayCompletes.length, 1, 'exactly one replay_complete after replay')
    const idle = received('state_update').find(update => (update.update as { state: string }).state === 'idle')
    assert.ok(idle, 'idle snapshot after resume')
    assert.ok(updates.indexOf(replayCompletes[0]!) > updates.indexOf(agentMessages[0]!))
    assert.ok(updates.indexOf(idle!) > updates.indexOf(replayCompletes[0]!))
    assert.ok((resumed.availableCommands?.length ?? 0) > 0, 'session/resume returns availableCommands')
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(received('available_commands_update').length, 0, 'no duplicate immediate command notification')
  } finally {
    conn.close()
  }
})

test("v2: a rejected overlapping resume preserves the active replay's buffered final entry", async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('s1', sessionFile))
  // pi history snapshot: one user and one assistant message on the active branch.
  proc.entrySnapshot = {
    entries: [
      { id: 'e1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'Hello' } },
      {
        id: 'e2',
        parentId: 'e1',
        timestamp: '',
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Hi there' }] }
      }
    ],
    leafId: 'e2'
  }
  // Park the winning load between its replay and its completion: its
  // post-replay configuration RPC stays pending, the exact window a racing
  // resume can land in.
  let releaseModels: (() => void) | undefined
  ;(proc as unknown as { getAvailableModels: () => Promise<unknown> }).getAvailableModels = () =>
    new Promise(resolve => {
      releaseModels = () => resolve({ models: [] })
    })

  const { conn, received } = connectV2(
    undefined,
    new FakeSessionStore({
      sessionId: 's1',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )
  try {
    await initializeV2(conn)

    const first = withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: cwd,
        replayFrom: { type: 'start' }
      }),
      'winning resume'
    )
    // The buffered final entry is the assistant message; the user message
    // upsert proves the replay ran and flushed the first entry.
    await waitFor(() => received('user_message').length === 1, 'first replay to flush its first entry')

    // An overlapping resume with a wrong (but existing) cwd fails validation
    // and rejects without ever superseding the parked load.
    const wrongCwd = createTempDir(t, 'pi-acp-v2-wrong-cwd-')
    await assert.rejects(
      withTimeout(
        conn.agent.request(v2.methods.agent.session.resume, {
          sessionId: 's1',
          cwd: wrongCwd,
          replayFrom: { type: 'start' }
        }),
        'rejected resume'
      ),
      (err: unknown) => {
        const error = err as { code?: number; message?: string }
        assert.equal(error.code, -32602)
        assert.match(String(error.message), /cwd does not match/)
        return true
      }
    )

    releaseModels!()
    await first

    const agentMessages = received('agent_message')
    assert.equal(agentMessages.length, 1, 'the buffered final entry survived the rejected resume')
    const flush = agentMessages[0]!.update as { messageId?: string; content?: Array<{ type: string; text: string }> }
    assert.equal(flush.messageId, 'replay:e2')
    assert.deepEqual(flush.content, [{ type: 'text', text: 'Hi there' }])
  } finally {
    conn.close()
  }
})

test('v2 replay: one message per retained entry, deterministic ids, and repeat replays replace instead of duplicating', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('s1', sessionFile))
  proc.terminateOnDispose = true
  // Two adjacent user entries — the second carries text and an image —
  // followed by an assistant entry.
  proc.entrySnapshot = {
    entries: [
      { id: 'e1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'Hello' } },
      {
        id: 'e2',
        parentId: 'e1',
        timestamp: '',
        type: 'message',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Second' },
            { type: 'image', data: 'aGk=', mimeType: 'image/png' }
          ]
        }
      },
      {
        id: 'e3',
        parentId: 'e2',
        timestamp: '',
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Hi there' }] }
      }
    ],
    leafId: 'e3'
  }

  const { conn, updates } = connectV2(
    undefined,
    new FakeSessionStore({
      sessionId: 's1',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )
  // Message upserts captured per replay window, waiting for each window's
  // messages to arrive so notification delivery lag cannot mix the windows.
  const isUpsert = (update: Update) =>
    update.update.sessionUpdate === 'user_message' ||
    update.update.sessionUpdate === 'agent_message' ||
    update.update.sessionUpdate === 'agent_thought'
  const windowUpserts = async (replay: () => Promise<unknown>): Promise<Array<Record<string, unknown>>> => {
    const from = updates.length
    await withTimeout(replay(), 'replay')
    await waitFor(() => updates.slice(from).filter(isUpsert).length >= 3, 'replayed messages')
    return updates
      .slice(from)
      .filter(isUpsert)
      .map(update => update.update as Record<string, unknown>)
  }
  try {
    await initializeV2(conn)

    const replay = () =>
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: cwd,
        replayFrom: { type: 'start' }
      })

    const first = await windowUpserts(replay)
    const second = await windowUpserts(replay)

    // One message per retained entry: the text+image entry is a single user
    // message carrying both blocks, adjacent user entries stay separate
    // messages, and the ids are the entries' identities.
    assert.deepEqual(first, [
      { sessionUpdate: 'user_message', messageId: 'replay:e1', content: [{ type: 'text', text: 'Hello' }] },
      {
        sessionUpdate: 'user_message',
        messageId: 'replay:e2',
        content: [
          { type: 'text', text: 'Second' },
          { type: 'image', data: 'aGk=', mimeType: 'image/png' }
        ]
      },
      { sessionUpdate: 'agent_message', messageId: 'replay:e3', content: [{ type: 'text', text: 'Hi there' }] }
    ])
    // Replaying the same history again re-sends it under the same ids: v2
    // message upserts replace a message's content as a whole, so the client
    // ends up with one copy instead of a duplicate — chunk updates, which
    // append, must never carry the replayed history.
    assert.deepEqual(second, first)
    assert.equal(
      updates.filter(update => update.update.sessionUpdate.endsWith('_chunk')).length,
      0,
      'replayed history never arrives as chunk updates'
    )
  } finally {
    conn.close()
  }
})

test('v2 replay: overlapping resume windows keep the replay translation until the last window closes', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('s1', sessionFile))
  proc.terminateOnDispose = true
  proc.entrySnapshot = {
    entries: [
      { id: 'e1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'Hello' } },
      {
        id: 'e2',
        parentId: 'e1',
        timestamp: '',
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Hi there' }] }
      }
    ],
    leafId: 'e2'
  }

  // Hold the first load inside replay until the second load enters replay so
  // both replay windows deterministically overlap under per-task dispatch.
  let entryReads = 0
  let releaseFirstRead: () => void = () => {}
  const firstReadGate = new Promise<void>(resolve => {
    releaseFirstRead = resolve
  })
  const originalGetEntries = proc.getEntries.bind(proc)
  ;(proc as unknown as { getEntries: () => Promise<unknown> }).getEntries = async () => {
    entryReads += 1
    if (entryReads === 1) await firstReadGate
    else releaseFirstRead()
    return originalGetEntries()
  }

  const { conn, updates } = connectV2(
    undefined,
    new FakeSessionStore({
      sessionId: 's1',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )
  try {
    await initializeV2(conn)

    // Two concurrent resume-with-replay requests: the engine admits one
    // load and supersedes the other, but both replay windows are open while
    // they settle — the loser's window end must not close the winner's.
    const [first, second] = await Promise.allSettled([
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: cwd,
        replayFrom: { type: 'start' }
      }),
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: cwd,
        replayFrom: { type: 'start' }
      })
    ])
    assert.equal(
      [first, second].filter(result => result.status === 'fulfilled').length,
      1,
      'exactly one load wins; the superseded one rejects'
    )
    await waitFor(
      () => updates.filter(update => update.update.sessionUpdate === 'user_message').length >= 1,
      'replayed user message'
    )
    // Whatever settled, the replayed history arrived as message upserts with
    // replay ids — an early window close would have re-shaped it as live
    // chunk updates with fresh UUID ids.
    const replayed = updates.filter(update =>
      ['user_message', 'agent_message', 'agent_thought'].includes(update.update.sessionUpdate)
    )
    // The winner's history arrived intact — full content, exactly once per
    // entry, not a merge with the superseded window's buffered partial.
    assert.deepEqual(
      replayed.map(update => update.update),
      [
        { sessionUpdate: 'user_message', messageId: 'replay:e1', content: [{ type: 'text', text: 'Hello' }] },
        { sessionUpdate: 'agent_message', messageId: 'replay:e2', content: [{ type: 'text', text: 'Hi there' }] }
      ]
    )
    assert.equal(
      updates.filter(update => update.update.sessionUpdate.endsWith('_chunk')).length,
      0,
      'replayed history never arrives as chunk updates'
    )
    assert.equal(
      updates.filter(update => update.update.sessionUpdate === 'replay_complete').length,
      1,
      'superseded replay emits no replay_complete; winner emits it exactly once'
    )
  } finally {
    conn.close()
  }
})

test('v2 replay: a window opened while an older window finalizes still emits its full buffered history', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('s1', sessionFile))
  proc.terminateOnDispose = true
  // One buffered entry per window, flushed only by its window's finalizer.
  proc.entrySnapshot = {
    entries: [
      { id: 'a1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'Older history' } }
    ],
    leafId: 'a1'
  }

  // The older window's load fails AFTER its replay (its post-replay
  // configuration read throws), so its window finalizes from a rejection with
  // its entry buffered and its session evicted — the newer window then
  // restores without a teardown in between. The second configuration read
  // (the newer window's, after its replay) is held: the newer window pauses
  // with its history fully buffered while the older window's final upsert
  // write is still blocked by the gate.
  let configReads = 0
  let releaseConfigRead: () => void = () => {}
  const configRead = new Promise<void>(resolve => {
    releaseConfigRead = resolve
  })
  const originalModels = proc.getAvailableModels.bind(proc)
  ;(proc as unknown as { getAvailableModels: () => Promise<unknown> }).getAvailableModels = async () => {
    configReads += 1
    if (configReads === 1) throw new Error('older window load fails after its replay')
    if (configReads === 2) await configRead
    return originalModels()
  }

  const { conn, updates, received, gate } = connectV2Gated(
    undefined,
    new FakeSessionStore({ sessionId: 's1', cwd: cwd, sessionFile: sessionFile, updatedAt: new Date().toISOString() })
  )
  try {
    await initializeV2(conn)

    const resume = () =>
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: cwd,
        replayFrom: { type: 'start' }
      })

    gate.block()
    const older = resume()
    await waitFor(() => gate.attempted.includes('user_message'), 'older window final upsert attempted')

    proc.entrySnapshot = {
      entries: [
        {
          id: 'b1',
          parentId: null,
          timestamp: '',
          type: 'message',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Winner full history' }] }
        }
      ],
      leafId: 'b1'
    }
    const newer = resume()
    await waitFor(() => configReads === 2, 'newer window paused at its configuration read')

    // The older window's final upsert write completes; its finalizer's
    // cleanup runs in that resolution — it must not erase the newer window's
    // buffered entry.
    gate.release()
    // The older window must fail from its replayed configuration read, not
    // hang: the matcher excludes withTimeout's own rejection.
    await assert.rejects(
      () => withTimeout(older, 'older resume'),
      (err: unknown) => !/timed out/.test(String((err as Error)?.message))
    )
    releaseConfigRead()
    const newerResponse = await withTimeout(newer, 'newer resume')
    assert.ok(
      newerResponse.configOptions?.some(option => option.configId === 'model'),
      'newer resume succeeded'
    )

    await waitFor(() => received('agent_message').length >= 1, 'newer window buffered history emitted')
    // The older window's flushed history arrived (the write the newer
    // window raced)...
    assert.deepEqual(
      received('user_message').map(update => update.update),
      [{ sessionUpdate: 'user_message', messageId: 'replay:a1', content: [{ type: 'text', text: 'Older history' }] }]
    )
    // ...and the newer window — the winner, whose resume succeeded — still
    // emitted its FULL buffered history, not an empty or partial message.
    assert.deepEqual(
      received('agent_message').map(update => update.update),
      [
        {
          sessionUpdate: 'agent_message',
          messageId: 'replay:b1',
          content: [{ type: 'text', text: 'Winner full history' }]
        }
      ]
    )
    assert.equal(
      updates.filter(update => update.update.sessionUpdate.endsWith('_chunk')).length,
      0,
      'replayed history never arrives as chunk updates'
    )
    // Let the resumed session's deferred publications settle on the open wire
    // instead of racing the test's close.
    await new Promise(resolve => setTimeout(resolve, 25))
  } finally {
    conn.close()
  }
})

test('v2 replay of an interleaved entry: one message re-emitting ALL its text across the tool call', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('s1', sessionFile))
  proc.terminateOnDispose = true
  // One assistant entry whose text is interrupted by a tool call, plus the
  // tool's result entry.
  proc.entrySnapshot = {
    entries: [
      {
        id: 'e1',
        parentId: null,
        timestamp: '',
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Hello ' },
            { type: 'toolCall', id: 't1', name: 'bash' },
            { type: 'text', text: ' world' }
          ]
        }
      },
      {
        id: 'e2',
        parentId: 'e1',
        timestamp: '',
        type: 'message',
        message: { role: 'toolResult', toolCallId: 't1', toolName: 'bash', content: 'done', isError: false }
      }
    ],
    leafId: 'e2'
  }

  const { conn, updates } = connectV2(
    undefined,
    new FakeSessionStore({
      sessionId: 's1',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )
  try {
    await initializeV2(conn)

    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: cwd,
        replayFrom: { type: 'start' }
      }),
      'resume'
    )
    await waitFor(
      () => updates.filter(update => update.update.sessionUpdate === 'agent_message').length >= 2,
      'replayed agent messages'
    )

    // The interleaved entry emits its text before the tool call and then
    // re-emits the FULL cumulative content — the trailing text must not
    // replace the earlier run away.
    const upserts = updates
      .filter(update => update.update.sessionUpdate === 'agent_message')
      .map(update => update.update as { messageId: string; content: Array<{ type: string; text?: string }> })
    assert.equal(upserts.length, 2)
    assert.equal(upserts[0]!.messageId, 'replay:e1')
    assert.deepEqual(upserts[0]!.content, [{ type: 'text', text: 'Hello ' }])
    assert.equal(upserts[1]!.messageId, 'replay:e1')
    assert.deepEqual(upserts[1]!.content, [
      { type: 'text', text: 'Hello ' },
      { type: 'text', text: ' world' }
    ])
    // The first run precedes the tool call; the full re-emission follows it.
    const wire = updates.map(update => update.update.sessionUpdate)
    assert.ok(wire.indexOf('agent_message') < wire.indexOf('tool_call_update'))
    assert.ok(wire.lastIndexOf('agent_message') > wire.indexOf('tool_call_update'))
    assert.equal(
      updates.filter(update => update.update.sessionUpdate.endsWith('_chunk')).length,
      0,
      'replayed history never arrives as chunk updates'
    )
  } finally {
    conn.close()
  }
})

test('v2 replay_complete: emitted once on empty replay, omitted when replayFrom is absent/null or on failed/superseded replay, and buffers live updates safely', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-rc-1', sessionFile))
  proc.terminateOnDispose = true
  proc.entrySnapshot = { entries: [], leafId: null }

  const store = new FakeSessionStore({
    sessionId: 'v2-rc-1',
    cwd: cwd,
    sessionFile: sessionFile,
    updatedAt: new Date().toISOString()
  })

  const { conn, updates, received } = connectV2(undefined, store)
  try {
    await initializeV2(conn)

    // 1. Empty replay still emits replay_complete once before state_update.
    const emptyResumed = await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 'v2-rc-1',
        cwd: cwd,
        replayFrom: { type: 'start' }
      }),
      'empty replay resume'
    )
    assert.ok((emptyResumed.availableCommands?.length ?? 0) > 0)
    assert.deepEqual(
      updates.map(u => u.update.sessionUpdate),
      ['replay_complete', 'state_update']
    )

    // 2. Omitting replayFrom or passing null MUST NOT emit replay_complete.
    updates.length = 0
    const noReplayOmitted = await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 'v2-rc-1',
        cwd: cwd
      }),
      'resume without replayFrom'
    )
    assert.ok((noReplayOmitted.availableCommands?.length ?? 0) > 0)
    assert.equal(received('replay_complete').length, 0)
    assert.deepEqual(
      updates.map(u => u.update.sessionUpdate),
      ['state_update']
    )

    updates.length = 0
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 'v2-rc-1',
        cwd: cwd,
        replayFrom: null
      }),
      'resume with null replayFrom'
    )
    assert.equal(received('replay_complete').length, 0)
    assert.deepEqual(
      updates.map(u => u.update.sessionUpdate),
      ['state_update']
    )

    // 3. Live updates arriving mid-replay never deadlock lastEmit and flush strictly after replay_complete + state_update.
    updates.length = 0
    proc.entrySnapshot = {
      entries: [
        { id: 'e1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'Replayed' } }
      ],
      leafId: 'e1'
    }
    const origGetEntries = proc.getEntries.bind(proc)
    ;(proc as unknown as { getEntries: (cb?: () => void) => Promise<unknown> }).getEntries = async cb => {
      // Emit a live notice directly on the restored session while get_entries is running.
      proc.emit({
        type: 'extension_ui_request',
        id: 'live-notify',
        method: 'notify',
        message: 'Live notice during replay',
        notifyType: 'info'
      })
      return origGetEntries(cb)
    }

    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 'v2-rc-1',
        cwd: cwd,
        replayFrom: { type: 'start' }
      }),
      'replay with live notice'
    )
    const seq = updates.map(u => u.update.sessionUpdate)
    const msgIdx = seq.indexOf('user_message')
    const completeIdx = seq.indexOf('replay_complete')
    const stateIdx = seq.indexOf('state_update')
    const noticeIdx = seq.indexOf('notice')
    assert.ok(msgIdx >= 0 && completeIdx > msgIdx && stateIdx > completeIdx, `unexpected order: ${seq.join(',')}`)
    assert.ok(noticeIdx > stateIdx, `live notice leaked ahead of replay_complete/state_update: ${seq.join(',')}`)
    assert.equal(received('replay_complete').length, 1)

    // 4. Failed replay never emits replay_complete.
    updates.length = 0
    ;(proc as unknown as { getEntries: () => Promise<unknown> }).getEntries = async () => {
      throw new Error('entries failed')
    }
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.resume, {
            sessionId: 'v2-rc-1',
            cwd: cwd,
            replayFrom: { type: 'start' }
          }),
          'failing replay'
        ),
      (err: unknown) => (err as { code?: number }).code === -32603
    )
    assert.equal(received('replay_complete').length, 0)
  } finally {
    conn.close()
  }
})

test('v2 replay: overlapping replay A blocked on wire finalization superseded by replay B emits no stray replay_complete', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-sup-fin', sessionFile))
  proc.terminateOnDispose = true
  let getEntriesCalls = 0
  const origGetEntries = proc.getEntries.bind(proc)
  proc.getEntries = async () => {
    getEntriesCalls += 1
    return origGetEntries()
  }
  proc.entrySnapshot = {
    entries: [{ id: 'a1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'A' } }],
    leafId: 'a1'
  }

  const { conn, updates, received, gate } = connectV2Gated(
    undefined,
    new FakeSessionStore({
      sessionId: 'v2-sup-fin',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )
  try {
    await initializeV2(conn)

    const resume = () =>
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 'v2-sup-fin',
        cwd: cwd,
        replayFrom: { type: 'start' }
      })

    // Replay A runs through replay + config + commands and blocks on the wire
    // inside flushReplayEntry (before replay_complete) while holding activeLoads.
    gate.block()
    const replayA = resume()
    await waitFor(() => gate.attempted.includes('user_message'), 'replay A blocked on wire finalization')

    // Replay B supersedes A while A is still blocked on its final entry write.
    proc.entrySnapshot = {
      entries: [
        {
          id: 'b1',
          parentId: null,
          timestamp: '',
          type: 'message',
          message: { role: 'assistant', content: [{ type: 'text', text: 'B winner' }] }
        }
      ],
      leafId: 'b1'
    }
    const replayB = resume()
    await waitFor(() => getEntriesCalls >= 2, 'replay B superseded replay A and started replaying')

    gate.release()
    await assert.rejects(
      () => withTimeout(replayA, 'superseded replay A'),
      (err: unknown) => (err as { code?: number }).code === -32800
    )
    const winnerRes = await withTimeout(replayB, 'winning replay B')
    assert.ok(winnerRes.configOptions?.some(option => option.configId === 'model'))

    const seq = updates.map(u => u.update.sessionUpdate)
    assert.equal(received('replay_complete').length, 1, 'only winner B emits replay_complete')
    assert.equal(received('state_update').length, 1, 'only winner B emits post-replay state_update')
    assert.ok(
      seq.indexOf('agent_message') < seq.indexOf('replay_complete') &&
        seq.indexOf('replay_complete') < seq.indexOf('state_update'),
      `replay_complete must follow winner B history and precede state_update: ${seq.join(',')}`
    )
  } finally {
    conn.close()
  }
})

test('v2 validation-rejected resume does not split live currentMessage or drop buffered live updates of an overlapping replay', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-val-rej', sessionFile))
  proc.terminateOnDispose = true
  const wrongCwd = createTempDir(t, 'pi-acp-v2-wrong-')
  const store = new FakeSessionStore({
    sessionId: 'v2-val-rej',
    cwd: cwd,
    sessionFile: sessionFile,
    updatedAt: new Date().toISOString()
  })

  const { conn, updates, received } = connectV2(undefined, store)
  try {
    await initializeV2(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: cwd }), 'session/new')

    // 1. Live streaming turn: validation-rejected resumes must not split currentMessage.
    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-val-rej',
      prompt: [{ type: 'text', text: 'stream' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatched')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Part 1 ' } })
    await waitFor(() => received('agent_message_chunk').length === 1, 'first live chunk')

    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.resume, {
            sessionId: 'v2-val-rej',
            cwd: wrongCwd,
            replayFrom: { type: 'start' }
          }),
          'wrong-cwd resume'
        ),
      (err: unknown) => (err as { code?: number }).code === -32602
    )
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.resume, {
            sessionId: 'v2-val-rej',
            cwd: cwd,
            mcpServers: [{ type: 'stdio', name: 'bad name!', command: '/usr/bin/bad', args: [] }],
            replayFrom: { type: 'start' }
          }),
          'mcpServers resume'
        ),
      (err: unknown) => (err as { code?: number }).code === -32602
    )

    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Part 2' } })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(prompt, 'live prompt')

    const chunks = received('agent_message_chunk')
    assert.equal(chunks.length, 2)
    assert.equal(
      (chunks[0]!.update as { messageId: string }).messageId,
      (chunks[1]!.update as { messageId: string }).messageId,
      'validation-rejected resumes must not split live currentMessage'
    )

    // 2. Overlapping a completing replay: validation-rejected resume preserves both buffered replay entry and buffered live updates.
    updates.length = 0
    proc.entrySnapshot = {
      entries: [
        { id: 'e1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'First' } },
        {
          id: 'e2',
          parentId: 'e1',
          timestamp: '',
          type: 'message',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Second' }] }
        }
      ],
      leafId: 'e2'
    }
    let releaseModels: (() => void) | undefined
    const origGetEntries = proc.getEntries.bind(proc)
    ;(proc as unknown as { getEntries: (cb?: () => void) => Promise<unknown> }).getEntries = async cb => {
      proc.emit({
        type: 'extension_ui_request',
        id: 'n1',
        method: 'notify',
        message: 'Buffered live notice',
        notifyType: 'info'
      })
      return origGetEntries(cb)
    }
    const origModels = proc.getAvailableModels.bind(proc)
    ;(proc as unknown as { getAvailableModels: () => Promise<unknown> }).getAvailableModels = () =>
      new Promise(resolve => {
        releaseModels = () => resolve(origModels())
      })

    const validReplay = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId: 'v2-val-rej',
      cwd: cwd,
      replayFrom: { type: 'start' }
    })
    await waitFor(() => releaseModels !== undefined, 'valid replay parked on getAvailableModels')

    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.resume, {
            sessionId: 'v2-val-rej',
            cwd: wrongCwd,
            replayFrom: { type: 'start' }
          }),
          'wrong-cwd overlapping resume'
        ),
      (err: unknown) => (err as { code?: number }).code === -32602
    )

    releaseModels!()
    await withTimeout(validReplay, 'valid replay completes')

    const seq = updates.map(u => u.update.sessionUpdate)
    assert.deepEqual(seq, ['user_message', 'agent_message', 'replay_complete', 'state_update', 'notice'])
  } finally {
    conn.close()
  }
})

test('v2 replay: completed bash toolResult and bashExecution with empty output emit explicit output: { data: "" }', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-bash-empty', sessionFile))
  proc.terminateOnDispose = true
  proc.entrySnapshot = {
    entries: [
      {
        id: 'e1',
        parentId: null,
        timestamp: '',
        type: 'message',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'empty-tool', name: 'bash', arguments: { command: 'true' } }]
        }
      },
      {
        id: 'e2',
        parentId: 'e1',
        timestamp: '',
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'empty-tool',
          toolName: 'bash',
          content: [],
          details: { exitCode: 0 },
          isError: false
        }
      },
      {
        id: 'e3',
        parentId: 'e2',
        timestamp: '',
        type: 'message',
        message: {
          role: 'bashExecution',
          command: 'true',
          output: '',
          exitCode: 0,
          cancelled: false
        }
      }
    ],
    leafId: 'e3'
  }

  const { conn, received } = connectV2(
    undefined,
    new FakeSessionStore({
      sessionId: 'v2-bash-empty',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )
  try {
    await initializeV2(conn)
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 'v2-bash-empty',
        cwd: cwd,
        replayFrom: { type: 'start' }
      }),
      'replay empty bash'
    )

    const terms = received('terminal_update').map(u => u.update as v2.TerminalUpdate)
    const emptyToolFinal = terms.find(t => t.terminalId === 'empty-tool' && t.exitStatus != null)
    assert.deepEqual(emptyToolFinal, {
      sessionUpdate: 'terminal_update',
      terminalId: 'empty-tool',
      output: { data: '' },
      exitStatus: { exitCode: 0 }
    })

    const emptyExecFinal = terms.find(t => t.terminalId === 'pi-bash-e3' && t.exitStatus != null)
    assert.deepEqual(emptyExecFinal, {
      sessionUpdate: 'terminal_update',
      terminalId: 'pi-bash-e3',
      output: { data: '' },
      exitStatus: { exitCode: 0 }
    })
  } finally {
    conn.close()
  }
})

test('v2 replay: autonomous custom message arriving during get_entries emits retained replay:<entryId> before replay_complete without duplicating the buffered live copy', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-custom-overlap', sessionFile))
  proc.terminateOnDispose = true
  const preBoundaryCustom = {
    role: 'custom',
    customType: 'background-task',
    display: true,
    content: [
      { type: 'image', data: 'aW1n', mimeType: 'image/png' },
      { type: 'text', text: 'Overlapping custom note' }
    ],
    details: { source: 'extension' },
    timestamp: 1
  }
  const postBoundaryCustom = {
    role: 'custom',
    customType: 'background-task',
    display: true,
    content: [{ type: 'text', text: 'Post-boundary live note' }],
    details: { source: 'extension' },
    timestamp: 2
  }

  ;(proc as unknown as { getEntries: (cb?: () => void) => Promise<unknown> }).getEntries = async cb => {
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'message_end', message: preBoundaryCustom })
    // Let the live emit queue buffer the chunks in V2ClientConnection before snapshot resolution.
    await new Promise(resolve => setImmediate(resolve))
    cb?.()
    // A genuinely new custom message arriving AFTER the snapshot boundary stays live.
    proc.emit({ type: 'message_end', message: postBoundaryCustom })
    return {
      entries: [
        {
          id: 'cm1',
          parentId: null,
          timestamp: new Date(1).toISOString(),
          type: 'custom_message',
          customType: preBoundaryCustom.customType,
          display: true,
          content: preBoundaryCustom.content,
          details: preBoundaryCustom.details
        }
      ],
      leafId: 'cm1'
    }
  }

  const { conn, updates, received } = connectV2(
    undefined,
    new FakeSessionStore({
      sessionId: 'v2-custom-overlap',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )
  try {
    await initializeV2(conn)
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 'v2-custom-overlap',
        cwd: cwd,
        replayFrom: { type: 'start' }
      }),
      'replay with overlapping custom message'
    )

    const seq = updates.map(u => u.update.sessionUpdate)
    const replayMsgIdx = seq.indexOf('agent_message')
    const completeIdx = seq.indexOf('replay_complete')
    const stateIdx = seq.indexOf('state_update')
    const liveChunkIdx = seq.indexOf('agent_message_chunk')

    assert.ok(
      replayMsgIdx >= 0 && completeIdx > replayMsgIdx && stateIdx > completeIdx && liveChunkIdx > stateIdx,
      `expected retained replay:<entryId> before replay_complete and only post-boundary live chunk after: ${seq.join(',')}`
    )

    const replayed = received('agent_message')
    assert.equal(replayed.length, 1)
    assert.deepEqual(replayed[0]!.update, {
      sessionUpdate: 'agent_message',
      messageId: 'replay:cm1',
      content: [
        { type: 'image', data: 'aW1n', mimeType: 'image/png' },
        { type: 'text', text: 'Overlapping custom note' }
      ]
    })

    // Only the post-boundary live custom message arrived as live chunk(s); the overlapping copy was consumed.
    const liveChunks = received('agent_message_chunk')
    assert.equal(liveChunks.length, 1)
    assert.deepEqual((liveChunks[0]!.update as { content: unknown }).content, {
      type: 'text',
      text: 'Post-boundary live note'
    })
  } finally {
    conn.close()
  }
})

test('v2 replay: superseded Replay A parked on disposable proc.pendingRequest never flushes replay:a1 or v2 updates ahead of Replay B', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const procA = new FakePiRpcProcess()
  procA.state = fakeState('v2-sup-pending', sessionFile)
  procA.terminateOnDispose = true
  procA.entrySnapshot = {
    entries: [{ id: 'a1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'A' } }],
    leafId: 'a1'
  }
  procA.getAvailableModels = () => procA.pendingRequest(new Promise(() => {}))

  const procB = new FakePiRpcProcess()
  procB.state = fakeState('v2-sup-pending', sessionFile)
  procB.terminateOnDispose = true
  procB.entrySnapshot = {
    entries: [
      {
        id: 'b1',
        parentId: null,
        timestamp: '',
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'B winner' }] }
      }
    ],
    leafId: 'b1'
  }

  let spawnCount = 0
  stubPiSpawn(t, async () => {
    spawnCount += 1
    return spawnCount === 1 ? procA : procB
  })

  const { conn, updates, received } = connectV2(
    undefined,
    new FakeSessionStore({
      sessionId: 'v2-sup-pending',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )
  try {
    await initializeV2(conn)

    const replayA = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId: 'v2-sup-pending',
      cwd: cwd,
      replayFrom: { type: 'start' }
    })
    await waitFor(() => procA.hasPendingRequests(), 'Replay A parked on procA.pendingRequest')

    // Buffer a v2 prompt echo while Replay A is parked.
    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-sup-pending',
      prompt: [{ type: 'text', text: 'buffered during replay A' }]
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(updates.length, 0, 'neither replay:a1 nor prompt echo should flush while Replay A is parked')

    // Replay B supersedes Replay A; closeSessionResources synchronously rejects procA's pendingRequest before procB spawns.
    const replayB = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId: 'v2-sup-pending',
      cwd: cwd,
      replayFrom: { type: 'start' }
    })

    await assert.rejects(
      () => withTimeout(replayA, 'superseded Replay A'),
      (err: unknown) => {
        const code = (err as { code?: number }).code
        return code === -32603 || code === -32800
      }
    )
    await withTimeout(replayB, 'winning Replay B')
    await withTimeout(prompt, 'buffered prompt settles after Replay B')

    const msgIds = updates.map(u => (u.update as { messageId?: string }).messageId)
    assert.equal(msgIds.includes('replay:a1'), false, 'superseded Replay A must never flush replay:a1')

    const b1Idx = updates.findIndex(u => (u.update as { messageId?: string }).messageId === 'replay:b1')
    const completeIdx = updates.findIndex(u => u.update.sessionUpdate === 'replay_complete')
    const postReplayStateIdx = updates.findIndex((u, i) => i > completeIdx && u.update.sessionUpdate === 'state_update')
    const promptEchoIdx = updates.findIndex(
      u => u.update.sessionUpdate === 'user_message' && (u.update as { messageId?: string }).messageId !== 'replay:a1'
    )
    assert.equal(received('replay_complete').length, 1, 'only Replay B emits replay_complete')
    assert.ok(
      b1Idx >= 0 && completeIdx > b1Idx && postReplayStateIdx > completeIdx && promptEchoIdx > postReplayStateIdx,
      `expected replay:b1 < replay_complete < state_update < buffered v2 prompt echo, got: ${updates
        .map(u => `${u.update.sessionUpdate}:${(u.update as { messageId?: string }).messageId ?? ''}`)
        .join(', ')}`
    )
  } finally {
    conn.close()
  }
})

test('v2 replay: prompt arriving while replaying resume is parked inside restoreSession does not leak echo or running ahead of replay_complete', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-prompt-in-restore', sessionFile))
  proc.terminateOnDispose = true
  proc.entrySnapshot = {
    entries: [
      {
        id: 'h1',
        parentId: null,
        timestamp: '',
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Restored history' }] }
      }
    ],
    leafId: 'h1'
  }

  let releaseGetState: (() => void) | undefined
  const origGetState = proc.getState.bind(proc)
  proc.getState = () =>
    new Promise(resolve => {
      releaseGetState = () => resolve(origGetState())
    })

  const { conn, updates } = connectV2(
    undefined,
    new FakeSessionStore({
      sessionId: 'v2-prompt-in-restore',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )
  try {
    await initializeV2(conn)

    const replaying = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId: 'v2-prompt-in-restore',
      cwd: cwd,
      replayFrom: { type: 'start' }
    })
    await waitFor(() => releaseGetState !== undefined, 'replaying resume parked inside restoreSession')

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-prompt-in-restore',
      prompt: [{ type: 'text', text: 'arrived during restoreSession' }]
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(
      updates.length,
      0,
      'prompt echo and running state must not leak ahead of replay while parked inside restoreSession'
    )

    // Allow subsequent getState calls (e.g. getSessionConfiguration) to resolve immediately.
    proc.getState = origGetState
    releaseGetState!()

    await withTimeout(replaying, 'replaying resume completes')
    await withTimeout(prompt, 'prompt settles')

    const h1Idx = updates.findIndex(u => (u.update as { messageId?: string }).messageId === 'replay:h1')
    const completeIdx = updates.findIndex(u => u.update.sessionUpdate === 'replay_complete')
    const postReplayStateIdx = updates.findIndex((u, i) => i > completeIdx && u.update.sessionUpdate === 'state_update')
    const promptEchoIdx = updates.findIndex(u => u.update.sessionUpdate === 'user_message')
    assert.ok(
      h1Idx >= 0 && completeIdx > h1Idx && postReplayStateIdx > completeIdx && promptEchoIdx > postReplayStateIdx,
      `expected replay:h1 < replay_complete < post-replay state_update < prompt echo, got: ${updates
        .map(u => u.update.sessionUpdate)
        .join(', ')}`
    )
  } finally {
    conn.close()
  }
})

test('v2 replay: once replay_complete is emitted under backpressure, state_update follows and resume commits without orphan error', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-commit-final', sessionFile))
  proc.terminateOnDispose = true
  proc.entrySnapshot = { entries: [], leafId: null }

  const { conn, updates, received, gate } = connectV2Gated(
    undefined,
    new FakeSessionStore({
      sessionId: 'v2-commit-final',
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )
  try {
    await initializeV2(conn)

    gate.block()
    const replaying = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId: 'v2-commit-final',
      cwd: cwd,
      replayFrom: { type: 'start' }
    })
    await waitFor(() => gate.attempted.includes('replay_complete'), 'replay_complete emitted and gated on wire')

    // Intervening close bumps loadGeneration while replay_complete is in flight on the wire.
    const closing = conn.agent.request(v2.methods.agent.session.close, { sessionId: 'v2-commit-final' })
    await new Promise(resolve => setTimeout(resolve, 20))

    gate.release()
    const resumed = await withTimeout(replaying, 'committed replay resume resolves')
    assert.ok(resumed.configOptions?.some(option => option.configId === 'model'))
    assert.deepEqual(await withTimeout(closing, 'close drains committed replay'), {})

    const seq = updates.map(u => u.update.sessionUpdate)
    assert.equal(received('replay_complete').length, 1)
    assert.equal(received('state_update').length, 1)
    assert.deepEqual(seq, ['replay_complete', 'state_update'])
  } finally {
    conn.close()
  }
})

test('v2 replay: stale sendLoadUpdate queued behind a blocked lastEmit write is dropped after supersede without corrupting winner accumulators', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const sessionId = 'v2-stale-lastemit'
  const procA = new FakePiRpcProcess()
  procA.state = fakeState(sessionId, sessionFile)
  procA.terminateOnDispose = true
  procA.entrySnapshot = {
    entries: [
      { id: 'shared', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'stale A' } }
    ],
    leafId: 'shared'
  }

  const procC = new FakePiRpcProcess()
  procC.state = fakeState(sessionId, sessionFile)
  procC.terminateOnDispose = true
  procC.entrySnapshot = {
    entries: [
      { id: 'shared', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'winner C' } }
    ],
    leafId: 'shared'
  }

  let releaseCModels: (() => void) | undefined
  const origCModels = procC.getAvailableModels.bind(procC)
  procC.getAvailableModels = () =>
    new Promise(resolve => {
      releaseCModels = () => resolve(origCModels())
    })

  let spawnCount = 0
  stubPiSpawn(t, async () => {
    spawnCount += 1
    return spawnCount === 1 ? procA : procC
  })

  let agentRef: PiAcpAgent | null = null
  const { conn, updates, received, gate } = connectV2Gated(
    agent => {
      agentRef = agent
    },
    new FakeSessionStore({
      sessionId,
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )

  let sendUpdateCalls = 0
  const origGetEntriesA = procA.getEntries.bind(procA)
  procA.getEntries = async () => {
    gate.block()
    const sessionA = (
      agentRef as unknown as { sessions: { maybeGet(id: string): PiAcpSession | undefined } }
    ).sessions.maybeGet(sessionId)
    assert.ok(sessionA, 'sessionA must be registered before getEntries')
    const origSend = sessionA.sendSessionUpdate.bind(sessionA)
    sessionA.sendSessionUpdate = (params, opts) => {
      sendUpdateCalls += 1
      return origSend(params, opts)
    }
    const blockerUpdate = {
      sessionUpdate: 'tool_call' as const,
      toolCallId: 'blocker',
      title: 'blocker',
      kind: 'other' as const,
      status: 'pending' as const,
      [replayUpdate]: true
    }
    void sessionA.sendSessionUpdate({ sessionId, update: blockerUpdate })
    // Queue an ordinary live Pi notice on sessionA behind the blocked lastEmit write.
    procA.emit({
      type: 'extension_ui_request',
      id: 'stale-notify-a',
      method: 'notify',
      message: 'Stale notice from retired A',
      notifyType: 'info'
    })
    return origGetEntriesA()
  }

  try {
    await initializeV2(conn)

    const resume = () =>
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd: cwd,
        replayFrom: { type: 'start' }
      })

    // Replay A parks an earlier write on sessionA.lastEmit and queues sendLoadUpdate('stale A') behind it.
    const replayA = resume()
    await waitFor(
      () => gate.attempted.includes('tool_call_update') && sendUpdateCalls >= 2,
      'Replay A queued sendLoadUpdate behind blocked lastEmit write'
    )

    // Replay B supersedes A, evicts sessionA from sessions, and waits on sessionA.shutdown().
    const replayB = resume()
    await waitFor(() => procA.isDisposed(), 'Replay B evicted sessionA and entered shutdown')

    // Replay C supersedes B, spawns procC, and accumulates 'winner C' under replay:shared before pausing.
    const replayC = resume()
    await waitFor(() => releaseCModels !== undefined, 'Replay C replayed winner C into active accumulators')

    // Unblock sessionA.lastEmit while Replay C owns replayOwner: Replay A's queued update must be dropped.
    gate.release()
    await assert.rejects(
      () => withTimeout(replayA, 'superseded Replay A'),
      (err: unknown) => (err as { code?: number }).code === -32800
    )
    await assert.rejects(
      () => withTimeout(replayB, 'superseded Replay B'),
      (err: unknown) => (err as { code?: number }).code === -32800
    )

    releaseCModels!()
    const winnerRes = await withTimeout(replayC, 'winning Replay C')
    assert.ok(winnerRes.configOptions?.some(option => option.configId === 'model'))

    const userMessages = received('user_message').map(
      u => u.update as { messageId?: string; content?: Array<{ type: string; text?: string }> }
    )
    assert.deepEqual(userMessages, [
      {
        sessionUpdate: 'user_message',
        messageId: 'replay:shared',
        content: [{ type: 'text', text: 'winner C' }]
      }
    ])
    assert.equal(received('replay_complete').length, 1)
    assert.equal(received('state_update').length, 1)
    assert.equal(received('notice').length, 0, 'retired session A notice must never reach the wire')
    const msgIdx = updates.findIndex(u => u.update.sessionUpdate === 'user_message')
    const completeIdx = updates.findIndex(u => u.update.sessionUpdate === 'replay_complete')
    const stateIdx = updates.findIndex(u => u.update.sessionUpdate === 'state_update')
    assert.ok(msgIdx >= 0 && completeIdx > msgIdx && stateIdx > completeIdx)
  } finally {
    gate.release()
    conn.close()
  }
})

test('v2 replay: winning session close during post-replay live flush delivers final bash terminal exitStatus and failed tool_call_update', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const sessionId = 'v2-close-during-live-flush'
  const procC = new FakePiRpcProcess()
  procC.state = fakeState(sessionId, sessionFile)
  procC.terminateOnDispose = true
  procC.entrySnapshot = { entries: [], leafId: null }

  stubPiSpawn(t, async () => procC)

  let agentRef: PiAcpAgent | null = null
  const { conn, updates, received, gate } = connectV2Gated(
    agent => {
      agentRef = agent
    },
    new FakeSessionStore({
      sessionId,
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )

  let sessionC: PiAcpSession | undefined
  const origModels = procC.getAvailableModels.bind(procC)
  procC.getAvailableModels = async () => {
    sessionC = (
      agentRef as unknown as { sessions: { maybeGet(id: string): PiAcpSession | undefined } }
    ).sessions.maybeGet(sessionId)
    assert.ok(sessionC, 'sessionC must be registered before getAvailableModels')
    // Buffer a live in_progress v2 bash tool call from the winning session during replay.
    procC.emit({
      type: 'tool_execution_start',
      toolCallId: 'b-close',
      toolName: 'bash',
      args: { command: 'sleep 60' }
    })
    await (sessionC as unknown as { flushEmits(): Promise<void> }).flushEmits()
    // Block the wire on the first post-replay live flush write so flushingLiveUpdates stays active.
    gate.blockOn('terminal_update')
    return origModels()
  }

  try {
    await initializeV2(conn)

    const resuming = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId,
      cwd: cwd,
      replayFrom: { type: 'start' }
    })

    // Wait until replay_complete + state_update went through and flushingLiveUpdates blocked on terminal_update.
    await waitFor(
      () => gate.attempted.includes('state_update') && gate.attempted.includes('terminal_update'),
      'flushingLiveUpdates blocked on buffered bash terminal_update'
    )

    // Close the winning session while flushingLiveUpdates is still active.
    const closing = conn.agent.request(v2.methods.agent.session.close, { sessionId })
    await waitFor(() => procC.isDisposed(), 'sessionC disposed while flushingLiveUpdates is blocked')
    assert.ok(sessionC, 'sessionC captured')
    // Teardown updates buffer immediately during flushingLiveUpdates without awaiting the blocked wire.
    await withTimeout(
      (sessionC as unknown as { flushEmits(): Promise<void> }).flushEmits(),
      'sessionC teardown updates buffered during flushingLiveUpdates'
    )

    gate.release()
    await withTimeout(resuming, 'winning resume completes')
    await withTimeout(closing, 'session/close completes')

    const termUpdates = received('terminal_update')
      .map(u => u.update as v2.TerminalUpdate)
      .filter(u => u.terminalId === 'b-close')
    const exitTerm = termUpdates.find(t => t.exitStatus != null)
    assert.deepEqual(exitTerm, {
      sessionUpdate: 'terminal_update',
      terminalId: 'b-close',
      exitStatus: {}
    })

    const toolUpdates = received('tool_call_update')
      .map(u => u.update as v2.ToolCallUpdate)
      .filter(u => u.toolCallId === 'b-close')
    assert.ok(
      toolUpdates.some(u => u.status === 'failed'),
      `winning session close must deliver final tool_call_update status failed, got ${JSON.stringify(toolUpdates)}`
    )

    const stateIdx = updates.findIndex(u => u.update.sessionUpdate === 'state_update')
    const exitIdx = updates.findIndex(
      u =>
        u.update.sessionUpdate === 'terminal_update' &&
        (u.update as v2.TerminalUpdate).terminalId === 'b-close' &&
        (u.update as v2.TerminalUpdate).exitStatus !== undefined
    )
    const failedIdx = updates.findIndex(
      u =>
        u.update.sessionUpdate === 'tool_call_update' &&
        (u.update as v2.ToolCallUpdate).toolCallId === 'b-close' &&
        (u.update as v2.ToolCallUpdate).status === 'failed'
    )
    assert.ok(stateIdx >= 0 && exitIdx > stateIdx && failedIdx > exitIdx)
  } finally {
    gate.release()
    conn.close()
  }
})

test('v2 replay: retired predecessor compaction teardown queued behind a blocked lastEmit write is dropped and never leaks after winner replay_complete', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const sessionId = 'v2-stale-compaction-teardown'
  const procA = new FakePiRpcProcess()
  procA.state = fakeState(sessionId, sessionFile)
  procA.terminateOnDispose = true
  procA.entrySnapshot = {
    entries: [
      { id: 'shared', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'stale A' } }
    ],
    leafId: 'shared'
  }

  const procC = new FakePiRpcProcess()
  procC.state = fakeState(sessionId, sessionFile)
  procC.terminateOnDispose = true
  procC.entrySnapshot = {
    entries: [
      { id: 'shared', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'winner C' } }
    ],
    leafId: 'shared'
  }

  let releaseCModels: (() => void) | undefined
  const origCModels = procC.getAvailableModels.bind(procC)
  procC.getAvailableModels = () =>
    new Promise(resolve => {
      releaseCModels = () => resolve(origCModels())
    })

  let spawnCount = 0
  stubPiSpawn(t, async () => {
    spawnCount += 1
    return spawnCount === 1 ? procA : procC
  })

  let agentRef: PiAcpAgent | null = null
  const { conn, updates, received, gate } = connectV2Gated(
    agent => {
      agentRef = agent
    },
    new FakeSessionStore({
      sessionId,
      cwd: cwd,
      sessionFile: sessionFile,
      updatedAt: new Date().toISOString()
    })
  )

  let sendUpdateCalls = 0
  const origGetEntriesA = procA.getEntries.bind(procA)
  procA.getEntries = async () => {
    gate.block()
    const sessionA = (
      agentRef as unknown as { sessions: { maybeGet(id: string): PiAcpSession | undefined } }
    ).sessions.maybeGet(sessionId)
    assert.ok(sessionA, 'sessionA must be registered before getEntries')
    const origSend = sessionA.sendSessionUpdate.bind(sessionA)
    sessionA.sendSessionUpdate = (params, opts) => {
      sendUpdateCalls += 1
      return origSend(params, opts)
    }
    const blockerUpdate = {
      sessionUpdate: 'tool_call' as const,
      toolCallId: 'blocker-compaction',
      title: 'blocker-compaction',
      kind: 'other' as const,
      status: 'pending' as const,
      [replayUpdate]: true
    }
    void sessionA.sendSessionUpdate({ sessionId, update: blockerUpdate })
    // Open a compaction card on sessionA behind the blocked lastEmit write; disposing sessionA
    // during supersede queues enqueueCompactionTerminal({ status: 'cancelled' }) behind it.
    procA.emit({ type: 'compaction_start', reason: 'threshold' })
    return origGetEntriesA()
  }

  try {
    await initializeV2(conn)

    const resume = () =>
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd: cwd,
        replayFrom: { type: 'start' }
      })

    const replayA = resume()
    await waitFor(
      () => gate.attempted.includes('tool_call_update') && sendUpdateCalls >= 2,
      'Replay A queued compaction_start behind blocked lastEmit write'
    )

    // Replay B supersedes A, disposes sessionA (queuing enqueueCompactionTerminal cancelled), and waits on shutdown.
    const replayB = resume()
    await waitFor(() => procA.isDisposed(), 'Replay B disposed sessionA and queued compaction cancellation')

    // Replay C supersedes B, spawns procC, and pauses after replaying winner C.
    const replayC = resume()
    await waitFor(() => releaseCModels !== undefined, 'Replay C replayed winner C into active accumulators')

    // Unblock sessionA.lastEmit while Replay C owns the replay window: A's compaction updates must be dropped.
    gate.release()
    await assert.rejects(
      () => withTimeout(replayA, 'superseded Replay A'),
      (err: unknown) => (err as { code?: number }).code === -32800
    )
    await assert.rejects(
      () => withTimeout(replayB, 'superseded Replay B'),
      (err: unknown) => (err as { code?: number }).code === -32800
    )

    releaseCModels!()
    await withTimeout(replayC, 'winning Replay C')

    assert.equal(
      received('compaction_update').length,
      0,
      `retired session A compaction_update must never leak after C replay_complete, got ${JSON.stringify(received('compaction_update'))}`
    )
    assert.equal(received('replay_complete').length, 1)
    assert.equal(received('state_update').length, 1)
    const completeIdx = updates.findIndex(u => u.update.sessionUpdate === 'replay_complete')
    const stateIdx = updates.findIndex(u => u.update.sessionUpdate === 'state_update')
    assert.ok(completeIdx >= 0 && stateIdx > completeIdx)
  } finally {
    gate.release()
    conn.close()
  }
})

test('v2 replay: autonomous delta emitted by winning session during restore setSessionName is buffered and delivered after replay_complete', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-title-delta', sessionFile))
  proc.terminateOnDispose = true
  let releaseTitle!: () => void
  let titleStarted!: () => void
  const titleStartedPromise = new Promise<void>(resolve => {
    titleStarted = resolve
  })
  const titleGate = new Promise<void>(resolve => {
    releaseTitle = resolve
  })
  proc.setSessionName = async () => {
    titleStarted()
    await titleGate
  }
  proc.entrySnapshot = {
    entries: [{ id: 'u1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'hi' } }],
    leafId: 'u1'
  }

  const store = new FakeSessionStore({
    sessionId: 'v2-title-delta',
    cwd: cwd,
    sessionFile: sessionFile,
    explicitTitle: 'Renamed explicit title',
    updatedAt: new Date().toISOString()
  })

  const { conn, updates, received } = connectV2(undefined, store)
  try {
    await initializeV2(conn)

    const resumePromise = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId: 'v2-title-delta',
      cwd: cwd,
      replayFrom: { type: 'start' }
    })

    // Wait until restoreSession has constructed the winning PiAcpSession and
    // is parked awaiting mirrorExplicitTitleToPi (setSessionName) — before
    // restoreSession returns and acceptLiveSource runs.
    await withTimeout(titleStartedPromise, 'setSessionName started')

    // Winning child emits an autonomous streaming prefix while setSessionName is blocked.
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Early prefix ' } })
    await new Promise(resolve => setImmediate(resolve))

    releaseTitle()
    await withTimeout(resumePromise, 'v2 resume with explicit title mirror')

    const seq = updates.map(u => u.update.sessionUpdate)
    const replayCompleteIdx = seq.indexOf('replay_complete')
    const stateUpdateIdx = seq.indexOf('state_update')
    const earlyChunkIdx = updates.findIndex(
      u =>
        u.update.sessionUpdate === 'agent_message_chunk' &&
        (u.update as v2.ContentChunk).content.type === 'text' &&
        ((u.update as v2.ContentChunk).content as { text?: string }).text === 'Early prefix '
    )
    assert.ok(replayCompleteIdx >= 0, 'replay_complete emitted')
    assert.ok(stateUpdateIdx > replayCompleteIdx, 'state_update follows replay_complete')
    assert.ok(
      earlyChunkIdx > stateUpdateIdx,
      `autonomous delta emitted during setSessionName must be buffered and delivered after replay_complete + state_update (seq=${seq.join(',')})`
    )
    assert.equal(received('user_message').length, 1, 'retained history still replayed')
  } finally {
    conn.close()
  }
})
