import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { PiRpcRequestTimeoutError } from '../../src/pi-rpc/process.js'
import type { PiAcpAgent } from '../../src/acp/agent.js'
import {
  FakePiRpcProcess,
  FakeSessionStore,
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

test('v2 session lifecycle: new, prompt with translated updates, close', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-sess-1', sessionFile))
  proc.availableThinkingLevels = ['low', 'medium', 'high']
  const { conn, updates, received } = connectV2()
  try {
    await initializeV2(conn)

    const created = await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd }), 'session/new')
    assert.equal(created.sessionId, 'v2-sess-1')
    // v2 names the option id `configId` (v1 calls it `id`).
    const modelOption = created.configOptions?.find(option => option.configId === 'model')
    assert.ok(modelOption, 'model config option advertised with its v2 id field')
    assert.equal(modelOption?.type, 'select')
    assert.ok(
      created.configOptions?.every(option => !('id' in option)),
      'no v1 id field leaks into the v2 response'
    )

    // v2 returns initial commands directly in session/new (tagged type: 'command',
    // inputs tagged type: 'text') without emitting an immediate duplicate notification.
    const available = created.availableCommands ?? []
    assert.ok(available.length > 0, 'session/new returns initial availableCommands')
    assert.ok(
      available.every(command => command.type === 'command'),
      'all commands carry the v2 command tag'
    )
    const commands = available.filter(v2.AvailableCommand.isCommand)
    const withInput = commands.filter(command => command.input != null)
    assert.ok(withInput.length > 0, 'builtin commands with inputs are returned')
    assert.ok(withInput.every(command => command.input?.type === 'text'))

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-sess-1',
      prompt: [{ type: 'text', text: 'hello v2' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hello ' } })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'v2 world' } })
    proc.emit({ type: 'agent_settled' })

    const response = await withTimeout(prompt, 'session/prompt')
    assert.equal(typeof response.messageId, 'string')

    // The user message is echoed with the response's messageId...
    const userMessage = received('user_message')[0]
    assert.deepEqual(userMessage?.update, {
      sessionUpdate: 'user_message',
      messageId: response.messageId,
      content: [{ type: 'text', text: 'hello v2' }]
    })

    // ...the turn reports its state and streams its message with grouped ids.
    const kinds = updates.map(update => update.update.sessionUpdate)
    assert.ok(kinds.indexOf('state_update') < kinds.indexOf('agent_message_chunk'), 'running precedes the message')
    const chunks = received('agent_message_chunk')
    assert.equal(chunks.length, 2)
    const chunkIds = chunks.map(chunk => (chunk.update as { messageId: string }).messageId)
    assert.equal(chunkIds[0], chunkIds[1], 'chunks of one message share its id')
    assert.notEqual(chunkIds[0], response.messageId)
    assert.deepEqual(
      chunks.map(chunk => (chunk.update as { content: { type: string; text: string } }).content),
      [
        { type: 'text', text: 'Hello ' },
        { type: 'text', text: 'v2 world' }
      ]
    )

    // The turn settles with an idle state_update carrying the v1 stop reason.
    const idle = received('state_update').find(update => (update.update as { state: string }).state === 'idle')
    assert.ok(idle, 'idle state after the turn')
    assert.equal((idle!.update as { stopReason?: string }).stopReason, 'end_turn')
    assert.ok(updates.indexOf(idle!) > updates.indexOf(chunks[1]!), 'idle follows the turn updates')

    // Duplicate immediate available_commands_update was suppressed on v2 setup.
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(received('available_commands_update').length, 0)

    assert.deepEqual(
      await withTimeout(
        conn.agent.request(v2.methods.agent.session.close, { sessionId: 'v2-sess-1' }),
        'session/close'
      ),
      {}
    )
    assert.equal(proc.disposeCount, 1, 'close frees the pi subprocess')
  } finally {
    conn.close()
  }
})

test('v2 close fence is transient: close, then resume and prompt work again', async t => {
  const { agentDir, cwd } = withTempStore(t)
  // A restore through the real store validates the JSONL header, so the
  // session file carries the header pi itself would have written.
  const fenceFile = join(agentDir, 'pi-acp-v2-fence-sess.jsonl')
  writeFileSync(
    fenceFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-fence',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd
    }) + '\n'
  )
  const proc = withStubbedSpawn(t, fakeState('v2-fence', fenceFile))
  proc.terminateOnDispose = true
  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd })
    const first = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-fence',
      prompt: [{ type: 'text', text: 'first' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'first prompt dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(first, 'first prompt')

    assert.deepEqual(
      await withTimeout(conn.agent.request(v2.methods.agent.session.close, { sessionId: 'v2-fence' }), 'close'),
      {}
    )

    // The fence only covered the in-flight close: resume re-establishes the
    // session and the next prompt runs a full turn instead of answering
    // request-cancelled.
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, { sessionId: 'v2-fence', cwd }),
      'resume after close'
    )
    const second = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-fence',
      prompt: [{ type: 'text', text: 'second' }]
    })
    await waitFor(() => proc.prompts.length === 2, 'second prompt dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'again' } })
    proc.emit({ type: 'agent_settled' })
    const response = await withTimeout(second, 'prompt after close+resume')
    assert.equal(typeof response.messageId, 'string')
    const idles = received('state_update').filter(update => (update.update as { state: string }).state === 'idle')
    assert.equal((idles[idles.length - 1]!.update as { stopReason?: string }).stopReason, 'end_turn')
  } finally {
    conn.close()
  }
})

