import test from 'node:test'
import assert from 'node:assert/strict'
import { posix, resolve } from 'node:path'
import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import {
  ACP_PLAN_TOOL_NAME,
  DEFAULT_PLAN_ID,
  acpPlanUpdateFromDetails,
  formatAcpPlanSummary,
  isNativeAbsolutePath,
  parseAcpPlanDetails,
  resolvePlanPath,
  toAcpPlanSessionUpdate,
  validateAcpPlanInput,
  type AcpPlanDetails
} from '../../src/acp/translate/plans.js'
import { isTransparentUpdate, toV2SessionUpdate } from '../../src/acp/v2/translate.js'

const TEST_CWD = resolve('/tmp/pi-acp-plans-workspace')

test('validateAcpPlanInput normalizes items, markdown, and remove inputs while preserving relative paths', () => {
  const items = validateAcpPlanInput(
    {
      type: 'items',
      entries: [
        { content: '  Read code  ', status: 'completed' },
        { content: 'Ship fix', status: 'in_progress', priority: 'high' }
      ]
    },
    TEST_CWD
  )
  assert.deepEqual(items, {
    kind: 'acp_plan',
    type: 'items',
    planId: DEFAULT_PLAN_ID,
    entries: [
      { content: 'Read code', status: 'completed', priority: 'medium' },
      { content: 'Ship fix', status: 'in_progress', priority: 'high' }
    ]
  })
  assert.equal(formatAcpPlanSummary(items), 'Updated plan "plan" (2 entries).')

  const md = validateAcpPlanInput(
    {
      type: 'markdown',
      planId: 'impl-plan',
      content: '# Plan\n\n1. Do it',
      path: 'docs/plan.md'
    },
    TEST_CWD
  )
  assert.deepEqual(md, {
    kind: 'acp_plan',
    type: 'markdown',
    planId: 'impl-plan',
    content: '# Plan\n\n1. Do it',
    path: 'docs/plan.md'
  })
  assert.equal(formatAcpPlanSummary(md), 'Updated markdown plan "impl-plan" (docs/plan.md).')

  const rm = validateAcpPlanInput({ type: 'remove', planId: 'impl-plan' })
  assert.deepEqual(rm, { kind: 'acp_plan', type: 'remove', planId: 'impl-plan' })
  assert.equal(formatAcpPlanSummary(rm), 'Removed plan "impl-plan".')
})

