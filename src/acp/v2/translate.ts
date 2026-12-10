import { RequestError } from '@agentclientprotocol/sdk/unstable'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { SYSTEM_PROMPT_CAPABILITY } from '../system-prompt.js'
import type { AcpSessionUpdate } from '../client.js'
import type {
  AvailableCommand,
  ContentBlock,
  ForkSessionRequest,
  ForkSessionResponse,
  InitializeRequest,
  InitializeResponse,
  ListSessionsResponse,
  LoadSessionRequest,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionConfigOption,
  SessionInfo,
  SessionUpdate,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  ToolCallContent
} from '@agentclientprotocol/sdk/unstable'

type ChunkSessionUpdate = Extract<
  SessionUpdate,
  { sessionUpdate: 'user_message_chunk' | 'agent_message_chunk' | 'agent_thought_chunk' }
>

export type ChunkKind = ChunkSessionUpdate['sessionUpdate']

/** The chunk kind of a v1 session update, or null when the update is not a message chunk. */
export function chunkUpdateKind(update: AcpSessionUpdate): ChunkKind | null {
  const kind = update.sessionUpdate
  return kind === 'user_message_chunk' || kind === 'agent_message_chunk' || kind === 'agent_thought_chunk' ? kind : null
}

/**
 * Auxiliary updates (subagents, compaction, notices, display terminals) are
 * transparent to the connection's open live message and buffered replay entry:
 * ending the open message on each would chop streamed assistant text into
 * separate bubbles; v2 chunks resume under the same messageId.
 */
export function isTransparentUpdate(update: AcpSessionUpdate): boolean {
  const kind = update.sessionUpdate
  return (
    kind === 'subagent_update' ||
    kind === 'session_message' ||
    kind === 'compaction_update' ||
    kind === 'compaction_summary_chunk' ||
    kind === 'notice' ||
    kind === 'plan_update' ||
    kind === 'plan_removed' ||
    kind === 'terminal_update' ||
    kind === 'terminal_output_chunk'
  )
}

/**
 * The v2 form of an engine session update, or undefined when v2 has no counterpart.
 * Chunk updates need the id of the message they belong to: v1 allows none, v2
 * requires one. Update kinds without a v2 counterpart throw rather than
 * silently vanishing.
 */
export function toV2SessionUpdate(
  update: AcpSessionUpdate,
  chunkMessageId: string | undefined
): v2.SessionUpdate | undefined {
  switch (update.sessionUpdate) {
    case 'user_message_chunk':
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      if (chunkMessageId === undefined) {
        throw new Error(`An ACP v2 ${update.sessionUpdate} needs a messageId`)
      }
      return {
        sessionUpdate: update.sessionUpdate,
        messageId: chunkMessageId,
        content: update.content
      } as v2.SessionUpdate
    }
    case 'tool_call':
    case 'tool_call_update': {
      // v2 has no first-report variant: a v1 tool_call is the first
      // tool_call_update of that tool call. The fields share their shape;
      // the brands of the two schema versions' unions do not. Diff content
      // needs a real translation: the versions' diff shapes differ, and a
      // passthrough would be silently dropped by the v2 schema.
      const { sessionUpdate: _kind, content, ...fields } = update
      return {
        sessionUpdate: 'tool_call_update',
        ...fields,
        ...(content != null ? { content: content.map(toV2ToolCallContent) } : {})
      } as v2.SessionUpdate
    }
    case 'available_commands_update':
      return { sessionUpdate: update.sessionUpdate, availableCommands: toV2AvailableCommands(update.availableCommands) }
    case 'config_option_update':
      return { sessionUpdate: update.sessionUpdate, configOptions: toV2ConfigOptions(update.configOptions) }
    case 'terminal_update':
    case 'terminal_output_chunk':
      return update
    case 'plan_update':
    case 'plan_removed':
    case 'session_info_update':
    case 'usage_update':
    case 'compaction_update':
    case 'compaction_summary_chunk':
    case 'notice':
    case 'subagent_update':
    case 'session_message':
      // The v1-unstable and v2-unstable shapes of these updates are compatible.
      return update as v2.SessionUpdate
    default:
      throw new Error(
        `pi-acp: no ACP v2 translation for ${(update as { sessionUpdate: string }).sessionUpdate} session update`
      )
  }
}