test('v2 close fence is transient: a never-opened session id does not stay poisoned', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('never-opened', sessionFile))
  proc.terminateOnDispose = true
  const store = new FakeSessionStore({
    sessionId: 'never-opened',
    cwd,
    sessionFile,
    updatedAt: new Date().toISOString()
  })
  const { conn } = connectV2(undefined, store)
  try {
    await initializeV2(conn)

    // Closing an id this connection never opened succeeds silently; the
    // fence it sets must not outlive the close.
    assert.deepEqual(
      await withTimeout(
        conn.agent.request(v2.methods.agent.session.close, { sessionId: 'never-opened' }),
        'close of never-opened id'
      ),
      {}
    )

    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, { sessionId: 'never-opened', cwd }),
      'resume of never-opened id'
    )
    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'never-opened',
      prompt: [{ type: 'text', text: 'hello' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } })
    proc.emit({ type: 'agent_settled' })
    const response = await withTimeout(prompt, 'prompt after never-opened close')
    assert.equal(typeof response.messageId, 'string')
  } finally {
    conn.close()
  }
})

test('v2 pipelined prompts: one running, no idle between turns', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-pipe', sessionFile))
  const { conn, updates, received } = connectV2()
  try {
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd })

    const first = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-pipe',
      prompt: [{ type: 'text', text: 'one' }]
    })
    const second = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-pipe',
      prompt: [{ type: 'text', text: 'two' }]
    })

    await waitFor(() => proc.prompts.length === 1, 'first turn dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'first turn' } })
    proc.emit({ type: 'agent_settled' })
    await waitFor(() => proc.prompts.length === 2, 'second turn dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'second turn' } })
    proc.emit({ type: 'agent_settled' })

    const [responseOne, responseTwo] = await Promise.all([
      withTimeout(first, 'first prompt'),
      withTimeout(second, 'second prompt')
    ])
    assert.equal(typeof responseOne.messageId, 'string')
    assert.equal(typeof responseTwo.messageId, 'string')

    const running = received('state_update').filter(update => (update.update as { state: string }).state === 'running')
    assert.equal(running.length, 1, 'one running snapshot while both prompts are in flight')

    // No idle may precede the last turn update: the session only reports idle
    // once every in-flight prompt has settled.
    const lastChunkIndex = updates.map(update => update.update.sessionUpdate).lastIndexOf('agent_message_chunk')
    const falseIdle = received('state_update').find(
      update => (update.update as { state: string }).state === 'idle' && updates.indexOf(update) < lastChunkIndex
    )
    assert.equal(falseIdle, undefined, 'no idle snapshot between pipelined turns')
    const idles = received('state_update').filter(update => (update.update as { state: string }).state === 'idle')
    assert.ok(idles.length > 0, 'the busy period settles with idle snapshots')
  } finally {
    conn.close()
  }
})

test('v2 prompt followed immediately by cancel: cancelled, no full turn', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-cancel', sessionFile))
  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd })

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-cancel',
      prompt: [{ type: 'text', text: 'long work' }]
    })
    await conn.agent.notify(v2.methods.agent.session.cancel, { sessionId: 'v2-cancel' })
    await waitFor(() => proc.abortCount === 1, 'abort dispatched')
    // Real pi settles its aborted run; the deterministic stand-in does the same.
    proc.emit({ type: 'agent_settled' })
    const response = await withTimeout(prompt, 'cancelled prompt')

    // Inserted: the request answers with its messageId, and the turn reports
    // the cancellation as its idle state.
    assert.equal(typeof response.messageId, 'string')
    const idle = received('state_update').find(update => (update.update as { state: string }).state === 'idle')
    assert.ok(idle, 'idle after the cancelled turn')
    assert.equal((idle!.update as { stopReason?: string }).stopReason, 'cancelled')
    assert.equal(received('agent_message_chunk').length, 0, 'no turn output was streamed')
  } finally {
    conn.close()
  }
})

