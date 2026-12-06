import {
  PROTOCOL_VERSION,
  RequestError,
  type AuthenticateRequest,
  type CancelNotification,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type DeleteSessionRequest,
  type DeleteSessionResponse,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type InitializeRequest,
  type InitializeResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type PromptRequest,
  type PromptResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionInfo,
  type SessionStatusRequest,
  type SessionStatusResponse,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionTitleRequest,
  type SetSessionTitleResponse,
  type AuthMethod,
  type StopReason,
  type Usage
} from '@agentclientprotocol/sdk/unstable'
import type { AcpClient, AcpSessionNotification, AcpSessionUpdate } from './client.js'
import { getAuthMethods } from './auth.js'
import type { PiAcpSession } from './session.js'
import { builtinAvailableCommands, runBuiltinCommand } from './builtin-commands.js'
import { replaySessionHistory } from './history-replay.js'
import { SessionManager } from './session-manager.js'
import {
  AUTOCOMPACT_CONFIG_ID,
  MODEL_CONFIG_ID,
  THOUGHT_LEVEL_CONFIG_ID,
  applyAutoCompaction,
  applySessionModel,
  applyThinkingLevel,
  emitConfigOptionsUpdate,
  getSessionConfiguration,
  piModelsList
} from './session-config.js'
import { SessionStore, SessionTombstonedError } from './session-store.js'
import { SessionRepository, resolveSessionDirectory } from './session-repository.js'
import { PiRpcClosedError, PiRpcRequestTimeoutError, type PiRpcProcess } from '../pi-rpc/process.js'
import { clientSystemPromptsEqual, type ClientSystemPrompt } from '../pi-rpc/client-system-prompt.js'
import { clientMcpServerSpecsEqual, type ClientMcpServerSpec } from '../pi-rpc/client-mcp-servers.js'
import { SYSTEM_PROMPT_CAPABILITY, normalizeClientSystemPrompt } from './system-prompt.js'
import {
  assertAcpMcpBridgeAvailable,
  normalizeClientMcpServers,
  resolvePiMcpServers,
  type AcpMcpServerAdapter
} from './mcp-servers.js'
import { piRecord } from '../pi-rpc/protocol.js'
import { isThinkingLevel, type ThinkingLevel } from './thinking-levels.js'
import { promptToPiMessage } from './translate/prompt.js'
import { parseCommandArgs } from './slash-commands.js'
import { toAvailableCommandsFromPiGetCommands } from './pi-commands.js'
import { maybeAuthRequiredError } from './auth-required.js'
import { assertValidSessionCwd, sessionCwdsEquivalent, sessionPathsEquivalent } from './session-cwd.js'
import { toRequestError } from './session-errors.js'
import { toForkRequestError, unlinkIfPresent } from './session-fork.js'
import { normalizeExplicitTitle } from './session-title.js'
import { normalizeAdditionalDirectories, workspaceRootsEquivalent } from './workspace-roots.js'
import { dirname, isAbsolute, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { AvailableCommand } from '@agentclientprotocol/sdk/unstable'

const BUILTIN_COMMAND_NAMES = new Set(builtinAvailableCommands().map(command => command.name))

function mergeCommands(a: AvailableCommand[], b: AvailableCommand[]): AvailableCommand[] {
  const out: AvailableCommand[] = []
  const seen = new Set<string>()

  for (const c of [...a, ...b]) {
    if (seen.has(c.name)) continue
    seen.add(c.name)
    out.push(c)
  }

  return out
}

const pkg = readNearestPackageJson(import.meta.url)
export const PI_ACP_VERSION = pkg.version ?? '0.0.0'

// Slightly above PiRpcProcess's 2s SIGTERM -> SIGKILL grace plus its 1s stdio
// close fallback, so an ordinary replacement never trips the barrier while a
// child that ignores SIGTERM is still being escalated.
const REPLACEMENT_TERMINATION_TIMEOUT_MS = 5_000
const LIST_PAGE_SIZE = 50
const LIST_SNAPSHOT_TTL_MS = 5 * 60_000
const MAX_LIST_SNAPSHOTS = 16

function isCapabilityObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Restore request shape shared by load/resume/prompt/config callers. */
type SessionRestoreOpts = {
  cwd?: string
  additionalDirectories?: readonly string[]
  /**
   * Explicit client system prompt from load/resume (`null` means explicitly none);
   * omitted on lazy restores (`prompt`, config) so a live child is reused as-is.
   */
  systemPrompt?: ClientSystemPrompt | null
  /**
   * Explicit client MCP servers from load/resume (empty array means explicitly none);
   * omitted on lazy restores (`prompt`, config) so a live child is reused as-is.
   */
  mcpServers?: readonly ClientMcpServerSpec[]
  /**
   * Internal: the caller is a session/load whose own activeLoads tracking must
   * not be awaited inside the changed-root path (a load can never wait for
   * itself).
   */
  loadOwned?: boolean
  /**
   * Internal: arrival-ordinal baseline captured when a root-changing request
   * was admitted; only a *valid* load arriving after it supersedes these roots.
   */
  loadArrivalBaseline?: number
  /** Internal: close-admission fence; a close/delete admitted after it fails this mutation closed. */
  closeAdmission?: number
  /** Internal: invoked ONLY when this request itself spawned/registered a new child (never on reuse or in-flight join). */
  onCreatedSession?: (created: PiAcpSession) => void
}

function hasSessionChildConfig(opts?: SessionRestoreOpts): boolean {
  return opts?.additionalDirectories !== undefined || opts?.systemPrompt !== undefined || opts?.mcpServers !== undefined
}

function matchesRequestedChildConfig(session: PiAcpSession, opts?: SessionRestoreOpts): boolean {
  return (
    (opts?.additionalDirectories === undefined ||
      workspaceRootsEquivalent(session.additionalDirectories, opts.additionalDirectories)) &&
    (opts?.systemPrompt === undefined ||
      clientSystemPromptsEqual(session.clientSystemPrompt, opts.systemPrompt ?? undefined)) &&
    (opts?.mcpServers === undefined || clientMcpServerSpecsEqual(session.clientMcpServers, opts.mcpServers))
  )
}

export class PiAcpAgent {
  private readonly conn: AcpClient
  private readonly store: SessionStore
  private readonly repository: SessionRepository
  private readonly sessions: SessionManager
  private readonly restoringSessions = new Map<string, Promise<PiAcpSession>>()
  private readonly cancellationEpochs = new Map<string, number>()
  private readonly loadGenerations = new Map<string, number>()
  /** Load arrival ordinals, issued synchronously before any await so ordering survives out-of-order validation. */
  private readonly loadArrivals = new Map<string, number>()
  /** Arrival ordinal of the most recently admitted *valid* load; invalid or still-pending loads never supersede. */
  private readonly validLoadArrivals = new Map<string, number>()
  /**
   * Whole admitted resume operations, registered synchronously at admission;
   * close/delete drain these before their final sweep so nothing survives the
   * acknowledged close/delete.
   */
  private readonly activeResumes = new Map<string, Set<Promise<void>>>()
  /**
   * Close admissions; cleaned up once a close/delete fully settles and no
   * tracked work remains. Config mutations capture it at admission so a close
   * admitted after them invalidates their work.
   */
  private readonly closeAdmissionGenerations = new Map<string, number>()
  private readonly activePrompts = new Map<string, Set<Promise<void>>>()
  private readonly activeLoads = new Map<string, Set<Promise<void>>>()
  // Active fork operations keyed by source sessionId; session/delete drains
  // these before unlinking the source JSONL file.
  private readonly activeForkSources = new Map<string, Set<Promise<void>>>()
  /**
   * In-flight load-admission validations, awaited by committers so a
   * validating load's fences land first. Resolved (never rejected) and
   * self-cleared so waiters never loop on a settled gate.
   */
  private readonly sessionValidations = new Map<string, Promise<void>>()
  private readonly closingSessions = new Map<string, Promise<void>>()
  // Delete transactions in flight. A delete owns its session from the close
  // through the retirement wait, the unlink, and the store tombstone; restoring
  // anywhere inside that window would spawn a child that recreates the file the
  // delete is about to remove (pi appends by path), so the deletion would not
  // stick. `closingSessions` cannot express this: it is cleared as soon as the
  // close finishes, which is only the first step of a delete.
  private readonly deletingSessions = new Map<string, Promise<void>>()
  // Serializes model/thinking-level mutations per session so a concurrent
  // write cannot slip between another write's support check and its
  // post-write verification.
  private readonly configMutationQueues = new Map<string, Promise<void>>()
  // Serializes explicit title writes per session so concurrent renames and
  // close/delete drains observe one order.
  private readonly titleMutationQueues = new Map<string, Promise<void>>()
  private readonly listSnapshots = new Map<
    string,
    { cwd: string | null; sessions: SessionInfo[]; firstOffset: number; expiresAt: number }
  >()
  // Test seam: bound for the pre-spawn wait on a retired pi child's exit.
  private replacementTerminationTimeoutMs = REPLACEMENT_TERMINATION_TIMEOUT_MS
  private disposed = false

  // Negotiated at initialize: the auth methods this connection advertised.
  // `authenticate` accepts only these IDs, and auth-required errors raised
  // anywhere in this agent's sessions advertise exactly this set.
  private authMethods: AuthMethod[] = []
  private advertisedAuthMethodIds = new Set<string>()

  // Negotiated at initialize: `_meta.terminal_output` enables display-only
  // terminal rendering; clients without it get standard text/image content. Defaults are strict (off) so nothing
  // non-standard leaks before initialization.
  private supportsTerminalOutputMeta = false
  // ACP v2 native display-only terminals (`terminal_update` / `terminal_output_chunk`),
  // configured at construction only for v2 connections.
  private readonly supportsDisplayTerminals: boolean
  private readonly adaptAcpMcpServer?: AcpMcpServerAdapter
  private supportsElicitationForm = false
  // Negotiated at initialize: the unstable `subagents` capability gates ACP
  // child-session announcements for pi-subagents activity.
  private supportsSubagentUpdates = false
  // Negotiated at initialize: `clientCapabilities.session.compaction`, `.notices`, and `.configOptions.boolean`.
  private supportsCompactionUpdates = false
  private supportsNotices = false
  private supportsBooleanConfigOptions = false

  // In-memory client systemPrompt and mcpServers for open sessions on this
  // connection so a quarantined/crashed Pi subprocess lazily restored by
  // prompt() or setSessionConfigOption() keeps its child config until close.
  // Neither is persisted to SessionStore on disk.
  private readonly sessionSystemPrompts = new Map<string, ClientSystemPrompt>()
  private readonly sessionMcpServers = new Map<string, ClientMcpServerSpec[]>()

  private recordSessionSystemPrompt(sessionId: string, prompt: ClientSystemPrompt | undefined): void {
    if (prompt) this.sessionSystemPrompts.set(sessionId, prompt)
    else this.sessionSystemPrompts.delete(sessionId)
  }

  private recordSessionMcpServers(sessionId: string, servers: readonly ClientMcpServerSpec[] | undefined): void {
    if (servers?.length) this.sessionMcpServers.set(sessionId, [...servers])
    else this.sessionMcpServers.delete(sessionId)
  }

  dispose(): void {
    // Marking disposed first lets every in-flight create/restore that crosses
    // its next await boundary dispose its fresh process instead of
    // registering it; disposeAll then closes everything already registered.
    this.disposed = true
    this.listSnapshots.clear()
    this.sessionSystemPrompts.clear()
    this.sessionMcpServers.clear()
    this.sessions.disposeAll()
  }

  /**
   * Final-shutdown variant of {@link dispose}: also waits (bounded) for the pi
   * children to terminate so the adapter cannot exit while a child is still
   * being escalated from SIGTERM to SIGKILL. Idempotent, like `dispose`.
   */
  async disposeAndWait(timeoutMs: number): Promise<void> {
    this.disposed = true
    this.listSnapshots.clear()
    this.sessionSystemPrompts.clear()
    this.sessionMcpServers.clear()
    await this.sessions.disposeAllAndWait(timeoutMs)
  }

  constructor(
    conn: AcpClient,
    store: SessionStore = new SessionStore(),
    opts?: { supportsDisplayTerminals?: boolean; adaptAcpMcpServer?: AcpMcpServerAdapter }
  ) {
    this.conn = conn
    this.store = store
    this.supportsDisplayTerminals = opts?.supportsDisplayTerminals ?? false
    this.adaptAcpMcpServer = opts?.adaptAcpMcpServer
    this.repository = new SessionRepository(store, process.env, undefined, id => this.isForkOpening(id))
    this.sessions = new SessionManager(store)
  }

  private async cleanupFailedNewSession(
    sessionId: string,
    knownSessionFile?: string,
    proc?: PiRpcProcess,
    onCleanupFinished?: () => void
  ): Promise<void> {
    this.sessionSystemPrompts.delete(sessionId)
    this.sessionMcpServers.delete(sessionId)
    const liveProc =
      proc ?? (typeof this.sessions.peek === 'function' ? this.sessions.peek(sessionId)?.proc : undefined)
    const aliases = [
      ...new Set([...this.knownSessionFiles(sessionId), ...(knownSessionFile ? [knownSessionFile] : [])])
    ]
    let deferredRelease = false
    let cleanupRemovedFile = !knownSessionFile
    const cleanup = Promise.resolve()
      .then(async () => {
        this.sessions.close(sessionId)
        try {
          await this.sessions.waitForRetiredProcesses([sessionId, ...aliases], this.replacementTerminationTimeoutMs)
          if (aliases.length) await this.repository.delete(sessionId)
          else this.repository.tombstone(sessionId)
          if (knownSessionFile) cleanupRemovedFile = await unlinkIfPresent(knownSessionFile)
        } catch {
          if (liveProc && knownSessionFile && typeof liveProc.whenTerminated === 'function') {
            deferredRelease = true
            const deferredUnlink = liveProc
              .whenTerminated()
              .then(
                () => unlinkIfPresent(knownSessionFile),
                () => unlinkIfPresent(knownSessionFile)
              )
              .then(removed => {
                if (removed) onCleanupFinished?.()
              })
            if (typeof this.sessions.trackPendingOp === 'function') {
              this.sessions.trackPendingOp(deferredUnlink)
            }
          }
          try {
            this.repository.tombstone(sessionId)
          } catch {
            // ignore
          }
        }
      })
      .finally(() => {
        if (this.deletingSessions.get(sessionId) === cleanup) this.deletingSessions.delete(sessionId)
        this.cleanupCancellationEpoch(sessionId)
        if (!deferredRelease && cleanupRemovedFile) onCleanupFinished?.()
      })
    this.deletingSessions.set(sessionId, cleanup)
    if (typeof this.sessions.trackPendingOp === 'function') {
      this.sessions.trackPendingOp(cleanup)
    }
    await cleanup.catch(() => {})
  }

  /**
   * Best-effort session-file aliases for the replacement barrier. A missing or
   * unreadable mapping only narrows the barrier to the session id, which is the
   * pre-existing behavior, so store problems must not fail the caller here.
   */
  private knownSessionFiles(sessionId: string): string[] {
    try {
      const sessionFile = this.store.get(sessionId)?.sessionFile
      return sessionFile ? [sessionFile] : []
    } catch {
      return []
    }
  }

  private async findStoredSession(
    sessionId: string,
    cwd?: string
  ): Promise<{
    cwd: string
    sessionFile: string
    additionalDirectories: readonly string[]
  } | null> {
    const session = await this.repository.find(sessionId, cwd)
    if (!session) return null
    return {
      cwd: session.cwd,
      sessionFile: session.sessionFile,
      additionalDirectories: session.additionalDirectories ?? []
    }
  }

  private assertRequestedSessionCwd(recordedCwd: string, requestedCwd?: string): void {
    if (!requestedCwd || sessionCwdsEquivalent(recordedCwd, requestedCwd)) return
    throw RequestError.invalidParams(
      {},
      `cwd does not match the session's recorded cwd (${recordedCwd}): ${requestedCwd}`
    )
  }

  private bumpCancellationEpoch(sessionId: string): void {
    this.cancellationEpochs.set(sessionId, (this.cancellationEpochs.get(sessionId) ?? 0) + 1)
  }

  private cleanupCancellationEpoch(sessionId: string): void {
    if (
      !this.activePrompts.has(sessionId) &&
      !this.activeLoads.has(sessionId) &&
      !this.restoringSessions.has(sessionId) &&
      !this.closingSessions.has(sessionId) &&
      !this.deletingSessions.has(sessionId)
    ) {
      this.cancellationEpochs.delete(sessionId)
    }
  }

  /**
   * Drop a settled session's per-session admission bookkeeping. Only called
   * once a close/delete fully settled and nothing tracked remains — the
   * close drained prompts, resumes, loads and config mutations — so no
   * in-flight reader can still compare against these fences, and a missing
   * key keeps failing closed exactly like a mismatched one. A session used
   * again re-seeds its fences on the next admission. A load still validating
   * keeps its captured counters: dropping them would read the baseline back
   * (`?? 0`) and admit it behind the acknowledged close, so cleanup retries
   * once that span settles (its fences have then landed).
   */
  private cleanupSessionAdmissionState(sessionId: string): void {
    if (
      this.sessions.maybeGet(sessionId) ||
      this.activePrompts.has(sessionId) ||
      this.activeLoads.has(sessionId) ||
      this.activeResumes.has(sessionId) ||
      this.activeForkSources.has(sessionId) ||
      this.restoringSessions.has(sessionId) ||
      this.closingSessions.has(sessionId) ||
      this.deletingSessions.has(sessionId) ||
      this.configMutationQueues.has(sessionId) ||
      this.titleMutationQueues.has(sessionId)
    ) {
      return
    }
    const validation = this.sessionValidations.get(sessionId)
    if (validation) {
      void validation.then(() => this.cleanupSessionAdmissionState(sessionId))
      return
    }
    this.loadGenerations.delete(sessionId)
    this.loadArrivals.delete(sessionId)
    this.validLoadArrivals.delete(sessionId)
    this.closeAdmissionGenerations.delete(sessionId)
  }

  private isPromptCancelled(sessionId: string, cancellationEpoch: number, signal?: AbortSignal): boolean {
    return (
      signal?.aborted === true ||
      this.disposed ||
      this.closingSessions.has(sessionId) ||
      this.activeLoads.has(sessionId) ||
      (this.cancellationEpochs.get(sessionId) ?? 0) !== cancellationEpoch
    )
  }

  private bumpLoadGeneration(sessionId: string): number {
    const generation = (this.loadGenerations.get(sessionId) ?? 0) + 1
    this.loadGenerations.set(sessionId, generation)
    return generation
  }

  /** Issues the session's next load-arrival ordinal synchronously (see loadArrivals). */
  private nextLoadArrival(sessionId: string): number {
    const arrival = (this.loadArrivals.get(sessionId) ?? 0) + 1
    this.loadArrivals.set(sessionId, arrival)
    return arrival
  }

  /**
   * Whether a *valid* load arriving after `baseline` has been admitted: the
   * only event that makes a root-changing request's committed roots stale.
   */
  private supersededByValidLoad(sessionId: string, baseline: number): boolean {
    return (this.validLoadArrivals.get(sessionId) ?? 0) > baseline
  }

  private bumpCloseAdmission(sessionId: string): void {
    this.closeAdmissionGenerations.set(sessionId, (this.closeAdmissionGenerations.get(sessionId) ?? 0) + 1)
  }

  /** Close fence for config mutations; `undefined` (every other restore caller) skips it. */
  private assertCloseAdmissionCurrent(sessionId: string, closeAdmission: number | undefined): void {
    if (closeAdmission === undefined) return
    if ((this.closeAdmissionGenerations.get(sessionId) ?? 0) !== closeAdmission) {
      throw RequestError.requestCancelled({}, `session closed while configuring: ${sessionId}`)
    }
  }

  private assertLoadActive(sessionId: string, generation: number): void {
    if (this.closingSessions.has(sessionId) || this.loadGenerations.get(sessionId) !== generation) {
      throw RequestError.requestCancelled({}, `session closed while loading: ${sessionId}`)
    }
  }

  /**
   * Track an admitted request so close/delete drain it before acknowledging.
   * `chainedRemoval` folds the bookkeeping into the returned promise (loads,
   * resumes); prompts keep it as a side chain so the caller settles first.
   * `cleanupEpoch` drops the session's cancellation epoch once nothing
   * tracked remains (prompts and loads only).
   */
  private track<T>(
    map: Map<string, Set<Promise<void>>>,
    sessionId: string,
    operation: () => Promise<T>,
    opts: { cleanupEpoch: boolean; chainedRemoval: boolean }
  ): Promise<T> {
    // Defer operation startup by one microtask so registration is complete
    // before restore or adapter-side command execution reaches an async boundary.
    return this.trackPromise(map, sessionId, Promise.resolve().then(operation), opts)
  }

  private trackPromise<T>(
    map: Map<string, Set<Promise<void>>>,
    sessionId: string,
    result: Promise<T>,
    opts: { cleanupEpoch: boolean; chainedRemoval: boolean }
  ): Promise<T> {
    const tracked = result.then(
      () => undefined,
      () => undefined
    )

    let active = map.get(sessionId)
    if (!active) {
      active = new Set()
      map.set(sessionId, active)
    }
    active.add(tracked)

    const release = () => {
      active.delete(tracked)
      if (active.size === 0 && map.get(sessionId) === active) map.delete(sessionId)
      if (opts.cleanupEpoch) this.cleanupCancellationEpoch(sessionId)
    }
    if (opts.chainedRemoval) return result.finally(release)
    void tracked.then(release)
    return result
  }

  private trackPrompt(sessionId: string, operation: () => Promise<PromptResponse>): Promise<PromptResponse> {
    return this.track(this.activePrompts, sessionId, operation, { cleanupEpoch: true, chainedRemoval: false })
  }

  private trackLoadPromise<T>(sessionId: string, result: Promise<T>): Promise<T> {
    return this.trackPromise(this.activeLoads, sessionId, result, { cleanupEpoch: true, chainedRemoval: true })
  }

  /** Tracks a whole resume operation from synchronous admission so close/delete drain it before their final sweep. */
  private trackResume<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    return this.track(this.activeResumes, sessionId, operation, { cleanupEpoch: false, chainedRemoval: true })
  }

  /** Wait for every tracked request of one map to settle (new arrivals included). */
  private async waitForActive(map: Map<string, Set<Promise<void>>>, sessionId: string): Promise<void> {
    while (true) {
      const active = map.get(sessionId)
      if (!active?.size) return
      await Promise.all([...active])
    }
  }

  /** Await a load's in-flight admission validation so a request about to commit observes its fences. */
  private async waitForSessionValidation(sessionId: string): Promise<void> {
    while (true) {
      const pending = this.sessionValidations.get(sessionId)
      if (!pending) return
      await pending
    }
  }

  /**
   * Chains this load's validation/admission span on the session's gate tail,
   * synchronously at arrival: lookups serialize behind earlier spans, and
   * `settle` (called once the admission decision lands) is what gate waiters
   * observe before committing.
   */
  private beginLoadValidationSpan(
    sessionId: string,
    cwd: string
  ): {
    validation: Promise<{ cwd: string; sessionFile: string; additionalDirectories: readonly string[] } | null>
    settle: () => void
  } {
    const previous = this.sessionValidations.get(sessionId) ?? Promise.resolve()
    let settle!: () => void
    const spanSettled = new Promise<void>(resolve => {
      settle = resolve
    })
    const tail = previous.then(() => spanSettled)
    this.sessionValidations.set(sessionId, tail)
    void tail.then(() => {
      if (this.sessionValidations.get(sessionId) === tail) this.sessionValidations.delete(sessionId)
    })
    const validation = previous.then(() => this.findStoredSession(sessionId, cwd))
    return { validation, settle }
  }

  private async waitForConfigMutations(sessionId: string): Promise<void> {
    while (true) {
      const tail = this.configMutationQueues.get(sessionId)
      if (!tail) return
      await tail
    }
  }

  private async waitForTitleMutations(sessionId: string): Promise<void> {
    while (true) {
      const tail = this.titleMutationQueues.get(sessionId)
      if (!tail) return
      await tail
    }
  }

  private beginSessionClose(sessionId: string): Promise<void> {
    const inProgress = this.closingSessions.get(sessionId)
    if (inProgress) return inProgress

    this.bumpCancellationEpoch(sessionId)
    this.bumpLoadGeneration(sessionId)
    this.bumpCloseAdmission(sessionId)
    this.sessionSystemPrompts.delete(sessionId)
    this.sessionMcpServers.delete(sessionId)

    const closing = Promise.resolve()
      .then(async () => {
        // Dispose anything already registered so in-flight load RPCs reject,
        // and a live resume parked on an RPC to its child unblocks through
        // that disposal instead of holding the close behind its own wait.
        await this.closeSessionResources(sessionId)
        // Whole admitted resumes drain after that first teardown and before
        // the final sweep: waiting for them earlier would deadlock behind the
        // same teardown, skipping them would acknowledge a close around a
        // resume that still spawns its child.
        await this.waitForActive(this.activeResumes, sessionId)
        await this.waitForActive(this.activeLoads, sessionId)
        // Config and title mutations are tracked as neither prompts nor loads;
        // their queue tails are the only record of pending writes, so drain
        // them before the final sweep.
        await this.waitForConfigMutations(sessionId)
        await this.waitForTitleMutations(sessionId)
        await this.closeSessionResources(sessionId)
        this.sessionSystemPrompts.delete(sessionId)
        this.sessionMcpServers.delete(sessionId)
      })
      .finally(() => {
        if (this.closingSessions.get(sessionId) === closing) {
          this.closingSessions.delete(sessionId)
        }
        this.cleanupCancellationEpoch(sessionId)
        this.cleanupSessionAdmissionState(sessionId)
      })
    this.closingSessions.set(sessionId, closing)
    return closing
  }

  private async closeSessionResources(sessionId: string): Promise<void> {
    let session = this.sessions.maybeGet(sessionId)
    if (!session) {
      const restoring = this.restoringSessions.get(sessionId)
      if (restoring) {
        try {
          session = await restoring
        } catch {
          // Registration precedes persistence, so a failed restore may still
          // have installed a session that must be cleaned up.
          session = this.sessions.maybeGet(sessionId)
        }
      }
    }

    if (session) {
      // Start turn shutdown (abort + settle), then dispose without waiting for
      // it: session updates (including load replay) share one client delivery
      // chain, and a client that stalls one delivery must not keep the pi
      // subprocess alive. Adapter commands and in-flight RPCs settle when
      // disposal rejects them, so the settlement wait comes after disposal.
      const shutdown = session.shutdown()
      this.sessions.close(sessionId)
      await shutdown
    }

    await this.waitForActive(this.activePrompts, sessionId)
  }

  /**
   * Refuse to hand out (or create) a session while its deletion is in flight.
   * One check at the single entry point covers the whole restore: the body's
   * synchronous prefix (including the `findStoredSession` mapping refresh) runs
   * in the same tick, and concurrent callers awaiting an in-flight restore
   * already passed this guard themselves.
   *
   * Failing closed rather than waiting is deliberate: a restore parked until the
   * delete finished would still be registered in `activePrompts`, and the
   * delete's own `closeSessionResources` awaits exactly that set -- the wait
   * would deadlock the transaction it is waiting for.
   */
  private assertNotDeleting(sessionId: string): void {
    if (!this.deletingSessions.has(sessionId)) return
    throw RequestError.requestCancelled({}, `session is being deleted: ${sessionId}`)
  }

  /**
   * A root-changing request's roots are stale once a *valid* load that
   * arrived after its admission ordinal has been admitted: every re-entry
   * into the restore loop fails closed before acting on stale roots.
   */
  private assertRootMutationCurrent(sessionId: string, opts?: SessionRestoreOpts): void {
    if (opts?.loadArrivalBaseline === undefined) return
    if (this.supersededByValidLoad(sessionId, opts.loadArrivalBaseline)) {
      throw RequestError.requestCancelled({}, `session superseded by a newer load while restoring: ${sessionId}`)
    }
  }

  private isForkOpening(sessionId: string): boolean {
    return typeof this.sessions.isForkOpening === 'function' && this.sessions.isForkOpening(sessionId)
  }

  private async restoreSession(sessionId: string, opts?: SessionRestoreOpts): Promise<PiAcpSession> {
    this.assertNotDeleting(sessionId)
    if (this.isForkOpening(sessionId)) {
      throw RequestError.resourceNotFound(sessionId)
    }

    // Additional workspace roots are child-start configuration. A caller that
    // supplies a replacement root list (load/resume) must not reuse a live
    // child configured with different roots; same roots reuse it.
    while (true) {
      // A child-config-supplying request must not commit past a validating
      // load's admission fences, which land when the validation settles.
      if (hasSessionChildConfig(opts)) await this.waitForSessionValidation(sessionId)
      // Re-entry follows an await (active-load wait or joining an in-flight
      // restore); a newer load may have taken over during it.
      this.assertRootMutationCurrent(sessionId, opts)
      // The validation wait can straddle a whole delete transaction with the
      // file still on disk: re-check instead of spawning a writer across it.
      this.assertNotDeleting(sessionId)
      const existing = this.sessions.maybeGet(sessionId)
      if (existing) {
        this.assertRequestedSessionCwd(existing.cwd, opts?.cwd)
        if (!opts || matchesRequestedChildConfig(existing, opts)) {
          return existing
        }
        // A live load's freshly restored child is provisional until that load
        // settles; wait instead of destroying it mid-flight. Loads themselves
        // never wait here (they would wait on their own tracking): they own
        // generation-guarded teardown of whatever survives their fencing.
        if (!opts.loadOwned && this.activeLoads.has(sessionId)) {
          await this.waitForActive(this.activeLoads, sessionId)
          continue
        }
        // Retire the differently configured child through the normal teardown
        // (including its replacement barrier below) and restore a fresh one.
        const replaced = await this.restoreSessionReplacingChild(sessionId, opts)
        opts?.onCreatedSession?.(replaced)
        return replaced
      }

      const inFlight = this.restoringSessions.get(sessionId)
      if (inFlight) {
        const session = await inFlight
        this.assertRequestedSessionCwd(session.cwd, opts?.cwd)
        if (matchesRequestedChildConfig(session, opts)) {
          return session
        }
        continue
      }

      const created = await this.registeredRestore(sessionId, this.restoreFromStore(sessionId, opts))
      opts?.onCreatedSession?.(created)
      return created
    }
  }

  /**
   * Run a restore as the session's registered in-flight restore: concurrent
   * consumers join it and close/delete/load fence it. Unregistration is
   * generation-checked so a later registration is never dropped.
   */
  private async registeredRestore(sessionId: string, restore: Promise<PiAcpSession>): Promise<PiAcpSession> {
    this.restoringSessions.set(sessionId, restore)
    try {
      return await restore
    } finally {
      if (this.restoringSessions.get(sessionId) === restore) this.restoringSessions.delete(sessionId)
    }
  }

  /**
   * Fenced replacement of a live child whose additional roots differ from the
   * request. The teardown AND the fresh restore run as one registered
   * in-flight restore, so a close, delete or load admitted while the old child
   * is still settling fences this window instead of racing an invisible gap:
   * a close or delete fails it closed before the replacement spawns, and a
   * load awaits it, supersedes the fresh child and is never overridden -- this
   * window can never destroy a load's provisional child. New prompts join the
   * registration and continue on the fresh child.
   */
  private async restoreSessionReplacingChild(sessionId: string, opts: SessionRestoreOpts): Promise<PiAcpSession> {
    const observedEpoch = this.cancellationEpochs.get(sessionId) ?? 0
    const replacement = (async () => {
      // Retire the differently configured child. This mirrors the teardown in
      // closeSessionResources but never awaits in-flight restores (this window
      // is itself the registered restore; awaiting would self-join) and never
      // waits for active prompts: prompts arriving now join this registration
      // and continue on the fresh child, so waiting for them here would
      // deadlock on this very promise.
      const session = this.sessions.maybeGet(sessionId)
      if (session) {
        const shutdown = session.shutdown()
        this.sessionSystemPrompts.delete(sessionId)
        this.sessionMcpServers.delete(sessionId)
        this.sessions.close(sessionId)
        await shutdown
      }

      // A validating load's admission fences must land before this
      // replacement commits its (possibly stale) child config.
      if (hasSessionChildConfig(opts)) await this.waitForSessionValidation(sessionId)

      // A close or delete admitted while the old child was settling owns the
      // session now; the replacement fails closed instead of overriding it
      // (respawning behind an acknowledged close, or recreating a deleted
      // session's file and store entry). The epoch bump also catches
      // admissions that already completed -- closing markers are cleared as
      // soon as their close finishes -- and a completed delete surfaces below
      // as resource-not-found because the fresh restore re-reads the store.
      this.assertNotDeleting(sessionId)
      if (this.closingSessions.has(sessionId) || (this.cancellationEpochs.get(sessionId) ?? 0) !== observedEpoch) {
        throw RequestError.requestCancelled(
          {},
          `session closed, cancelled, or superseded by a load while restoring: ${sessionId}`
        )
      }

      return this.restoreFromStore(sessionId, opts)
    })()
    return this.registeredRestore(sessionId, replacement)
  }

  private async restoreFromStore(sessionId: string, opts?: SessionRestoreOpts): Promise<PiAcpSession> {
    const stored = await this.findStoredSession(sessionId, opts?.cwd)
    if (!stored) {
      throw RequestError.resourceNotFound(sessionId)
    }

    this.assertRequestedSessionCwd(stored.cwd, opts?.cwd)
    const cwd = stored.cwd
    const additionalDirectories = opts?.additionalDirectories ?? stored.additionalDirectories
    const systemPrompt =
      opts?.systemPrompt === undefined ? this.sessionSystemPrompts.get(sessionId) : (opts.systemPrompt ?? undefined)
    const mcpServerSpecs =
      opts?.mcpServers === undefined ? (this.sessionMcpServers.get(sessionId) ?? []) : opts.mcpServers

    // pi does not coordinate concurrent writers on a session file, so a
    // replacement must not open this session's file while the child it
    // replaces is still being terminated. Disposal only starts that
    // escalation, so wait (bounded, fail closed) for the real exit first.
    // Keyed by the file as well as the id: a child retired under a *different*
    // session id (pi reported another identity) may still append to this file.
    await this.sessions.waitForRetiredProcesses([sessionId, stored.sessionFile], this.replacementTerminationTimeoutMs)

    let mcpServers: Awaited<ReturnType<typeof resolvePiMcpServers>> = []
    if (mcpServerSpecs.length > 0) {
      if (this.disposed) {
        throw RequestError.internalError({}, 'pi-acp agent is disposed')
      }
      mcpServers = await resolvePiMcpServers(mcpServerSpecs, this.adaptAcpMcpServer)
    }

    // Spawned through the session manager so the child is owned (and waited
    // for at shutdown) even if this restore disposes it below.
    const proc = await this.sessions.spawnOwned({
      cwd,
      sessionPath: stored.sessionFile,
      piCommand: process.env.PI_ACP_PI_COMMAND,
      ...(additionalDirectories.length ? { additionalDirectories } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(mcpServers.length ? { mcpServers } : {})
    })

    // The connection may have been torn down while the spawn was in flight;
    // a disposed agent must never register (and thereby leak) this process.
    // Every disposal below retires through the manager: this child opened
    // `stored.sessionFile`, so an immediate retry must wait for its exit
    // instead of opening the same file a second time.
    if (this.disposed) {
      this.sessions.retireProcess(sessionId, proc, [stored.sessionFile])
      throw RequestError.internalError({}, 'pi-acp agent is disposed')
    }

    // Authoritative identity check before installation: the child must
    // actually be running the requested session. A pi that silently started
    // a different or fresh session (e.g. the stored file vanished) would
    // otherwise be installed under the wrong ACP sessionId.
    let state: unknown
    try {
      state = await proc.getState()
    } catch (e) {
      this.sessions.retireProcess(sessionId, proc, [stored.sessionFile])
      throw (
        maybeAuthRequiredError(e, this.authMethods) ??
        RequestError.internalError({}, `pi did not report its session state: ${String((e as Error)?.message ?? e)}`)
      )
    }
    if (this.disposed) {
      this.sessions.retireProcess(sessionId, proc, [stored.sessionFile])
      throw RequestError.internalError({}, 'pi-acp agent is disposed')
    }

    const reportedState = piRecord(state)
    const reportedId = typeof reportedState.sessionId === 'string' ? reportedState.sessionId.trim() : ''
    const reportedFile = typeof reportedState.sessionFile === 'string' ? reportedState.sessionFile.trim() : ''
    if (
      reportedId !== sessionId ||
      !reportedFile ||
      (stored.sessionFile && !sessionPathsEquivalent(reportedFile, stored.sessionFile))
    ) {
      // The child reported a different identity, so it may append to either
      // file. Gate every identity a later restore could reach it through:
      // otherwise a `session/load` for the *reported* id discovers that file
      // (findPiSession scans pi's own directory) and spawns a second writer
      // while this one is still escalating SIGTERM -> SIGKILL.
      this.sessions.retireProcess(sessionId, proc, [stored.sessionFile, reportedId, reportedFile])
      throw RequestError.internalError(
        {},
        `pi did not restore the requested session (requested ${sessionId} at ${stored.sessionFile}, ` +
          `got ${reportedId || 'unknown'} at ${reportedFile || 'unknown'})`
      )
    }

    // getOrCreate refuses registration after teardown and disposes `proc`
    // itself when a concurrently registered session wins the race.
    const session = this.sessions.getOrCreate(sessionId, {
      cwd,
      conn: this.conn,
      proc,
      supportsTerminalOutputMeta: this.supportsTerminalOutputMeta,
      supportsDisplayTerminals: this.supportsDisplayTerminals,
      supportsSubagentUpdates: this.supportsSubagentUpdates,
      supportsCompactionUpdates: this.supportsCompactionUpdates,
      supportsNotices: this.supportsNotices,
      supportsBooleanConfigOptions: this.supportsBooleanConfigOptions,
      authMethods: this.authMethods,
      supportsElicitationForm: this.supportsElicitationForm,
      additionalDirectories,
      systemPrompt,
      mcpServerSpecs
    })

    let explicitTitle: string | undefined
    try {
      this.store.upsert({ sessionId, cwd, sessionFile: stored.sessionFile, additionalDirectories })
      // Re-read after upsert inside the cleanup guard so any corrupt/unreadable
      // `.title` sidecar closes the session and disposes the spawned Pi child.
      // Trust ONLY this fresh post-upsert read so a title rolled back during
      // spawn is never resurrected from a stale pre-spawn snapshot.
      explicitTitle = typeof this.store.get === 'function' ? this.store.get(sessionId)?.explicitTitle : undefined
    } catch (error) {
      if (this.sessions.maybeGet(sessionId) === session && session.proc === proc) {
        this.sessions.close(sessionId)
      } else {
        this.sessions.retireProcess(sessionId, proc, [stored.sessionFile])
      }
      throw error
    }

    if (
      opts?.systemPrompt !== undefined &&
      session.proc === proc &&
      !this.closingSessions.has(sessionId) &&
      !this.deletingSessions.has(sessionId)
    ) {
      this.recordSessionSystemPrompt(sessionId, systemPrompt)
    }
    if (
      opts?.mcpServers !== undefined &&
      session.proc === proc &&
      !this.closingSessions.has(sessionId) &&
      !this.deletingSessions.has(sessionId)
    ) {
      this.recordSessionMcpServers(sessionId, mcpServerSpecs)
    }

    if (explicitTitle) {
      session.seedExplicitTitle(explicitTitle)
      const reportedName = typeof reportedState.sessionName === 'string' ? reportedState.sessionName : undefined
      if (reportedName !== explicitTitle && !this.disposed && !session.isUnavailable() && session.proc === proc) {
        await session.mirrorExplicitTitleToPi(explicitTitle)
      }
    }

    return session
  }

  /**
   * Restore for non-load consumers (resume, config mutations): a load's
   * freshly restored process is provisional until the load settles, so wait
   * for active loads first. A root-changing resume fails closed only when
   * superseded by a *valid* newer load; while an older load settles it waits
   * and retries so its newer roots replace the surviving child. Loads restore
   * directly and never wait on themselves.
   */
  private async restoreSessionAwaitingLoads(sessionId: string, opts?: SessionRestoreOpts): Promise<PiAcpSession> {
    while (true) {
      this.assertCloseAdmissionCurrent(sessionId, opts?.closeAdmission)
      await this.waitForActive(this.activeLoads, sessionId)
      // The load wait above can straddle a close admission.
      this.assertCloseAdmissionCurrent(sessionId, opts?.closeAdmission)
      // Root-less restores re-read surviving state each retry (per-iteration
      // baseline); a root-changing resume keeps its admission-time baseline.
      const baseline = opts?.loadArrivalBaseline ?? this.loadArrivals.get(sessionId) ?? 0
      const session = await this.restoreSession(sessionId, opts)

      // A validating load admitted mid-restore must land its fences before
      // these restored child settings commit.
      if (hasSessionChildConfig(opts)) await this.waitForSessionValidation(sessionId)

      // A load can begin after the wait resolves but while restoration is in
      // flight. Never hand its provisional process to resume/config callers.
      if (!this.activeLoads.has(sessionId) && !this.supersededByValidLoad(sessionId, baseline)) {
        return session
      }
      if (hasSessionChildConfig(opts)) {
        // Stale child config the newer owner already replaced: fail closed
        // instead of re-applying it behind its back.
        if (this.supersededByValidLoad(sessionId, baseline)) {
          throw RequestError.requestCancelled({}, `session superseded by a newer load while restoring: ${sessionId}`)
        }
        // An older load is still settling: wait and retry so these newer
        // settings replace its surviving child.
        await this.waitForActive(this.activeLoads, sessionId)
        continue
      }
      await this.waitForActive(this.activeLoads, sessionId)
    }
  }

  async initialize(params: InitializeRequest): Promise<InitializeResponse> {
    // We currently only support stable ACP protocol version 1.
    const clientCapabilities = params.clientCapabilities as
      | {
          auth?: { terminal?: unknown } | null
          elicitation?: { form?: unknown } | null
          session?: {
            compaction?: unknown | null
            notices?: unknown | null
            configOptions?: { boolean?: unknown | null } | null
          } | null
          subagents?: unknown | null
          _meta?: Record<string, unknown> | null
        }
      | null
      | undefined
    this.supportsTerminalOutputMeta = clientCapabilities?._meta?.['terminal_output'] === true
    this.supportsElicitationForm = clientCapabilities?.elicitation?.form != null
    // `subagents` advertises itself with any non-null value (including `{}`).
    this.supportsSubagentUpdates = clientCapabilities?.subagents != null
    this.supportsCompactionUpdates = isCapabilityObject(clientCapabilities?.session?.compaction)
    this.supportsNotices = isCapabilityObject(clientCapabilities?.session?.notices)
    this.supportsBooleanConfigOptions = isCapabilityObject(clientCapabilities?.session?.configOptions?.boolean)
    // Terminal auth methods are advertised only against the stable v1
    // `auth.terminal` capability; the optional `_meta["terminal-auth"]`
    // launch spec is added only when the client also declared its meta flag.
    this.authMethods = getAuthMethods({
      supportsTerminalAuth: clientCapabilities?.auth?.terminal === true,
      supportsTerminalAuthMeta: clientCapabilities?._meta?.['terminal-auth'] === true
    })
    this.advertisedAuthMethodIds = new Set(this.authMethods.map(method => method.id))

    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: {
        name: 'pi-acp',
        title: 'pi ACP adapter',
        version: pkg.version ?? '0.0.0'
      },
      authMethods: this.authMethods,
      // Keep this snapshot exactly in sync with the handlers registered in
      // `createPiAcpAgentApp` (src/acp/app.ts): omitted capability = unsupported.
      agentCapabilities: {
        loadSession: true,
        // Client mcpServers are bridged into pi via registerMcpServer (stdio,
        // streamable HTTP, and MCP-over-ACP via loopback HTTP bridge); SSE is
        // rejected explicitly.
        mcpCapabilities: { http: true, sse: false, acp: true },
        promptCapabilities: {
          image: true,
          audio: false,
          embeddedContext: true
        },
        sessionCapabilities: {
          list: {},
          resume: {},
          fork: {},
          close: {},
          delete: {},
          additionalDirectories: {},
          systemPrompt: SYSTEM_PROMPT_CAPABILITY,
          title: {},
          status: {}
        }
      }
    }
  }

  private sessionRuntimeOptions() {
    return {
      conn: this.conn,
      piCommand: process.env.PI_ACP_PI_COMMAND,
      supportsTerminalOutputMeta: this.supportsTerminalOutputMeta,
      supportsDisplayTerminals: this.supportsDisplayTerminals,
      supportsSubagentUpdates: this.supportsSubagentUpdates,
      supportsCompactionUpdates: this.supportsCompactionUpdates,
      supportsNotices: this.supportsNotices,
      supportsBooleanConfigOptions: this.supportsBooleanConfigOptions,
      authMethods: this.authMethods,
      supportsElicitationForm: this.supportsElicitationForm
    }
  }

  private async finalizeNewSession(
    session: PiAcpSession,
    opts?: {
      onAvailableCommands?: (commands: AvailableCommand[]) => void
      initialState?: unknown
      knownSessionFile?: string
      explicitTitle?: string
      assertValid?: () => void
      onCleanupFinished?: () => void
    }
  ) {
    let configOptions: Awaited<ReturnType<typeof getSessionConfiguration>>
    try {
      const hasInitialState = opts !== undefined && 'initialState' in opts && opts.initialState !== undefined
      // Fetch state (unless already verified by openForked) + models in parallel.
      const [stateResult, modelsResult] = await Promise.allSettled([
        hasInitialState ? Promise.resolve(opts.initialState) : session.proc.getState(),
        session.proc.getAvailableModels()
      ])

      const unwrap = (result: PromiseSettledResult<unknown>): unknown => {
        if (result.status === 'fulfilled') return result.value
        throw (
          maybeAuthRequiredError(result.reason, this.authMethods) ??
          RequestError.internalError({}, String((result.reason as Error)?.message ?? result.reason))
        )
      }
      const availableModels = unwrap(modelsResult)

      // If pi has no models available after spawning, it's effectively unauthenticated.
      if (piModelsList(availableModels).length === 0) {
        throw RequestError.authRequired(
          { authMethods: this.authMethods },
          'Configure an API key or log in with an OAuth provider.'
        )
      }

      const state = unwrap(stateResult)
      configOptions = await getSessionConfiguration(
        session.proc,
        {
          state,
          availableModels
        },
        { includeBoolean: this.supportsBooleanConfigOptions }
      )
      session.seedSessionConfiguration(configOptions)

      if (opts?.explicitTitle) {
        const reportedName = piRecord(state).sessionName
        const currentLive =
          typeof this.sessions.peek === 'function'
            ? this.sessions.peek(session.sessionId)
            : this.sessions.maybeGet(session.sessionId)
        if (
          reportedName !== opts.explicitTitle &&
          !this.disposed &&
          !session.isUnavailable() &&
          currentLive === session
        ) {
          await session.mirrorExplicitTitleToPi(opts.explicitTitle)
        }
      }

      if (opts?.onAvailableCommands) {
        opts.onAvailableCommands(await this.resolveAvailableCommands(session, { throwIfUnavailable: true }))
      }

      opts?.assertValid?.()
    } catch (error) {
      await this.cleanupFailedNewSession(
        session.sessionId,
        opts?.knownSessionFile,
        session.proc,
        opts?.onCleanupFinished
      )
      throw error
    }

    const response = {
      sessionId: session.sessionId,
      configOptions,
      _meta: { piAcp: { startupInfo: null } }
    }

    // Advertise slash commands (ACP: available_commands_update) after the
    // session/new or session/fork response has been delivered (skipped on v2,
    // which returns initial commands directly in the response).
    this.advertiseCommandsSoon(session, { skipCommands: Boolean(opts?.onAvailableCommands) })

    return response
  }

  async newSession(params: NewSessionRequest, opts?: { onAvailableCommands?: (commands: AvailableCommand[]) => void }) {
    const mcpServerSpecs = normalizeClientMcpServers(params.mcpServers)
    assertAcpMcpBridgeAvailable(mcpServerSpecs, this.adaptAcpMcpServer)
    const systemPrompt = normalizeClientSystemPrompt(params.systemPrompt)
    assertValidSessionCwd(params.cwd)
    const additionalDirectories = normalizeAdditionalDirectories(params.cwd, params.additionalDirectories)
    let mcpServers: Awaited<ReturnType<typeof resolvePiMcpServers>> = []
    if (mcpServerSpecs.length > 0) {
      if (this.disposed) {
        throw RequestError.internalError({}, 'pi-acp agent is disposed')
      }
      mcpServers = await resolvePiMcpServers(mcpServerSpecs, this.adaptAcpMcpServer)
      if (this.disposed) {
        throw RequestError.internalError({}, 'pi-acp agent is disposed')
      }
    }

    const session = await this.sessions.create({
      ...this.sessionRuntimeOptions(),
      cwd: params.cwd,
      additionalDirectories,
      systemPrompt,
      mcpServerSpecs,
      ...(mcpServers.length ? { mcpServers } : {})
    })
    this.recordSessionSystemPrompt(session.sessionId, systemPrompt)
    this.recordSessionMcpServers(session.sessionId, mcpServerSpecs)

    return this.finalizeNewSession(session, opts)
  }

  async forkSession(
    params: ForkSessionRequest,
    opts?: { onAvailableCommands?: (commands: AvailableCommand[]) => void }
  ): Promise<ForkSessionResponse> {
    const mcpServerSpecs = normalizeClientMcpServers(params.mcpServers)
    assertAcpMcpBridgeAvailable(mcpServerSpecs, this.adaptAcpMcpServer)
    const systemPrompt = normalizeClientSystemPrompt(params.systemPrompt)
    if (params.cursorId != null) {
      throw RequestError.invalidParams({ cursorId: params.cursorId }, 'Forking from a cursorId is not supported')
    }
    const sourceSessionId = typeof params?.sessionId === 'string' && params.sessionId.trim() ? params.sessionId : null
    if (!sourceSessionId) {
      throw RequestError.invalidParams({}, 'sessionId must be a non-empty string')
    }
    assertValidSessionCwd(params.cwd)
    const additionalDirectories = normalizeAdditionalDirectories(params.cwd, params.additionalDirectories)

    if (this.isForkOpening(sourceSessionId)) {
      throw RequestError.sessionNotFound(sourceSessionId)
    }

    const assertSourceActive = (): void => {
      this.assertNotDeleting(sourceSessionId)
      let tombstoned: boolean
      try {
        tombstoned = typeof this.store.isTombstoned === 'function' && this.store.isTombstoned(sourceSessionId)
      } catch (err) {
        throw toForkRequestError(err)
      }
      if (tombstoned) throw RequestError.sessionNotFound(sourceSessionId)
      if (this.disposed) throw RequestError.internalError({}, 'pi-acp agent is disposed')
    }

    assertSourceActive()

    const forkOp = this.track(
      this.activeForkSources,
      sourceSessionId,
      async () => {
        assertSourceActive()

        let sourceFile: string | undefined
        let allowEmptySource = false
        let explicitTitle: string | undefined
        try {
          const isLive = this.isSessionActivelyOpen(sourceSessionId)
          const lookupOpts = { strictMalformedMapped: !isLive, includeDefaultRoot: true }
          const source =
            (await this.repository.findReadOnly(sourceSessionId, params.cwd, lookupOpts)) ??
            (await this.repository.findReadOnly(sourceSessionId, undefined, lookupOpts))
          const stored = typeof this.store.get === 'function' ? this.store.get(sourceSessionId) : undefined
          explicitTitle = stored?.explicitTitle
          if (source) {
            sourceFile = source.sessionFile
          } else if (this.isSessionActivelyOpen(sourceSessionId)) {
            sourceFile = stored?.sessionFile
            allowEmptySource = true
          } else {
            throw RequestError.sessionNotFound(sourceSessionId)
          }
        } catch (err) {
          throw toForkRequestError(err)
        }

        assertSourceActive()

        const mcpServers = await resolvePiMcpServers(mcpServerSpecs, this.adaptAcpMcpServer)
        assertSourceActive()

        const { session, sessionFile, initialState, releaseForkFence } = await this.sessions.openForked({
          ...this.sessionRuntimeOptions(),
          sourceSessionId,
          sourceFile,
          allowEmptySource,
          targetDir: resolveSessionDirectory(params.cwd).path,
          cwd: params.cwd,
          additionalDirectories,
          systemPrompt,
          mcpServerSpecs,
          ...(mcpServers.length ? { mcpServers } : {}),
          explicitTitle,
          assertSourceActive,
          terminationTimeoutMs: this.replacementTerminationTimeoutMs
        })

        let cleanupOwnsFence = false
        try {
          this.recordSessionSystemPrompt(session.sessionId, systemPrompt)
          this.recordSessionMcpServers(session.sessionId, mcpServerSpecs)
          if (explicitTitle) session.seedExplicitTitle(explicitTitle)
          cleanupOwnsFence = true
          const response = await this.finalizeNewSession(session, {
            ...opts,
            initialState,
            knownSessionFile: sessionFile,
            explicitTitle,
            assertValid: assertSourceActive,
            onCleanupFinished: releaseForkFence
          })
          releaseForkFence?.()
          return response
        } catch (error) {
          if (!cleanupOwnsFence) releaseForkFence?.()
          throw toForkRequestError(error)
        }
      },
      { cleanupEpoch: false, chainedRemoval: true }
    )
    if (typeof this.sessions.trackPendingOp === 'function') {
      this.sessions.trackPendingOp(forkOp)
    }
    return forkOp
  }

  async authenticate(params: AuthenticateRequest) {
    // ACP defines methodId as one of the methods this agent advertised at
    // initialize; unknown or unadvertised IDs must not succeed silently.
    const methodId = typeof params?.methodId === 'string' ? params.methodId : ''
    if (!this.advertisedAuthMethodIds.has(methodId)) {
      throw RequestError.invalidParams(
        { methodId },
        `Unknown auth method: ${methodId || '(missing)'}. It was not advertised by this agent at initialize.`
      )
    }

    // Terminal Auth is handled out-of-band by re-launching the binary with `--terminal-login`.
    // If the client calls `authenticate` for the advertised method anyway, acknowledge it.
    return
  }

  /**
   * Whether the session is live in the manager (restorable without a store
   * read). The v2 chain checks this synchronously before admitting a prompt,
   * so a live session's admission happens in the request's own tick.
   */
  hasLiveSession(sessionId: string): boolean {
    if (this.isForkOpening(sessionId)) return false
    return this.sessions.maybeGet(sessionId) !== undefined
  }

  /**
   * Whether the session is persisted and a prompt could restore it; false
   * for unknown sessions. Checked after {@link hasLiveSession}; the restore
   * itself stays authoritative for races.
   */
  async hasStoredSession(sessionId: string): Promise<boolean> {
    if (this.isForkOpening(sessionId)) return false
    try {
      return (await this.findStoredSession(sessionId)) !== null
    } catch {
      return false
    }
  }

  prompt(params: PromptRequest, signal?: AbortSignal): Promise<PromptResponse> {
    const cancellationEpoch = this.cancellationEpochs.get(params.sessionId) ?? 0

    return this.trackPrompt(params.sessionId, async () => {
      // The exact session instance this prompt ran on. A late RPC timeout
      // must dispose that session only: while the timed-out command drains its
      // final client updates the old child can exit and a replacement can
      // register under the same session id, and that replacement is healthy.
      let ranSession: PiAcpSession | undefined
      let ownedUsage: Usage | undefined
      let hasOwnedUsage = false
      try {
        if (this.isPromptCancelled(params.sessionId, cancellationEpoch, signal)) {
          return { stopReason: 'cancelled' }
        }

        const response = await this.runPrompt(params, cancellationEpoch, signal, {
          onRestored: session => {
            ranSession = session
          },
          setOwnedUsage: usage => {
            ownedUsage = usage
            hasOwnedUsage = true
          }
        })
        const finalStopReason: StopReason = this.isPromptCancelled(params.sessionId, cancellationEpoch, signal)
          ? 'cancelled'
          : response.stopReason
        if (finalStopReason !== 'cancelled') return response
        if (!hasOwnedUsage) return { ...response, stopReason: 'cancelled' }
        const { usage: _discarded, ...rest } = response
        return { ...rest, stopReason: 'cancelled', ...(ownedUsage !== undefined ? { usage: ownedUsage } : {}) }
      } catch (error) {
        if (this.isPromptCancelled(params.sessionId, cancellationEpoch, signal)) {
          return {
            stopReason: 'cancelled',
            ...(hasOwnedUsage && ownedUsage !== undefined ? { usage: ownedUsage } : {})
          }
        }
        if (error instanceof PiRpcRequestTimeoutError) {
          // An adapter-handled command (compact, stats, export, ...) timed
          // out; the RPC layer already quarantined the channel. Evict this
          // session so the next request restores a fresh subprocess instead
          // of reusing the dead one. Only the exact original session is
          // disposed: `evictIfCurrent` keeps a registered replacement intact.
          if (ranSession) {
            ranSession.dispose({ expected: false })
            this.sessions.evictIfCurrent(params.sessionId, ranSession)
          }
        }
        throw error
      }
    })
  }

  private async runPrompt(
    params: PromptRequest,
    cancellationEpoch: number,
    signal?: AbortSignal,
    hooks?: {
      onRestored?: (session: PiAcpSession) => void
      setOwnedUsage?: (usage: Usage | undefined) => void
    }
  ): Promise<PromptResponse> {
    const session = await this.restoreSession(params.sessionId)
    hooks?.onRestored?.(session)

    // Cancellation may arrive while restoreSession is spawning and registering
    // the pi subprocess. Do not let work started before that cancellation pass
    // the async restore boundary and reach pi.
    if (this.isPromptCancelled(params.sessionId, cancellationEpoch, signal)) {
      hooks?.setOwnedUsage?.(undefined)
      return { stopReason: 'cancelled' }
    }

    const requestOwner = Symbol()
    const onAbort = () => {
      void session
        .cancel(requestOwner)
        .then(() => {
          if (session.isUnavailable()) this.sessions.evictIfCurrent(params.sessionId, session)
        })
        .catch(() => {})
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const { message, images } = promptToPiMessage(params.prompt)

      // Built-in ACP slash command handling (headless-friendly subset).
      // Note: file-based slash commands are expanded inside session.prompt().
      if (images.length === 0 && message.trimStart().startsWith('/')) {
        const trimmed = message.trim()
        const space = trimmed.indexOf(' ')
        const cmd = space === -1 ? trimmed.slice(1) : trimmed.slice(1, space)
        const argsString = space === -1 ? '' : trimmed.slice(space + 1)
        const args = parseCommandArgs(argsString)

        if (BUILTIN_COMMAND_NAMES.has(cmd)) {
          hooks?.setOwnedUsage?.(undefined)
          // Adapter-handled commands share the session FIFO with ordinary
          // prompts: they wait for an active turn and hold later prompts back.
          // pi cannot abort an in-flight manual RPC, so a cancel fails closed by
          // quarantining the channel; the command then settles as cancelled and
          // the next request restores the session on a fresh pi subprocess.
          const isCancelledNow = () => this.isPromptCancelled(params.sessionId, cancellationEpoch, signal)
          const completed = await session.runCommand(async ctx => {
            const response = await runBuiltinCommand(session, cmd, args, ctx, argsString, {
              persistExplicitTitle: (title, isCommandCancelled) =>
                this.runExclusiveTitleMutation(session.sessionId, async () => {
                  if (isCommandCancelled() || isCancelledNow()) return null
                  this.assertNotDeleting(session.sessionId)
                  if (typeof this.store.isTombstoned === 'function' && this.store.isTombstoned(session.sessionId)) {
                    throw RequestError.sessionNotFound(session.sessionId)
                  }
                  const stored = typeof this.store.get === 'function' ? this.store.get(session.sessionId) : null
                  if (!stored) {
                    return { snapshot: session.beginExplicitTitle(title) }
                  }
                  const previousTitle = stored.explicitTitle ?? null
                  const revision = this.commitExplicitTitle(session.sessionId, stored.cwd, stored.sessionFile, title)
                  // Claim live generation inside the same serialized step as the
                  // durable commit so generation order always matches disk order.
                  const snapshot = session.beginExplicitTitle(title)
                  return {
                    snapshot,
                    rollback: async () => {
                      if (!revision || typeof this.store.rollbackExplicitTitle !== 'function') return
                      await this.runExclusiveTitleMutation(session.sessionId, async () => {
                        try {
                          this.store.rollbackExplicitTitle(session.sessionId, revision, previousTitle)
                        } catch {
                          // Best-effort revision-fenced rollback when Pi rejected set_session_name.
                        }
                      })
                    }
                  }
                })
            })
            const usage = ctx.cancelled() || isCancelledNow() ? undefined : await session.publishUsageAndGet()
            return { response, usage }
          }, requestOwner)
          if (!completed || isCancelledNow()) return { stopReason: 'cancelled' }
          return { ...completed.response, usage: completed.usage }
        }
      }

      // Failures reject with an ACP error (session.PiAcpSession.failTurn);
      // successful turns resolve with a stable ACP stop reason.
      let usage: Usage | undefined
      hooks?.setOwnedUsage?.(undefined)
      const isCancelledNow = () => this.isPromptCancelled(params.sessionId, cancellationEpoch, signal)
      const stopReason: StopReason = await session.prompt(
        message,
        images,
        async ({ cancelled, ownedUsage }) => {
          hooks?.setOwnedUsage?.(ownedUsage)
          if (cancelled || isCancelledNow() || session.isUnavailable()) {
            usage = ownedUsage
            return
          }
          const statsUsage = await session.publishUsageAndGet()
          usage = isCancelledNow() ? ownedUsage : (statsUsage ?? ownedUsage)
        },
        requestOwner
      )
      return { stopReason, usage }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  async cancel(params: CancelNotification): Promise<void> {
    const session = this.sessions.maybeGet(params.sessionId)
    const observable =
      session ||
      this.activePrompts.has(params.sessionId) ||
      this.activeLoads.has(params.sessionId) ||
      this.restoringSessions.has(params.sessionId) ||
      this.closingSessions.has(params.sessionId) ||
      this.deletingSessions.has(params.sessionId)
    if (!observable) return

    this.bumpCancellationEpoch(params.sessionId)
    if (session) {
      await session.cancel()
      if (session.isUnavailable()) this.sessions.evictIfCurrent(params.sessionId, session)
    }
    this.cleanupCancellationEpoch(params.sessionId)
  }

  async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
    if (params.cwd != null && !isAbsolute(params.cwd)) {
      throw RequestError.invalidParams({}, `cwd must be an absolute path: ${params.cwd}`)
    }

    // Preserve path segments: collapsing `..` can conflate distinct paths through symlinks.
    // Continuations must compare cwd without filesystem metadata reads.
    const cwd = params.cwd == null ? null : params.cwd.replace(/\/+$/, '') || '/'
    const cursor = params.cursor
    let start = 0
    if (cursor != null) {
      const snapshotCursor = /^s:([A-Za-z0-9_-]{24}):(\d+)$/.exec(cursor)
      if (snapshotCursor) {
        const snapshot = this.listSnapshots.get(snapshotCursor[1]!)
        const now = Date.now()
        start = Number(snapshotCursor[2])
        if (
          !snapshot ||
          snapshot.expiresAt <= now ||
          snapshot.cwd !== cwd ||
          !Number.isSafeInteger(start) ||
          snapshotCursor[2] !== String(start) ||
          start < snapshot.firstOffset ||
          (start - snapshot.firstOffset) % LIST_PAGE_SIZE !== 0 ||
          start >= snapshot.sessions.length
        ) {
          if (snapshot && snapshot.expiresAt <= now) this.listSnapshots.delete(snapshotCursor[1]!)
          throw RequestError.invalidParams({}, `Invalid cursor: ${cursor}`)
        }
        const next = start + LIST_PAGE_SIZE
        return {
          sessions: snapshot.sessions.slice(start, next),
          nextCursor: next < snapshot.sessions.length ? `s:${snapshotCursor[1]}:${next}` : null,
          _meta: {}
        }
      }
      start = /^\d+$/.test(cursor) ? Number.parseInt(cursor, 10) : Number.NaN
      if (!Number.isSafeInteger(start)) {
        throw RequestError.invalidParams({}, `Invalid cursor: ${cursor}`)
      }
    }

    // No cursor (or a legacy numeric offset) discovers current sessions again.
    const filtered = (await this.repository.list(params.cwd ?? undefined)).filter(s => !this.isForkOpening(s.sessionId))
    const sessions: SessionInfo[] = filtered.map(s => ({
      sessionId: s.sessionId,
      cwd: s.cwd,
      additionalDirectories: [...(s.additionalDirectories ?? [])],
      title: s.title,
      updatedAt: s.updatedAt
    }))

    const next = start + LIST_PAGE_SIZE
    if (next >= sessions.length) {
      return { sessions: sessions.slice(start, next), nextCursor: null, _meta: {} }
    }

    if (this.disposed) throw RequestError.internalError({}, 'pi-acp agent is disposed')
    const now = Date.now()
    for (const [token, snapshot] of this.listSnapshots) {
      if (snapshot.expiresAt <= now) this.listSnapshots.delete(token)
    }
    while (this.listSnapshots.size >= MAX_LIST_SNAPSHOTS) {
      this.listSnapshots.delete(this.listSnapshots.keys().next().value!)
    }
    let token: string
    do {
      token = randomBytes(18).toString('base64url')
    } while (this.listSnapshots.has(token))
    this.listSnapshots.set(token, { cwd, sessions, firstOffset: next, expiresAt: now + LIST_SNAPSHOT_TTL_MS })
    return { sessions: sessions.slice(start, next), nextCursor: `s:${token}:${next}`, _meta: {} }
  }

  /**
   * Deliver one replayed history update through the session's ordered update
   * queue, so replay and concurrent live updates share a single total order
   * instead of racing on the raw connection. Delivery failures still reject,
   * and the load generation is re-checked on both sides of the send.
   */
  private async sendLoadUpdate(
    session: PiAcpSession,
    generation: number,
    update: AcpSessionNotification
  ): Promise<void> {
    this.assertLoadActive(session.sessionId, generation)
    await session.sendSessionUpdate(update, {
      isStale: () => this.loadGenerations.get(session.sessionId) !== generation
    })
    this.assertLoadActive(session.sessionId, generation)
  }

  async loadSession(
    params: LoadSessionRequest,
    opts?: {
      /**
       * Internal (v2 replay): opens a replay window synchronously once
       * validation commits — covering teardown, restore, replay, config, and
       * finalization while `activeLoads` is held.
       */
      runReplayWindow?: <T>(
        body: (
          finalize: (assertActive?: () => void) => Promise<void>,
          discardEngineUpdates: () => void,
          acceptLiveSource: (sourceSeq: number) => void
        ) => Promise<T>
      ) => Promise<T>
      /**
       * Internal (v2 replay): drop matching buffered live custom-message
       * updates so the retained `replay:<entryId>` entry can be emitted before
       * `replay_complete`.
       */
      consumeBufferedLiveUpdates?: (updates: readonly AcpSessionUpdate[]) => boolean
      /**
       * Internal (v2 setup): resolves the session's initial command list for
       * the setup response and suppresses the duplicate immediate
       * `available_commands_update` notification.
       */
      onAvailableCommands?: (commands: AvailableCommand[]) => void
    }
  ): Promise<LoadSessionResponse> {
    const mcpServerSpecs = normalizeClientMcpServers(params.mcpServers)
    assertAcpMcpBridgeAvailable(mcpServerSpecs, this.adaptAcpMcpServer)
    const systemPrompt = normalizeClientSystemPrompt(params.systemPrompt)
    assertValidSessionCwd(params.cwd)
    const additionalDirectories = normalizeAdditionalDirectories(params.cwd, params.additionalDirectories)

    const cwd = params.cwd
    // Admission fence, synchronous before any lookup: a close/delete in
    // flight owns the teardown, and one that acknowledged while this load sat
    // validating would otherwise admit a child after the acknowledged close.
    this.assertNotDeleting(params.sessionId)
    if (this.isForkOpening(params.sessionId)) {
      throw RequestError.resourceNotFound(params.sessionId)
    }
    if (this.closingSessions.has(params.sessionId)) {
      throw RequestError.requestCancelled({}, `session is being closed: ${params.sessionId}`)
    }
    // Synchronous arrival ordinal (see loadArrivals).
    const arrival = this.nextLoadArrival(params.sessionId)

    // A wrong-but-valid cwd must reject before the destructive fencing below
    // (cancellation/load bumps and the teardown of the live session and its
    // in-flight prompts). A live session's cwd is authoritative (the child
    // actually runs it); without one the JSONL header is (repository.find
    // repairs the stale store mapping), so the load validates through the
    // repository before any bump. restoreFromStore remains the final
    // authority for races.
    const existing = this.sessions.maybeGet(params.sessionId)
    if (existing) {
      this.assertRequestedSessionCwd(existing.cwd, cwd)
    } else {
      const closeAdmission = this.closeAdmissionGenerations.get(params.sessionId) ?? 0
      // Publish the span on the gate chain before the first await: waiters
      // observe this load's fences, and a same-turn arrival cannot overwrite
      // the pending tail.
      const span = this.beginLoadValidationSpan(params.sessionId, cwd)
      try {
        const record = await span.validation
        if (!record) throw RequestError.resourceNotFound(params.sessionId)
        this.assertRequestedSessionCwd(record.cwd, cwd)
        // A close/delete that landed while this load validated owns the
        // session: fail closed instead of re-opening behind it.
        if (this.deletingSessions.has(params.sessionId)) {
          throw RequestError.requestCancelled({}, `session is being deleted: ${params.sessionId}`)
        }
        if ((this.closeAdmissionGenerations.get(params.sessionId) ?? 0) !== closeAdmission) {
          throw RequestError.requestCancelled(
            {},
            `session superseded by a concurrent load or close while loading: ${params.sessionId}`
          )
        }
        // A later valid load already admitted: this arrival is stale.
        if (this.supersededByValidLoad(params.sessionId, arrival)) {
          throw RequestError.requestCancelled(
            {},
            `session superseded by a newer load while loading: ${params.sessionId}`
          )
        }
      } finally {
        // Settles in the same synchronous block as the bumps below, so
        // waiters never see a settled tail without its fences.
        span.settle()
      }
    }

    this.bumpCancellationEpoch(params.sessionId)
    const generation = this.bumpLoadGeneration(params.sessionId)
    this.validLoadArrivals.set(params.sessionId, arrival)

    const runLoad = (
      finalizeReplay?: (assertActive?: () => void) => Promise<void>,
      discardEngineUpdates?: () => void,
      acceptLiveSource?: (sourceSeq: number) => void
    ): Promise<LoadSessionResponse> =>
      // Defer the async body by one microtask so activeLoads registration
      // completes before any async boundary, while runReplayWindow itself
      // opens synchronously right after bumpLoadGeneration above.
      Promise.resolve().then(async () => {
        this.assertLoadActive(params.sessionId, generation)

        let session: PiAcpSession | undefined
        try {
          // A load owns its replacement teardown without publishing it as a public
          // close. A later session/close can therefore invalidate and await this
          // whole operation instead of coalescing with only the teardown.
          const existing = this.sessions.maybeGet(params.sessionId)
          if (existing || this.restoringSessions.has(params.sessionId) || this.activePrompts.has(params.sessionId)) {
            await this.closeSessionResources(params.sessionId)
            this.assertLoadActive(params.sessionId, generation)
            discardEngineUpdates?.()
          }

          session = await this.restoreSession(params.sessionId, {
            cwd,
            additionalDirectories,
            systemPrompt: systemPrompt ?? null,
            mcpServers: mcpServerSpecs,
            loadOwned: true
          })
          this.assertLoadActive(params.sessionId, generation)
          acceptLiveSource?.(session.sourceSeq)
          const proc = session.proc

          await replaySessionHistory({
            session,
            cwd,
            supportsTerminalOutputMeta: this.supportsTerminalOutputMeta,
            supportsDisplayTerminals: this.supportsDisplayTerminals,
            assertActive: () => this.assertLoadActive(params.sessionId, generation),
            sendUpdate: update => this.sendLoadUpdate(session!, generation, update),
            consumeBufferedLiveUpdates: opts?.consumeBufferedLiveUpdates
          })

          const configOptions = await getSessionConfiguration(proc, undefined, {
            includeBoolean: this.supportsBooleanConfigOptions
          })
          this.assertLoadActive(params.sessionId, generation)
          session.seedSessionConfiguration(configOptions)

          if (opts?.onAvailableCommands) {
            const availableCommands = await this.resolveAvailableCommands(session, { throwIfUnavailable: true })
            this.assertLoadActive(params.sessionId, generation)
            opts.onAvailableCommands(availableCommands)
          }

          if (finalizeReplay) {
            await finalizeReplay(() => this.assertLoadActive(params.sessionId, generation))
          }

          const response = {
            configOptions,
            _meta: {
              piAcp: {
                startupInfo: null
              }
            }
          }

          // Advertise slash commands after the response so the client knows the session exists.
          this.advertiseCommandsSoon(session, { skipCommands: Boolean(opts?.onAvailableCommands) })

          return response
        } catch (error) {
          // Any post-restore load failure (get_entries, malformed snapshot, replay
          // delivery, configuration, or generation cancellation) must not leave
          // this load's freshly restored session and pi subprocess installed.
          // Only the exact instance this load produced is evicted/disposed — a
          // replacement registered by a newer load is never touched — and the
          // durable session file/store entry is retained so the session remains
          // loadable. A superseded load also cleans up nothing here: the newer
          // load's teardown owns the session, and evicting it would kill the
          // winner's fresh child.
          if (
            session &&
            !this.supersededByValidLoad(params.sessionId, arrival) &&
            !this.sessions.evictIfCurrent(params.sessionId, session)
          ) {
            // A newer load already registered its own session under this id; this
            // one still has to be retired through the replacement barrier.
            this.sessions.retire(session)
          }
          if (!this.supersededByValidLoad(params.sessionId, arrival)) {
            this.sessionSystemPrompts.delete(params.sessionId)
            this.sessionMcpServers.delete(params.sessionId)
          }
          throw error
        }
      })

    const load = opts?.runReplayWindow ? opts.runReplayWindow(runLoad) : runLoad()
    return this.trackLoadPromise(params.sessionId, load)
  }

  async resumeSession(
    params: ResumeSessionRequest,
    opts?: { onAvailableCommands?: (commands: AvailableCommand[]) => void }
  ): Promise<ResumeSessionResponse> {
    const mcpServerSpecs = normalizeClientMcpServers(params.mcpServers)
    assertAcpMcpBridgeAvailable(mcpServerSpecs, this.adaptAcpMcpServer)
    const systemPrompt = normalizeClientSystemPrompt(params.systemPrompt)
    assertValidSessionCwd(params.cwd)
    const additionalDirectories = normalizeAdditionalDirectories(params.cwd, params.additionalDirectories)

    const cwd = params.cwd
    // Admission fence, synchronous before any tracking or await: a close or
    // delete already in flight owns the teardown, so a NEW resume fails
    // closed instead of spawning behind the acknowledged completion.
    this.assertNotDeleting(params.sessionId)
    if (this.isForkOpening(params.sessionId)) {
      throw RequestError.resourceNotFound(params.sessionId)
    }
    if (this.closingSessions.has(params.sessionId)) {
      throw RequestError.requestCancelled({}, `session is being closed: ${params.sessionId}`)
    }
    // Admission-time arrival baseline: only a valid load arriving after it
    // supersedes these roots (older or invalid loads never do).
    const loadArrivalBaseline = this.loadArrivals.get(params.sessionId) ?? 0

    // Tracked from admission so a later close/delete drains this whole
    // operation before acknowledging: an intentional same-tick resume+close
    // resolves, with the close reaping the resumed child.
    return this.trackResume(params.sessionId, async () => {
      let createdSession: PiAcpSession | undefined
      const session = await this.restoreSessionAwaitingLoads(params.sessionId, {
        cwd,
        additionalDirectories,
        systemPrompt: systemPrompt ?? null,
        mcpServers: mcpServerSpecs,
        loadArrivalBaseline,
        onCreatedSession: created => {
          createdSession = created
        }
      })

      let configOptions: Awaited<ReturnType<typeof getSessionConfiguration>>
      try {
        // Unlike session/load, resume MUST NOT replay conversation history.
        configOptions = await getSessionConfiguration(session.proc, undefined, {
          includeBoolean: this.supportsBooleanConfigOptions
        })
        session.seedSessionConfiguration(configOptions)

        if (opts?.onAvailableCommands) {
          const availableCommands = await this.resolveAvailableCommands(session, { throwIfUnavailable: true })
          this.assertNotDeleting(params.sessionId)
          if (this.closingSessions.has(params.sessionId)) {
            throw RequestError.requestCancelled({}, `session is being closed: ${params.sessionId}`)
          }
          opts.onAvailableCommands(availableCommands)
        }
      } catch (error) {
        if (session.isUnavailable()) session.dispose({ expected: false })
        if (
          (session === createdSession || session.isUnavailable()) &&
          this.sessions.evictIfCurrent(params.sessionId, session)
        ) {
          this.sessionSystemPrompts.delete(params.sessionId)
          this.sessionMcpServers.delete(params.sessionId)
        }
        throw error
      }

      this.advertiseCommandsSoon(session, { skipCommands: Boolean(opts?.onAvailableCommands) })

      return {
        configOptions,
        _meta: {
          piAcp: {
            startupInfo: null
          }
        }
      }
    })
  }

  async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    // Close admission synchronously, cancel all prompt paths, dispose at the
    // normal lifecycle point, and wait for their ACP responses to settle.
    await this.beginSessionClose(params.sessionId)

    // Closing an unknown or already-closed session succeeds silently.
    return {}
  }

  /**
   * Run the whole delete transaction under one admission marker, registered
   * synchronously so no restore can slip between the close and the unlink.
   * Concurrent deletes for the same session coalesce onto this promise, which
   * keeps the marker alive until the last one is done; a later retry after a
   * failure starts a fresh transaction.
   */
  private beginSessionDelete(sessionId: string): Promise<void> {
    const inProgress = this.deletingSessions.get(sessionId)
    if (inProgress) return inProgress

    const deleting = Promise.resolve()
      .then(async () => {
        // Wait if a fork targeting this id is still opening before tearing down.
        if (typeof this.sessions.waitForOpeningFork === 'function') {
          await this.sessions.waitForOpeningFork(sessionId)
        }

        // Close admission, cancel every prompt path, dispose at the normal
        // lifecycle point, and wait for the ACP responses to settle.
        await this.beginSessionClose(sessionId)

        // Drain any in-flight forks reading this source before waiting on
        // retired processes so any late-discovered retired fork child alias is
        // awaited before unlinking.
        await this.waitForActive(this.activeForkSources, sessionId)

        // pi appends to its session file by path, reopening it per write, so a
        // child that is still exiting recreates a file deleted underneath it as
        // a stray stub. Wait (bounded, fail closed) for the retired child to
        // actually exit first; an expired wait leaves the session file and its
        // mapping intact rather than reporting a deletion that did not stick.
        // The file path is gated too, so a child retired under another identity
        // that may still append to this file also blocks the unlink.
        await this.sessions.waitForRetiredProcesses(
          [sessionId, ...this.knownSessionFiles(sessionId)],
          this.replacementTerminationTimeoutMs
        )

        try {
          await this.repository.delete(sessionId)
        } catch (error) {
          throw RequestError.internalError(
            { code: (error as NodeJS.ErrnoException).code },
            `Failed to delete session: ${sessionId}`
          )
        }
      })
      .finally(() => {
        if (this.deletingSessions.get(sessionId) === deleting) {
          this.deletingSessions.delete(sessionId)
        }
        this.cleanupCancellationEpoch(sessionId)
        this.cleanupSessionAdmissionState(sessionId)
      })
    this.deletingSessions.set(sessionId, deleting)
    return deleting
  }

  async deleteSession(params: DeleteSessionRequest): Promise<DeleteSessionResponse> {
    await this.beginSessionDelete(params.sessionId)

    // Deleting an unknown or already-deleted session succeeds silently.
    return {}
  }

  private isSessionActivelyOpen(sessionId: string): boolean {
    if (this.isForkOpening(sessionId)) return false
    const live =
      typeof this.sessions.peek === 'function' ? this.sessions.peek(sessionId) : this.sessions.maybeGet(sessionId)
    return (
      live !== undefined &&
      !this.closingSessions.has(sessionId) &&
      !this.deletingSessions.has(sessionId) &&
      !this.activeLoads.has(sessionId)
    )
  }

  async sessionStatus(params: SessionStatusRequest): Promise<SessionStatusResponse> {
    const sessionId = typeof params?.sessionId === 'string' && params.sessionId ? params.sessionId : null
    if (!sessionId) {
      throw RequestError.invalidParams({}, 'sessionId must be a non-empty string')
    }
    if (this.isForkOpening(sessionId)) {
      throw RequestError.sessionNotFound(sessionId)
    }

    if (this.isSessionActivelyOpen(sessionId)) {
      return { status: 'open' }
    }

    let record: Awaited<ReturnType<SessionRepository['findReadOnly']>>
    try {
      record = await this.repository.findReadOnly(sessionId)
    } catch (error) {
      throw toRequestError(error)
    }

    if (this.isSessionActivelyOpen(sessionId)) {
      return { status: 'open' }
    }

    if (record) {
      return { status: 'saved' }
    }

    throw RequestError.sessionNotFound(sessionId)
  }

  private commitExplicitTitle(sessionId: string, cwd: string, sessionFile: string, title: string): string | undefined {
    try {
      return this.repository.upsertExplicitTitle({
        sessionId,
        cwd,
        sessionFile,
        explicitTitle: title
      })
    } catch (error) {
      if (error instanceof SessionTombstonedError) {
        throw RequestError.sessionNotFound(sessionId)
      }
      throw toRequestError(error)
    }
  }

  private runExclusiveTitleMutation<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.titleMutationQueues.get(sessionId) ?? Promise.resolve()
    const result = previous.then(operation)
    const tail = result.then(
      () => undefined,
      () => undefined
    )
    this.titleMutationQueues.set(sessionId, tail)
    void tail.then(() => {
      if (this.titleMutationQueues.get(sessionId) === tail) this.titleMutationQueues.delete(sessionId)
    })
    return result
  }

  async setSessionTitle(params: SetSessionTitleRequest): Promise<SetSessionTitleResponse> {
    const sessionId = typeof params?.sessionId === 'string' && params.sessionId ? params.sessionId : null
    if (!sessionId) {
      throw RequestError.invalidParams({}, 'sessionId must be a non-empty string')
    }
    const title = normalizeExplicitTitle(params?.title)
    if (!title) {
      throw RequestError.invalidParams({}, 'title must be a non-empty string')
    }
    if (this.isForkOpening(sessionId)) {
      throw RequestError.sessionNotFound(sessionId)
    }

    this.assertNotDeleting(sessionId)

    return this.runExclusiveTitleMutation(sessionId, async () => {
      this.assertNotDeleting(sessionId)

      const live = this.sessions.peek(sessionId)
      let stored
      try {
        stored = this.store.get(sessionId)
      } catch (error) {
        throw toRequestError(error)
      }

      let target: { cwd: string; sessionFile: string } | null = null
      if (live && stored) {
        target = { cwd: stored.cwd, sessionFile: stored.sessionFile }
      } else {
        let record: Awaited<ReturnType<SessionRepository['findReadOnly']>>
        try {
          record = await this.repository.findReadOnly(sessionId)
        } catch (error) {
          throw toRequestError(error)
        }
        this.assertNotDeleting(sessionId)
        const liveAfter = this.sessions.peek(sessionId)
        if (!record && !liveAfter) {
          throw RequestError.sessionNotFound(sessionId)
        }
        if (record) {
          target = { cwd: record.cwd, sessionFile: record.sessionFile }
        }
      }

      // Persist the durable ACP explicit-title overlay atomically BEFORE
      // mutating live state or mirroring to Pi. Genuine storage I/O failures
      // propagate as -32603; concurrent tombstones fail closed with -32002.
      if (target) {
        this.commitExplicitTitle(sessionId, target.cwd, target.sessionFile, title)
      } else if (typeof this.store.isTombstoned === 'function' && this.store.isTombstoned(sessionId)) {
        throw RequestError.sessionNotFound(sessionId)
      }

      // The ACP explicit title is committed; never fail after this point.
      const activeLive = this.sessions.peek(sessionId)
      if (activeLive && !this.closingSessions.has(sessionId) && !this.deletingSessions.has(sessionId)) {
        await activeLive.applyCommittedExplicitTitle(
          title,
          () =>
            this.sessions.peek(sessionId) !== activeLive ||
            this.closingSessions.has(sessionId) ||
            this.deletingSessions.has(sessionId)
        )
      }

      return { title }
    })
  }

  // Test seam: deferred scheduling for post-response notifications. Tests
  // replace this locally instead of monkey-patching the global setTimeout.
  private scheduleDeferred: (task: () => void) => void = task => {
    setTimeout(task, 0)
  }

  /**
   * Send `available_commands_update` (and usage) after the current request's
   * response has been delivered. Some clients ignore notifications for a
   * sessionId they have not yet confirmed.
   */
  private advertiseCommandsSoon(session: PiAcpSession, opts?: { skipCommands?: boolean }): void {
    this.scheduleDeferred(() => {
      if (!opts?.skipCommands) void this.advertiseCommands(session)
      void session.publishUsageAndGet({
        isStale: () => this.sessions.maybeGet(session.sessionId) !== session
      })
    })
  }

  private async resolveAvailableCommands(
    session: PiAcpSession,
    opts?: { throwIfUnavailable?: boolean }
  ): Promise<AvailableCommand[]> {
    try {
      const pi = await session.proc.getCommands()
      const commands = toAvailableCommandsFromPiGetCommands(pi)
      return mergeCommands(builtinAvailableCommands(), commands)
    } catch (error) {
      if (
        opts?.throwIfUnavailable &&
        (error instanceof PiRpcRequestTimeoutError ||
          error instanceof PiRpcClosedError ||
          session.isUnavailable() ||
          this.closingSessions.has(session.sessionId) ||
          this.deletingSessions.has(session.sessionId))
      ) {
        throw toRequestError(error)
      }
      return builtinAvailableCommands()
    }
  }

  private async advertiseCommands(session: PiAcpSession): Promise<void> {
    if (this.sessions.maybeGet(session.sessionId) !== session) return

    const availableCommands = await this.resolveAvailableCommands(session)

    if (this.sessions.maybeGet(session.sessionId) !== session) return
    try {
      // Delivered through the session's ordered update chain: this deferred
      // notification must not overtake updates already queued for the client.
      // Sessions replaced under the same sessionId have independent chains, so
      // the identity check is repeated at delivery time -- a stale chain held by
      // a slow client must not land its commands after the replacement's.
      await session.sendSessionUpdate(
        {
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands
          }
        },
        { isStale: () => this.sessions.maybeGet(session.sessionId) !== session }
      )
    } catch {
      // The session or ACP connection may have closed before this deferred update.
    }
  }

  /**
   * Serialize model/thinking-level writes per session: a concurrent mutation
   * must not slip between another write's support check, set command, and
   * post-write verification.
   */
  private runExclusiveConfigMutation<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.configMutationQueues.get(sessionId) ?? Promise.resolve()
    const result = previous.then(operation)
    const tail = result.then(
      () => undefined,
      () => undefined
    )
    this.configMutationQueues.set(sessionId, tail)
    void tail.then(() => {
      if (this.configMutationQueues.get(sessionId) === tail) this.configMutationQueues.delete(sessionId)
    })
    return result
  }

  async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
    const configId = String(params.configId)

    if (configId === AUTOCOMPACT_CONFIG_ID) {
      if (!this.supportsBooleanConfigOptions) {
        throw RequestError.invalidParams({}, `Unknown config option: ${configId}`)
      }
      if (!('type' in params) || params.type !== 'boolean' || typeof params.value !== 'boolean') {
        throw RequestError.invalidParams({}, `Expected boolean value for config option: ${configId}`)
      }
    } else if (configId === MODEL_CONFIG_ID || configId === THOUGHT_LEVEL_CONFIG_ID) {
      if (typeof params.value !== 'string' || ('type' in params && params.type === 'boolean')) {
        throw RequestError.invalidParams({}, `Expected string value for config option: ${configId}`)
      }
    } else {
      throw RequestError.invalidParams({}, `Unknown config option: ${configId}`)
    }

    const value = params.value

    // Restore + check + write + verify + publish run as one exclusive mutation.
    // Restoring first preserves resource-not-found precedence and prevents
    // concurrent mutations from interleaving; the close fence below keeps a
    // close/delete (admitted before or after) from restoring behind its back.
    if (this.closingSessions.has(params.sessionId) || this.deletingSessions.has(params.sessionId)) {
      throw RequestError.requestCancelled({}, `session closed while configuring: ${params.sessionId}`)
    }
    const closeAdmission = this.closeAdmissionGenerations.get(params.sessionId) ?? 0
    const configOptions = await this.runExclusiveConfigMutation(params.sessionId, async () => {
      const session = await this.restoreSessionAwaitingLoads(params.sessionId, { closeAdmission })
      // A close admitted while the restore was in flight must not have its
      // freshly restored child written to or published on.
      this.assertCloseAdmissionCurrent(params.sessionId, closeAdmission)
      if (configId === THOUGHT_LEVEL_CONFIG_ID && !isThinkingLevel(value as string)) {
        throw RequestError.invalidParams({}, `Unknown thinking level: ${value as string}`)
      }
      session.beginConfigurationMutation()
      let options: Awaited<ReturnType<typeof getSessionConfiguration>> | undefined
      let published = false
      try {
        const state =
          configId === MODEL_CONFIG_ID
            ? await applySessionModel(session.proc, value as string)
            : configId === THOUGHT_LEVEL_CONFIG_ID
              ? await applyThinkingLevel(session.proc, value as ThinkingLevel)
              : await applyAutoCompaction(session.proc, value as boolean)
        // Publish through the session queue: an event-driven sync may already
        // have a stale update in flight, and only shared ordering guarantees
        // this mutation's state is the last one on the wire.
        options = await emitConfigOptionsUpdate(
          session,
          session.sessionId,
          session.proc,
          { state },
          { includeBoolean: this.supportsBooleanConfigOptions }
        )
        session.seedSessionConfiguration(options)
        published = true
      } finally {
        const reconciled = await session.endConfigurationMutation({ seeded: published })
        if (published && reconciled) options = reconciled
      }
      return options!
    })
    return { configOptions }
  }
}

function readNearestPackageJson(metaUrl: string): {
  version?: string
} {
  try {
    let dir = dirname(fileURLToPath(metaUrl))

    for (let i = 0; i < 6; i++) {
      const p = join(dir, 'package.json')
      if (existsSync(p)) {
        const json = JSON.parse(readFileSync(p, 'utf-8')) as {
          version?: unknown
        } | null
        return {
          version: typeof json?.version === 'string' ? json.version : undefined
        }
      }
      dir = dirname(dir)
    }
  } catch {
    // ignore
  }
  return { version: '0.0.0' }
}
