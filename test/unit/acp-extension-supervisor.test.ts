import test from 'node:test'
import assert from 'node:assert/strict'
import {
  boundary,
  drive,
  failures,
  flush,
  foreground,
  foreignRun,
  harness,
  host,
  isProbe,
  launch,
  notice,
  outside,
  owner,
  promoted,
  reply,
  rootA,
  rootB,
  settle,
  timers,
  wfChild
} from '../helpers/acp-extension-harness.js'

test('a supervisor request queued during long parent work is consumed afterwards within its ACP waiting window', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, state: 'running' }])
  await foreground(h)
  launch(h, rootA)
  await flush()
  ask(h, 'req-long', rootA) // the wake arrives while the parent provider is still busy
  await outside(t, 35_000)
  answer(h, 'req-long', rootA)
  reply(h)
  const holding = settle(h)
  assert.equal((await drive(t, holding, 3_000)).done, false, 'the answered child still holds')
  assert.deepEqual(failures(h), [])
  status.rows.get(rootA)!.state = 'complete'
  assert.ok(isProbe((await drive(t, holding, 3_000)).value))
  notice(h, [rootA])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.deepEqual(failures(h), [])
  assert.equal(h.updates.at(-1).state, 'idle')
})

// Stock git-main native-supervisor-channel: queued triggerTurn message, then this public bus event.
const ask = (h: ReturnType<typeof harness>, requestId: string, runId: string) =>
  h.events.emit('pi-intercom:detach-request', { requestId, runId, agent: 'worker', childIndex: 0 })

const answer = (h: ReturnType<typeof harness>, requestId: string, runId: string) =>
  h.emit('message_start', {
    message: {
      role: 'custom',
      customType: 'subagent_supervisor_request',
      content: 'question',
      details: { id: requestId, requestId, runId, agent: 'worker', childIndex: 0, expectsReply: true }
    }
  })

test('owned supervisor wake: a running child asks during the barrier, parent answers, child then finishes', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, state: 'running' }])
  await foreground(h)
  launch(h, rootA)
  const holding = settle(h, boundary({}, [{ type: 'custom', customType: 'prior' }]))
  assert.equal((await drive(t, holding, 3_000)).done, false)
  ask(h, 'req-1', rootA)
  const wake = await drive(t, holding, 1_000)
  assert.ok(isProbe(wake.value), 'an attributable supervisor request permits a native continuation')
  assert.equal(wake.value.entries[0].customType, 'prior')
  assert.match(wake.value.entries.at(-1).content, /supervisor request/)
  assert.match(wake.value.entries.at(-1).content, /req-1/)
  answer(h, 'req-1', rootA)
  reply(h)
  const next = settle(h)
  assert.equal((await drive(t, next, 45_000, 1_000)).done, false, 'consumption closes the window; child still runs')
  assert.deepEqual(failures(h), [])
  status.rows.get(rootA)!.state = 'complete'
  assert.ok(isProbe((await drive(t, next, 3_000)).value))
  notice(h, [rootA])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(status.stops, [])
})

test('supervisor wake bounds: 30 attempts at 1 second cadence, then visible 30 second failure', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, state: 'running' }])
  await foreground(h)
  launch(h, rootA)
  await flush()
  ask(h, 'req-1', rootA)
  const probes: number[] = []
  let final: any
  for (let i = 0; i < 40; i++) {
    const result = await drive(t, settle(h), 5_000, 50)
    assert.equal(result.done, true)
    if (!isProbe(result.value)) {
      final = result
      break
    }
    probes.push(Date.now())
    if (i === 10) ask(h, 'req-1', rootA) // a duplicate cannot reset the budget or window
    reply(h)
  }
  assert.equal(probes.length, 30)
  for (let i = 1; i < probes.length; i++) assert.ok(probes[i]! - probes[i - 1]! >= 1_000)
  assert.equal(final.value, undefined)
  assert.ok(Date.now() >= 30_000 && Date.now() < 35_000, 'measured from observation; the duplicate did not extend it')
  assert.match(failures(h).at(-1).error, /supervisor request req-1 from required run .* not consumed within 30s/)
  assert.notEqual(h.updates.at(-1).state, 'idle')
  assert.deepEqual(status.stops, [])
})