test('v2 prompt followed immediately by close: acknowledged without a respawned full turn', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-close-race', sessionFile))
  proc.terminateOnDispose = true
  const { conn, updates } = connectV2()
  try {
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd })

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-close-race',
      prompt: [{ type: 'text', text: 'long work' }]
    })
    const closeAcknowledged = withTimeout(
      conn.agent.request(v2.methods.agent.session.close, { sessionId: 'v2-close-race' }),
      'close'
    ).then(ack => ({ ack, wire: updates.slice() }))
    const [response, { ack, wire }] = await Promise.all([withTimeout(prompt, 'prompt under close'), closeAcknowledged])
    assert.deepEqual(ack, {})

    // The wire snapshot is taken INSIDE the close's own resolution — the
    // structural guarantee is that the close handler acknowledges only after
    // every in-flight prompt finalized (turn settled and its final updates
    // flushed through the SDK's ordered write queue, so they were written
    // before this response). Best-effort at the assertion level: the
    // in-memory wire applies no backpressure, so the snapshot passing alone
    // would not distinguish an implementation that raced; the guarantee is
    // the awaited finalization, pinned by this capture.
    const atAcknowledgement = wire
    assert.equal(typeof response.messageId, 'string')
    const idle = atAcknowledgement
      .map(update => update.update as { sessionUpdate: string; state?: string; stopReason?: string })
      .find(update => update.sessionUpdate === 'state_update' && update.state === 'idle')
    assert.ok(idle, 'the cancelled turn flushed its idle state before the close acknowledged')
    assert.equal(idle!.stopReason, 'cancelled')
    assert.equal(
      atAcknowledgement.filter(update => update.update.sessionUpdate === 'agent_message_chunk').length,
      0,
      'no full turn ran'
    )
    const promptsAtClose = proc.prompts.length
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(proc.prompts.length, promptsAtClose, 'no session respawn or further dispatch after close')
  } finally {
    conn.close()
  }
})

test('v2 prompt of an unknown session rejects before any user_message echo', async t => {
  const { sessionFile } = withTempStore(t)
  withStubbedSpawn(t, fakeState('v2-unknown', sessionFile))
  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.prompt, {
            sessionId: 'no-such-session',
            prompt: [{ type: 'text', text: 'hello' }]
          }),
          'unknown session prompt'
        ),
      (err: unknown) => {
        assert.equal((err as { code?: number }).code, -32002)
        return true
      }
    )
    assert.equal(received('user_message').length, 0, 'no echo for a rejected prompt')
    assert.equal(received('state_update').length, 0, 'no state snapshot for a rejected prompt')
  } finally {
    conn.close()
  }
})

test('v2 turn failure resolves the prompt request and reports the error via idle', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-error', sessionFile))
  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd })
    // The pi turn itself fails after insertion.
    proc.prompt = async () => {
      throw new Error('provider exploded')
    }

    const response = await withTimeout(
      conn.agent.request(v2.methods.agent.session.prompt, {
        sessionId: 'v2-error',
        prompt: [{ type: 'text', text: 'hello' }]
      }),
      'failing prompt'
    )
    assert.equal(typeof response.messageId, 'string', 'an inserted prompt never rejects the request')

    const idle = received('state_update').find(update => (update.update as { state: string }).state === 'idle')
    assert.ok(idle, 'error idle reported')
    const update = idle!.update as { stopReason?: string; error?: { code: number; message: string } }
    assert.equal(update.stopReason, 'error')
    assert.match(update.error?.message ?? '', /provider exploded/)
  } finally {
    conn.close()
  }
})

test('v2 bare close then prompt, with no resume: the fence clears and a lazily restored full turn runs', async t => {
  const { agentDir, cwd } = withTempStore(t)
  // A restore through the real store validates the JSONL header, so the
  // session file carries the header pi itself would have written.
  const pinFile = join(agentDir, 'pi-acp-v2-pin-sess.jsonl')
  writeFileSync(
    pinFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-pin',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd
    }) + '\n'
  )
  const proc = withStubbedSpawn(t, fakeState('v2-pin', pinFile))
  proc.terminateOnDispose = true
  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd })
    const first = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-pin',
      prompt: [{ type: 'text', text: 'first' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'first prompt dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(first, 'first prompt')

    await withTimeout(conn.agent.request(v2.methods.agent.session.close, { sessionId: 'v2-pin' }), 'close')

    // No resume: the close's own settle cleared the fence, and the prompt to
    // the stored session runs a full turn through the engine's lazy restore
    // — the same shape v1 has after a close.
    const second = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-pin',
      prompt: [{ type: 'text', text: 'second' }]
    })
    await waitFor(() => proc.prompts.length === 2, 'lazily restored prompt dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'again' } })
    proc.emit({ type: 'agent_settled' })
    const response = await withTimeout(second, 'prompt after bare close')
    assert.equal(typeof response.messageId, 'string')
    const idles = received('state_update').filter(update => (update.update as { state: string }).state === 'idle')
    assert.equal((idles[idles.length - 1]!.update as { stopReason?: string }).stopReason, 'end_turn')
  } finally {
    conn.close()
  }
})

