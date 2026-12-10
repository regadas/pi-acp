import type { ToolCallContent, ToolCallLocation } from '@agentclientprotocol/sdk/unstable'
import type { AcpSessionUpdate } from './client.js'
import { isWireAbsolutePath } from './paths.js'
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
  type BashOutputSnapshot
} from './translate/bash.js'
import { toolResultImageBlocks } from './translate/pi-tools.js'
import type { InitialToolCallParams, ToolCallDeltaPatch } from './translate/tool-call-state.js'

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

export type BashToolCallStartParams = {
  sessionUpdate: 'tool_call' | 'tool_call_update'
  toolCallId: string
  toolName: string
  args: unknown
  status: 'pending' | 'in_progress'
  locations?: ToolCallLocation[]
  clearLocations?: boolean
}

export type BashOutputUpdateParams = {
  toolCallId: string
  status: 'in_progress' | 'completed' | 'failed'
  result: unknown
  isError?: boolean
}

export class SessionBashTracker {
  private readonly cwd: string
  private readonly supportsTerminalOutputMeta: boolean
  private readonly supportsDisplayTerminals: boolean
  private readonly genericBashCoalesceBytes: number
  private readonly emit: (update: AcpSessionUpdate) => void
  private readonly emitToolCallInitial: (params: InitialToolCallParams) => void
  private readonly emitToolCallDelta: (toolCallId: string, patch: ToolCallDeltaPatch) => void

  private readonly bashToolCallIds = new Set<string>()
  private readonly bashOutputSnapshots = new Map<string, BashOutputSnapshot>()
  private readonly v2TerminalCommands = new Map<string, string | undefined>()
  // Last emitted in_progress measure per generic bash tool call, with its kind:
  // native totalBytes and escape-aware raw-text bytes are never compared, so
  // a kind change always flushes.
  private readonly genericBashEmittedMeasure = new Map<string, { native: boolean; bytes: number }>()
  // Latest content-bearing snapshot per generic bash tool call, retained
  // unrendered so a synthetic terminal failure can still show output that
  // coalescing suppressed without formatting every suppressed snapshot; an
  // empty update never erases the retained one.
  private readonly genericBashSnapshots = new Map<string, unknown>()

  constructor(opts: {
    cwd: string
    supportsTerminalOutputMeta: boolean
    supportsDisplayTerminals: boolean
    genericBashCoalesceBytes?: number
    emit: (update: AcpSessionUpdate) => void
    emitToolCallInitial: (params: InitialToolCallParams) => void
    emitToolCallDelta: (toolCallId: string, patch: ToolCallDeltaPatch) => void
  }) {
    this.cwd = opts.cwd
    this.supportsTerminalOutputMeta = opts.supportsTerminalOutputMeta
    this.supportsDisplayTerminals = opts.supportsDisplayTerminals
    this.genericBashCoalesceBytes = opts.genericBashCoalesceBytes ?? GENERIC_BASH_COALESCE_BYTES
    this.emit = opts.emit
    this.emitToolCallInitial = opts.emitToolCallInitial
    this.emitToolCallDelta = opts.emitToolCallDelta
  }

  has(toolCallId: string): boolean {
    return this.bashToolCallIds.has(toolCallId)
  }

  start(params: BashToolCallStartParams): void {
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

  output(params: BashOutputUpdateParams): void {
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

  terminalize(toolCallId: string): void {
    if (!this.bashToolCallIds.has(toolCallId)) return
    // A generic bash card keeps the latest known output — some of it may
    // only exist in a snapshot coalescing suppressed.
    const snapshot = this.genericBashSnapshots.get(toolCallId)
    const content = snapshot === undefined ? [] : bashOrderedContent(snapshot)
    if (this.supportsDisplayTerminals) {
      this.emit({
        sessionUpdate: 'terminal_update',
        terminalId: toolCallId,
        exitStatus: {}
      })
    }
    this.emitToolCallDelta(toolCallId, {
      status: 'failed',
      ...(content.length ? { content } : {}),
      ...(!this.supportsDisplayTerminals && this.supportsTerminalOutputMeta
        ? { _meta: bashTerminalExitMeta(toolCallId, 1) }
        : {})
    })
  }

  delete(toolCallId: string): void {
    this.bashToolCallIds.delete(toolCallId)
    this.bashOutputSnapshots.delete(toolCallId)
    this.v2TerminalCommands.delete(toolCallId)
    this.genericBashEmittedMeasure.delete(toolCallId)
    this.genericBashSnapshots.delete(toolCallId)
  }

  clear(): void {
    this.bashToolCallIds.clear()
    this.bashOutputSnapshots.clear()
    this.v2TerminalCommands.clear()
    this.genericBashEmittedMeasure.clear()
    this.genericBashSnapshots.clear()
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
}
