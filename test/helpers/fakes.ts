import type { TestContext } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { ndJsonStream, RequestError, type SessionConfigOption, type Stream } from '@agentclientprotocol/sdk/unstable'
import type { PiAcpAgent } from '../../src/acp/agent.js'
import { createPiAcpProtocolRouter } from '../../src/acp/app.js'
import type { AcpClient, AcpSessionNotification } from '../../src/acp/client.js'
import type { SessionManager } from '../../src/acp/session-manager.js'
import type { SessionStore, StoredSession } from '../../src/acp/session-store.js'
import type { PiAcpSession } from '../../src/acp/session.js'
import { PiRpcProcess, type PiRpcEvent, type PiRpcTermination } from '../../src/pi-rpc/process.js'

export const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

export function createTempDir(t: TestContext, prefix = 'pi-acp-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const spawnStubbedContexts = new WeakSet<TestContext>()
const envIsolatedContexts = new WeakSet<TestContext>()

export function useIsolatedTestEnv(
  t: TestContext,
  prefix = 'pi-acp-env-'
): { agentDir: string; acpDir: string; cwd: string } {
  // node:test runs t.after() hooks in FIFO order: register env restoration
  // once before createTempDir so env vars are restored before temp dirs are
  // removed, and repeated calls on the same TestContext restore the true pre-test env.
  if (!envIsolatedContexts.has(t)) {
    envIsolatedContexts.add(t)
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR
    const prevAcpDir = process.env.PI_ACP_DIR
    t.after(() => {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir
      if (prevAcpDir === undefined) delete process.env.PI_ACP_DIR
      else process.env.PI_ACP_DIR = prevAcpDir
    })
  }

  const root = createTempDir(t, prefix)
  const agentDir = join(root, 'agent')
  const acpDir = join(root, 'store')
  const cwd = join(root, 'cwd')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(acpDir, { recursive: true })
  mkdirSync(cwd, { recursive: true })

  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.PI_ACP_DIR = acpDir

  return { agentDir, acpDir, cwd }
}

export function stubPiSpawn(
  t: TestContext,
  impl: (...args: Parameters<typeof PiRpcProcess.spawn>) => Promise<FakePiRpcProcess | PiRpcProcess>
): void {
  if (!spawnStubbedContexts.has(t)) {
    spawnStubbedContexts.add(t)
    const original = PiRpcProcess.spawn
    t.after(() => {
      ;(PiRpcProcess as unknown as { spawn: typeof original }).spawn = original
    })
  }
  ;(PiRpcProcess as unknown as { spawn: typeof impl }).spawn = impl
}

/** A connected in-memory wire pair: bytes written to one side arrive at the other, in order. */
export function acpStreamPair(): [Stream, Stream] {
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>()
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>()
  return [
    ndJsonStream(agentToClient.writable, clientToAgent.readable),
    ndJsonStream(clientToAgent.writable, agentToClient.readable)
  ]
}

export type SessionUpdateMsg = AcpSessionNotification

export type ConfigSyncRecord = {
  seeds: SessionConfigOption[][]
  beginCalls: number
  endCalls: number
}

/**
 * PiAcpSession's configuration-sync and publication surface. PiAcpAgent calls
 * both unconditionally, so session doubles must implement them (and can assert
 * on `configSync`) instead of letting the calls be skipped. `updateSink`
 * stands in for the session's ordered delivery queue.
 */
export function fakeSessionConfigSync(updateSink?: FakeAgentSideConnection) {
  const configSync: ConfigSyncRecord = { seeds: [], beginCalls: 0, endCalls: 0 }
  return {
    configSync,
    updateSink: updateSink ?? null,
    // Reads `this` so doubles built by spreading can wire `updateSink` later.
    async sendSessionUpdate(
      this: { updateSink: FakeAgentSideConnection | null },
      params: SessionUpdateMsg
    ): Promise<void> {
      if (!this.updateSink) throw new Error('fakeSessionConfigSync: no updateSink connected')
      await this.updateSink.sessionUpdate(params)
    },
    seedSessionConfiguration(configOptions: SessionConfigOption[]): void {
      configSync.seeds.push(configOptions)
    },
    beginConfigurationMutation(): void {
      configSync.beginCalls += 1
    },
    async endConfigurationMutation(): Promise<void> {
      configSync.endCalls += 1
    }
  }
}

export class FakeAgentSideConnection {
  readonly updates: SessionUpdateMsg[] = []
  readonly permissionRequests: unknown[] = []
  nextPermissionResponse: { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } = {
    outcome: { outcome: 'selected', optionId: 'allow' }
  }

  async sessionUpdate(msg: SessionUpdateMsg): Promise<void> {
    this.updates.push(msg)
  }

  async requestPermission(
    params: unknown,
    _options?: { cancellationSignal?: AbortSignal }
  ): Promise<{ outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }> {
    this.permissionRequests.push(params)
    return this.nextPermissionResponse
  }

  async createElicitation(_params?: unknown): Promise<{ action: 'cancel' }> {
    return { action: 'cancel' }
  }
}

export class FakePiRpcProcess {
  private handlers: Array<(ev: PiRpcEvent) => void> = []
  private terminationHandlers: Array<(t: PiRpcTermination) => void> = []

  // spies
  readonly prompts: Array<{ message: string; attachments: unknown[] }> = []
  readonly extensionUiResponses: unknown[] = []
  abortCount = 0
  abortOwners: Array<string | undefined> = []
  disposed = false
  disposeCount = 0
  readonly disposeOptions: Array<{ expected?: boolean } | undefined> = []
  beforePromptAccepted: ((message: string) => void) | null = null

  // Mutable fake pi state returned by getState(). Defaults to an active agent
  // run so lifecycle tests behave like a real running pi; tests exercising
  // the no-agent-run acceptance path set `state = { isStreaming: false }`.
  state: Record<string, unknown> = { isStreaming: true }

  onEvent(handler: (ev: PiRpcEvent) => void): () => void {
    this.handlers.push(handler)
    return () => {
      this.handlers = this.handlers.filter(h => h !== handler)
    }
  }

  emit(ev: PiRpcEvent | Record<string, unknown>) {
    for (const h of this.handlers) h(ev as PiRpcEvent)
  }

  onTermination(handler: (t: PiRpcTermination) => void): () => void {
    this.terminationHandlers.push(handler)
    return () => {
      this.terminationHandlers = this.terminationHandlers.filter(h => h !== handler)
    }
  }

  private channelUnusableHandlers: Array<() => void> = []

  // Mirrors PiRpcProcess.onChannelUnusable; see emitChannelUnusable for the
  // delivery model.
  onChannelUnusable(handler: () => void): () => void {
    this.channelUnusableHandlers.push(handler)
    return () => {
      this.channelUnusableHandlers = this.channelUnusableHandlers.filter(h => h !== handler)
    }
  }

  // Unlike the real PiRpcProcess (one-shot by construction), this does not
  // dedupe deliveries so tests can assert session-side idempotency, matching
  // the emitTermination model above.
  emitChannelUnusable() {
    for (const handler of [...this.channelUnusableHandlers]) handler()
  }

  // Unlike the real PiRpcProcess (which notifies at most once), this does not
  // dedupe deliveries so tests can assert session-side idempotency.
  emitTermination(info: Partial<PiRpcTermination> = {}) {
    const termination: PiRpcTermination = {
      reason: 'exit',
      code: 1,
      signal: null,
      expected: false,
      stderrTail: '',
      ...info
    }
    this.markTerminated()
    for (const h of this.terminationHandlers) h(termination)
  }

  terminated = false
  private terminationWaiters: Array<() => void> = []

  whenTerminated(): Promise<void> {
    if (this.terminated) return Promise.resolve()
    return new Promise<void>(resolve => {
      this.terminationWaiters.push(resolve)
    })
  }

  /** Settle `whenTerminated` waiters; `emitTermination` also runs the handlers. */
  private markTerminated(): void {
    this.terminated = true
    const waiters = this.terminationWaiters
    this.terminationWaiters = []
    for (const resolve of waiters) resolve()
  }

  /**
   * Whether disposal terminates the child. Default `false` keeps it "alive"
   * after SIGTERM so shutdown-escalation tests stay in control; tests that need
   * a child which exits promptly on disposal opt in. Opting in emits a real
   * termination (handlers *and* `whenTerminated`) because the two are
   * inseparable in `PiRpcProcess.settleTermination`.
   */
  terminateOnDispose = false

  async stagePrompt(_owner: string): Promise<void> {}

  async withdrawPrompt(_owner: string): Promise<void> {}

  async prompt(
    message: string,
    attachments: unknown[] = [],
    onAccepted?: () => void,
    _owner?: string,
    onDispatched?: () => void
  ): Promise<void> {
    onDispatched?.()
    this.prompts.push({ message, attachments })
    this.beforePromptAccepted?.(message)
    onAccepted?.()
  }

  // Mirrors real pi: `abort` stops an agent run. It does NOT settle an
  // in-flight manual RPC such as compaction or export, so it must never be
  // used by tests to make a blocked command's promise resolve.
  async abort(owner?: string): Promise<void> {
    this.abortOwners.push(owner)
    this.abortCount += 1
  }

  // Outstanding pi RPCs, mirroring PiRpcProcess's correlation map.
  private readonly pending = new Set<(err: unknown) => void>()

  hasPendingRequests(): boolean {
    return this.pending.size > 0
  }

  isDisposed(): boolean {
    return this.disposed || this.terminated
  }

  isUnexpectedlyDisposed(): boolean {
    return this.disposed && this.disposeOptions[0]?.expected === false
  }

  /**
   * Model an RPC that stays outstanding until `settlement` settles. Only
   * `dispose()` can reject it early, exactly like the real channel.
   */
  pendingRequest<T>(settlement: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.pending.add(reject)
      const done = () => this.pending.delete(reject)
      settlement.then(
        value => {
          done()
          resolve(value)
        },
        error => {
          done()
          reject(error)
        }
      )
    })
  }

  // Mirrors PiRpcProcess.dispose(options?), including its idempotency, so
  // sessions exercising the expected/unexpected disposal distinction compile
  // against the fake and repeated disposals stay observable as one.
  dispose(options?: { expected?: boolean }): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeCount += 1
    this.disposeOptions.push(options)

    const pending = [...this.pending]
    this.pending.clear()
    for (const reject of pending) reject(new Error('pi process closed'))

    // A real disposed child exits on SIGTERM (or is SIGKILLed), which is what
    // the replacement barrier waits for.
    if (this.terminateOnDispose) {
      this.emitTermination({ reason: 'exit', code: 0, signal: null, expected: options?.expected ?? true })
    }
  }

  async sendExtensionUiResponse(response: unknown): Promise<void> {
    this.extensionUiResponses.push(response)
  }

  async getState(): Promise<any> {
    return this.state
  }

  readonly sessionNames: string[] = []
  sessionNameError: Error | null = null
  // Opt-in: real pi echoes its own rename as a session_info_changed event.
  echoSessionName = false

  async setSessionName(name: string): Promise<void> {
    if (this.sessionNameError) throw this.sessionNameError
    this.sessionNames.push(name)
    if (this.echoSessionName) this.emit({ type: 'session_info_changed', name })
  }

  readonly thinkingLevels: string[] = []
  availableThinkingLevels: string[] | null = null

  async getAvailableThinkingLevels(): Promise<unknown> {
    if (this.availableThinkingLevels) return { levels: this.availableThinkingLevels }
    const error = new Error('unknown command: get_available_thinking_levels') as Error & {
      unsupportedCommand?: boolean
    }
    error.unsupportedCommand = true
    throw error
  }
  readonly models: Array<{ provider: string; modelId: string }> = []
  // Optional hook so tests can model pi echoing its own state-change events.
  afterThinkingLevelSet: ((level: string) => void) | null = null

  async setThinkingLevel(level: string): Promise<void> {
    this.thinkingLevels.push(level)
    this.state = { ...this.state, thinkingLevel: level }
    this.afterThinkingLevelSet?.(level)
  }

  async setModel(provider: string, modelId: string): Promise<void> {
    this.models.push({ provider, modelId })
    this.state = { ...this.state, model: { provider, id: modelId, reasoning: true } }
  }

  async getAvailableModels(): Promise<any> {
    return { models: [{ provider: 'test', id: 'model', name: 'model' }] }
  }

  // Mutable fake get_entries payload; tests set it to replay history.
  entrySnapshot: { entries: unknown[]; leafId: string | null } = { entries: [], leafId: null }

  async getEntries(beforeResponseResolve?: () => void): Promise<any> {
    beforeResponseResolve?.()
    return this.entrySnapshot
  }

  async getCommands(): Promise<unknown> {
    return { commands: [] }
  }
}

