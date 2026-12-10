import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import acpExtension from '../../src/pi-rpc/acp-extension.js'
import { decodeTitleWidget } from '../../src/acp/session-title.js'
import { WORKSPACE_INSTRUCTIONS_SECTION, WORKSPACE_ROOTS_ENV } from '../../src/pi-rpc/workspace-instructions.js'
import { CLIENT_SYSTEM_PROMPT_ENV, CLIENT_SYSTEM_PROMPT_SECTION } from '../../src/pi-rpc/client-system-prompt.js'
import { PI_ACP_MCP_SERVERS_FILE_ENV, writeClientMcpServersFile } from '../../src/pi-rpc/client-mcp-servers.js'
import { createTempDir } from '../helpers/fakes.js'
import {
  CLIENT_MCP_SERVERS_REGISTRY,
  CLIENT_SYSTEM_PROMPT_REGISTRY,
  WORKSPACE_ROOTS_REGISTRY,
  flush,
  harness
} from '../helpers/acp-extension-harness.js'

test('before_agent_start leaves the rendered system prompt unchanged; acp_detach stays exposed', t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const rendered = 'Base prompt\n\nGLOBAL_APPEND_SENTINEL\n\nProject context'
  const result = h.emit('before_agent_start', { prompt: 'question', systemPrompt: rendered })
  assert.equal(result?.systemPrompt, undefined, 'no replacement system prompt is returned')
  assert.equal(h.tools.get('acp_detach')?.parameters.required[0], 'runIds')
  assert.match(h.tools.get('acp_detach')!.description, /explicitly asked for background or fire-and-forget/)
})

test('before_agent_start assigns the root-scoped workspace section once per run', t => {
  const root = createTempDir(t, 'pi-acp-ws-hook-')
  writeFileSync(join(root, 'AGENTS.md'), 'multi-root guidance')

  const previous = process.env[WORKSPACE_ROOTS_ENV]
  process.env[WORKSPACE_ROOTS_ENV] = JSON.stringify([root])
  t.after(() => {
    if (previous === undefined) delete process.env[WORKSPACE_ROOTS_ENV]
    else process.env[WORKSPACE_ROOTS_ENV] = previous
  })

  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  assert.equal(
    process.env[WORKSPACE_ROOTS_ENV],
    undefined,
    'the extension consumes and scrubs the bridge env so tool descendants never inherit it'
  )
  const options = { sections: {} as Record<string, string> }
  const first = h.emit('before_agent_start', { prompt: 'question', systemPromptOptions: options })
  assert.equal(first?.systemPrompt, undefined, 'the section is added, not a whole-prompt replacement')
  assert.ok(options.sections[WORKSPACE_INSTRUCTIONS_SECTION]!.includes('multi-root guidance'))
  assert.ok(options.sections[WORKSPACE_INSTRUCTIONS_SECTION]!.includes(`root="${root}"`))
  assert.ok(/apply only within their own root/.test(options.sections[WORKSPACE_INSTRUCTIONS_SECTION]!))

  const section = options.sections[WORKSPACE_INSTRUCTIONS_SECTION]!
  h.emit('before_agent_start', { prompt: 'next turn', systemPromptOptions: options })
  assert.equal(options.sections[WORKSPACE_INSTRUCTIONS_SECTION], section, 'repeated turns never duplicate context')

  writeFileSync(join(root, 'AGENTS.override.md'), 'fresh override guidance')
  h.emit('before_agent_start', { prompt: 'third turn', systemPromptOptions: options })
  assert.ok(options.sections[WORKSPACE_INSTRUCTIONS_SECTION]!.includes('fresh override guidance'))
  assert.ok(!options.sections[WORKSPACE_INSTRUCTIONS_SECTION]!.includes('multi-root guidance'))
})

test('before_agent_start clears a stale workspace section when no roots are configured', () => {
  // The extension caches process-start roots in a process-global registry;
  // this env-absent test must not observe another test's cached roots.
  delete (globalThis as Record<symbol, unknown>)[WORKSPACE_ROOTS_REGISTRY]
  const h = harness()
  const options = { sections: { [WORKSPACE_INSTRUCTIONS_SECTION]: 'stale workspace context' } }
  const result = h.emit('before_agent_start', { prompt: 'question', systemPromptOptions: options })
  assert.equal(result?.systemPrompt, undefined)
  assert.equal(options.sections[WORKSPACE_INSTRUCTIONS_SECTION], undefined, 'no stale section survives')
})