/** Cap on the old+new text a diff patch is built from; larger edits ship the change paths without a patch, which clients must handle anyway. */
const MAX_DIFF_PATCH_CHARS = 64 * 1024

/**
 * The v2 form of a v1 tool-call content item. Only diffs differ between the
 * versions; the other kinds the engine emits share their shape.
 */
function toV2ToolCallContent(content: ToolCallContent): v2.ToolCallContent {
  return content.type === 'diff' ? toV2Diff(content) : (content as v2.ToolCallContent)
}

/**
 * The v2 form of a v1 structured diff: the file-level change list v2 requires
 * plus, within a size cap, a whole-file unified `git_patch` preserving the
 * visible before/after content.
 */
function toV2Diff(diff: { path: string; oldText?: string | null; newText: string }): v2.ToolCallContent {
  const oldText = diff.oldText ?? null
  const patch = unifiedFilePatch(diff.path, oldText, diff.newText)
  return {
    type: 'diff',
    changes: [{ operation: oldText === null ? 'add' : 'modify', path: diff.path }],
    ...(patch !== undefined ? { patch: { format: 'git_patch', text: patch } } : {})
  } as v2.ToolCallContent
}

/**
 * A valid whole-file unified diff replacing the old text with the new one:
 * one hunk, all `-` old lines then all `+` new lines. Not minimal, but exact
 * and cheap; `undefined` past the size cap.
 */
function unifiedFilePatch(path: string, oldText: string | null, newText: string): string | undefined {
  if ((oldText?.length ?? 0) + newText.length > MAX_DIFF_PATCH_CHARS) return undefined

  const split = (text: string): { lines: string[]; trailingNewline: boolean } => {
    if (text === '') return { lines: [], trailingNewline: true }
    const lines = text.split('\n')
    const trailingNewline = lines[lines.length - 1] === ''
    if (trailingNewline) lines.pop()
    return { lines, trailingNewline }
  }
  const old = split(oldText ?? '')
  const next = split(newText)

  // Unified hunk ranges omit a count of 1; a zero-line side starts at 0.
  const range = (sign: '-' | '+', start: number, count: number): string =>
    `${sign}${start}${count !== 1 ? `,${count}` : ''}`
  const header = `@@ ${range('-', old.lines.length === 0 ? 0 : 1, old.lines.length)} ${range(
    '+',
    next.lines.length === 0 ? 0 : 1,
    next.lines.length
  )} @@`

  const body: string[] = [`--- ${path}`, `+++ ${path}`, header]
  for (const line of old.lines) body.push(`-${line}`)
  if (old.lines.length > 0 && !old.trailingNewline) body.push('\\ No newline at end of file')
  for (const line of next.lines) body.push(`+${line}`)
  if (next.lines.length > 0 && !next.trailingNewline) body.push('\\ No newline at end of file')
  return body.join('\n') + '\n'
}

/** v2 names the id of a config option `configId`; v1 calls it `id`. */
export function toV2ConfigOptions(options: readonly SessionConfigOption[]): v2.SessionConfigOption[] {
  return options.map(option => {
    const { id, ...rest } = option
    return { ...rest, configId: id } as v2.SessionConfigOption
  })
}

/** v2 tags commands with `type: "command"` and free-text input with `type: "text"`. */
export function toV2AvailableCommands(commands: readonly AvailableCommand[]): v2.AvailableCommand[] {
  return commands.map(({ input, ...command }) => ({
    type: 'command',
    ...command,
    ...(input != null ? { input: { type: 'text', hint: input.hint } } : {})
  }))
}

/**
 * The v1 initialize request the engine serves for a v2 one. Terminal auth and
 * the terminal-output meta stay off: the v2 surface does not advertise the
 * `auth/login`/`auth/logout` methods or v2 terminal updates they would
 * require, so a v2 client must configure pi credentials out of band.
 * Subagents, by contrast, are baseline v2 (no client capability exists), so
 * every v2 connection opts the engine in.
 */