test('v2 close completing while a stored-session prompt validates fails the prompt closed without a respawn', async t => {
  const { agentDir, cwd } = withTempStore(t)
  const raceFile = join(agentDir, 'pi-acp-v2-race-sess.jsonl')
  writeFileSync(
    raceFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-race',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd
    }) + '\n'
  )
  const proc = withStubbedSpawn(t, fakeState('v2-race', raceFile))
  proc.terminateOnDispose = true
  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd })
    const first = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-race',
      prompt: [{ type: 'text', text: 'first' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'first prompt dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(first, 'first prompt')
    await withTimeout(conn.agent.request(v2.methods.agent.session.close, { sessionId: 'v2-race' }), 'close')

    // The prompt's stored-session validation awaits a real repository read;
    // a close completing inside that window owns the session, so the prompt
    // must fail closed instead of restoring behind the acknowledged close.
    const second = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-race',
      prompt: [{ type: 'text', text: 'late' }]
    })
    const closing = conn.agent.request(v2.methods.agent.session.close, { sessionId: 'v2-race' })
    await assert.rejects(
      () => withTimeout(second, 'prompt racing a close'),
      (err: unknown) => {
        assert.equal((err as { code?: number }).code, -32800)
        return true
      }
    )
    assert.deepEqual(await withTimeout(closing, 'racing close'), {})
    assert.equal(received('user_message').length, 1, 'the racing prompt never echoed')
    const promptsAtRace = proc.prompts.length
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(proc.prompts.length, promptsAtRace, 'no lazy-restore respawn behind the acknowledged close')
    assert.equal(proc.disposeCount, 1, 'no second session lifetime behind the acknowledged close')
  } finally {
    conn.close()
  }
})

test('v2 cancel during a stored-session prompt validation cancels that turn when admitted', async t => {
  const { agentDir, cwd } = withTempStore(t)
  // The prompt validates the stored session through a real repository read,
  // so the file carries the header pi itself would have written.
  const cancelFile = join(agentDir, 'pi-acp-v2-cancel-race-sess.jsonl')
  writeFileSync(
    cancelFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-cancel-race',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd
    }) + '\n'
  )
  const proc = withStubbedSpawn(t, fakeState('v2-cancel-race', cancelFile))
  proc.terminateOnDispose = true
  let activeAgent: PiAcpAgent | null = null
  const { conn, received } = connectV2(agent => {
    activeAgent = agent
  })
  try {
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd })
    const first = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-cancel-race',
      prompt: [{ type: 'text', text: 'first' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'first prompt dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(first, 'first prompt')
    await withTimeout(conn.agent.request(v2.methods.agent.session.close, { sessionId: 'v2-cancel-race' }), 'close')

    // The stored session's validation reads the file; the cancel notification
    // is dispatched while that read is still pending — it has no turn to
    // reach yet, so it must be applied to the prompt the moment it admits.
    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-cancel-race',
      prompt: [{ type: 'text', text: 'late' }]
    })
    await conn.agent.notify(v2.methods.agent.session.cancel, { sessionId: 'v2-cancel-race' })
    const response = await withTimeout(prompt, 'prompt cancelled during validation')

    const echoes = received('user_message')
    // The prompt was admitted: its echo and its short cancelled turn arrived.
    assert.equal(echoes.length, 2, 'the cancelled prompt still echoed')
    assert.equal(
      response.messageId,
      (echoes[1]!.update as { messageId: string }).messageId,
      'the response carries the echoed message id of the cancelled prompt'
    )
    // Both turns' full state sequence: each admission emits its running
    // snapshot, each settlement its own terminal idle.
    assert.deepEqual(
      received('state_update').map(update => {
        const { state, stopReason } = update.update as { state: string; stopReason?: string }
        return stopReason === undefined ? state : `${state}:${stopReason}`
      }),
      ['running', 'idle:end_turn', 'running', 'idle:cancelled']
    )
    assert.equal(received('agent_message_chunk').length, 0, 'no turn output was streamed')
    assert.equal(proc.prompts.length, 1, 'the cancelled turn never reached pi')
    assert.equal(proc.disposeCount, 1, 'no lazy-restore respawn behind the cancellation')
    assert.ok(activeAgent, 'the connection exposed its agent')
    assert.equal(
      (activeAgent as PiAcpAgent).hasLiveSession('v2-cancel-race'),
      false,
      'window witness: no restore left a live session behind the cancellation'
    )

    // The cancel generation is a counter, not a sticky boolean: a cancel
    // landing before a later prompt's validation window must not cancel it.
    await conn.agent.notify(v2.methods.agent.session.cancel, { sessionId: 'v2-cancel-race' })
    // Drain the notification's agent-side dispatch before sending the later
    // prompt, so the cancel is deterministically before its snapshot.
    await new Promise(resolve => setImmediate(resolve))
    const later = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-cancel-race',
      prompt: [{ type: 'text', text: 'after' }]
    })
    await waitFor(() => proc.prompts.length === 2, 'later prompt dispatched after the prior cancel')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(later, 'prompt after a prior cancel')
    assert.equal(
      (received('state_update').at(-1)!.update as { stopReason?: string }).stopReason,
      'end_turn',
      'a cancel before the validation window must not cancel the later prompt'
    )
  } finally {
    conn.close()
  }
})