test('validateAcpPlanInput and resolvePlanPath preserve trailing spaces and enforce native platform semantics', () => {
  // Trailing space in filename must not be trimmed into a different file.
  const trailing = validateAcpPlanInput(
    { type: 'markdown', planId: 'space', content: '# Space', path: './plan.md ' },
    '/tmp/work',
    'darwin'
  )
  assert.equal(trailing.type, 'markdown')
  assert.equal(trailing.path, './plan.md ')
  assert.deepEqual(
    toAcpPlanSessionUpdate(trailing, { cwd: '/tmp/work', supportsPlanOperations: true, platform: 'darwin' }),
    {
      update: {
        sessionUpdate: 'plan_update',
        plan: { type: 'markdown', planId: 'space', content: '# Space', path: '/tmp/work/plan.md ' }
      },
      nextActiveLegacyPlanId: null
    }
  )
  assert.equal(resolvePlanPath('/tmp/plan.md ', undefined, 'darwin'), '/tmp/plan.md ')

  // Blank-only path is still rejected.
  assert.throws(
    () => validateAcpPlanInput({ type: 'markdown', content: '# Hi', path: '   ' }, '/tmp/work', 'darwin'),
    /non-empty without control chars/
  )

  // POSIX symlink+`..` cwd is preserved verbatim when resolving relative paths so the OS resolves the symlink first.
  assert.equal(resolvePlanPath('PLAN.md', '/work/link/..', 'linux'), '/work/link/../PLAN.md')
  assert.equal(resolvePlanPath('PLAN.md', '/work/link/../', 'darwin'), '/work/link/../PLAN.md')

  // Windows: /docs/plan.md is drive-relative, not absolute, and resolves against C:\work -> C:\docs\plan.md.
  assert.equal(isNativeAbsolutePath('/docs/plan.md', 'win32'), false)
  assert.equal(isNativeAbsolutePath('C:\\work', 'win32'), true)
  assert.equal(isNativeAbsolutePath('\\\\server\\share\\work', 'win32'), true)
  assert.equal(isNativeAbsolutePath('//server/share/work', 'win32'), true)
  assert.equal(resolvePlanPath('/docs/plan.md', 'C:\\work', 'win32'), 'C:\\docs\\plan.md')
  assert.equal(resolvePlanPath('docs/plan.md', 'C:\\work', 'win32'), 'C:\\work\\docs\\plan.md')
  assert.equal(resolvePlanPath('PLAN.md', '//server/share/work', 'win32'), '\\\\server\\share\\work\\PLAN.md')
  assert.equal(resolvePlanPath('//server/share/PLAN.md', undefined, 'win32'), '//server/share/PLAN.md')
  assert.throws(
    () => validateAcpPlanInput({ type: 'markdown', content: '# Win', path: '/docs/plan.md' }, undefined, 'win32'),
    /absolute/
  )
  const winMd = validateAcpPlanInput(
    { type: 'markdown', planId: 'win', content: '# Win', path: '/docs/plan.md' },
    'C:\\work',
    'win32'
  )
  assert.equal(winMd.type === 'markdown' ? winMd.path : undefined, '/docs/plan.md')
  assert.deepEqual(
    toAcpPlanSessionUpdate(winMd, { cwd: 'C:\\work', supportsPlanOperations: true, platform: 'win32' }),
    {
      update: {
        sessionUpdate: 'plan_update',
        plan: { type: 'markdown', planId: 'win', content: '# Win', path: 'C:\\docs\\plan.md' }
      },
      nextActiveLegacyPlanId: null
    }
  )

  // Relative path with no resolvable session cwd is dropped defensively at emit time.
  assert.deepEqual(
    toAcpPlanSessionUpdate(
      { kind: 'acp_plan', type: 'markdown', planId: 'rel', content: '# Rel', path: 'docs/plan.md' },
      { cwd: undefined, supportsPlanOperations: true, platform: 'darwin' }
    ),
    {
      update: {
        sessionUpdate: 'plan_update',
        plan: { type: 'markdown', planId: 'rel', content: '# Rel' }
      },
      nextActiveLegacyPlanId: null
    }
  )
})

test('validateAcpPlanInput rejects invalid types, entries, planIds, and paths', () => {
  assert.throws(() => validateAcpPlanInput(null), /object parameter/)
  assert.throws(() => validateAcpPlanInput({ type: 'unknown' }), /"items", "markdown", or "remove"/)
  assert.throws(() => validateAcpPlanInput({ type: 'items', entries: 'nope' }), /entries array/)
  assert.throws(
    () => validateAcpPlanInput({ type: 'items', entries: [{ content: '   ', status: 'pending' }] }),
    /non-empty string/
  )
  assert.throws(
    () => validateAcpPlanInput({ type: 'items', entries: [{ content: 'x', status: 'cancelled' }] }),
    /status must be/
  )
  assert.throws(
    () => validateAcpPlanInput({ type: 'items', entries: [{ content: 'x', status: 'pending', priority: 'urgent' }] }),
    /priority must be/
  )
  assert.throws(() => validateAcpPlanInput({ type: 'markdown', content: '   ' }), /non-empty content/)
  assert.throws(() => validateAcpPlanInput({ type: 'markdown', content: '# Hi', path: 'relative.md' }), /absolute/)
  assert.throws(
    () => validateAcpPlanInput({ type: 'markdown', content: '# Hi', path: '/tmp/bad\x00.md' }, TEST_CWD),
    /control chars/
  )
  assert.throws(() => validateAcpPlanInput({ type: 'remove', planId: 'bad\nid' }), /control chars/)
})

test('parseAcpPlanDetails parses valid details defensively and drops malformed markdown paths', () => {
  assert.equal(parseAcpPlanDetails(null), null)
  assert.equal(parseAcpPlanDetails({ kind: 'other' }), null)
  assert.equal(parseAcpPlanDetails({ kind: 'acp_plan', type: 'markdown', planId: 'p', content: '' }), null)

  const md = parseAcpPlanDetails({
    kind: 'acp_plan',
    type: 'markdown',
    planId: 'p',
    content: '# Plan',
    path: 'bad\x00path'
  })
  assert.deepEqual(md, { kind: 'acp_plan', type: 'markdown', planId: 'p', content: '# Plan' })
})

