import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse
} from '@agentclientprotocol/sdk/unstable'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { randomUUID } from 'node:crypto'
import type { AcpClient, AcpSessionNotification, AcpSessionUpdate, RequestOptions } from '../client.js'
import {
  chunkUpdateKind,
  isTransparentUpdate,
  toV1PermissionResponse,
  toV2PermissionRequest,
  toV2SessionUpdate,
  type ChunkKind
} from './translate.js'
import { replayEntryId, replayUpdate, sessionSourceSeq } from '../replay-entry-id.js'

/** The v2 message upsert a replayed entry's chunks accumulate into. */
const UPSERT_OF_CHUNK_KIND: Record<ChunkKind, 'user_message' | 'agent_message' | 'agent_thought'> = {
  user_message_chunk: 'user_message',
  agent_message_chunk: 'agent_message',
  agent_thought_chunk: 'agent_thought'
}

type BufferedLiveUpdate =
  { kind: 'v1'; update: AcpSessionUpdate } | { kind: 'v2'; update: v2.SessionUpdate; resolve: () => void }

function isReplayTagged(update: AcpSessionUpdate): boolean {
  const tagged = update as AcpSessionUpdate & { [replayEntryId]?: unknown; [replayUpdate]?: unknown }
  return tagged[replayUpdate] === true || typeof tagged[replayEntryId] === 'string'
}

/**
 * The {@link AcpClient} of an ACP v2 connection: it delivers the engine's
 * session updates as v2 updates, and asks permissions in their v2 form.
 *
 * The engine's chunk updates carry no message id (v1 allows none), so this
 * connection synthesizes them. Live chunks group consecutive chunks of the
 * same kind into one v2 message; any other update of the session ends the
 * current message, except transparent updates (see {@link isTransparentUpdate})
 * — they do not delimit the current streamed message. The live ids are fresh
 * UUIDs: the engine's live emission path has no persisted-entry identity, so a
 * live message's id can never match the id its later replay uses — a
 * documented association limitation (see docs/adapter-reference.md).
 *
 * Inside {@link replaying} windows, replayed history is delivered as v2
 * message upserts, one message per retained entry, carrying the deterministic
 * id `replay:<entryId>`: an entry's blocks accumulate — including across
 * interruptions by tool calls, which flush and later re-emit the full
 * cumulative content — and v2 message updates replace a message's content as a
 * whole, so replaying the same history again re-sends it under the same ids
 * without duplicating what the client already holds. Live updates arriving for
 * the session during a replay window are buffered without blocking
 * `session.lastEmit`, then flushed after `replay_complete` + `state_update`;
 * on supersede or failure, stale engine (`v1`) updates are discarded while
 * connection-level app (`v2`) updates are preserved and flushed once replay
 * mode closes.
 */
export class V2ClientConnection implements AcpClient {
  private readonly currentMessage = new Map<string, { kind: string; id: string }>()
  /** Open replaying windows per session (depth: windows may overlap while a superseded restore settles). */
  private readonly replayDepth = new Map<string, number>()
  private replayTokenSeq = 0
  /** Monotonic ownership state of the replay window currently owning a session's replay buffers. */
  private readonly replayOwner = new Map<string, { token: number; completed: boolean }>()
  /**
   * Cumulative replayed content per retained (entry, kind), surviving the
   * intermediate flushes: an entry interrupted by other updates (text,
   * tool call, text) re-emits ALL its content, not just the last run.
   */
  private readonly replayContent = new Map<
    string,
    Map<string, { entryId: string; kind: ChunkKind; content: v2.ContentBlock[] }>
  >()
  /** The (entry, kind) accumulating right now; flushes emit its full cumulative content. */
  private readonly currentReplayKey = new Map<string, string>()
  /** Live updates held while a replay window (or its post-replay flush) is active for the session. */
  private readonly bufferedLiveUpdates = new Map<string, BufferedLiveUpdate[]>()
  /** Sessions currently draining buffered live updates after a replay window. */
  private readonly flushingLiveUpdates = new Set<string>()
  private readonly activeLiveFlush = new Map<string, Promise<void>>()
  private readonly inFlightDeliveries = new Map<string, number>()
  private readonly minLiveSourceSeq = new Map<string, number>()
  private readonly pendingEvictions = new Map<string, () => boolean>()
  private readonly inFlightLiveResolvers = new Set<() => void>()
  private disposed = false

  constructor(private readonly ctx: v2.AgentContext) {}

