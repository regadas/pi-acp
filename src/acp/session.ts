import type {
  AuthMethod,
  ContentBlock,
  PermissionOption,
  SessionConfigOption,
  ToolCallContent,
  ToolCallLocation,
  Usage
} from '@agentclientprotocol/sdk/unstable'
import type { AcpClient, AcpSessionNotification, AcpSessionUpdate } from './client.js'
import { fileSnapshot } from './file-snapshot.js'
import { isWireAbsolutePath } from './paths.js'
import { sessionSourceSeq } from './replay-entry-id.js'
import { createHash, randomUUID } from 'node:crypto'
import {
  PiRpcProcess,
  PiRpcRequestTimeoutError,
  PiRpcPromptDeferredError,
  type PiRpcEvent,
  type PiRpcTermination
} from '../pi-rpc/process.js'
import { ACP_LIFECYCLE_WIDGET, decodeLifecycleWidget, type PiAssistantMessageEvent } from '../pi-rpc/protocol.js'
import type { ClientSystemPrompt } from '../pi-rpc/client-system-prompt.js'
import type { ClientMcpServerSpec } from '../pi-rpc/client-mcp-servers.js'
import { maybeAuthRequiredError } from './auth-required.js'
import { terminationError, toRequestError } from './session-errors.js'
import {
  bashCommand,
  bashExitCode,
  bashOrderedContent,
  bashOutputDelta,
  bashOutputSnapshot,
  bashOutputUpdate,
  bashResultText,
  bashTerminalContent,
  bashTerminalExitMeta,
  bashTerminalInfoMeta,
  bashTerminalOutputMeta,
  encodeTerminalOutputBase64,
  isBashTool,
  type BashOutputSnapshot
} from './translate/bash.js'
import { translateCustomMessageContent, type TranslatedUserBlock } from './translate/pi-messages.js'
import { toolResultImageBlocks, toolResultToolCallContent } from './translate/pi-tools.js'
import { ACP_PLAN_TOOL_NAME, acpPlanUpdateFromDetails } from './translate/plans.js'
import {
  collectSubagentChildren,
  decodeSubagentSnapshotWidget,
  subagentAnnouncementMessage,
  subagentResultSessionId,
  subagentUnknownUpdate,
  subagentUpdateFor
} from './translate/subagents.js'
import { getSessionConfiguration, THOUGHT_LEVEL_CONFIG_ID } from './session-config.js'
import { decodeTitleWidget, TITLE_WIDGET } from './session-title.js'
import { isThinkingLevel } from './thinking-levels.js'
import {
  findUniqueLineNumber,
  getEditOldTexts,
  getToolPath,
  resolveValidToolPath,
  toToolCallLocations,
  toToolKind
} from './translate/tool-calls.js'
import {
  resultHasDetailsDiff,
  ToolCallStateTracker,
  type InitialToolCallParams,
  type ToolCallDeltaPatch
} from './translate/tool-call-state.js'
import {
  addUsage,
  combineOwnedTurnUsage,
  extractPiEventUsage,
  extractPiUsage,
  parseSessionStatsUsage
} from './translate/usage.js'
import {
  compactPlainTitle,
  extractCompactionSummary,
  formatManualCompactionLegacyText,
  sanitizeErrorDetail,
  sanitizeNoticeText,
  sanitizeNoticeTitle,
  splitNotifyText
} from './translate/notices.js'

export type StopReason = 'end_turn' | 'cancelled' | 'max_tokens'

export type TurnReleaseContext = {
  cancelled: boolean
  ownedUsage?: Usage
}

export type ExplicitTitleSnapshot = {
  generation: number
  previousUserNamed: boolean
  previousTitle: string | null
}

type CompactionCard = {
  id: string
  reason: string
  settled: boolean
  endingQueued: boolean
  terminalizedByTeardown: boolean
}

type PendingTurn = {
  owner: string
  requestOwner?: symbol
  backgroundActive: boolean
  // Owned-completion failure from the lifecycle extension; Pi still settles the run.
  completionFailure?: Error
  cancelled: boolean
  cancellationPending: boolean
  piSettled: boolean
  agentRunEverObserved: boolean
  resolve: (reason: StopReason) => void
  reject: (err: unknown) => void
  completionStarted: boolean
  // Transport and lifecycle ownership are separate: a written prompt can be
  // queued behind an unobserved autonomous run. Only the synchronous success
  // response boundary can move dispatched -> accepted, and queued prompts do
  // not own turn-bound events until their user message enters pi's run.
  promptDispatched: boolean
  promptAccepted: boolean
  piRunOwned: boolean
  promptQueued: boolean
  expectedPromptText: string
  matchingPromptMessagesToSkip: number
  completedAttemptUsage: Usage | null
  currentAttemptUsage: Usage | null
  usageDelivered: boolean
  beforeRelease?: (ctx: TurnReleaseContext) => Promise<void>
}

type QueuedPrompt = {
  kind: 'prompt'
  requestOwner?: symbol
  message: string
  images: unknown[]
  resolve: (reason: StopReason) => void
  reject: (err: unknown) => void
  beforeRelease?: (ctx: TurnReleaseContext) => Promise<void>
}

/** The adapter-handled slash command currently holding the session FIFO. */
type ActiveCommand = {
  cancelled: boolean
  requestOwner?: symbol
  /**
   * Absolute deadline for waiting out autonomous pi work before this command
   * may talk to pi. Set at its first park and preserved across re-parks, so
   * re-parking can never extend the bounded wait.
   */
  admissionDeadlineAt?: number
  /**
   * Set when the channel died (or was fault-quarantined) while this command
   * held the FIFO slot. Termination can land between any two of the command's
   * await boundaries, so the classification is recorded on the command itself
   * and rechecked after admission and before any result is published or
   * returned. Left unset for a client cancel or adapter-driven teardown, which
   * keep ACP cancellation semantics.
   */
  terminalFailure?: Error
}

/**
 * An adapter-handled slash command waiting for its place in the session FIFO.
 * `admit(false)` releases the caller without running it (cancel/shutdown);
 * `fail` propagates a hard failure of the work ahead of it.
 */
type QueuedCommand = {
  kind: 'command'
  command: ActiveCommand
  admit: (admitted: boolean) => void
  fail: (err: unknown) => void
}

/**
 * An adapter-handled command that holds (or has just claimed) the FIFO slot and
 * must wait for an autonomous pi run to settle before it may talk to pi.
 */
type DeferredCommandAdmission = {
  command: ActiveCommand
  admit: (admitted: boolean) => void
  fail: (err: unknown) => void
}

type QueuedWork = QueuedPrompt | QueuedCommand

/**
 * The running adapter command's live view of its own cancellation. Command
 * work must publish through {@link CommandContext.sendSessionUpdate} and
 * re-check {@link CommandContext.cancelled} after each async boundary, so a
 * cancellation-induced RPC rejection is never reported to the client as a
 * command failure (and a result computed before cancellation is not published
 * as a late success).
 */
export type CommandContext = {
  cancelled(): boolean
  sendSessionUpdate(params: Parameters<AcpClient['sessionUpdate']>[0]): Promise<void>
}

type PendingCustomMessage = {
  blocks: TranslatedUserBlock[]
  identity: string
  sequence: number
}

type PublishedCustomMessage = PendingCustomMessage & {
  deliveries: Promise<void>[]
  updates: AcpSessionUpdate[]
}

type PermissionResponse = Awaited<ReturnType<AcpClient['requestPermission']>>
type PiUiResponse = { id: string; value: string } | { id: string; confirmed: boolean } | { id: string; cancelled: true }
type PendingUiRequest = {
  id: string
  controller: AbortController
  toolCallId?: string
  timer?: ReturnType<typeof setTimeout>
}

const CONFIRM_PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
  { optionId: 'no', name: 'No', kind: 'reject_once' }
]
const PI_TURN_BOUND_EVENT_TYPES = new Set([
  'message_update',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  'auto_retry_start',
  'auto_retry_end',
  'summarization_retry_scheduled',
  'summarization_retry_attempt_start',
  'summarization_retry_finished',
  'compaction_start',
  'compaction_end'
])
// An observed out-of-band run should always emit agent_settled. Keep the wait
// finite for adapter commands that require exclusive access. Ordinary input
// uses withdrawable staged admission instead of a run-duration deadline.
const DEFERRED_ADMISSION_TIMEOUT_MS = 10 * 60_000
// Every generic-client flush resends the whole current (pi-capped) window, so
// in_progress updates coalesce until this much new output has arrived.
const GENERIC_BASH_COALESCE_BYTES = 64 * 1024

/**
 * Byte size the text occupies once JSON-escaped in the emitted payload:
 * backslashes and double quotes double, control chars expand to their escape
 * width. An approximation of the rendered payload, not exact parity — fence
 * overhead, surrogate escapes and image bytes are excluded.
 */
function escapedTextByteLength(text: string): number {
  let bytes = 0
  for (const char of text) {
    const code = char.charCodeAt(0)
    bytes +=
      code === 0x22 || code === 0x5c
        ? 2
        : code < 0x20
          ? code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d
            ? 2
            : 6
          : Buffer.byteLength(char)
  }
  return bytes
}
const EXTENSION_UI_RAW_INPUT_KEYS = ['title', 'message', 'options', 'placeholder', 'prefill'] as const
const CHOICE_OPTION_PREFIX = 'choice-'

/** Image payloads are megabyte base64 strings; identity keys their digest, not their bytes. */
function imageIdentity(data: string): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Stable counted identity for a custom message across live events and
 * persisted `custom_message` tree entries. Timestamps are deliberately
 * excluded: pi stamps live `CustomMessage`s with a numeric epoch but persists
 * an ISO string, so any timestamp-based identity would never reconcile.
 * Repeated identical messages stay distinguishable by count, not identity.
 */
function customMessageIdentity(message: unknown, blocks: TranslatedUserBlock[]): string {
  const record = message as { customType?: unknown; details?: unknown } | null | undefined

  let detailsIdentity: string
  try {
    detailsIdentity = JSON.stringify(record?.details ?? null)
  } catch {
    detailsIdentity = 'unserializable'
  }

  return JSON.stringify([
    typeof record?.customType === 'string' ? record.customType : null,
    blocks.map(block =>
      block.kind === 'text' ? ['text', block.text] : ['image', block.mimeType, imageIdentity(block.data)]
    ),
    detailsIdentity
  ])
}

let nextSessionSourceSeq = 0

export class PiAcpSession {
  readonly sourceSeq = ++nextSessionSourceSeq
  readonly sessionId: string
  readonly cwd: string
  /** Additional workspace roots the child pi was configured with. */
  readonly additionalDirectories: readonly string[]
  /** Request-scoped client system prompt the child pi was configured with. */
  readonly clientSystemPrompt?: ClientSystemPrompt
  /** Normalized client MCP server specs the child pi was configured with. */
  readonly clientMcpServers: readonly ClientMcpServerSpec[]

  private activeAdapterPromptTurns = 0
  private customMessageSequence = 0
  private readonly pendingCustomMessages: PendingCustomMessage[] = []
  private publishedCustomMessagesDuringLoad: PublishedCustomMessage[] | null = null
  private publishedTitle: string | null | undefined
  private sessionInfoSyncTail: Promise<void> = Promise.resolve()
  // Never let a generated title replace a name the user or pi already set.
  private sessionNameSeen = false
  private userNamedSession = false
  private explicitTitleGeneration = 0
  private explicitTitleValue: string | null = null
  private explicitTitleSyncDepth = 0
  private readonly suppressedGeneratedTitles = new Set<string>()
  private lastPublishedUsageUpdateKey: string | null = null
  private publishedConfigFingerprint: string | undefined
  private publishedThoughtLevel: string | undefined
  private publishedConfigOptions: SessionConfigOption[] = []
  private configurationSyncTail: Promise<void> = Promise.resolve()
  private configurationMutationDepth = 0
  private configurationEpoch = 0
  private deferredThinkingLevel: string | undefined
  private deferredConfigSync = false
  private inFlightConfigSyncs = 0
  private configurationMutationInterruptedSync = false
  private configurationMutationSeeded = false

  readonly proc: PiRpcProcess
  private readonly conn: AcpClient
  private readonly supportsElicitationForm: boolean
  private readonly pendingUiRequests = new Map<string, PendingUiRequest>()
  // Fabricated terminal references and terminal_* metadata are a negotiated
  // extension; never expose them to a client that did not opt in.
  private readonly supportsTerminalOutputMeta: boolean
  // ACP v2 native display-only terminals (`terminal_update` / `terminal_output_chunk`).
  private readonly supportsDisplayTerminals: boolean
  // The unstable `subagents` client capability gates every subagent_update /
  // session_message emission for pi-subagents child sessions.
  private readonly supportsSubagentUpdates: boolean
  // Negotiated v1 `clientCapabilities.plan` (baseline on v2).
  private readonly supportsPlanOperations: boolean
  // Plan ID currently occupying the legacy v1 singleton `plan` checklist slot.
  private activeLegacyPlanId: string | null = null
  private legacyPlanEpoch = 0
  // Negotiated v1 `clientCapabilities.session.compaction`, `.notices`, and `.configOptions.boolean`.
  private readonly supportsCompactionUpdates: boolean
  private readonly supportsNotices: boolean
  private readonly supportsBooleanConfigOptions: boolean
  private activeCompaction: CompactionCard | null = null
  private manualCompactionEpoch = 0
  private activeManualCompaction: {
    epoch: number
    customInstructions?: string
    presented: boolean
    card: CompactionCard | null
  } | null = null
  private suppressTrailingManualCompactionEnd = false
  // Auth methods the owning agent advertised at initialize; auth-required
  // errors raised from this session must advertise exactly these.
  private readonly authMethods: AuthMethod[]

  private cancelRequested = false

  private pendingTurn: PendingTurn | null = null
  // Adapter-handled command currently holding the FIFO. A prompt turn and a
  // command are mutually exclusive: both are admitted through the same queue.
  private activeCommand: ActiveCommand | null = null
  private readonly turnQueue: QueuedWork[] = []
  // Track tool call statuses and ensure they are monotonic (pending -> in_progress -> completed).
  // Some pi events can arrive out of order (e.g. late toolcall_* deltas after execution starts),
  // and clients may hide progress if we ever downgrade back to `pending`.
  private currentToolCalls = new Map<string, 'pending' | 'in_progress'>()
  private readonly toolCallStates = new ToolCallStateTracker()
  private readonly streamedToolCalls = new Map<number, { id: string; name: string | null; argumentsText: string }>()
  // Tool calls already reported as completed/failed in the current turn.
  private readonly settledToolCallIds = new Set<string>()

  // pi can emit multiple `turn_end` and `agent_end` events for a single user
  // prompt: `turn_end` closes one assistant/tool exchange, and `agent_end`
  // closes one low-level agent run, after which pi (>= 0.80.4) may continue
  // with automatic retries, compaction retries, and queued continuations.
  // Only `agent_settled` marks the fully settled prompt. This flag tracks
  // whether the current ACP turn claimed execution via its `agent_start` or,
  // for a queued follow-up inside an existing run, its user `message_start`.
  // Prompts handled without either boundary (e.g. extension commands or input
  // hooks) can then complete without hanging.
  private agentRunObserved = false

  // Stop-reason tracking for the current turn. `lastDoneReason` records the
  // most recent `message_end` stopReason ('length' maps to ACP max_tokens);
  // `turnFailure` records a run failure that must fail the ACP turn once pi
  // settles (agent_settled stays the sole settlement boundary).
  private lastDoneReason: string | null = null
  private turnFailure: Error | null = null

  // Set once when the pi child terminates; used to fail (or cancel) any
  // accepted turn deterministically instead of waiting for agent_settled.
  private procTermination: PiRpcTermination | null = null

  // pi can run autonomously with no ACP-owned turn (e.g. an extension calling
  // sendMessage with triggerTurn). `agent_start` with no owned ACP turn raises
  // this gate; only an unambiguous `agent_settled` clears it (a get_state
  // isStreaming=false snapshot is not authoritative: pi flips the flag before
  // emitting agent_settled). While raised, an admitted turn defers its raw
  // prompt dispatch instead of racing pi's busy check.
  private piBusyOutOfBand = false
  // Pi's low-level agent can restart inside one AgentSession run for retries,
  // compaction, or messages queued by agent_end hooks. A restart without one
  // of those observable precursors is an uncorrelatable nested top-level run;
  // fail closed rather than consuming its settlement as the current boundary.
  private lowLevelAgentEnded = false
  private piQueueHasMessages = false
  // Queue removal precedes awaited extension hooks and message_start. With no
  // queue-origin IDs, only settlement safely retires this steering evidence.
  private readonly steeringTextsInRun = new Set<string>()
  private continuationExpected = false
  private lifecycleAmbiguity: Error | null = null
  // Two independent things can be held back by the out-of-band gate: a prompt's
  // raw dispatch and an adapter command's admission. They are deliberately
  // separate state machines, so every settlement path (complete, fail, cancel,
  // shutdown, disposal, termination) must clear *both*.
  private deferredDispatch: { turn: PendingTurn; message: string; images: unknown[] } | null = null
  // Adapter command holding the FIFO slot while an out-of-band pi run settles.
  private deferredCommandAdmission: DeferredCommandAdmission | null = null
  private deferredCommandAdmissionTimer: NodeJS.Timeout | null = null
  private readonly deferredAdmissionTimeoutMs: number
  private readonly genericBashCoalesceBytes: number

  // For ACP diff support: capture file contents before edit/write mutations,
  // then emit ToolCallContent {type:"diff"}. Compatible structured edit/write
  // events may need to be implemented in pi in the future.
  private fileSnapshots = new Map<string, { path: string; oldText: string | null }>()
  private fileMutationToolCallIds = new Set<string>()
  private bashToolCallIds = new Set<string>()
  private subagentToolCallIds = new Set<string>()
  private planToolCallIds = new Set<string>()
  private bashOutputSnapshots = new Map<string, BashOutputSnapshot>()
  private v2TerminalCommands = new Map<string, string | undefined>()
  // Last emitted in_progress measure per generic bash tool call, with its kind:
  // native totalBytes and escape-aware raw-text bytes are never compared, so
  // a kind change always flushes.
  private genericBashEmittedMeasure = new Map<string, { native: boolean; bytes: number }>()
  // Latest content-bearing snapshot per generic bash tool call, retained
  // unrendered so a synthetic terminal failure can still show output that
  // coalescing suppressed without formatting every suppressed snapshot; an
  // empty update never erases the retained one.
  private genericBashSnapshots = new Map<string, unknown>()