/**
 * Text of the last `agent_message_chunk` delivered. Settled work publishes
 * terminal `session_info_update` queue metadata afterwards, so the last update
 * overall is not the command's output.
 */
export function lastAgentMessageText(conn: FakeAgentSideConnection): string {
  for (let i = conn.updates.length - 1; i >= 0; i--) {
    const update = conn.updates[i]!.update as { sessionUpdate?: string; content?: { type?: string; text?: unknown } }
    if (update.sessionUpdate !== 'agent_message_chunk') continue
    if (update.content?.type === 'text' && typeof update.content.text === 'string') return update.content.text
  }
  throw new Error('no agent_message_chunk was delivered')
}

export function asAgentConn(conn: FakeAgentSideConnection): AcpClient {
  // We only implement the method(s) used by PiAcpSession in tests.
  return conn as unknown as AcpClient
}

export type FakeStoreUpsertEntry = Parameters<SessionStore['upsert']>[0]

export class FakeSessionStore {
  private readonly records = new Map<string, StoredSession>()
  private readonly tombstones = new Set<string>()
  private readonly titleRevisions = new Map<string, string>()
  private revisionCounter = 0
  readonly upserts: FakeStoreUpsertEntry[] = []
  readonly deletes: string[] = []

  constructor(initial: StoredSession | readonly StoredSession[] = []) {
    const entries = 'sessionId' in initial ? [initial] : initial
    for (const entry of entries) {
      this.records.set(entry.sessionId, { ...entry })
    }
  }