test('toAcpPlanSessionUpdate maps plan operations vs legacy v1 fallback', () => {
  const items = validateAcpPlanInput({
    type: 'items',
    entries: [{ content: 'Step 1', status: 'pending', priority: 'low' }]
  })
  assert.deepEqual(toAcpPlanSessionUpdate(items, { cwd: TEST_CWD, supportsPlanOperations: true }), {
    update: {
      sessionUpdate: 'plan_update',
      plan: {
        type: 'items',
        planId: 'plan',
        entries: [{ content: 'Step 1', status: 'pending', priority: 'low' }]
      }
    },
    nextActiveLegacyPlanId: null
  })
  assert.deepEqual(toAcpPlanSessionUpdate(items, { cwd: TEST_CWD, supportsPlanOperations: false }), {
    update: {
      sessionUpdate: 'plan',
      entries: [{ content: 'Step 1', status: 'pending', priority: 'low' }]
    },
    nextActiveLegacyPlanId: 'plan'
  })

  // Empty checklist removes on plan_update-capable clients; on legacy v1 only clears owned slot or default when empty.
  const emptySub = validateAcpPlanInput({ type: 'items', planId: 'sub', entries: [] })
  assert.deepEqual(toAcpPlanSessionUpdate(emptySub, { cwd: TEST_CWD, supportsPlanOperations: true }), {
    update: { sessionUpdate: 'plan_removed', planId: 'sub' },
    nextActiveLegacyPlanId: null
  })
  assert.deepEqual(toAcpPlanSessionUpdate(emptySub, { cwd: TEST_CWD, supportsPlanOperations: false }), {
    update: null,
    nextActiveLegacyPlanId: null
  })

  // Markdown plan uses plan_update when negotiated, agent_message_chunk with leading + trailing separators on legacy v1.
  const md = validateAcpPlanInput(
    { type: 'markdown', planId: 'doc', content: '## Steps', path: '/tmp/plan.md' },
    '/tmp',
    'darwin'
  )
  assert.deepEqual(toAcpPlanSessionUpdate(md, { cwd: '/tmp', supportsPlanOperations: true, platform: 'darwin' }), {
    update: {
      sessionUpdate: 'plan_update',
      plan: { type: 'markdown', planId: 'doc', content: '## Steps', path: '/tmp/plan.md' }
    },
    nextActiveLegacyPlanId: null
  })
  assert.deepEqual(
    toAcpPlanSessionUpdate(md, {
      cwd: '/tmp',
      supportsPlanOperations: false,
      activeLegacyPlanId: 'spec',
      platform: 'darwin'
    }),
    {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '\n\n## Steps\n\n' }
      },
      nextActiveLegacyPlanId: 'spec'
    }
  )

  // acpPlanUpdateFromDetails combines defensive parsing with capability mapping and session-cwd resolution.
  assert.deepEqual(
    acpPlanUpdateFromDetails(
      { kind: 'acp_plan', type: 'markdown', planId: 'doc', content: '## Steps', path: 'plan.md' },
      { cwd: '/tmp/link-cwd', supportsPlanOperations: true, platform: 'darwin' }
    ),
    {
      update: {
        sessionUpdate: 'plan_update',
        plan: { type: 'markdown', planId: 'doc', content: '## Steps', path: posix.resolve('/tmp/link-cwd', 'plan.md') }
      },
      nextActiveLegacyPlanId: null
    }
  )
  assert.deepEqual(
    acpPlanUpdateFromDetails(
      { kind: 'other' },
      { cwd: TEST_CWD, supportsPlanOperations: true, activeLegacyPlanId: 'x' }
    ),
    { update: null, nextActiveLegacyPlanId: 'x' }
  )

  // Remove: plan_removed when negotiated; legacy v1 clears default plan when slot is idle and ignores unrelated IDs.
  assert.deepEqual(
    toAcpPlanSessionUpdate({ kind: 'acp_plan', type: 'remove', planId: 'plan' }, { supportsPlanOperations: true }),
    { update: { sessionUpdate: 'plan_removed', planId: 'plan' }, nextActiveLegacyPlanId: null }
  )
  assert.deepEqual(
    toAcpPlanSessionUpdate({ kind: 'acp_plan', type: 'remove', planId: 'plan' }, { supportsPlanOperations: false }),
    { update: { sessionUpdate: 'plan', entries: [] }, nextActiveLegacyPlanId: null }
  )
  assert.deepEqual(
    toAcpPlanSessionUpdate({ kind: 'acp_plan', type: 'remove', planId: 'other' }, { supportsPlanOperations: false }),
    { update: null, nextActiveLegacyPlanId: null }
  )
})