  // pi-subagents children observed for the pending turn (id -> last emitted
  // running state). Nulled when the turn settles.
  private subagentChildren: Map<string, boolean> | null = null
  // Children that already received their one session_message this turn. It
  // survives disappearance (unlike the observable map) so a child that
  // reappears in a later snapshot is not messaged twice in the same turn.
  private readonly subagentMessaged = new Set<string>()
  // Child session ids announced via `subagent_update` on this session;
  // gates `ToolCallContent::Session` so unannounced ids are never referenced.
  private readonly announcedSubagentIds = new Set<string>()

  // Ensure `session/update` notifications are sent in order and can be awaited
  // before completing a `session/prompt` request.
  private lastEmit: Promise<void> = Promise.resolve()

  // Settlement trackers for every turn-based `session/prompt` (in-flight and
  // queued). Agent-level tracking also covers adapter-handled prompt paths.
  private readonly outstandingTurns = new Set<Promise<void>>()
  private closing = false
  private shutdownPromise: Promise<void> | null = null
  private readonly unsubscribe: () => void
  private disposed = false
  private disposalExpected = false

  constructor(opts: {
    sessionId: string
    cwd: string
    proc: PiRpcProcess
    conn: AcpClient
    supportsElicitationForm?: boolean
    supportsTerminalOutputMeta?: boolean
    supportsDisplayTerminals?: boolean
    supportsSubagentUpdates?: boolean
    supportsPlanOperations?: boolean
    supportsCompactionUpdates?: boolean
    supportsNotices?: boolean
    supportsBooleanConfigOptions?: boolean
    authMethods?: AuthMethod[]
    /** Additional validated workspace roots for this session's child. */
    additionalDirectories?: readonly string[]
    /** Request-scoped client system prompt for this session's child. */
    clientSystemPrompt?: ClientSystemPrompt
    /** Normalized client MCP server specs for this session's child. */
    clientMcpServers?: readonly ClientMcpServerSpec[]
    /** Test seam: maximum wait for an observed out-of-band run to settle. */
    deferredAdmissionTimeoutMs?: number
    /** Test seam: output growth (native totalBytes, else escape-aware raw-text bytes) before a coalesced generic in_progress bash update is re-sent. */
    genericBashCoalesceBytes?: number
  }) {
    this.sessionId = opts.sessionId
    this.cwd = opts.cwd
    this.additionalDirectories = opts.additionalDirectories ?? []
    this.clientSystemPrompt = opts.clientSystemPrompt
    this.clientMcpServers = opts.clientMcpServers ?? []
    this.proc = opts.proc
    this.conn = opts.conn
    this.supportsElicitationForm = opts.supportsElicitationForm ?? false
    this.supportsTerminalOutputMeta = opts.supportsTerminalOutputMeta ?? false
    this.supportsDisplayTerminals = opts.supportsDisplayTerminals ?? false
    this.supportsSubagentUpdates = opts.supportsSubagentUpdates ?? false
    this.supportsPlanOperations = opts.supportsPlanOperations ?? false
    this.supportsCompactionUpdates = opts.supportsCompactionUpdates ?? false
    this.supportsNotices = opts.supportsNotices ?? false
    this.supportsBooleanConfigOptions = opts.supportsBooleanConfigOptions ?? false
    this.authMethods = opts.authMethods ?? []
    this.deferredAdmissionTimeoutMs = opts.deferredAdmissionTimeoutMs ?? DEFERRED_ADMISSION_TIMEOUT_MS
    this.genericBashCoalesceBytes = opts.genericBashCoalesceBytes ?? GENERIC_BASH_COALESCE_BYTES

    this.unsubscribe = this.proc.onEvent(ev => this.handlePiEvent(ev))
    // Intentionally never unsubscribed: onTermination fires at most once and
    // is the only path that settles an accepted turn when the child dies
    // mid-run (including a teardown that races an in-flight prompt).
    this.proc.onTermination(termination => this.handleProcessTermination(termination))
    // Intentionally never unsubscribed either: it fires at most once and is
    // the only path that settles an accepted turn when a held tree-termination
    // barrier (a wrapper root that already exited, or an unconfirmed tree
    // kill) means `onTermination` can never arrive. Unexpected quarantines
    // only: an expected shutdown settles quietly through its own path.
    this.proc.onChannelUnusable(() => this.handleChannelUnusable())
  }

  private handleProcessTermination(termination: PiRpcTermination): void {
    this.procTermination = termination
    this.drainPendingUiRequests()
    // Captured before releasing a parked command: settling that admission can
    // hand the FIFO on, and only the turn installed at termination may be
    // failed with this termination error.
    const turn = this.pendingTurn
    this.terminalizeToolCalls()

    // Adapter-driven teardown (dispose/close) settles as a cancellation, not
    // as an internal error surfaced to the client. Fault quarantine explicitly
    // opts out so disposal cannot reclassify the fault as cancellation.
    // Classified before anything is settled below, because it decides how
    // queued work settles too.
    if (termination.expected || this.closing || this.disposalExpected) this.cancelRequested = true

    // One classification for every kind of work that can no longer finish:
    // the running command, queued requests, and a parked admission.
    const failure = this.terminalFailure(termination, this.activeCommand?.cancelled)

    // A command already past admission must be marked *before* any slot or
    // queue state is handed on: it may be sitting on an await inside its body
    // and must not resume into a successful publication or return.
    this.failActiveCommand(failure)

    const cancelledTeardown =
      termination.expected ||
      this.closing ||
      this.disposalExpected ||
      Boolean(turn && (this.cancelRequested || turn.cancelled)) ||
      this.isCommandCancelled(this.activeCommand)
    this.terminalizeCompaction(
      cancelledTeardown ? 'cancelled' : 'failed',
      cancelledTeardown ? undefined : terminationError(termination).message
    )

    // Nothing queued may start against a dead child: settle it *before* the
    // parked command's slot is handed on, since releasing that slot runs the
    // next queued prompt or (purely local) built-in.
    this.settleQueuedWorkForTermination(termination)

    // A command parked on an out-of-band run can never be admitted once the
    // child is gone: settle it locally instead of leaving it on its timeout.
    // It is waiting work like a queued request, so an unexpected exit rejects
    // it with the termination error rather than reporting a benign cancel.
    this.releaseDeferredCommandAdmission(failure)
    if (!turn || turn.completionStarted) return

    this.failTurn(turn, terminationError(termination))
  }

  /**
   * Dispose alone cannot settle accepted turns behind an unconfirmed tree barrier.
   * Use normal failure/queue machinery so cancellation still wins, without
   * synthesizing termination or releasing session-file ownership.
   */
  private handleChannelUnusable(): void {
    const turn = this.pendingTurn
    this.terminalizeCompaction('failed', 'pi process channel became unusable')
    this.dispose({ expected: false })
    if (turn && !turn.completionStarted) {
      this.failTurn(
        turn,
        new Error('pi process channel is unusable: its process tree could not be confirmed terminated')
      )
      return
    }

    // No live turn to fail (or it already settled): queued work can never run
    // against the unusable channel, so settle it through the same terminal
    // queue machinery the termination path uses.
    const queued = this.turnQueue.splice(0, this.turnQueue.length)
    if (queued.length) {
      void this.flushEmits().finally(() => this.settleTerminalQueue(queued, null))
    }
  }

  /**
   * Record on the command holding the FIFO slot that it can no longer produce a
   * result, because the channel died or was fault-quarantined under it.
   *
   * `failure` is null only for a client cancel or adapter-driven teardown,
   * which keep ACP cancellation semantics; otherwise the command must reject
   * rather than report a benign cancellation for work pi never completed.
   * `cancelled` is set either way, which is what stops every publication path
   * (including {@link CommandContext.sendSessionUpdate}).
   */
  private failActiveCommand(failure: Error | null): void {
    const command = this.activeCommand
    if (!command) return
    command.cancelled = true
    if (failure) command.terminalFailure ??= failure
  }

  /**
   * The error a command must reject with instead of reporting success, or null
   * when ACP cancellation semantics apply. Combines a failure recorded while it
   * waited with a live check, because termination can land between any two of
   * the command's await boundaries. The first non-null classification is
   * memoized so every later recheck rejects with the same error.
   */
  private commandTerminalFailure(command: ActiveCommand): Error | null {
    if (command.terminalFailure) return command.terminalFailure
    const failure = this.terminalFailure(this.procTermination, command.cancelled)
    if (failure) command.terminalFailure = failure
    return failure
  }

  /** Drain and settle every queued prompt/command once the child is gone. */
  private settleQueuedWorkForTermination(termination: PiRpcTermination): void {
    const queued = this.turnQueue.splice(0, this.turnQueue.length)
    if (!queued.length) return
    void this.flushEmits().finally(() => this.settleTerminalQueue(queued, termination))
  }

  /**
   * Settle queued work that can never run because the channel is closing or the
   * child is gone. A client cancel or adapter-driven teardown keeps ACP
   * cancellation semantics; an unexpected exit rejects with the termination
   * error instead, so a queued request never reports a benign outcome for work
   * pi never ran.
   */
  private settleTerminalQueue(queued: QueuedWork[], termination: PiRpcTermination | null): void {
    const failure = this.terminalFailure(termination)
    if (!failure) {
      this.settleCancelledQueue(queued)
      return
    }

    this.rejectQueued(queued, failure)
  }

  /**
   * The error every request still waiting on this child must reject with, or
   * null when ACP cancellation semantics apply instead (client cancel or
   * adapter-driven teardown). One classification for queued work and for a
   * command parked on the out-of-band admission gate.
   */
  private terminalFailure(termination: PiRpcTermination | null, cancelled = false): Error | null {
    if (cancelled || termination?.expected || this.closing || this.disposalExpected) return null
    if (termination) return this.toTurnFailure(terminationError(termination))

    // Fault quarantine (`dispose({ expected: false })`) kills the channel
    // synchronously, long before the child's termination event can arrive. Work
    // still waiting at that moment never ran and never will, so it must not
    // report a benign cancellation merely because `procTermination` is not
    // populated yet. An expected disposal (client cancel, adapter teardown)
    // keeps ACP cancellation semantics.
    if (this.disposed && !this.disposalExpected) {
      return this.toTurnFailure(
        new Error('pi process was shut down after an unrecoverable fault before this request could run.')
      )
    }

    return null
  }

  /** Map an internal failure onto the ACP error a turn-based request rejects with. */
  private toTurnFailure(err: unknown): Error {
    return maybeAuthRequiredError(err, this.authMethods) ?? toRequestError(err)
  }

  private backgroundCancellationOwner(): string | undefined {
    const turn = this.pendingTurn
    // A completing turn normally holds only the ACP flush barrier. Failed
    // cancellation transactions still retain their exact descendant scope.
    return turn?.piRunOwned && (!turn.completionStarted || turn.cancellationPending) ? turn.owner : undefined
  }

  dispose(options?: { expected?: boolean }): void {
    this.drainPendingUiRequests()
    this.announcedSubagentIds.clear()
    if (this.disposed) return
    this.disposed = true
    const procUnexpected = Boolean((this.proc as { isUnexpectedlyDisposed?: () => boolean }).isUnexpectedlyDisposed?.())
    this.disposalExpected = options?.expected ?? !procUnexpected
    // Classified after the disposal flags are set, so a fault quarantine
    // (`expected: false`, e.g. lifecycle ambiguity or a timed-out RPC) rejects
    // the work it kills instead of reporting a benign cancellation for a
    // request pi never ran. An expected disposal keeps cancellation semantics.
    const failure = this.terminalFailure(null, this.activeCommand?.cancelled)
    this.failActiveCommand(failure)
    // A held dispatch must never fire into a disposed channel.
    this.clearDeferredDispatch()
    this.releaseDeferredCommandAdmission(failure)
    try {
      this.unsubscribe()
    } finally {
      const backgroundOwner = this.backgroundCancellationOwner()
      this.proc.dispose({
        expected: this.disposalExpected,
        ...(backgroundOwner ? { backgroundOwner } : {})
      })
    }
  }

  beginAdapterPromptTurn(): () => Promise<void> {
    this.activeAdapterPromptTurns += 1
    this.sendPendingCustomMessages()

    let active = true
    return async () => {
      if (!active) return
      active = false

      // Close the scope synchronously before capturing the update chain so
      // later custom messages are deferred instead of escaping after response.
      this.activeAdapterPromptTurns -= 1
      await this.flushEmits()
    }
  }

  async publishUsageAndGet(opts?: { isStale?: () => boolean }): Promise<Usage | undefined> {
    if (this.isUnavailable()) return undefined
    let stats: unknown
    try {
      stats = await this.proc.getSessionStats()
    } catch {
      return undefined
    }
    const { usageUpdate, usage } = parseSessionStatsUsage(stats)
    if (usageUpdate) {
      await this.enqueueUpdate(
        usageUpdate.update,
        () => Boolean(opts?.isStale?.()) || this.lastPublishedUsageUpdateKey === usageUpdate.dedupKey,
        () => {
          this.lastPublishedUsageUpdateKey = usageUpdate.dedupKey
        }
      ).catch(() => {})
    }
    return usage
  }

  currentLegacyPlanEpoch(): number {
    return this.legacyPlanEpoch
  }

  seedActiveLegacyPlanId(planId: string | null, expectedEpoch: number): void {
    if (this.legacyPlanEpoch === expectedEpoch) {
      this.activeLegacyPlanId = planId
    }
  }

  currentCustomMessageSequence(): number {
    return this.customMessageSequence
  }

  capturePublishedCustomMessagesForLoad(): () => PublishedCustomMessage[] {
    const published: PublishedCustomMessage[] = []
    this.publishedCustomMessagesDuringLoad = published
    return () => {
      this.publishedCustomMessagesDuringLoad = null
      return published
    }
  }

  reconcileLoadedCustomMessages(
    messages: unknown[],
    throughSequence: number,
    publishedMessages: PublishedCustomMessage[]
  ): Map<number, { deliveries: Promise<void>[]; updates: AcpSessionUpdate[] }> {
    const publishedByIdentity = new Map<string, PublishedCustomMessage[]>()
    for (const message of publishedMessages) {
      if (message.sequence > throughSequence) continue
      const matching = publishedByIdentity.get(message.identity)
      if (matching) matching.push(message)
      else publishedByIdentity.set(message.identity, [message])
    }

    const skippedReplayMessages = new Map<number, { deliveries: Promise<void>[]; updates: AcpSessionUpdate[] }>()
    const replayedByIdentity = new Map<string, number>()
    for (const [index, message] of messages.entries()) {
      const record = message as { role?: unknown; display?: unknown; content?: unknown } | null | undefined
      if (record?.role !== 'custom' || record.display !== true) continue

      const blocks = translateCustomMessageContent(record.content)
      if (!blocks.length) continue

      const identity = customMessageIdentity(message, blocks)
      const published = publishedByIdentity.get(identity)?.shift()
      if (published) {
        skippedReplayMessages.set(index, { deliveries: published.deliveries, updates: published.updates })
      } else {
        replayedByIdentity.set(identity, (replayedByIdentity.get(identity) ?? 0) + 1)
      }
    }

    const reconciledSequences = new Set<number>()
    const reconcile = (pendingMessages: PendingCustomMessage[]) => {
      for (const message of pendingMessages) {
        const remaining = replayedByIdentity.get(message.identity) ?? 0
        if (remaining === 0) continue

        replayedByIdentity.set(message.identity, remaining - 1)
        reconciledSequences.add(message.sequence)
      }
    }

    // Only events observed up to the get_entries response boundary may be
    // reconciled. An identical event arriving after the boundary is a
    // genuinely new message (the snapshot cannot contain it), and counted
    // identity cannot tell it apart from an older snapshot occurrence, so it
    // must stay queued. Tradeoff: an event pi persisted just before the
    // boundary but delivered just after it is replayed once and shown once
    // more on the next prompt (rare duplicate) instead of ever being dropped.
    reconcile(this.pendingCustomMessages.filter(message => message.sequence <= throughSequence))

    const retained = this.pendingCustomMessages.filter(message => !reconciledSequences.has(message.sequence))
    this.pendingCustomMessages.splice(0, this.pendingCustomMessages.length, ...retained)
    return skippedReplayMessages
  }

  private sendPendingCustomMessages(): void {
    const messages = this.pendingCustomMessages.splice(0)
    for (const message of messages) {
      const { deliveries, updates } = this.emitCustomMessageBlocks(message.blocks)
      this.publishedCustomMessagesDuringLoad?.push({ ...message, deliveries, updates })
    }
  }

  private emitCustomMessageBlocks(blocks: TranslatedUserBlock[]): {
    deliveries: Promise<void>[]
    updates: AcpSessionUpdate[]
  } {
    const updates: AcpSessionUpdate[] = []
    const deliveries = blocks.map(block => {
      const update: AcpSessionUpdate = {
        sessionUpdate: 'agent_message_chunk',
        content: (block.kind === 'text'
          ? { type: 'text', text: block.text }
          : { type: 'image', data: block.data, mimeType: block.mimeType }) satisfies ContentBlock
      }
      updates.push(update)
      return this.enqueueUpdate(update)
    })
    return { deliveries, updates }
  }

  async prompt(
    message: string,
    images: unknown[] = [],
    beforeRelease?: (ctx: TurnReleaseContext) => Promise<void>,
    requestOwner?: symbol
  ): Promise<StopReason> {
    // Once shutdown starts, no new work may be admitted to this subprocess.
    if (this.isClosing()) return 'cancelled'

    const turnPromise = new Promise<StopReason>((resolve, reject) => {
      const queued: QueuedPrompt = { kind: 'prompt', message, images, resolve, reject, beforeRelease, requestOwner }

      if (this.isBusy() || this.turnQueue.length) {
        this.turnQueue.push(queued)
        this.emitQueuedNotice()
        return
      }

      this.startTurn(queued)
    })

    const tracked = turnPromise.then(
      () => undefined,
      () => undefined
    )
    this.outstandingTurns.add(tracked)
    void tracked.then(() => this.outstandingTurns.delete(tracked))

    return turnPromise
  }