test('workspace roots survive an extension factory reload with the scrubbed env', t => {
  const root = createTempDir(t, 'pi-acp-ws-reload-')
  writeFileSync(join(root, 'AGENTS.md'), 'reload-stable guidance')

  const registryGlobals = globalThis as Record<symbol, unknown>
  delete registryGlobals[WORKSPACE_ROOTS_REGISTRY]
  t.after(() => {
    delete registryGlobals[WORKSPACE_ROOTS_REGISTRY]
  })

  const previous = process.env[WORKSPACE_ROOTS_ENV]
  process.env[WORKSPACE_ROOTS_ENV] = JSON.stringify([root])
  t.after(() => {
    if (previous === undefined) delete process.env[WORKSPACE_ROOTS_ENV]
    else process.env[WORKSPACE_ROOTS_ENV] = previous
  })

  const hook = (h: ReturnType<typeof harness>) => {
    const options = { sections: {} as Record<string, string> }
    h.emit('before_agent_start', { prompt: 'question', systemPromptOptions: options })
    return options.sections[WORKSPACE_INSTRUCTIONS_SECTION] ?? null
  }

  // First factory load: pi's extension loader parses the env, caches the
  // process-start config, and scrubs the env before tool descendants.
  const first = harness()
  t.after(() => first.emit('session_shutdown'))
  assert.ok(hook(first)?.includes('reload-stable guidance'))
  assert.equal(process.env[WORKSPACE_ROOTS_ENV], undefined, 'the bridge env is scrubbed after the first load')

  // Supported pi reloads extensions with moduleCache:false, re-running the
  // factory with the already-scrubbed env: the process-start roots must
  // survive instead of silently parsing as none.
  const second = harness()
  t.after(() => second.emit('session_shutdown'))
  assert.ok(
    hook(second)?.includes('reload-stable guidance'),
    'a factory reload must not lose the process-start workspace roots'
  )
})

test('before_agent_start: client systemPrompt append uses dedicated section, scrubs env, and survives reload', t => {
  const registryGlobals = globalThis as Record<symbol, unknown>
  delete registryGlobals[WORKSPACE_ROOTS_REGISTRY]
  delete registryGlobals[CLIENT_SYSTEM_PROMPT_REGISTRY]
  const previousPrompt = process.env[CLIENT_SYSTEM_PROMPT_ENV]
  process.env[CLIENT_SYSTEM_PROMPT_ENV] = JSON.stringify({ mode: 'append', text: 'Follow strict review style.' })
  t.after(() => {
    delete registryGlobals[CLIENT_SYSTEM_PROMPT_REGISTRY]
    if (previousPrompt === undefined) delete process.env[CLIENT_SYSTEM_PROMPT_ENV]
    else process.env[CLIENT_SYSTEM_PROMPT_ENV] = previousPrompt
  })

  const first = harness()
  t.after(() => first.emit('session_shutdown'))
  assert.equal(process.env[CLIENT_SYSTEM_PROMPT_ENV], undefined, 'bridge env must be scrubbed immediately')

  const options = { sections: {} as Record<string, string> }
  const res = first.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default',
    systemPromptOptions: options
  })
  assert.equal(res?.systemPrompt, undefined, 'append with sections keeps Pi native prompt & caching intact')
  assert.equal(options.sections[CLIENT_SYSTEM_PROMPT_SECTION], 'Follow strict review style.')

  // Fallback when systemPromptOptions.sections is absent.
  const fallback = first.emit('before_agent_start', { prompt: 'hello', systemPrompt: 'Pi default' })
  assert.equal(fallback?.systemPrompt, 'Pi default\n\nFollow strict review style.')
  const fallbackEmpty = first.emit('before_agent_start', { prompt: 'hello' })
  assert.equal(fallbackEmpty?.systemPrompt, 'Follow strict review style.')

  // Factory reload with scrubbed env retains clientSystemPrompt.
  const reloaded = harness()
  t.after(() => reloaded.emit('session_shutdown'))
  const reloadOptions = { sections: {} as Record<string, string> }
  reloaded.emit('before_agent_start', { prompt: 'after reload', systemPromptOptions: reloadOptions })
  assert.equal(reloadOptions.sections[CLIENT_SYSTEM_PROMPT_SECTION], 'Follow strict review style.')
})