export function v1InitializeRequest(params: v2.InitializeRequest): InitializeRequest {
  const elicitation = params.capabilities?.elicitation
  return {
    protocolVersion: 1,
    clientInfo: params.info,
    clientCapabilities: {
      ...(elicitation?.form != null ? { elicitation: { form: elicitation.form } } : {}),
      plan: {},
      session: { compaction: {}, notices: {}, configOptions: { boolean: {} } },
      subagents: {}
    }
  }
}

/** The v2 initialize response: only the session surface this adapter backs. */
export function toV2InitializeResponse(response: InitializeResponse): v2.InitializeResponse {
  const info = response.agentInfo ?? { name: 'pi-acp', version: '0.0.0' }
  return {
    protocolVersion: v2.PROTOCOL_VERSION,
    info: { name: info.name, title: info.title ?? info.name, version: info.version ?? '0.0.0' },
    capabilities: {
      session: {
        prompt: { image: {}, embeddedContext: {} },
        mcp: { stdio: {}, http: {}, acp: {} },
        delete: {},
        fork: {},
        additionalDirectories: {},
        systemPrompt: SYSTEM_PROMPT_CAPABILITY,
        title: {},
        status: {}
      }
    }
  }
}

export function v1NewSessionRequest(params: v2.NewSessionRequest): NewSessionRequest {
  return {
    cwd: params.cwd,
    ...(params.additionalDirectories != null ? { additionalDirectories: params.additionalDirectories } : {}),
    // v1 requires the list; v2 treats an omitted one as empty. Entries are
    // validated and bridged by the engine before any side effect.
    mcpServers: (params.mcpServers ?? []) as NewSessionRequest['mcpServers'],
    ...(params.systemPrompt != null ? { systemPrompt: params.systemPrompt as NewSessionRequest['systemPrompt'] } : {}),
    ...(params._meta != null ? { _meta: params._meta } : {})
  }
}

export function toV2NewSessionResponse(
  response: NewSessionResponse,
  availableCommands?: readonly AvailableCommand[]
): v2.NewSessionResponse {
  return {
    sessionId: response.sessionId,
    ...(response.configOptions != null ? { configOptions: toV2ConfigOptions(response.configOptions) } : {}),
    ...(availableCommands?.length ? { availableCommands: toV2AvailableCommands(availableCommands) } : {}),
    ...(response._meta != null ? { _meta: response._meta } : {})
  }
}

export function v1ForkSessionRequest(params: v2.ForkSessionRequest): ForkSessionRequest {
  return {
    ...v1NewSessionRequest(params),
    sessionId: params.sessionId,
    ...(params.cursorId != null ? { cursorId: params.cursorId } : {})
  }
}

export const toV2ForkSessionResponse: (
  response: ForkSessionResponse,
  availableCommands?: readonly AvailableCommand[]
) => v2.ForkSessionResponse = toV2NewSessionResponse

/**
 * The v1 request a v2 `session/resume` means. v2 replays only when
 * `replayFrom` asks for it: v1 splits that across `session/resume` (no
 * replay) and `session/load` (replays the whole history). Only the `start`
 * cursor exists; any other is rejected rather than silently resumed.
 */
export function v1RestoreSessionRequest(
  params: v2.ResumeSessionRequest
): { method: 'resume'; request: ResumeSessionRequest } | { method: 'load'; request: LoadSessionRequest } {
  const request = {
    sessionId: params.sessionId,
    cwd: params.cwd,
    ...(params.additionalDirectories != null ? { additionalDirectories: params.additionalDirectories } : {}),
    mcpServers: (params.mcpServers ?? []) as LoadSessionRequest['mcpServers'],
    ...(params.systemPrompt != null ? { systemPrompt: params.systemPrompt as LoadSessionRequest['systemPrompt'] } : {}),
    ...(params._meta != null ? { _meta: params._meta } : {})
  }
  if (params.replayFrom == null) return { method: 'resume', request }
  if (params.replayFrom.type === 'start') return { method: 'load', request }
  throw RequestError.invalidParams(
    { replayFrom: params.replayFrom },
    `Replaying from a ${(params.replayFrom as { type: unknown }).type} cursor is not supported`
  )
}

