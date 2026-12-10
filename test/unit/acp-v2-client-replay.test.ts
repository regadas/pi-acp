import test from 'node:test'
import assert from 'node:assert/strict'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { V2ClientConnection } from '../../src/acp/v2/client.js'
import { replayEntryId, replayUpdate, sessionSourceSeq } from '../../src/acp/replay-entry-id.js'

function makeConn() {
  const sent: { sessionId: string; update: v2.SessionUpdate }[] = []
  const ctx = {
    notify: async (_method: unknown, params: { sessionId: string; update: v2.SessionUpdate }) => {
      sent.push(params)
    }
  } as unknown as v2.AgentContext
  return { sent, conn: new V2ClientConnection(ctx) }
}

const taggedChunk = (entryId: string, text: string): SessionUpdate =>
  ({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    [replayEntryId]: entryId,
    [replayUpdate]: true
  }) as SessionUpdate

test('V2ClientConnection: live updates arriving during replay are buffered until after replay_complete + state_update without splitting the buffered entry', async () => {
  const { sent, conn } = makeConn()

  await conn.replaying(
    's',
    async () => {
      await conn.sessionUpdate({ sessionId: 's', update: taggedChunk('entry-1', 'hello ') })
      // Untagged live update arriving mid-replay: must not split the buffered
      // entry and must not leak ahead of replay_complete.
      await conn.sessionUpdate({
        sessionId: 's',
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'child-1',
          title: 'Reviewer',
          state: { state: 'running' }
        }
      })
      // Updates on an unrelated session are never blocked by this replay.
      await conn.sessionUpdate({
        sessionId: 'other',
        update: { sessionUpdate: 'notice', severity: 'info', title: 'Other session' }
      })
      await conn.sessionUpdate({ sessionId: 's', update: taggedChunk('entry-1', 'world') })
    },
    () => ({ sessionUpdate: 'state_update', state: 'idle' })
  )

  const otherIndex = sent.findIndex(item => item.sessionId === 'other')
  const forS = sent.filter(item => item.sessionId === 's')
  assert.ok(otherIndex >= 0 && otherIndex < sent.findIndex(item => item.update.sessionUpdate === 'replay_complete'))
  assert.deepEqual(
    forS.map(item => item.update.sessionUpdate),
    ['agent_message', 'replay_complete', 'state_update', 'subagent_update']
  )
  const flush = forS[0]!.update as { messageId?: string; content?: v2.ContentBlock[] }
  assert.equal(flush.messageId, 'replay:entry-1')
  assert.deepEqual(flush.content, [
    { type: 'text', text: 'hello ' },
    { type: 'text', text: 'world' }
  ])
})

test('V2ClientConnection: empty replay still emits replay_complete once before state_update', async () => {
  const { sent, conn } = makeConn()

  await conn.replaying(
    's',
    async () => {},
    () => ({ sessionUpdate: 'state_update', state: 'idle' })
  )

  assert.deepEqual(
    sent.map(item => item.update),
    [{ sessionUpdate: 'replay_complete' }, { sessionUpdate: 'state_update', state: 'idle' }]
  )
})

test('V2ClientConnection: failed replay never emits replay_complete and discards buffered live updates', async () => {
  const { sent, conn } = makeConn()

  await assert.rejects(
    () =>
      conn.replaying(
        's',
        async () => {
          await conn.sessionUpdate({
            sessionId: 's',
            update: { sessionUpdate: 'notice', severity: 'info', title: 'Should be discarded' }
          })
          throw new Error('replay boom')
        },
        () => ({ sessionUpdate: 'state_update', state: 'idle' })
      ),
    /replay boom/
  )

  assert.deepEqual(sent, [])
})