test('before_agent_start: client systemPrompt override replaces default prompt and preserves workspace instructions', t => {
  const root = createTempDir(t, 'pi-acp-sp-override-')
  writeFileSync(join(root, 'AGENTS.md'), 'workspace root rules')

  const registryGlobals = globalThis as Record<symbol, unknown>
  delete registryGlobals[WORKSPACE_ROOTS_REGISTRY]
  delete registryGlobals[CLIENT_SYSTEM_PROMPT_REGISTRY]
  const previousRoots = process.env[WORKSPACE_ROOTS_ENV]
  const previousPrompt = process.env[CLIENT_SYSTEM_PROMPT_ENV]
  process.env[WORKSPACE_ROOTS_ENV] = JSON.stringify([root])
  process.env[CLIENT_SYSTEM_PROMPT_ENV] = JSON.stringify({ mode: 'override', text: 'Custom system prompt.' })
  t.after(() => {
    delete registryGlobals[WORKSPACE_ROOTS_REGISTRY]
    delete registryGlobals[CLIENT_SYSTEM_PROMPT_REGISTRY]
    if (previousRoots === undefined) delete process.env[WORKSPACE_ROOTS_ENV]
    else process.env[WORKSPACE_ROOTS_ENV] = previousRoots
    if (previousPrompt === undefined) delete process.env[CLIENT_SYSTEM_PROMPT_ENV]
    else process.env[CLIENT_SYSTEM_PROMPT_ENV] = previousPrompt
  })

  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  const options = { sections: { [CLIENT_SYSTEM_PROMPT_SECTION]: 'stale' } as Record<string, string> }
  const withWorkspace = h.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default prompt that must be replaced',
    systemPromptOptions: options
  })
  assert.equal(options.sections[CLIENT_SYSTEM_PROMPT_SECTION], undefined, 'override clears stale append section')
  assert.ok(withWorkspace?.systemPrompt?.startsWith('Custom system prompt.\n\n'))
  assert.ok(withWorkspace?.systemPrompt?.includes('workspace root rules'))
  assert.ok(!withWorkspace?.systemPrompt?.includes('Pi default prompt'))

  // Without workspace roots, override emits only the client prompt (unless mcp_servers section is present).
  delete registryGlobals[WORKSPACE_ROOTS_REGISTRY]
  process.env[WORKSPACE_ROOTS_ENV] = '[]'
  const hNoWs = harness()
  t.after(() => hNoWs.emit('session_shutdown'))
  const withoutWorkspace = hNoWs.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default prompt'
  })
  assert.equal(withoutWorkspace?.systemPrompt, 'Custom system prompt.')

  // Override preserves non-empty sections.mcp_servers alongside workspace instructions (and alone), ignoring blank values.
  const withWorkspaceAndMcp = h.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default prompt',
    systemPromptOptions: { sections: { mcp_servers: 'Available MCP servers:\n- docs' } }
  })
  assert.ok(withWorkspaceAndMcp?.systemPrompt?.startsWith('Custom system prompt.\n\n'))
  assert.ok(withWorkspaceAndMcp?.systemPrompt?.includes('workspace root rules'))
  assert.ok(withWorkspaceAndMcp?.systemPrompt?.endsWith('\n\nAvailable MCP servers:\n- docs'))

  const withMcpOnly = hNoWs.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default prompt',
    systemPromptOptions: { sections: { mcp_servers: 'Available MCP servers:\n- github' } }
  })
  assert.equal(withMcpOnly?.systemPrompt, 'Custom system prompt.\n\nAvailable MCP servers:\n- github')

  const withBlankMcp = hNoWs.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default prompt',
    systemPromptOptions: { sections: { mcp_servers: '   ' } }
  })
  assert.equal(withBlankMcp?.systemPrompt, 'Custom system prompt.')

  // Real Pi runs CLI extensions before builtin:mcp populates sections.mcp_servers:
  // agent_start refreshes forceSystemPrompt on the shared systemPromptOptions object.
  const lateOptions: { sections: Record<string, string>; forceSystemPrompt?: string } = { sections: {} }
  const initialOverride = hNoWs.emit('before_agent_start', {
    prompt: 'hello',
    systemPrompt: 'Pi default prompt',
    systemPromptOptions: lateOptions
  })
  lateOptions.forceSystemPrompt = initialOverride?.systemPrompt
  assert.equal(lateOptions.forceSystemPrompt, 'Custom system prompt.')
  // Simulate builtin:mcp running after acp-extension in before_agent_start:
  lateOptions.sections.mcp_servers = 'Available MCP servers:\n- late_server'
  hNoWs.emit('agent_start', {})
  assert.equal(lateOptions.forceSystemPrompt, 'Custom system prompt.\n\nAvailable MCP servers:\n- late_server')
})

