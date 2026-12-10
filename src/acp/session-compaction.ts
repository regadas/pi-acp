import type { ContentBlock } from '@agentclientprotocol/sdk/unstable'
import { randomUUID } from 'node:crypto'
import type { PiRpcEvent } from '../pi-rpc/process.js'
import type { AcpSessionNotification, AcpSessionUpdate } from './client.js'
import { extractCompactionSummary, formatManualCompactionLegacyText, sanitizeErrorDetail } from './translate/notices.js'

type CompactionCard = {
  id: string
  reason: string
  settled: boolean
  endingQueued: boolean
  terminalizedByTeardown: boolean
}

type ManualCompactionState = {
  epoch: number
  customInstructions?: string
  presented: boolean
  card: CompactionCard | null
}

export type CompactionLifecycle = {
  isCancelled: () => boolean
  getTerminalFailure: () => Error | null
}

export type CompactionCommandSender = {
  sendSessionUpdate(params: AcpSessionNotification): Promise<void>
}

export class SessionCompactionTracker {
  private readonly sessionId: string
  private readonly supportsCompactionUpdates: boolean
  private readonly emit: (update: AcpSessionUpdate) => void
  private readonly enqueueUpdate: (
    update: AcpSessionUpdate | (() => AcpSessionUpdate | null),
    isStale?: () => boolean
  ) => Promise<void>

  private activeCompaction: CompactionCard | null = null
  private manualCompactionEpoch = 0
  private activeManualCompaction: ManualCompactionState | null = null
  private suppressTrailingManualCompactionEnd = false

  constructor(opts: {
    sessionId: string
    supportsCompactionUpdates: boolean
    emit: (update: AcpSessionUpdate) => void
    enqueueUpdate: (
      update: AcpSessionUpdate | (() => AcpSessionUpdate | null),
      isStale?: () => boolean
    ) => Promise<void>
  }) {
    this.sessionId = opts.sessionId
    this.supportsCompactionUpdates = opts.supportsCompactionUpdates
    this.emit = opts.emit
    this.enqueueUpdate = opts.enqueueUpdate
  }

  hasActiveManualCompaction(): boolean {
    return this.activeManualCompaction !== null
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

  async finishManualCompaction(
    epoch: number,
    outcome: { ok: true; result: unknown } | { ok: false; error: unknown },
    ctx: CompactionCommandSender,
    lifecycle: CompactionLifecycle
  ): Promise<void> {
    const manual = this.activeManualCompaction
    if (!manual || manual.epoch !== epoch) return
    this.activeManualCompaction = null

    const isCancelled = lifecycle.isCancelled
    const isFailedTerminal = () => Boolean(lifecycle.getTerminalFailure())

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
        getFailureError: () => lifecycle.getTerminalFailure()?.message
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

  handleCompactionStart(ev: PiRpcEvent): void {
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

  handleCompactionEnd(
    ev: PiRpcEvent,
    lifecycles: { manual: CompactionLifecycle; automatic: CompactionLifecycle }
  ): void {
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
      const lifecycle = manual ? lifecycles.manual : lifecycles.automatic
      if (lifecycle.getTerminalFailure()) return
      const summary = !errorMessage && !aborted ? extractCompactionSummary(ev.result) : null
      if (summary) {
        void this.enqueueUpdate(
          {
            sessionUpdate: 'compaction_summary_chunk',
            compactionId: card.id,
            content: { type: 'text', text: summary }
          },
          () => lifecycle.isCancelled() || Boolean(lifecycle.getTerminalFailure())
        )
      }
      const status = errorMessage ? 'failed' : aborted ? 'cancelled' : 'completed'
      void this.enqueueCompactionTerminal({
        card,
        status,
        error: errorMessage ?? undefined,
        isCancelled: lifecycle.isCancelled,
        getFailureError: () => lifecycle.getTerminalFailure()?.message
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

  terminalizeCompaction(status: 'cancelled' | 'failed', error?: string): void {
    const card = this.activeCompaction
    if (!card || card.settled) return
    void this.enqueueCompactionTerminal({
      card,
      status,
      error,
      fromTeardown: true
    })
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
    return this.enqueueUpdate(() => {
      if (opts.card.settled) return null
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
      return {
        sessionUpdate: 'compaction_update',
        compactionId: opts.card.id,
        status: finalStatus,
        ...(sanitizedError ? { error: sanitizedError } : {})
      }
    })
  }
}

function stringProp(source: Record<string, unknown>, key: string): string | null {
  const value = source[key]
  return typeof value === 'string' ? value : null
}
