import { RequestError, type ToolCallContent, type SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { AcpSessionNotification, AcpSessionUpdate } from './client.js'
import { isWireAbsolutePath } from './paths.js'
import { replayEntryId, replayUpdate } from './replay-entry-id.js'
import type { PiAcpSession } from './session.js'
import {
  translateAssistantContent,
  translateCustomMessageContent,
  translateUserContent
} from './translate/pi-messages.js'
import { toolResultImageBlocks, toolResultToolCallContent } from './translate/pi-tools.js'
import { ACP_PLAN_TOOL_NAME, parseAcpPlanDetails, toAcpPlanSessionUpdate } from './translate/plans.js'
import { PiSessionEntriesError, walkActiveEntryBranch } from './translate/entry-walk.js'
import { toToolCallLocations, toToolKind } from './translate/tool-calls.js'
import {
  bashCommand,
  bashExitCode,
  bashOrderedContent,
  bashResultText,
  bashTerminalContent,
  bashTerminalExitMeta,
  bashTerminalInfoMeta,
  bashTerminalOutputMeta,
  encodeTerminalOutputBase64,
  isBashTool
} from './translate/bash.js'

type ReplayOptions = {
  session: PiAcpSession
  cwd: string
  supportsTerminalOutputMeta: boolean
  supportsDisplayTerminals?: boolean
  supportsPlanOperations?: boolean
  assertActive(): void
  sendUpdate(update: AcpSessionNotification): Promise<void>
  consumeBufferedLiveUpdates?: (updates: readonly AcpSessionUpdate[]) => boolean
}

/**
 * Attach the retained entry's identity to one of its chunk updates, so the
 * v2 chain can group the entry into a single message (see replayEntryId).
 */
function ofEntry(entryId: string, update: SessionUpdate): SessionUpdate {
  ;(update as SessionUpdate & { [replayEntryId]?: string })[replayEntryId] = entryId
  return update
}

function markReplayed(update: AcpSessionUpdate): AcpSessionUpdate {
  ;(update as AcpSessionUpdate & { [replayUpdate]?: boolean })[replayUpdate] = true
  return update
}

export async function replaySessionHistory({
  session,
  cwd,
  supportsTerminalOutputMeta,
  supportsDisplayTerminals = false,
  supportsPlanOperations = false,
  assertActive,
  sendUpdate,
  consumeBufferedLiveUpdates
}: ReplayOptions): Promise<void> {
  const emitReplayed = (notification: AcpSessionNotification): Promise<void> =>
    sendUpdate({ sessionId: notification.sessionId, update: markReplayed(notification.update) })
  const validCwd = isWireAbsolutePath(cwd) ? cwd : undefined
  const emitReplayTerminalStart = async (terminalId: string, command: string | undefined): Promise<void> => {
    if (!supportsDisplayTerminals) return
    await emitReplayed({
      sessionId: session.sessionId,
      update: {
        sessionUpdate: 'terminal_update',
        terminalId,
        ...(command ? { command } : {}),
        ...(validCwd ? { cwd: validCwd } : {})
      }
    })
  }
  const replayBashCardFields = (terminalId: string) =>
    supportsDisplayTerminals
      ? { content: bashTerminalContent(terminalId) }
      : supportsTerminalOutputMeta
        ? { content: bashTerminalContent(terminalId), _meta: bashTerminalInfoMeta(terminalId, cwd) }
        : {}
  const closeOpenToolCall = async (toolCallId: string, metadata: { isBash: boolean }): Promise<void> => {
    const explanation: ToolCallContent = {
      type: 'content',
      content: {
        type: 'text',
        text: 'No result was recorded for this tool call; the session ended before it completed.'
      }
    }
    if (metadata.isBash && supportsDisplayTerminals) {
      await emitReplayed({
        sessionId: session.sessionId,
        update: {
          sessionUpdate: 'terminal_update',
          terminalId: toolCallId,
          exitStatus: {}
        }
      })
      await emitReplayed({
        sessionId: session.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'failed',
          content: [...bashTerminalContent(toolCallId), explanation]
        }
      })
      return
    }
    const terminalSettlement = metadata.isBash && supportsTerminalOutputMeta
    await emitReplayed({
      sessionId: session.sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'failed',
        content: terminalSettlement ? [...bashTerminalContent(toolCallId), explanation] : [explanation],
        ...(terminalSettlement ? { _meta: bashTerminalExitMeta(toolCallId, 1) } : {})
      }
    })
  }
  const proc = session.proc
  // Replay the complete raw active-branch history via pi's get_entries
  // (available on every supported pi version): unlike get_messages it
  // retains pre-compaction conversation. Capture the session's
  // custom-message sequence and legacy checklist hold boundary at the exact
  // get_entries response boundary so events written after that response
  // cannot be mistaken for entries in its snapshot.
  const legacyPlanHold = !supportsPlanOperations ? session.beginLegacyPlanLoadHold() : null
  try {
    let customMessageBoundary = session.currentCustomMessageSequence()
    let heldBoundary = 0
    const stopCapture = session.capturePublishedCustomMessagesForLoad()
    let entryData: unknown
    let publishedCustomMessages: ReturnType<typeof stopCapture>
    try {
      entryData = await proc.getEntries(() => {
        customMessageBoundary = session.currentCustomMessageSequence()
        heldBoundary = legacyPlanHold?.currentLength() ?? 0
      })
    } finally {
      publishedCustomMessages = stopCapture()
    }
    assertActive()

    let entries: ReturnType<typeof walkActiveEntryBranch>
    try {
      entries = walkActiveEntryBranch(entryData)
    } catch (error) {
      if (error instanceof PiSessionEntriesError) {
        throw RequestError.internalError({}, `Cannot replay session history: ${error.message}`)
      }
      throw error
    }

    // Conversation records on the active branch, in order. `message` entries
    // carry pi AgentMessages directly; `custom_message` entries are
    // normalized to the CustomMessage shape live `message_end` events use so
    // custom-identity reconciliation sees one consistent format. Internal
    // entries (compaction, branch_summary, thinking/model changes, labels,
    // session_info, extension custom state) are not conversation: the
    // original pre-compaction messages remain on the path, so replaying
    // compaction summaries as well would duplicate history.
    const records: Array<{ entryId: string; message: Record<string, unknown> }> = []
    for (const entry of entries) {
      if (entry.type === 'message' && entry.message && typeof entry.message === 'object') {
        records.push({ entryId: entry.id, message: entry.message as Record<string, unknown> })
      } else if (entry.type === 'custom_message') {
        records.push({
          entryId: entry.id,
          message: {
            role: 'custom',
            customType: entry.customType,
            content: entry.content,
            display: entry.display,
            details: entry.details,
            timestamp: entry.timestamp
          }
        })
      }
    }

    const skippedCustomMessages = session.reconcileLoadedCustomMessages(
      records.map(record => record.message),
      customMessageBoundary,
      publishedCustomMessages
    )

    const replayedToolCallIds = new Set<string>()
    const settledToolCallIds = new Set<string>()
    // Assistant tool calls that never see a durable toolResult on the
    // branch; closed as failed after the walk (see below).
    const openToolCalls = new Map<string, { isBash: boolean }>()
    const suppressedPlanToolCallIds = new Set<string>()
    const preindexedPlanToolCallIds = new Set<string>()
    const seenResultIds = new Set<string>()
    for (const { message: m } of records) {
      if (m?.role === 'toolResult' && typeof m.toolCallId === 'string' && m.toolCallId) {
        if (seenResultIds.has(m.toolCallId)) continue
        seenResultIds.add(m.toolCallId)
        if (m.toolName === ACP_PLAN_TOOL_NAME) {
          preindexedPlanToolCallIds.add(m.toolCallId)
        }
      }
    }
    let activeLegacyPlanId: string | null = null

    for (const [index, { entryId, message: m }] of records.entries()) {
      const published = skippedCustomMessages.get(index)
      if (published) {
        await Promise.all(published.deliveries)
        assertActive()
        // On v2 replay, live updates arriving during get_entries are buffered
        // rather than delivered; consume the buffered live copy and emit the
        // retained replay:<entryId> upsert before replay_complete instead.
        if (!consumeBufferedLiveUpdates?.(published.updates)) {
          continue
        }
      }
      const role = String(m?.role ?? '')

      if (role === 'user') {
        for (const block of translateUserContent(m?.content)) {
          await emitReplayed({
            sessionId: session.sessionId,
            update: ofEntry(entryId, {
              sessionUpdate: 'user_message_chunk',
              content:
                block.kind === 'text'
                  ? { type: 'text', text: block.text }
                  : { type: 'image', data: block.data, mimeType: block.mimeType }
            })
          })
        }
        continue
      }

      if (role === 'assistant') {
        for (const block of translateAssistantContent(m?.content)) {
          if (block.kind === 'text') {
            await emitReplayed({
              sessionId: session.sessionId,
              update: ofEntry(entryId, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: block.text }
              })
            })
            continue
          }

          if (block.kind === 'thinking') {
            await emitReplayed({
              sessionId: session.sessionId,
              update: ofEntry(entryId, {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: block.text }
              })
            })
            continue
          }

          // Reconstruct the tool call from the assistant block; the matching
          // toolResult later upgrades it to its terminal status. Skip duplicates
          // so repeated IDs cannot downgrade a settled call or re-open it.
          if (replayedToolCallIds.has(block.toolCallId) || settledToolCallIds.has(block.toolCallId)) {
            continue
          }
          // The translator's display fallback is not a canonical backend name.
          const source = (
            Array.isArray(m.content)
              ? m.content.find((raw: unknown) => {
                  const call = raw as { type?: unknown; id?: unknown } | null
                  return call?.type === 'toolCall' && call.id === block.toolCallId
                })
              : undefined
          ) as { name?: unknown } | undefined
          const explicitName = typeof source?.name === 'string' && source.name ? source.name : undefined
          if (
            block.toolName === ACP_PLAN_TOOL_NAME ||
            (!explicitName && preindexedPlanToolCallIds.has(block.toolCallId))
          ) {
            replayedToolCallIds.add(block.toolCallId)
            suppressedPlanToolCallIds.add(block.toolCallId)
            continue
          }
          replayedToolCallIds.add(block.toolCallId)
          const isBash = isBashTool(block.toolName)
          openToolCalls.set(block.toolCallId, { isBash })
          const locations = toToolCallLocations(block.toolName, block.rawInput, cwd)
          const cmd = isBash ? bashCommand(block.rawInput) : undefined
          if (isBash) await emitReplayTerminalStart(block.toolCallId, cmd)
          await emitReplayed({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: block.toolCallId,
              ...(explicitName ? { name: explicitName } : {}),
              title: isBash ? (cmd ?? block.toolName) : block.toolName,
              kind: isBash ? 'execute' : toToolKind(block.toolName),
              status: 'pending',
              rawInput: block.rawInput,
              ...(locations ? { locations } : {}),
              ...(isBash ? replayBashCardFields(block.toolCallId) : {})
            }
          })
        }
        continue
      }

      if (role === 'custom') {
        if (m?.display !== true) continue
        for (const block of translateCustomMessageContent(m?.content)) {
          await emitReplayed({
            sessionId: session.sessionId,
            update: ofEntry(entryId, {
              sessionUpdate: 'agent_message_chunk',
              content:
                block.kind === 'text'
                  ? { type: 'text', text: block.text }
                  : { type: 'image', data: block.data, mimeType: block.mimeType }
            })
          })
        }
        continue
      }

      if (role === 'toolResult') {
        const toolName = String(m?.toolName ?? 'tool')
        const toolCallId = typeof m?.toolCallId === 'string' && m.toolCallId ? m.toolCallId : `pi-load-${entryId}`
        if (settledToolCallIds.has(toolCallId)) continue
        const isError = Boolean(m?.isError)
        const alreadyReplayed = replayedToolCallIds.has(toolCallId)
        replayedToolCallIds.add(toolCallId)
        settledToolCallIds.add(toolCallId)
        const openMeta = openToolCalls.get(toolCallId)
        openToolCalls.delete(toolCallId)

        if (toolName === ACP_PLAN_TOOL_NAME || suppressedPlanToolCallIds.has(toolCallId)) {
          suppressedPlanToolCallIds.delete(toolCallId)
          if (openMeta?.isBash) {
            await closeOpenToolCall(toolCallId, openMeta)
          } else if (openMeta) {
            await emitReplayed({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: isError ? 'failed' : 'completed'
              }
            })
          }
          if (!isError) {
            const parsedDetails = parseAcpPlanDetails(m.details)
            if (parsedDetails) {
              if (
                legacyPlanHold &&
                parsedDetails.type !== 'markdown' &&
                typeof m?.toolCallId === 'string' &&
                m.toolCallId
              ) {
                legacyPlanHold.consumeOneBefore(heldBoundary, m.toolCallId, parsedDetails)
              }
              const planResult = toAcpPlanSessionUpdate(parsedDetails, {
                cwd,
                supportsPlanOperations,
                activeLegacyPlanId
              })
              activeLegacyPlanId = planResult.nextActiveLegacyPlanId
              if (planResult.update) {
                await emitReplayed({
                  sessionId: session.sessionId,
                  update:
                    planResult.update.sessionUpdate === 'agent_message_chunk'
                      ? ofEntry(entryId, planResult.update)
                      : planResult.update
                })
              }
            }
          }
          continue
        }

        if (isBashTool(toolName)) {
          const cmd = bashCommand(m)
          if (!alreadyReplayed) {
            await emitReplayTerminalStart(toolCallId, cmd)
            await emitReplayed({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId,
                name: toolName,
                title: cmd ?? toolName,
                kind: 'execute',
                status: 'in_progress',
                ...replayBashCardFields(toolCallId)
              }
            })
          }

          const text = bashResultText(m)
          // Binary image blocks cannot travel through terminal output text;
          // preserve them as standard image content on both bash paths.
          // The generic path keeps text and images in source order.
          const bashImages: ToolCallContent[] = toolResultImageBlocks(m).map(image => ({
            type: 'content',
            content: { type: 'image', data: image.data, mimeType: image.mimeType }
          }))
          if (supportsDisplayTerminals) {
            await emitReplayed({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: 'terminal_update',
                terminalId: toolCallId,
                output: { data: encodeTerminalOutputBase64(text) },
                exitStatus: { exitCode: bashExitCode(m, isError) }
              }
            })
            await emitReplayed({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: isError ? 'failed' : 'completed',
                ...(bashImages.length ? { content: [...bashTerminalContent(toolCallId), ...bashImages] } : {})
              }
            })
            continue
          }
          const genericContent = bashOrderedContent(m)
          await emitReplayed({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: isError ? 'failed' : 'completed',
              ...(supportsTerminalOutputMeta
                ? {
                    ...(bashImages.length ? { content: [...bashTerminalContent(toolCallId), ...bashImages] } : {}),
                    _meta: {
                      ...(text ? bashTerminalOutputMeta(toolCallId, text) : {}),
                      ...bashTerminalExitMeta(toolCallId, bashExitCode(m, isError))
                    }
                  }
                : genericContent.length
                  ? { content: genericContent }
                  : {})
            }
          })
          continue
        }

        if (!alreadyReplayed) {
          // No assistant toolCall block preceded this result (e.g. older
          // session data). Synthesize the initial call so the terminal
          // status transition stays monotonic.
          await emitReplayed({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId,
              ...(typeof m.toolName === 'string' && m.toolName ? { name: m.toolName } : {}),
              title: toolName,
              kind: toToolKind(toolName),
              status: 'in_progress',
              rawInput: null
            }
          })
        }

        const content: ToolCallContent[] = toolResultToolCallContent(m)
        await emitReplayed({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: isError ? 'failed' : 'completed',
            ...(content.length ? { content } : {}),
            rawOutput: m
          }
        })
        continue
      }

      if (role === 'bashExecution') {
        // pi `!command` shell executions: replay as a synthetic execute tool
        // call keyed from the durable entry id.
        const toolCallId = `pi-bash-${entryId}`
        const cancelled = m?.cancelled === true
        const output = bashResultText(m)
        const exitCode = bashExitCode(m, cancelled)
        const failed = cancelled || exitCode !== 0
        const cmd = bashCommand(m)

        await emitReplayTerminalStart(toolCallId, cmd)

        await emitReplayed({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId,
            name: 'bash',
            title: cmd ?? 'bash',
            kind: 'execute',
            status: 'in_progress',
            ...replayBashCardFields(toolCallId)
          }
        })

        if (supportsDisplayTerminals) {
          await emitReplayed({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'terminal_update',
              terminalId: toolCallId,
              output: { data: encodeTerminalOutputBase64(output) },
              exitStatus: { exitCode }
            }
          })
          await emitReplayed({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: failed ? 'failed' : 'completed'
            }
          })
          continue
        }

        await emitReplayed({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: failed ? 'failed' : 'completed',
            ...(supportsTerminalOutputMeta
              ? {
                  _meta: {
                    ...(output ? bashTerminalOutputMeta(toolCallId, output) : {}),
                    ...bashTerminalExitMeta(toolCallId, exitCode)
                  }
                }
              : (() => {
                  const content = bashOrderedContent(m)
                  return content.length ? { content } : {}
                })())
          }
        })
        continue
      }
    }

    // A durable history that ends mid-call has no result to replay; close
    // such calls as failed so clients do not leave them indefinitely pending.
    // Live sessions are unaffected: this runs only on load replay.
    for (const [toolCallId, metadata] of openToolCalls) {
      await closeOpenToolCall(toolCallId, metadata)
    }

    assertActive()

    if (legacyPlanHold) {
      const deliveries = legacyPlanHold.releaseAndDrain(activeLegacyPlanId, update =>
        sendUpdate({ sessionId: session.sessionId, update })
      )
      if (deliveries.length > 0) {
        await Promise.all(deliveries)
      }
    }
  } finally {
    legacyPlanHold?.release()
  }
}