  get(sessionId: string): StoredSession | null {
    if (this.tombstones.has(sessionId)) return null
    const record = this.records.get(sessionId)
    return record ? { ...record } : null
  }

  async list(): Promise<StoredSession[]> {
    return [...this.records.values()].map(record => ({ ...record }))
  }

  upsert(entry: FakeStoreUpsertEntry): string | undefined {
    this.upserts.push(entry)
    this.tombstones.delete(entry.sessionId)
    const existing = this.records.get(entry.sessionId)
    const additionalDirectories = entry.additionalDirectories ?? existing?.additionalDirectories
    const updatedAt = entry.preserveUpdatedAt && existing?.updatedAt ? existing.updatedAt : new Date().toISOString()
    let explicitTitle = existing?.explicitTitle
    let revision: string | undefined
    if (entry.explicitTitle !== undefined) {
      if (entry.explicitTitle === null) {
        explicitTitle = undefined
        this.titleRevisions.delete(entry.sessionId)
      } else {
        explicitTitle = entry.explicitTitle
        revision = `rev-${++this.revisionCounter}`
        this.titleRevisions.set(entry.sessionId, revision)
      }
    }
    this.records.set(entry.sessionId, {
      sessionId: entry.sessionId,
      cwd: entry.cwd,
      sessionFile: entry.sessionFile,
      updatedAt,
      ...(additionalDirectories ? { additionalDirectories } : {}),
      ...(explicitTitle !== undefined ? { explicitTitle } : {})
    })
    return revision
  }

