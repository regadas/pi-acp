import type { ToolCallContent, ToolCallLocation } from '@agentclientprotocol/sdk/unstable'
import type { AcpSessionUpdate } from './client.js'
import { fileSnapshot } from './file-snapshot.js'
import type { PiRpcEvent } from '../pi-rpc/process.js'
import { stringProp, type PiAssistantMessageEvent } from '../pi-rpc/protocol.js'
import { SessionBashTracker } from './session-bash.js'
import { isBashTool } from './translate/bash.js'
import { toolResultToolCallContent } from './translate/pi-tools.js'
import {
  ACP_PLAN_TOOL_NAME,
  parseAcpPlanDetails,
  toAcpPlanSessionUpdate,
  type AcpPlanDetails
} from './translate/plans.js'
import { subagentResultSessionId } from './translate/subagents.js'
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

export type LegacyChecklistPlanDetails = Exclude<AcpPlanDetails, { type: 'markdown' }>

type HeldLegacyPlanOperation = {
  toolCallId: string
  details: LegacyChecklistPlanDetails
  serialized: string
  consumed: boolean
}

type LegacyPlanLoadHoldState = {
  operations: HeldLegacyPlanOperation[]
}

export type LegacyPlanLoadHold = {
  currentLength(): number
  consumeOneBefore(boundary: number, toolCallId: string, details: LegacyChecklistPlanDetails): boolean
  releaseAndDrain(
    replayedActiveLegacyPlanId: string | null,
    emit: (update: AcpSessionUpdate) => Promise<void>
  ): Promise<void>[]
  release(): void
}

export class SessionToolTracker {
  private readonly cwd: string
  private readonly supportsPlanOperations: boolean
  private readonly emit: (update: AcpSessionUpdate) => void
  private readonly canLinkSubagentSession: (sessionId: string) => boolean
  private readonly bash: SessionBashTracker

  // Track tool call statuses and ensure they are monotonic (pending -> in_progress -> completed).
  // Some pi events can arrive out of order (e.g. late toolcall_* deltas after execution starts),
  // and clients may hide progress if we ever downgrade back to `pending`.
  private readonly currentToolCalls = new Map<string, 'pending' | 'in_progress'>()
  private readonly toolCallStates = new ToolCallStateTracker()
  private readonly streamedToolCalls = new Map<number, { id: string; name: string | null; argumentsText: string }>()
  // Tool calls already reported as completed/failed in the current turn.
  private readonly settledToolCallIds = new Set<string>()
  // For ACP diff support: capture file contents before edit/write mutations,
  // then emit ToolCallContent {type:"diff"}. Compatible structured edit/write
  // events may need to be implemented in pi in the future.
  private readonly fileSnapshots = new Map<string, { path: string; oldText: string | null }>()
  private readonly fileMutationToolCallIds = new Set<string>()
  private readonly subagentToolCallIds = new Set<string>()
  private readonly planToolCallIds = new Set<string>()
  // Plan ID currently occupying the legacy v1 singleton `plan` checklist slot.
  private activeLegacyPlanId: string | null = null
  private legacyPlanLoadHold: LegacyPlanLoadHoldState | null = null

  constructor(opts: {
    cwd: string
    supportsPlanOperations: boolean
    supportsTerminalOutputMeta: boolean
    supportsDisplayTerminals: boolean
    genericBashCoalesceBytes?: number
    emit: (update: AcpSessionUpdate) => void
    canLinkSubagentSession: (sessionId: string) => boolean
  }) {
    this.cwd = opts.cwd
    this.supportsPlanOperations = opts.supportsPlanOperations
    this.emit = opts.emit
    this.canLinkSubagentSession = opts.canLinkSubagentSession
    this.bash = new SessionBashTracker({
      cwd: this.cwd,
      supportsTerminalOutputMeta: opts.supportsTerminalOutputMeta,
      supportsDisplayTerminals: opts.supportsDisplayTerminals,
      genericBashCoalesceBytes: opts.genericBashCoalesceBytes,
      emit: update => this.emit(update),
      emitToolCallInitial: params => this.emitToolCallInitial(params),
      emitToolCallDelta: (toolCallId, patch) => this.emitToolCallDelta(toolCallId, patch)
    })
  }