test('V2ClientConnection: live notice, compaction, and display terminal updates are transparent and keep streamed assistant messageId intact', async () => {
  const { sent, conn } = makeConn()

  await conn.sessionUpdate({
    sessionId: 's',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 1 ' } }
  })
  await conn.sessionUpdate({
    sessionId: 's',
    update: {
      sessionUpdate: 'notice',
      severity: 'warning',
      title: 'Retrying request',
      description: 'Retrying (attempt 1/3, waiting 2s)...'
    }
  })
  await conn.sessionUpdate({
    sessionId: 's',
    update: { sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'in_progress' }
  })
  await conn.sessionUpdate({
    sessionId: 's',
    update: {
      sessionUpdate: 'compaction_summary_chunk',
      compactionId: 'c1',
      content: { type: 'text', text: 'Compacted summary' }
    }
  })
  await conn.sessionUpdate({
    sessionId: 's',
    update: { sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'completed' }
  })
  await conn.sessionUpdate({
    sessionId: 's',
    update: { sessionUpdate: 'terminal_update', terminalId: 'b1', command: 'echo hi', cwd: '/tmp' }
  })
  await conn.sessionUpdate({
    sessionId: 's',
    update: { sessionUpdate: 'terminal_output_chunk', terminalId: 'b1', data: Buffer.from('hi\n').toString('base64') }
  })
  await conn.sessionUpdate({
    sessionId: 's',
    update: { sessionUpdate: 'terminal_update', terminalId: 'b1', exitStatus: { exitCode: 0 } }
  })
  await conn.sessionUpdate({
    sessionId: 's',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 2' } }
  })

  const chunks = sent.filter(item => item.update.sessionUpdate === 'agent_message_chunk')
  assert.equal(chunks.length, 2)
  assert.equal(
    (chunks[0]!.update as { messageId: string }).messageId,
    (chunks[1]!.update as { messageId: string }).messageId,
    'live notice, compaction, and display terminal updates must not split a streamed assistant messageId'
  )
  assert.deepEqual(
    sent.map(item => item.update.sessionUpdate),
    [
      'agent_message_chunk',
      'notice',
      'compaction_update',
      'compaction_summary_chunk',
      'compaction_update',
      'terminal_update',
      'terminal_output_chunk',
      'terminal_update',
      'agent_message_chunk'
    ]
  )
})

test('V2ClientConnection: failed or superseded replay preserves buffered v2 app updates and send() awaits actual wire delivery', async () => {
  const sent: { sessionId: string; update: v2.SessionUpdate }[] = []
  let holdNextNotify = false
  let releaseNotify: (() => void) | null = null
  const ctx = {
    notify: async (_method: unknown, params: { sessionId: string; update: v2.SessionUpdate }) => {
      if (holdNextNotify) {
        holdNextNotify = false
        await new Promise<void>(resolve => {
          releaseNotify = resolve
        })
      }
      sent.push(params)
    }
  } as unknown as v2.AgentContext
  const conn = new V2ClientConnection(ctx)

  // 1. Failed replay discards stale engine (v1) notice but preserves & flushes app-level (v2) state_update,
  // and send() does not resolve until the wire notify actually finishes.
  let sendResolved = false
  let pendingSend!: Promise<void>
  const replayPromise = conn.replaying(
    's',
    async () => {
      await conn.sessionUpdate({
        sessionId: 's',
        update: { sessionUpdate: 'notice', severity: 'info', title: 'Stale v1 engine notice' }
      })
      pendingSend = conn.send('s', { sessionUpdate: 'state_update', state: 'idle' }).then(() => {
        sendResolved = true
      })
      await Promise.resolve()
      assert.equal(sendResolved, false, 'send() must not resolve while replay window is active')
      holdNextNotify = true
      throw new Error('failed replay')
    },
    () => ({ sessionUpdate: 'state_update', state: 'idle' })
  )
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sendResolved, false, 'send() must not resolve before ctx.notify finishes')
  assert.equal(sent.length, 0)
  releaseNotify!()
  await assert.rejects(() => replayPromise, /failed replay/)
  await pendingSend
  assert.equal(sendResolved, true)
  assert.deepEqual(
    sent.map(item => item.update),
    [{ sessionUpdate: 'state_update', state: 'idle' }],
    'stale v1 notice discarded; app-level v2 state_update preserved and flushed'
  )

  // 2. Superseded replay preserves v2 user_message across supersede and flushes after winner completes.
  sent.length = 0
  sendResolved = false
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => {
    releaseFirst = resolve
  })
  const first = conn.replaying(
    's',
    async () => {
      await conn.sessionUpdate({
        sessionId: 's',
        update: { sessionUpdate: 'notice', severity: 'info', title: 'Replaced session v1 notice' }
      })
      pendingSend = conn
        .send('s', {
          sessionUpdate: 'user_message',
          messageId: 'u-1',
          content: [{ type: 'text', text: 'queued echo' }]
        })
        .then(() => {
          sendResolved = true
        })
      await firstGate
      throw new Error('superseded')
    },
    () => ({ sessionUpdate: 'state_update', state: 'idle' })
  )
  await new Promise(resolve => setImmediate(resolve))
  const second = conn.replaying(
    's',
    async () => {
      await conn.sessionUpdate({ sessionId: 's', update: taggedChunk('w1', 'winner') })
    },
    () => ({ sessionUpdate: 'state_update', state: 'idle' })
  )
  await second
  releaseFirst()
  await assert.rejects(() => first, /superseded/)
  await pendingSend
  assert.equal(sendResolved, true)
  assert.deepEqual(
    sent.map(item => item.update.sessionUpdate),
    ['agent_message', 'replay_complete', 'state_update', 'user_message'],
    'winner completed cleanly, replaced v1 notice was discarded, and v2 user_message flushed after replay_complete + state_update'
  )

  // 3. Connection teardown via dispose() resolves any buffered send() so it never hangs.
  let disposedSendResolved = false
  let releaseHang!: () => void
  const hangingReplay = conn.replaying('s2', async () => {
    void conn.send('s2', { sessionUpdate: 'state_update', state: 'idle' }).then(() => {
      disposedSendResolved = true
    })
    await new Promise<void>(resolve => {
      releaseHang = resolve
    })
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(disposedSendResolved, false)
  conn.dispose()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(disposedSendResolved, true, 'dispose() resolves buffered send() promises')
  releaseHang()
  await hangingReplay
})