test('v2 fresh connection prompts a persisted session: lazy restore with no false close-fence rejection', async t => {
  const { agentDir, cwd } = withTempStore(t)
  // A restore through the real store validates the JSONL header, so the
  // session file carries the header pi itself would have written.
  const freshFile = join(agentDir, 'pi-acp-v2-fresh-sess.jsonl')
  writeFileSync(
    freshFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-fresh',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd
    }) + '\n'
  )
  const proc = withStubbedSpawn(t, fakeState('v2-fresh', freshFile))
  proc.terminateOnDispose = true
  // Connection one creates and runs the session; its wire then closes.
  const first = connectV2()
  try {
    await initializeV2(first.conn)
    await first.conn.agent.request(v2.methods.agent.session.new, { cwd })
    const prompt = first.conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-fresh',
      prompt: [{ type: 'text', text: 'hello' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'first prompt dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(prompt, 'first prompt')
  } finally {
    first.conn.close()
  }

  // A fresh connection has zero close history: its stored-session prompt
  // validation must not misread "no close ever" as "a close raced the
  // admission" — the prompt lazily restores and runs a full turn.
  const second = connectV2()
  try {
    await initializeV2(second.conn)
    const prompt = second.conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-fresh',
      prompt: [{ type: 'text', text: 'again' }]
    })
    await waitFor(() => proc.prompts.length === 2, 'lazily restored prompt dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi again' } })
    proc.emit({ type: 'agent_settled' })
    const response = await withTimeout(prompt, 'prompt on a fresh connection')
    assert.equal(typeof response.messageId, 'string')
    const idles = second
      .received('state_update')
      .filter(update => (update.update as { state: string }).state === 'idle')
    assert.equal((idles[idles.length - 1]!.update as { stopReason?: string }).stopReason, 'end_turn')
  } finally {
    second.conn.close()
  }
})

test('v2 delete racing a close: the fence holds until both settle', async t => {
  const { agentDir, cwd } = withTempStore(t)
  // The session file lives inside the agent's discovery root, as real pi
  // lays it out.
  const sessionsDir = join(agentDir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const overlapFile = join(sessionsDir, 'pi-acp-v2-c3-sess.jsonl')
  writeFileSync(
    overlapFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-c3',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd
    }) + '\n'
  )
  const proc = withStubbedSpawn(t, fakeState('v2-c3', overlapFile))
  proc.terminateOnDispose = true
  const { conn, updates } = connectV2()
  try {
    await initializeV2(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd })
    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-c3',
      prompt: [{ type: 'text', text: 'long work' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')

    // The delete's engine close step cancels the turn and awaits its drain;
    // the close joins the same step. Both stay in flight until the turn
    // settles.
    const deleting = conn.agent.request(v2.methods.agent.session.delete, { sessionId: 'v2-c3' })
    let racingRejection: Promise<void> | undefined
    const closing = conn.agent.request(v2.methods.agent.session.close, { sessionId: 'v2-c3' }).then(ack => {
      // The delete is still removing the durable record (filesystem work)
      // while the close has already acknowledged: a prompt in this window
      // must still hit the fence, not pass it and fail at the engine with
      // an echoed request-cancelled turn.
      const racing = conn.agent.request(v2.methods.agent.session.prompt, {
        sessionId: 'v2-c3',
        prompt: [{ type: 'text', text: 'late' }]
      })
      racingRejection = assert.rejects(
        () => withTimeout(racing, 'prompt racing the delete'),
        (err: unknown) => {
          assert.equal((err as { code?: number }).code, -32800)
          return true
        }
      )
      return ack
    })

    proc.emit({ type: 'agent_settled' })
    await withTimeout(prompt, 'cancelled prompt')
    assert.deepEqual(await withTimeout(closing, 'close during delete'), {})
    await racingRejection
    assert.deepEqual(await withTimeout(deleting, 'delete'), {})
    assert.equal(
      updates.filter(update => update.update.sessionUpdate === 'user_message').length,
      1,
      'the racing prompt never echoed'
    )
  } finally {
    conn.close()
  }
})

