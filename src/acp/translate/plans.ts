import { posix, win32 } from 'node:path'
import type { PlanEntry, PlanEntryPriority, PlanEntryStatus, SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { hasControlChar } from '../paths.js'

export const ACP_PLAN_TOOL_NAME = 'acp_plan'
export const DEFAULT_PLAN_ID = 'plan'
const MAX_PLAN_ID_LENGTH = 128
const MAX_PLAN_ENTRIES = 200

const VALID_STATUSES = new Set<PlanEntryStatus>(['pending', 'in_progress', 'completed'])
const VALID_PRIORITIES = new Set<PlanEntryPriority>(['high', 'medium', 'low'])

export type AcpPlanDetails =
  | { kind: 'acp_plan'; type: 'items'; planId: string; entries: PlanEntry[] }
  | { kind: 'acp_plan'; type: 'markdown'; planId: string; content: string; path?: string }
  | { kind: 'acp_plan'; type: 'remove'; planId: string }

export const ACP_PLAN_TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    type: {
      type: 'string',
      enum: ['items', 'markdown', 'remove'],
      description:
        'Plan action: "items" replaces a checklist plan (empty entries removes it), "markdown" replaces a Markdown plan, and "remove" dismisses a plan.'
    },
    planId: {
      type: 'string',
      description: 'Optional plan identifier within the session (defaults to "plan").'
    },
    entries: {
      type: 'array',
      description: 'Complete list of checklist items (required when type is "items").',
      items: {
        type: 'object',
        properties: {
          content: { type: 'string', minLength: 1, description: 'Task description.' },
          status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
          priority: { type: 'string', enum: ['high', 'medium', 'low'], description: 'Defaults to "medium".' }
        },
        required: ['content', 'status'],
        additionalProperties: false
      }
    },
    content: {
      type: 'string',
      description: 'Complete Markdown plan content (required when type is "markdown").'
    },
    path: {
      type: 'string',
      description: 'Optional file path holding the Markdown plan (relative paths resolve against the session cwd).'
    }
  },
  required: ['type'],
  additionalProperties: false
} as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizePlanId(raw: unknown): string {
  if (raw === undefined || raw === null) return DEFAULT_PLAN_ID
  if (typeof raw !== 'string') throw new Error('acp_plan planId must be a string')
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_PLAN_ID_LENGTH || hasControlChar(trimmed)) {
    throw new Error(
      `acp_plan planId must be a non-empty string up to ${MAX_PLAN_ID_LENGTH} chars without control chars`
    )
  }
  return trimmed
}

export function isNativeAbsolutePath(value: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!value || hasControlChar(value)) return false
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(value) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(value)
  }
  return value.startsWith('/')
}

export function resolvePlanPath(
  raw: unknown,
  cwd: string | undefined,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (typeof raw !== 'string' || !raw || !raw.trim() || hasControlChar(raw)) return undefined
  if (isNativeAbsolutePath(raw, platform)) return raw
  if (!cwd || !isNativeAbsolutePath(cwd, platform)) return undefined
  if (platform !== 'win32' && /(?:^|\/)\.\.(?:\/|$)/.test(cwd)) {
    return `${cwd.endsWith('/') ? cwd : `${cwd}/`}${raw}`
  }
  const resolved = (platform === 'win32' ? win32.resolve : posix.resolve)(cwd, raw)
  return isNativeAbsolutePath(resolved, platform) ? resolved : undefined
}

function validatePlanPath(raw: unknown, cwd: string | undefined, platform: NodeJS.Platform): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new Error('acp_plan path must be a string')
  if (!raw || !raw.trim() || hasControlChar(raw)) {
    throw new Error('acp_plan path must be non-empty without control chars')
  }
  if (!resolvePlanPath(raw, cwd, platform)) {
    throw new Error('acp_plan path must be an absolute path')
  }
  return raw
}

function normalizeEntries(raw: unknown): PlanEntry[] {
  if (!Array.isArray(raw)) throw new Error('acp_plan type "items" requires an entries array')
  if (raw.length > MAX_PLAN_ENTRIES) {
    throw new Error(`acp_plan entries cannot exceed ${MAX_PLAN_ENTRIES} items`)
  }
  const entries: PlanEntry[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!isRecord(item)) throw new Error(`acp_plan entries[${i}] must be an object`)
    if (typeof item.content !== 'string' || !item.content.trim()) {
      throw new Error(`acp_plan entries[${i}].content must be a non-empty string`)
    }
    if (typeof item.status !== 'string' || !VALID_STATUSES.has(item.status as PlanEntryStatus)) {
      throw new Error(`acp_plan entries[${i}].status must be "pending", "in_progress", or "completed"`)
    }
    let priority: PlanEntryPriority = 'medium'
    if (item.priority !== undefined && item.priority !== null) {
      if (typeof item.priority !== 'string' || !VALID_PRIORITIES.has(item.priority as PlanEntryPriority)) {
        throw new Error(`acp_plan entries[${i}].priority must be "high", "medium", or "low"`)
      }
      priority = item.priority as PlanEntryPriority
    }
    entries.push({
      content: item.content.trim(),
      status: item.status as PlanEntryStatus,
      priority
    })
  }
  return entries
}

