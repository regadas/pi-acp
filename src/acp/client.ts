import { methods, type AgentContext } from '@agentclientprotocol/sdk/unstable'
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