  delete(sessionId: string): void {
    this.deletes.push(sessionId)
    this.records.delete(sessionId)
    this.titleRevisions.delete(sessionId)
    this.tombstones.add(sessionId)
  }

  isTombstoned(sessionId: string): boolean {
    return this.tombstones.has(sessionId)
  }

  setExplicitTitle(sessionId: string, explicitTitle: string | null): { committed: boolean; revision?: string } {
    if (this.tombstones.has(sessionId)) return { committed: false }
    const existing = this.records.get(sessionId)
    if (explicitTitle === null) {
      this.titleRevisions.delete(sessionId)
      if (existing) delete existing.explicitTitle
      return { committed: true }
    }
    const revision = `rev-${++this.revisionCounter}`
    this.titleRevisions.set(sessionId, revision)
    if (existing) existing.explicitTitle = explicitTitle
    return { committed: true, revision }
  }

  rollbackExplicitTitle(sessionId: string, expectedRevision: string, previousTitle: string | null): boolean {
    if (this.tombstones.has(sessionId)) return false
    if (this.titleRevisions.get(sessionId) !== expectedRevision) return false
    const existing = this.records.get(sessionId)
    if (previousTitle === null) {
      this.titleRevisions.delete(sessionId)
      if (existing) delete existing.explicitTitle
      return true
    }
    this.titleRevisions.set(sessionId, `rev-${++this.revisionCounter}`)
    if (existing) existing.explicitTitle = previousTitle
    return true
  }

