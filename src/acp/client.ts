import { methods, RequestError, type AgentContext } from '@agentclientprotocol/sdk/unstable'
import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  SessionUpdate
} from '@agentclientprotocol/sdk/unstable'

export type RequestOptions = { cancellationSignal?: AbortSignal }

/** ACP v2 display-only terminal updates emitted by the engine on v2 connections. */
export type DisplayTerminalUpdate =
  | {
      sessionUpdate: 'terminal_update'
      terminalId: string
      command?: string | null
      cwd?: string | null
      output?: { data: string } | null
      exitStatus?: { exitCode?: number | null; signal?: string | null } | null
    }
  | {
      sessionUpdate: 'terminal_output_chunk'
      terminalId: string
      data: string
    }

export type AcpSessionUpdate = SessionUpdate | DisplayTerminalUpdate

export type AcpSessionNotification = {
  sessionId: string
  update: AcpSessionUpdate
}

/**
 * Narrow client-facing surface the agent calls back into. This is the subset
 * of ACP client methods the adapter actually uses, expressed as a small
 * interface so tests can supply lightweight fakes. In production it is backed
 * by {@link ClientConnection} over the SDK's connection-scoped `AgentContext`.
 */
export interface AcpClient {
  sessionUpdate(params: AcpSessionNotification): Promise<void>
  requestPermission(params: RequestPermissionRequest, options?: RequestOptions): Promise<RequestPermissionResponse>
  createElicitation(params: CreateElicitationRequest, options?: RequestOptions): Promise<CreateElicitationResponse>
}

/**
 * Bridges {@link AcpClient} to the `AgentContext` exposed by
 * `AgentApp.connect(...)` as `connection.client`. The peer handle stays valid
 * for the entire connection lifetime, so it is captured once at construction.
 */
export class ClientConnection implements AcpClient {
  constructor(private readonly ctx: AgentContext) {}

  sessionUpdate(params: AcpSessionNotification): Promise<void> {
    return this.ctx.notify(methods.client.session.update, params as SessionNotification)
  }

  requestPermission(params: RequestPermissionRequest, options?: RequestOptions): Promise<RequestPermissionResponse> {
    return this.ctx.request(methods.client.session.requestPermission, params, options)
  }

  createElicitation(params: CreateElicitationRequest, options?: RequestOptions): Promise<CreateElicitationResponse> {
    return this.ctx.request(methods.client.elicitation.create, params, options)
  }
}

/**
 * Connection-scoped ACP agent lifecycle + initialize state machine shared by
 * v1 (`createPiAcpAgentApp`) and v2 (`createPiAcpV2AgentApp`).
 */
export function createAgentLifecycle<TAgent extends { dispose(): void }>(onAgent?: (agent: TAgent | null) => void) {
  let active: TAgent | null = null
  // `initializing` closes the race where two concurrent initialize requests
  // both observed a false boolean.
  let initializeState: 'uninitialized' | 'initializing' | 'initialized' = 'uninitialized'

  const getAgent = (): TAgent => {
    if (!active) throw RequestError.internalError({}, 'pi-acp agent is not connected')
    return active
  }

  return {
    getAgent,
    getInitializedAgent(): TAgent {
      const agent = getAgent()
      if (initializeState !== 'initialized') {
        throw RequestError.invalidRequest({}, 'Agent is not initialized: call initialize first')
      }
      return agent
    },
    attach(agent: TAgent, signal: AbortSignal, hooks?: { onDetach?: () => void; onAbort?: () => void }): void {
      active = agent
      initializeState = 'uninitialized'
      onAgent?.(agent)

      signal.addEventListener(
        'abort',
        () => {
          if (active === agent) {
            active = null
            initializeState = 'uninitialized'
            hooks?.onDetach?.()
            onAgent?.(null)
          }
          hooks?.onAbort?.()
          agent.dispose()
        },
        { once: true }
      )
    },
    async runInitialize<T>(run: (agent: TAgent) => Promise<T>): Promise<T> {
      if (initializeState !== 'uninitialized') {
        throw RequestError.invalidRequest({}, 'Agent is already initializing or initialized')
      }
      const agent = getAgent()
      initializeState = 'initializing'
      try {
        const response = await run(agent)
        if (active !== agent) {
          throw RequestError.requestCancelled({}, 'ACP connection closed during initialize')
        }
        initializeState = 'initialized'
        return response
      } catch (error) {
        // Do not reset state belonging to a newer connection.
        if (active === agent) initializeState = 'uninitialized'
        throw error
      }
    }
  }
}
