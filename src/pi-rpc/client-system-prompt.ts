/**
 * Connection-scoped client system prompt passed to the pi child via env as
 * JSON. Not stored in pi-acp's session map (note that in `append` mode pi
 * records prompt sections in its session `.jsonl` once a turn runs); changing
 * it on resume replaces the live child.
 */
export const CLIENT_SYSTEM_PROMPT_ENV = 'PI_ACP_SYSTEM_PROMPT'

/** System prompt section the adapter extension owns for `append` mode. */
export const CLIENT_SYSTEM_PROMPT_SECTION = 'acp_client_system_prompt'

export type ClientSystemPrompt = {
  readonly mode: 'append' | 'override'
  readonly text: string
}

export function isClientSystemPrompt(value: unknown): value is ClientSystemPrompt {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    ((value as { mode?: unknown }).mode === 'append' || (value as { mode?: unknown }).mode === 'override') &&
    typeof (value as { text?: unknown }).text === 'string'
  )
}

/** Parse the child env config; absent or malformed values mean no client system prompt. */
export function parseClientSystemPromptEnv(raw: string | undefined): ClientSystemPrompt | undefined {
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return isClientSystemPrompt(parsed) ? { mode: parsed.mode, text: parsed.text } : undefined
  } catch {
    return undefined
  }
}

export function clientSystemPromptsEqual(
  a: ClientSystemPrompt | undefined,
  b: ClientSystemPrompt | undefined
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.mode === b.mode && a.text === b.text
}