  asSessionStore(): SessionStore {
    return this as unknown as SessionStore
  }
}

export type FakeSessionLike =
  | PiAcpSession
  | {
      sessionId: string
      cwd?: string
      proc?: unknown
      dispose?: () => void
      isUnavailable?: () => boolean
      [key: string]: unknown
    }

export type FakeSessionManagerOptions<TSession extends FakeSessionLike = FakeSessionLike> = {
  session?: TSession
  sessions?: readonly TSession[]
  createSession?: (sessionId: string, params: Record<string, unknown>) => TSession
  retirementGate?: Promise<void>
}

export class FakeSessionManager<TSession extends FakeSessionLike = FakeSessionLike> {
  private readonly map = new Map<string, TSession>()
  private createTarget?: TSession
  private readonly createSessionFn?: (sessionId: string, params: Record<string, unknown>) => TSession
  private readonly retirementGate?: Promise<void>

  readonly evicted: string[] = []
  readonly closeCalls: string[] = []
  readonly retirementWaits: Array<{ keys: string[]; timeoutMs: number }> = []

  constructor(initial?: TSession | FakeSessionManagerOptions<TSession>) {
    if (initial && 'sessionId' in initial) {
      this.createTarget = initial
      this.map.set(initial.sessionId, initial)
    } else if (initial) {
      if (initial.session) {
        this.createTarget = initial.session
        this.map.set(initial.session.sessionId, initial.session)
      }
      for (const session of initial.sessions ?? []) {
        this.map.set(session.sessionId, session)
      }
      this.createSessionFn = initial.createSession
      this.retirementGate = initial.retirementGate
    }
  }

  set(session: TSession): void {
    this.map.set(session.sessionId, session)
  }

  remove(sessionId: string): boolean {
    return this.map.delete(sessionId)
  }

  clear(): void {
    this.map.clear()
  }

