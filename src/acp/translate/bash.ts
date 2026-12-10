import type { ToolCallContent } from '@agentclientprotocol/sdk/unstable'

type BashCommandRecord = {
  command?: unknown
  cmd?: unknown
  args?: BashCommandRecord
  input?: BashCommandRecord
  rawInput?: BashCommandRecord
  toolInput?: BashCommandRecord
  details?: BashCommandRecord
}

type BashResultRecord = {
  content?: unknown
  details?: unknown
  stdout?: unknown
  stderr?: unknown
  output?: unknown
  exitCode?: unknown
  code?: unknown
}

export function isBashTool(toolName: string): boolean {
  return toolName.toLowerCase() === 'bash'
}

export function bashCommand(value: unknown): string | undefined {
  const record = value as BashCommandRecord | null | undefined
  const command =
    record?.command ??
    record?.cmd ??
    record?.args?.command ??
    record?.args?.cmd ??
    record?.input?.command ??
    record?.input?.cmd ??
    record?.rawInput?.command ??
    record?.rawInput?.cmd ??
    record?.toolInput?.command ??
    record?.toolInput?.cmd ??
    record?.details?.command ??
    record?.details?.cmd

  return typeof command === 'string' && command.trim() ? command : undefined
}

/** stdout/stderr/exitCode extracted from a pi result's `details`/top-level fields only (never content blocks). */
export function bashResultFields(result: unknown): { stdout?: string; stderr?: string; exitCode?: number } {
  const record = result as BashResultRecord | null | undefined
  const details = record?.details as BashResultRecord | null | undefined
  const stdout =
    (typeof details?.stdout === 'string' ? details.stdout : undefined) ??
    (typeof record?.stdout === 'string' ? record.stdout : undefined) ??
    (typeof details?.output === 'string' ? details.output : undefined) ??
    (typeof record?.output === 'string' ? record.output : undefined)
  const stderr =
    (typeof details?.stderr === 'string' ? details.stderr : undefined) ??
    (typeof record?.stderr === 'string' ? record.stderr : undefined)
  const exitCode =
    (typeof details?.exitCode === 'number' ? details.exitCode : undefined) ??
    (typeof record?.exitCode === 'number' ? record.exitCode : undefined) ??
    (typeof details?.code === 'number' ? details.code : undefined) ??
    (typeof record?.code === 'number' ? record.code : undefined)
  return { stdout, stderr, exitCode }
}

/** stdout/stderr from `details`/top-level fields only (never content blocks). */
function bashDetailsText(result: unknown): string {
  const { stdout, stderr } = bashResultFields(result)
  return [stdout, stderr].filter((part): part is string => typeof part === 'string' && part.length > 0).join('\n')
}

export function bashResultText(result: unknown): string {
  const record = result as BashResultRecord | null | undefined
  const content = record?.content
  if (Array.isArray(content)) {
    const texts = content
      .map(c => {
        const block = c as { type?: unknown; text?: unknown }
        return block.type === 'text' && typeof block.text === 'string' ? block.text : ''
      })
      .filter(Boolean)
    if (texts.length) return texts.join('')
  }

  return bashDetailsText(result)
}

export function bashExitCode(result: unknown, isError: boolean): number {
  const { exitCode } = bashResultFields(result)
  return exitCode ?? (isError ? 1 : 0)
}

export type BashOutputSnapshot = {
  text: string
  truncated?: boolean
  totalBytes?: number
}

function readTruncation(result: unknown, textByteLength: number): { truncated: boolean; totalBytes?: number } {
  const record = result as
    | {
        truncation?: { truncated?: unknown; totalBytes?: unknown } | null
        details?: { truncation?: { truncated?: unknown; totalBytes?: unknown } | null } | null
      }
    | null
    | undefined
  const trunc = record?.truncation ?? record?.details?.truncation
  if (!trunc || trunc.truncated !== true) return { truncated: false }
  const totalBytes =
    typeof trunc.totalBytes === 'number' && Number.isSafeInteger(trunc.totalBytes) && trunc.totalBytes >= textByteLength
      ? trunc.totalBytes
      : undefined
  return totalBytes === undefined ? { truncated: true } : { truncated: true, totalBytes }
}

export function bashOutputSnapshot(result: unknown, text: string = bashResultText(result)): BashOutputSnapshot {
  const { truncated, totalBytes } = readTruncation(result, Buffer.byteLength(text, 'utf8'))
  if (!truncated) return { text }
  return totalBytes === undefined ? { text, truncated: true } : { text, truncated: true, totalBytes }
}

type BashOutputUpdate = { kind: 'append'; data: string } | { kind: 'replace'; data: string }

