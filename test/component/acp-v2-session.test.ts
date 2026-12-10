import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import { PiRpcProcess, PiRpcRequestTimeoutError } from '../../src/pi-rpc/process.js'
import { FakePiRpcProcess, acpStreamPair } from '../helpers/fakes.js'
import { createPiAcpProtocolRouter } from '../../src/acp/app.js'
import type { PiAcpAgent } from '../../src/acp/agent.js'
import { replayUpdate } from '../../src/acp/replay-entry-id.js'
import type { PiAcpSession } from '../../src/acp/session.js'
import type { SessionStore } from '../../src/acp/session-store.js'

type Update = v2.UpdateSessionNotification

let oldAgentDir: string | undefined
let oldAcpDir: string | undefined

beforeEach(() => {
  oldAgentDir = process.env.PI_CODING_AGENT_DIR
  oldAcpDir = process.env.PI_ACP_DIR
  process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), 'pi-acp-v2-agent-'))
  process.env.PI_ACP_DIR = mkdtempSync(join(tmpdir(), 'pi-acp-v2-store-'))
})

afterEach(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir
  if (oldAcpDir === undefined) delete process.env.PI_ACP_DIR
  else process.env.PI_ACP_DIR = oldAcpDir
})

const TEST_CWD = mkdtempSync(join(tmpdir(), 'pi-acp-v2-cwd-'))
const SESSION_FILE = join(tmpdir(), 'pi-acp-v2-sess.jsonl')