test('legacy v1 singleton checklist slot ownership tracks activeLegacyPlanId across sequences', () => {
  const runLegacySequence = (steps: AcpPlanDetails[]) => {
    let activeLegacyPlanId: string | null = null
    const emitted: Array<{ update: SessionUpdate | null; active: string | null }> = []
    for (const step of steps) {
      const result = toAcpPlanSessionUpdate(step, { supportsPlanOperations: false, activeLegacyPlanId })
      activeLegacyPlanId = result.nextActiveLegacyPlanId
      emitted.push({ update: result.update, active: activeLegacyPlanId })
    }
    return emitted
  }

  const specEntry = { content: 'Spec step', status: 'in_progress' as const, priority: 'high' as const }
  const otherEntry = { content: 'Other step', status: 'pending' as const, priority: 'medium' as const }

  // 1) items("spec", [...]) -> remove("spec") clears the legacy checklist.
  assert.deepEqual(
    runLegacySequence([
      { kind: 'acp_plan', type: 'items', planId: 'spec', entries: [specEntry] },
      { kind: 'acp_plan', type: 'remove', planId: 'spec' }
    ]),
    [
      { update: { sessionUpdate: 'plan', entries: [specEntry] }, active: 'spec' },
      { update: { sessionUpdate: 'plan', entries: [] }, active: null }
    ]
  )

  // 2) items("spec", [...]) -> remove("plan") and items("other", []) do NOT clear "spec".
  assert.deepEqual(
    runLegacySequence([
      { kind: 'acp_plan', type: 'items', planId: 'spec', entries: [specEntry] },
      { kind: 'acp_plan', type: 'remove', planId: 'plan' },
      { kind: 'acp_plan', type: 'items', planId: 'other', entries: [] }
    ]),
    [
      { update: { sessionUpdate: 'plan', entries: [specEntry] }, active: 'spec' },
      { update: null, active: 'spec' },
      { update: null, active: 'spec' }
    ]
  )

  // 3) items("spec", [...]) -> items("other", [...]) -> remove("spec") does NOT clear "other", then remove("other") clears it.
  assert.deepEqual(
    runLegacySequence([
      { kind: 'acp_plan', type: 'items', planId: 'spec', entries: [specEntry] },
      { kind: 'acp_plan', type: 'items', planId: 'other', entries: [otherEntry] },
      { kind: 'acp_plan', type: 'remove', planId: 'spec' },
      { kind: 'acp_plan', type: 'remove', planId: 'other' }
    ]),
    [
      { update: { sessionUpdate: 'plan', entries: [specEntry] }, active: 'spec' },
      { update: { sessionUpdate: 'plan', entries: [otherEntry] }, active: 'other' },
      { update: null, active: 'other' },
      { update: { sessionUpdate: 'plan', entries: [] }, active: null }
    ]
  )
})

test('v2 translate passes through plan_update and plan_removed transparently', () => {
  const planUpdate: SessionUpdate = {
    sessionUpdate: 'plan_update',
    plan: { type: 'markdown', planId: 'doc', content: '# Plan', path: '/tmp/plan.md' }
  }
  const planRemoved: SessionUpdate = { sessionUpdate: 'plan_removed', planId: 'doc' }
  const legacyPlan: SessionUpdate = {
    sessionUpdate: 'plan',
    entries: [{ content: 'Step 1', status: 'in_progress', priority: 'high' }]
  }

  assert.equal(isTransparentUpdate(planUpdate), true)
  assert.equal(isTransparentUpdate(planRemoved), true)
  assert.equal(isTransparentUpdate(legacyPlan), false)

  assert.equal(toV2SessionUpdate(planUpdate, undefined), planUpdate)
  assert.equal(toV2SessionUpdate(planRemoved, undefined), planRemoved)
  assert.throws(() => toV2SessionUpdate(legacyPlan, undefined), /no ACP v2 translation for plan/)
  assert.equal(ACP_PLAN_TOOL_NAME, 'acp_plan')
})