  dispose(): void {
    this.disposed = true
    for (const resolve of this.inFlightLiveResolvers) resolve()
    this.inFlightLiveResolvers.clear()
    for (const queue of this.bufferedLiveUpdates.values()) {
      for (const item of queue) {
        if (item.kind === 'v2') item.resolve()
      }
    }
    this.bufferedLiveUpdates.clear()
    this.flushingLiveUpdates.clear()
    this.activeLiveFlush.clear()
    this.inFlightDeliveries.clear()
    this.minLiveSourceSeq.clear()
    this.pendingEvictions.clear()
    this.replayDepth.clear()
    this.replayOwner.clear()
    this.replayContent.clear()
    this.currentReplayKey.clear()
    this.currentMessage.clear()
  }

  private isQuiescent(sessionId: string): boolean {
    return (
      (this.replayDepth.get(sessionId) ?? 0) === 0 &&
      (this.inFlightDeliveries.get(sessionId) ?? 0) === 0 &&
      !this.flushingLiveUpdates.has(sessionId) &&
      !this.activeLiveFlush.has(sessionId) &&
      (this.bufferedLiveUpdates.get(sessionId)?.length ?? 0) === 0
    )
  }

  evictIfQuiescent(sessionId: string): boolean {
    if (!this.isQuiescent(sessionId)) return false
    this.pendingEvictions.delete(sessionId)
    this.currentMessage.delete(sessionId)
    this.minLiveSourceSeq.delete(sessionId)
    return true
  }

  evictWhenQuiescent(sessionId: string, canEvict: () => boolean): boolean {
    if (this.disposed || !canEvict()) {
      this.pendingEvictions.delete(sessionId)
      return false
    }
    if (this.evictIfQuiescent(sessionId)) return true
    this.pendingEvictions.set(sessionId, canEvict)
    return false
  }

  private retryPendingEviction(sessionId: string): void {
    const canEvict = this.pendingEvictions.get(sessionId)
    if (!canEvict || !this.isQuiescent(sessionId)) return
    this.pendingEvictions.delete(sessionId)
    if (this.disposed || !canEvict()) return
    this.currentMessage.delete(sessionId)
    this.minLiveSourceSeq.delete(sessionId)
  }

  private isStaleLiveSource(sessionId: string, update: AcpSessionUpdate): boolean {
    const seq = (update as AcpSessionUpdate & { [sessionSourceSeq]?: unknown })[sessionSourceSeq]
    return typeof seq === 'number' && seq < (this.minLiveSourceSeq.get(sessionId) ?? 0)
  }

  async sessionUpdate(params: AcpSessionNotification): Promise<void> {
    const sessionId = params.sessionId
    if ((this.replayDepth.get(sessionId) ?? 0) > 0) {
      if (isReplayTagged(params.update)) {
        await this.replayUpdate(sessionId, chunkUpdateKind(params.update), params.update)
      } else if (!this.isStaleLiveSource(sessionId, params.update)) {
        this.bufferLiveUpdate(sessionId, { kind: 'v1', update: params.update })
      }
      return
    }
    if (this.isStaleLiveSource(sessionId, params.update)) return
    if (this.flushingLiveUpdates.has(sessionId)) {
      this.bufferLiveUpdate(sessionId, { kind: 'v1', update: params.update })
      return
    }
    await this.deliverLiveUpdate(sessionId, params.update)
  }

  private bufferLiveUpdate(sessionId: string, item: BufferedLiveUpdate): void {
    const queue = this.bufferedLiveUpdates.get(sessionId)
    if (queue) queue.push(item)
    else this.bufferedLiveUpdates.set(sessionId, [item])
  }

  private async withInFlightDelivery(sessionId: string, run: () => Promise<void>): Promise<void> {
    this.inFlightDeliveries.set(sessionId, (this.inFlightDeliveries.get(sessionId) ?? 0) + 1)
    try {
      await run()
    } finally {
      const remaining = (this.inFlightDeliveries.get(sessionId) ?? 1) - 1
      if (remaining <= 0) {
        this.inFlightDeliveries.delete(sessionId)
        this.retryPendingEviction(sessionId)
      } else {
        this.inFlightDeliveries.set(sessionId, remaining)
      }
    }
  }