test('V2ClientConnection: transport rejection during flushReplayEntry never masks restore error or leaks replay maps', async () => {
  let failNotify = true
  const delivered: v2.SessionUpdate[] = []
  const ctx = {
    notify: async (_method: unknown, params: { sessionId: string; update: v2.SessionUpdate }) => {
      if (failNotify) throw new Error('EPIPE broken pipe')
      delivered.push(params.update)
    }
  } as unknown as v2.AgentContext
  const conn = new V2ClientConnection(ctx)

  let bufferedSendResolved = false
  await assert.rejects(
    () =>
      conn.replaying(
        's',
        async () => {
          await conn.sessionUpdate({ sessionId: 's', update: taggedChunk('entry-1', 'partial') })
          void conn.send('s', { sessionUpdate: 'state_update', state: 'idle' }).then(() => {
            bufferedSendResolved = true
          })
          throw new Error('restore failed')
        },
        () => ({ sessionUpdate: 'state_update', state: 'idle' })
      ),
    /restore failed/,
    'transport rejection during flushReplayEntry must not mask restore error'
  )
  assert.equal(bufferedSendResolved, true, 'buffered v2 send() still settles despite transport error')

  // Maps and replayDepth were cleaned up: subsequent live delivery works immediately.
  failNotify = false
  await conn.sessionUpdate({
    sessionId: 's',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'live after recovery' } }
  })
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0]!.sessionUpdate, 'agent_message_chunk')
})

test('V2ClientConnection: failed replay keeps FIFO ordering across blocked flushReplayEntry and flushBufferedLiveUpdates', async () => {
  const initiated: string[] = []
  let releaseFirst!: () => void
  let firstEntered!: () => void
  const firstEnteredPromise = new Promise<void>(resolve => {
    firstEntered = resolve
  })
  let holdFirst = true

  const ctx = {
    notify: async (_method: unknown, params: { sessionId: string; update: v2.SessionUpdate }) => {
      const msgId = (params.update as { messageId?: string }).messageId ?? params.update.sessionUpdate
      initiated.push(msgId)
      if (holdFirst) {
        holdFirst = false
        firstEntered()
        await new Promise<void>(resolve => {
          releaseFirst = resolve
        })
      }
    }
  } as unknown as v2.AgentContext
  const conn = new V2ClientConnection(ctx)

  let earlierSend!: Promise<void>
  const replayPromise = conn.replaying('s', async () => {
    await conn.sessionUpdate({ sessionId: 's', update: taggedChunk('e1', 'partial') })
    earlierSend = conn.send('s', {
      sessionUpdate: 'user_message',
      messageId: 'u1',
      content: [{ type: 'text', text: 'first' }]
    })
    throw new Error('replay boom')
  })

  await firstEnteredPromise
  assert.deepEqual(initiated, ['replay:e1'])

  // A new send() arriving while failed flushReplayEntry is blocked on the wire
  // must buffer behind u1 instead of overtaking it in the write queue.
  const laterSend = conn.send('s', {
    sessionUpdate: 'user_message',
    messageId: 'u2',
    content: [{ type: 'text', text: 'second' }]
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(initiated, ['replay:e1'], 'later send must not overtake earlier buffered v2 update')

  releaseFirst()
  await assert.rejects(() => replayPromise, /replay boom/)
  await Promise.all([earlierSend, laterSend])
  assert.deepEqual(initiated, ['replay:e1', 'u1', 'u2'])
})

test('V2ClientConnection: dispose() resolves an in-flight buffered send() whose ctx.notify is blocked mid-flight', async () => {
  let notifyEntered!: () => void
  const notifyEnteredPromise = new Promise<void>(resolve => {
    notifyEntered = resolve
  })
  const ctx = {
    notify: async () => {
      notifyEntered()
      // Never settles (simulates an aborted transport mid-write).
      await new Promise<void>(() => {})
    }
  } as unknown as v2.AgentContext
  const conn = new V2ClientConnection(ctx)

  let sendResolved = false
  let pendingSend!: Promise<void>
  const replayPromise = conn.replaying('s', async () => {
    pendingSend = conn.send('s', { sessionUpdate: 'state_update', state: 'idle' }).then(() => {
      sendResolved = true
    })
    throw new Error('fail into flush')
  })
  // Attach rejection handler before waiting so the rejection is never unhandled.
  const settledReplay = replayPromise.catch(err => err)

  await notifyEnteredPromise
  assert.equal(sendResolved, false, 'send() is awaiting the in-flight ctx.notify write')

  conn.dispose()
  await Promise.race([
    pendingSend,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('send() hung after dispose()')), 500))
  ])
  assert.equal(sendResolved, true, 'dispose() must promptly resolve in-flight buffered send()')
  void settledReplay
})

