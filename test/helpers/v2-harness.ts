import type { TestContext } from 'node:test'
import { join } from 'node:path'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import type { PiAcpAgent } from '../../src/acp/agent.js'
import { createPiAcpProtocolRouter } from '../../src/acp/app.js'
import type { SessionStore } from '../../src/acp/session-store.js'
import {
  FakePiRpcProcess,
  FakeSessionStore,
  connectV2TestClient,
  createTempDir,
  stubPiSpawn,
  tick,
  useIsolatedTestEnv
} from './fakes.js'

export { FakePiRpcProcess, FakeSessionStore, connectV2TestClient, createTempDir, stubPiSpawn, tick, useIsolatedTestEnv }

export type Update = v2.UpdateSessionNotification

export function withTempStore(t: TestContext): {
  agentDir: string
  acpDir: string
  cwd: string
  sessionFile: string
} {
  const env = useIsolatedTestEnv(t, 'pi-acp-v2-')
  return { ...env, sessionFile: join(env.agentDir, 'v2-sess.jsonl') }
}

export function fakeState(sessionId: string, sessionFile: string): Record<string, unknown> {
  return {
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
  }
}

/**
 * A deterministic pi stand-in: every spawn returns the same fake process,
 * whose state reports the identity the adapter requires (the seam the v1
 * component tests use).
 */
export function withStubbedSpawn(t: TestContext, state: Record<string, unknown>): FakePiRpcProcess {
  const proc = new FakePiRpcProcess()
  proc.state = state
  stubPiSpawn(t, async () => {
    proc.disposed = false
    proc.terminated = false
    return proc
  })
  return proc
}

export function connectV2(onAgent?: (agent: PiAcpAgent | null) => void, store?: SessionStore | FakeSessionStore) {
  return connectV2TestClient({ onAgent, store })
}

/**
 * connectV2 over a wire whose agent→client direction can be blocked: an
 * outbound write then stays pending — client backpressure — while the
 * client→agent direction keeps carrying requests. `attempted` records every
 * attempted write's session-update kind (or 'other') in wire order.
 */
export function connectV2Gated(onAgent?: (agent: PiAcpAgent | null) => void, store?: SessionStore | FakeSessionStore) {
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
  const resolvedStore = store instanceof FakeSessionStore ? store.asSessionStore() : store
  createPiAcpProtocolRouter({ onAgent, store: resolvedStore }).connect(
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

export async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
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

export async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${label} timed out`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

export async function initializeV2(conn: { agent: v2.ClientContext }): Promise<void> {
  await withTimeout(
    conn.agent.request(v2.methods.agent.initialize, {
      protocolVersion: 2,
      info: { name: 'pi-acp-v2-tests', version: '0.0.0' }
    }),
    'initialize'
  )
}