  private async deliverLiveUpdate(sessionId: string, update: AcpSessionUpdate): Promise<void> {
    await this.withInFlightDelivery(sessionId, async () => {
      const kind = chunkUpdateKind(update)
      if (kind === null && !isTransparentUpdate(update)) {
        this.currentMessage.delete(sessionId)
      }
      const messageId = kind !== null ? this.messageIdFor(sessionId, kind) : undefined
      const translated = toV2SessionUpdate(update, messageId)
      if (translated !== undefined)
        await this.ctx.notify(v2.methods.client.session.update, { sessionId, update: translated })
    })
  }

  private async notifySafely(sessionId: string, update: v2.SessionUpdate): Promise<void> {
    try {
      await this.ctx.notify(v2.methods.client.session.update, { sessionId, update })
    } catch {
      // The client may have gone away; match app-level notification handling.
    }
  }

  /**
   * A replayed update: the chunks of one retained entry accumulate into
   * that entry's single message; any other update (or the next entry) first
   * completes the buffered one — except transparent updates, which pass
   * through without completing it. Markerless chunks — none exist today
   * — fall back to the live grouping.
   */
  private async replayUpdate(sessionId: string, kind: ChunkKind | null, update: AcpSessionUpdate): Promise<void> {
    await this.withInFlightDelivery(sessionId, async () => {
      const owner = this.replayOwner.get(sessionId)
      const entryId =
        kind !== null ? (update as AcpSessionUpdate & { [replayEntryId]?: string })[replayEntryId] : undefined
      if (kind !== null && typeof entryId === 'string') {
        const key = `${entryId} ${kind}`
        if (this.currentReplayKey.get(sessionId) !== key) {
          await this.flushReplayEntry(sessionId, owner?.token)
          if (this.replayOwner.get(sessionId) !== owner) return
          this.currentReplayKey.set(sessionId, key)
        }
        const entries = this.replayContent.get(sessionId) ?? new Map()
        this.replayContent.set(sessionId, entries)
        const entry = entries.get(key) ?? { entryId, kind, content: [] as v2.ContentBlock[] }
        entry.content.push((toV2SessionUpdate(update, `replay:${entryId}`) as { content: v2.ContentBlock }).content)
        entries.set(key, entry)
        return
      }
      if (!isTransparentUpdate(update)) {
        await this.flushReplayEntry(sessionId, owner?.token)
        if (this.replayOwner.get(sessionId) !== owner) return
      }
      const messageId = kind !== null ? this.messageIdFor(sessionId, kind) : undefined
      const translated = toV2SessionUpdate(update, messageId)
      if (translated !== undefined) {
        await this.ctx.notify(v2.methods.client.session.update, { sessionId, update: translated })
      }
    })
  }

  /**
   * Emit the current entry's v2 message upsert with its full cumulative
   * content. The accumulator survives the flush: a later chunk of the same
   * entry re-emits everything, idempotent under v2 upsert replacement
   * semantics. Routed through {@link notifySafely} so transport rejections
   * never mask restore errors or skip map cleanup.
   */
  private async flushReplayEntry(sessionId: string, token?: number): Promise<void> {
    if (token !== undefined && this.replayOwner.get(sessionId)?.token !== token) return
    const key = this.currentReplayKey.get(sessionId)
    if (key === undefined) return
    this.currentReplayKey.delete(sessionId)
    const entry = this.replayContent.get(sessionId)?.get(key)
    if (!entry) return
    await this.notifySafely(sessionId, {
      sessionUpdate: UPSERT_OF_CHUNK_KIND[entry.kind],
      messageId: `replay:${entry.entryId}`,
      content: entry.content
    } as v2.SessionUpdate)
  }

  private discardBufferedEngineUpdates(sessionId: string): void {
    const queue = this.bufferedLiveUpdates.get(sessionId)
    if (!queue) return
    const retained = queue.filter(item => item.kind === 'v2')
    if (retained.length) this.bufferedLiveUpdates.set(sessionId, retained)
    else this.bufferedLiveUpdates.delete(sessionId)
  }

  /**
   * Drop matching buffered live engine updates (by object identity) when a v2
   * replay reconciles an overlapping custom message and emits the retained
   * `replay:<entryId>` copy instead. All-or-nothing so multi-block messages
   * are never partially dropped.
   */
  consumeBufferedLiveUpdates(sessionId: string, updates: readonly AcpSessionUpdate[]): boolean {
    if (!updates.length) return false
    const queue = this.bufferedLiveUpdates.get(sessionId)
    if (!queue?.length) return false
    const targets = new Set(updates)
    let matched = 0
    for (const item of queue) {
      if (item.kind === 'v1' && targets.has(item.update)) matched++
    }
    if (matched !== targets.size) return false
    const retained = queue.filter(item => !(item.kind === 'v1' && targets.has(item.update)))
    if (retained.length) this.bufferedLiveUpdates.set(sessionId, retained)
    else this.bufferedLiveUpdates.delete(sessionId)
    return true
  }