test('V2ClientConnection: microtask send() right as an empty replay closes is delivered, never stuck', async () => {
  const delivered: string[] = []
  const ctx = {
    notify: async (_method: string, params: { update: v2.SessionUpdate }) => {
      delivered.push(params.update.sessionUpdate)
    }
  } as unknown as v2.AgentContext
  const conn = new V2ClientConnection(ctx)

  let lateSend!: Promise<void>
  await conn.replaying(
    's',
    async finalize => {
      await finalize()
      // Schedule a send in the microtask immediately after replaying finishes its empty drain.
      lateSend = Promise.resolve().then(() => conn.send('s', { sessionUpdate: 'state_update', state: 'idle' }))
    },
    () => ({ sessionUpdate: 'state_update', state: 'idle' })
  )
  await Promise.race([
    lateSend,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('late send() stuck in buffer')), 500))
  ])
  assert.deepEqual(delivered, ['replay_complete', 'state_update', 'state_update'])
})

test('V2ClientConnection: superseded replayUpdate blocked on flush cannot corrupt winner accumulators', async () => {
  let releaseFirst!: () => void
  const firstBlocked = new Promise<void>(resolve => {
    releaseFirst = resolve
  })
  const sent: v2.SessionUpdate[] = []
  let blockOnce = true
  const ctx = {
    notify: async (_method: string, params: { update: v2.SessionUpdate }) => {
      sent.push(params.update)
      if (blockOnce && params.update.sessionUpdate === 'user_message') {
        blockOnce = false
        await firstBlocked
      }
    }
  } as unknown as v2.AgentContext
  const conn = new V2ClientConnection(ctx)

  const replayA = conn.replaying('s', async () => {
    await conn.sessionUpdate({
      sessionId: 's',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'A1' },
        [replayEntryId]: 'e1',
        [replayUpdate]: true
      } as SessionUpdate
    })
    // Switching to e2 flushes e1 (blocked on the wire).
    await conn.sessionUpdate({ sessionId: 's', update: taggedChunk('e2', 'A2-stale') })
  })

  await new Promise(resolve => setImmediate(resolve))
  // Replay B takes ownership while A is blocked flushing e1.
  const replayB = conn.replaying(
    's',
    async finalize => {
      await conn.sessionUpdate({ sessionId: 's', update: taggedChunk('e2', 'B-only') })
      await finalize()
    },
    () => ({ sessionUpdate: 'state_update', state: 'idle' })
  )

  releaseFirst()
  await Promise.all([replayA, replayB])

  const agentMsgs = sent.filter(u => u.sessionUpdate === 'agent_message') as Array<{
    messageId: string
    content: Array<{ text: string }>
  }>
  assert.equal(agentMsgs.length, 1, 'winner B emits exactly one clean agent_message for e2')
  assert.deepEqual(
    agentMsgs[0]!.content.map(b => b.text),
    ['B-only'],
    'superseded replay A must not append stale blocks into winner B accumulators'
  )
})