  /**
   * Run adapter-handled slash command work inside the session FIFO: it waits
   * for an active prompt (or earlier command), keeps later prompts queued
   * while it runs, and `cancel()` settles it promptly. Resolves `null` when
   * the command was cancelled before or during execution.
   */
  async runCommand<T>(run: (ctx: CommandContext) => Promise<T>, requestOwner?: symbol): Promise<T | null> {
    // Defense in depth for the invariant `startNextQueuedWork` enforces for
    // queued work: no adapter command may run local-only work and report
    // success for a session whose child is gone or whose channel was
    // quarantined. An unexpected exit or fault rejects; client cancel and
    // adapter-driven teardown stay cancellations.
    const entryFailure = this.terminalFailure(this.procTermination)
    if (entryFailure) throw entryFailure
    if (this.procTermination || this.isClosing()) return null

    const command: ActiveCommand = { cancelled: false, requestOwner }
    if (!(await this.admitCommandForExecution(command))) {
      // The admission was released rather than rejected, but the channel may
      // still have died under it: reject instead of reporting a benign
      // cancellation for work pi never ran. The slot was already handed on by
      // whichever path released this admission.
      if (command.terminalFailure) throw command.terminalFailure
      return null
    }

    // Cancellation or termination can land between admission and this
    // resumption. Release the held FIFO slot without opening an adapter turn: a
    // command that never runs must not flush buffered custom messages.
    const admissionFailure = this.commandTerminalFailure(command)
    if (admissionFailure) {
      this.releaseCommandSlotFor(command)
      throw admissionFailure
    }
    if (command.cancelled || this.isClosing()) {
      this.releaseCommandSlotFor(command)
      return null
    }

    // A terminal failure is as final as a cancellation for publication: nothing
    // computed against a dead or quarantined channel may reach the client.
    const settled = () => command.cancelled || Boolean(this.commandTerminalFailure(command))
    const ctx: CommandContext = {
      cancelled: settled,
      sendSessionUpdate: params =>
        settled() ? Promise.resolve() : this.sendSessionUpdate(params, { isStale: settled })
    }

    const finishAdapterPromptTurn = this.beginAdapterPromptTurn()
    let outcome: { value: T } | null = null
    try {
      const value = await (async () => {
        try {
          return await run(ctx)
        } finally {
          // Completed pi work can persist model changes even when its adapter result is cancelled.
          await this.syncSessionConfiguration(undefined, undefined, () => this.isClosing()).catch(() => {})
        }
      })()
      // Termination can land while the body ran: its result was computed against
      // a child that is gone, so it must not be returned as a success.
      const failure = this.commandTerminalFailure(command)
      if (failure) throw failure
      if (!command.cancelled) outcome = { value }
    } catch (error) {
      // A cancelled command's RPC rejects because cancellation quarantined the
      // channel; report the cancellation rather than that induced failure. An
      // unexpected termination is a real failure and must still reject.
      const failure = this.commandTerminalFailure(command)
      if (failure) throw failure
      if (!command.cancelled) {
        // Command bodies (e.g. provider-backed /compact) hit the same credential
        // failures as prompt turns; classify before rethrowing. Errors keep their
        // identity so protocol-meaningful classes (RPC timeouts) survive.
        throw maybeAuthRequiredError(error, this.authMethods) ?? error
      }
    } finally {
      command.requestOwner = undefined
      await finishAdapterPromptTurn()
      this.releaseCommandSlot()
    }
    const postFlushFailure = this.commandTerminalFailure(command)
    if (postFlushFailure) throw postFlushFailure
    if (!outcome || command.cancelled) return null
    return outcome.value
  }

  private releaseCommandSlot(): void {
    this.activeCommand = null
    this.startNextQueuedWork()
  }

  /**
   * Admit an adapter command into the FIFO and keep it out of pi's way until the
   * out-of-band gate is genuinely clear at the moment its body starts.
   *
   * `agent_settled` admits a parked command synchronously, but pi's stdout
   * records are dispatched as one synchronous batch, so a later `agent_start`
   * in the same batch can re-raise the gate before this caller's microtask
   * runs. (A deferred prompt dispatch is immune because it is sent from inside
   * that same handler.) Recheck after every resumption and re-park -- keeping
   * the FIFO slot, so later prompts stay queued -- until the gate is clear.
   */
  private async admitCommandForExecution(command: ActiveCommand): Promise<boolean> {
    if (!(await this.admitCommand(command))) return false

    while (!command.cancelled && this.piBusyOutOfBand && !this.procTermination && !this.isClosing()) {
      const readmitted = await new Promise<boolean>((resolve, reject) => {
        this.admitClaimedCommand({ command, admit: resolve, fail: reject })
      })
      if (!readmitted) return false
    }

    return true
  }

  private admitCommand(command: ActiveCommand): Promise<boolean> {
    // Claim the FIFO slot synchronously so a prompt arriving before this
    // caller resumes cannot start ahead of the command.
    if (!this.isBusy() && !this.turnQueue.length) {
      this.activeCommand = command
      return new Promise<boolean>((resolve, reject) => {
        this.admitClaimedCommand({ command, admit: resolve, fail: reject })
      })
    }

    return new Promise<boolean>((resolve, reject) => {
      this.turnQueue.push({ kind: 'command', command, admit: resolve, fail: reject })
      this.emitQueuedNotice()
    })
  }

  /**
   * Release a command that already holds the FIFO slot. Adapter commands reach
   * pi through manual RPCs that pi will not abort, so one must never start
   * while an autonomous run owns the event stream: keep the claimed slot (so
   * later prompts stay queued) until that run reaches its authoritative
   * `agent_settled` boundary, and fail closed if it never arrives. A dead or
   * closing channel never defers -- the command's own RPC fails fast instead of
   * parking behind a run that can no longer settle.
   *
   * Every park of one command shares a single absolute deadline, so re-parking
   * after a same-batch gate re-raise cannot extend the bounded wait.
   */
  private admitClaimedCommand(entry: DeferredCommandAdmission): void {
    if (!this.piBusyOutOfBand || this.procTermination || this.isClosing()) {
      entry.admit(true)
      return
    }

    const command = entry.command
    command.admissionDeadlineAt ??= Date.now() + this.deferredAdmissionTimeoutMs
    const remainingMs = command.admissionDeadlineAt - Date.now()
    if (remainingMs <= 0) {
      this.failClaimedCommandAdmission(entry)
      return
    }

    this.deferredCommandAdmission = entry
    const timer = setTimeout(() => {
      if (this.deferredCommandAdmissionTimer === timer) this.deferredCommandAdmissionTimer = null
      if (this.deferredCommandAdmission !== entry) return

      // Detach before quarantining: disposal settles a parked admission as a
      // plain cancellation, which would mask this timeout.
      this.deferredCommandAdmission = null
      this.failClaimedCommandAdmission(entry)
    }, remainingMs)
    // Keep referenced: this timer is the fail-closed settlement path.
    this.deferredCommandAdmissionTimer = timer
  }

  /**
   * The out-of-band run never reached its settlement boundary within the
   * command's whole admission budget. The child lifecycle can no longer be
   * correlated safely, so quarantine it, hand the FIFO slot on, and reject.
   */
  private failClaimedCommandAdmission(entry: DeferredCommandAdmission): void {
    const error = new Error('Timed out waiting for out-of-band pi work to settle before running the command.')
    this.dispose({ expected: false })
    this.releaseCommandSlotFor(entry.command)
    entry.fail(error)
  }

  /**
   * Settle a parked command admission without running it (cancel, shutdown,
   * disposal, termination). It never reached pi, so it settles locally and
   * hands its FIFO slot to whatever is next. The command stays marked cancelled
   * either way so no later resumption can run its body.
   *
   * `failure` is set only when the child died unexpectedly or the channel was
   * fault-quarantined: that request never ran and must not report a benign
   * cancellation. Callers that pass it also record it via
   * {@link failActiveCommand}, which is what {@link runCommand} converts into a
   * rejection; rejecting the parked promise here simply keeps that failure on
   * the awaiting call's own boundary instead of relying on the recorded copy.
   */
  private releaseDeferredCommandAdmission(failure: Error | null = null): void {
    const entry = this.takeDeferredCommandAdmission()
    if (!entry) return
    entry.command.cancelled = true
    this.releaseCommandSlotFor(entry.command)
    if (failure) entry.fail(failure)
    else entry.admit(false)
  }

  private takeDeferredCommandAdmission(): DeferredCommandAdmission | null {
    const entry = this.deferredCommandAdmission
    this.deferredCommandAdmission = null
    if (this.deferredCommandAdmissionTimer) {
      clearTimeout(this.deferredCommandAdmissionTimer)
      this.deferredCommandAdmissionTimer = null
    }
    return entry
  }

  /**
   * Hand on the FIFO slot of a command that never entered `runCommand`'s body,
   * which is the only path that releases the slot itself.
   */
  private releaseCommandSlotFor(command: ActiveCommand): void {
    if (this.activeCommand !== command) return
    this.releaseCommandSlot()
  }

  private isBusy(): boolean {
    return Boolean(this.pendingTurn || this.activeCommand)
  }