export function toV2ResumeSessionResponse(
  response: ResumeSessionResponse,
  availableCommands?: readonly AvailableCommand[]
): v2.ResumeSessionResponse {
  return {
    ...(response.configOptions != null ? { configOptions: toV2ConfigOptions(response.configOptions) } : {}),
    ...(availableCommands?.length ? { availableCommands: toV2AvailableCommands(availableCommands) } : {}),
    ...(response._meta != null ? { _meta: response._meta } : {})
  }
}

/**
 * The v1 request a v2 `session/set_config_option` means: id (select) and
 * boolean values map onto the engine's config options.
 */
export function v1SetSessionConfigOptionRequest(
  params: v2.SetSessionConfigOptionRequest
): SetSessionConfigOptionRequest {
  if (v2.SetSessionConfigOptionRequest.isId(params)) {
    return {
      sessionId: params.sessionId,
      configId: params.configId,
      value: params.value,
      ...(params._meta != null ? { _meta: params._meta } : {})
    }
  }
  if (v2.SetSessionConfigOptionRequest.isBoolean(params)) {
    return {
      sessionId: params.sessionId,
      configId: params.configId,
      type: 'boolean',
      value: params.value,
      ...(params._meta != null ? { _meta: params._meta } : {})
    }
  }
  throw RequestError.invalidParams({}, `Unsupported value type for config option: ${params.configId}`)
}

export function toV2SetSessionConfigOptionResponse(
  response: SetSessionConfigOptionResponse
): v2.SetSessionConfigOptionResponse {
  return {
    ...(response._meta != null ? { _meta: response._meta } : {}),
    configOptions: toV2ConfigOptions(response.configOptions)
  }
}

export function toV2ListSessionsResponse(response: ListSessionsResponse): v2.ListSessionsResponse {
  return {
    sessions: response.sessions.map(toV2SessionInfo),
    ...(response.nextCursor != null ? { nextCursor: response.nextCursor } : {}),
    ...(response._meta != null ? { _meta: response._meta } : {})
  }
}

function toV2SessionInfo(info: SessionInfo): v2.SessionInfo {
  return {
    sessionId: info.sessionId,
    cwd: info.cwd,
    ...(info.additionalDirectories != null ? { additionalDirectories: [...info.additionalDirectories] } : {}),
    ...(info.title != null ? { title: info.title } : {}),
    ...(info.updatedAt != null ? { updatedAt: info.updatedAt } : {})
  }
}

/**
 * v2 prompt blocks pass through: the block kinds this adapter advertises
 * (text, image, resource link, embedded resource) have the same shape in both
 * versions, and any other kind is rejected by the engine's own validation
 * with an explicit invalid-params error.
 */
export function v1PromptRequest(params: v2.PromptRequest): PromptRequest {
  return { sessionId: params.sessionId, prompt: params.prompt as ContentBlock[] }
}

/** v2 asks about a subject with its own title; v1 asks about the tool call. */
export function toV2PermissionRequest(params: RequestPermissionRequest): v2.RequestPermissionRequest {
  return {
    sessionId: params.sessionId,
    title: params.toolCall.title ?? params.toolCall.name ?? 'Permission request',
    subject: { type: 'tool_call', toolCall: params.toolCall } as v2.RequestPermissionSubject,
    options: params.options,
    ...(params._meta != null ? { _meta: params._meta } : {})
  }
}

/**
 * The v1 answer to a v2 permission response. v2 outcomes v1 does not know
 * mean no approval, which v1 expresses as `cancelled`.
 */
export function toV1PermissionResponse(response: v2.RequestPermissionResponse): RequestPermissionResponse {
  const outcome = response.outcome
  if (outcome.outcome !== 'selected') return { outcome: { outcome: 'cancelled' } }
  return {
    outcome: outcome as Extract<RequestPermissionResponse['outcome'], { outcome: 'selected' }>,
    ...(response._meta != null ? { _meta: response._meta } : {})
  }
}