test('V2ClientConnection: finalize queues replay_complete and state_update atomically before awaiting either', async () => {
  let releaseMarker!: () => void
  const markerGate = new Promise<void>(resolve => {
    releaseMarker = resolve
  })
  const initiated: string[] = []
  const ctx = {
    notify: async (_method: string, params: { update: v2.SessionUpdate }) => {
      initiated.push(params.update.sessionUpdate)
      if (params.update.sessionUpdate === 'replay_complete') {
        await markerGate
      }
    }
  } as unknown as v2.AgentContext
  const conn = new V2ClientConnection(ctx)

  const done = conn.replaying(
    's',
    async finalize => {
      await finalize()
    },
    () => ({ sessionUpdate: 'state_update', state: 'idle' })
  )

  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(
    initiated,
    ['replay_complete', 'state_update'],
    'state_update must be queued synchronously right behind replay_complete before awaiting marker settlement'
  )
  releaseMarker()
  await done
})

test('V2ClientConnection: existing live drainer stays paused until a failed replay discards stale engine updates', async () => {
  let releaseDrainer!: () => void
  const drainerBlocked = new Promise<void>(resolve => {
    releaseDrainer = resolve
  })
  let releaseFailFlush!: () => void
  const failFlushBlocked = new Promise<void>(resolve => {
    releaseFailFlush = resolve
  })
  const delivered: string[] = []
  let blockedFirstV2 = false
  let blockedFailEntry = false
  const ctx = {
    notify: async (_method: string, params: { update: v2.SessionUpdate }) => {
      const kind = params.update.sessionUpdate
      if (
        kind === 'user_message' &&
        !blockedFirstV2 &&
        (params.update as { messageId?: string }).messageId === 'live-1'
      ) {
        blockedFirstV2 = true
        delivered.push('live-1')
        await drainerBlocked
        return
      }
      if (
        kind === 'user_message' &&
        !blockedFailEntry &&
        (params.update as { messageId?: string }).messageId === 'replay:fail-e1'
      ) {
        blockedFailEntry = true
        delivered.push('replay:fail-e1')
        await failFlushBlocked
        return
      }
      delivered.push(kind === 'notice' ? `notice:${(params.update as { title?: string }).title}` : kind)
    }
  } as unknown as v2.AgentContext
  const conn = new V2ClientConnection(ctx)

  // Start replay A with a buffered v2 item so A's drainer starts and blocks on live-1.
  let liveSend!: Promise<void>
  const replayA = conn.replaying('s', async finalize => {
    liveSend = conn.send('s', {
      sessionUpdate: 'user_message',
      messageId: 'live-1',
      content: [{ type: 'text', text: 'live' }]
    })
    await finalize()
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(delivered.includes('live-1'), 'drainer started and blocked on live-1')

  // Replay B opens while drainer A is blocked, buffers a stale engine notice + history entry, then fails.
  const replayB = conn.replaying('s', async () => {
    await conn.sessionUpdate({
      sessionId: 's',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'partial' },
        [replayEntryId]: 'fail-e1',
        [replayUpdate]: true
      } as SessionUpdate
    })
    await conn.sessionUpdate({
      sessionId: 's',
      update: { sessionUpdate: 'notice', title: 'stale-engine-notice', severity: 'info' }
    })
    throw new Error('replay B failed')
  })
  const settledB = replayB.catch(err => err)

  await new Promise(resolve => setImmediate(resolve))
  assert.ok(delivered.includes('replay:fail-e1'), 'replay B is blocked flushing fail-e1')

  // Release drainer A while B is still blocked flushing fail-e1: A must NOT drain B's stale engine notice!
  releaseDrainer()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(
    delivered.includes('notice:stale-engine-notice'),
    false,
    'existing drainer must stay paused until failed replay B discards stale engine updates'
  )

  releaseFailFlush()
  await Promise.all([replayA, settledB, liveSend])
  assert.equal(
    delivered.includes('notice:stale-engine-notice'),
    false,
    'stale engine notice from failed replay B must never be delivered'
  )
})