function parseAcpPlan(
  params: unknown,
  cwd: string | undefined,
  strictPath: boolean,
  platform: NodeJS.Platform
): AcpPlanDetails {
  if (!isRecord(params)) throw new Error('acp_plan requires an object parameter')
  const planId = normalizePlanId(params.planId)
  const type = params.type

  if (type === 'items') {
    return { kind: 'acp_plan', type: 'items', planId, entries: normalizeEntries(params.entries) }
  }
  if (type === 'markdown') {
    if (typeof params.content !== 'string' || !params.content.trim()) {
      throw new Error('acp_plan type "markdown" requires non-empty content')
    }
    let path: string | undefined
    if (strictPath) {
      path = validatePlanPath(params.path, cwd, platform)
    } else if (typeof params.path === 'string' && params.path && params.path.trim() && !hasControlChar(params.path)) {
      path = params.path
    }
    return {
      kind: 'acp_plan',
      type: 'markdown',
      planId,
      content: params.content,
      ...(path ? { path } : {})
    }
  }
  if (type === 'remove') {
    return { kind: 'acp_plan', type: 'remove', planId }
  }
  throw new Error('acp_plan type must be "items", "markdown", or "remove"')
}

/** Validate `acp_plan` tool parameters inside Pi and return normalized durable details. */
export function validateAcpPlanInput(
  params: unknown,
  cwd?: string,
  platform: NodeJS.Platform = process.platform
): AcpPlanDetails {
  return parseAcpPlan(params, cwd, true, platform)
}

export function formatAcpPlanSummary(details: AcpPlanDetails): string {
  if (details.type === 'remove') return `Removed plan "${details.planId}".`
  if (details.type === 'markdown') {
    return `Updated markdown plan "${details.planId}"${details.path ? ` (${details.path})` : ''}.`
  }
  if (details.entries.length === 0) return `Cleared plan "${details.planId}".`
  const noun = details.entries.length === 1 ? 'entry' : 'entries'
  return `Updated plan "${details.planId}" (${details.entries.length} ${noun}).`
}

/**
 * Defensively parse persisted or live `acp_plan` tool result details.
 * Returns `null` on malformed data so corrupt history never breaks a turn or load.
 */
export function parseAcpPlanDetails(details: unknown): AcpPlanDetails | null {
  if (!isRecord(details) || details.kind !== 'acp_plan') return null
  try {
    return parseAcpPlan(details, undefined, false, process.platform)
  } catch {
    return null
  }
}

export type AcpPlanUpdateOptions = {
  cwd?: string
  supportsPlanOperations: boolean
  activeLegacyPlanId?: string | null
  platform?: NodeJS.Platform
}

export type AcpPlanUpdateResult = {
  update: SessionUpdate | null
  nextActiveLegacyPlanId: string | null
}

export function acpPlanUpdateFromDetails(details: unknown, options: AcpPlanUpdateOptions): AcpPlanUpdateResult {
  const activeLegacyPlanId = options.activeLegacyPlanId ?? null
  const parsed = parseAcpPlanDetails(details)
  return parsed ? toAcpPlanSessionUpdate(parsed, options) : { update: null, nextActiveLegacyPlanId: activeLegacyPlanId }
}

/**
 * Map validated `acp_plan` details to the ACP session update allowed by the
 * client's negotiated plan capabilities (v1 `clientCapabilities.plan` or v2 baseline).
 */
export function toAcpPlanSessionUpdate(details: AcpPlanDetails, options: AcpPlanUpdateOptions): AcpPlanUpdateResult {
  const { cwd, supportsPlanOperations, activeLegacyPlanId = null, platform = process.platform } = options

  if (supportsPlanOperations) {
    if (details.type === 'remove') {
      return {
        update: { sessionUpdate: 'plan_removed', planId: details.planId },
        nextActiveLegacyPlanId: activeLegacyPlanId
      }
    }
    if (details.type === 'items') {
      if (details.entries.length === 0) {
        return {
          update: { sessionUpdate: 'plan_removed', planId: details.planId },
          nextActiveLegacyPlanId: activeLegacyPlanId
        }
      }
      return {
        update: {
          sessionUpdate: 'plan_update',
          plan: { type: 'items', planId: details.planId, entries: details.entries }
        },
        nextActiveLegacyPlanId: activeLegacyPlanId
      }
    }
    const resolvedPath = details.path !== undefined ? resolvePlanPath(details.path, cwd, platform) : undefined
    return {
      update: {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'markdown',
          planId: details.planId,
          content: details.content,
          ...(resolvedPath ? { path: resolvedPath } : {})
        }
      },
      nextActiveLegacyPlanId: activeLegacyPlanId
    }
  }

  // Legacy v1 client without `clientCapabilities.plan`: never send `plan_update` or `plan_removed`.
  if (details.type === 'markdown') {
    return {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `\n\n${details.content}\n\n` }
      },
      nextActiveLegacyPlanId: activeLegacyPlanId
    }
  }
  if (details.type === 'items' && details.entries.length > 0) {
    return {
      update: { sessionUpdate: 'plan', entries: details.entries },
      nextActiveLegacyPlanId: details.planId
    }
  }
  const ownsSlot =
    details.planId === activeLegacyPlanId || (activeLegacyPlanId === null && details.planId === DEFAULT_PLAN_ID)
  return ownsSlot
    ? { update: { sessionUpdate: 'plan', entries: [] }, nextActiveLegacyPlanId: null }
    : { update: null, nextActiveLegacyPlanId: activeLegacyPlanId }
}
