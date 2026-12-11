import {
  completeWithRetry,
  createTurnClient,
  KeikiSignatureError,
  keikiMessagesPrompt,
  signTurnAuth,
  verifyKeikiDispatch,
  type CompleteInput,
  type KeikiTurn,
  type VerifiedKeikiRequest,
} from '@onkeiki/channels'
import { createSessions, GumloopError, type Fetcher } from './sessions.js'

export type GumloopSessionStore = {
  get(key: string): string | undefined | Promise<string | undefined>
  set(key: string, sessionId: string): void | Promise<void>
}

export type GumloopHandlerOptions = {
  keikiAgentId: string
  signingSecret: string
  gumloopAgentId: string
  gumloopApiKey: string
  sessions: GumloopSessionStore
  /** Register the asynchronous turn with a host that stops work after the response. */
  waitUntil?: (work: Promise<void>) => void
  fetch?: Fetcher
}

export function createGumloopHandler(options: GumloopHandlerOptions): (request: Request) => Promise<Response> {
  const fetcher = options.fetch ?? globalThis.fetch
  const gumloop = createSessions(options.gumloopApiKey, fetcher)
  const active = new Map<string, AbortController>()
  const busyConversations = new Set<string>()
  const seen = new Set<string>()

  return async (request) => {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
    let verified: VerifiedKeikiRequest
    try {
      verified = await verifyKeikiDispatch(
        { rawBody: await request.text(), headers: request.headers },
        {
          signingSecret: ({ agentId }) => agentId === options.keikiAgentId ? options.signingSecret : undefined,
          requireTurnToken: false,
        },
      )
    } catch (error) {
      if (error instanceof KeikiSignatureError) {
        return Response.json({ error: error.code }, { status: error.code === 'malformed_payload' ? 400 : 401 })
      }
      return Response.json({ error: 'dispatch_verification_failed' }, { status: 500 })
    }

    if (verified.kind === 'cancelled') active.get(verified.cancelled.turnId)?.abort()
    // Arrivals remain unconsumed and Keiki dispatches them as a later turn.
    if (verified.kind !== 'turn') return new Response(null, { status: 202 })

    const { turn } = verified
    const remainingMs = Date.parse(turn.deadline) - Date.now()
    if (!Number.isFinite(remainingMs)) return Response.json({ error: 'invalid_deadline' }, { status: 400 })
    if (seen.has(turn.turnId) || active.has(turn.turnId)) return new Response(null, { status: 202 })
    const key = JSON.stringify([
      options.gumloopAgentId, turn.agentId, turn.channel.channel, turn.conversationId,
      turn.heldBack ? turn.turnId : null,
    ])
    if (busyConversations.has(key)) return new Response(null, { status: 503 })

    const controller = new AbortController()
    const deadline = remainingMs > 0 ? AbortSignal.timeout(Math.min(remainingMs, 600_000)) : AbortSignal.abort()
    active.set(turn.turnId, controller)
    busyConversations.add(key)
    const work = runTurn(turn, key, controller.signal, deadline).finally(() => {
      active.delete(turn.turnId)
      busyConversations.delete(key)
      seen.add(turn.turnId)
      if (seen.size > 256) {
        const oldest = seen.values().next().value
        if (oldest !== undefined) seen.delete(oldest)
      }
    })
    if (options.waitUntil) options.waitUntil(work)
    else void work
    return new Response(null, { status: 202 })
  }

  async function runTurn(turn: KeikiTurn, key: string, cancellation: AbortSignal, deadline: AbortSignal): Promise<void> {
    const client = createTurnClient({
      turnUrl: turn.keiki.turnUrl,
      turnToken: () => signTurnAuth({
        signingSecret: options.signingSecret,
        agentId: turn.agentId,
        turnId: turn.turnId,
      }),
      fetch: (url, init) => fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) }),
    })
    const signal = AbortSignal.any([cancellation, deadline])
    let result: CompleteInput = { status: 'completed' }
    let submittedSession: string | undefined
    try {
      // Silent notices and background loops do not start a customer-facing Gumloop run.
      const input = keikiMessagesPrompt(turn.messages).trim()
      if (!turn.silent && !turn.quietLoop && input) {
        signal.throwIfAborted()
        let sessionId = turn.heldBack ? undefined : await options.sessions.get(key)
        let prompt = input
        if (!sessionId) {
          sessionId = await gumloop.create(options.gumloopAgentId, signal)
          if (!turn.heldBack) await options.sessions.set(key, sessionId)
          if (turn.heldBack && turn.history.length > 0) {
            const history = turn.history.map(({ role, content }) => role + ': ' + content).join('\n')
            prompt = 'Conversation history:\n' + history + '\n\nNew message:\n' + input
          }
        }
        signal.throwIfAborted()
        submittedSession = sessionId
        const messageId = await gumloop.send(sessionId, prompt, turn.turnId, signal)
        const answer = await gumloop.reply(sessionId, messageId, signal)
        signal.throwIfAborted()
        const delivery = await client.message(answer, { idempotencyKey: turn.turnId })
        if (!delivery.ok) {
          result = { status: 'failed', error: 'message_delivery_failed:' + delivery.code }
        }
      }
    } catch (error) {
      const code = cancellation.aborted ? 'cancelled'
        : deadline.aborted ? 'gumloop_deadline_exceeded'
        : error instanceof GumloopError ? error.message : 'gumloop_request_failed'
      result = { status: 'failed', error: code }
      if (signal.aborted && submittedSession) {
        await gumloop.cancel(submittedSession).catch(() => {
          console.error('Could not cancel the Gumloop session for Keiki turn', turn.turnId)
        })
      }
    }
    try {
      const completion = await completeWithRetry(client, result)
      if (!completion.ok) console.error('Keiki completion rejected', turn.turnId, completion.code)
    } catch {
      console.error('Keiki completion failed', turn.turnId)
    }
  }
}