test('V2ClientConnection: outer teardown discards stale engine updates from an inner failed replay that exited while outer was flushing', async () => {
  let releaseFlushA!: () => void
  const flushABlocked = new Promise<void>(resolve => {
    releaseFlushA = resolve
  })
  let flushAEntered!: () => void
  const flushAEnteredPromise = new Promise<void>(resolve => {
    flushAEntered = resolve
  })
  const delivered: string[] = []
  const ctx = {
    notify: async (_method: string, params: { update: v2.SessionUpdate }) => {
      const kind = params.update.sessionUpdate
      if (kind === 'user_message' && (params.update as { messageId?: string }).messageId === 'replay:fail-A') {
        delivered.push('replay:fail-A')
        flushAEntered()
        await flushABlocked
        return
      }
      delivered.push(kind === 'notice' ? `notice:${(params.update as { title?: string }).title}` : kind)
    }
  } as unknown as v2.AgentContext
  const conn = new V2ClientConnection(ctx)

  // Replay A accumulates an entry and fails, blocking in failure-path flushReplayEntry (depth === 1).
  const replayA = conn.replaying('s', async () => {
    await conn.sessionUpdate({
      sessionId: 's',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'partial A' },
        [replayEntryId]: 'fail-A',
        [replayUpdate]: true
      } as SessionUpdate
    })
    throw new Error('replay A failed')
  })
  const settledA = replayA.catch(err => err)

  await flushAEnteredPromise
  assert.deepEqual(delivered, ['replay:fail-A'])

  // While A is blocked flushing, replay B opens (depth 1 -> 2), buffers a live engine notice,
  // and fails immediately before any wire write (depth 2 -> 1, leaving ownerB incomplete).
  await assert.rejects(
    () =>
      conn.replaying('s', async () => {
        await conn.sessionUpdate({
          sessionId: 's',
          update: { sessionUpdate: 'notice', severity: 'info', title: 'stale-B-notice' }
        })
        throw new Error('replay B failed immediately')
      }),
    /replay B failed immediately/
  )

  // Release A's failure flush: A now observes currentDepth === 1 with activeOwner === ownerB (completed === false)
  // and must discard B's stale notice instead of draining it.
  releaseFlushA()
  const errA = await settledA
  assert.match(String(errA), /replay A failed/)
  assert.equal(
    delivered.includes('notice:stale-B-notice'),
    false,
    'stale notice from failed inner replay B must be discarded and never drained'
  )

  // Replay state is cleanly cleared: a subsequent live update delivers immediately.
  await conn.sessionUpdate({
    sessionId: 's',
    update: { sessionUpdate: 'notice', severity: 'info', title: 'fresh-live-notice' }
  })
  assert.deepEqual(delivered, ['replay:fail-A', 'notice:fresh-live-notice'])
})