function computeBashOutputStep(previous: BashOutputSnapshot | undefined, next: BashOutputSnapshot): BashOutputUpdate {
  if (!previous) {
    return next.truncated ? { kind: 'replace', data: next.text } : { kind: 'append', data: next.text }
  }
  const isPrefix = next.text.startsWith(previous.text)
  const hasByteGap = Boolean(
    previous.truncated &&
    next.truncated &&
    previous.totalBytes !== undefined &&
    next.totalBytes !== undefined &&
    next.totalBytes > previous.totalBytes &&
    next.totalBytes - previous.totalBytes >
      (isPrefix ? Buffer.byteLength(next.text.slice(previous.text.length), 'utf8') : 0)
  )
  if (!hasByteGap) {
    if (next.text === previous.text) return { kind: 'append', data: '' }
    if (isPrefix && (!next.truncated || (previous.truncated && previous.text.length > 0))) {
      return { kind: 'append', data: next.text.slice(previous.text.length) }
    }
  }
  return { kind: 'replace', data: next.text }
}

export function bashOutputDelta(previous: BashOutputSnapshot | undefined, next: BashOutputSnapshot): string {
  if (!previous) return next.text
  const step = computeBashOutputStep(previous, next)
  if (step.kind === 'replace' && next.truncated) {
    if (
      previous.truncated === true &&
      previous.text === '' &&
      next.text !== '' &&
      previous.totalBytes !== undefined &&
      next.totalBytes !== undefined &&
      next.totalBytes - previous.totalBytes === Buffer.byteLength(next.text, 'utf8')
    ) {
      return next.text
    }
    return ''
  }
  return step.data
}

/**
 * Classifies a bash snapshot transition for ACP v2 display terminals: clean
 * incremental growth emits a `terminal_output_chunk` (`append`), while
 * truncation gaps or discontinuities fall back to an authoritative
 * `terminal_update.output` replacement (`replace`).
 */
export function bashOutputUpdate(previous: BashOutputSnapshot | undefined, next: BashOutputSnapshot): BashOutputUpdate {
  return computeBashOutputStep(previous, next)
}

/** Encode terminal UTF-8 text verbatim (preserving CRLF) as base64 for ACP v2 terminals. */
export function encodeTerminalOutputBase64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

export function bashTerminalContent(toolCallId: string): ToolCallContent[] {
  return [{ type: 'terminal', terminalId: toolCallId }] satisfies ToolCallContent[]
}

function fencedConsoleContent(text: string): ToolCallContent {
  let longestBacktickRun = 0
  for (const match of text.matchAll(/`+/g)) longestBacktickRun = Math.max(longestBacktickRun, match[0].length)
  const fence = '`'.repeat(Math.max(3, longestBacktickRun + 1))
  const closingSeparator = text.endsWith('\n') ? '' : '\n'

  return {
    type: 'content',
    content: { type: 'text', text: `${fence}console\n${text}${closingSeparator}${fence}` }
  } satisfies ToolCallContent
}

/**
 * Standard ACP content for bash output when the client did not negotiate the
 * `_meta.terminal_output` extension. One ordered pass over the result's
 * content blocks: text is fenced in place and images stay standard image
 * content, so a `[image, text, image]` result keeps its source order. Text is
 * preserved verbatim inside a fence longer than every backtick run it contains.
 * Details stdout/stderr are used only when the content array supplied no text
 * at all (e.g. pi `!command` bashExecution records).
 */
export function bashOrderedContent(result: unknown): ToolCallContent[] {
  const record = result as { content?: unknown } | null | undefined
  const out: ToolCallContent[] = []
  let textRun = ''
  let sawContentText = false

  const flushTextRun = () => {
    if (textRun.length > 0) out.push(fencedConsoleContent(textRun))
    textRun = ''
  }

  if (Array.isArray(record?.content)) {
    for (const raw of record.content) {
      const block = raw as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown } | null
      if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
        sawContentText = true
        textRun += block.text
      } else if (block?.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
        flushTextRun()
        out.push({
          type: 'content',
          content: { type: 'image', data: block.data, mimeType: block.mimeType }
        } satisfies ToolCallContent)
      }
    }
    flushTextRun()
  }

  if (!sawContentText) {
    const fallback = bashDetailsText(result)
    if (fallback.length > 0) out.unshift(fencedConsoleContent(fallback))
  }

  return out
}

export function bashTerminalInfoMeta(toolCallId: string, cwd: string) {
  // Negotiating clients can render ACP `execute` tools as display-only
  // terminals using terminal content plus metadata. See ACP execute tool schema:
  // https://agentclientprotocol.com/protocol/schema#param-execute
  return { terminal_info: { terminal_id: toolCallId, cwd } }
}

export function bashTerminalOutputMeta(toolCallId: string, data: string) {
  return { terminal_output: { terminal_id: toolCallId, data } }
}

export function bashTerminalExitMeta(toolCallId: string, exitCode: number) {
  return { terminal_exit: { terminal_id: toolCallId, exit_code: exitCode, signal: null } }
}