  private emitNotice(opts: {
    severity: 'info' | 'warning' | 'error'
    title: string
    description?: string
    fallbackText: string
    preSanitized?: boolean
  }): void {
    if (!this.supportsNotices) {
      this.emit({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: opts.fallbackText }
      })
      return
    }
    const title = opts.preSanitized ? opts.title || 'Pi notice' : sanitizeNoticeTitle(opts.title, 'Pi notice')
    const description = opts.description
      ? opts.preSanitized
        ? opts.description
        : sanitizeNoticeText(opts.description, 400)
      : ''
    this.emit({
      sessionUpdate: 'notice',
      severity: opts.severity,
      title,
      ...(description ? { description } : {})
    })
  }

  private emitQueuedNotice(): void {
    this.emitNotice({
      severity: 'info',
      title: 'Message queued',
      description: `Position ${this.turnQueue.length} in queue.`,
      fallbackText: `Queued message (position ${this.turnQueue.length}).`
    })

    this.publishQueueState(true, this.turnQueue.length)
  }

  /** Publish queue depth via session info metadata; rendering is client-owned. */
  private publishQueueState(running: boolean, queueDepth: number): void {
    this.emit({
      sessionUpdate: 'session_info_update',
      _meta: { piAcp: { queueDepth, running } }
    })
  }

  /** Settle drained queue entries that never got to run. */
  private settleCancelledQueue(queued: QueuedWork[]): void {
    for (const entry of queued) {
      if (entry.kind === 'prompt') entry.resolve('cancelled')
      else entry.admit(false)
    }
  }

  /** Reject every drained entry: prompts reject, commands fail. */
  private rejectQueued(queued: QueuedWork[], error: unknown): void {
    for (const entry of queued) {
      if (entry.kind === 'prompt') entry.reject(error)
      else entry.fail(error)
    }
  }

  async cancel(requestOwner?: symbol): Promise<void> {
    if (requestOwner !== undefined) {
      const queuedIndex = this.turnQueue.findIndex(
        entry => (entry.kind === 'prompt' ? entry.requestOwner : entry.command.requestOwner) === requestOwner
      )
      if (queuedIndex >= 0) {
        const queued = this.turnQueue.splice(queuedIndex, 1)
        this.publishQueueState(this.isBusy(), this.turnQueue.length)
        await this.flushEmits()
        this.settleCancelledQueue(queued)
        return
      }
      if (
        this.activeCommand?.requestOwner !== requestOwner &&
        (this.pendingTurn?.requestOwner !== requestOwner || this.pendingTurn.completionStarted)
      ) {
        if (this.pendingTurn?.requestOwner === requestOwner && this.pendingTurn.completionStarted) {
          this.pendingTurn.cancelled = true
        }
        return
      }
    }

    this.drainPendingUiRequests()
    this.cancelRequested = true
    if (this.pendingTurn) this.pendingTurn.cancelled = true

    const queued = this.turnQueue.splice(0, this.turnQueue.length)
    if (queued.length) {
      this.emitNotice({
        severity: 'info',
        title: 'Cleared queued prompts',
        fallbackText: 'Cleared queued prompts.'
      })
      this.publishQueueState(this.isBusy(), 0)
    }

    const activeCommand = this.activeCommand
    if (activeCommand) {
      activeCommand.cancelled = true
      if (this.activeManualCompaction) this.terminalizeCompaction('cancelled')

      // A command still waiting for an autonomous run to settle never reached
      // pi: settle it locally instead of leaving it parked on its timeout.
      this.releaseDeferredCommandAdmission()

      // Fail closed. pi's `abort` stops an agent run; it does not cancel the
      // manual compaction/export RPC an adapter command is waiting on, so an
      // aborted command would keep the ACP request and the FIFO held for the
      // rest of its (multi-minute) request timeout. Quarantining the channel
      // rejects that pending request now: the command settles as cancelled,
      // the FIFO releases, and the agent evicts this unavailable session so a
      // later request restores it on a fresh subprocess.
      //
      // With no pi work in flight there is nothing to tear down, and an abort
      // would only interrupt unrelated autonomous pi work.
      if (this.proc.hasPendingRequests()) this.dispose()

      await this.flushEmits()
      this.settleCancelledQueue(queued)
      return
    }

    const activeTurn = this.pendingTurn
    if (activeTurn && !activeTurn.promptDispatched) {
      // Only admission bookkeeping may have reached pi, never the raw payload.
      // Invalidate locally; native withdrawal can wait behind settlement hooks
      // without making cancellation wait or aborting unrelated work.
      this.clearDeferredDispatch()
      try {
        await this.proc.withdrawPrompt(activeTurn.owner)
      } catch {
        this.dispose({ expected: false })
      }
      this.completeTurn(activeTurn)
      await this.flushEmits()
      this.settleCancelledQueue(queued)
      return
    }

    if (!activeTurn || activeTurn.completionStarted) {
      // There is no live ACP-owned turn to abort. In particular, a completing
      // turn remains installed only while updates flush; autonomous work that
      // starts in that window must not be interrupted by a late cancellation.
      if (queued.length) {
        await this.flushEmits()
        this.settleCancelledQueue(queued)
      }
      return
    }

    if (!activeTurn.piRunOwned) {
      // This prompt reached pi but does not own a pi run, so `abort` -- which
      // stops the *currently running* run -- cannot stop it. Two shapes reach
      // here, and quarantining the channel is the only way to guarantee neither
      // executes after the client cancelled it:
      //
      // - Not acknowledged yet: still in preflight (extension input hooks,
      //   overflow compaction), so no run exists for `abort` to stop. It can
      //   succeed while preflight continues and pi then starts this very prompt.
      // - Acknowledged but queued as a follow-up (`promptQueued`), or accepted
      //   while autonomous work held the stream: `abort` would stop that
      //   unrelated run while pi still delivers our queued message later, which
      //   then claims ownership at its `message_start` and streams cancelled
      //   work to the client.
      //
      // Ownership implies acceptance (`piRunOwned` is only ever set at the
      // acceptance boundary or a matching `message_start`), so an accepted,
      // owned run still takes the ordinary `abort` path below. The agent evicts
      // this unavailable session so the next request restores a fresh
      // subprocess.
      this.dispose()
      this.completeTurn(activeTurn)
      await this.flushEmits()
      this.settleCancelledQueue(queued)
      return
    }

    activeTurn.cancellationPending = true
    try {
      await this.proc.abort(activeTurn.owner)
      activeTurn.cancellationPending = false
      activeTurn.backgroundActive = false
      if (this.pendingTurn === activeTurn && activeTurn.piSettled) this.completeTurn(activeTurn)
    } catch (error) {
      if (!this.disposed)
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: `Cancellation failed: ${error instanceof Error ? error.message : String(error)}; detached work may still be running.`
          }
        })
      // If abort cannot be acknowledged, pi may still be generating output.
      // Quarantine and terminate the channel, then settle locally rather than
      // leaving session/prompt pending indefinitely.
      this.dispose()
      const turn = this.pendingTurn
      if (turn) this.completeTurn(turn)
    } finally {
      // A queued prompt response must not overtake the updates that explain
      // why the queue was cleared, even when abort itself fails.
      if (queued.length) {
        await this.flushEmits()
        this.settleCancelledQueue(queued)
      }
    }
  }

  /**
   * Cancel all in-flight and queued turn work and wait for it to settle with
   * `cancelled` after final updates flush. Agent-level lifecycle tracking waits
   * adapter-handled prompts after this turn shutdown and process disposal.
   */
  shutdown(): Promise<void> {
    if (!this.shutdownPromise) {
      // Close admission before runShutdown reaches its first async boundary.
      this.closing = true
      this.shutdownPromise = this.runShutdown()
    }
    return this.shutdownPromise
  }

  private async runShutdown(): Promise<void> {
    this.drainPendingUiRequests()
    this.cancelRequested = true
    if (this.pendingTurn) this.pendingTurn.cancelled = true

    // An adapter command settles as cancelled when disposal rejects its
    // pending RPC; marking it here keeps that invariant local to the session
    // instead of depending on agent-level cancellation tracking.
    if (this.activeCommand) this.activeCommand.cancelled = true
    this.terminalizeCompaction('cancelled')

    // Drop any held dispatch or parked command admission before the first
    // await so their admission timeouts cannot race shutdown settlement.
    const stagedTurn = this.pendingTurn && !this.pendingTurn.promptDispatched ? this.pendingTurn : null
    this.clearDeferredDispatch()
    if (stagedTurn) await this.proc.withdrawPrompt(stagedTurn.owner).catch(() => this.dispose({ expected: false }))
    this.releaseDeferredCommandAdmission()

    // Drain the queue synchronously so nothing already queued can start while
    // abort is in flight, but settle those requests only after final updates.
    const queued = this.turnQueue.splice(0, this.turnQueue.length)

    const backgroundOwner = this.backgroundCancellationOwner()
    if (this.pendingTurn && !this.pendingTurn.completionStarted) this.pendingTurn.cancellationPending = true
    try {
      if (!stagedTurn) await this.proc.abort(backgroundOwner)
    } catch (error) {
      // Shutdown still settles, but a lost Pi channel does not prove detached
      // descendants terminated. Publish the uncertainty before releasing ACP.
      if (backgroundOwner)
        this.emit({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `Cancellation failed: ${String(error)}; detached work may still be running.` }
        })
    }

    const turn = this.pendingTurn
    if (turn) this.completeTurn(turn)

    // completeTurn resolves the active request only after this update chain.
    // Resolve drained queue entries afterward, then it is safe to await the
    // complete outstanding-turn set without deadlocking on those entries.
    // An active adapter command is not awaited here: it settles when process
    // disposal rejects its pending RPC.
    await this.flushEmits()
    this.settleCancelledQueue(queued)

    await Promise.all([...this.outstandingTurns])
    await this.flushEmits()
  }

  private tagSourceSeq<T extends AcpSessionUpdate>(update: T): T {
    Object.defineProperty(update, sessionSourceSeq, {
      value: this.sourceSeq,
      enumerable: false,
      configurable: true
    })
    return update
  }

  /**
   * `isStale` is evaluated *inside* the ordered chain, not before enqueueing:
   * an update can wait here behind a slow client delivery, and a replacement
   * session registered under the same sessionId in that window has its own
   * chain, so a stale publication would otherwise land after the replacement's.
   * It is opt-in per call so ordinary updates -- including final ones during
   * teardown -- are never suppressed.
   */
  private enqueueUpdate(update: AcpSessionUpdate, isStale?: () => boolean, onDelivered?: () => void): Promise<void> {
    const delivery = this.lastEmit.then(async () => {
      if (isStale?.()) return
      if (
        (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') &&
        update.content.type === 'text' &&
        update.content.text.length === 0
      )
        return
      await this.conn.sessionUpdate({
        sessionId: this.sessionId,
        update: this.tagSourceSeq(update)
      })
      onDelivered?.()
    })

    this.lastEmit = delivery.catch(() => {
      // Ignore notification errors (client may have gone away). We still want
      // prompt completion and later notifications to proceed.
    })
    return delivery
  }

  private emit(update: AcpSessionUpdate): void {
    void this.enqueueUpdate(update)
  }

  sendSessionUpdate(params: AcpSessionNotification, opts?: { isStale?: () => boolean }): Promise<void> {
    if (params.sessionId !== this.sessionId) {
      return Promise.reject(new Error(`session update mismatch: ${params.sessionId}`))
    }
    return this.enqueueUpdate(params.update, opts?.isStale)
  }

  /**
   * Publish the session title through its serialized queue. Adapter commands
   * pass `isCancelled` because this operation can wait behind unrelated work:
   * the check is re-run inside the queued callback so a title cannot reach the
   * client after its command was cancelled.
   */
  syncSessionInfo(
    name: string | undefined,
    isCancelled?: () => boolean,
    opts?: { includeUpdatedAt?: boolean }
  ): Promise<void> {
    const title = name ?? null
    const includeUpdatedAt = opts?.includeUpdatedAt ?? true
    const operation = this.sessionInfoSyncTail.then(async () => {
      if (this.disposed || isCancelled?.()) return
      if (this.publishedTitle === title) return this.flushEmits()

      await this.enqueueUpdate(
        {
          sessionUpdate: 'session_info_update',
          title,
          ...(includeUpdatedAt ? { updatedAt: new Date().toISOString() } : {})
        },
        isCancelled
      )
      if (!isCancelled?.()) this.publishedTitle = title
    })
    this.sessionInfoSyncTail = operation.catch(() => {})
    return operation
  }

  /** An explicit user rename outranks any title this session derives later. Returns the previous state. */
  markUserSessionName(named = true): boolean {
    const previous = this.userNamedSession
    this.userNamedSession = named
    return previous
  }

  /** Seed an authoritative explicit ACP title on restore/attach before any generated title can fire. */
  seedExplicitTitle(title: string): void {
    this.explicitTitleGeneration += 1
    this.userNamedSession = true
    this.explicitTitleValue = title
  }

  /**
   * Synchronously claim an explicit rename generation before any async work.
   * Prevents generated titles and stale Pi echoes from overriding it.
   */
  beginExplicitTitle(title: string): ExplicitTitleSnapshot {
    const previousUserNamed = this.userNamedSession
    const previousTitle = this.explicitTitleValue
    this.explicitTitleGeneration += 1
    this.userNamedSession = true
    this.explicitTitleValue = title
    return { generation: this.explicitTitleGeneration, previousUserNamed, previousTitle }
  }

  /** Roll back an uncommitted rename only if no newer rename has landed since. */
  rollbackExplicitTitle(snapshot: ExplicitTitleSnapshot): void {
    if (this.explicitTitleGeneration !== snapshot.generation) return
    this.userNamedSession = snapshot.previousUserNamed
    this.explicitTitleValue = snapshot.previousTitle
  }

  isExplicitTitleCurrent(generation: number): boolean {
    return this.explicitTitleGeneration === generation
  }

  /**
   * Publish an already-committed ACP explicit title to the live client (without
   * bumping `updatedAt`) and mirror best-effort to the owned Pi process.
   */
  async applyCommittedExplicitTitle(title: string, isStale: () => boolean): Promise<void> {
    const snapshot = this.beginExplicitTitle(title)
    const stale = () => this.disposed || isStale() || !this.isExplicitTitleCurrent(snapshot.generation)
    this.explicitTitleSyncDepth += 1
    try {
      await this.syncSessionInfo(title, stale, { includeUpdatedAt: false }).catch(() => {})
      if (stale() || this.isUnavailable()) return
      try {
        await this.proc.setSessionName(title)
      } catch {
        // Mirror failure does not roll back the committed ACP overlay title.
      }
    } finally {
      this.explicitTitleSyncDepth = Math.max(0, this.explicitTitleSyncDepth - 1)
    }
  }

  /** Run a native explicit-title write while suppressing Pi's synchronous `session_info_changed` echo. */
  async withExplicitTitleSync<T>(run: () => Promise<T>): Promise<T> {
    this.explicitTitleSyncDepth += 1
    try {
      return await run()
    } finally {
      this.explicitTitleSyncDepth = Math.max(0, this.explicitTitleSyncDepth - 1)
    }
  }

  /** Best-effort mirror of a seeded explicit title on restore/attach, fenced against stale echoes. */
  async mirrorExplicitTitleToPi(title: string): Promise<void> {
    const gen = this.explicitTitleGeneration
    await this.withExplicitTitleSync(async () => {
      if (this.disposed || this.isUnavailable() || !this.isExplicitTitleCurrent(gen)) return
      try {
        await this.proc.setSessionName(title)
      } catch {
        // Best-effort mirror on attach; ACP explicit title fence remains active.
      }
    })
  }

  beginManualCompaction(customInstructions?: string): number {
    this.suppressTrailingManualCompactionEnd = false
    const epoch = ++this.manualCompactionEpoch
    this.activeManualCompaction = {
      epoch,
      customInstructions,
      presented: false,
      card: null
    }
    return epoch
  }

  private isCommandCancelled(command: ActiveCommand | null): boolean {
    return Boolean(command && command.cancelled && !this.commandTerminalFailure(command))
  }

  private newCompactionCard(reason: string): CompactionCard {
    return {
      id: `compaction-${randomUUID()}`,
      reason,
      settled: false,
      endingQueued: false,
      terminalizedByTeardown: false
    }
  }

  private enqueueCompactionTerminal(opts: {
    card: CompactionCard
    status: 'completed' | 'failed' | 'cancelled'
    error?: string
    fromTeardown?: boolean
    isCancelled?: () => boolean
    getFailureError?: () => string | undefined
  }): Promise<void> {
    opts.card.endingQueued = true
    if (opts.fromTeardown) opts.card.terminalizedByTeardown = true
    if (!this.supportsCompactionUpdates) {
      opts.card.settled = true
      if (!opts.fromTeardown && this.activeCompaction === opts.card) this.activeCompaction = null
      return Promise.resolve()
    }
    const delivery = this.lastEmit.then(async () => {
      if (opts.card.settled) return
      const cancelled = Boolean(opts.isCancelled?.())
      const failureError = !cancelled ? opts.getFailureError?.() : undefined
      const finalStatus = cancelled ? 'cancelled' : failureError ? 'failed' : opts.status
      const rawError = failureError ?? opts.error
      const sanitizedError = finalStatus === 'failed' && rawError ? sanitizeErrorDetail(rawError) : undefined
      opts.card.settled = true
      if (finalStatus === 'cancelled' || opts.fromTeardown || Boolean(failureError)) {
        opts.card.terminalizedByTeardown = true
      } else if (this.activeCompaction === opts.card) {
        this.activeCompaction = null
      }
      await this.conn.sessionUpdate({
        sessionId: this.sessionId,
        update: this.tagSourceSeq({
          sessionUpdate: 'compaction_update',
          compactionId: opts.card.id,
          status: finalStatus,
          ...(sanitizedError ? { error: sanitizedError } : {})
        })
      })
    })
    this.lastEmit = delivery.catch(() => {})
    return delivery
  }

  async finishManualCompaction(
    epoch: number,
    outcome: { ok: true; result: unknown } | { ok: false; error: unknown },
    ctx: CommandContext
  ): Promise<void> {
    const manual = this.activeManualCompaction
    if (!manual || manual.epoch !== epoch) return
    this.activeManualCompaction = null

    const commandAtFinish = this.activeCommand
    const isCancelled = () =>
      this.isClosing() || (commandAtFinish ? this.isCommandCancelled(commandAtFinish) : ctx.cancelled())
    const isFailedTerminal = () => Boolean(commandAtFinish && this.commandTerminalFailure(commandAtFinish))

    if (isCancelled()) {
      this.terminalizeCompaction('cancelled')
      return
    }
    if (isFailedTerminal()) {
      if (!outcome.ok) this.suppressTrailingManualCompactionEnd = true
      return
    }
    if (manual.presented) return

    const resolveManualCard = async (): Promise<CompactionCard | null> => {
      let card =
        manual.card ??
        (this.activeCompaction && !this.activeCompaction.settled && !this.activeCompaction.endingQueued
          ? this.activeCompaction
          : null)
      if (!card) {
        card = this.newCompactionCard('manual')
        this.activeCompaction = card
        await ctx.sendSessionUpdate({
          sessionId: this.sessionId,
          update: {
            sessionUpdate: 'compaction_update',
            compactionId: card.id,
            status: 'in_progress'
          }
        })
        if (isCancelled()) {
          this.terminalizeCompaction('cancelled')
          return null
        }
        if (isFailedTerminal()) return null
      }
      return card
    }

    if (!outcome.ok) {
      this.suppressTrailingManualCompactionEnd = true
      const msg = outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
      if (this.supportsCompactionUpdates) {
        const card = await resolveManualCard()
        if (!card) return
        await this.enqueueCompactionTerminal({
          card,
          status: 'failed',
          error: msg,
          isCancelled
        })
        return
      }
      this.terminalizeCompaction('failed', msg)
      return
    }

    this.suppressTrailingManualCompactionEnd = true
    if (this.supportsCompactionUpdates) {
      const card = await resolveManualCard()
      if (!card) return
      const summary = extractCompactionSummary(outcome.result)
      if (summary) {
        await ctx.sendSessionUpdate({
          sessionId: this.sessionId,
          update: {
            sessionUpdate: 'compaction_summary_chunk',
            compactionId: card.id,
            content: { type: 'text', text: summary }
          }
        })
        if (isCancelled()) {
          this.terminalizeCompaction('cancelled')
          return
        }
        if (isFailedTerminal()) return
      }
      await this.enqueueCompactionTerminal({
        card,
        status: 'completed',
        isCancelled,
        getFailureError: () => (commandAtFinish ? this.commandTerminalFailure(commandAtFinish)?.message : undefined)
      })
      return
    }

    this.activeCompaction = null
    await ctx.sendSessionUpdate({
      sessionId: this.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: formatManualCompactionLegacyText(manual.customInstructions, outcome.result)
        }
      }
    })
  }

  private handleCompactionStart(ev: PiRpcEvent): void {
    const reason = stringProp(ev, 'reason') ?? 'manual'
    this.suppressTrailingManualCompactionEnd = false

    if (
      this.supportsCompactionUpdates &&
      this.activeCompaction &&
      !this.activeCompaction.settled &&
      !this.activeCompaction.endingQueued
    ) {
      if (reason === 'overflow' && this.activeCompaction.reason === 'overflow') {
        return
      }
      this.terminalizeCompaction('cancelled')
    }

    const card = this.newCompactionCard(reason)
    this.activeCompaction = card
    if (this.activeManualCompaction && !this.activeManualCompaction.presented) {
      this.activeManualCompaction.card = card
    }

    if (this.supportsCompactionUpdates) {
      this.emit({
        sessionUpdate: 'compaction_update',
        compactionId: card.id,
        status: 'in_progress'
      })
      return
    }

    if (this.activeManualCompaction && !this.activeManualCompaction.presented) {
      // Legacy manual /compact renders one concise completion block rather than
      // duplicating progress + completion text.
      return
    }
    const label =
      reason === 'overflow'
        ? 'Context overflow; compacting to recover...'
        : reason === 'threshold'
          ? 'Context nearing limit; compacting...'
          : 'Compacting context...'
    this.emit({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: label } satisfies ContentBlock
    })
  }

  private handleCompactionEnd(ev: PiRpcEvent): void {
    const reason = stringProp(ev, 'reason') ?? this.activeCompaction?.reason ?? 'manual'
    if (this.suppressTrailingManualCompactionEnd && (reason === 'manual' || !ev.reason)) {
      this.suppressTrailingManualCompactionEnd = false
      if (this.activeCompaction?.settled || this.activeCompaction?.terminalizedByTeardown) {
        this.activeCompaction = null
      }
      return
    }
    if (this.activeCompaction?.settled === true || this.activeCompaction?.terminalizedByTeardown === true) {
      // Drop one late end belonging to an already-terminalized card (abort/exit),
      // then clear the spent entry so a later standalone compaction_end works.
      const matchesSettled = !ev.reason || ev.reason === this.activeCompaction.reason
      this.activeCompaction = null
      if (matchesSettled) return
    }

    const errorMessage = stringProp(ev, 'errorMessage')
    const aborted = (ev as { aborted?: unknown }).aborted === true
    const manual =
      this.activeManualCompaction && !this.activeManualCompaction.presented ? this.activeManualCompaction : null
    if (manual) manual.presented = true

    if (this.supportsCompactionUpdates) {
      let card =
        this.activeCompaction && !this.activeCompaction.settled && !this.activeCompaction.endingQueued
          ? this.activeCompaction
          : null
      if (!card) {
        card = this.newCompactionCard(reason)
        this.activeCompaction = card
      }
      const commandAtEvent = manual ? this.activeCommand : null
      if (commandAtEvent && this.commandTerminalFailure(commandAtEvent)) return
      const turnAtEvent = manual ? null : this.pendingTurn
      const isCancelled = () =>
        this.isClosing() || Boolean(turnAtEvent?.cancelled) || this.isCommandCancelled(commandAtEvent)
      const summary = !errorMessage && !aborted ? extractCompactionSummary(ev.result) : null
      if (summary) {
        void this.enqueueUpdate(
          {
            sessionUpdate: 'compaction_summary_chunk',
            compactionId: card.id,
            content: { type: 'text', text: summary }
          },
          () => isCancelled() || Boolean(commandAtEvent && this.commandTerminalFailure(commandAtEvent))
        )
      }
      const status = errorMessage ? 'failed' : aborted ? 'cancelled' : 'completed'
      void this.enqueueCompactionTerminal({
        card,
        status,
        error: errorMessage ?? undefined,
        isCancelled,
        getFailureError: () => (commandAtEvent ? this.commandTerminalFailure(commandAtEvent)?.message : undefined)
      })
      return
    }

    this.activeCompaction = null
    const text = errorMessage
      ? `Compaction failed: ${errorMessage}`
      : aborted
        ? 'Compaction aborted.'
        : manual
          ? formatManualCompactionLegacyText(manual.customInstructions, ev.result)
          : 'Compaction finished; context was summarized to continue the session.'
    this.emit({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text } satisfies ContentBlock
    })
  }

  private terminalizeCompaction(status: 'cancelled' | 'failed', error?: string): void {
    const card = this.activeCompaction
    if (!card || card.settled) return
    void this.enqueueCompactionTerminal({
      card,
      status,
      error,
      fromTeardown: true
    })
  }

  private titleSuperseded(): boolean {
    return this.disposed || this.userNamedSession || this.sessionNameSeen
  }

  /** Publish a title the extension generated, unless a name already outranks it. */
  private async applyGeneratedTitle(payload: { title: string; provisional: boolean } | null): Promise<void> {
    if (!payload || this.titleSuperseded()) return

    // Publish before persisting: a rename that lands during the pi write then
    // wins, and the recheck below keeps this title out of pi's session name.
    await this.syncSessionInfo(payload.title, () => this.titleSuperseded()).catch(() => {})

    // Only a settled title names the pi session: a provisional placeholder must
    // not permanently rename it (its echo would also outrank the real title).
    if (payload.provisional || this.titleSuperseded()) return

    // Publishing first means a rename this adapter already saw outranks the
    // write below. A rename that reaches pi inside that one write's round trip
    // cannot be withdrawn without a conditional write in pi's RPC, so the
    // adapter assumes one writer per session, as the reference agents do.
    this.suppressedGeneratedTitles.add(payload.title)
    try {
      await this.proc.setSessionName(payload.title)
    } catch {
      /* Older pi has no set_session_name; the ACP title still works without it. */
    }
  }

  // An ACP-driven publication is authoritative: bumping the epoch discards
  // every configuration probe requested or read before this state.
  // Intentionally leaves `deferredConfigSync` intact so any external turn or
  // command sync deferred during this mutation still reconciles afterwards.
  seedSessionConfiguration(configOptions: SessionConfigOption[]): void {
    this.configurationEpoch += 1
    this.configurationMutationSeeded = true
    this.applyPublishedConfiguration(configOptions)
  }

  private applyPublishedConfiguration(configOptions: SessionConfigOption[]): void {
    this.publishedConfigOptions = configOptions
    this.publishedConfigFingerprint = JSON.stringify(configOptions)
    const thoughtOption = configOptions.find(option => option.id === THOUGHT_LEVEL_CONFIG_ID)
    this.publishedThoughtLevel =
      thoughtOption && typeof thoughtOption.currentValue === 'string' ? thoughtOption.currentValue : undefined
  }

  // Pi echoes ACP thinking mutations as events; hold that echo until the
  // request's own configuration publication has seeded the de-duplication state.
  beginConfigurationMutation(): void {
    if (this.configurationMutationDepth === 0) {
      this.configurationMutationInterruptedSync = this.inFlightConfigSyncs > 0
      this.configurationMutationSeeded = false
    }
    this.configurationMutationDepth += 1
    this.configurationEpoch += 1
  }

  async endConfigurationMutation(opts?: { seeded?: boolean }): Promise<SessionConfigOption[] | undefined> {
    if (this.configurationMutationDepth === 0) return undefined
    this.configurationMutationDepth -= 1
    if (this.configurationMutationDepth > 0) return undefined

    const hadDeferredSync = this.deferredConfigSync
    const hadInterruptedSync = this.configurationMutationInterruptedSync
    const seeded = opts?.seeded ?? this.configurationMutationSeeded
    const level = this.deferredThinkingLevel
    this.deferredConfigSync = false
    this.configurationMutationInterruptedSync = false
    this.configurationMutationSeeded = false
    this.deferredThinkingLevel = undefined

    const needsFullSync = hadDeferredSync || (hadInterruptedSync && !seeded)
    if ((!needsFullSync && level === undefined) || this.isUnavailable()) return undefined

    // A failed mutation throws instead of returning configOptions; kick off
    // recovery without blocking the error behind an already-parked sync probe.
    if (!seeded) {
      void this.syncSessionConfiguration(undefined, needsFullSync ? undefined : level).catch(() => {})
      return undefined
    }

    try {
      return await this.syncSessionConfiguration(undefined, needsFullSync ? undefined : level)
    } catch {
      return undefined
    }
  }

  syncSessionConfiguration(
    pre?: { state?: unknown },
    expectedThoughtLevel?: string,
    isCancelled?: () => boolean
  ): Promise<SessionConfigOption[]> {
    if (this.configurationMutationDepth > 0) {
      this.deferredConfigSync = true
      return Promise.resolve(this.publishedConfigOptions)
    }
    // Captured at invocation rather than inside the queued callback: a probe
    // requested before an ACP mutation must be discarded even when it only
    // starts (and therefore reads pi) after that mutation bumped the epoch.
    // Publishing such an answer would resurrect the pre-mutation configuration.
    const epoch = this.configurationEpoch
    const isStale = () => this.isUnavailable() || this.configurationEpoch !== epoch || Boolean(isCancelled?.())
    this.inFlightConfigSyncs += 1
    const operation = this.configurationSyncTail.then(async () => {
      try {
        if (isStale()) return this.publishedConfigOptions
        if (
          expectedThoughtLevel !== undefined &&
          this.publishedThoughtLevel === expectedThoughtLevel &&
          this.publishedConfigFingerprint !== undefined
        ) {
          return this.publishedConfigOptions
        }

        const configOptions = await getSessionConfiguration(this.proc, pre, {
          includeBoolean: this.supportsBooleanConfigOptions
        })
        if (isStale()) return this.publishedConfigOptions
        const fingerprint = JSON.stringify(configOptions)

        if (this.publishedConfigFingerprint !== fingerprint) {
          await this.enqueueUpdate(
            {
              sessionUpdate: 'config_option_update',
              configOptions
            },
            isStale
          )
          if (isStale()) return this.publishedConfigOptions
          // A sync's own publication is not an ACP mutation: it must not
          // invalidate probes that were already requested by later pi events.
          this.applyPublishedConfiguration(configOptions)
        }

        return configOptions
      } finally {
        this.inFlightConfigSyncs -= 1
      }
    })

    this.configurationSyncTail = operation.then(
      () => undefined,
      () => undefined
    )
    return operation
  }

  private async flushEmits(): Promise<void> {
    await this.lastEmit
  }

  private emitToolCallInitial(params: InitialToolCallParams): void {
    this.emit(this.toolCallStates.begin(params))
  }

  private emitToolCallDelta(toolCallId: string, patch: ToolCallDeltaPatch): void {
    const update = this.toolCallStates.delta(toolCallId, patch)
    if (update) this.emit(update)
  }

  private emitBashToolCall(params: {
    sessionUpdate: 'tool_call' | 'tool_call_update'
    toolCallId: string
    toolName: string
    args: unknown
    status: 'pending' | 'in_progress'
    locations?: ToolCallLocation[]
    clearLocations?: boolean
  }): void {
    const firstTerminal = !this.bashToolCallIds.has(params.toolCallId)
    this.bashToolCallIds.add(params.toolCallId)
    const command = bashCommand(params.args)
    const title = command ?? params.toolName

    if (this.supportsDisplayTerminals) {
      if (firstTerminal) {
        this.v2TerminalCommands.set(params.toolCallId, command)
        this.emit({
          sessionUpdate: 'terminal_update',
          terminalId: params.toolCallId,
          ...(command ? { command } : {}),
          ...(isWireAbsolutePath(this.cwd) ? { cwd: this.cwd } : {})
        })
      } else if (command !== undefined && this.v2TerminalCommands.get(params.toolCallId) !== command) {
        this.v2TerminalCommands.set(params.toolCallId, command)
        this.emit({
          sessionUpdate: 'terminal_update',
          terminalId: params.toolCallId,
          command
        })
      }
      if (params.sessionUpdate === 'tool_call') {
        this.emitToolCallInitial({
          toolCallId: params.toolCallId,
          name: params.toolName,
          title,
          kind: 'execute',
          status: params.status,
          locations: params.locations,
          ...(firstTerminal ? { content: bashTerminalContent(params.toolCallId) } : {})
        })
        return
      }
      this.emitToolCallDelta(params.toolCallId, {
        title,
        kind: 'execute',
        status: params.status,
        locations: params.locations,
        clearLocations: params.clearLocations,
        ...(firstTerminal ? { content: bashTerminalContent(params.toolCallId) } : {})
      })
      return
    }

    const includeTerminal = firstTerminal && this.supportsTerminalOutputMeta
    if (params.sessionUpdate === 'tool_call') {
      this.emitToolCallInitial({
        toolCallId: params.toolCallId,
        name: params.toolName,
        title,
        kind: 'execute',
        status: params.status,
        locations: params.locations,
        ...(includeTerminal ? { content: bashTerminalContent(params.toolCallId) } : {}),
        ...(includeTerminal ? { _meta: bashTerminalInfoMeta(params.toolCallId, this.cwd) } : {})
      })
      return
    }
    this.emitToolCallDelta(params.toolCallId, {
      title,
      kind: 'execute',
      status: params.status,
      locations: params.locations,
      clearLocations: params.clearLocations,
      ...(includeTerminal ? { content: bashTerminalContent(params.toolCallId) } : {}),
      ...(includeTerminal ? { _meta: bashTerminalInfoMeta(params.toolCallId, this.cwd) } : {})
    })
  }

  /**
   * The in_progress generic-bash admission measure: the native cumulative
   * totalBytes when the snapshot reports it, otherwise the JSON-escaped byte
   * size of the raw result text. Pi caps snapshots at a rolling tail window,
   * so text size alone plateaus while output keeps growing. Both bases are an
   * approximation of the rendered payload (fence overhead, surrogate escapes
   * and image bytes are excluded), so the threshold is a spam-control
   * heuristic, not a byte-exact contract; image-bearing updates emit
   * immediately because their rendered size cannot be cheaply measured.
   * Everything is decided before any formatting, so a coalesced update is
   * never rendered; empty text-only updates emit nothing and never move the
   * measure. Returns the content to emit, or null when the update coalesces.
   */
  private coalescedGenericBashUpdate(
    toolCallId: string,
    result: unknown,
    rawText: string,
    imageBearing: boolean
  ): ToolCallContent[] | null {
    const coords = bashOutputSnapshot(result, rawText).coords
    const last = this.genericBashEmittedMeasure.get(toolCallId)
    let bytes: number
    if (coords !== undefined) {
      if (last?.native === true && !imageBearing && coords.totalBytes - last.bytes < this.genericBashCoalesceBytes) {
        return null
      }
      bytes = coords.totalBytes
    } else {
      bytes = escapedTextByteLength(rawText)
      if (!bytes && !imageBearing) return null
      if (last?.native === false && !imageBearing && bytes - last.bytes < this.genericBashCoalesceBytes) return null
    }
    const content = bashOrderedContent(result)
    if (!content.length) return null
    this.genericBashEmittedMeasure.set(toolCallId, { native: coords !== undefined, bytes })
    return content
  }

  private emitBashOutputUpdate(params: {
    toolCallId: string
    status: 'in_progress' | 'completed' | 'failed'
    result: unknown
    isError?: boolean
  }): void {
    if (this.supportsDisplayTerminals) {
      const previous = this.bashOutputSnapshots.get(params.toolCallId)
      const snapshot = bashOutputSnapshot(params.result)
      const step = bashOutputUpdate(previous, snapshot)
      this.bashOutputSnapshots.set(params.toolCallId, snapshot)

      const isTerminal = params.status === 'completed' || params.status === 'failed'
      const exitStatus = isTerminal ? { exitCode: bashExitCode(params.result, Boolean(params.isError)) } : undefined

      if (step.kind === 'replace') {
        this.emit({
          sessionUpdate: 'terminal_update',
          terminalId: params.toolCallId,
          output: { data: encodeTerminalOutputBase64(step.data) },
          ...(exitStatus ? { exitStatus } : {})
        })
      } else {
        if (step.data) {
          this.emit({
            sessionUpdate: 'terminal_output_chunk',
            terminalId: params.toolCallId,
            data: encodeTerminalOutputBase64(step.data)
          })
        }
        if (exitStatus) {
          this.emit({
            sessionUpdate: 'terminal_update',
            terminalId: params.toolCallId,
            exitStatus
          })
        }
      }

      const imageContent: ToolCallContent[] = toolResultImageBlocks(params.result).map(image => ({
        type: 'content',
        content: { type: 'image', data: image.data, mimeType: image.mimeType }
      }))

      this.emitToolCallDelta(params.toolCallId, {
        status: params.status,
        ...(imageContent.length ? { content: [...bashTerminalContent(params.toolCallId), ...imageContent] } : {})
      })
      return
    }

    if (!this.supportsTerminalOutputMeta) {
      // Generic clients get the full accumulated output as ordered standard
      // content — text fenced in place, images kept in source order — and
      // tool_call_update content replaces earlier content, so the snapshot
      // stays consistent while streaming. Terminal statuses always emit in
      // full; only in_progress flushes are coalesced.
      if (params.status === 'in_progress') {
        const rawText = bashResultText(params.result)
        // Image-bearing snapshots are content even with no text; the image
        // recognition is shared with the terminal path (toolResultImageBlocks).
        const imageBearing = toolResultImageBlocks(params.result).length > 0
        if (rawText || imageBearing) this.genericBashSnapshots.set(params.toolCallId, params.result)
        const content = this.coalescedGenericBashUpdate(params.toolCallId, params.result, rawText, imageBearing)
        if (content) {
          this.emitToolCallDelta(params.toolCallId, {
            status: params.status,
            content
          })
        }
        return
      }
      const content = bashOrderedContent(params.result)
      this.emitToolCallDelta(params.toolCallId, {
        status: params.status,
        ...(content.length ? { content } : {})
      })
      return
    }

    const previous = this.bashOutputSnapshots.get(params.toolCallId)
    const snapshot = bashOutputSnapshot(params.result)
    const delta = bashOutputDelta(previous, snapshot)
    this.bashOutputSnapshots.set(params.toolCallId, snapshot)

    // Binary image blocks cannot travel through text-only terminal output;
    // they are preserved as standard image content beside the terminal ref.
    const imageContent: ToolCallContent[] = toolResultImageBlocks(params.result).map(image => ({
      type: 'content',
      content: { type: 'image', data: image.data, mimeType: image.mimeType }
    }))

    const meta: Record<string, unknown> = {
      ...(delta ? bashTerminalOutputMeta(params.toolCallId, delta) : {}),
      ...(params.status === 'completed' || params.status === 'failed'
        ? bashTerminalExitMeta(params.toolCallId, bashExitCode(params.result, Boolean(params.isError)))
        : {})
    }
    this.emitToolCallDelta(params.toolCallId, {
      status: params.status,
      ...(imageContent.length ? { content: [...bashTerminalContent(params.toolCallId), ...imageContent] } : {}),
      ...(Object.keys(meta).length ? { _meta: meta } : {})
    })
  }

  /**
   * The non-bash tool-card emission shared by every event path (bash uses
   * {@link emitBashToolCall}): the first `tool_call` with name/title/kind for
   * a new card, or the `tool_call_update` that refreshes an existing one.
   * Unset fields are omitted so all paths produce one shape.
   */
  private emitToolCallStart(params: {
    existing: boolean
    toolCallId: string
    name: string | null | undefined
    toolName: string
    status: 'pending' | 'in_progress'
    locations?: ToolCallLocation[]
    clearLocations?: boolean
    rawInput?: unknown
  }): void {
    if (!params.existing) {
      this.emitToolCallInitial({
        toolCallId: params.toolCallId,
        name: params.name,
        title: params.toolName,
        kind: toToolKind(params.toolName),
        status: params.status,
        locations: params.locations,
        rawInput: params.rawInput
      })
      return
    }
    this.emitToolCallDelta(params.toolCallId, {
      status: params.status,
      locations: params.locations,
      clearLocations: params.clearLocations,
      rawInput: params.rawInput
    })
  }

  /**
   * Pi can report progress or completion for a tool whose start event was
   * never observed. ACP requires a `tool_call` before any update for that id,
   * so synthesize one from the reporting event. Returns false once the call
   * settled so a duplicate or late event cannot resurrect a finished card.
   */
  private ensureToolCallStarted(toolCallId: string, name: string | null, args: unknown): boolean {
    const toolName = name ?? 'tool'
    if (this.settledToolCallIds.has(toolCallId)) return false
    if (this.currentToolCalls.has(toolCallId)) {
      this.currentToolCalls.set(toolCallId, 'in_progress')
      if (isBashTool(toolName) && !this.bashToolCallIds.has(toolCallId)) {
        this.emitBashToolCall({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          toolName,
          args,
          status: 'in_progress',
          locations: toToolCallLocations(toolName, args, this.cwd)
        })
      }
      return true
    }

    this.currentToolCalls.set(toolCallId, 'in_progress')
    const locations = toToolCallLocations(toolName, args, this.cwd)

    if (isBashTool(toolName)) {
      this.emitBashToolCall({
        sessionUpdate: 'tool_call',
        toolCallId,
        toolName,
        args,
        status: 'in_progress',
        locations
      })
      return true
    }

    if (toolName === 'subagent') this.subagentToolCallIds.add(toolCallId)
    this.emitToolCallStart({
      existing: false,
      toolCallId,
      name,
      toolName,
      status: 'in_progress',
      locations,
      rawInput: args
    })
    return true
  }

  private cleanupToolCall(toolCallId: string): void {
    this.settledToolCallIds.add(toolCallId)
    for (const [index, call] of this.streamedToolCalls) {
      if (call.id === toolCallId) this.streamedToolCalls.delete(index)
    }
    this.currentToolCalls.delete(toolCallId)
    this.toolCallStates.delete(toolCallId)
    this.fileSnapshots.delete(toolCallId)
    this.fileMutationToolCallIds.delete(toolCallId)
    this.bashToolCallIds.delete(toolCallId)
    this.subagentToolCallIds.delete(toolCallId)
    this.planToolCallIds.delete(toolCallId)
    this.bashOutputSnapshots.delete(toolCallId)
    this.v2TerminalCommands.delete(toolCallId)
    this.genericBashEmittedMeasure.delete(toolCallId)
    this.genericBashSnapshots.delete(toolCallId)
  }

  private terminalizeToolCalls(): void {
    for (const toolCallId of this.currentToolCalls.keys()) {
      // A generic bash card keeps the latest known output — some of it may
      // only exist in a snapshot coalescing suppressed.
      const snapshot = this.genericBashSnapshots.get(toolCallId)
      const content = snapshot === undefined ? [] : bashOrderedContent(snapshot)
      const isBash = this.bashToolCallIds.has(toolCallId)
      if (isBash && this.supportsDisplayTerminals) {
        this.emit({
          sessionUpdate: 'terminal_update',
          terminalId: toolCallId,
          exitStatus: {}
        })
      }
      this.emitToolCallDelta(toolCallId, {
        status: 'failed',
        ...(content.length ? { content } : {}),
        ...(isBash && !this.supportsDisplayTerminals && this.supportsTerminalOutputMeta
          ? { _meta: bashTerminalExitMeta(toolCallId, 1) }
          : {})
      })
      this.cleanupToolCall(toolCallId)
    }
    this.toolCallStates.clear()
    this.streamedToolCalls.clear()
    this.fileSnapshots.clear()
    this.fileMutationToolCallIds.clear()
    this.bashToolCallIds.clear()
    this.subagentToolCallIds.clear()
    this.planToolCallIds.clear()
    this.bashOutputSnapshots.clear()
    this.v2TerminalCommands.clear()
    this.genericBashEmittedMeasure.clear()
    this.genericBashSnapshots.clear()
  }

  private startTurn(t: QueuedPrompt): void {
    if (!this.piBusyOutOfBand) this.settledToolCallIds.clear()
    this.cancelRequested = false
    this.agentRunObserved = false
    this.lastDoneReason = null
    this.turnFailure = null

    const turn: PendingTurn = {
      owner: crypto.randomUUID(),
      requestOwner: t.requestOwner,
      backgroundActive: false,
      cancelled: false,
      cancellationPending: false,
      piSettled: false,
      agentRunEverObserved: false,
      resolve: t.resolve,
      reject: t.reject,
      completionStarted: false,
      promptDispatched: false,
      promptAccepted: false,
      piRunOwned: false,
      promptQueued: false,
      expectedPromptText: t.message,
      matchingPromptMessagesToSkip: 0,
      completedAttemptUsage: null,
      currentAttemptUsage: null,
      usageDelivered: false,
      beforeRelease: t.beforeRelease
    }
    this.pendingTurn = turn

    // Custom messages can arrive while pi is idle. Flush them now on the
    // normal idle path. If an out-of-band run owns the Pi event stream, keep
    // them buffered until dispatch so its content does not leak into this turn.
    if (!this.piBusyOutOfBand) this.sendPendingCustomMessages()

    this.publishQueueState(true, this.turnQueue.length)

    // Kick off pi. The RPC `prompt` response only means the prompt was
    // accepted, queued, or handled — execution events continue streaming
    // asynchronously — so turn completion is driven by pi lifecycle events:
    // - `agent_settled` marks the fully settled prompt (after automatic
    //   retries, compaction retries, and queued continuations) and completes
    //   the turn (see handlePiEvent).
    // - An accepted prompt that never starts an agent run (e.g. handled
    //   immediately by an extension command or input hook) emits no agent
    //   events at all; handlePromptAccepted detects that and completes the
    //   turn so the ACP request does not hang.
    // While pi is observably busy with an out-of-band run, the raw prompt is
    // held (the ACP turn stays admitted) and dispatched only after that run's
    // authoritative settlement. The bridge acknowledges withdrawable input
    // without imposing a runtime deadline on healthy autonomous work.
    this.dispatchOrDefer(turn, t.message, t.images)
  }

  private dispatchOrDefer(turn: PendingTurn, message: string, images: unknown[]): void {
    if (this.pendingTurn !== turn || turn.completionStarted) return

    // A dead channel never defers: dispatching fails fast through the normal
    // prompt rejection path instead of parking the turn behind a run that can
    // no longer settle.
    if (this.piBusyOutOfBand && !this.procTermination) {
      this.deferPrompt(turn, message, images)
      return
    }

    this.dispatchPrompt(turn, message, images)
  }

  private deferPrompt(turn: PendingTurn, message: string, images: unknown[]): void {
    if (this.pendingTurn !== turn || turn.completionStarted) return
    turn.promptDispatched = false
    // A busy rejection never accepted this attempt. Queue updates in its
    // preflight window described foreign input, not the payload being re-staged.
    turn.promptAccepted = false
    turn.promptQueued = false
    turn.expectedPromptText = message
    turn.matchingPromptMessagesToSkip = 0
    this.deferredDispatch = { turn, message, images }
    this.emit({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: 'Input queued locally while Pi finishes its current model run; native admission may still be pending and autonomous progress remains visible.'
      }
    })
    void this.proc.stagePrompt(turn.owner).catch(error => {
      if (this.pendingTurn !== turn || turn.completionStarted) return
      if (error instanceof PiRpcRequestTimeoutError) this.dispose({ expected: false })
      this.failTurn(turn, error)
    })
  }

  private dispatchPrompt(turn: PendingTurn, message: string, images: unknown[]): void {
    if (this.pendingTurn !== turn || turn.completionStarted || this.isClosing()) return

    this.clearDeferredDispatch()

    // Custom messages that arrived during deferral were buffered because the
    // Pi run was not owned by this ACP turn. Flush them now, still inside the
    // open request and before its raw prompt is written.
    this.sendPendingCustomMessages()

    // Foreign run events observed while this turn was deferred can overwrite
    // the turn-scoped observation/result state that startTurn reset (a
    // foreign `done: 'length'` would map to max_tokens; a foreign provisional
    // retry failure would fail this turn at its own settlement). Re-reset
    // that state synchronously at dispatch so only events from this point on
    // shape the result. `cancelRequested` is intentionally preserved: a
    // client cancel issued while deferred must still resolve `cancelled`.
    this.agentRunObserved = false
    this.lastDoneReason = null
    this.turnFailure = null

    // Mark only the transport write here. A foreign agent_start may already be
    // buffered ahead of pi's response, so raw dispatch cannot establish event
    // ownership. PiRpcProcess invokes this callback synchronously on the
    // successful response record, before later records in the same chunk.
    const markDispatched = () => {
      turn.promptDispatched = true
    }
    const markAccepted = () => {
      if (this.pendingTurn !== turn || turn.completionStarted || turn.promptAccepted || !turn.promptDispatched) return
      turn.promptAccepted = true
      // With no observed run and no pre-response follow-up queue update, pi
      // took its idle path. It writes success immediately before starting
      // this prompt without yielding, so ownership is safe at this boundary.
      if (!this.piBusyOutOfBand && !turn.promptQueued && !this.lifecycleAmbiguity) {
        turn.piRunOwned = true
        this.sendPendingCustomMessages()
      }
    }
    this.proc
      .prompt(message, images, markAccepted, turn.owner, markDispatched)
      .then(() => {
        if (this.pendingTurn !== turn || turn.completionStarted || !turn.promptDispatched) return
        // Doubles that signal raw dispatch but omit synchronous acceptance
        // can establish acceptance when their prompt() promise resolves.
        markAccepted()
        this.handlePromptAccepted(turn)
      })
      .catch(err => {
        if (err instanceof PiRpcPromptDeferredError) {
          this.deferPrompt(turn, message, images)
          return
        }
        if (err instanceof PiRpcRequestTimeoutError && err.command === 'prompt') {
          // PiRpcProcess already quarantined the channel. Unsubscribe session
          // event handling immediately and mark this session unavailable so a
          // later request restores a fresh subprocess instead of reusing it.
          this.dispose({ expected: false })
        }
        this.failTurn(turn, err)
      })
  }

  /**
   * Drop the held dispatch payload. `deferredDispatch`
   * always refers to the current pending turn, so every settlement path
   * (complete, fail, cancel, shutdown, disposal, process termination) clears
   * it unconditionally; token checks prevent late readiness from sending it.
   */
  private clearDeferredDispatch(): void {
    this.deferredDispatch = null
  }

  /**
   * Called when pi's `prompt` RPC request settles successfully. That response
   * is an acceptance response, not an execution result: if an agent run was
   * (or is being) started, keep the ACP turn open until `agent_settled`.
   * Otherwise the prompt was handled without an agent run and no further
   * lifecycle events will arrive, so probe pi's state and complete the turn
   * instead of hanging forever.
   */
  private handlePromptAccepted(turn: PendingTurn): void {
    if (
      this.pendingTurn !== turn ||
      turn.completionStarted ||
      !turn.promptAccepted ||
      turn.agentRunEverObserved ||
      turn.backgroundActive
    )
      return

    void this.proc.getState().then(
      state => {
        if (this.pendingTurn !== turn || turn.completionStarted || turn.agentRunEverObserved || turn.backgroundActive)
          return
        const isStreaming = Boolean((state as { isStreaming?: unknown } | null | undefined)?.isStreaming)
        // pi sets `isStreaming` synchronously before its agent run starts and
        // writes RPC output in order: when a run is active, its `agent_start`
        // line precedes this get_state response, so agentRunEverObserved would
        // already be true. isStreaming=false with no observed run means the
        // prompt was handled without an agent run.
        if (!isStreaming) this.completeTurn(turn)
      },
      err => {
        // Without a successful idle-state probe, pi may still start the accepted
        // prompt later. Quarantine it before settlement so no late output can
        // escape into a closed or replacement ACP turn.
        if (this.pendingTurn !== turn || turn.completionStarted || turn.agentRunEverObserved || turn.backgroundActive)
          return
        const failure = this.procTermination ? terminationError(this.procTermination) : err
        this.dispose({ expected: false })
        this.failTurn(turn, failure)
      }
    )
  }

  /**
   * Resolve the ACP `session/prompt` at a safe boundary: claim the pending
   * turn synchronously (making completion idempotent across the
   * `agent_settled` and no-agent-run paths), flush every queued
   * `session/update` so turn-bound notifications are delivered in-turn,
   * resolve, and only then start the next queued adapter prompt.
   */
  private deliverTurnUsageOnce(turn: PendingTurn, cancelled: boolean): Promise<void> {
    if (turn.usageDelivered || !turn.promptDispatched || !turn.beforeRelease) return Promise.resolve()
    turn.usageDelivered = true
    const ownedUsage = combineOwnedTurnUsage(turn.completedAttemptUsage, turn.currentAttemptUsage)
    return turn.beforeRelease({ cancelled, ownedUsage }).catch(() => {
      // Usage capture/publication is best-effort and must not strand the FIFO.
    })
  }

  private completeTurn(turn: PendingTurn): void {
    if (this.pendingTurn !== turn || turn.completionStarted) return
    turn.completionStarted = true
    if (turn.piRunOwned || !this.piBusyOutOfBand) {
      this.terminalizeToolCalls()
      this.terminalizeCompaction(this.cancelRequested || turn.cancelled ? 'cancelled' : 'failed')
    }
    this.clearDeferredDispatch()
    this.settleSubagentChildren()
    const reason: StopReason =
      this.cancelRequested || turn.cancelled
        ? 'cancelled'
        : this.lastDoneReason === 'length'
          ? 'max_tokens'
          : 'end_turn'

    void (async () => {
      try {
        if (turn.promptDispatched) {
          // Cancelling a live owned run does not undo its settlement hooks' model changes.
          await this.syncSessionConfiguration(undefined, undefined, () => this.isClosing()).catch(() => {})
        }
        await this.flushEmits()
        const finalCancelled = reason === 'cancelled' || this.cancelRequested || turn.cancelled
        await this.deliverTurnUsageOnce(turn, finalCancelled)
      } catch {
        // Usage capture/publication is best-effort and must not strand the FIFO.
      } finally {
        // Keep the completing turn installed until its updates and usage have
        // flushed. New prompts must remain queued behind it.
        this.pendingTurn = null
        turn.resolve(reason)
        this.startNextQueuedWork()
      }
    })()
  }

  private failTurn(turn: PendingTurn, err: unknown, piSettled = false): void {
    if (this.pendingTurn !== turn || turn.completionStarted) return
    turn.completionStarted = true
    if (turn.piRunOwned || !this.piBusyOutOfBand) {
      this.terminalizeToolCalls()
      this.terminalizeCompaction(
        this.cancelRequested ? 'cancelled' : 'failed',
        this.cancelRequested ? undefined : err instanceof Error ? err.message : String(err)
      )
    }
    this.clearDeferredDispatch()
    this.settleSubagentChildren()

    // Keep the failed turn installed while its existing updates flush so any
    // concurrent prompts queue rather than leapfrog it. Once that first flush
    // completes, JS run-to-completion makes the queue drain + pendingTurn clear
    // atomic with respect to new prompt requests.
    const reconcile = piSettled
      ? this.syncSessionConfiguration(undefined, undefined, () => this.isClosing()).catch(() => {})
      : Promise.resolve()
    void reconcile
      .then(() => this.flushEmits())
      .finally(() => {
        const cancelled = this.cancelRequested
        void this.deliverTurnUsageOnce(turn, true).finally(() => {
          const queued = this.turnQueue.splice(0, this.turnQueue.length)
          this.pendingTurn = null

          // Queue notifications may have been appended while the first flush was
          // blocked. Capture and flush them after closing the queue, before settling
          // either the failed request or any drained queued requests.
          void this.flushEmits().finally(() => {
            if (cancelled) {
              // ACP cancellation semantics dominate all underlying failures,
              // including auth-looking stderr from a process being torn down.
              turn.resolve('cancelled')
              this.settleCancelledQueue(queued)
            } else {
              // Non-auth, non-cancel failures must reject the ACP request rather
              // than masquerade as a successful end_turn.
              const failure = this.toTurnFailure(err)
              turn.reject(failure)
              this.rejectQueued(queued, failure)
            }

            // Do not auto-run drained prompts: pi may be unhealthy. A genuinely
            // new prompt can start after the atomic queue close above; in that case
            // its own running metadata is authoritative and must not be overwritten.
            if (!this.isBusy()) this.publishQueueState(false, 0)
          })
        })
      })
  }

  isUnavailable(): boolean {
    return (
      this.disposed ||
      this.procTermination !== null ||
      Boolean((this.proc as { isDisposed?: () => boolean }).isDisposed?.())
    )
  }

  private isClosing(): boolean {
    return this.closing || this.disposed
  }

  /**
   * Hand the FIFO to the next queued prompt or command, or publish the
   * terminal idle queue metadata when nothing is left to run -- including on
   * the closing/quarantined path. Settled work always publishes it: an
   * admitted command already published `running: true` via
   * {@link emitQueuedNotice}, so staying silent here would leave that as the
   * client's last snapshot.
   */
  private startNextQueuedWork(): void {
    if (this.isBusy()) return

    // A terminated child is just as terminal as a closing session: no queued
    // prompt may be dispatched into a dead channel, and no adapter command may
    // run local-only work and report success for a session that is gone.
    const termination = this.procTermination
    if (this.isClosing() || termination) {
      const queued = this.turnQueue.splice(0, this.turnQueue.length)
      // Cancel-quarantine and shutdown settle here too. Publish the terminal
      // snapshot before the drained requests resolve so a client's last queue
      // metadata is never a stale `running: true`.
      this.publishQueueState(false, 0)
      if (queued.length) {
        void this.flushEmits().finally(() => this.settleTerminalQueue(queued, termination))
      }
      return
    }

    const next = this.turnQueue.shift()
    if (!next) {
      this.publishQueueState(false, 0)
      return
    }

    if (next.kind === 'command') {
      // Claim the slot synchronously: the awaiting caller only resumes in a
      // later microtask and must not race a prompt arriving before then.
      this.activeCommand = next.command
      this.admitClaimedCommand(next)
      return
    }

    // The queued turn's own `session/prompt` request is still in flight, so
    // this chunk is delivered in-turn for that prompt.
    this.emit({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `Starting queued message. (${this.turnQueue.length} remaining)` }
    })
    this.startTurn(next)
  }

  /**
   * Whether `turn` owns pi's current run, i.e. whether turn-bound events,
   * custom messages, and extension UI requests belong to that ACP prompt.
   *
   * A dispatched-but-not-yet-accepted prompt owns the run only while pi is not
   * observably busy with autonomous work. Once accepted, `piRunOwned` is the
   * only proof: an accepted prompt queued as a follow-up (`promptQueued`) does
   * not own pi's run until its own user message enters it.
   */
  private turnOwnsPiRun(turn: PendingTurn | null): boolean {
    return Boolean(
      turn &&
      !turn.completionStarted &&
      !this.lifecycleAmbiguity &&
      (turn.piRunOwned || (turn.promptDispatched && !turn.promptAccepted && !this.piBusyOutOfBand))
    )
  }

  private handlePiEvent(ev: PiRpcEvent) {
    const type = ev.type
    const turn = this.pendingTurn

    // A streaming prompt queues its expanded text before pi writes the prompt
    // success response. Preserve that text as the only available correlation
    // boundary for the follow-up's later user message.
    if (type === 'queue_update') {
      const steering = Array.isArray(ev.steering) ? ev.steering : []
      const followUp = Array.isArray(ev.followUp) ? ev.followUp : []
      this.piQueueHasMessages = steering.length > 0 || followUp.length > 0
      for (const text of steering) {
        if (typeof text === 'string') this.steeringTextsInRun.add(text)
      }

      if (turn?.promptDispatched && !turn.promptAccepted && !turn.completionStarted) {
        const queuedText = followUp.at(-1)
        if (typeof queuedText === 'string') {
          turn.promptQueued = true
          turn.expectedPromptText = queuedText
          // Pi removes equal queue strings with indexOf. Existing identical
          // follow-ups ahead of ours must remain foreign until their FIFO
          // message_start records have been skipped.
          turn.matchingPromptMessagesToSkip = followUp.slice(0, -1).filter(item => item === queuedText).length
        }
      }
      if (
        turn?.promptQueued &&
        !turn.piRunOwned &&
        !turn.completionStarted &&
        this.steeringTextsInRun.has(turn.expectedPromptText)
      ) {
        const error = new Error('Pi queued steering text indistinguishable from the accepted follow-up prompt.')
        this.lifecycleAmbiguity = error
        this.dispose({ expected: false })
        this.failTurn(turn, error)
        return
      }
      // Pi invokes agent_end extension handlers before publishing agent_end,
      // so their queue_update can precede our low-level end flag. Retain the
      // queue state and also cover messages queued just after the visible end.
      if (this.lowLevelAgentEnded && this.piQueueHasMessages) this.continuationExpected = true
    }

    if (type === 'auto_retry_start' || type === 'compaction_start') {
      // These events are explicit Pi promises that another low-level start
      // belongs to the same AgentSession run. Some supported versions emit the
      // marker before their corresponding agent_end, so do not key it on the
      // local end flag.
      this.continuationExpected = true
    }
    if (type === 'compaction_end' && (ev as { willRetry?: unknown }).willRetry !== true) {
      this.continuationExpected = false
    }

    // A follow-up queued behind unobserved autonomous work stays in the same
    // low-level run and emits no new agent_start. Its user message is therefore
    // the first protocol record that can establish ownership.
    if (
      type === 'message_start' &&
      turn?.promptAccepted &&
      !turn.piRunOwned &&
      !turn.completionStarted &&
      !this.lifecycleAmbiguity &&
      piUserMessageText(ev) === turn.expectedPromptText
    ) {
      if (turn.matchingPromptMessagesToSkip > 0) {
        turn.matchingPromptMessagesToSkip -= 1
      } else {
        turn.piRunOwned = true
        turn.agentRunEverObserved = true
        this.agentRunObserved = true
        this.sendPendingCustomMessages()
      }
    }

    const ownsPiTurn = this.turnOwnsPiRun(turn)

    // Pi extensions may run autonomously. Until an accepted prompt owns pi's
    // run, output is session-scoped progress, not its result. Ambiguous
    // lifecycle output stays suppressed; permissions retain owned attribution.
    const suppressUnownedPiOutput = !ownsPiTurn && Boolean(this.lifecycleAmbiguity)
    if (PI_TURN_BOUND_EVENT_TYPES.has(type) && suppressUnownedPiOutput) return

    switch (type) {
      case 'session_info_changed': {
        const name = ev.name
        if (name !== undefined && typeof name !== 'string') break
        if (name?.trim()) this.sessionNameSeen = true
        // Suppress synchronous native echoes while an explicit title sync or
        // restore mirror is in flight so they cannot bump updatedAt or publish
        // a pre-response update before the caller commits/publishes.
        if (this.explicitTitleSyncDepth > 0) break
        if (
          this.explicitTitleValue !== null &&
          name !== this.explicitTitleValue &&
          name !== undefined &&
          this.suppressedGeneratedTitles.has(name)
        ) {
          break
        }
        // A claimed FIFO slot may still be parked behind foreign work. Capture
        // only an executing command so its echo keeps that command's lifetime.
        const command = this.activeAdapterPromptTurns > 0 ? this.activeCommand : null
        const isCancelled = command
          ? () => command.cancelled || Boolean(this.commandTerminalFailure(command))
          : undefined
        const includeUpdatedAt = !(this.explicitTitleValue !== null && name === this.explicitTitleValue)
        void this.syncSessionInfo(name, isCancelled, { includeUpdatedAt }).catch(() => {})
        break
      }

      case 'extension_error': {
        // Diagnostics have no request ID. Keep unowned errors as explicitly
        // deferred context, never as a failure of whichever request is open.
        const owned =
          (ownsPiTurn && !this.cancelRequested) ||
          (this.activeAdapterPromptTurns > 0 &&
            !this.activeCommand?.cancelled &&
            !this.piBusyOutOfBand &&
            !this.lifecycleAmbiguity)
        const blocks: TranslatedUserBlock[] = [
          {
            kind: 'text',
            text: `${owned ? 'Pi extension error' : 'Deferred pi extension error'} (${ev.extensionPath}, ${ev.event}): ${ev.error}`
          }
        ]
        if (owned) this.emitCustomMessageBlocks(blocks)
        else
          this.pendingCustomMessages.push({
            blocks,
            identity: JSON.stringify(ev),
            sequence: ++this.customMessageSequence
          })
        break
      }

      case 'thinking_level_changed': {
        const level = ev.level
        if (typeof level !== 'string' || !isThinkingLevel(level)) break
        if (this.configurationMutationDepth > 0) {
          this.deferredThinkingLevel = level
          break
        }
        void this.syncSessionConfiguration(undefined, level).catch(() => {})
        break
      }

      case 'message_update': {
        const ame = ev.assistantMessageEvent as PiAssistantMessageEvent | undefined
        if (ownsPiTurn && turn) {
          const sample = extractPiEventUsage(ev, ame)
          if (sample) turn.currentAttemptUsage = sample
        }

        if (ame?.type === 'text_delta' && typeof ame.delta === 'string') {
          this.emit({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: ame.delta } satisfies ContentBlock
          })
          break
        }

        if (ame?.type === 'thinking_delta' && typeof ame.delta === 'string') {
          this.emit({
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: ame.delta } satisfies ContentBlock
          })
          break
        }

        // Surface tool calls ASAP so clients can show a tool-in-use/loading UI
        // while the model is still streaming tool call args.
        if (ame?.type === 'toolcall_start' || ame?.type === 'toolcall_delta' || ame?.type === 'toolcall_end') {
          const contentIndex = typeof ame.contentIndex === 'number' ? ame.contentIndex : 0
          const whole = ame.toolCall as
            | {
                id?: unknown
                name?: unknown
                arguments?: unknown
                partialArgs?: unknown
              }
            | undefined
          const bufferedBefore = this.streamedToolCalls.get(contentIndex)
          const explicitId =
            typeof whole?.id === 'string' && whole.id ? whole.id : typeof ame.id === 'string' && ame.id ? ame.id : ''
          const toolCallId = explicitId || bufferedBefore?.id || ''

          if (toolCallId) {
            if (this.settledToolCallIds.has(toolCallId) || this.currentToolCalls.get(toolCallId) === 'in_progress') {
              if (ame.type === 'toolcall_end' && bufferedBefore?.id === toolCallId) {
                this.streamedToolCalls.delete(contentIndex)
              }
              break
            }
          }

          if (ame.type === 'toolcall_start') {
            if (!explicitId) break
            const startName =
              typeof ame.toolName === 'string' ? ame.toolName : typeof whole?.name === 'string' ? whole.name : null
            if (startName === ACP_PLAN_TOOL_NAME || this.planToolCallIds.has(explicitId)) {
              this.planToolCallIds.add(explicitId)
              if (bufferedBefore?.id === explicitId) {
                this.streamedToolCalls.delete(contentIndex)
              }
              break
            }
            this.streamedToolCalls.set(contentIndex, {
              id: explicitId,
              name: startName,
              argumentsText: ''
            })
          }
          const buffered = this.streamedToolCalls.get(contentIndex)
          const matchedBuffer = buffered && (!explicitId || buffered.id === explicitId) ? buffered : undefined

          const explicitName =
            typeof whole?.name === 'string' ? whole.name : typeof ame.toolName === 'string' ? ame.toolName : undefined
          if (
            explicitName === ACP_PLAN_TOOL_NAME &&
            !explicitId &&
            matchedBuffer &&
            matchedBuffer.name !== ACP_PLAN_TOOL_NAME
          ) {
            break
          }
          const name = explicitName ?? matchedBuffer?.name
          const toolName = String(whole?.name ?? ame.toolName ?? matchedBuffer?.name ?? 'tool')

          if (toolCallId && (toolName === ACP_PLAN_TOOL_NAME || this.planToolCallIds.has(toolCallId))) {
            this.planToolCallIds.add(toolCallId)
            if (buffered?.id === toolCallId) {
              this.streamedToolCalls.delete(contentIndex)
            }
            break
          }

          if (ame.type === 'toolcall_delta' && matchedBuffer) {
            const delta =
              typeof ame.argumentsDelta === 'string'
                ? ame.argumentsDelta
                : typeof ame.delta === 'string'
                  ? ame.delta
                  : typeof whole?.partialArgs === 'string'
                    ? whole.partialArgs
                    : ''
            matchedBuffer.argumentsText += delta
          }

          if (toolCallId) {
            if (toolName === 'subagent') this.subagentToolCallIds.add(toolCallId)
            if (ame.type === 'toolcall_delta' && this.subagentToolCallIds.has(toolCallId)) break

            const rawInput =
              whole?.arguments && typeof whole.arguments === 'object'
                ? whole.arguments
                : (() => {
                    const s =
                      typeof whole?.partialArgs === 'string' ? whole.partialArgs : (matchedBuffer?.argumentsText ?? '')
                    if (!s) return undefined
                    try {
                      return JSON.parse(s)
                    } catch {
                      return { partialArgs: s }
                    }
                  })()
            if (ame.type === 'toolcall_end' && buffered?.id === toolCallId) {
              this.streamedToolCalls.delete(contentIndex)
            }

            const locations =
              ame.type === 'toolcall_delta' ? undefined : toToolCallLocations(toolName, rawInput, this.cwd)
            const clearLocations = ame.type !== 'toolcall_delta' && locations === undefined
            const existingStatus = this.currentToolCalls.get(toolCallId)
            // IMPORTANT: never downgrade status (e.g. if we already marked in_progress via tool_execution_start).
            const status = existingStatus ?? 'pending'

            if (isBashTool(toolName)) {
              if (!existingStatus) this.currentToolCalls.set(toolCallId, 'pending')
              this.emitBashToolCall({
                sessionUpdate: existingStatus ? 'tool_call_update' : 'tool_call',
                toolCallId,
                toolName,
                args: rawInput,
                status,
                locations,
                clearLocations
              })
            } else {
              // A first card emits `tool_call`; later deltas keep rawInput
              // updated while args stream, never downgrading the status.
              if (!existingStatus) this.currentToolCalls.set(toolCallId, 'pending')
              this.emitToolCallStart({
                existing: Boolean(existingStatus),
                toolCallId,
                name,
                toolName,
                status,
                locations,
                clearLocations,
                rawInput
              })
            }
          }

          break
        }

        break
      }

      case 'message_end': {
        const message = ev.message as
          | {
              role?: unknown
              display?: unknown
              content?: unknown
              stopReason?: unknown
              errorMessage?: unknown
              usage?: unknown
            }
          | undefined

        if (message?.role === 'assistant' && ownsPiTurn && turn) {
          const sample = extractPiUsage(message.usage) ?? turn.currentAttemptUsage
          if (sample) {
            turn.completedAttemptUsage = addUsage(turn.completedAttemptUsage, sample)
            turn.currentAttemptUsage = null
          }
        }

        // pi >= 1.2 delivers every assistant boundary — including terminal
        // failures — through `message_end`; `done`/`error` never arrive as
        // `message_update` assistant events. Without this mapping a provider
        // failure (expired credentials included) settles as a silent
        // `end_turn` instead of failing the turn.
        if (message?.role === 'assistant' && typeof message.stopReason === 'string') {
          if (!ownsPiTurn && (this.piBusyOutOfBand || turn)) break
          const detail =
            typeof message.errorMessage === 'string' && message.errorMessage ? `: ${message.errorMessage}` : ''
          if (message.stopReason === 'error') {
            this.turnFailure ??= new Error(`pi run failed${detail}`)
          } else if (message.stopReason === 'aborted') {
            // Only a client-driven cancellation may map an abort to the ACP
            // `cancelled` stop reason; anything else is a failed turn.
            if (!this.cancelRequested) {
              this.turnFailure ??= new Error(`pi aborted the run unexpectedly${detail}`)
            }
          } else if (
            message.stopReason === 'stop' ||
            message.stopReason === 'length' ||
            message.stopReason === 'toolUse'
          ) {
            // A known successful completion supersedes a provisional error
            // from an attempt that pi recovered via retry or compaction. Only
            // the latest boundary counts: a mid-turn 'length' stop followed by
            // a continued run that ends with 'stop' is not truncation.
            this.turnFailure = null
            this.lastDoneReason = message.stopReason
          }
          break
        }

        if (message?.role !== 'custom' || message.display !== true) break

        const blocks = translateCustomMessageContent(message.content)
        if (!blocks.length) break

        const pendingMessage: PendingCustomMessage = {
          blocks,
          identity: customMessageIdentity(message, blocks),
          sequence: ++this.customMessageSequence
        }
        const activeTurn = this.pendingTurn

        if (this.piBusyOutOfBand || this.turnOwnsPiRun(activeTurn) || this.activeAdapterPromptTurns > 0) {
          const { deliveries, updates } = this.emitCustomMessageBlocks(blocks)
          this.publishedCustomMessagesDuringLoad?.push({ ...pendingMessage, deliveries, updates })
        } else {
          this.pendingCustomMessages.push(pendingMessage)
        }
        break
      }

      case 'tool_execution_start': {
        const toolCallId = String(ev.toolCallId ?? crypto.randomUUID())
        if (this.settledToolCallIds.has(toolCallId)) break
        const toolName = String(ev.toolName ?? 'tool')
        const args = ev.args
        let line: number | undefined

        if (toolName === ACP_PLAN_TOOL_NAME || this.planToolCallIds.has(toolCallId)) {
          this.planToolCallIds.add(toolCallId)
          break
        }

        if (toolName === 'subagent') this.subagentToolCallIds.add(toolCallId)

        if (isBashTool(toolName)) {
          const locations = toToolCallLocations(toolName, args, this.cwd)
          const existingStatus = this.currentToolCalls.get(toolCallId)
          this.currentToolCalls.set(toolCallId, 'in_progress')
          this.emitBashToolCall({
            sessionUpdate: existingStatus ? 'tool_call_update' : 'tool_call',
            toolCallId,
            toolName,
            args,
            status: 'in_progress',
            locations,
            clearLocations: locations === undefined
          })
          break
        }

        // Capture pre-mutation file contents so we can emit a structured ACP diff.
        const isFileMutation = toolName === 'edit' || toolName === 'write'
        let snapshotOldText: string | null | undefined
        if (isFileMutation) {
          this.fileMutationToolCallIds.add(toolCallId)
          const abs = resolveValidToolPath(getToolPath(args), this.cwd)
          if (abs) {
            snapshotOldText = fileSnapshot(abs)
            if (snapshotOldText !== undefined) {
              this.fileSnapshots.set(toolCallId, {
                path: abs,
                oldText: snapshotOldText
              })
              if (toolName === 'edit' && snapshotOldText !== null) {
                for (const needle of getEditOldTexts(args)) {
                  line = findUniqueLineNumber(snapshotOldText, needle)
                  if (typeof line === 'number') break
                }
              }
            }
          }
        }

        const locations = toToolCallLocations(toolName, args, this.cwd, line)

        // If we already surfaced the tool call while the model streamed it, just transition.
        const existingCard = this.currentToolCalls.has(toolCallId)
        this.currentToolCalls.set(toolCallId, 'in_progress')
        this.emitToolCallStart({
          existing: existingCard,
          toolCallId,
          name: typeof ev.toolName === 'string' && ev.toolName ? ev.toolName : null,
          toolName,
          status: 'in_progress',
          locations,
          clearLocations: locations === undefined,
          rawInput: args
        })

        break
      }

      case 'tool_execution_update': {
        const toolCallId = String(ev.toolCallId ?? '')
        if (!toolCallId) break
        if (this.planToolCallIds.has(toolCallId) || stringProp(ev, 'toolName') === ACP_PLAN_TOOL_NAME) {
          this.planToolCallIds.add(toolCallId)
          break
        }
        if (!this.ensureToolCallStarted(toolCallId, stringProp(ev, 'toolName'), ev.args)) break

        const partial = ev.partialResult
        if (this.bashToolCallIds.has(toolCallId)) {
          this.emitBashOutputUpdate({ toolCallId, status: 'in_progress', result: partial })
          break
        }
        if (this.subagentToolCallIds.has(toolCallId)) break

        if (this.fileMutationToolCallIds.has(toolCallId)) {
          const previewDiff = (partial as { details?: { diff?: unknown } } | null | undefined)?.details?.diff
          if (typeof previewDiff === 'string' && previewDiff.trim()) {
            const previewContent = toolResultToolCallContent(partial)
            this.toolCallStates.recordDiffPreview(toolCallId, previewContent)
            this.emitToolCallDelta(toolCallId, {
              status: 'in_progress',
              ...(previewContent.length ? { content: previewContent } : {})
            })
          }
          break
        }

        const content = toolResultToolCallContent(partial)
        this.emitToolCallDelta(toolCallId, {
          status: 'in_progress',
          ...(content.length ? { content } : {}),
          rawOutput: partial
        })
        break
      }

      case 'tool_execution_end': {
        const toolCallId = String(ev.toolCallId ?? '')
        if (!toolCallId) break

        if (this.planToolCallIds.has(toolCallId) || stringProp(ev, 'toolName') === ACP_PLAN_TOOL_NAME) {
          const alreadySettled = this.settledToolCallIds.has(toolCallId)
          if (this.currentToolCalls.has(toolCallId)) {
            this.emitToolCallDelta(toolCallId, { status: ev.isError ? 'failed' : 'completed' })
          }
          this.cleanupToolCall(toolCallId)
          if (!alreadySettled && !ev.isError) {
            const planResult = acpPlanUpdateFromDetails(
              (ev.result as { details?: unknown } | null | undefined)?.details,
              {
                cwd: this.cwd,
                supportsPlanOperations: this.supportsPlanOperations,
                activeLegacyPlanId: this.activeLegacyPlanId
              }
            )
            if (
              !this.supportsPlanOperations &&
              (planResult.nextActiveLegacyPlanId !== this.activeLegacyPlanId ||
                planResult.update?.sessionUpdate === 'plan')
            ) {
              this.activeLegacyPlanId = planResult.nextActiveLegacyPlanId
              this.legacyPlanEpoch++
            }
            if (planResult.update) this.emit(planResult.update)
          }
          break
        }

        if (!this.ensureToolCallStarted(toolCallId, stringProp(ev, 'toolName'), ev.args)) break

        const result = ev.result
        const isError = Boolean(ev.isError)
        if (this.bashToolCallIds.has(toolCallId)) {
          this.emitBashOutputUpdate({
            toolCallId,
            status: isError ? 'failed' : 'completed',
            result,
            isError
          })
          this.cleanupToolCall(toolCallId)
          break
        }

        const orderedContent = toolResultToolCallContent(result)
        const diffPreview = this.toolCallStates.getDiffPreview(toolCallId)

        const snapshot = this.fileSnapshots.get(toolCallId)
        let content: ToolCallContent[] | undefined
        let hasStructuredDiff = false

        if (!isError && snapshot) {
          const newText = fileSnapshot(snapshot.path)
          if (typeof newText === 'string' && (snapshot.oldText === null || newText !== snapshot.oldText)) {
            hasStructuredDiff = true
            content = [
              {
                type: 'diff',
                path: snapshot.path,
                oldText: snapshot.oldText,
                newText
              }
            ]
          }
        }

        if (content) {
          // The structured diff replaces the tool's text summary; binary image
          // blocks are still preserved after it.
          const images = orderedContent.filter(item => item.type === 'content' && item.content.type === 'image')
          if (images.length) content = [...content, ...images]
        } else if (!isError && diffPreview?.hadDiffPreview && !resultHasDetailsDiff(result)) {
          // Final diff generation failed after a diff preview was already shown:
          // preserve the prior diff preview instead of overwriting it with terse text.
          const images = orderedContent.filter(item => item.type === 'content' && item.content.type === 'image')
          if (images.length && diffPreview.lastDiffContent?.length) {
            content = [...diffPreview.lastDiffContent, ...images]
          }
        } else if (orderedContent.length) {
          content = orderedContent
        }

        const isSubagentTool = this.subagentToolCallIds.has(toolCallId) || stringProp(ev, 'toolName') === 'subagent'
        if (isSubagentTool && this.supportsSubagentUpdates && !isError && this.turnOwnsPiRun(this.pendingTurn)) {
          const subagentSessionId = subagentResultSessionId(result)
          if (subagentSessionId && this.announcedSubagentIds.has(subagentSessionId)) {
            const sessionRef: ToolCallContent = { type: 'session', sessionId: subagentSessionId }
            content = content ? [...content, sessionRef] : [sessionRef]
          }
        }

        this.emitToolCallDelta(toolCallId, {
          status: isError ? 'failed' : 'completed',
          ...(content !== undefined ? { content } : {}),
          ...(hasStructuredDiff ? {} : { rawOutput: result })
        })

        this.cleanupToolCall(toolCallId)
        break
      }

      case 'extension_ui_request': {
        void this.handleExtensionUiRequest(ev).catch(() => {})
        break
      }

      case 'summarization_retry_scheduled': {
        const detail = formatAutoRetryMessage(ev)
        this.emitNotice({
          severity: 'warning',
          title: 'Retrying summarization',
          description: detail,
          fallbackText: `Summarization: ${detail}`
        })
        break
      }

      case 'summarization_retry_attempt_start':
      case 'summarization_retry_finished': {
        const finished = type === 'summarization_retry_finished'
        this.emitNotice({
          severity: 'info',
          title: finished ? 'Summarization retry finished' : 'Retrying summarization',
          fallbackText: finished ? 'Summarization retry finished.' : 'Retrying summarization...'
        })
        break
      }

      case 'auto_retry_start': {
        const detail = formatAutoRetryMessage(ev)
        this.emitNotice({
          severity: 'warning',
          title: 'Retrying request',
          description: detail,
          fallbackText: detail
        })
        break
      }

      case 'auto_retry_end': {
        if ((ev as { success?: unknown }).success === false) {
          const finalError = stringProp(ev, 'finalError')
          const text = finalError ? `Automatic retry failed: ${finalError}` : 'Automatic retry failed.'
          if (ownsPiTurn || (!turn && !this.piBusyOutOfBand)) this.turnFailure = new Error(text)
          this.emitNotice({
            severity: 'error',
            title: 'Automatic retry failed',
            ...(finalError ? { description: sanitizeErrorDetail(finalError) } : {}),
            fallbackText: text,
            preSanitized: true
          })
          break
        }

        if (ownsPiTurn || (!turn && !this.piBusyOutOfBand)) this.turnFailure = null
        this.emitNotice({
          severity: 'info',
          title: 'Retry succeeded',
          description: 'Resuming response.',
          fallbackText: 'Retry finished, resuming.'
        })
        break
      }

      case 'agent_start': {
        const activeTurn = this.pendingTurn
        const initialOwnedStart = Boolean(
          activeTurn?.piRunOwned && !activeTurn.completionStarted && !this.agentRunObserved
        )
        const ownedContinuation = Boolean(
          activeTurn?.piRunOwned && !activeTurn.completionStarted && this.continuationExpected
        )

        if (initialOwnedStart || ownedContinuation) {
          // Idle accepted prompts own their first start. Pi may later restart
          // the low-level agent for an explicitly signalled retry/compaction
          // continuation without ending the AgentSession run.
          this.agentRunObserved = true
          this.continuationExpected = false
        } else if (this.piBusyOutOfBand && this.continuationExpected) {
          // Equivalent continuation inside autonomous work: keep one busy gate
          // because AgentSession emits only one final agent_settled.
          this.continuationExpected = false
        } else if (this.piBusyOutOfBand || (activeTurn?.piRunOwned && !activeTurn.completionStarted)) {
          // A second start without a retry/compaction/queued-continuation
          // precursor can be a nested top-level run from an agent_settled hook.
          // Its later settlement cannot be correlated with the older run.
          this.lifecycleAmbiguity ??= new Error(
            'Pi started an uncorrelatable nested run before the current run settled.'
          )
          this.piBusyOutOfBand = true
          this.continuationExpected = false
        } else {
          // pi started work no accepted ACP turn owns (e.g. an extension
          // sendMessage with triggerTurn, including a start buffered ahead of
          // this prompt's success response). Raise the admission gate.
          this.piBusyOutOfBand = true
          this.continuationExpected = false
        }

        if (activeTurn && this.turnOwnsPiRun(activeTurn)) {
          activeTurn.piSettled = false
          activeTurn.agentRunEverObserved = true
        }
        this.lowLevelAgentEnded = false
        if (this.piBusyOutOfBand && !this.lifecycleAmbiguity) this.sendPendingCustomMessages()
        break
      }

      case 'agent_end': {
        // Low-level agent run boundary. pi may continue after this event with
        // automatic retries, compaction retries, and queued continuations,
        // and their thought/tool updates must stay inside the active ACP
        // turn. Their precursor events mark the next agent_start as expected.
        // Do NOT resolve here; wait for AgentSession's agent_settled.
        this.lowLevelAgentEnded = true
        if (this.piQueueHasMessages || (ev as { willRetry?: unknown }).willRetry === true) {
          this.continuationExpected = true
        }
        break
      }

      case 'agent_settled': {
        const ambiguity = this.lifecycleAmbiguity
        if (ambiguity) {
          // Nested AgentSession runs can produce a newer settlement before an
          // older outer settlement. With no run IDs, neither boundary is safe
          // to consume. Quarantine even when no turn is pending so a prompt
          // cannot race the remaining stale settlement.
          this.dispose({ expected: false })
          const ambiguousTurn = this.pendingTurn
          if (ambiguousTurn && !ambiguousTurn.completionStarted) this.failTurn(ambiguousTurn, ambiguity)
          break
        }

        // Retire autonomous cards at their own boundary before replacement
        // dispatch. Staged cancellation alone cannot close these live cards.
        if (!ownsPiTurn) this.terminalizeToolCalls()

        // Whatever unambiguous run was active has now reached its sole
        // authoritative AgentSession boundary.
        this.piBusyOutOfBand = false
        this.lowLevelAgentEnded = false
        this.piQueueHasMessages = false
        this.steeringTextsInRun.clear()
        this.continuationExpected = false
        // An adapter command parked behind that run is admitted at the same
        // boundary that admits a deferred prompt dispatch.
        this.takeDeferredCommandAdmission()?.admit(true)
        const activeTurn = this.pendingTurn
        if (!activeTurn) break

        if (!activeTurn.promptDispatched) {
          // Settlement of a run this ACP turn does not own. It is purely the
          // admission signal for the held dispatch: send exactly once and
          // keep the turn open for its own lifecycle.
          const deferred = this.deferredDispatch
          if (deferred?.turn === activeTurn) {
            this.clearDeferredDispatch()
            this.dispatchPrompt(activeTurn, deferred.message, deferred.images)
          }
          break
        }

        // A settlement buffered before pi's prompt response cannot settle the
        // new turn. The response callback will establish idle ownership or a
        // later matching user message will establish queued ownership.
        if (!activeTurn.promptAccepted) break

        if (!activeTurn.piRunOwned) {
          const error = new Error('Pi settled before the accepted prompt could be correlated with its run.')
          this.dispose({ expected: false })
          this.failTurn(activeTurn, error)
          break
        }

        activeTurn.piSettled = true
        if (activeTurn.cancellationPending) {
          // Native abort and exact-child cancellation share one bounded
          // transaction; neither a widget nor native settlement alone ends it.
          this.agentRunObserved = false
          break
        }

        // pi has fully settled this prompt: no automatic retry, compaction
        // retry, or queued continuation remains. This is the safe boundary to
        // resolve (or fail) the ACP `session/prompt`.
        const failure = this.turnFailure ?? activeTurn.completionFailure
        if (failure && !this.cancelRequested) {
          this.failTurn(activeTurn, failure, true)
        } else {
          this.completeTurn(activeTurn)
        }
        break
      }

      case 'compaction_start': {
        this.handleCompactionStart(ev)
        break
      }

      case 'compaction_end': {
        this.handleCompactionEnd(ev)
        break
      }

      default:
        break
    }
  }

  private beginUiRequest(id: string, timeout: unknown): PendingUiRequest | null {
    const duplicate = this.pendingUiRequests.get(id)
    if (duplicate) {
      this.settleUiRequest(duplicate, { id, cancelled: true })
      return null
    }
    const pending: PendingUiRequest = { id, controller: new AbortController() }
    this.pendingUiRequests.set(id, pending)
    if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout !== 0) {
      // Native pi uses truthy numeric Node timers. Nonfinite numbers arrive as
      // JSON null; finite negative/overflow delays expire at 1 ms, not never.
      const delay = timeout < 1 || timeout > 2 ** 31 - 1 ? 1 : Math.trunc(timeout)
      pending.timer = setTimeout(() => this.settleUiRequest(pending), delay)
    }
    return pending
  }

  private settleUiRequest(pending: PendingUiRequest, response?: PiUiResponse): void {
    if (this.pendingUiRequests.get(pending.id) !== pending) return
    this.pendingUiRequests.delete(pending.id)
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    pending.controller.abort()
    if (pending.toolCallId) {
      this.emit({ sessionUpdate: 'tool_call_update', toolCallId: pending.toolCallId, status: 'completed' })
    }
    // Natural expiry already resolved pi's default and removed its dialog.
    if (response) void this.proc.sendExtensionUiResponse(response).catch(() => {})
  }

  private drainPendingUiRequests(): void {
    for (const pending of [...this.pendingUiRequests.values()]) {
      this.settleUiRequest(pending, { id: pending.id, cancelled: true })
    }
  }

  private async handleExtensionUiRequest(ev: PiRpcEvent): Promise<void> {
    const id = stringProp(ev, 'id')
    const method = stringProp(ev, 'method')
    if (!id) {
      return
    }

    if (method === 'setWidget' && ev.widgetKey === ACP_LIFECYCLE_WIDGET) {
      const turn = this.pendingTurn
      try {
        const state = decodeLifecycleWidget(ev)
        if (!state || !turn || turn.completionStarted || state.owner !== turn.owner) return
        if (state.state === 'ready') {
          const deferred = this.deferredDispatch
          if (deferred?.turn === turn && !this.piBusyOutOfBand) {
            this.clearDeferredDispatch()
            this.dispatchPrompt(turn, deferred.message, deferred.images)
          }
        } else if (state.state === 'continuing') {
          // The owned-completion barrier returns a native continuation (queued
          // notice, waiting-draft probe or post-delivery cycle). Custom steers
          // emit no queue_update, so this widget is the only agent_start precursor.
          this.continuationExpected = true
        } else if (state.state === 'error') {
          const error = new Error(`Background harness: ${String(state.error ?? 'lifecycle failed')}`)
          this.emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: error.message } })
          // The abort transaction owns cancellation settlement and its explicit
          // detached-work warning. A widget is not a native-abort barrier.
          if (turn.cancellationPending) return
          this.dispose({ expected: false })
          if (this.cancelRequested) this.completeTurn(turn)
          else this.failTurn(turn, error)
        } else if (state.state === 'failed') {
          // Scoped to this owner's work: no disposal, detached/foreign work keeps its channel.
          turn.completionFailure ??= new Error(
            `Background harness: ${String(state.error ?? 'owned completion failed')}`
          )
          this.emit({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: turn.completionFailure.message }
          })
        } else if (state.state === 'active') {
          turn.backgroundActive = true
        } else if (state.state === 'idle' || state.state === 'cancelled') {
          turn.backgroundActive = false
          if (turn.piSettled && !turn.cancellationPending) {
            if (this.turnFailure && !this.cancelRequested) this.failTurn(turn, this.turnFailure, true)
            else this.completeTurn(turn)
          }
        }
      } catch {
        /* Ignore malformed, untrusted widget payloads. */
      }
      return
    }

    if (method === 'setWidget' && ev.widgetKey === 'subagent-async') {
      this.handleSubagentStatusWidget(ev)
      return
    }

    if (method === 'setWidget' && ev.widgetKey === TITLE_WIDGET) {
      void this.applyGeneratedTitle(decodeTitleWidget(ev.widgetLines)).catch(() => {})
      return
    }

    // Pi's display-only UI methods never wait for an extension_ui_response.
    if (method === 'setStatus' || method === 'setWidget' || method === 'setTitle' || method === 'set_editor_text')
      return

    const activeTurn = this.pendingTurn
    const belongsToPrompt = this.turnOwnsPiRun(activeTurn)
    if (!belongsToPrompt && (this.piBusyOutOfBand || Boolean(activeTurn) || Boolean(this.lifecycleAmbiguity))) {
      if (method === 'notify') return
      // Our attribution policy keeps unowned UI out of the active prompt.
      // An observed autonomous extension run has no client request to attach
      // it to, so unblock pi by cancelling without contacting the client.
      // The no-lifecycle branch remains as a translator-test seam.
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return
    }

    if (method === 'select') {
      await this.handleExtensionSelect(ev, id)
      return
    }

    if (method === 'confirm') {
      await this.handleExtensionConfirm(ev, id)
      return
    }

    if (method === 'input' || method === 'editor') {
      await this.handleExtensionElicitation(ev, id)
      return
    }

    if (method === 'notify') {
      const rawMessage = stringProp(ev, 'message')
      const notifyType = stringProp(ev, 'notifyType')?.toLowerCase()
      const severity: 'info' | 'warning' | 'error' =
        notifyType === 'error' ? 'error' : notifyType === 'warning' || notifyType === 'warn' ? 'warning' : 'info'
      const { title, description } = splitNotifyText(rawMessage)
      this.emitNotice({
        severity,
        title,
        ...(description ? { description } : {}),
        fallbackText: rawMessage ?? 'Pi notification',
        preSanitized: true
      })
      return
    }

    await this.proc.sendExtensionUiResponse({ id, cancelled: true })
  }

  /**
   * Translate a pi-subagents `subagent-async` status widget into ACP
   * `subagent_update` child announcements, plus one parent-to-child
   * `session_message` per child per turn (the first announcement only).
   * Snapshots are attributed to the pending turn the way the lifecycle widget
   * is: an out-of-band pi run's children stay invisible.
   */
  private handleSubagentStatusWidget(ev: PiRpcEvent): void {
    if (!this.supportsSubagentUpdates) return
    const turn = this.pendingTurn
    if (!turn || !this.turnOwnsPiRun(turn)) return
    const snapshot = decodeSubagentSnapshotWidget(ev.widgetLines)
    if (snapshot === null) return
    const tracked = this.subagentChildren ?? new Map()
    this.subagentChildren = tracked
    const seen = new Set<string>()
    for (const child of collectSubagentChildren(snapshot.runs)) {
      seen.add(child.id)
      this.announcedSubagentIds.add(child.id)
      this.emit(subagentUpdateFor(child, snapshot.omitted))
      if (!this.subagentMessaged.has(child.id)) {
        this.subagentMessaged.add(child.id)
        // Message ids must be unique across every replacement session that
        // ever served this ACP sessionId: session_message is a transcript
        // upsert keyed by messageId, so a reused id would overwrite history.
        this.emit(subagentAnnouncementMessage(crypto.randomUUID(), this.sessionId, child))
      }
      tracked.set(child.id, child.state.state === 'running')
    }
    for (const id of [...tracked.keys()]) {
      if (seen.has(id)) continue
      // Leaving the snapshot is not a completion: never claim idle. A child
      // already reported idle keeps that state; only running ones go unknown.
      if (tracked.get(id)) this.emit(subagentUnknownUpdate(id))
      tracked.delete(id)
    }
  }

  /** A settled turn can no longer observe its children: untrack and unknown the running ones. */
  private settleSubagentChildren(): void {
    const tracked = this.subagentChildren
    this.subagentChildren = null
    // Cleared even when nothing was tracked: a future mid-turn map reset
    // must never leak messaged ids into the next turn.
    this.subagentMessaged.clear()
    if (!tracked) return
    for (const [id, running] of tracked) {
      if (running) this.emit(subagentUnknownUpdate(id))
    }
  }

  private async handleExtensionSelect(ev: PiRpcEvent, id: string): Promise<void> {
    const rawOptions = ev.options
    const options = Array.isArray(rawOptions) ? rawOptions.map(option => String(option)) : []
    if (!options.length) {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return
    }
    const requested = await this.requestExtensionPermission(
      id,
      ev,
      options.map((name, index) => ({ optionId: `${CHOICE_OPTION_PREFIX}${index}`, name, kind: 'allow_once' }))
    )
    if (!requested) return
    const selectedId = requested.response.outcome.outcome === 'selected' ? requested.response.outcome.optionId : null
    const index = selectedId === null ? null : optionIndex(selectedId)
    const value = index === null ? null : (options.at(index) ?? null)
    this.settleUiRequest(requested.pending, value === null ? { id, cancelled: true } : { id, value })
  }

  private async handleExtensionConfirm(ev: PiRpcEvent, id: string): Promise<void> {
    const requested = await this.requestExtensionPermission(id, ev, CONFIRM_PERMISSION_OPTIONS)
    if (!requested) return
    const response =
      requested.response.outcome.outcome === 'selected'
        ? { id, confirmed: requested.response.outcome.optionId === 'yes' }
        : { id, cancelled: true as const }
    this.settleUiRequest(requested.pending, response)
  }

  private async handleExtensionElicitation(ev: PiRpcEvent, id: string): Promise<void> {
    if (!this.supportsElicitationForm) {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return
    }
    const pending = this.beginUiRequest(id, ev.timeout)
    if (!pending) return
    try {
      const response = await this.conn.createElicitation(
        {
          // Session-scoped form: no tool call was announced for this dialog, so
          // the optional toolCallId must stay absent rather than invented.
          sessionId: this.sessionId,
          mode: 'form',
          message: stringProp(ev, 'message') ?? stringProp(ev, 'title') ?? 'Input requested by pi',
          requestedSchema: {
            type: 'object',
            properties: {
              value: {
                type: 'string',
                title: stringProp(ev, 'title') ?? 'Value',
                description: stringProp(ev, 'placeholder'),
                default: stringProp(ev, 'prefill')
              }
            },
            required: ['value']
          }
        },
        { cancellationSignal: pending.controller.signal }
      )
      if (this.pendingUiRequests.get(id) !== pending) return
      const value =
        response.action === 'accept'
          ? (response.content as Record<string, unknown> | null | undefined)?.value
          : undefined
      this.settleUiRequest(pending, typeof value === 'string' ? { id, value } : { id, cancelled: true })
    } catch {
      this.settleUiRequest(pending, { id, cancelled: true })
    }
  }

  private async requestExtensionPermission(
    id: string,
    ev: PiRpcEvent,
    options: PermissionOption[]
  ): Promise<{ pending: PendingUiRequest; response: PermissionResponse } | null> {
    const pending = this.beginUiRequest(id, ev.timeout)
    if (!pending) return null
    const toolCall = extensionUiToolCall(id, ev)
    pending.toolCallId = toolCall.toolCallId
    this.emit({ sessionUpdate: 'tool_call', ...toolCall })
    try {
      await this.flushEmits()
      if (this.pendingUiRequests.get(id) !== pending) return null
      const response = await this.conn.requestPermission(
        { sessionId: this.sessionId, toolCall, options },
        { cancellationSignal: pending.controller.signal }
      )
      return this.pendingUiRequests.get(id) === pending ? { pending, response } : null
    } catch {
      this.settleUiRequest(pending, { id, cancelled: true })
      return null
    }
  }
}