test('titles: generates once per session at prompt time with the cheap model', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '```json\n{"title":"Derive ACP Titles"}\n```' }] }))

  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'my threads all say New Thread, can we derive titles?' })
  await flush()

  assert.equal(h.completeCalls.length, 1, 'one model call')
  // Parity with the Claude and Codex agents: a cheap model, not the session's.
  assert.deepEqual(h.completeCalls[0]!.model, {
    provider: 'test',
    id: 'cheap',
    type: 'chat',
    cost: { input: 0.1, output: 0.2 }
  })
  assert.equal(
    (h.completeCalls[0]!.context.messages[0].content[0].text as string).startsWith('Generate a very short title'),
    true
  )
  assert.deepEqual(h.completeCalls[0]!.options.maxTokens, 512)
  assert.equal(h.completeCalls[0]!.options.signal instanceof AbortSignal, true, 'the call is bounded by a timeout')
  // Provisional title lands immediately; the model replaces it.
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), {
    title: 'my threads all say New Thread, can we derive titles?',
    provisional: true
  })
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[1]), { title: 'Derive ACP Titles', provisional: false })

  h.emit('input', { source: 'rpc', text: 'a later prompt' })
  await flush()
  assert.equal(h.completeCalls.length, 1, 'never regenerated')
})

test('titles: a skill invocation is titled from its arguments, not the command', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Audit The Code Again"}' }] }))

  h.emit('session_start', {})
  // pi rewrites a user slash command into a skill prompt before extensions see it.
  h.emit('input', { source: 'extension', text: '/skill:ponytail-audit lets audit this code again' })
  await flush()

  assert.equal(h.completeCalls.length, 1, 'a skill invocation is a real request')
  const prompt = h.completeCalls[0]!.context.messages[0].content[0].text as string
  assert.equal(prompt.includes('lets audit this code again'), true)
  assert.equal(prompt.includes('/skill:'), false, 'the command token is not conversation content')
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), {
    title: 'lets audit this code again',
    provisional: true
  })
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[1]), { title: 'Audit The Code Again', provisional: false })
})

test('titles: a prompt that starts with a path or a URL keeps its first word', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Users Endpoint Returning 500"}' }] }))
  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: '/api/v1/users returns 500 after login' })
  await flush()
  assert.equal(h.completeCalls.length, 1)
  const prompt = h.completeCalls[0]!.context.messages[0].content[0].text as string
  assert.equal(prompt.includes('/api/v1/users returns 500 after login'), true, 'the subject survives')
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), {
    title: '/api/v1/users returns 500 after login',
    provisional: true
  })
})

test('titles: a command sent as a raw rpc prompt is titled from its arguments', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Reviewing App Entry Point"}' }] }))
  h.emit('session_start', {})
  // Prompt templates and /skill:<name> reach the hook raw, not as pi's rewrite.
  h.emit('input', { source: 'rpc', text: '/review src/app.ts' })
  await flush()
  assert.equal(h.completeCalls.length, 1)
  const prompt = h.completeCalls[0]!.context.messages[0].content[0].text as string
  assert.equal(prompt.includes('src/app.ts'), true)
  assert.equal(prompt.includes('/review'), false, 'the command token is not conversation content')
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), { title: 'src/app.ts', provisional: true })
})

test('titles: a bare command or an extension-sent notice is not a title source', async t => {
  const bare = harness()
  t.after(() => bare.emit('session_shutdown'))
  bare.emit('session_start', {})
  bare.emit('input', { source: 'extension', text: '/skill:ponytail-audit' })
  bare.emit('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'Audit report follows' }] }
  })
  bare.emit('agent_settled', {})
  await flush()
  assert.equal(bare.completeCalls.length, 0, 'a bare command has nothing to title from')
  assert.deepEqual(bare.titleWidgets, [])

  const notice = harness()
  t.after(() => notice.emit('session_shutdown'))
  notice.emit('session_start', {})
  notice.emit('input', { source: 'extension', text: 'Detached subagent-abc: it keeps running in the background.' })
  await flush()
  assert.equal(notice.completeCalls.length, 0, 'foreign extension prose is not a user request')

  const lone = harness()
  t.after(() => lone.emit('session_shutdown'))
  lone.emit('session_start', {})
  lone.emit('input', { source: 'rpc', text: ' / ' })
  lone.emit('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'Nothing to do here, friend.' }] }
  })
  lone.emit('agent_settled', {})
  await flush()
  assert.equal(lone.completeCalls.length, 0, 'a lone slash is not a prompt')
  assert.deepEqual(lone.titleWidgets, [])
})

