import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'

export const CHILD_CONFIRM_ENV = 'PI_ACP_CHILD_CONFIRM'
export type ChildConfirmation = { runId: string; index: number; title: string; message: string }
export type ConfirmChild = (request: ChildConfirmation, signal: AbortSignal) => Promise<boolean>

export interface ChildConfirmationServer {
  endpoint: string
  setHandler(handler: ConfirmChild): void
  close(): void
}

export async function openChildConfirmation(): Promise<ChildConfirmationServer> {
  const token = randomUUID()
  const sockets = new Set<Socket>()
  let handle: ConfirmChild | undefined
  const server = createServer(socket => {
    if (sockets.size >= 16) {
      socket.destroy()
      return
    }
    sockets.add(socket)
    const controller = new AbortController()
    socket.once('close', () => {
      sockets.delete(socket)
      controller.abort()
    })
    socket.on('error', () => socket.destroy())
    socket.setTimeout(60_000, () => socket.destroy())
    socket.setEncoding('utf8')
    let input = ''
    const receive = (chunk: string) => {
      input += chunk
      if (input.length > 8192) {
        socket.destroy()
        return
      }
      const newline = input.indexOf('\n')
      if (newline === -1) return
      socket.off('data', receive)
      let value: Record<string, unknown>
      try {
        value = JSON.parse(input.slice(0, newline))
      } catch {
        socket.destroy()
        return
      }
      if (
        !value ||
        value.token !== token ||
        typeof value.runId !== 'string' ||
        !value.runId ||
        value.runId.length > 256 ||
        typeof value.index !== 'number' ||
        !Number.isSafeInteger(value.index) ||
        value.index < 0 ||
        typeof value.title !== 'string' ||
        typeof value.message !== 'string' ||
        !handle
      ) {
        socket.end('false\n')
        return
      }
      const { runId, index, title, message } = value
      void handle({ runId, index, title, message }, controller.signal).then(
        confirmed => socket.end(confirmed ? 'true\n' : 'false\n'),
        () => socket.end('false\n')
      )
    }
    socket.on('data', receive)
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Could not bind Pi child confirmation service')
  }
  return {
    endpoint: `${address.port}:${token}`,
    setHandler(handler) {
      handle = handler
    },
    close() {
      handle = undefined
      for (const socket of sockets) socket.destroy()
      server.close()
    }
  }
}
