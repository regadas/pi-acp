import { agent as acpAgent, McpOverAcpCaller, methods, type AgentApp } from '@agentclientprotocol/sdk/unstable'
import { McpOverAcpHttpBridge } from '@agentclientprotocol/sdk/experimental/mcp-http'
import { agentProtocolRouter, type AgentProtocolRouter } from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { PI_ACP_VERSION, PiAcpAgent } from './agent.js'
import { ClientConnection, createAgentLifecycle } from './client.js'
import { createPiAcpV2AgentApp } from './v2/app.js'
import type { SessionStore } from './session-store.js'

/**
 * Builds the ACP agent app with exactly the methods this adapter implements
 * and advertises (see `PiAcpAgent.initialize`). The `PiAcpAgent` instance is
 * created per connection in `onConnect` because it needs the
 * connection-scoped client peer handle.
 */
export function createPiAcpAgentApp(opts?: {
  onAgent?: (agent: PiAcpAgent | null) => void
  /** Injects the session store backing list/load/delete (tests use temp stores). */
  store?: SessionStore
}): AgentApp {
  const lifecycle = createAgentLifecycle<PiAcpAgent>(opts?.onAgent)
  const mcpCaller = new McpOverAcpCaller({ clientInfo: { name: 'pi-acp', version: PI_ACP_VERSION } })
  const mcpBridge = new McpOverAcpHttpBridge(mcpCaller)

  return acpAgent({ name: 'pi-acp' })
    .onConnect(connection => {
      const agent = new PiAcpAgent(new ClientConnection(connection.client), opts?.store, {
        adaptAcpMcpServer: server => mcpBridge.toHttp(connection.client, server)
      })
      lifecycle.attach(agent, connection.signal)
    })
    .onRequest(methods.agent.initialize, ctx => lifecycle.runInitialize(agent => agent.initialize(ctx.params)))
    .onRequest(methods.agent.authenticate, ctx => lifecycle.getInitializedAgent().authenticate(ctx.params))
    .onRequest(methods.agent.session.new, ctx => lifecycle.getInitializedAgent().newSession(ctx.params))
    .onRequest(methods.agent.session.load, ctx => lifecycle.getInitializedAgent().loadSession(ctx.params))
    .onRequest(methods.agent.session.list, ctx => lifecycle.getInitializedAgent().listSessions(ctx.params))
    .onRequest(methods.agent.session.resume, ctx => lifecycle.getInitializedAgent().resumeSession(ctx.params))
    .onRequest(methods.agent.session.fork, ctx => lifecycle.getInitializedAgent().forkSession(ctx.params))
    .onRequest(methods.agent.session.close, ctx => lifecycle.getInitializedAgent().closeSession(ctx.params))
    .onRequest(methods.agent.session.delete, ctx => lifecycle.getInitializedAgent().deleteSession(ctx.params))
    .onRequest(methods.agent.session.status, ctx => lifecycle.getInitializedAgent().sessionStatus(ctx.params))
    .onRequest(methods.agent.session.setTitle, ctx => lifecycle.getInitializedAgent().setSessionTitle(ctx.params))
    .onRequest(methods.agent.session.setConfigOption, ctx =>
      lifecycle.getInitializedAgent().setSessionConfigOption(ctx.params)
    )
    .onRequest(methods.agent.session.prompt, ctx => lifecycle.getInitializedAgent().prompt(ctx.params, ctx.signal))
    .onNotification(methods.agent.session.cancel, ctx => lifecycle.getInitializedAgent().cancel(ctx.params))
    .onNotification(methods.agent.mcp.message, mcpCaller.handleNotification)
}

/**
 * The ACP entrypoint: routes each connection's first `initialize` request to
 * the v1 or v2 handler chain by its requested protocol version (v2-capable
 * clients asking for version 1 get v1; a version above 2 negotiates down to
 * 2). The v1 chain is exactly `createPiAcpAgentApp`; the v2 chain is the
 * experimental subset pi RPC can honestly back.
 */
export function createPiAcpProtocolRouter(opts?: {
  onAgent?: (agent: PiAcpAgent | null) => void
  store?: SessionStore
}): AgentProtocolRouter {
  return agentProtocolRouter().withV1(createPiAcpAgentApp(opts)).withV2(createPiAcpV2AgentApp(opts))
}