  /**
   * Drain live updates buffered during a replay window in FIFO order.
   * Stops immediately if a newer replay window opens mid-flush so remaining
   * updates stay held for the new window.
   */
  private async flushBufferedLiveUpdates(sessionId: string): Promise<void> {
    while (!this.disposed && (this.replayDepth.get(sessionId) ?? 0) === 0) {
      const existing = this.activeLiveFlush.get(sessionId)
      if (existing) {
        await existing
        continue
      }
      if (!this.bufferedLiveUpdates.get(sessionId)?.length) {
        this.bufferedLiveUpdates.delete(sessionId)
        this.retryPendingEviction(sessionId)
        return
      }
      const drain = (async () => {
        this.flushingLiveUpdates.add(sessionId)
        try {
          while (!this.disposed && (this.replayDepth.get(sessionId) ?? 0) === 0) {
            const queue = this.bufferedLiveUpdates.get(sessionId)
            if (!queue?.length) {
              this.bufferedLiveUpdates.delete(sessionId)
              return
            }
            const next = queue.shift()!
            if (queue.length === 0) this.bufferedLiveUpdates.delete(sessionId)
            if (next.kind === 'v2') this.inFlightLiveResolvers.add(next.resolve)
            try {
              if (next.kind === 'v1') {
                await this.deliverLiveUpdate(sessionId, next.update)
              } else {
                this.currentMessage.delete(sessionId)
                await this.ctx.notify(v2.methods.client.session.update, { sessionId, update: next.update })
              }
            } catch {
              // Client may have disconnected while draining buffered live updates.
            } finally {
              if (next.kind === 'v2') {
                this.inFlightLiveResolvers.delete(next.resolve)
                next.resolve()
              }
            }
          }
        } finally {
          this.flushingLiveUpdates.delete(sessionId)
        }
      })()
      this.activeLiveFlush.set(sessionId, drain)
      try {
        await drain
      } finally {
        if (this.activeLiveFlush.get(sessionId) === drain) this.activeLiveFlush.delete(sessionId)
      }
    }
  }