function extensionUiToolCall(id: string, ev: PiRpcEvent) {
  const method = stringProp(ev, 'method') ?? 'ui'
  const fallback = method === 'confirm' ? 'Pi confirmation' : method === 'select' ? 'Pi choice' : `Pi ${method}`
  const title = compactPlainTitle(stringProp(ev, 'title')) ?? compactPlainTitle(stringProp(ev, 'message')) ?? fallback
  const rawInput: Record<string, unknown> = { method }

  for (const key of EXTENSION_UI_RAW_INPUT_KEYS) {
    if (Object.hasOwn(ev, key)) rawInput[key] = ev[key]
  }

  return {
    toolCallId: `pi-ui-${id}`,
    title,
    kind: 'other' as const,
    status: 'pending' as const,
    rawInput
  }
}

function piUserMessageText(ev: PiRpcEvent): string | null {
  const message = ev.message as { role?: unknown; content?: unknown } | null | undefined
  if (message?.role !== 'user') return null
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return null

  const text = message.content
    .filter((part): part is { type: 'text'; text: string } => {
      if (!part || typeof part !== 'object') return false
      const record = part as { type?: unknown; text?: unknown }
      return record.type === 'text' && typeof record.text === 'string'
    })
    .map(part => part.text)
    .join('\n')
  // Empty text is meaningful for image-only prompts: Pi always queues a text
  // block alongside the images, and the empty string is their correlation key.
  return text
}

function stringProp(source: Record<string, unknown>, key: string): string | null {
  const value = source[key]
  return typeof value === 'string' ? value : null
}

function optionIndex(optionId: string): number | null {
  if (!optionId.startsWith(CHOICE_OPTION_PREFIX)) {
    return null
  }

  const rawIndex = optionId.slice(CHOICE_OPTION_PREFIX.length)
  if (!rawIndex) {
    return null
  }

  const index = Number(rawIndex)
  return Number.isSafeInteger(index) && index >= 0 && String(index) === rawIndex ? index : null
}

function formatAutoRetryMessage(ev: PiRpcEvent): string {
  const attempt = Number(ev.attempt)
  const maxAttempts = Number(ev.maxAttempts)
  const delayMs = Number(ev.delayMs)

  if (!Number.isFinite(attempt) || !Number.isFinite(maxAttempts) || !Number.isFinite(delayMs)) {
    return 'Retrying...'
  }

  let delaySeconds = Math.round(delayMs / 1000)
  if (delayMs > 0 && delaySeconds === 0) delaySeconds = 1

  return `Retrying (attempt ${attempt}/${maxAttempts}, waiting ${delaySeconds}s)...`
}
