import {
  RequestError,
  type SessionSystemPromptCapabilities,
  type SystemPrompt
} from '@agentclientprotocol/sdk/unstable'
import type { ClientSystemPrompt } from '../pi-rpc/client-system-prompt.js'

/** Advertises baseline `append` plus `override` mode for ACP v1 and v2. */
export const SYSTEM_PROMPT_CAPABILITY = {
  mode: { override: {} }
} satisfies SessionSystemPromptCapabilities

/**
 * Cap on the UTF-8 JSON payload passed via `PI_ACP_SYSTEM_PROMPT` so a valid
 * request never exceeds Linux's 128 KiB per-env-var `execve` limit or Windows
 * `cmd.exe`'s 8,191-character environment limit after a live child has already
 * been retired.
 */
export const MAX_CLIENT_SYSTEM_PROMPT_ENV_BYTES = 64 * 1024
export const MAX_CLIENT_SYSTEM_PROMPT_ENV_BYTES_WIN32 = 8_000

export function maxClientSystemPromptEnvBytes(platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? MAX_CLIENT_SYSTEM_PROMPT_ENV_BYTES_WIN32 : MAX_CLIENT_SYSTEM_PROMPT_ENV_BYTES
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validate and normalize an ACP `systemPrompt` payload synchronously at request admission. */
export function normalizeClientSystemPrompt(
  raw: SystemPrompt | null | undefined,
  maxBytes = maxClientSystemPromptEnvBytes()
): ClientSystemPrompt | undefined {
  if (raw == null) return undefined
  if (!isRecord(raw)) {
    throw RequestError.invalidParams({ reason: 'INVALID_SYSTEM_PROMPT' }, 'systemPrompt must be an object.')
  }
  const { mode, content } = raw
  if (mode !== 'append' && mode !== 'override') {
    throw RequestError.invalidParams(
      { reason: 'UNSUPPORTED_SYSTEM_PROMPT_MODE', mode },
      `Unsupported systemPrompt mode: ${String(mode)}. Supported modes are "append" and "override".`
    )
  }
  if (!Array.isArray(content) || content.length === 0) {
    throw RequestError.invalidParams(
      { reason: 'INVALID_SYSTEM_PROMPT_CONTENT' },
      'systemPrompt.content must be a non-empty array of text content blocks.'
    )
  }
  const parts: string[] = []
  for (const [index, block] of content.entries()) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') {
      throw RequestError.invalidParams(
        { reason: 'UNSUPPORTED_SYSTEM_PROMPT_BLOCK', index },
        `systemPrompt.content[${index}] must be a text content block.`
      )
    }
    parts.push(block.text)
  }
  const normalized: ClientSystemPrompt = { mode, text: parts.join('\n\n') }
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > maxBytes) {
    throw RequestError.invalidParams(
      { reason: 'SYSTEM_PROMPT_TOO_LARGE', maxBytes },
      `systemPrompt exceeds the maximum encoded size of ${maxBytes} bytes.`
    )
  }
  return normalized
}