test('a supervisor request opened after >30s of ACP waiting gets its own window from opening', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, state: 'running' }])
  await foreground(h)
  launch(h, rootA)
  await flush()
  const holding = settle(h)
  assert.equal((await drive(t, holding, 35_000, 1_000)).done, false, 'the running root spends 35s in the barrier')
  ask(h, 'req-late', rootA)
  assert.ok(isProbe((await drive(t, holding, 1_000)).value), 'the late request is exactly attributed and probed')
  answer(h, 'req-late', rootA)
  reply(h)
  const next = settle(h)
  assert.equal((await drive(t, next, 2_000)).done, false, 'timely consumption; the running root still holds')
  assert.deepEqual(failures(h), [])
  ask(h, 'req-fresh', rootA)
  let inside = 0
  let pending: Promise<any> = next
  for (let i = 0; i < 40; i++) {
    const start = Date.now()
    const result = await drive(t, pending, 40_000, 50)
    inside += Date.now() - start
    if (!isProbe(result.value)) break
    reply(h)
    pending = settle(h)
  }
  assert.ok(inside >= 30_000 && inside < 31_500, `an unanswered request gets a full window from opening (${inside}ms)`)
  assert.match(failures(h).at(-1)?.error ?? '', /supervisor request req-fresh from required run .* 30s of ACP waiting/)
  assert.deepEqual(status.stops, [])
})

test('supervisor and completion-delivery probes share one owner cadence', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [
    { id: rootA, state: 'running' },
    { id: rootB, state: 'complete' }
  ])
  await foreground(h)
  launch(h, rootA)
  launch(h, rootB)
  await flush()
  ask(h, 'req-1', rootA)
  const first = await drive(t, settle(h), 100)
  assert.ok(isProbe(first.value))
  assert.match(first.value.entries.at(-1).content, /req-1/)
  assert.match(first.value.entries.at(-1).content, new RegExp(rootB), 'one probe covers both obligations')
  const firstAt = Date.now()
  reply(h)
  assert.ok(isProbe((await drive(t, settle(h), 2_000, 50)).value))
  assert.ok(Date.now() - firstAt >= 1_000)
})