test('V2ClientConnection: evictIfQuiescent is a no-op during replay, live flush, or in-flight delivery, evicts only target once quiescent, and preserves control session', async () => {
  const sent: { sessionId: string; update: v2.SessionUpdate }[] = []
  let flushEntered!: () => void
  const flushEnteredPromise = new Promise<void>(resolve => {
    flushEntered = resolve
  })
  let releaseFlush!: () => void
  const flushGate = new Promise<void>(resolve => {
    releaseFlush = resolve
  })
  let liveDeliveryEntered!: () => void
  const liveDeliveryEnteredPromise = new Promise<void>(resolve => {
    liveDeliveryEntered = resolve
  })
  let releaseLiveDelivery!: () => void
  const liveDeliveryGate = new Promise<void>(resolve => {
    releaseLiveDelivery = resolve
  })

  const ctx = {
    notify: async (_method: unknown, params: { sessionId: string; update: v2.SessionUpdate }) => {
      if (
        params.sessionId === 'target' &&
        params.update.sessionUpdate === 'user_message' &&
        (params.update as { messageId?: string }).messageId === 'buffered-v2'
      ) {
        flushEntered()
        await flushGate
      }
      if (
        params.sessionId === 'target' &&
        params.update.sessionUpdate === 'agent_message_chunk' &&
        (params.update as { content?: { text?: string } }).content?.text === 'in-flight-live'
      ) {
        liveDeliveryEntered()
        await liveDeliveryGate
      }
      sent.push(params)
    }
  } as unknown as v2.AgentContext
  const conn = new V2ClientConnection(ctx)

  const sourcedChunk = (text: string, seq: number): SessionUpdate =>
    ({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
      [sessionSourceSeq]: seq
    }) as SessionUpdate

  const sourcedNotice = (title: string, seq: number): SessionUpdate =>
    ({
      sessionUpdate: 'notice',
      severity: 'info',
      title,
      [sessionSourceSeq]: seq
    }) as SessionUpdate

  // Seed minLiveSourceSeq and currentMessage on both control and target sessions.
  await conn.replaying('control', async (_finalize, _discard, acceptLiveSource) => {
    acceptLiveSource(5)
  })
  await conn.sessionUpdate({ sessionId: 'control', update: sourcedChunk('ctrl-1', 5) })
  const controlMsgId1 = (sent.at(-1)!.update as { messageId: string }).messageId

  await conn.replaying('target', async (_finalize, _discard, acceptLiveSource) => {
    acceptLiveSource(5)
  })
  await conn.sessionUpdate({ sessionId: 'target', update: sourcedChunk('target-1', 5) })

  // Enter replay on target, raise source floor to 10, queue a buffered v2 send,
  // and verify evictIfQuiescent('target') is a no-op during active replay.
  let bufferedSendResolved = false
  let bufferedSend!: Promise<void>
  const replayPromise = conn.replaying('target', async (finalize, _discard, acceptLiveSource) => {
    acceptLiveSource(10)
    bufferedSend = conn
      .send('target', {
        sessionUpdate: 'user_message',
        messageId: 'buffered-v2',
        content: [{ type: 'text', text: 'queued during replay' }]
      })
      .then(() => {
        bufferedSendResolved = true
      })
    assert.equal(conn.evictIfQuiescent('target'), false)
    await conn.sessionUpdate({ sessionId: 'target', update: sourcedNotice('stale-during-replay', 9) })
    await finalize()
  })

  // Now post-replay live flush is blocked delivering buffered-v2.
  await flushEnteredPromise
  assert.equal(bufferedSendResolved, false)

  // evictIfQuiescent('target') must remain a no-op during the blocked post-replay live flush.
  assert.equal(conn.evictIfQuiescent('target'), false)
  await conn.sessionUpdate({ sessionId: 'target', update: sourcedNotice('stale-during-flush', 9) })
  assert.equal(bufferedSendResolved, false)

  releaseFlush()
  await Promise.all([replayPromise, bufferedSend])
  assert.equal(bufferedSendResolved, true, 'buffered app send still resolves cleanly')

  const noticeTitles = (sessionId: string) =>
    sent
      .filter(item => item.sessionId === sessionId && item.update.sessionUpdate === 'notice')
      .map(item => (item.update as { title?: string }).title)
  assert.deepEqual(noticeTitles('target'), [], 'stale predecessor updates stayed filtered during replay and flush')

  // While a deliverLiveUpdate is in flight for target, evictIfQuiescent('target') must be a no-op
  // and minLiveSourceSeq must keep filtering stale seq = 9 updates.
  const inFlightDelivery = conn.sessionUpdate({ sessionId: 'target', update: sourcedChunk('in-flight-live', 10) })
  await liveDeliveryEnteredPromise
  assert.equal(conn.evictIfQuiescent('target'), false)
  await conn.sessionUpdate({ sessionId: 'target', update: sourcedNotice('stale-during-live-delivery', 9) })
  assert.deepEqual(noticeTitles('target'), [], 'stale update stayed filtered while deliverLiveUpdate was in flight')
  releaseLiveDelivery()
  await inFlightDelivery
  const inFlightTargetMsgId = (
    sent.filter(item => item.sessionId === 'target' && item.update.sessionUpdate === 'agent_message_chunk').at(-1)!
      .update as { messageId: string }
  ).messageId

  // Populate target's currentMessage while quiescent and confirm floor and grouping held through in-flight eviction attempt.
  await conn.sessionUpdate({ sessionId: 'target', update: sourcedChunk('target-pre-evict', 10) })
  const targetPreEvictMsgId = (
    sent.filter(item => item.sessionId === 'target' && item.update.sessionUpdate === 'agent_message_chunk').at(-1)!
      .update as { messageId: string }
  ).messageId
  assert.equal(targetPreEvictMsgId, inFlightTargetMsgId, 'currentMessage was not evicted during in-flight delivery')
  await conn.sessionUpdate({ sessionId: 'target', update: sourcedNotice('stale-pre-evict', 9) })
  assert.deepEqual(noticeTitles('target'), [])

  // Now target is quiescent: evict only target.
  assert.equal(conn.evictIfQuiescent('target'), true, 'quiescent target must be evicted')

  const internal = conn as unknown as {
    minLiveSourceSeq: Map<string, number>
    currentMessage: Map<string, unknown>
  }
  assert.equal(internal.minLiveSourceSeq.has('target'), false, 'target minLiveSourceSeq floor must be deleted')
  assert.equal(internal.currentMessage.has('target'), false, 'target currentMessage entry must be deleted')
  assert.equal(internal.minLiveSourceSeq.has('control'), true, 'control minLiveSourceSeq floor must be preserved')
  assert.equal(internal.currentMessage.has('control'), true, 'control currentMessage entry must be preserved')

  // Control session remains completely intact: stale floor and chunk grouping still hold.
  await conn.sessionUpdate({ sessionId: 'control', update: sourcedNotice('stale-control', 4) })
  assert.deepEqual(noticeTitles('control'), [], 'control minLiveSourceSeq remained intact')
  const controlCountBefore = sent.filter(item => item.sessionId === 'control').length
  await conn.sessionUpdate({ sessionId: 'control', update: sourcedChunk('ctrl-2', 5) })
  const newControlUpdates = sent.filter(item => item.sessionId === 'control').slice(controlCountBefore)
  assert.equal(newControlUpdates.length, 1, 'control must deliver the new chunk')
  assert.equal(
    (newControlUpdates[0]!.update as { messageId: string }).messageId,
    controlMsgId1,
    'control currentMessage grouping remained intact'
  )

  // Target was evicted: reopened session with monotonic sourceSeq starts a fresh messageId group.
  const targetCountBefore = sent.filter(item => item.sessionId === 'target').length
  await conn.sessionUpdate({ sessionId: 'target', update: sourcedChunk('reopened-1', 11) })
  await conn.sessionUpdate({ sessionId: 'target', update: sourcedChunk('reopened-2', 11) })
  const reopenedTargetUpdates = sent.filter(item => item.sessionId === 'target').slice(targetCountBefore)
  assert.equal(reopenedTargetUpdates.length, 2, 'reopened target must deliver both new updates')
  const reopenedMsgId1 = (reopenedTargetUpdates[0]!.update as { messageId: string }).messageId
  const reopenedMsgId2 = (reopenedTargetUpdates[1]!.update as { messageId: string }).messageId
  assert.notEqual(reopenedMsgId1, targetPreEvictMsgId, 'target starts a fresh messageId after eviction')
  assert.equal(reopenedMsgId2, reopenedMsgId1, 'reopened target groups consecutive chunks under the new messageId')
})