  clearSettledForNewTurn(): void {
    this.settledToolCallIds.clear()
  }

  beginLegacyPlanLoadHold(): LegacyPlanLoadHold {
    const hold: LegacyPlanLoadHoldState = { operations: [] }
    this.legacyPlanLoadHold = hold
    return {
      currentLength: () => hold.operations.length,
      consumeOneBefore: (boundary, toolCallId, details) => {
        const serialized = JSON.stringify(details)
        const limit = Math.min(boundary, hold.operations.length)
        let fallbackIndex = -1
        for (let i = 0; i < limit; i++) {
          const op = hold.operations[i]!
          if (op.consumed || op.toolCallId !== toolCallId) continue
          if (op.serialized === serialized) {
            op.consumed = true
            return true
          }
          if (fallbackIndex === -1) fallbackIndex = i
        }
        if (fallbackIndex !== -1) {
          hold.operations[fallbackIndex]!.consumed = true
          return true
        }
        return false
      },
      releaseAndDrain: (replayedActiveLegacyPlanId, emit) => {
        if (this.legacyPlanLoadHold !== hold) return []
        this.legacyPlanLoadHold = null
        this.activeLegacyPlanId = replayedActiveLegacyPlanId
        const deliveries: Promise<void>[] = []
        for (const op of hold.operations) {
          if (op.consumed) continue
          const planResult = toAcpPlanSessionUpdate(op.details, {
            cwd: this.cwd,
            supportsPlanOperations: this.supportsPlanOperations,
            activeLegacyPlanId: this.activeLegacyPlanId
          })
          this.activeLegacyPlanId = planResult.nextActiveLegacyPlanId
          if (planResult.update) {
            deliveries.push(emit(planResult.update))
          }
        }
        return deliveries
      },
      release: () => {
        if (this.legacyPlanLoadHold === hold) {
          this.legacyPlanLoadHold = null
        }
      }
    }
  }

  private emitToolCallInitial(params: InitialToolCallParams): void {
    this.emit(this.toolCallStates.begin(params))
  }

  private emitToolCallDelta(toolCallId: string, patch: ToolCallDeltaPatch): void {
    const update = this.toolCallStates.delta(toolCallId, patch)
    if (update) this.emit(update)
  }