async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), 2_000)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${label} timed out`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/**
 * A deterministic pi stand-in: every spawn returns the same fake process,
 * whose state reports the identity the adapter requires (the seam the v1
 * component tests use).
 */
function patchSpawn(state: Record<string, unknown>): FakePiRpcProcess & { restore(): void } {
  const proc = new FakePiRpcProcess()
  proc.state = state
  const original = PiRpcProcess.spawn
  const restore = () => {
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = original
  }
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => {
    proc.disposed = false
    proc.terminated = false
    return proc
  }
  return Object.assign(proc, { restore })
}

/**
 * The production path end to end: a v2 client over a real (in-memory) wire,
 * routed by the protocol router into the v2 chain.
 */
function connectV2(onAgent?: (agent: PiAcpAgent | null) => void, store?: SessionStore) {
  const updates: Update[] = []
  const [agentSide, clientSide] = acpStreamPair()
  createPiAcpProtocolRouter({ onAgent, store }).connect(agentSide as unknown as v2.Stream)
  const conn = v2
    .client({ name: 'pi-acp-v2-tests' })
    .onNotification(v2.methods.client.session.update, ctx => {
      updates.push(ctx.params)
    })
    .connect(clientSide as unknown as v2.Stream)
  return {
    conn,
    updates,
    received: (sessionUpdate: string) => updates.filter(update => update.update.sessionUpdate === sessionUpdate)
  }
}

/**
 * connectV2 over a wire whose agent→client direction can be blocked: an
 * outbound write then stays pending — client backpressure — while the
 * client→agent direction keeps carrying requests. `attempted` records every
 * attempted write's session-update kind (or 'other') in wire order.
 */
function connectV2Gated(onAgent?: (agent: PiAcpAgent | null) => void, store?: SessionStore) {
  const updates: Update[] = []
  const attempted: string[] = []
  let blocked = false
  let blockOnKind: string | null = null
  const waiters: Array<() => void> = []
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>({
    transform: (chunk, controller) => {
      const message = JSON.parse(new TextDecoder().decode(chunk)) as {
        method?: string
        params?: { update?: { sessionUpdate?: string } }
      }
      const kind = message.method === 'session/update' ? (message.params?.update?.sessionUpdate ?? '') : 'other'
      attempted.push(kind)
      if (blockOnKind !== null && kind === blockOnKind) {
        blocked = true
        blockOnKind = null
      }
      if (!blocked) {
        controller.enqueue(chunk)
        return Promise.resolve()
      }
      return new Promise<void>(resolve => {
        waiters.push(() => {
          controller.enqueue(chunk)
          resolve()
        })
      })
    }
  })
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>()
  createPiAcpProtocolRouter({ onAgent, store }).connect(
    ndJsonStream(agentToClient.writable, clientToAgent.readable) as unknown as v2.Stream
  )
  const conn = v2
    .client({ name: 'pi-acp-v2-tests' })
    .onNotification(v2.methods.client.session.update, ctx => {
      updates.push(ctx.params)
    })
    .connect(ndJsonStream(clientToAgent.writable, agentToClient.readable) as unknown as v2.Stream)
  return {
    conn,
    updates,
    received: (sessionUpdate: string) => updates.filter(update => update.update.sessionUpdate === sessionUpdate),
    gate: {
      block: (): void => {
        blocked = true
      },
      blockOn: (kind: string): void => {
        blockOnKind = kind
      },
      release: (): void => {
        blocked = false
        blockOnKind = null
        for (const waiter of waiters.splice(0)) waiter()
      },
      attempted
    }
  }
}

const fakeState = (sessionId: string, sessionFile: string = SESSION_FILE): Record<string, unknown> => ({
  sessionId,
  sessionFile,
  // A streaming run: the turn stays open until agent_settled, so scripted
  // text deltas stream in-turn and are delivered before the prompt settles —
  // the ordering this suite exists to prove. A false isStreaming would make
  // the engine accept-and-complete the turn before any event, the idle path
  // pi takes for prompts handled without an agent run.
  isStreaming: true,
  model: { provider: 'test', id: 'model', reasoning: true },
  thinkingLevel: 'medium'
})

// A pi-subagents `subagent-async` widget snapshot event, the same wire shape
// the v1 unit suite drives (see test/unit/subagent-updates.test.ts).
const SUBAGENT_WIDGET_PREFIX = 'PI_SUBAGENT_ASYNC_JSON:'
let subagentWidgetId = 0
const subagentWidget = (runs: unknown[]) => ({
  type: 'extension_ui_request',
  id: `subagent-widget-${subagentWidgetId++}`,
  method: 'setWidget',
  widgetKey: 'subagent-async',
  widgetLines: [
    `${SUBAGENT_WIDGET_PREFIX}${JSON.stringify({
      kind: 'pi-subagents.async-status-snapshot',
      version: 1,
      generatedAt: 1,
      omitted: { runs: runs.length, children: 0, byteLimitExceeded: false },
      runs
    })}`
  ]
})
const subagentNode = (spec: { id: string; label?: string; state?: string }) => ({
  kind: 'subagent',
  state: 'running',
  label: spec.label ?? spec.id,
  ...spec
})

// The fields of a v2 subagent_update the stable v2 union models as an
// unknown variant; reading them needs the field cast this suite uses elsewhere.
type SubagentUpdateFields = {
  sessionId?: string
  title?: string
  description?: string
  state?: { state: string; stopReason?: string }
}

async function initialize(conn: { agent: v2.ClientContext }): Promise<void> {
  await withTimeout(
    conn.agent.request(v2.methods.agent.initialize, {
      protocolVersion: 2,
      info: { name: 'pi-acp-v2-tests', version: '0.0.0' }
    }),
    'initialize'
  )
}

test('v2 session lifecycle: new, prompt with translated updates, close', async () => {
  const proc = patchSpawn(fakeState('v2-sess-1'))
  proc.availableThinkingLevels = ['low', 'medium', 'high']
  const { conn, updates, received } = connectV2()
  try {
    await initialize(conn)

    const created = await withTimeout(
      conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }),
      'session/new'
    )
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
    proc.restore()
  }
})

test('v2 announces pi-subagents children as baseline subagent sessions', async () => {
  const proc = patchSpawn(fakeState('v2-subagents'))
  const { conn, updates, received } = connectV2()
  try {
    // No client capability is negotiated: v2 subagents are baseline, so the
    // v2 initialize opts the engine in on its own.
    await initialize(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-subagents',
      prompt: [{ type: 'text', text: 'run the crew' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')
    proc.emit({ type: 'agent_start' })

    // Before the first snapshot, nothing subagent-related is on the wire.
    await waitFor(() => received('state_update').length > 0, 'running snapshot')
    assert.equal(received('subagent_update').length, 0, 'no subagent_update before the first snapshot')
    assert.equal(received('session_message').length, 0, 'no session_message before the first snapshot')

    // First snapshot: three running children.
    proc.emit(
      subagentWidget([
        subagentNode({ id: 'run-1', label: 'Research' }),
        subagentNode({ id: 'run-2', label: 'Review' }),
        subagentNode({ id: 'run-3', label: 'Draft' })
      ])
    )
    await waitFor(() => received('subagent_update').length === 3, 'three child announcements')
    await waitFor(() => received('session_message').length === 3, 'three session_messages')

    // v2-shaped announcements: the engine's fields pass through unchanged.
    assert.deepEqual(received('subagent_update')[0]!.update, {
      sessionUpdate: 'subagent_update',
      sessionId: 'run-1',
      title: 'Research',
      description: 'subagent',
      capabilities: {},
      state: { state: 'running' },
      _meta: {
        piSubagents: { kind: 'subagent', parentId: null, omitted: { runs: 3, children: 0, byteLimitExceeded: false } }
      }
    })

    // The announcements ride the immediate parent session (the notification's
    // sessionId), never the child's own id a regression would route them by.
    const messages = received('session_message')
    for (const notification of [...received('subagent_update'), ...messages]) {
      assert.equal(notification.sessionId, 'v2-subagents', 'announcements ride the parent session')
    }

    // Exactly one session_message per child, each following its announcement.
    assert.equal(messages.length, 3, 'exactly one session_message per child')
    for (const child of ['run-1', 'run-2', 'run-3']) {
      const message = messages.find(m => (m.update as { recipientSessionId?: string }).recipientSessionId === child)
      assert.ok(message, `session_message for ${child}`)
      const announcement = updates.findIndex(
        update =>
          update.update.sessionUpdate === 'subagent_update' &&
          (update.update as SubagentUpdateFields).sessionId === child
      )
      assert.ok(announcement >= 0, `${child} was announced`)
      assert.ok(updates.indexOf(message!) > announcement, `${child}: the announcement precedes its session_message`)
      assert.equal((message!.update as { senderSessionId?: string }).senderSessionId, 'v2-subagents')
      assert.deepEqual((message!.update as { content?: unknown[] }).content, [
        { type: 'text', text: child === 'run-1' ? 'Research' : child === 'run-2' ? 'Review' : 'Draft' }
      ])
    }
    const messageIds = messages.map(message => (message.update as { messageId: string }).messageId)
    assert.equal(new Set(messageIds).size, 3, 'message ids are unique')

    // Second snapshot: run-1 completes, run-3 disappears, run-2 keeps running.
    proc.emit(
      subagentWidget([
        subagentNode({ id: 'run-1', label: 'Research', state: 'complete' }),
        subagentNode({ id: 'run-2', label: 'Review' })
      ])
    )
    const stateOf = (child: string): { state: string; stopReason?: string } | undefined => {
      const last = received('subagent_update')
        .filter(update => (update.update as SubagentUpdateFields).sessionId === child)
        .at(-1)
      return (last?.update as SubagentUpdateFields | undefined)?.state
    }
    await waitFor(() => stateOf('run-1')?.state === 'idle', 'run-1 idle')
    assert.equal(stateOf('run-1')?.stopReason, 'end_turn', 'running → complete maps to idle/end_turn')
    await waitFor(() => stateOf('run-3')?.state === 'unknown', "run-3's disappearance unknown")
    assert.deepEqual(stateOf('run-3'), { state: 'unknown' }, 'the disappearance unknowns, never idles')

    // Settling the turn flushes the still-running child to unknown.
    proc.emit({ type: 'agent_settled' })
    const response = await withTimeout(prompt, 'prompt')
    assert.equal(typeof response.messageId, 'string')
    await waitFor(() => stateOf('run-2')?.state === 'unknown', 'settle flush unknowns the running child')
    // The engine drains its update queue (the child flush included) before
    // resolving the turn, and the v2 idle snapshot follows that resolution:
    // the running child's unknown precedes the parent's terminal idle.
    const flushedUnknown = received('subagent_update').find(
      notification =>
        (notification.update as SubagentUpdateFields).sessionId === 'run-2' &&
        (notification.update as SubagentUpdateFields).state?.state === 'unknown'
    )
    assert.ok(flushedUnknown, 'run-2 was flushed to unknown')
    const terminalIdle = received('state_update')
      .filter(notification => (notification.update as { state?: string }).state === 'idle')
      .at(-1)
    assert.ok(terminalIdle, 'the turn reported its terminal idle')
    assert.ok(
      updates.indexOf(flushedUnknown) < updates.indexOf(terminalIdle),
      "the running child's unknown precedes the parent's terminal idle"
    )
    assert.equal(
      (
        received('subagent_update')
          .filter(update => (update.update as SubagentUpdateFields).sessionId === 'run-1')
          .at(-1)!.update as SubagentUpdateFields
      ).state?.state,
      'idle',
      'the completed child keeps its idle state'
    )
    assert.equal(received('session_message').length, 3, 'no second session_message within the turn')
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2 streamed messages stay whole across subagent announcements', async () => {
  const proc = patchSpawn(fakeState('v2-stream'))
  const { conn, updates, received } = connectV2()
  try {
    await initialize(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-stream',
      prompt: [{ type: 'text', text: 'stream across snapshots' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')
    proc.emit({ type: 'agent_start' })

    // One streamed message interrupted by a child's announcement: snapshots
    // re-emit while async children are live, and they must not split it.
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello ' } })
    proc.emit(subagentWidget([subagentNode({ id: 'run-1', label: 'Research' })]))
    proc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'world' } })
    proc.emit({ type: 'agent_settled' })

    const response = await withTimeout(prompt, 'prompt')
    assert.equal(typeof response.messageId, 'string')
    await waitFor(() => received('agent_message_chunk').length === 2, 'both text chunks')
    await waitFor(() => received('session_message').length === 1, 'the child announcement message')

    const chunks = received('agent_message_chunk')
    const chunkIds = chunks.map(chunk => (chunk.update as { messageId: string }).messageId)
    assert.equal(
      chunkIds[0],
      chunkIds[1],
      'both chunks share one messageId: the announcements did not split the message'
    )
    assert.deepEqual(
      chunks.map(chunk => (chunk.update as { content: { type: string; text: string } }).content),
      [
        { type: 'text', text: 'hello ' },
        { type: 'text', text: 'world' }
      ]
    )

    // Both subagent updates passed through on the wire, between the chunks.
    // (A second subagent_update — the settle flush's unknown — follows the
    // turn; the announcement is the first.)
    const announcement = received('subagent_update')[0]!
    const message = received('session_message')[0]!
    assert.equal((announcement.update as SubagentUpdateFields).sessionId, 'run-1')
    assert.equal((message.update as { recipientSessionId?: string }).recipientSessionId, 'run-1')
    assert.ok(
      updates.indexOf(chunks[0]!) < updates.indexOf(announcement) &&
        updates.indexOf(announcement) < updates.indexOf(message) &&
        updates.indexOf(message) < updates.indexOf(chunks[1]!),
      'the announcement interleaves the two chunks of one message'
    )
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2 resume with replayFrom start replays history through the v2 shapes', async () => {
  const proc = patchSpawn(fakeState('s1'))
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
  const { conn, updates, received } = connectV2(undefined, {
    get: () => ({
      sessionId: 's1',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)
  try {
    await initialize(conn)

    const resumed = await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: TEST_CWD,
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
    proc.restore()
  }
})

test("v2: a rejected overlapping resume preserves the active replay's buffered final entry", async () => {
  const proc = patchSpawn(fakeState('s1'))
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

  const { conn, received } = connectV2(undefined, {
    get: () => ({
      sessionId: 's1',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)
  try {
    await initialize(conn)

    const first = withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: TEST_CWD,
        replayFrom: { type: 'start' }
      }),
      'winning resume'
    )
    // The buffered final entry is the assistant message; the user message
    // upsert proves the replay ran and flushed the first entry.
    await waitFor(() => received('user_message').length === 1, 'first replay to flush its first entry')

    // An overlapping resume with a wrong (but existing) cwd fails validation
    // and rejects without ever superseding the parked load.
    const wrongCwd = mkdtempSync(join(tmpdir(), 'pi-acp-v2-wrong-cwd-'))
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
    proc.restore()
  }
})

test('v2 set_config_option maps id values and rejects boolean values for select options', async () => {
  const proc = patchSpawn(fakeState('v2-sess-config'))
  proc.availableThinkingLevels = ['low', 'medium', 'high']
  const { conn, received } = connectV2()
  try {
    await initialize(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })

    const response = await withTimeout(
      conn.agent.request(v2.methods.agent.session.setConfigOption, {
        sessionId: 'v2-sess-config',
        configId: 'model',
        type: 'id',
        value: 'test/model'
      }),
      'set_config_option'
    )
    assert.deepEqual(proc.models, [{ provider: 'test', modelId: 'model' }])
    assert.equal(response.configOptions.find(option => option.configId === 'model')?.currentValue, 'test/model')
    await waitFor(() => received('config_option_update').length > 0, 'config_option_update')
    const update = received('config_option_update')[0]!.update as {
      configOptions: Array<{ configId: string }>
    }
    assert.ok(update.configOptions.some(option => option.configId === 'model'))

    // Select options like `model` still reject boolean values.
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.setConfigOption, {
            sessionId: 'v2-sess-config',
            configId: 'model',
            type: 'boolean',
            value: true
          }),
          'boolean config value'
        ),
      (err: unknown) => {
        const error = err as { code?: number; message?: string }
        assert.equal(error.code, -32602)
        assert.match(String(error.message), /Expected string value for config option/)
        return true
      }
    )
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2 session/new bridges valid mcpServers and rejects invalid ones with -32602', async () => {
  const proc = patchSpawn(fakeState('v2-sess-mcp'))
  const { conn } = connectV2()
  try {
    await initialize(conn)
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.new, {
            cwd: TEST_CWD,
            mcpServers: [{ type: 'stdio', name: 'bad name!', command: '/usr/bin/mcp', args: [] }]
          }),
          'invalid mcp session/new'
        ),
      (err: unknown) => (err as { code?: number }).code === -32602
    )
    assert.equal(proc.prompts.length, 0, 'no pi work may start for a rejected request')

    const created = await withTimeout(
      conn.agent.request(v2.methods.agent.session.new, {
        cwd: TEST_CWD,
        mcpServers: [{ type: 'stdio', name: 'github', command: '/usr/bin/github-mcp-server', args: [] }]
      }),
      'valid mcp session/new'
    )
    assert.equal(created.sessionId, 'v2-sess-mcp')
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2 close fence is transient: close, then resume and prompt work again', async () => {
  // A restore through the real store validates the JSONL header, so the
  // session file carries the header pi itself would have written.
  const fenceFile = join(tmpdir(), 'pi-acp-v2-fence-sess.jsonl')
  writeFileSync(
    fenceFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-fence',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: TEST_CWD
    }) + '\n'
  )
  const proc = patchSpawn(fakeState('v2-fence', fenceFile))
  proc.terminateOnDispose = true
  const { conn, received } = connectV2()
  try {
    await initialize(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })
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
      conn.agent.request(v2.methods.agent.session.resume, { sessionId: 'v2-fence', cwd: TEST_CWD }),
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
    proc.restore()
  }
})

test('v2 close fence is transient: a never-opened session id does not stay poisoned', async () => {
  const proc = patchSpawn(fakeState('never-opened'))
  proc.terminateOnDispose = true
  const { conn } = connectV2(undefined, {
    get: () => ({
      sessionId: 'never-opened',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)
  try {
    await initialize(conn)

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
      conn.agent.request(v2.methods.agent.session.resume, { sessionId: 'never-opened', cwd: TEST_CWD }),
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
    proc.restore()
  }
})

test('v2 pipelined prompts: one running, no idle between turns', async () => {
  const proc = patchSpawn(fakeState('v2-pipe'))
  const { conn, updates, received } = connectV2()
  try {
    await initialize(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })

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
    proc.restore()
  }
})

test('v2 prompt followed immediately by cancel: cancelled, no full turn', async () => {
  const proc = patchSpawn(fakeState('v2-cancel'))
  const { conn, received } = connectV2()
  try {
    await initialize(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })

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
    proc.restore()
  }
})

test('v2 prompt followed immediately by close: acknowledged without a respawned full turn', async () => {
  const proc = patchSpawn(fakeState('v2-close-race'))
  proc.terminateOnDispose = true
  const { conn, updates } = connectV2()
  try {
    await initialize(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })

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
    proc.restore()
  }
})

test('v2 prompt of an unknown session rejects before any user_message echo', async () => {
  const proc = patchSpawn(fakeState('v2-unknown'))
  const { conn, received } = connectV2()
  try {
    await initialize(conn)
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
    proc.restore()
  }
})

test('v2 turn failure resolves the prompt request and reports the error via idle', async () => {
  const proc = patchSpawn(fakeState('v2-error'))
  const { conn, received } = connectV2()
  try {
    await initialize(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })
    // The pi turn itself fails after insertion.
    ;(proc as unknown as { prompt: unknown }).prompt = async () => {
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
    proc.restore()
  }
})

test('v2 edit tool updates translate the structured diff with a git patch', async () => {
  const proc = patchSpawn(fakeState('v2-diff'))
  const workspace = mkdtempSync(join(tmpdir(), 'pi-acp-v2-diff-'))
  const editedFile = join(workspace, 'file.txt')
  writeFileSync(editedFile, 'old line\n')
  const { conn, received } = connectV2()
  try {
    await initialize(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })

    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 't-edit',
      toolName: 'edit',
      args: { path: editedFile, edits: [{ oldText: 'old line', newText: 'new line' }] }
    })
    writeFileSync(editedFile, 'new line\n')
    proc.emit({ type: 'tool_execution_end', toolCallId: 't-edit', toolName: 'edit', result: 'edited', isError: false })

    await waitFor(
      () => received('tool_call_update').some(update => (update.update as { status?: string }).status === 'completed'),
      'completed edit tool call'
    )
    const completed = received('tool_call_update').find(
      update => (update.update as { status?: string }).status === 'completed'
    )
    const content = (completed!.update as { content?: unknown[] }).content
    assert.ok(content?.length, 'diff content preserved')
    const diff = content![0] as {
      type: string
      changes: Array<{ operation: string; path: string; fileType?: string }>
      patch?: { format: string; text: string }
    }
    assert.equal(diff.type, 'diff')
    assert.deepEqual(diff.changes, [{ operation: 'modify', path: editedFile, fileType: 'text' }])
    assert.equal(diff.patch?.format, 'git_patch')
    assert.match(diff.patch?.text ?? '', /^diff --git /m)
    assert.match(diff.patch?.text ?? '', /-old line/)
    assert.match(diff.patch?.text ?? '', /\+new line/)
    // The translated content is valid per the installed v2 schema guard.
    assert.ok(v2.ToolCallContent.isDiff(diff as v2.ToolCallContent))
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2 replay: one message per retained entry, deterministic ids, and repeat replays replace instead of duplicating', async () => {
  const proc = patchSpawn(fakeState('s1'))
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

  const { conn, updates } = connectV2(undefined, {
    get: () => ({
      sessionId: 's1',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)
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
    await initialize(conn)

    const replay = () =>
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: TEST_CWD,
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
    proc.restore()
  }
})

test('v2 replay: overlapping resume windows keep the replay translation until the last window closes', async () => {
  const proc = patchSpawn(fakeState('s1'))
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

  const { conn, updates } = connectV2(undefined, {
    get: () => ({
      sessionId: 's1',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)
  try {
    await initialize(conn)

    // Two concurrent resume-with-replay requests: the engine admits one
    // load and supersedes the other, but both replay windows are open while
    // they settle — the loser's window end must not close the winner's.
    const [first, second] = await Promise.allSettled([
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: TEST_CWD,
        replayFrom: { type: 'start' }
      }),
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: TEST_CWD,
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
    proc.restore()
  }
})

test('v2 replay: a window opened while an older window finalizes still emits its full buffered history', async () => {
  const proc = patchSpawn(fakeState('s1'))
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

  const { conn, updates, received, gate } = connectV2Gated(undefined, {
    get: () => ({ sessionId: 's1', cwd: TEST_CWD, sessionFile: SESSION_FILE, updatedAt: new Date().toISOString() }),
    upsert() {}
  } as unknown as SessionStore)
  try {
    await initialize(conn)

    const resume = () =>
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: TEST_CWD,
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
    proc.restore()
  }
})

test('v2 bare close then prompt, with no resume: the fence clears and a lazily restored full turn runs', async () => {
  // A restore through the real store validates the JSONL header, so the
  // session file carries the header pi itself would have written.
  const pinFile = join(tmpdir(), 'pi-acp-v2-pin-sess.jsonl')
  writeFileSync(
    pinFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-pin',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: TEST_CWD
    }) + '\n'
  )
  const proc = patchSpawn(fakeState('v2-pin', pinFile))
  proc.terminateOnDispose = true
  const { conn, received } = connectV2()
  try {
    await initialize(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })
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
    proc.restore()
  }
})

test('v2 close completing while a stored-session prompt validates fails the prompt closed without a respawn', async () => {
  const raceFile = join(tmpdir(), 'pi-acp-v2-race-sess.jsonl')
  writeFileSync(
    raceFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-race',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: TEST_CWD
    }) + '\n'
  )
  const proc = patchSpawn(fakeState('v2-race', raceFile))
  proc.terminateOnDispose = true
  const { conn, received } = connectV2()
  try {
    await initialize(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })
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
    proc.restore()
  }
})

test('v2 cancel during a stored-session prompt validation cancels that turn when admitted', async () => {
  // The prompt validates the stored session through a real repository read,
  // so the file carries the header pi itself would have written.
  const cancelFile = join(tmpdir(), 'pi-acp-v2-cancel-race-sess.jsonl')
  writeFileSync(
    cancelFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-cancel-race',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: TEST_CWD
    }) + '\n'
  )
  const proc = patchSpawn(fakeState('v2-cancel-race', cancelFile))
  proc.terminateOnDispose = true
  let activeAgent: PiAcpAgent | null = null
  const { conn, received } = connectV2(agent => {
    activeAgent = agent
  })
  try {
    await initialize(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })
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
    proc.restore()
  }
})

test('v2 fresh connection prompts a persisted session: lazy restore with no false close-fence rejection', async () => {
  // A restore through the real store validates the JSONL header, so the
  // session file carries the header pi itself would have written.
  const freshFile = join(tmpdir(), 'pi-acp-v2-fresh-sess.jsonl')
  writeFileSync(
    freshFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-fresh',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: TEST_CWD
    }) + '\n'
  )
  const proc = patchSpawn(fakeState('v2-fresh', freshFile))
  proc.terminateOnDispose = true
  // Connection one creates and runs the session; its wire then closes.
  const first = connectV2()
  try {
    await initialize(first.conn)
    await first.conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })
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
    await initialize(second.conn)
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
    proc.restore()
  }
})

test('v2 replay of an interleaved entry: one message re-emitting ALL its text across the tool call', async () => {
  const proc = patchSpawn(fakeState('s1'))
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

  const { conn, updates } = connectV2(undefined, {
    get: () => ({
      sessionId: 's1',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)
  try {
    await initialize(conn)

    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 's1',
        cwd: TEST_CWD,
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
    proc.restore()
  }
})

test('v2 delete racing a close: the fence holds until both settle', async () => {
  // The session file lives inside the agent's discovery root, as real pi
  // lays it out.
  const sessionsDir = join(process.env.PI_CODING_AGENT_DIR!, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const overlapFile = join(sessionsDir, 'pi-acp-v2-c3-sess.jsonl')
  writeFileSync(
    overlapFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-c3',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: TEST_CWD
    }) + '\n'
  )
  const proc = patchSpawn(fakeState('v2-c3', overlapFile))
  proc.terminateOnDispose = true
  const { conn, updates } = connectV2()
  try {
    await initialize(conn)
    await conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD })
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
    proc.restore()
  }
})

test('v2 replay_complete: emitted once on empty replay, omitted when replayFrom is absent/null or on failed/superseded replay, and buffers live updates safely', async () => {
  const proc = patchSpawn(fakeState('v2-rc-1'))
  proc.terminateOnDispose = true
  proc.entrySnapshot = { entries: [], leafId: null }

  const store = {
    get: () => ({
      sessionId: 'v2-rc-1',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore

  const { conn, updates, received } = connectV2(undefined, store)
  try {
    await initialize(conn)

    // 1. Empty replay still emits replay_complete once before state_update.
    const emptyResumed = await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 'v2-rc-1',
        cwd: TEST_CWD,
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
        cwd: TEST_CWD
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
        cwd: TEST_CWD,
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
        cwd: TEST_CWD,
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
            cwd: TEST_CWD,
            replayFrom: { type: 'start' }
          }),
          'failing replay'
        ),
      (err: unknown) => (err as { code?: number }).code === -32603
    )
    assert.equal(received('replay_complete').length, 0)
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2 session/set_title and strictly read-only session/status', async () => {
  const sessionsDir = join(process.env.PI_CODING_AGENT_DIR!, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const sessionFile = join(sessionsDir, 'v2-title-status.jsonl')
  writeFileSync(
    sessionFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'v2-ts-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: TEST_CWD
    }) + '\n'
  )

  let spawnCalls = 0
  const proc = new FakePiRpcProcess()
  proc.state = fakeState('v2-ts-1', sessionFile)
  proc.terminateOnDispose = true
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => {
    spawnCalls += 1
    return proc
  }

  const { conn, received } = connectV2()
  try {
    await initialize(conn)

    // Unknown session: both set_title and status return -32002 without spawning.
    await assert.rejects(
      () =>
        withTimeout(conn.agent.request(v2.methods.agent.session.status, { sessionId: 'missing-id' }), 'status unknown'),
      (err: unknown) => (err as { code?: number }).code === -32002
    )
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.setTitle, { sessionId: 'missing-id', title: 'Nope' }),
          'set_title unknown'
        ),
      (err: unknown) => (err as { code?: number }).code === -32002
    )
    assert.equal(spawnCalls, 0)

    // Saved on-disk session: status returns { status: 'saved' } (no state, no spawn).
    const savedStatus = await withTimeout(
      conn.agent.request(v2.methods.agent.session.status, { sessionId: 'v2-ts-1' }),
      'status saved'
    )
    assert.deepEqual(savedStatus, { status: 'saved' })
    assert.equal(spawnCalls, 0, 'session/status must never spawn pi')

    // Stored session rename via set_title persists without spawning and appears in session/list.
    const storedRename = await withTimeout(
      conn.agent.request(v2.methods.agent.session.setTitle, { sessionId: 'v2-ts-1', title: '  Stored Title  ' }),
      'set_title stored'
    )
    assert.deepEqual(storedRename, { title: 'Stored Title' })
    assert.equal(spawnCalls, 0, 'renaming a saved session must not spawn pi')
    const listed = await withTimeout(conn.agent.request(v2.methods.agent.session.list, { cwd: TEST_CWD }), 'list')
    assert.equal(listed.sessions.find(s => s.sessionId === 'v2-ts-1')?.title, 'Stored Title')

    // Invalid empty title returns -32602.
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.setTitle, { sessionId: 'v2-ts-1', title: '   ' }),
          'set_title blank'
        ),
      (err: unknown) => (err as { code?: number }).code === -32602
    )

    // Open session (idle): status reports open + idle.
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'session/new')
    const openIdle = await withTimeout(
      conn.agent.request(v2.methods.agent.session.status, { sessionId: 'v2-ts-1' }),
      'status open idle'
    )
    assert.deepEqual(openIdle, { status: 'open', state: { state: 'idle' } })

    // Live rename emits session_info_update and updates title.
    const liveRename = await withTimeout(
      conn.agent.request(v2.methods.agent.session.setTitle, { sessionId: 'v2-ts-1', title: 'Live Title' }),
      'set_title live'
    )
    assert.deepEqual(liveRename, { title: 'Live Title' })
    await waitFor(
      () => received('session_info_update').some(u => (u.update as { title?: string }).title === 'Live Title'),
      'session_info_update for live rename'
    )

    // Open session (running): status reports open + running while prompt is in flight.
    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-ts-1',
      prompt: [{ type: 'text', text: 'working' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatched')
    const openRunning = await withTimeout(
      conn.agent.request(v2.methods.agent.session.status, { sessionId: 'v2-ts-1' }),
      'status open running'
    )
    assert.deepEqual(openRunning, { status: 'open', state: { state: 'running' } })

    proc.emit({ type: 'agent_start' })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(prompt, 'prompt settle')

    const backToIdle = await withTimeout(
      conn.agent.request(v2.methods.agent.session.status, { sessionId: 'v2-ts-1' }),
      'status back to idle'
    )
    assert.deepEqual(backToIdle, { status: 'open', state: { state: 'idle' } })

    await withTimeout(conn.agent.request(v2.methods.agent.session.close, { sessionId: 'v2-ts-1' }), 'close')
    const afterClose = await withTimeout(
      conn.agent.request(v2.methods.agent.session.status, { sessionId: 'v2-ts-1' }),
      'status after close'
    )
    assert.deepEqual(afterClose, { status: 'saved' })
  } finally {
    conn.close()
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('v2 availableCommands: setup responses return pi + builtin commands without duplicate immediate update, and healthy getCommands errors fall back to builtins', async () => {
  const proc = patchSpawn(fakeState('v2-cmds-1'))
  ;(proc as unknown as { getCommands: () => Promise<unknown> }).getCommands = async () => ({
    commands: [{ name: 'initial-cmd', description: 'Initial command', source: 'prompt', location: 'project' }]
  })

  const { conn, received } = connectV2(undefined, {
    get: () => ({
      sessionId: 'v2-cmds-1',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)
  try {
    await initialize(conn)

    const created = await withTimeout(
      conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }),
      'session/new'
    )
    assert.ok(created.availableCommands?.some(cmd => cmd.type === 'command' && cmd.name === 'initial-cmd'))
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(received('available_commands_update').length, 0, 'no duplicate immediate notification on session/new')

    // When the session is still healthy and open, a non-fatal getCommands failure falls back to builtins.
    ;(proc as unknown as { getCommands: () => Promise<unknown> }).getCommands = async () => {
      throw new Error('unsupported command')
    }
    const resumed = await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, { sessionId: 'v2-cmds-1', cwd: TEST_CWD }),
      'session/resume'
    )
    assert.ok(resumed.availableCommands?.some(cmd => cmd.type === 'command' && cmd.name === 'compact'))
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(
      received('available_commands_update').length,
      0,
      'no duplicate immediate notification on session/resume'
    )
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2 bash display terminals: live streaming, CRLF, truncation replacement, images, exitStatus, and replay replacement', async () => {
  const proc = patchSpawn(fakeState('v2-bash-1'))
  proc.terminateOnDispose = true
  const { conn, updates, received } = connectV2(undefined, {
    get: () => ({
      sessionId: 'v2-bash-1',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)

  try {
    await initialize(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'session/new')

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-bash-1',
      prompt: [{ type: 'text', text: 'run bash' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')
    proc.emit({ type: 'agent_start' })

    // Live bash: initial terminal_update precedes tool_call_update, chunks stream CRLF base64,
    // truncation gap falls back to authoritative terminal_update.output, and images attach cleanly.
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'b1',
      toolName: 'bash',
      args: { command: 'printf "a\\r\\nb\\r\\n"' }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'b1',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'a\r\n' }] }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'b1',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'a\r\nb\r\n' }] }
    })
    // Simulate a truncation gap (window jumped past previous lines).
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'b1',
      toolName: 'bash',
      partialResult: {
        content: [{ type: 'text', text: 'line50\r\nline51' }],
        details: {
          truncation: {
            truncated: true,
            totalLines: 51,
            totalBytes: 5000,
            outputLines: 2,
            content: 'line50\r\nline51'
          }
        }
      }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'b1',
      toolName: 'bash',
      result: {
        content: [
          { type: 'text', text: 'line50\r\nline51\n[truncated]' },
          { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }
        ],
        details: {
          exitCode: 0,
          truncation: {
            truncated: true,
            totalLines: 51,
            totalBytes: 5000,
            outputLines: 2,
            content: 'line50\r\nline51'
          }
        }
      },
      isError: false
    })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(prompt, 'bash prompt')

    const termUpdates = received('terminal_update').map(u => u.update as v2.TerminalUpdate)
    const termChunks = received('terminal_output_chunk').map(u => u.update as v2.TerminalOutputChunk)
    const toolUpdates = received('tool_call_update').map(u => u.update as v2.ToolCallUpdate)

    // Initial terminal_update precedes the first tool_call_update referencing b1.
    const firstTermIdx = updates.findIndex(u => u.update.sessionUpdate === 'terminal_update')
    const firstToolIdx = updates.findIndex(u => u.update.sessionUpdate === 'tool_call_update')
    assert.ok(firstTermIdx >= 0 && firstToolIdx > firstTermIdx, 'initial terminal_update precedes tool_call_update')

    assert.equal(termUpdates[0]?.capabilities, undefined, 'capabilities.cancel must not be advertised')
    assert.deepEqual(termUpdates[0], {
      sessionUpdate: 'terminal_update',
      terminalId: 'b1',
      command: 'printf "a\\r\\nb\\r\\n"',
      cwd: TEST_CWD
    })

    // Clean incremental chunks preserve CRLF verbatim.
    assert.deepEqual(
      termChunks.map(c => Buffer.from(c.data, 'base64').toString('utf8')),
      ['a\r\n', 'b\r\n', '\n[truncated]']
    )

    // Truncation gap emitted an authoritative replacement terminal_update.output.
    const replacement = termUpdates.find(u => u.output != null)
    assert.ok(replacement, 'truncation gap falls back to authoritative terminal_update.output')
    assert.equal(Buffer.from(replacement!.output!.data, 'base64').toString('utf8'), 'line50\r\nline51')

    // Completion emitted exitStatus without leaking v1 _meta.
    const exited = termUpdates.find(u => u.exitStatus != null)
    assert.deepEqual(exited?.exitStatus, { exitCode: 0 })
    assert.ok(
      toolUpdates.every(u => u._meta == null),
      'v1 _meta.terminal_* never leaks onto v2 tool_call_update'
    )

    // Initial tool_call carries terminal reference; final tool_call_update preserves image without duplicating text.
    assert.deepEqual(toolUpdates[0]?.content, [{ type: 'terminal', terminalId: 'b1' }])
    const finalTool = toolUpdates.at(-1)
    assert.equal(finalTool?.status, 'completed')
    assert.deepEqual(finalTool?.content, [
      { type: 'terminal', terminalId: 'b1' },
      { type: 'content', content: { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' } }
    ])

    // Replay of bash history emits authoritative terminal_update (no terminal_output_chunk).
    updates.length = 0
    proc.entrySnapshot = {
      entries: [
        {
          id: 'e1',
          parentId: null,
          timestamp: '',
          type: 'message',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'rb1', name: 'bash', arguments: { command: 'echo replay' } }]
          }
        },
        {
          id: 'e2',
          parentId: 'e1',
          timestamp: '',
          type: 'message',
          message: {
            role: 'toolResult',
            toolCallId: 'rb1',
            toolName: 'bash',
            content: [{ type: 'text', text: 'replayed\r\n' }],
            details: { exitCode: 0 },
            isError: false
          }
        }
      ],
      leafId: 'e2'
    }
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 'v2-bash-1',
        cwd: TEST_CWD,
        replayFrom: { type: 'start' }
      }),
      'replay bash'
    )
    assert.equal(received('terminal_output_chunk').length, 0, 'replay never emits terminal_output_chunk')
    const replayedTerms = received('terminal_update').map(u => u.update as v2.TerminalUpdate)
    assert.equal(replayedTerms.length, 2)
    assert.deepEqual(replayedTerms[0], {
      sessionUpdate: 'terminal_update',
      terminalId: 'rb1',
      command: 'echo replay',
      cwd: TEST_CWD
    })
    assert.deepEqual(replayedTerms[1], {
      sessionUpdate: 'terminal_update',
      terminalId: 'rb1',
      output: { data: Buffer.from('replayed\r\n', 'utf8').toString('base64') },
      exitStatus: { exitCode: 0 }
    })
    assert.equal(received('replay_complete').length, 1)
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2 subagent cwd passthrough and ToolCallContent::Session on subagent tool completion', async () => {
  const proc = patchSpawn(fakeState('v2-sub-links'))
  const { conn, received } = connectV2()
  try {
    await initialize(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'session/new')

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-sub-links',
      prompt: [{ type: 'text', text: 'delegate' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')
    proc.emit({ type: 'agent_start' })
    proc.emit(
      subagentWidget([
        { ...subagentNode({ id: 'child-abs', label: 'Worker' }), cwd: TEST_CWD },
        { ...subagentNode({ id: 'child-rel', label: 'Rel' }), cwd: 'relative/dir' }
      ])
    )
    proc.emit({ type: 'tool_execution_start', toolCallId: 'sub-call-1', toolName: 'subagent', args: { task: 'work' } })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'sub-call-1',
      toolName: 'subagent',
      result: {
        content: [{ type: 'text', text: 'Dispatched worker' }],
        details: { asyncId: 'child-abs' }
      },
      isError: false
    })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(prompt, 'prompt settle')

    const subUpdates = received('subagent_update').map(u => u.update as v2.SubagentUpdate)
    assert.equal(subUpdates.find(u => u.sessionId === 'child-abs' && u.title === 'Worker')?.cwd, TEST_CWD)
    assert.equal('cwd' in (subUpdates.find(u => u.sessionId === 'child-rel' && u.title === 'Rel') ?? {}), false)

    const toolEnd = received('tool_call_update')
      .map(u => u.update as v2.ToolCallUpdate)
      .find(u => u.toolCallId === 'sub-call-1' && u.status === 'completed')
    assert.deepEqual(toolEnd?.content, [
      { type: 'content', content: { type: 'text', text: 'Dispatched worker' } },
      { type: 'session', sessionId: 'child-abs' }
    ])
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2 replay: overlapping replay A blocked on wire finalization superseded by replay B emits no stray replay_complete', async () => {
  const proc = patchSpawn(fakeState('v2-sup-fin'))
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

  const { conn, updates, received, gate } = connectV2Gated(undefined, {
    get: () => ({
      sessionId: 'v2-sup-fin',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)
  try {
    await initialize(conn)

    const resume = () =>
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 'v2-sup-fin',
        cwd: TEST_CWD,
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
    proc.restore()
  }
})

test('v2 validation-rejected resume does not split live currentMessage or drop buffered live updates of an overlapping replay', async () => {
  const proc = patchSpawn(fakeState('v2-val-rej'))
  proc.terminateOnDispose = true
  const wrongCwd = mkdtempSync(join(tmpdir(), 'pi-acp-v2-wrong-'))
  const store = {
    get: () => ({
      sessionId: 'v2-val-rej',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore

  const { conn, updates, received } = connectV2(undefined, store)
  try {
    await initialize(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'session/new')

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
            cwd: TEST_CWD,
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
      cwd: TEST_CWD,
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
    proc.restore()
  }
})

test('v2 no-cursor session/resume does not resolve before its state_update is delivered on the wire', async () => {
  const proc = patchSpawn(fakeState('v2-nocursor-wire'))
  proc.terminateOnDispose = true
  const store = {
    get: () => ({
      sessionId: 'v2-nocursor-wire',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore

  const { conn, received, gate } = connectV2Gated(undefined, store)
  try {
    await initialize(conn)

    gate.block()
    let resolved = false
    const resumed = conn.agent
      .request(v2.methods.agent.session.resume, {
        sessionId: 'v2-nocursor-wire',
        cwd: TEST_CWD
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
    conn.close()
    proc.restore()
  }
})

test('v2 session/close and session/delete racing session/resume parked on getCommands reject without leaking post-close state_update, and Pi crash during newSession getCommands cleans up', async () => {
  const sessionsDir = join(process.env.PI_CODING_AGENT_DIR!, 'sessions')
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
        cwd: TEST_CWD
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
    const proc = patchSpawn(fakeState(id, file))
    proc.terminateOnDispose = true
    let releaseCommands: (() => void) | undefined
    ;(proc as unknown as { getCommands: () => Promise<unknown> }).getCommands = () =>
      new Promise((resolve, reject) => {
        releaseCommands = () => {
          if (scenario.rejectOnDispose && proc.disposeCount > 0) reject(new Error('pi process disposed'))
          else resolve({ commands: [] })
        }
      })

    const { conn, received } = connectV2()
    try {
      await initialize(conn)

      const resuming = conn.agent.request(v2.methods.agent.session.resume, { sessionId: id, cwd: TEST_CWD })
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
      proc.restore()
    }
  }

  // 2. Pi crash during v2 session/new getCommands() rejects and cleans up the new session.
  const crashFile = makeSessionFile('v2-new-cmd-crash')
  const proc = patchSpawn(fakeState('v2-new-cmd-crash', crashFile))
  proc.terminateOnDispose = true
  ;(proc as unknown as { getCommands: () => Promise<unknown> }).getCommands = async () => {
    proc.emitTermination()
    throw new Error('pi process exited during get_commands')
  }

  let agentRef: PiAcpAgent | null = null
  const { conn } = connectV2(agent => {
    agentRef = agent
  })
  try {
    await initialize(conn)
    await assert.rejects(
      () => withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'crashing newSession'),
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
    proc.restore()
  }
})

test('v2 replay: completed bash toolResult and bashExecution with empty output emit explicit output: { data: "" }', async () => {
  const proc = patchSpawn(fakeState('v2-bash-empty'))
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

  const { conn, received } = connectV2(undefined, {
    get: () => ({
      sessionId: 'v2-bash-empty',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)
  try {
    await initialize(conn)
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 'v2-bash-empty',
        cwd: TEST_CWD,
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
    proc.restore()
  }
})

test('v2 replay: autonomous custom message arriving during get_entries emits retained replay:<entryId> before replay_complete without duplicating the buffered live copy', async () => {
  const proc = patchSpawn(fakeState('v2-custom-overlap'))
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

  const { conn, updates, received } = connectV2(undefined, {
    get: () => ({
      sessionId: 'v2-custom-overlap',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)
  try {
    await initialize(conn)
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId: 'v2-custom-overlap',
        cwd: TEST_CWD,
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
    proc.restore()
  }
})

test('v2 replay: superseded Replay A parked on disposable proc.pendingRequest never flushes replay:a1 or v2 updates ahead of Replay B', async () => {
  const procA = new FakePiRpcProcess()
  procA.state = fakeState('v2-sup-pending')
  procA.terminateOnDispose = true
  procA.entrySnapshot = {
    entries: [{ id: 'a1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'A' } }],
    leafId: 'a1'
  }
  procA.getAvailableModels = () => procA.pendingRequest(new Promise(() => {}))

  const procB = new FakePiRpcProcess()
  procB.state = fakeState('v2-sup-pending')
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
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => {
    spawnCount += 1
    return spawnCount === 1 ? procA : procB
  }

  const { conn, updates, received } = connectV2(undefined, {
    get: () => ({
      sessionId: 'v2-sup-pending',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)
  try {
    await initialize(conn)

    const replayA = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId: 'v2-sup-pending',
      cwd: TEST_CWD,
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
      cwd: TEST_CWD,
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
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('v2 replay: prompt arriving while replaying resume is parked inside restoreSession does not leak echo or running ahead of replay_complete', async () => {
  const proc = patchSpawn(fakeState('v2-prompt-in-restore'))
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

  const { conn, updates } = connectV2(undefined, {
    get: () => ({
      sessionId: 'v2-prompt-in-restore',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)
  try {
    await initialize(conn)

    const replaying = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId: 'v2-prompt-in-restore',
      cwd: TEST_CWD,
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
    proc.restore()
  }
})

test('v2 replay: once replay_complete is emitted under backpressure, state_update follows and resume commits without orphan error', async () => {
  const proc = patchSpawn(fakeState('v2-commit-final'))
  proc.terminateOnDispose = true
  proc.entrySnapshot = { entries: [], leafId: null }

  const { conn, updates, received, gate } = connectV2Gated(undefined, {
    get: () => ({
      sessionId: 'v2-commit-final',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore)
  try {
    await initialize(conn)

    gate.block()
    const replaying = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId: 'v2-commit-final',
      cwd: TEST_CWD,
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
    proc.restore()
  }
})

test('v2 setup: get_commands timeout quarantining proc before child exit rejects and evicts on session/new and session/resume', async () => {
  const sessionsDir = join(process.env.PI_CODING_AGENT_DIR!, 'sessions')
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
        cwd: TEST_CWD
      }) + '\n'
    )
    return file
  }

  // 1. v2 session/new: get_commands timeout quarantines proc synchronously before child exit.
  {
    const id = 'v2-timeout-new'
    const file = makeSessionFile(id)
    const proc = patchSpawn(fakeState(id, file))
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
      await initialize(conn)
      await assert.rejects(
        () => withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'timeout newSession'),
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
      proc.restore()
    }
  }

  // 2. v2 session/resume (no-cursor): get_commands timeout quarantines proc before child exit, rejects, and evicts.
  {
    const id = 'v2-timeout-resume'
    const file = makeSessionFile(id)
    const proc = patchSpawn(fakeState(id, file))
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
      await initialize(conn)
      await assert.rejects(
        () =>
          withTimeout(
            conn.agent.request(v2.methods.agent.session.resume, { sessionId: id, cwd: TEST_CWD }),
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
      proc.restore()
    }
  }
})

test('v2 replay: stale sendLoadUpdate queued behind a blocked lastEmit write is dropped after supersede without corrupting winner accumulators', async () => {
  const sessionId = 'v2-stale-lastemit'
  const procA = new FakePiRpcProcess()
  procA.state = fakeState(sessionId)
  procA.terminateOnDispose = true
  procA.entrySnapshot = {
    entries: [
      { id: 'shared', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'stale A' } }
    ],
    leafId: 'shared'
  }

  const procC = new FakePiRpcProcess()
  procC.state = fakeState(sessionId)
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
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => {
    spawnCount += 1
    return spawnCount === 1 ? procA : procC
  }

  let agentRef: PiAcpAgent | null = null
  const { conn, updates, received, gate } = connectV2Gated(
    agent => {
      agentRef = agent
    },
    {
      get: () => ({
        sessionId,
        cwd: TEST_CWD,
        sessionFile: SESSION_FILE,
        updatedAt: new Date().toISOString()
      }),
      upsert() {}
    } as unknown as SessionStore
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
    await initialize(conn)

    const resume = () =>
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd: TEST_CWD,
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
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('v2 bash display terminals: aborted live bash and unclosed replayed bash emit empty exitStatus and failed status without v1 terminal_exit meta', async () => {
  // 1. Live v2 bash tool call interrupted by process termination (terminalizeToolCalls).
  {
    const sessionId = 'v2-bash-abort-live'
    const proc = patchSpawn(fakeState(sessionId))
    proc.terminateOnDispose = true
    const { conn, received } = connectV2()
    try {
      await initialize(conn)
      await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'session/new')

      const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: 'run long bash' }]
      })
      await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')
      proc.emit({ type: 'agent_start' })
      proc.emit({
        type: 'tool_execution_start',
        toolCallId: 'b-abort',
        toolName: 'bash',
        args: { command: 'sleep 60' }
      })
      await waitFor(
        () => received('tool_call_update').some(u => (u.update as v2.ToolCallUpdate).toolCallId === 'b-abort'),
        'live bash tool_call_update emitted'
      )

      proc.emitTermination({ reason: 'exit', code: 137, signal: 'SIGKILL', expected: false })
      const response = await withTimeout(prompt, 'terminated bash prompt')
      assert.equal(typeof response.messageId, 'string')
      await waitFor(
        () =>
          received('state_update').some(u => (u.update as { state?: string; stopReason?: string }).state === 'idle'),
        'terminated turn reported idle error state'
      )

      const terms = received('terminal_update').map(u => u.update as v2.TerminalUpdate)
      const exitTerm = terms.find(t => t.terminalId === 'b-abort' && t.exitStatus !== undefined)
      assert.deepEqual(exitTerm, {
        sessionUpdate: 'terminal_update',
        terminalId: 'b-abort',
        exitStatus: {}
      })

      const toolUpdates = received('tool_call_update')
        .map(u => u.update as v2.ToolCallUpdate & { _meta?: Record<string, unknown> })
        .filter(u => u.toolCallId === 'b-abort')
      const failedUpdate = toolUpdates.find(u => u.status === 'failed')
      assert.ok(failedUpdate, 'aborted live bash must emit tool_call_update with status failed')
      for (const update of toolUpdates) {
        assert.equal(update._meta?.terminal_exit, undefined, 'v2 live bash must not emit v1 _meta.terminal_exit')
      }
    } finally {
      conn.close()
      proc.restore()
    }
  }

  // 2. Unclosed bash toolCall at the end of replayed v2 history (openToolCalls).
  {
    const sessionId = 'v2-bash-unclosed-replay'
    const proc = patchSpawn(fakeState(sessionId))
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
            content: [{ type: 'toolCall', id: 'rb-open', name: 'bash', arguments: { command: 'sleep 60' } }]
          }
        }
      ],
      leafId: 'e1'
    }

    const { conn, updates, received } = connectV2(undefined, {
      get: () => ({
        sessionId,
        cwd: TEST_CWD,
        sessionFile: SESSION_FILE,
        updatedAt: new Date().toISOString()
      }),
      upsert() {}
    } as unknown as SessionStore)
    try {
      await initialize(conn)
      await withTimeout(
        conn.agent.request(v2.methods.agent.session.resume, {
          sessionId,
          cwd: TEST_CWD,
          replayFrom: { type: 'start' }
        }),
        'replay unclosed bash'
      )

      const terms = received('terminal_update').map(u => u.update as v2.TerminalUpdate)
      const exitTerm = terms.find(t => t.terminalId === 'rb-open' && t.exitStatus !== undefined)
      assert.deepEqual(exitTerm, {
        sessionUpdate: 'terminal_update',
        terminalId: 'rb-open',
        exitStatus: {}
      })

      const toolUpdates = received('tool_call_update')
        .map(u => u.update as v2.ToolCallUpdate & { _meta?: Record<string, unknown> })
        .filter(u => u.toolCallId === 'rb-open')
      const failedUpdate = toolUpdates.find(u => u.status === 'failed')
      assert.ok(failedUpdate, 'unclosed replayed bash must emit tool_call_update with status failed')
      assert.deepEqual(failedUpdate.content, [
        { type: 'terminal', terminalId: 'rb-open' },
        {
          type: 'content',
          content: {
            type: 'text',
            text: 'No result was recorded for this tool call; the session ended before it completed.'
          }
        }
      ])
      for (const update of toolUpdates) {
        assert.equal(update._meta?.terminal_exit, undefined, 'v2 replayed bash must not emit v1 _meta.terminal_exit')
      }

      const exitIdx = updates.findIndex(
        u =>
          u.update.sessionUpdate === 'terminal_update' &&
          (u.update as v2.TerminalUpdate).terminalId === 'rb-open' &&
          (u.update as v2.TerminalUpdate).exitStatus !== undefined
      )
      const failedIdx = updates.findIndex(
        u =>
          u.update.sessionUpdate === 'tool_call_update' &&
          (u.update as v2.ToolCallUpdate).toolCallId === 'rb-open' &&
          (u.update as v2.ToolCallUpdate).status === 'failed'
      )
      const completeIdx = updates.findIndex(u => u.update.sessionUpdate === 'replay_complete')
      assert.ok(exitIdx >= 0 && failedIdx > exitIdx && completeIdx > failedIdx)
    } finally {
      conn.close()
      proc.restore()
    }
  }
})

test('v2 bash display terminals: unnamed toolcall_start later revealed as bash still emits initial terminal_update, terminal content, output, and exitStatus', async () => {
  const sessionId = 'v2-bash-unnamed-start'
  const proc = patchSpawn(fakeState(sessionId))
  proc.terminateOnDispose = true
  const { conn, updates, received } = connectV2()
  try {
    await initialize(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'session/new')

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'run unnamed bash' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')

    proc.emit({ type: 'agent_start' })
    // Unnamed toolcall_start with id only (no toolName yet): marks currentToolCalls as 'pending' without bashToolCallIds.
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_start',
        contentIndex: 0,
        id: 'b-unnamed'
      }
    })
    // Later toolcall_end reveals toolName: 'bash' and command arguments.
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        id: 'b-unnamed',
        toolName: 'bash',
        toolCall: {
          id: 'b-unnamed',
          name: 'bash',
          arguments: { command: 'echo hi' }
        }
      }
    })
    proc.emit({
      type: 'tool_execution_start',
      toolCallId: 'b-unnamed',
      toolName: 'bash',
      args: { command: 'echo hi' }
    })
    proc.emit({
      type: 'tool_execution_update',
      toolCallId: 'b-unnamed',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'hi\n' }] }
    })
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'b-unnamed',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'hi\n' }], details: { exitCode: 0 } },
      isError: false
    })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(prompt, 'unnamed bash prompt')

    const termUpdates = received('terminal_update')
      .map(u => u.update as v2.TerminalUpdate)
      .filter(u => u.terminalId === 'b-unnamed')
    assert.deepEqual(termUpdates[0], {
      sessionUpdate: 'terminal_update',
      terminalId: 'b-unnamed',
      command: 'echo hi',
      cwd: TEST_CWD
    })

    const toolUpdates = received('tool_call_update')
      .map(u => u.update as v2.ToolCallUpdate & { _meta?: Record<string, unknown> })
      .filter(u => u.toolCallId === 'b-unnamed')
    const terminalRefUpdate = toolUpdates.find(u =>
      u.content?.some(c => c.type === 'terminal' && c.terminalId === 'b-unnamed')
    )
    assert.ok(terminalRefUpdate, 'bash reveal must attach { type: "terminal", terminalId } on tool_call_update')
    assert.deepEqual(terminalRefUpdate.content, [{ type: 'terminal', terminalId: 'b-unnamed' }])
    for (const u of toolUpdates) {
      assert.equal(u._meta?.terminal_info, undefined, 'v2 must not emit v1 _meta.terminal_info')
    }

    const firstTermIdx = updates.findIndex(
      u => u.update.sessionUpdate === 'terminal_update' && (u.update as v2.TerminalUpdate).terminalId === 'b-unnamed'
    )
    const terminalRefIdx = updates.findIndex(
      u =>
        u.update.sessionUpdate === 'tool_call_update' &&
        (u.update as v2.ToolCallUpdate).toolCallId === 'b-unnamed' &&
        (u.update as v2.ToolCallUpdate).content?.some(c => c.type === 'terminal' && c.terminalId === 'b-unnamed')
    )
    assert.ok(firstTermIdx >= 0 && terminalRefIdx > firstTermIdx, 'initial terminal_update precedes terminal ref')

    const chunks = received('terminal_output_chunk')
      .map(u => u.update as v2.TerminalOutputChunk)
      .filter(c => c.terminalId === 'b-unnamed')
    assert.deepEqual(
      chunks.map(c => Buffer.from(c.data, 'base64').toString('utf8')),
      ['hi\n']
    )

    const exitUpdate = termUpdates.find(u => u.exitStatus !== undefined)
    assert.deepEqual(exitUpdate, {
      sessionUpdate: 'terminal_update',
      terminalId: 'b-unnamed',
      exitStatus: { exitCode: 0 }
    })
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2 replay: winning session close during post-replay live flush delivers final bash terminal exitStatus and failed tool_call_update', async () => {
  const sessionId = 'v2-close-during-live-flush'
  const procC = new FakePiRpcProcess()
  procC.state = fakeState(sessionId)
  procC.terminateOnDispose = true
  procC.entrySnapshot = { entries: [], leafId: null }

  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => procC

  let agentRef: PiAcpAgent | null = null
  const { conn, updates, received, gate } = connectV2Gated(
    agent => {
      agentRef = agent
    },
    {
      get: () => ({
        sessionId,
        cwd: TEST_CWD,
        sessionFile: SESSION_FILE,
        updatedAt: new Date().toISOString()
      }),
      upsert() {}
    } as unknown as SessionStore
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
    await initialize(conn)

    const resuming = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId,
      cwd: TEST_CWD,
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
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('v2 replay: retired predecessor compaction teardown queued behind a blocked lastEmit write is dropped and never leaks after winner replay_complete', async () => {
  const sessionId = 'v2-stale-compaction-teardown'
  const procA = new FakePiRpcProcess()
  procA.state = fakeState(sessionId)
  procA.terminateOnDispose = true
  procA.entrySnapshot = {
    entries: [
      { id: 'shared', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'stale A' } }
    ],
    leafId: 'shared'
  }

  const procC = new FakePiRpcProcess()
  procC.state = fakeState(sessionId)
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
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => {
    spawnCount += 1
    return spawnCount === 1 ? procA : procC
  }

  let agentRef: PiAcpAgent | null = null
  const { conn, updates, received, gate } = connectV2Gated(
    agent => {
      agentRef = agent
    },
    {
      get: () => ({
        sessionId,
        cwd: TEST_CWD,
        sessionFile: SESSION_FILE,
        updatedAt: new Date().toISOString()
      }),
      upsert() {}
    } as unknown as SessionStore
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
    await initialize(conn)

    const resume = () =>
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd: TEST_CWD,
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
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('v2 bash display terminals: unnamed toolcall_start followed directly by tool_execution_end promotes card to display terminal with output and exitStatus', async () => {
  const sessionId = 'v2-bash-fallback-end'
  const proc = patchSpawn(fakeState(sessionId))
  proc.terminateOnDispose = true
  const { conn, updates, received } = connectV2()
  try {
    await initialize(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'session/new')

    const prompt = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'run fallback end bash' }]
    })
    await waitFor(() => proc.prompts.length === 1, 'prompt dispatch')

    proc.emit({ type: 'agent_start' })
    // Unnamed toolcall_start creates a pending non-bash card.
    proc.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_start',
        contentIndex: 0,
        id: 'b-end-only'
      }
    })
    // Directly followed by tool_execution_end revealing bash (no toolcall_end / tool_execution_start).
    proc.emit({
      type: 'tool_execution_end',
      toolCallId: 'b-end-only',
      toolName: 'bash',
      args: { command: 'echo fallback' },
      result: { content: [{ type: 'text', text: 'fallback\n' }], details: { exitCode: 0 } },
      isError: false
    })
    proc.emit({ type: 'agent_settled' })
    await withTimeout(prompt, 'fallback end bash prompt')

    const termUpdates = received('terminal_update')
      .map(u => u.update as v2.TerminalUpdate)
      .filter(u => u.terminalId === 'b-end-only')
    assert.deepEqual(termUpdates[0], {
      sessionUpdate: 'terminal_update',
      terminalId: 'b-end-only',
      command: 'echo fallback',
      cwd: TEST_CWD
    })

    const toolUpdates = received('tool_call_update')
      .map(u => u.update as v2.ToolCallUpdate & { _meta?: Record<string, unknown> })
      .filter(u => u.toolCallId === 'b-end-only')
    const terminalRefUpdate = toolUpdates.find(u =>
      u.content?.some(c => c.type === 'terminal' && c.terminalId === 'b-end-only')
    )
    assert.ok(
      terminalRefUpdate,
      'fallback bash reveal must attach { type: "terminal", terminalId } on tool_call_update'
    )
    assert.deepEqual(terminalRefUpdate.content, [{ type: 'terminal', terminalId: 'b-end-only' }])
    assert.ok(
      toolUpdates.some(u => u.status === 'completed'),
      'fallback bash tool_call_update completes'
    )
    for (const u of toolUpdates) {
      assert.equal(u._meta?.terminal_info, undefined, 'v2 must not emit v1 _meta.terminal_info')
      assert.equal(u._meta?.terminal_exit, undefined, 'v2 must not emit v1 _meta.terminal_exit')
    }

    const firstTermIdx = updates.findIndex(
      u => u.update.sessionUpdate === 'terminal_update' && (u.update as v2.TerminalUpdate).terminalId === 'b-end-only'
    )
    const terminalRefIdx = updates.findIndex(
      u =>
        u.update.sessionUpdate === 'tool_call_update' &&
        (u.update as v2.ToolCallUpdate).toolCallId === 'b-end-only' &&
        (u.update as v2.ToolCallUpdate).content?.some(c => c.type === 'terminal' && c.terminalId === 'b-end-only')
    )
    assert.ok(firstTermIdx >= 0 && terminalRefIdx > firstTermIdx, 'initial terminal_update precedes terminal ref')

    const chunks = received('terminal_output_chunk')
      .map(u => u.update as v2.TerminalOutputChunk)
      .filter(c => c.terminalId === 'b-end-only')
    assert.deepEqual(
      chunks.map(c => Buffer.from(c.data, 'base64').toString('utf8')),
      ['fallback\n']
    )

    const exitUpdate = termUpdates.find(u => u.exitStatus !== undefined)
    assert.deepEqual(exitUpdate, {
      sessionUpdate: 'terminal_update',
      terminalId: 'b-end-only',
      exitStatus: { exitCode: 0 }
    })
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2 replay: autonomous delta emitted by winning session during restore setSessionName is buffered and delivered after replay_complete', async () => {
  const proc = patchSpawn(fakeState('v2-title-delta'))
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

  const store = {
    get: () => ({
      sessionId: 'v2-title-delta',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      explicitTitle: 'Renamed explicit title',
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore

  const { conn, updates, received } = connectV2(undefined, store)
  try {
    await initialize(conn)

    const resumePromise = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId: 'v2-title-delta',
      cwd: TEST_CWD,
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
    proc.restore()
  }
})

test('v2 boolean autocompact config option is baseline, toggles via session/set_config_option, and syncs with /autocompact', async () => {
  let state = {
    ...fakeState('v2-autocompact'),
    autoCompactionEnabled: true
  }
  const proc = patchSpawn(state)
  proc.terminateOnDispose = true
  proc.getState = async () => state
  const setCalls: boolean[] = []
  ;(proc as unknown as { setAutoCompaction: (enabled: boolean) => Promise<void> }).setAutoCompaction =
    async enabled => {
      setCalls.push(enabled)
      state = { ...state, autoCompactionEnabled: enabled }
    }

  const { conn, received } = connectV2()
  try {
    await initialize(conn)
    const created = await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'new')
    const autoOpt = created.configOptions?.find(o => o.configId === 'autocompact')
    assert.deepEqual(autoOpt, {
      type: 'boolean',
      configId: 'autocompact',
      name: 'Auto-compaction',
      description: 'Automatically compact context when nearly full (persists to Pi settings)',
      currentValue: true
    })

    const updated = await withTimeout(
      conn.agent.request(v2.methods.agent.session.setConfigOption, {
        sessionId: 'v2-autocompact',
        configId: 'autocompact',
        type: 'boolean',
        value: false
      }),
      'set autocompact false'
    )
    assert.deepEqual(setCalls, [false])
    assert.equal(updated.configOptions.find(o => o.configId === 'autocompact')?.currentValue, false)

    // /autocompact on updates Pi and emits a matching config_option_update.
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.prompt, {
        sessionId: 'v2-autocompact',
        prompt: [{ type: 'text', text: '/autocompact on' }]
      }),
      '/autocompact on'
    )
    assert.deepEqual(setCalls, [false, true])
    const configUpdates = received('config_option_update').map(u => (u.update as v2.ConfigOptionUpdate).configOptions)
    assert.ok(
      configUpdates.some(opts => opts.some(o => o.configId === 'autocompact' && o.currentValue === true)),
      '/autocompact must sync the boolean config option back to the client'
    )

    // Overlapping ACP set_config_option(false) and /autocompact on: hold ACP
    // inside emitConfigOptionsUpdate (after verifying false, before seeding)
    // while /autocompact on writes true and has its post-command sync deferred.
    // endConfigurationMutation must reconcile so the client ends with Pi's
    // final value (true), never a stale false.
    let publishEntered!: () => void
    let releasePublish!: () => void
    const publishStarted = new Promise<void>(resolve => {
      publishEntered = resolve
    })
    const publishGate = new Promise<void>(resolve => {
      releasePublish = resolve
    })
    const origGetAvailableModels = proc.getAvailableModels.bind(proc)
    let holdPublishOnce = true
    proc.getAvailableModels = async () => {
      if (holdPublishOnce) {
        holdPublishOnce = false
        publishEntered()
        await publishGate
      }
      return origGetAvailableModels()
    }

    const acpSet = conn.agent.request(v2.methods.agent.session.setConfigOption, {
      sessionId: 'v2-autocompact',
      configId: 'autocompact',
      type: 'boolean',
      value: false
    })
    await withTimeout(publishStarted, 'ACP config publication started')

    const slashCmd = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-autocompact',
      prompt: [{ type: 'text', text: '/autocompact on' }]
    })
    await withTimeout(slashCmd, 'slash /autocompact on completed during ACP mutation')
    assert.equal(state.autoCompactionEnabled, true)

    releasePublish()
    const acpSetRes = await withTimeout(acpSet, 'ACP set false')
    assert.deepEqual(setCalls, [false, true, false, true])
    assert.equal(state.autoCompactionEnabled, true)

    assert.equal(
      acpSetRes.configOptions.find(o => o.configId === 'autocompact')?.currentValue,
      true,
      'set_config_option response must carry the reconciled snapshot after endConfigurationMutation'
    )
    const allConfigUpdates = received('config_option_update').map(
      u => (u.update as v2.ConfigOptionUpdate).configOptions
    )
    const lastPublished = allConfigUpdates[allConfigUpdates.length - 1]
    assert.equal(
      lastPublished?.find(o => o.configId === 'autocompact')?.currentValue,
      true,
      'last config_option_update must match Pi final state after overlapping ACP and /autocompact writes'
    )
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2: replaying session/resume does not deadlock with overlapping ACP config requests and /autocompact', async () => {
  let state = {
    ...fakeState('v2-config-load-deadlock'),
    autoCompactionEnabled: true
  }
  const proc = patchSpawn(state)
  proc.terminateOnDispose = true
  proc.getState = async () => state
  proc.entrySnapshot = {
    entries: [{ id: 'u1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'hi' } }],
    leafId: 'u1'
  }

  let req1Entered!: () => void
  const req1Started = new Promise<void>(resolve => {
    req1Entered = resolve
  })
  const req1NeverResolves = new Promise<void>(() => {})
  let holdFirst = true
  ;(proc as unknown as { setAutoCompaction: (enabled: boolean) => Promise<void> }).setAutoCompaction =
    async enabled => {
      if (holdFirst) {
        holdFirst = false
        req1Entered()
        await proc.pendingRequest(req1NeverResolves)
      }
      state = { ...state, autoCompactionEnabled: enabled }
    }

  const store = {
    get: () => ({
      sessionId: 'v2-config-load-deadlock',
      cwd: TEST_CWD,
      sessionFile: SESSION_FILE,
      updatedAt: new Date().toISOString()
    }),
    upsert() {}
  } as unknown as SessionStore

  const { conn, received } = connectV2(undefined, store)
  try {
    await initialize(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'new')

    // ACP config request #1 is held inside Pi RPC.
    const req1 = conn.agent.request(v2.methods.agent.session.setConfigOption, {
      sessionId: 'v2-config-load-deadlock',
      configId: 'autocompact',
      type: 'boolean',
      value: false
    })
    await withTimeout(req1Started, 'config request #1 entered Pi RPC')

    // ACP config request #2 queues behind #1 on agent.configMutationQueues.
    const req2 = conn.agent.request(v2.methods.agent.session.setConfigOption, {
      sessionId: 'v2-config-load-deadlock',
      configId: 'autocompact',
      type: 'boolean',
      value: false
    })

    // /autocompact on overlaps with the held ACP config request.
    const slashCmd = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-config-load-deadlock',
      prompt: [{ type: 'text', text: '/autocompact on' }]
    })
    await new Promise(resolve => setImmediate(resolve))

    // Replaying session/resume tears down the live session while #2 waits for
    // activeLoads: replay must complete and #2 must settle on the restored session.
    const resumePromise = conn.agent.request(v2.methods.agent.session.resume, {
      sessionId: 'v2-config-load-deadlock',
      cwd: TEST_CWD,
      replayFrom: { type: 'start' }
    })

    const [req1Outcome, slashRes, resumeRes, req2Res] = await Promise.all([
      withTimeout(
        req1.then(
          value => ({ status: 'fulfilled' as const, value }),
          reason => ({ status: 'rejected' as const, reason })
        ),
        'config request #1 settled'
      ),
      withTimeout(slashCmd, '/autocompact settled'),
      withTimeout(resumePromise, 'replaying session/resume completed'),
      withTimeout(req2, 'config request #2 settled')
    ])

    assert.equal(req1Outcome.status, 'rejected', 'disposed child rejects held config request #1')
    assert.equal(typeof slashRes.messageId, 'string', '/autocompact settles cleanly')
    assert.ok(resumeRes, 'replaying session/resume completed without deadlocking')
    assert.ok(
      received('user_message').some(u => (u.update as { messageId?: string }).messageId === 'replay:u1'),
      'replayed history delivered'
    )
    assert.equal(
      req2Res.configOptions.find(o => o.configId === 'autocompact')?.currentValue,
      false,
      'queued config request #2 completed on the restored session'
    )
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2: cancelling /compact while an ACP set_config_option is in flight disposes Pi instead of hanging', async () => {
  const state = {
    ...fakeState('v2-cancel-compact-during-config'),
    autoCompactionEnabled: true
  }
  const proc = patchSpawn(state)
  proc.terminateOnDispose = true
  proc.getState = async () => state

  let acpWriteEntered!: () => void
  const acpWriteStarted = new Promise<void>(resolve => {
    acpWriteEntered = resolve
  })
  const neverResolves = new Promise<void>(() => {})
  ;(proc as unknown as { setAutoCompaction: (enabled: boolean) => Promise<void> }).setAutoCompaction = async () => {
    acpWriteEntered()
    await proc.pendingRequest(neverResolves)
  }

  let compactEntered!: () => void
  const compactStarted = new Promise<void>(resolve => {
    compactEntered = resolve
  })
  ;(proc as unknown as { compact: () => Promise<unknown> }).compact = async () => {
    compactEntered()
    return await proc.pendingRequest(neverResolves)
  }

  const { conn, received } = connectV2()
  try {
    await initialize(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'new')

    const acpSet = conn.agent
      .request(v2.methods.agent.session.setConfigOption, {
        sessionId: 'v2-cancel-compact-during-config',
        configId: 'autocompact',
        type: 'boolean',
        value: false
      })
      .then(
        value => ({ status: 'fulfilled' as const, value }),
        reason => ({ status: 'rejected' as const, reason })
      )
    await withTimeout(acpWriteStarted, 'ACP setAutoCompaction entered')

    const compactCmd = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-cancel-compact-during-config',
      prompt: [{ type: 'text', text: '/compact' }]
    })
    await withTimeout(compactStarted, '/compact entered Pi RPC')
    assert.equal(proc.hasPendingRequests(), true)

    await conn.agent.notify(v2.methods.agent.session.cancel, { sessionId: 'v2-cancel-compact-during-config' })

    const [compactRes, acpOutcome] = await Promise.all([
      withTimeout(compactCmd, '/compact cancelled'),
      withTimeout(acpSet, 'in-flight ACP config RPC settled after disposal')
    ])
    assert.equal(typeof compactRes.messageId, 'string')
    assert.equal(acpOutcome.status, 'rejected')
    assert.equal(proc.disposeCount, 1, 'cancelling /compact during an ACP config RPC must dispose Pi')
    assert.equal(proc.disposed, true)
    const cancelledIdle = received('state_update').find(
      update =>
        (update.update as { state?: string; stopReason?: string }).state === 'idle' &&
        (update.update as { stopReason?: string }).stopReason === 'cancelled'
    )
    assert.ok(cancelledIdle, '/compact reports cancelled idle state')
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2: overlapping /autocompact and ACP set_config_option converge to Pi final state on failure and success', async () => {
  let state = {
    ...fakeState('v2-reverse-overlap'),
    autoCompactionEnabled: true
  }
  const proc = patchSpawn(state)
  proc.terminateOnDispose = true
  proc.getState = async () => state

  const { conn, received } = connectV2()
  try {
    await initialize(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'new')

    // Case 1: /autocompact off writes false and enters its post-command sync
    // probe; an overlapping ACP set_config_option(model: nonexistent) bumps
    // configurationEpoch (invalidating that probe) and then fails -32602
    // without seeding. endConfigurationMutation must trigger a full sync so
    // the client still receives config_option_update(autocompact: false).
    let syncProbeEntered!: () => void
    let releaseSyncProbe!: () => void
    const syncProbeStarted = new Promise<void>(resolve => {
      syncProbeEntered = resolve
    })
    const syncProbeGate = new Promise<void>(resolve => {
      releaseSyncProbe = resolve
    })
    const origGetAvailableModels = proc.getAvailableModels.bind(proc)
    let holdSyncProbe = false
    proc.getAvailableModels = async () => {
      if (holdSyncProbe) {
        holdSyncProbe = false
        syncProbeEntered()
        await syncProbeGate
      }
      return origGetAvailableModels()
    }
    ;(proc as unknown as { setAutoCompaction: (enabled: boolean) => Promise<void> }).setAutoCompaction =
      async enabled => {
        state = { ...state, autoCompactionEnabled: enabled }
        if (enabled === false) holdSyncProbe = true
      }

    const updatesBeforeCase1 = received('config_option_update').length
    const slashOff = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-reverse-overlap',
      prompt: [{ type: 'text', text: '/autocompact off' }]
    })
    await withTimeout(syncProbeStarted, '/autocompact off post-command sync probe started')

    const failingAcpOutcome = conn.agent
      .request(v2.methods.agent.session.setConfigOption, {
        sessionId: 'v2-reverse-overlap',
        configId: 'model',
        type: 'id',
        value: 'nonexistent-model'
      })
      .then(
        value => ({ status: 'fulfilled' as const, value }),
        reason => ({ status: 'rejected' as const, reason })
      )
    await new Promise(resolve => setImmediate(resolve))

    releaseSyncProbe()
    const [slashOffRes, badModelRes] = await Promise.all([
      withTimeout(slashOff, '/autocompact off completed'),
      withTimeout(failingAcpOutcome, 'failing unknown model set_config_option')
    ])
    assert.equal(typeof slashOffRes.messageId, 'string')
    assert.equal(badModelRes.status, 'rejected', 'unknown model set_config_option must reject')
    assert.equal((badModelRes.reason as { code?: number })?.code, -32602)

    const case1Updates = received('config_option_update')
      .slice(updatesBeforeCase1)
      .map(u => (u.update as v2.ConfigOptionUpdate).configOptions)
    const lastCase1 = case1Updates[case1Updates.length - 1]
    assert.equal(
      lastCase1?.find(o => o.configId === 'autocompact')?.currentValue,
      false,
      'client must converge to autocompact: false even when an overlapping ACP set_config_option fails -32602'
    )

    // Case 2: /autocompact on held in setAutoCompaction(true), overlapped by a
    // succeeding ACP set_config_option(autocompact = false). After both settle,
    // the final config_option_update on the wire must match Pi's final state.
    let slashOnEntered!: () => void
    let releaseSlashOn!: () => void
    const slashOnStarted = new Promise<void>(resolve => {
      slashOnEntered = resolve
    })
    const slashOnGate = new Promise<void>(resolve => {
      releaseSlashOn = resolve
    })
    let holdSlashOn = true
    ;(proc as unknown as { setAutoCompaction: (enabled: boolean) => Promise<void> }).setAutoCompaction =
      async enabled => {
        if (holdSlashOn && enabled === true) {
          holdSlashOn = false
          slashOnEntered()
          await slashOnGate
        }
        state = { ...state, autoCompactionEnabled: enabled }
      }

    const slashOn = conn.agent.request(v2.methods.agent.session.prompt, {
      sessionId: 'v2-reverse-overlap',
      prompt: [{ type: 'text', text: '/autocompact on' }]
    })
    await withTimeout(slashOnStarted, '/autocompact on entered setAutoCompaction')

    const acpSetFalse = conn.agent.request(v2.methods.agent.session.setConfigOption, {
      sessionId: 'v2-reverse-overlap',
      configId: 'autocompact',
      type: 'boolean',
      value: false
    })
    const acpFalseRes = await withTimeout(acpSetFalse, 'ACP set_config_option(false) completed')
    assert.equal(acpFalseRes.configOptions.find(o => o.configId === 'autocompact')?.currentValue, false)

    releaseSlashOn()
    const slashOnRes = await withTimeout(slashOn, '/autocompact on completed')
    assert.equal(typeof slashOnRes.messageId, 'string')
    assert.equal(state.autoCompactionEnabled, true)

    const allUpdates = received('config_option_update').map(u => (u.update as v2.ConfigOptionUpdate).configOptions)
    const lastUpdate = allUpdates[allUpdates.length - 1]
    assert.equal(
      lastUpdate?.find(o => o.configId === 'autocompact')?.currentValue,
      state.autoCompactionEnabled,
      'final config_option_update on the wire must match Pi final state'
    )
  } finally {
    conn.close()
    proc.restore()
  }
})

test('v2: failed set_config_option on a lazily-restored session emits no unsolicited config_option_update, and concurrent resume does not suppress interrupted-sync recovery', async () => {
  // 1. Lazily-restored session hitting -32602 must emit zero config_option_update.
  {
    const state = {
      ...fakeState('v2-lazy-invalid-cfg'),
      autoCompactionEnabled: undefined as unknown
    }
    const proc = patchSpawn(state)
    proc.terminateOnDispose = true
    const store = {
      get: () => ({
        sessionId: 'v2-lazy-invalid-cfg',
        cwd: TEST_CWD,
        sessionFile: SESSION_FILE,
        updatedAt: new Date().toISOString()
      }),
      upsert() {}
    } as unknown as SessionStore

    const { conn, received } = connectV2(undefined, store)
    try {
      await initialize(conn)
      await assert.rejects(
        () =>
          withTimeout(
            conn.agent.request(v2.methods.agent.session.setConfigOption, {
              sessionId: 'v2-lazy-invalid-cfg',
              configId: 'autocompact',
              type: 'boolean',
              value: false
            }),
            'invalid autocompact on unseeded restored session'
          ),
        (err: unknown) => (err as { code?: number }).code === -32602
      )
      assert.equal(
        received('config_option_update').length,
        0,
        'an isolated -32602 failure on a lazily-restored session must not emit config_option_update'
      )
    } finally {
      conn.close()
      proc.restore()
    }
  }

  // 2. Concurrent non-replay resume seeding during a failing mutation does not suppress recovery of an interrupted sync.
  {
    let state = {
      ...fakeState('v2-resume-during-fail'),
      autoCompactionEnabled: true
    }
    const proc = patchSpawn(state)
    proc.terminateOnDispose = true
    const store = {
      get: () => ({
        sessionId: 'v2-resume-during-fail',
        cwd: TEST_CWD,
        sessionFile: SESSION_FILE,
        updatedAt: new Date().toISOString()
      }),
      upsert() {}
    } as unknown as SessionStore

    let releaseSyncModels!: () => void
    let syncModelsStarted!: () => void
    const syncModelsStartedPromise = new Promise<void>(resolve => {
      syncModelsStarted = resolve
    })
    const syncModelsGate = new Promise<void>(resolve => {
      releaseSyncModels = resolve
    })
    let holdSyncModels = false
    const origGetModels = proc.getAvailableModels.bind(proc)
    proc.getAvailableModels = async () => {
      if (holdSyncModels) {
        holdSyncModels = false
        syncModelsStarted()
        await syncModelsGate
      }
      return origGetModels()
    }

    let releaseWrite!: () => void
    let writeEntered!: () => void
    const writeEnteredPromise = new Promise<void>(resolve => {
      writeEntered = resolve
    })
    const writeGate = new Promise<void>(resolve => {
      releaseWrite = resolve
    })
    let failNextPostWriteState = false
    let holdAcpWrite = false
    const origGetState = proc.getState.bind(proc)
    proc.getState = async () => {
      if (failNextPostWriteState) {
        failNextPostWriteState = false
        throw new Error('post-write get_state failed')
      }
      return state
    }
    void origGetState
    ;(proc as unknown as { setAutoCompaction: (enabled: boolean) => Promise<void> }).setAutoCompaction =
      async enabled => {
        if (holdAcpWrite) {
          holdAcpWrite = false
          writeEntered()
          await writeGate
          state = { ...state, autoCompactionEnabled: enabled }
          failNextPostWriteState = true
          return
        }
        state = { ...state, autoCompactionEnabled: enabled }
      }

    const { conn, received } = connectV2(undefined, store)
    try {
      await initialize(conn)
      await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'new')

      // Start /autocompact off and pause its post-command syncSessionConfiguration so inFlightConfigSyncs === 1.
      holdSyncModels = true
      const slashOff = conn.agent.request(v2.methods.agent.session.prompt, {
        sessionId: 'v2-resume-during-fail',
        prompt: [{ type: 'text', text: '/autocompact off' }]
      })
      await withTimeout(syncModelsStartedPromise, 'slash post-command sync parked')

      // Start an ACP mutation that interrupts the in-flight sync, pauses in setAutoCompaction,
      // and will fail post-write verification after applying `true`.
      holdAcpWrite = true
      const acpFail = conn.agent.request(v2.methods.agent.session.setConfigOption, {
        sessionId: 'v2-resume-during-fail',
        configId: 'autocompact',
        type: 'boolean',
        value: true
      })
      await withTimeout(writeEnteredPromise, 'ACP setAutoCompaction entered')

      // Non-replay resume calls seedSessionConfiguration while ACP mutation is active.
      await withTimeout(
        conn.agent.request(v2.methods.agent.session.resume, {
          sessionId: 'v2-resume-during-fail',
          cwd: TEST_CWD
        }),
        'concurrent non-replay resume'
      )

      // Release both: ACP fails verification (-32603) after mutating Pi to true;
      // endConfigurationMutation must still run recovery sync because THIS mutation did not publish.
      releaseSyncModels()
      releaseWrite()
      await assert.rejects(
        () => withTimeout(acpFail, 'failing ACP mutation'),
        (err: unknown) => (err as { code?: number }).code === -32603
      )
      await withTimeout(slashOff, 'slash /autocompact off')

      const allUpdates = received('config_option_update').map(u => (u.update as v2.ConfigOptionUpdate).configOptions)
      const lastUpdate = allUpdates[allUpdates.length - 1]
      assert.equal(
        lastUpdate?.find(o => o.configId === 'autocompact')?.currentValue,
        true,
        'concurrent resume seeding must not suppress interrupted-sync recovery on a failed mutation'
      )
    } finally {
      conn.close()
      proc.restore()
    }
  }
})

test('v2 session/new and session/resume forward systemPrompt, reject invalid before teardown, and replace live child on change', async () => {
  const sessionId = 'v2-system-prompt'
  const sessionFile = join(mkdtempSync(join(tmpdir(), 'pi-acp-v2-sp-')), `${sessionId}.jsonl`)
  writeFileSync(
    sessionFile,
    [
      JSON.stringify({ type: 'session', id: sessionId, cwd: TEST_CWD }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        timestamp: '2026-10-16T00:00:00.000Z',
        message: { role: 'user', content: 'hello' }
      })
    ].join('\n') + '\n'
  )

  const spawnCalls: Array<{ systemPrompt?: { mode: string; text: string } }> = []
  const spawnedProcs: FakePiRpcProcess[] = []
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: {
    systemPrompt?: { mode: string; text: string }
  }) => {
    spawnCalls.push(params)
    const proc = new FakePiRpcProcess()
    proc.terminateOnDispose = true
    proc.state = {
      sessionId,
      sessionFile,
      model: { provider: 'test', id: 'model' },
      thinkingLevel: 'medium'
    }
    proc.entrySnapshot = {
      entries: [
        { id: 'u1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'hello' } }
      ],
      leafId: 'u1'
    }
    spawnedProcs.push(proc)
    return proc
  }

  const { conn, received } = connectV2()
  try {
    await withTimeout(
      conn.agent.request(v2.methods.agent.initialize, {
        protocolVersion: 2,
        info: { name: 'pi-acp-v2-tests', version: '0.0.0' }
      }),
      'initialize'
    )

    const appendPrompt: v2.SystemPrompt = { mode: 'append', content: [{ type: 'text', text: 'Be terse.' }] }
    const overridePrompt: v2.SystemPrompt = { mode: 'override', content: [{ type: 'text', text: 'Custom system.' }] }

    // session/new forwards systemPrompt to the spawned child.
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD, systemPrompt: appendPrompt }),
      'v2 session/new'
    )
    assert.deepEqual(spawnCalls[0]?.systemPrompt, { mode: 'append', text: 'Be terse.' })

    // session/resume with the same systemPrompt reuses the live child.
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd: TEST_CWD,
        systemPrompt: appendPrompt
      }),
      'v2 session/resume same'
    )
    assert.equal(spawnCalls.length, 1)
    assert.equal(spawnedProcs[0]!.disposeCount, 0)

    // Invalid systemPrompt rejects with -32602 without tearing down the live child.
    await assert.rejects(
      () =>
        withTimeout(
          conn.agent.request(v2.methods.agent.session.resume, {
            sessionId,
            cwd: TEST_CWD,
            systemPrompt: { mode: 'unsupported', content: [{ type: 'text', text: 'nope' }] }
          }),
          'v2 session/resume invalid mode'
        ),
      (err: unknown) => (err as { code?: number }).code === -32602
    )
    assert.equal(spawnedProcs[0]!.disposeCount, 0, 'invalid systemPrompt must not tear down the live child')

    // session/resume with a different systemPrompt replaces the live child.
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd: TEST_CWD,
        systemPrompt: overridePrompt
      }),
      'v2 session/resume changed'
    )
    assert.equal(spawnCalls.length, 2)
    assert.equal(spawnedProcs[0]!.disposeCount, 1)
    assert.deepEqual(spawnCalls[1]?.systemPrompt, { mode: 'override', text: 'Custom system.' })

    // session/resume with replayFrom: start forwards systemPrompt to loadSession and completes replay.
    await withTimeout(
      conn.agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd: TEST_CWD,
        replayFrom: { type: 'start' },
        systemPrompt: appendPrompt
      }),
      'v2 session/resume replay'
    )
    assert.equal(spawnCalls.length, 3)
    assert.deepEqual(spawnCalls[2]?.systemPrompt, { mode: 'append', text: 'Be terse.' })
    assert.equal(received('replay_complete').length, 1)
  } finally {
    conn.close()
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('v2 session/fork returns sessionId, configOptions, and availableCommands, leaves source untouched, and rejects cursorId', async () => {
  const sourceId = 'v2-fork-source'
  const worktreeCwd = mkdtempSync(join(tmpdir(), 'pi-acp-v2-fork-cwd-'))
  const sourceFile = join(mkdtempSync(join(tmpdir(), 'pi-acp-v2-fork-src-')), `${sourceId}.jsonl`)
  writeFileSync(
    sourceFile,
    [
      JSON.stringify({ type: 'session', version: 3, id: sourceId, cwd: TEST_CWD }),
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
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async (params: { cwd: string; sessionPath?: string }) => {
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
  }

  const { conn, received } = connectV2()
  try {
    await initialize(conn)

    const created = await withTimeout(
      conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }),
      'v2 session/new'
    )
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
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})

test('v2 session/delete completing while stored prompt parks on hasStoredSession rejects prompt cancelled without echo or respawn', async () => {
  const sessionId = 'v2-delete-parked-validation'
  const sessionFile = join(mkdtempSync(join(tmpdir(), 'pi-acp-v2-del-park-')), `${sessionId}.jsonl`)
  writeFileSync(
    sessionFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: TEST_CWD
    }) + '\n'
  )

  let spawnCount = 0
  const proc = new FakePiRpcProcess()
  proc.state = fakeState(sessionId, sessionFile)
  proc.terminateOnDispose = true
  const originalSpawn = PiRpcProcess.spawn
  ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = async () => {
    spawnCount += 1
    proc.disposed = false
    proc.terminated = false
    return proc
  }

  let activeAgent: PiAcpAgent | null = null
  const { conn, updates } = connectV2(agent => {
    activeAgent = agent
  })
  try {
    await initialize(conn)
    await withTimeout(conn.agent.request(v2.methods.agent.session.new, { cwd: TEST_CWD }), 'session/new')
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
    ;(PiRpcProcess as unknown as { spawn: unknown }).spawn = originalSpawn
  }
})
