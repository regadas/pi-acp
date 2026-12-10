import type { PermissionOption } from '@agentclientprotocol/sdk/unstable'
import type { AcpClient, AcpSessionUpdate } from './client.js'
import type { PiRpcEvent } from '../pi-rpc/process.js'
import { stringProp } from '../pi-rpc/protocol.js'
import { compactPlainTitle, splitNotifyText } from './translate/notices.js'

type PermissionResponse = Awaited<ReturnType<AcpClient['requestPermission']>>

type PiUiResponse = { id: string; value: string } | { id: string; confirmed: boolean } | { id: string; cancelled: true }

export type SessionNoticeParams = {
  severity: 'info' | 'warning' | 'error'
  title: string
  description?: string
  fallbackText: string
  preSanitized?: boolean
}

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
const EXTENSION_UI_RAW_INPUT_KEYS = ['title', 'message', 'options', 'placeholder', 'prefill'] as const
const CHOICE_OPTION_PREFIX = 'choice-'

function normalizeUiTimeoutMs(timeout: unknown): number | null {
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout === 0) return null
  // Native pi uses truthy numeric Node timers. Nonfinite numbers arrive as
  // JSON null; finite negative/overflow delays expire at 1 ms, not never.
  return timeout < 1 || timeout > 2 ** 31 - 1 ? 1 : Math.trunc(timeout)
}

export class SessionUiBridge {
  private readonly sessionId: string
  private readonly conn: AcpClient
  private readonly supportsElicitationForm: boolean
  private readonly emit: (update: AcpSessionUpdate) => void
  private readonly flushEmits: () => Promise<void>
  private readonly emitNotice: (opts: SessionNoticeParams) => void
  private readonly sendExtensionUiResponse: (response: PiUiResponse) => Promise<void>
  private readonly isUiUnowned: () => boolean
  private readonly onWidget: (widgetKey: unknown, ev: PiRpcEvent) => void
  private readonly pendingUiRequests = new Map<string, PendingUiRequest>()

  constructor(opts: {
    sessionId: string
    conn: AcpClient
    supportsElicitationForm: boolean
    emit: (update: AcpSessionUpdate) => void
    flushEmits: () => Promise<void>
    emitNotice: (opts: SessionNoticeParams) => void
    sendExtensionUiResponse: (response: PiUiResponse) => Promise<void>
    isUiUnowned: () => boolean
    onWidget: (widgetKey: unknown, ev: PiRpcEvent) => void
  }) {
    this.sessionId = opts.sessionId
    this.conn = opts.conn
    this.supportsElicitationForm = opts.supportsElicitationForm
    this.emit = opts.emit
    this.flushEmits = opts.flushEmits
    this.emitNotice = opts.emitNotice
    this.sendExtensionUiResponse = opts.sendExtensionUiResponse
    this.isUiUnowned = opts.isUiUnowned
    this.onWidget = opts.onWidget
  }

  private beginUiRequest(id: string, timeout: unknown): PendingUiRequest | null {
    const duplicate = this.pendingUiRequests.get(id)
    if (duplicate) {
      this.settleUiRequest(duplicate, { id, cancelled: true })
      return null
    }
    const pending: PendingUiRequest = { id, controller: new AbortController() }
    this.pendingUiRequests.set(id, pending)
    const delay = normalizeUiTimeoutMs(timeout)
    if (delay !== null) {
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
    if (response) void this.sendExtensionUiResponse(response).catch(() => {})
  }

  drainPendingUiRequests(): void {
    for (const pending of [...this.pendingUiRequests.values()]) {
      this.settleUiRequest(pending, { id: pending.id, cancelled: true })
    }
  }

  async handleExtensionUiRequest(ev: PiRpcEvent): Promise<void> {
    const id = stringProp(ev, 'id')
    const method = stringProp(ev, 'method')
    if (!id) {
      return
    }

    if (method === 'setWidget') {
      this.onWidget(ev.widgetKey, ev)
      return
    }

    // Pi's display-only UI methods never wait for an extension_ui_response.
    if (method === 'setStatus' || method === 'setTitle' || method === 'set_editor_text') return

    if (this.isUiUnowned()) {
      if (method === 'notify') return
      // Our attribution policy keeps unowned UI out of the active prompt.
      // An observed autonomous extension run has no client request to attach
      // it to, so unblock pi by cancelling without contacting the client.
      // The no-lifecycle branch remains as a translator-test seam.
      await this.sendExtensionUiResponse({ id, cancelled: true })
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

    await this.sendExtensionUiResponse({ id, cancelled: true })
  }

  private async handleExtensionSelect(ev: PiRpcEvent, id: string): Promise<void> {
    const rawOptions = ev.options
    const options = Array.isArray(rawOptions) ? rawOptions.map(option => String(option)) : []
    if (!options.length) {
      await this.sendExtensionUiResponse({ id, cancelled: true })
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
      await this.sendExtensionUiResponse({ id, cancelled: true })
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