test('titles: a short opener is titled at the end of its turn from the collected text', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Greeting Exchange"}' }] }))

  h.emit('session_start', {})
  // "hi" carries no title: nothing is asked at prompt time.
  h.emit('input', { source: 'rpc', text: 'hi' })
  await flush()
  assert.equal(h.completeCalls.length, 0)

  h.emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'Hello! How can I help?' }] } })
  h.emit('agent_settled', {})
  await flush()

  assert.equal(h.completeCalls.length, 1, 'titled from the turn, like the Claude agent')
  // The placeholder is the user's own first message, never user+assistant run together.
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), { title: 'hi', provisional: true })
  const prompt = h.completeCalls[0]!.context.messages[0].content[0].text as string
  // The turn-end call site uses the shared neutral instruction and header.
  assert.match(prompt, /^Generate a very short title for this conversation/)
  assert.equal(prompt.includes('Conversation excerpt:'), true)
  assert.equal(prompt.includes('hi'), true)
  assert.equal(prompt.includes('Hello! How can I help?'), true)
  assert.deepEqual(decodeTitleWidget(h.titleWidgets.at(-1)), { title: 'Greeting Exchange', provisional: false })
})

test('titles: a failed prompt-time attempt is not retried by the same turn end', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [], stopReason: 'end_turn' }))

  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'derive a thread title' })
  await flush()
  assert.equal(h.completeCalls.length, 1)

  // Same turn: the prompt already asked, so the turn end must not ask again.
  h.emit('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'A long enough reply to title from.' }] }
  })
  h.emit('agent_settled', {})
  await flush()
  assert.equal(h.completeCalls.length, 1, 'one attempt per turn')

  // The next prompt retries, because the failure reopened the latch.
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Second Attempt"}' }] }))
  h.emit('input', { source: 'rpc', text: 'another prompt here' })
  await flush()
  assert.equal(h.completeCalls.length, 2)
})

test('titles: a turn end below the context floor asks nothing', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))

  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'hi' })
  // "hi" plus a two-character reply stays under the ten-character floor.
  h.emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } })
  h.emit('agent_settled', {})
  await flush()

  assert.equal(h.completeCalls.length, 0)
  assert.deepEqual(h.titleWidgets, [])
})

test('titles: a turn-end title is generated once per session', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Greeting Exchange"}' }] }))

  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'hi' })
  h.emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'Hello! How can I help?' }] } })
  h.emit('agent_settled', {})
  await flush()
  assert.equal(h.completeCalls.length, 1)
  const settledWidgets = h.titleWidgets.length

  // A later turn must not title the session again.
  h.emit('input', { source: 'rpc', text: 'another reasonably long prompt' })
  h.emit('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'A second reply follows.' }] }
  })
  h.emit('agent_settled', {})
  await flush()
  assert.equal(h.completeCalls.length, 1, 'the settled title is never regenerated')
  assert.equal(h.titleWidgets.length, settledWidgets, 'and no further title is published')

  // A name arriving before the turn end suppresses the turn-end title entirely.
  const named = harness()
  t.after(() => named.emit('session_shutdown'))
  named.emit('session_start', {})
  named.emit('input', { source: 'rpc', text: 'hi' })
  named.emit('session_info_changed', { name: 'Chosen Later' })
  named.emit('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'Hello! How can I help?' }] }
  })
  named.emit('agent_settled', {})
  await flush()
  assert.equal(named.completeCalls.length, 0)
  assert.deepEqual(named.titleWidgets, [])
})

test('titles: a failed generation is retried on the next prompt', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => ({ content: [], stopReason: 'end_turn' }))

  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'first attempt please' })
  await flush()
  assert.equal(h.completeCalls.length, 1)
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), { title: 'first attempt please', provisional: true })

  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Second Time Lucky"}' }] }))
  h.emit('input', { source: 'rpc', text: 'second attempt please, a much later message' })
  await flush()
  assert.equal(h.completeCalls.length, 2, 'the latch is released after a failed attempt')
  // The retry names the thread from the first message, never from the later prompt.
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[1]), { title: 'first attempt please', provisional: true })
  assert.deepEqual(decodeTitleWidget(h.titleWidgets.at(-1)), { title: 'Second Time Lucky', provisional: false })
})

test('titles: skipped for restored sessions, named sessions, slash commands and typed prompts', async t => {
  const restored = harness({
    entries: [
      { type: 'model_change' },
      { type: 'message', message: { role: 'user' } },
      { type: 'message', message: { role: 'assistant' } }
    ]
  })
  t.after(() => restored.emit('session_shutdown'))
  restored.emit('session_start', {})
  restored.emit('input', { source: 'rpc', text: 'history already exists' })
  await flush()
  assert.equal(restored.completeCalls.length, 0)

  const named = harness()
  t.after(() => named.emit('session_shutdown'))
  named.emit('session_start', {})
  named.emit('session_info_changed', { name: '/rename wins' })
  named.emit('input', { source: 'rpc', text: 'a perfectly good prompt' })
  await flush()
  assert.equal(named.completeCalls.length, 0)

  const fresh = harness()
  t.after(() => fresh.emit('session_shutdown'))
  fresh.emit('session_start', {})
  fresh.emit('input', { source: 'rpc', text: '/compact' })
  fresh.emit('input', { source: 'interactive', text: 'typed in the tui' })
  fresh.emit('input', { source: 'interactive', text: '/skill:demo typed in the tui' })
  await flush()
  assert.equal(fresh.completeCalls.length, 0)
})