  /**
   * The non-bash tool-card emission shared by every event path (bash uses
   * {@link SessionBashTracker.start}): the first `tool_call` with name/title/kind
   * for a new card, or the `tool_call_update` that refreshes an existing one.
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
      if (isBashTool(toolName) && !this.bash.has(toolCallId)) {
        this.bash.start({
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
      this.bash.start({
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
    this.bash.delete(toolCallId)
    this.subagentToolCallIds.delete(toolCallId)
    this.planToolCallIds.delete(toolCallId)
  }

  terminalizeToolCalls(): void {
    for (const toolCallId of this.currentToolCalls.keys()) {
      if (this.bash.has(toolCallId)) {
        this.bash.terminalize(toolCallId)
      } else {
        this.emitToolCallDelta(toolCallId, { status: 'failed' })
      }
      this.cleanupToolCall(toolCallId)
    }
    this.toolCallStates.clear()
    this.streamedToolCalls.clear()
    this.fileSnapshots.clear()
    this.fileMutationToolCallIds.clear()
    this.bash.clear()
    this.subagentToolCallIds.clear()
    this.planToolCallIds.clear()
  }

  handleStreamedToolCall(ame: PiAssistantMessageEvent): void {
    if (ame.type !== 'toolcall_start' && ame.type !== 'toolcall_delta' && ame.type !== 'toolcall_end') return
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
    const explicitName =
      typeof whole?.name === 'string' ? whole.name : typeof ame.toolName === 'string' ? ame.toolName : undefined
    if (
      explicitName === ACP_PLAN_TOOL_NAME &&
      !explicitId &&
      bufferedBefore &&
      bufferedBefore.name !== ACP_PLAN_TOOL_NAME
    ) {
      return
    }
    const toolCallId = explicitId || bufferedBefore?.id || ''

    if (toolCallId) {
      if (this.settledToolCallIds.has(toolCallId) || this.currentToolCalls.get(toolCallId) === 'in_progress') {
        if (ame.type === 'toolcall_end' && bufferedBefore?.id === toolCallId) {
          this.streamedToolCalls.delete(contentIndex)
        }
        return
      }
    }

    if (ame.type === 'toolcall_start') {
      if (!explicitId) return
      const startName =
        typeof ame.toolName === 'string' ? ame.toolName : typeof whole?.name === 'string' ? whole.name : null
      if (startName === ACP_PLAN_TOOL_NAME || this.planToolCallIds.has(explicitId)) {
        this.planToolCallIds.add(explicitId)
        if (bufferedBefore?.id === explicitId) {
          this.streamedToolCalls.delete(contentIndex)
        }
        return
      }
      this.streamedToolCalls.set(contentIndex, {
        id: explicitId,
        name: startName,
        argumentsText: ''
      })
    }
    const buffered = this.streamedToolCalls.get(contentIndex)
    const matchedBuffer = buffered && (!explicitId || buffered.id === explicitId) ? buffered : undefined

    const name = explicitName ?? matchedBuffer?.name
    const toolName = String(whole?.name ?? ame.toolName ?? matchedBuffer?.name ?? 'tool')

    if (toolCallId && (toolName === ACP_PLAN_TOOL_NAME || this.planToolCallIds.has(toolCallId))) {
      this.planToolCallIds.add(toolCallId)
      if (buffered?.id === toolCallId) {
        this.streamedToolCalls.delete(contentIndex)
      }
      return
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
      if (ame.type === 'toolcall_delta' && this.subagentToolCallIds.has(toolCallId)) return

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

      const locations = ame.type === 'toolcall_delta' ? undefined : toToolCallLocations(toolName, rawInput, this.cwd)
      const clearLocations = ame.type !== 'toolcall_delta' && locations === undefined
      const existingStatus = this.currentToolCalls.get(toolCallId)
      // IMPORTANT: never downgrade status (e.g. if we already marked in_progress via tool_execution_start).
      const status = existingStatus ?? 'pending'

      if (isBashTool(toolName)) {
        if (!existingStatus) this.currentToolCalls.set(toolCallId, 'pending')
        this.bash.start({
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
  }

  handleExecutionStart(ev: PiRpcEvent): void {
    const toolCallId = String(ev.toolCallId ?? crypto.randomUUID())
    if (this.settledToolCallIds.has(toolCallId)) return
    const toolName = String(ev.toolName ?? 'tool')
    const args = ev.args
    let line: number | undefined

    if (toolName === ACP_PLAN_TOOL_NAME || this.planToolCallIds.has(toolCallId)) {
      this.planToolCallIds.add(toolCallId)
      return
    }

    if (toolName === 'subagent') this.subagentToolCallIds.add(toolCallId)

    if (isBashTool(toolName)) {
      const locations = toToolCallLocations(toolName, args, this.cwd)
      const existingStatus = this.currentToolCalls.get(toolCallId)
      this.currentToolCalls.set(toolCallId, 'in_progress')
      this.bash.start({
        sessionUpdate: existingStatus ? 'tool_call_update' : 'tool_call',
        toolCallId,
        toolName,
        args,
        status: 'in_progress',
        locations,
        clearLocations: locations === undefined
      })
      return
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
  }

  handleExecutionUpdate(ev: PiRpcEvent): void {
    const toolCallId = String(ev.toolCallId ?? '')
    if (!toolCallId) return
    if (this.planToolCallIds.has(toolCallId) || stringProp(ev, 'toolName') === ACP_PLAN_TOOL_NAME) {
      this.planToolCallIds.add(toolCallId)
      return
    }
    if (!this.ensureToolCallStarted(toolCallId, stringProp(ev, 'toolName'), ev.args)) return

    const partial = ev.partialResult
    if (this.bash.has(toolCallId)) {
      this.bash.output({ toolCallId, status: 'in_progress', result: partial })
      return
    }
    if (this.subagentToolCallIds.has(toolCallId)) return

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
      return
    }

    const content = toolResultToolCallContent(partial)
    this.emitToolCallDelta(toolCallId, {
      status: 'in_progress',
      ...(content.length ? { content } : {}),
      rawOutput: partial
    })
  }

  handleExecutionEnd(ev: PiRpcEvent): void {
    const toolCallId = String(ev.toolCallId ?? '')
    if (!toolCallId) return

    if (this.planToolCallIds.has(toolCallId) || stringProp(ev, 'toolName') === ACP_PLAN_TOOL_NAME) {
      const alreadySettled = this.settledToolCallIds.has(toolCallId)
      if (this.currentToolCalls.has(toolCallId)) {
        this.emitToolCallDelta(toolCallId, { status: ev.isError ? 'failed' : 'completed' })
      }
      this.cleanupToolCall(toolCallId)
      if (!alreadySettled && !ev.isError) {
        const parsed = parseAcpPlanDetails((ev.result as { details?: unknown } | null | undefined)?.details)
        if (parsed) {
          if (!this.supportsPlanOperations && parsed.type !== 'markdown' && this.legacyPlanLoadHold) {
            this.legacyPlanLoadHold.operations.push({
              toolCallId,
              details: parsed,
              serialized: JSON.stringify(parsed),
              consumed: false
            })
          } else {
            const planResult = toAcpPlanSessionUpdate(parsed, {
              cwd: this.cwd,
              supportsPlanOperations: this.supportsPlanOperations,
              activeLegacyPlanId: this.activeLegacyPlanId
            })
            if (!this.supportsPlanOperations && parsed.type !== 'markdown') {
              this.activeLegacyPlanId = planResult.nextActiveLegacyPlanId
            }
            if (planResult.update) this.emit(planResult.update)
          }
        }
      }
      return
    }

    if (!this.ensureToolCallStarted(toolCallId, stringProp(ev, 'toolName'), ev.args)) return

    const result = ev.result
    const isError = Boolean(ev.isError)
    if (this.bash.has(toolCallId)) {
      this.bash.output({
        toolCallId,
        status: isError ? 'failed' : 'completed',
        result,
        isError
      })
      this.cleanupToolCall(toolCallId)
      return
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

    // Re-emit locations once a newly created file exists on disk so clients that
    // could not resolve the pre-creation ENOENT path can follow it.
    const refreshedLocations =
      !isError && snapshot?.oldText === null
        ? toToolCallLocations('read', { path: snapshot.path }, this.cwd)
        : undefined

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
    if (isSubagentTool && !isError) {
      const subagentSessionId = subagentResultSessionId(result)
      if (subagentSessionId && this.canLinkSubagentSession(subagentSessionId)) {
        const sessionRef: ToolCallContent = { type: 'session', sessionId: subagentSessionId }
        content = content ? [...content, sessionRef] : [sessionRef]
      }
    }

    this.emitToolCallDelta(toolCallId, {
      status: isError ? 'failed' : 'completed',
      ...(refreshedLocations ? { locations: refreshedLocations, refreshLocations: true } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(hasStructuredDiff ? {} : { rawOutput: result })
    })

    this.cleanupToolCall(toolCallId)
  }
}