test('V2ClientConnection: evictWhenQuiescent retries automatically once blocked delivery settles and skips if reopened', async () => {
  let entered!: () => void
  let release!: () => void
  const resetGate = () => {
    const enteredPromise = new Promise<void>(resolve => {
      entered = resolve
    })
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    return { enteredPromise, gate }
  }

  let currentGate = resetGate()
  const ctx = {
    notify: async (_method: unknown, params: { sessionId: string; update: v2.SessionUpdate }) => {
      if (
        params.update.sessionUpdate === 'agent_message_chunk' &&
        (params.update as { content?: { text?: string } }).content?.text === 'blocked'
      ) {
        entered()
        await currentGate.gate
      }
    }
  } as unknown as v2.AgentContext
  const conn = new V2ClientConnection(ctx)
  const internal = conn as unknown as {
    minLiveSourceSeq: Map<string, number>
    currentMessage: Map<string, unknown>
    pendingEvictions: Map<string, () => boolean>
  }

  const sourcedChunk = (text: string, seq: number): SessionUpdate =>
    ({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
      [sessionSourceSeq]: seq
    }) as SessionUpdate

  // Case 1: canEvict stays true -> deferred eviction runs automatically once in-flight delivery finishes.
  await conn.replaying('s-evict', async (_finalize, _discard, acceptLiveSource) => {
    acceptLiveSource(7)
  })
  const blocked1 = conn.sessionUpdate({ sessionId: 's-evict', update: sourcedChunk('blocked', 7) })
  await currentGate.enteredPromise

  assert.equal(
    conn.evictWhenQuiescent('s-evict', () => true),
    false,
    'eviction must defer while live delivery is in flight'
  )
  assert.equal(internal.minLiveSourceSeq.has('s-evict'), true)
  assert.equal(internal.currentMessage.has('s-evict'), true)

  release()
  await blocked1

  assert.equal(internal.minLiveSourceSeq.has('s-evict'), false, 'deferred eviction must delete minLiveSourceSeq')
  assert.equal(internal.currentMessage.has('s-evict'), false, 'deferred eviction must delete currentMessage')
  assert.equal(internal.pendingEvictions.has('s-evict'), false, 'pendingEvictions entry must be cleared after retry')

  // Case 2: canEvict flips false (session reopened) before delivery settles -> deferred eviction is skipped.
  currentGate = resetGate()
  await conn.replaying('s-reopen', async (_finalize, _discard, acceptLiveSource) => {
    acceptLiveSource(9)
  })
  const blocked2 = conn.sessionUpdate({ sessionId: 's-reopen', update: sourcedChunk('blocked', 9) })
  await currentGate.enteredPromise

  let canEvict = true
  assert.equal(
    conn.evictWhenQuiescent('s-reopen', () => canEvict),
    false
  )
  canEvict = false

  release()
  await blocked2

  assert.equal(internal.minLiveSourceSeq.get('s-reopen'), 9, 'reopened session must keep its minLiveSourceSeq floor')
  assert.equal(internal.currentMessage.has('s-reopen'), true, 'reopened session must keep its currentMessage entry')
  assert.equal(internal.pendingEvictions.has('s-reopen'), false, 'skipped pendingEvictions entry must be cleared')
})