test('titles: an empty or aborted model response leaves the provisional title', async () => {
  for (const result of [
    () => ({ content: [], stopReason: 'end_turn' }),
    () => ({ content: [{ type: 'text', text: '{"title":"ignored"}' }], stopReason: 'aborted' })
  ]) {
    const h = harness()
    h.setCompleteResult(result as () => any)
    h.emit('session_start', {})
    h.emit('input', { source: 'rpc', text: 'derive a title' })
    await flush()
    // Only the provisional title survives a failed model call.
    assert.equal(h.titleWidgets.length, 1)
    assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), { title: 'derive a title', provisional: true })
    h.emit('session_shutdown')
  }
})

test('titles: PI_ACP_TITLE_MODEL pins a catalogue model over the cheap default', async t => {
  const previous = process.env.PI_ACP_TITLE_MODEL
  t.after(() => {
    if (previous === undefined) delete process.env.PI_ACP_TITLE_MODEL
    else process.env.PI_ACP_TITLE_MODEL = previous
  })

  process.env.PI_ACP_TITLE_MODEL = 'test/pinned'
  const pinned = harness()
  t.after(() => pinned.emit('session_shutdown'))
  pinned.emit('session_start', {})
  pinned.emit('input', { source: 'rpc', text: 'derive a title' })
  await flush()
  assert.equal((pinned.completeCalls[0]!.model as { id: string }).id, 'pinned')

  // An unknown pin falls through to the cheap model, never to the session's.
  process.env.PI_ACP_TITLE_MODEL = 'nope/missing'
  const missing = harness()
  t.after(() => missing.emit('session_shutdown'))
  missing.emit('session_start', {})
  missing.emit('input', { source: 'rpc', text: 'derive a title' })
  await flush()
  assert.equal((missing.completeCalls[0]!.model as { id: string }).id, 'cheap')
})

test('titles: the cheapest model is chosen by input plus output cost', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'derive a title' })
  await flush()
  // The catalogue holds a model cheaper by input alone (0.05, expensive output)
  // and one cheaper by output alone (0.05, expensive input): only the summed
  // cost picks `cheap`, so this test can tell all three rules apart.
  assert.equal((h.completeCalls[0]!.model as { id: string }).id, 'cheap')
})

test('titles: the prompt-time gate is exactly ten trimmed characters', async t => {
  const short = harness()
  const exact = harness()
  const padded = harness()
  t.after(() => {
    short.emit('session_shutdown')
    exact.emit('session_shutdown')
    padded.emit('session_shutdown')
  })
  for (const h of [short, exact, padded]) h.emit('session_start', {})

  short.emit('input', { source: 'rpc', text: '123456789' })
  exact.emit('input', { source: 'rpc', text: '1234567890' })
  padded.emit('input', { source: 'rpc', text: '   123456789   ' })
  await flush()

  assert.equal(short.completeCalls.length, 0, 'nine characters is too short to title from')
  assert.equal(exact.completeCalls.length, 1, 'ten characters is enough')
  assert.equal(padded.completeCalls.length, 0, 'the prompt is trimmed before the gate')
})

test('titles: a rejected model call reopens the title for a later prompt', async t => {
  const h = harness()
  t.after(() => h.emit('session_shutdown'))
  h.setCompleteResult(() => {
    throw new Error('provider exploded')
  })

  h.emit('session_start', {})
  h.emit('input', { source: 'rpc', text: 'derive a title' })
  await flush()
  assert.equal(h.completeCalls.length, 1)
  // The rejection must not escape into pi and must keep the provisional title.
  assert.equal(h.titleWidgets.length, 1)
  assert.deepEqual(decodeTitleWidget(h.titleWidgets[0]), { title: 'derive a title', provisional: true })

  h.setCompleteResult(() => ({ content: [{ type: 'text', text: '{"title":"Recovered"}' }] }))
  h.emit('input', { source: 'rpc', text: 'try this instead' })
  await flush()
  assert.equal(h.completeCalls.length, 2, 'a rejection reopens the latch like an empty reply')
  assert.deepEqual(decodeTitleWidget(h.titleWidgets.at(-1)), { title: 'Recovered', provisional: false })
})