for (const shape of ['foreign', 'detached', 'stale-consumed', 'old-owner', 'cancelling', 'malformed']) {
  test(`supervisor attention without exact ownership grants no continuation: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, state: 'running' },
      { id: rootB, state: 'running' },
      { id: foreignRun, state: 'running' }
    ])
    await foreground(h)
    launch(h, rootA)
    launch(h, rootB)
    if (shape === 'detached') {
      ask(h, 'req-b', rootB) // opened before detach, removed with its root
      await h.tool('acp_detach', { runIds: [rootB] })
      ask(h, 'req-b2', rootB)
    }
    if (shape === 'foreign') ask(h, 'req-f', foreignRun)
    if (shape === 'stale-consumed') {
      answer(h, 'req-1', rootA) // consumed before its bus event
      ask(h, 'req-1', rootA)
    }
    if (shape === 'old-owner') {
      await foreground(h, '77777777-7777-4777-8777-777777777777')
      status.rows.set('new-root', { id: 'new-root', state: 'running' })
      launch(h, 'new-root')
      ask(h, 'req-old', rootA)
    }
    if (shape === 'malformed') {
      h.events.emit('pi-intercom:detach-request', { runId: rootA })
      h.events.emit('pi-intercom:detach-request', { requestId: 'req-x' })
    }
    const holding = settle(h)
    if (shape === 'cancelling') {
      await h.command(`cancel ${owner}`)
      ask(h, 'req-c', rootA)
      assert.deepEqual(await drive(t, holding, 100), { done: true, value: undefined })
      assert.deepEqual(status.stops.sort(), [rootA, rootB].sort())
      return
    }
    assert.equal((await drive(t, holding, 35_000, 1_000)).done, false, 'no probe and no attention deadline')
    assert.deepEqual(failures(h), [])
    assert.equal(status.rows.get(foreignRun)!.state, 'running')
  })
}

test('supervisor attention from a proven descendant opens a window; consumption after 30s of ACP waiting fails visibly', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [
    { id: rootA, state: 'complete' },
    { id: 'child-run', state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA)
  await flush()
  notice(h, [promoted(rootA, 'child-run')])
  reply(h)
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false)
  ask(h, 'req-d', 'child-run')
  assert.ok(isProbe((await drive(t, holding, 1_000)).value), 'descendant attention is owned through its root')
  reply(h)
  // Re-entry inside the probe interval waits in the barrier; all 31s pass inside this owner's wait.
  const waiting = settle(h)
  await flush()
  t.mock.timers.tick(31_000)
  answer(h, 'req-d', 'child-run')
  reply(h)
  assert.deepEqual(await drive(t, waiting, 3_000), { done: true, value: undefined })
  assert.match(failures(h).at(-1)?.error ?? '', /supervisor request req-d .*30s of ACP waiting/)
})

test('a slow parent turn outside the barrier never expires a descendant supervisor request', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [
    { id: rootA, state: 'complete' },
    { id: 'child-run', state: 'running' }
  ])
  await foreground(h)
  launch(h, rootA)
  await flush()
  notice(h, [promoted(rootA, 'child-run')])
  reply(h)
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false)
  ask(h, 'req-d', 'child-run')
  assert.ok(isProbe((await drive(t, holding, 1_000)).value))
  await outside(t, 31_000) // slow probe provider turn: the queued request is consumed afterwards
  answer(h, 'req-d', 'child-run')
  reply(h)
  assert.equal((await drive(t, settle(h), 3_000)).done, false, 'the running descendant still holds')
  assert.deepEqual(failures(h), [])
})

test('awaited runs.all workflow child supervisor ask wakes the barrier without requiring a child completion notice', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [
    {
      id: rootA,
      kind: 'workflow',
      state: 'running',
      children: [{ id: 'correctness', kind: 'step', state: 'running' }]
    }
  ])
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  h.events.emit('subagent:child-status', {
    type: 'subagent.child-status',
    version: 1,
    runId: rootA,
    childId: 'correctness',
    status: 'started',
    childRunId: wfChild,
    workflowKey: 'correctness'
  })
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false)
  ask(h, 'req-wf-1', wfChild)
  const wake = await drive(t, holding, 1_000)
  assert.ok(isProbe(wake.value), 'an awaited workflow child supervisor request wakes the parent workflow barrier')
  assert.match(wake.value.entries.at(-1).content, /req-wf-1/)
  assert.match(wake.value.entries.at(-1).content, new RegExp(wfChild))
  answer(h, 'req-wf-1', wfChild)
  reply(h)
  const next = settle(h)
  assert.equal((await drive(t, next, 35_000, 1_000)).done, false, 'workflow still holds after ask is consumed')
  assert.deepEqual(failures(h), [])
  // Awaited workflow children fold into the workflow result and never emit their own subagent-notify.
  status.rows.get(rootA)!.state = 'complete'
  status.rows.get(rootA)!.children = [{ id: 'correctness', kind: 'step', state: 'complete', startedAt: 1, endedAt: 2 }]
  assert.ok(isProbe((await drive(t, next, 3_000)).value))
  notice(h, [rootA])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

test('nested workflow child supervisor ask attributed through subagent:async-started wakes the root barrier', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  host(h, [{ id: rootA, kind: 'workflow', state: 'running' }])
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  const subWf = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const grandChild = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  h.events.emit('subagent:async-started', { id: subWf, parentWorkflowRunId: rootA })
  h.events.emit('subagent:async-started', { id: grandChild, parentWorkflowRunId: subWf })
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false)
  ask(h, 'req-nested', grandChild)
  const wake = await drive(t, holding, 1_000)
  assert.ok(isProbe(wake.value))
  assert.match(wake.value.entries.at(-1).content, /req-nested/)
  answer(h, 'req-nested', grandChild)
  reply(h)
  assert.equal((await drive(t, settle(h), 3_000)).done, false)
  assert.deepEqual(failures(h), [])
})

test('a reattached workflow child wake without child-status events is proven by targeted status', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, kind: 'workflow', state: 'running' }])
  status.workflowChildren.set(rootA, {
    workflowRunId: rootA,
    children: [{ childId: 'correctness', state: 'running', runId: wfChild }]
  })
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false)
  ask(h, 'req-foreign', foreignRun)
  assert.equal((await drive(t, holding, 2_000)).done, false, 'a foreign ask grants no continuation')
  const probes = status.statusTargets.length
  ask(h, 'req-foreign', foreignRun)
  await flush()
  assert.equal(status.statusTargets.length, probes, 'a duplicate foreign wake never fans out a second lineage probe')
  ask(h, 'req-reattach', wfChild)
  const wake = await drive(t, holding, 1_000)
  assert.ok(isProbe(wake.value), 'targeted workflowChildren proves the reattached child lineage')
  assert.match(wake.value.entries.at(-1).content, /req-reattach/)
  assert.match(wake.value.entries.at(-1).content, new RegExp(wfChild))
  assert.deepEqual(failures(h), [])
  answer(h, 'req-reattach', wfChild)
  reply(h)
  const next = settle(h)
  assert.equal((await drive(t, next, 3_000)).done, false, 'the workflow still holds after ask is consumed')
  status.rows.get(rootA)!.state = 'complete'
  status.rows.get(rootA)!.children = [{ id: 'correctness', kind: 'step', state: 'complete', startedAt: 1, endedAt: 2 }]
  assert.ok(isProbe((await drive(t, next, 3_000)).value))
  notice(h, [rootA])
  reply(h)
  assert.deepEqual(await drive(t, settle(h), 3_000), { done: true, value: undefined })
  assert.equal(h.updates.at(-1).state, 'idle')
  assert.deepEqual(failures(h), [])
})

for (const shape of ['foreign', 'detached', 'old-owner', 'cycle']) {
  test(`workflow child supervisor attention without exact root ownership grants no continuation: ${shape}`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    const status = host(h, [
      { id: rootA, kind: 'workflow', state: 'running' },
      { id: rootB, kind: 'workflow', state: 'running' },
      { id: foreignRun, kind: 'workflow', state: 'running' }
    ])
    await foreground(h)
    launch(h, rootA, { workflow: true, async: true })
    launch(h, rootB, { workflow: true, async: true })
    const child = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    if (shape === 'foreign') {
      h.events.emit('subagent:async-started', { id: child, parentWorkflowRunId: foreignRun })
      ask(h, 'req-f', child)
    } else if (shape === 'detached') {
      h.events.emit('subagent:child-status', { version: 1, runId: rootB, status: 'started', childRunId: child })
      await h.tool('acp_detach', { runIds: [rootB] })
      ask(h, 'req-det', child)
    } else if (shape === 'old-owner') {
      h.events.emit('subagent:child-status', { version: 1, runId: rootA, status: 'started', childRunId: child })
      await foreground(h, '77777777-7777-4777-8777-777777777777')
      status.rows.set('new-root', { id: 'new-root', kind: 'workflow', state: 'running' })
      launch(h, 'new-root', { workflow: true, async: true })
      ask(h, 'req-old', child)
    } else if (shape === 'cycle') {
      const other = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
      h.events.emit('subagent:async-started', { id: child, parentWorkflowRunId: other })
      h.events.emit('subagent:async-started', { id: other, parentWorkflowRunId: child })
      ask(h, 'req-cyc', child)
    }
    const holding = settle(h)
    assert.equal((await drive(t, holding, 35_000, 1_000)).done, false)
    assert.deepEqual(failures(h), [])
  })
}

test('an owned resumed workflow reattaches an unowned workflow child and claims its wakes', async t => {
  timers(t)
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const status = host(h, [{ id: rootA, kind: 'workflow', state: 'running' }])
  await foreground(h)
  launch(h, rootA, { workflow: true, async: true })
  // W1 is not this owner's workflow: its unowned lineage never attributes the child.
  h.events.emit('subagent:async-started', { id: wfChild, parentWorkflowRunId: foreignRun })
  status.workflowChildren.set(rootA, {
    workflowRunId: rootA,
    children: [{ childId: 'correctness', state: 'running', runId: wfChild }]
  })
  const holding = settle(h)
  assert.equal((await drive(t, holding, 2_000)).done, false)
  ask(h, 'req-foreign', foreignRun)
  await flush()
  ask(h, 'req-reattach', wfChild)
  const wake = await drive(t, holding, 1_000)
  assert.ok(isProbe(wake.value), 'the owned resumed workflow claims the reattached child wake')
  assert.match(wake.value.entries.at(-1).content, /req-reattach/)
  assert.match(wake.value.entries.at(-1).content, new RegExp(wfChild))
  answer(h, 'req-reattach', wfChild)
  reply(h)
  assert.deepEqual(failures(h), [])
})

// Round-2 R4: consumption closes an episode only with its exact requestId and stored runId.
const answerAs = (h: ReturnType<typeof harness>, requestId: string, details: Record<string, unknown>) =>
  h.emit('message_start', {
    message: {
      role: 'custom',
      customType: 'subagent_supervisor_request',
      content: 'question',
      details: { id: requestId, requestId, agent: 'worker', childIndex: 0, expectsReply: true, ...details }
    }
  })

for (const shape of ['missing-run', 'foreign-run', 'other-owned-run']) {
  test(`supervisor consumption with ${shape} attribution does not close the owned episode`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    host(h, [
      { id: rootA, state: 'running' },
      { id: rootB, state: 'running' },
      { id: foreignRun, state: 'running' }
    ])
    await foreground(h)
    launch(h, rootA)
    launch(h, rootB)
    await flush()
    ask(h, 'req-1', rootA)
    assert.ok(isProbe((await drive(t, settle(h), 1_000)).value))
    answerAs(h, 'req-1', shape === 'missing-run' ? {} : { runId: shape === 'foreign-run' ? foreignRun : rootB })
    reply(h)
    let final: any
    for (let i = 0; i < 40; i++) {
      final = await drive(t, settle(h), 5_000, 50)
      if (!isProbe(final.value)) break
      reply(h)
    }
    assert.deepEqual(final, { done: true, value: undefined })
    assert.match(
      failures(h).at(-1)?.error ?? '',
      /supervisor request req-1 from required run .* not consumed within 30s/
    )
  })

  test(`pre-wake supervisor consumption with ${shape} attribution cannot suppress the genuine wake`, async t => {
    timers(t)
    const h = harness()
    t.after(() => h.emit('session_shutdown'))
    host(h, [
      { id: rootA, state: 'running' },
      { id: rootB, state: 'running' }
    ])
    await foreground(h)
    launch(h, rootA)
    launch(h, rootB)
    await flush()
    answerAs(h, 'req-1', shape === 'missing-run' ? {} : { runId: shape === 'foreign-run' ? foreignRun : rootB })
    ask(h, 'req-1', rootA)
    const wake = await drive(t, settle(h), 1_000)
    assert.ok(isProbe(wake.value), 'the genuine owned request still opens its episode')
    answer(h, 'req-1', rootA)
    reply(h)
    assert.equal((await drive(t, settle(h), 35_000, 1_000)).done, false, 'exact consumption closes it; roots run')
    assert.deepEqual(failures(h), [])
  })
}

// Round-3 R7: attention is stored and looked up by the same (requestId, runId) pair as dedupe.
for (const shape of ['root-descendant', 'siblings']) {
  for (const answered of ['first', 'second']) {
    test(`colliding supervisor request IDs keep separate episodes (${shape}, answer ${answered})`, async t => {
      timers(t)
      const h = harness()
      t.after(() => h.emit('session_shutdown'))
      host(h, [
        { id: rootA, state: 'complete' },
        { id: 'child-a', state: 'running' },
        { id: 'child-b', state: 'running' }
      ])
      await foreground(h)
      launch(h, rootA)
      await flush()
      notice(h, [
        {
          runId: rootA,
          status: 'completed',
          childRuns: [
            { runId: 'child-a', status: 'running' },
            { runId: 'child-b', status: 'running' }
          ]
        }
      ])
      reply(h)
      const [first, second] = shape === 'siblings' ? ['child-a', 'child-b'] : [rootA, 'child-a']
      ask(h, 'req-same', first)
      ask(h, 'req-same', second)
      const consumed = answered === 'first' ? first : second
      const open = answered === 'first' ? second : first
      answer(h, 'req-same', consumed)
      let final: any
      for (let i = 0; i < 40; i++) {
        final = await drive(t, settle(h), 5_000, 50)
        if (!isProbe(final.value)) break
        reply(h)
      }
      assert.deepEqual(final, { done: true, value: undefined })
      assert.match(
        failures(h).at(-1)?.error ?? '',
        new RegExp(`supervisor request req-same from required run ${open} was not consumed within 30s`)
      )
    })
  }
}