  async create(params: Record<string, unknown> = {}): Promise<TSession> {
    if (this.createSessionFn) {
      const session = this.createSessionFn('s1', params)
      this.map.set(session.sessionId, session)
      return session
    }
    if (this.createTarget) {
      this.map.set(this.createTarget.sessionId, this.createTarget)
      return this.createTarget
    }
    throw new Error('FakeSessionManager: no session configured for create()')
  }

  maybeGet(sessionId: string): TSession | undefined {
    return this.map.get(sessionId)
  }

  peek(sessionId: string): TSession | undefined {
    const session = this.map.get(sessionId)
    if (!session) return undefined
    if ('isUnavailable' in session && typeof session.isUnavailable === 'function' && session.isUnavailable()) {
      return undefined
    }
    return session
  }

  get(sessionId: string): TSession {
    const session = this.map.get(sessionId)
    if (!session) throw RequestError.resourceNotFound(sessionId)
    return session
  }

  getOrCreate(sessionId: string, params: Record<string, unknown>): TSession {
    const existing = this.map.get(sessionId)
    if (existing) return existing
    if (this.createSessionFn) {
      const created = this.createSessionFn(sessionId, params)
      this.map.set(sessionId, created)
      return created
    }
    if (this.createTarget) {
      this.map.set(sessionId, this.createTarget)
      return this.createTarget
    }
    throw new Error(`FakeSessionManager: no session configured for getOrCreate(${sessionId})`)
  }

  async spawnOwned(params: Parameters<typeof PiRpcProcess.spawn>[0]): Promise<PiRpcProcess> {
    return PiRpcProcess.spawn(params)
  }

  evictIfCurrent(sessionId: string, expected: TSession): boolean {
    if (this.map.get(sessionId) !== expected) return false
    this.map.delete(sessionId)
    this.evicted.push(sessionId)
    return true
  }

  close(sessionId: string): void {
    this.closeCalls.push(sessionId)
    this.map.delete(sessionId)
  }

  retire(session: TSession): void {
    this.map.delete(session.sessionId)
    if ('dispose' in session && typeof session.dispose === 'function') {
      session.dispose()
    }
  }

  retireProcess(_sessionId: string, proc: { dispose?: () => void }, _aliases: readonly string[] = []): void {
    proc.dispose?.()
  }

  hasRetiringSession(): boolean {
    return false
  }

  whenSessionRetired(): Promise<void> {
    return Promise.resolve()
  }

  async waitForRetiredProcesses(keys: string | readonly string[] = [], timeoutMs = 0): Promise<void> {
    this.retirementWaits.push({
      keys: typeof keys === 'string' ? [keys] : [...keys],
      timeoutMs
    })
    if (this.retirementGate) await this.retirementGate
  }

  disposeAll(): void {
    for (const session of this.map.values()) {
      if ('dispose' in session && typeof session.dispose === 'function') {
        session.dispose()
      }
    }
    this.map.clear()
  }

  async disposeAllAndWait(_timeoutMs = 0): Promise<void> {
    this.disposeAll()
  }

  asSessionManager(): SessionManager {
    return this as unknown as SessionManager
  }
}

export function connectV2TestClient(opts?: {
  onAgent?: (agent: PiAcpAgent | null) => void
  store?: SessionStore | FakeSessionStore
}) {
  const updates: v2.UpdateSessionNotification[] = []
  const [agentSide, clientSide] = acpStreamPair()
  const store = opts?.store instanceof FakeSessionStore ? opts.store.asSessionStore() : opts?.store
  createPiAcpProtocolRouter({ onAgent: opts?.onAgent, store }).connect(agentSide as unknown as v2.Stream)
  const conn = v2
    .client({ name: 'pi-acp-v2-tests' })
    .onNotification(v2.methods.client.session.update, ctx => {
      updates.push(ctx.params)
    })
    .connect(clientSide as unknown as v2.Stream)
  return {
    conn,
    updates,
    received: (sessionUpdate: string) => updates.filter(u => u.update.sessionUpdate === sessionUpdate)
  }
}
