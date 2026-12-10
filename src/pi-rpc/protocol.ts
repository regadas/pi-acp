export type PiThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type PiRpcCommand =
  | { type: 'prompt'; id?: string; message: string; images?: unknown[]; streamingBehavior?: 'steer' | 'followUp' }
  | {
      type: 'abort' | 'clear_queue' | 'get_state' | 'get_available_models' | 'get_available_thinking_levels'
      id?: string
    }
  | { type: 'set_model'; id?: string; provider: string; modelId: string }
  | { type: 'set_thinking_level'; id?: string; level: PiThinkingLevel }
  | { type: 'set_follow_up_mode' | 'set_steering_mode'; id?: string; mode: 'all' | 'one-at-a-time' }
  | { type: 'compact'; id?: string; customInstructions?: string }
  | { type: 'set_auto_compaction'; id?: string; enabled: boolean }
  | { type: 'get_session_stats' | 'get_entries' | 'get_commands'; id?: string }
  | { type: 'set_session_name'; id?: string; name: string }
  | { type: 'export_html'; id?: string; outputPath?: string }

export type PiRpcResponse = {
  type: 'response'
  id?: string
  command: string
  success: boolean
  data?: unknown
  error?: string
}

export type PiAssistantMessageEvent =
  | { type: 'text_delta' | 'thinking_delta'; delta: string; contentIndex?: number }
  | { type: 'toolcall_start'; contentIndex?: number; id?: string; toolName?: string; toolCall?: unknown }
  | {
      type: 'toolcall_delta'
      contentIndex?: number
      id?: string
      toolName?: string
      delta?: string
      argumentsDelta?: string
      toolCall?: unknown
    }
  | { type: 'toolcall_end'; contentIndex?: number; id?: string; toolName?: string; toolCall?: unknown }
  | { type: string; [key: string]: unknown }

export type PiRpcEvent = {
  type: string
  [key: string]: unknown
} & (
  | { type: 'message_update'; assistantMessageEvent?: PiAssistantMessageEvent }
  | { type: 'extension_ui_request'; id?: string; method?: string }
  | { type: 'ignored'; originalType?: string }
  | { type: string }
)

type DecodedPiRecord = PiRpcResponse | PiRpcEvent

const KNOWN_EVENTS = new Set([
  'agent_start',
  'agent_end',
  'agent_settled',
  'turn_end',
  'message_start',
  'message_update',
  'message_end',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  'extension_ui_request',
  'queue_update',
  'session_info_changed',
  'thinking_level_changed',
  'auto_retry_start',
  'auto_retry_end',
  'summarization_retry_scheduled',
  'summarization_retry_attempt_start',
  'summarization_retry_finished',
  'compaction_start',
  'compaction_end'
])

/** The pi-side extension's single-line lifecycle widget (written by acp-extension.ts). */
export const ACP_LIFECYCLE_WIDGET = 'pi-acp-lifecycle'

/** The lifecycle widget's parsed payload. */
export type LifecycleWidgetState = {
  version: 1
  owner: string
  state: string
  error?: unknown
}

/** Decode the lifecycle widget line; null for any other key or a malformed payload. */
export function decodeLifecycleWidget(event: PiRpcEvent): LifecycleWidgetState | null {
  if (event.widgetKey !== ACP_LIFECYCLE_WIDGET) return null
  const lines = event.widgetLines
  if (!Array.isArray(lines) || lines.length !== 1 || typeof lines[0] !== 'string') return null
  try {
    const state = JSON.parse(lines[0]) as { version?: unknown; owner?: unknown; state?: unknown; error?: unknown }
    if (state.version !== 1 || typeof state.owner !== 'string' || typeof state.state !== 'string') return null
    return { version: 1, owner: state.owner, state: state.state, error: state.error }
  } catch {
    return null
  }
}

/** pi RPC payloads are untrusted; project non-objects to {} and consume only known fields (arrays pass through). */
export function piRecord(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function stringProp(source: Record<string, unknown>, key: string): string | null {
  const value = source[key]
  return typeof value === 'string' ? value : null
}

/** Decode untrusted NDJSON once; malformed records are ignored explicitly. */
export function decodePiRecord(value: unknown): DecodedPiRecord | null {
  if (!isPlainObject(value)) return null
  const record = value
  if (record.type === 'response') {
    if (typeof record.command !== 'string' || typeof record.success !== 'boolean') return null
    return {
      type: 'response',
      id: typeof record.id === 'string' ? record.id : undefined,
      command: record.command,
      success: record.success,
      data: record.data,
      error: typeof record.error === 'string' ? record.error : undefined
    }
  }
  if (record.type === 'extension_error') {
    if (
      typeof record.extensionPath !== 'string' ||
      typeof record.event !== 'string' ||
      typeof record.error !== 'string'
    )
      return null
    return { type: 'extension_error', extensionPath: record.extensionPath, event: record.event, error: record.error }
  }
  if (typeof record.type !== 'string') return null
  if (!KNOWN_EVENTS.has(record.type)) return { type: 'ignored', originalType: record.type }
  return record as PiRpcEvent
}