test('titles: a restored session is never titled at turn end either', async t => {
  const restored = harness({
    entries: [
      { type: 'model_change' },
      { type: 'message', message: { role: 'user' } },
      { type: 'message', message: { role: 'assistant' } }
    ]
  })
  t.after(() => restored.emit('session_shutdown'))
  restored.emit('session_start', {})
  restored.emit('input', { source: 'rpc', text: 'history already exists' })
  restored.emit('message_end', {
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'A long assistant reply for the restored session.' }]
    }
  })
  restored.emit('agent_settled', {})
  await flush()
  assert.equal(restored.completeCalls.length, 0)
  assert.deepEqual(restored.titleWidgets, [], 'a restored session is never titled')
})

test('titles: a fresh session whose only prompt was a command is never titled from the reply', async t => {
  const commandFirst = harness()
  t.after(() => commandFirst.emit('session_shutdown'))
  commandFirst.emit('session_start', {})
  commandFirst.emit('input', { source: 'rpc', text: '/compact' })
  commandFirst.emit('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'Compacted the conversation successfully.' }] }
  })
  commandFirst.emit('agent_settled', {})
  await flush()
  assert.equal(commandFirst.completeCalls.length, 0)
  assert.deepEqual(commandFirst.titleWidgets, [], 'no title without a real user prompt')
})

test('client MCP servers: consumes one-shot file, registers servers, survives /reload with cloned config, unlinks file, scrubs env, and logs sanitized errors', t => {
  const registryGlobals = globalThis as Record<symbol, unknown>
  delete registryGlobals[CLIENT_MCP_SERVERS_REGISTRY]
  const previous = process.env[PI_ACP_MCP_SERVERS_FILE_ENV]
  const originalConsoleError = console.error
  const errors: string[] = []
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(' '))
  }
  t.after(() => {
    delete registryGlobals[CLIENT_MCP_SERVERS_REGISTRY]
    console.error = originalConsoleError
    if (previous === undefined) delete process.env[PI_ACP_MCP_SERVERS_FILE_ENV]
    else process.env[PI_ACP_MCP_SERVERS_FILE_ENV] = previous
  })

  const secret = 'secret-bearer-xyz'
  const written = writeClientMcpServersFile([
    { name: 'local', config: { command: '/usr/bin/mcp', args: ['--stdio'], env: { API_KEY: secret } } },
    { name: 'failing', config: { url: 'https://mcp.example.com', headers: { Authorization: `Bearer ${secret}` } } },
    {
      name: 'bridged',
      config: {
        url: 'http://127.0.0.1:9999/mcp-s',
        headers: { Authorization: `Bearer ${secret}` },
        protocol: '2026-07-28'
      }
    }
  ])
  process.env[PI_ACP_MCP_SERVERS_FILE_ENV] = written.filePath

  const registered: Array<{ name: string; config: unknown }> = []
  const h = harness({
    registerMcpServer: (name, config) => {
      if (name === 'failing') throw new TypeError(`failed with secret ${secret}`)
      // Mutate the received config object to verify /reload gets a clean structuredClone.
      const mutable = config as { args?: string[]; headers?: Record<string, string> }
      if (mutable.args) mutable.args.push('--mutated')
      if (mutable.headers) mutable.headers['X-Mutated'] = '1'
      registered.push({ name, config: structuredClone(config) })
    }
  })
  t.after(() => h.emit('session_shutdown'))

  assert.equal(process.env[PI_ACP_MCP_SERVERS_FILE_ENV], undefined, 'env var must be scrubbed')
  assert.equal(existsSync(written.filePath), false, 'one-shot file must be unlinked on load')
  assert.equal(existsSync(dirname(written.filePath)), false, 'private parent dir must be removed')
  assert.equal(registered.length, 2)
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /failed to register client MCP server "failing" \(TypeError\)/)
  assert.ok(!errors.join('\n').includes(secret), 'stderr warning must never leak secret values')

  // Factory /reload with scrubbed env re-registers all cached client MCP servers from clean clones.
  const reloadedRegistrations: Array<{ name: string; config: unknown }> = []
  const reloaded = harness({
    registerMcpServer: (name, config) => {
      reloadedRegistrations.push({ name, config })
    }
  })
  t.after(() => reloaded.emit('session_shutdown'))
  assert.deepEqual(reloadedRegistrations, [
    { name: 'local', config: { command: '/usr/bin/mcp', args: ['--stdio'], env: { API_KEY: secret } } },
    { name: 'failing', config: { url: 'https://mcp.example.com', headers: { Authorization: `Bearer ${secret}` } } },
    {
      name: 'bridged',
      config: {
        url: 'http://127.0.0.1:9999/mcp-s',
        headers: { Authorization: `Bearer ${secret}` },
        protocol: '2026-07-28'
      }
    }
  ])

  // Explicit empty env clears the cache so subsequent reload registers nothing.
  process.env[PI_ACP_MCP_SERVERS_FILE_ENV] = ''
  const clearedRegistrations: Array<{ name: string; config: unknown }> = []
  const cleared = harness({
    registerMcpServer: (name, config) => {
      clearedRegistrations.push({ name, config })
    }
  })
  t.after(() => cleared.emit('session_shutdown'))
  assert.deepEqual(clearedRegistrations, [])

  // Missing registerMcpServer logs a single warning and still unlinks the file.
  errors.length = 0
  const written2 = writeClientMcpServersFile([{ name: 'srv', config: { command: '/usr/bin/mcp' } }])
  process.env[PI_ACP_MCP_SERVERS_FILE_ENV] = written2.filePath
  const h2 = harness()
  t.after(() => h2.emit('session_shutdown'))
  assert.equal(existsSync(written2.filePath), false)
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /does not support registerMcpServer/)
})