test('v2 no-cursor session/resume does not resolve before its state_update is delivered on the wire', async t => {
  const { cwd, sessionFile } = withTempStore(t)
  const proc = withStubbedSpawn(t, fakeState('v2-nocursor-wire', sessionFile))
  proc.terminateOnDispose = true
  const store = new FakeSessionStore({
    sessionId: 'v2-nocursor-wire',
    cwd,
    sessionFile,
    updatedAt: new Date().toISOString()
  })

  const { conn, received, gate } = connectV2Gated(undefined, store)
  try {
    await initializeV2(conn)

    gate.block()
    let resolved = false
    const resumed = conn.agent
      .request(v2.methods.agent.session.resume, {
        sessionId: 'v2-nocursor-wire',
        cwd
      })
      .then(res => {
        resolved = true
        return res
      })

    await waitFor(() => gate.attempted.includes('state_update'), 'no-cursor resume attempted state_update')
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(resolved, false, 'session/resume must not resolve before state_update is delivered on wire')
    assert.equal(received('state_update').length, 0)

    gate.release()
    await withTimeout(resumed, 'no-cursor resume')
    assert.equal(resolved, true)
    assert.equal(received('state_update').length, 1)
    assert.equal(received('replay_complete').length, 0)
  } finally {
    gate.release()
    conn.close()
  }
})

test('v2 session/close and session/delete racing session/resume parked on getCommands reject without leaking post-close state_update, and Pi crash during newSession getCommands cleans up', async t => {
  const { agentDir, cwd } = withTempStore(t)
  const sessionsDir = join(agentDir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const makeSessionFile = (id: string) => {
    const file = join(sessionsDir, `${id}.jsonl`)
    writeFileSync(
      file,
      JSON.stringify({
        type: 'session',
        version: 3,
        id,
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd
      }) + '\n'
    )
    return file
  }

  // 1. session/close and session/delete racing v2 session/resume parked on getCommands().
  for (const scenario of [
    { op: 'close' as const, rejectOnDispose: true, label: 'close-reject' },
    { op: 'close' as const, rejectOnDispose: false, label: 'close-late-resolve' },
    { op: 'delete' as const, rejectOnDispose: false, label: 'delete-late-resolve' }
  ]) {
    const id = `v2-cmd-race-${scenario.label}`
    const file = makeSessionFile(id)
    const proc = withStubbedSpawn(t, fakeState(id, file))
    proc.terminateOnDispose = true
    let releaseCommands: (() => void) | undefined
    proc.getCommands = () =>
      new Promise((resolve, reject) => {
        releaseCommands = () => {
          if (scenario.rejectOnDispose && proc.disposeCount > 0) reject(new Error('pi process disposed'))
          else resolve({ commands: [] })
        }
      })

    const { conn, received } = connectV2()
    try {
      await initializeV2(conn)

      const resuming = conn.agent.request(v2.methods.agent.session.resume, { sessionId: id, cwd })
      await waitFor(() => releaseCommands !== undefined, `${scenario.label}: resume parked on getCommands`)

      const tearingDown =
        scenario.op === 'close'
          ? conn.agent.request(v2.methods.agent.session.close, { sessionId: id })
          : conn.agent.request(v2.methods.agent.session.delete, { sessionId: id })
      await waitFor(() => proc.disposeCount > 0, `${scenario.label}: disposed parked session`)
      releaseCommands!()

      await assert.rejects(() => withTimeout(resuming, `${scenario.label}: racing resume`))
      assert.deepEqual(await withTimeout(tearingDown, `${scenario.label}: ack`), {})
      assert.equal(
        received('state_update').length,
        0,
        `${scenario.label}: must not leak post-${scenario.op} state_update`
      )
    } finally {
      conn.close()
    }
  }

  // 2. Pi crash during v2 session/new getCommands() rejects and cleans up the new session.
  const crashFile = makeSessionFile('v2-new-cmd-crash')
  const proc = withStubbedSpawn(t, fakeState('v2-new-cmd-crash', crashFile))
  proc.terminateOnDispose = true
  proc.getCommands = async () => {
    proc.emitTermination()
    throw new Error('pi process exited during get_commands')
  }

  let agentRef: PiAcpAgent | null = null
  const { conn } = connectV2(agent => {
    agentRef = agent
  })
  try {
    await initializeV2(conn)
    await assert.rejects(
      () => withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd }), 'crashing newSession'),
      /pi process exited during get_commands/
    )
    assert.ok(agentRef)
    assert.equal(
      (agentRef as PiAcpAgent).hasLiveSession('v2-new-cmd-crash'),
      false,
      'failed newSession must be cleaned up and not remain live'
    )
    assert.ok(proc.disposeCount >= 1, 'failed newSession process was disposed')
  } finally {
    conn.close()
  }
})