  /**
   * Runs `restore`, which replays the history of `sessionId`, inside a replay
   * window: replayed entries become deterministic message upserts, and live
   * updates for the session are buffered until after `replay_complete` (and
   * optional `afterReplay` `state_update`). Entered only after a load passes
   * validation and commits its restore (superseding any earlier replay): stale
   * replay buffers and engine (`v1`) updates are dropped on entry while
   * connection-level app (`v2`) updates are preserved. Monotonic ownership
   * tokens keep a superseded window from clobbering a newer/completed window.
   */
  async replaying<T>(
    sessionId: string,
    restore: (
      finalize: (assertActive?: () => void) => Promise<void>,
      discardEngineUpdates: () => void,
      acceptLiveSource: (sourceSeq: number) => void
    ) => Promise<T>,
    afterReplay?: () => v2.SessionUpdate | null | undefined
  ): Promise<T> {
    const token = ++this.replayTokenSeq
    const owner = { token, completed: false }
    this.replayDepth.set(sessionId, (this.replayDepth.get(sessionId) ?? 0) + 1)
    this.replayOwner.set(sessionId, owner)
    this.replayContent.delete(sessionId)
    this.currentReplayKey.delete(sessionId)
    this.currentMessage.delete(sessionId)
    this.discardBufferedEngineUpdates(sessionId)

    let finalized = false
    let flushPendingOnFailure = true

    const discardEngineUpdates = (): void => {
      if (this.replayOwner.get(sessionId) === owner) {
        this.replayContent.delete(sessionId)
        this.currentReplayKey.delete(sessionId)
        this.discardBufferedEngineUpdates(sessionId)
      }
    }

    const acceptLiveSource = (sourceSeq: number): void => {
      if (this.replayOwner.get(sessionId) !== owner) return
      const floor = Math.max(this.minLiveSourceSeq.get(sessionId) ?? 0, sourceSeq)
      this.minLiveSourceSeq.set(sessionId, floor)
      // Prune any predecessor engine updates buffered while the winning source
      // was restoring, while keeping live updates from the winning session
      // itself (e.g. autonomous deltas emitted during setSessionName).
      const queue = this.bufferedLiveUpdates.get(sessionId)
      if (!queue) return
      const retained = queue.filter(item => item.kind === 'v2' || !this.isStaleLiveSource(sessionId, item.update))
      if (retained.length) this.bufferedLiveUpdates.set(sessionId, retained)
      else this.bufferedLiveUpdates.delete(sessionId)
    }

    const finalize = async (assertActive?: () => void): Promise<void> => {
      if (finalized) return
      finalized = true
      flushPendingOnFailure = false
      await this.flushReplayEntry(sessionId, token)
      assertActive?.()
      if (this.replayOwner.get(sessionId) !== owner) return
      // Queue both notifications synchronously before awaiting either so a
      // newer replay cannot interleave history between replay_complete and its
      // state_update snapshot on the wire.
      const marker = this.notifySafely(sessionId, { sessionUpdate: 'replay_complete' })
      const postUpdate = afterReplay?.()
      const state = postUpdate ? this.notifySafely(sessionId, postUpdate) : null
      owner.completed = true
      await marker
      if (state) await state
    }

    try {
      const result = await restore(finalize, discardEngineUpdates, acceptLiveSource)
      if (!finalized) await finalize()
      return result
    } finally {
      // Only the last window's end closes replay mode — an inner superseded
      // window's end must not clobber the active/completed owner's buffers.
      const depth = this.replayDepth.get(sessionId) ?? 1
      if (depth === 1) {
        const ownerBeforeFlush = this.replayOwner.get(sessionId)
        // Keep replayDepth > 0 while awaiting any failure-path flush and
        // discarding stale engine updates so existing drainers stay paused and
        // concurrent sends buffer in FIFO order without an unguarded tick.
        if (flushPendingOnFailure && ownerBeforeFlush === owner) {
          await this.flushReplayEntry(sessionId, token)
        }
        const currentDepth = this.replayDepth.get(sessionId) ?? 1
        if (currentDepth === 1) {
          const activeOwner = this.replayOwner.get(sessionId)
          this.replayOwner.delete(sessionId)
          this.replayContent.delete(sessionId)
          this.currentReplayKey.delete(sessionId)
          this.currentMessage.delete(sessionId)
          if (!activeOwner?.completed) {
            this.discardBufferedEngineUpdates(sessionId)
          }
          this.replayDepth.delete(sessionId)
          await this.flushBufferedLiveUpdates(sessionId)
        } else {
          this.replayDepth.set(sessionId, currentDepth - 1)
        }
      } else {
        this.replayDepth.set(sessionId, depth - 1)
      }
    }
  }

  /**
   * An app-level v2 update outside the engine's update stream (a state
   * snapshot, a user-message echo). Delivered in call order, like the
   * engine's updates; when buffered behind an active replay window or its
   * flush, awaits actual wire delivery (or connection teardown).
   */
  async send(sessionId: string, update: v2.SessionUpdate): Promise<void> {
    if (this.disposed) return
    if ((this.replayDepth.get(sessionId) ?? 0) > 0 || this.flushingLiveUpdates.has(sessionId)) {
      await new Promise<void>(resolve => {
        this.bufferLiveUpdate(sessionId, { kind: 'v2', update, resolve })
      })
      return
    }
    this.currentMessage.delete(sessionId)
    await this.ctx.notify(v2.methods.client.session.update, { sessionId, update })
  }

  async requestPermission(
    params: RequestPermissionRequest,
    options?: RequestOptions
  ): Promise<RequestPermissionResponse> {
    const response = await this.ctx.request(
      v2.methods.client.session.requestPermission,
      toV2PermissionRequest(params),
      options
    )
    return toV1PermissionResponse(response)
  }

  createElicitation(params: CreateElicitationRequest, options?: RequestOptions): Promise<CreateElicitationResponse> {
    // Elicitation requests and responses have the same shape in v1 and v2.
    return this.ctx.request(
      v2.methods.client.elicitation.create,
      params as v2.CreateElicitationRequest,
      options
    ) as Promise<CreateElicitationResponse>
  }

  private messageIdFor(sessionId: string, kind: string): string {
    const current = this.currentMessage.get(sessionId)
    if (current?.kind === kind) return current.id
    const entry = { kind, id: randomUUID() }
    this.currentMessage.set(sessionId, entry)
    return entry.id
  }
}