test('acpExtension rejects incompatible session-liveness host before any side effects', () => {
  const registrySymbol = Symbol.for('@agegr/pi-web/session-liveness/v1')
  const registryGlobals = globalThis as Record<symbol, unknown>
  const previousRegistry = registryGlobals[registrySymbol]
  const previousRoots = process.env[WORKSPACE_ROOTS_ENV]
  const previousPrompt = process.env[CLIENT_SYSTEM_PROMPT_ENV]
  const previousMcpFile = process.env[PI_ACP_MCP_SERVERS_FILE_ENV]

  const written = writeClientMcpServersFile([{ name: 'srv', config: { command: '/usr/bin/mcp' } }])
  const workspaceRootsValue = JSON.stringify(['/workspace/a'])
  const systemPromptValue = JSON.stringify({ mode: 'append', text: 'strict prompt' })
  process.env[WORKSPACE_ROOTS_ENV] = workspaceRootsValue
  process.env[CLIENT_SYSTEM_PROMPT_ENV] = systemPromptValue
  process.env[PI_ACP_MCP_SERVERS_FILE_ENV] = written.filePath
  registryGlobals[registrySymbol] = { version: 2 }

  const hooks: string[] = []
  const tools: string[] = []
  const commands: string[] = []
  const mcpServers: string[] = []
  const pi = {
    events: {
      on: () => () => {},
      emit: () => {}
    },
    on: (name: string) => {
      hooks.push(name)
    },
    registerCommand: (name: string) => {
      commands.push(name)
    },
    registerTool: (tool: { name: string }) => {
      tools.push(tool.name)
    },
    registerMcpServer: (name: string) => {
      mcpServers.push(name)
    }
  }

  try {
    assert.throws(
      () => acpExtension(pi as unknown as Parameters<typeof acpExtension>[0]),
      /Incompatible session-liveness host/
    )
    assert.equal(process.env[WORKSPACE_ROOTS_ENV], workspaceRootsValue, 'workspace roots env must remain intact')
    assert.equal(process.env[CLIENT_SYSTEM_PROMPT_ENV], systemPromptValue, 'system prompt env must remain intact')
    assert.equal(process.env[PI_ACP_MCP_SERVERS_FILE_ENV], written.filePath, 'MCP file env must remain intact')
    assert.equal(existsSync(written.filePath), true, 'MCP servers file must not be unlinked')
    assert.deepEqual(mcpServers, [], 'zero MCP servers registered')
    assert.deepEqual(hooks, [], 'zero hooks registered')
    assert.deepEqual(tools, [], 'zero tools registered')
    assert.deepEqual(commands, [], 'zero commands registered')
  } finally {
    if (previousRegistry === undefined) delete registryGlobals[registrySymbol]
    else registryGlobals[registrySymbol] = previousRegistry
    if (previousRoots === undefined) delete process.env[WORKSPACE_ROOTS_ENV]
    else process.env[WORKSPACE_ROOTS_ENV] = previousRoots
    if (previousPrompt === undefined) delete process.env[CLIENT_SYSTEM_PROMPT_ENV]
    else process.env[CLIENT_SYSTEM_PROMPT_ENV] = previousPrompt
    if (previousMcpFile === undefined) delete process.env[PI_ACP_MCP_SERVERS_FILE_ENV]
    else process.env[PI_ACP_MCP_SERVERS_FILE_ENV] = previousMcpFile
    written.cleanup()
  }
})