test('v2 setup: get_commands timeout quarantining proc before child exit rejects and evicts on session/new and session/resume', async t => {
  const { agentDir, cwd } = withTempStore(t)
  const sessionsDir = join(agentDir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const makeSessionFile = (id: string) => {
    const file = join(sessionsDir, `${id}.jsonl`)
    writeFileSync(
      file,
      JSON.stringify({
        type: 'session',
        version: 3,
        id,
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd
      }) + '\n'
    )
    return file
  }

  // 1. v2 session/new: get_commands timeout quarantines proc synchronously before child exit.
  {
    const id = 'v2-timeout-new'
    const file = makeSessionFile(id)
    const proc = withStubbedSpawn(t, fakeState(id, file))
    proc.terminateOnDispose = false
    let terminatedAtThrow = true
    proc.getCommands = async () => {
      proc.dispose({ expected: false })
      terminatedAtThrow = proc.terminated
      // Child finishes exiting shortly after synchronous quarantine so cleanupFailedNewSession settles promptly.
      setTimeout(() => proc.emitTermination({ expected: false }), 25)
      throw new PiRpcRequestTimeoutError('get_commands', 30_000)
    }

    let agentRef: PiAcpAgent | null = null
    const { conn } = connectV2(agent => {
      agentRef = agent
    })
    try {
      await initializeV2(conn)
      await assert.rejects(
        () => withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd }), 'timeout newSession'),
        /get_commands timed out/
      )
      assert.equal(terminatedAtThrow, false, 'quarantine happened before child exit')
      assert.equal(proc.isDisposed(), true)
      assert.ok(agentRef)
      assert.equal(
        (agentRef as PiAcpAgent).hasLiveSession(id),
        false,
        'quarantined newSession must be cleaned up and never remain live'
      )
    } finally {
      conn.close()
    }
  }

  // 2. v2 session/resume (no-cursor): get_commands timeout quarantines proc before child exit, rejects, and evicts.
  {
    const id = 'v2-timeout-resume'
    const file = makeSessionFile(id)
    const proc = withStubbedSpawn(t, fakeState(id, file))
    proc.terminateOnDispose = false
    proc.getCommands = async () => {
      proc.dispose({ expected: false })
      throw new PiRpcRequestTimeoutError('get_commands', 30_000)
    }

    let agentRef: PiAcpAgent | null = null
    const { conn, received } = connectV2(agent => {
      agentRef = agent
    })
    try {
      await initializeV2(conn)
      await assert.rejects(
        () =>
          withTimeout(
            conn.agent.request(v2.methods.agent.session.resume, { sessionId: id, cwd }),
            'timeout resumeSession'
          ),
        /get_commands timed out/
      )
      assert.equal(proc.terminated, false, 'rejection happened synchronously before child exit')
      assert.equal(proc.isDisposed(), true)
      assert.equal(received('state_update').length, 0, 'failed resume must not emit state_update')
      assert.ok(agentRef)
      assert.equal(
        (agentRef as PiAcpAgent).hasLiveSession(id),
        false,
        'quarantined resumed session must be evicted and never left registered'
      )
    } finally {
      conn.close()
    }
  }
})

test('v2 session/fork returns sessionId, configOptions, and availableCommands, leaves source untouched, and rejects cursorId', async t => {
  const { cwd } = withTempStore(t)
  const sourceId = 'v2-fork-source'
  const worktreeCwd = createTempDir(t, 'pi-acp-v2-fork-cwd-')
  const sourceFile = join(createTempDir(t, 'pi-acp-v2-fork-src-'), `${sourceId}.jsonl`)
  writeFileSync(
    sourceFile,
    [
      JSON.stringify({ type: 'session', version: 3, id: sourceId, cwd }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        timestamp: '2026-10-16T00:00:00.000Z',
        message: { role: 'user', content: 'from source' }
      })
    ].join('\n') + '\n'
  )

  const spawnCalls: Array<{ cwd: string; sessionPath?: string }> = []
  const spawnedProcs: FakePiRpcProcess[] = []
  stubPiSpawn(t, async params => {
    spawnCalls.push(params)
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    proc.availableThinkingLevels = ['low', 'medium', 'high']
    const sessionId = params.sessionPath
      ? basename(params.sessionPath)
          .replace(/^[^_]+_/, '')
          .replace(/\.jsonl$/, '')
      : sourceId
    proc.state = {
      sessionId,
      sessionFile: params.sessionPath ?? sourceFile,
      model: { provider: 'test', id: 'model', reasoning: true },
      thinkingLevel: 'medium'
    }
    spawnedProcs.push(proc)
    return proc
  })

  const { conn, received } = connectV2()
  try {
    await initializeV2(conn)

    const created = await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd }), 'v2 session/new')
    assert.equal(created.sessionId, sourceId)

    // Reject non-null cursorId with -32602 without spawning or touching the live source.
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.fork, {
            sessionId: sourceId,
            cwd: worktreeCwd,
            cursorId: 'cursor-1'
          }),
          'v2 session/fork with cursorId'
        ),
      (err: unknown) => (err as { code?: number }).code === -32602
    )
    assert.equal(spawnCalls.length, 1)
    assert.equal(spawnedProcs[0]!.disposeCount, 0)

    // Whole-session fork into a new cwd returns { sessionId, configOptions, availableCommands }.
    const forked = await withTimeout(
      conn.agent.request(v2.methods.agent.session.fork, {
        sessionId: sourceId,
        cwd: worktreeCwd
      }),
      'v2 session/fork'
    )
    assert.ok(forked.sessionId && forked.sessionId !== sourceId)
    assert.ok(forked.configOptions?.some(option => option.configId === 'model'))
    assert.ok(
      forked.configOptions?.every(option => !('id' in option)),
      'v2 configOptions use configId, not v1 id'
    )
    assert.ok((forked.availableCommands?.length ?? 0) > 0, 'v2 session/fork returns initial availableCommands')
    assert.ok(forked.availableCommands?.every(command => command.type === 'command'))

    // Source session stays live and untouched; forked session is open and independent.
    assert.equal(spawnCalls.length, 2)
    assert.equal(spawnCalls[1]!.cwd, worktreeCwd)
    assert.ok(spawnCalls[1]!.sessionPath && spawnCalls[1]!.sessionPath !== sourceFile)
    assert.equal(spawnedProcs[0]!.disposeCount, 0)
    assert.equal(
      (await withTimeout(conn.agent.request(v2.methods.agent.session.status, { sessionId: sourceId }), 'status src'))
        .status,
      'open'
    )
    assert.equal(
      (
        await withTimeout(
          conn.agent.request(v2.methods.agent.session.status, { sessionId: forked.sessionId }),
          'status fork'
        )
      ).status,
      'open'
    )
    // Setup suppresses duplicate immediate available_commands_update notifications.
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(received('available_commands_update').length, 0)
  } finally {
    conn.close()
  }
})

test('v2 session/delete completing while stored prompt parks on hasStoredSession rejects prompt cancelled without echo or respawn', async t => {
  const { cwd } = withTempStore(t)
  const sessionId = 'v2-delete-parked-validation'
  const sessionFile = join(createTempDir(t, 'pi-acp-v2-del-park-'), `${sessionId}.jsonl`)
  writeFileSync(
    sessionFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd
    }) + '\n'
  )

  let spawnCount = 0
  const proc = new FakePiRpcProcess()
  proc.state = fakeState(sessionId, sessionFile)
  proc.terminateOnDispose = true
  stubPiSpawn(t, async () => {
    spawnCount += 1
    proc.disposed = false
    proc.terminated = false
    return proc
  })

  let activeAgent: PiAcpAgent | null = null
  const { conn, updates } = connectV2(agent => {
    activeAgent = agent
  })
  try {
    await initializeV2(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd }), 'session/new')
    await withTimeout(conn.agent.request(v2.methods.agent.session.close, { sessionId }), 'session/close')

    assert.ok(activeAgent, 'agent attached')
    const agent = activeAgent as PiAcpAgent
    assert.equal(agent.hasLiveSession(sessionId), false, 'session is stored-but-not-live')

    let hasStoredEntered!: () => void
    const hasStoredEnteredPromise = new Promise<void>(resolve => {
      hasStoredEntered = resolve
    })
    let releaseHasStored!: () => void
    const hasStoredGate = new Promise<void>(resolve => {
      releaseHasStored = resolve
    })
    ;(agent as unknown as { hasStoredSession: (id: string) => Promise<boolean> }).hasStoredSession = async id => {
      assert.equal(id, sessionId)
      hasStoredEntered()
      await hasStoredGate
      return true
    }

    const updatesBefore = updates.length
    const spawnsBefore = spawnCount
    const promptsBefore = proc.prompts.length

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'parked while deleting' }]
    })
    await withTimeout(hasStoredEnteredPromise, 'hasStoredSession entered')

    // Full session/delete completes and acknowledges while validation is still parked.
    assert.deepEqual(
      await withTimeout(
        conn.agent.request(v2.methods.agent.session.delete, { sessionId }),
        'session/delete while parked'
      ),
      {}
    )

    releaseHasStored()
    await assert.rejects(
      () => withTimeout(prompt, 'parked prompt after delete'),
      (err: unknown) => {
        assert.equal((err as { code?: number }).code, -32800)
        return true
      }
    )

    await new Promise(resolve => setTimeout(resolve, 25))
    const newUpdates = updates.slice(updatesBefore)
    assert.equal(
      newUpdates.filter(update => update.update.sessionUpdate === 'user_message').length,
      0,
      'no user_message echo for prompt cancelled by delete during validation'
    )
    assert.equal(
      newUpdates.filter(update => update.update.sessionUpdate === 'state_update').length,
      0,
      'no state_update for prompt cancelled by delete during validation'
    )
    assert.equal(spawnCount, spawnsBefore, 'no session respawn after delete')
    assert.equal(proc.prompts.length, promptsBefore, 'no prompt dispatched to pi')
    assert.equal(agent.hasLiveSession(sessionId), false, 'session remains not live')
  } finally {
    conn.close()
  }
})
