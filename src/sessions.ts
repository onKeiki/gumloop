import { type, type Type } from 'arktype'
import { setTimeout } from 'node:timers/promises'

const API_URL = 'https://api.gumloop.com/api/v1'

const sessionIdResponse = type({ session: { id: 'string > 0' } })
const queuedResponse = type({ message_id: 'string > 0', status: "'accepted'" })
const message = type({
  id: 'string | null',
  role: 'string | null',
  'content?': 'string | null',
  'parts?': type({ type: 'string', 'text?': 'string' }).array().or('null'),
})
const sessionResponse = type({
  session: {
    state: "'idle' | 'processing' | 'queued' | 'completed' | 'failed' | 'approval_required' | null",
    messages: message.array(),
  },
})

export class GumloopError extends Error {}

export type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export function createSessions(apiKey: string, fetcher: Fetcher) {
  async function request(path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers)
    headers.set('Authorization', 'Bearer ' + apiKey)
    if (init.body) headers.set('Content-Type', 'application/json')
    return fetcher(API_URL + path, { ...init, headers, redirect: 'error' })
  }

  async function parseResponse<T>(
    response: Response,
    schema: Type<T>,
    invalidResponse: string,
  ): Promise<Type<T>['infer']> {
    if (!response.ok) {
      await response.body?.cancel()
      throw new GumloopError('gumloop_http_' + response.status)
    }
    const parsed = schema(await response.json())
    if (parsed instanceof type.errors) throw new GumloopError(invalidResponse)
    return parsed
  }

  const sessionPath = (id: string) => '/sessions/' + encodeURIComponent(id)

  return {
    async create(agentId: string, signal: AbortSignal): Promise<string> {
      const response = await request('/agents/' + encodeURIComponent(agentId) + '/sessions', {
        method: 'POST',
        body: '{}',
        signal,
      })
      const parsed = await parseResponse(response, sessionIdResponse, 'gumloop_invalid_session')
      return parsed.session.id
    },

    async send(sessionId: string, input: string, key: string, signal: AbortSignal): Promise<string> {
      const response = await request(sessionPath(sessionId) + '/messages', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: JSON.stringify({ input, delivery: 'queued' }),
        signal,
      })
      const parsed = await parseResponse(response, queuedResponse, 'gumloop_invalid_message_receipt')
      return parsed.message_id
    },

    async reply(sessionId: string, inputId: string, signal: AbortSignal): Promise<string> {
      for (;;) {
        const response = await request(sessionPath(sessionId), { signal })
        if (response.status === 429 || response.status >= 500) {
          await response.body?.cancel()
        } else {
          const parsed = await parseResponse(response, sessionResponse, 'gumloop_invalid_transcript')
          const { state, messages } = parsed.session
          if (state === 'approval_required') throw new GumloopError('gumloop_approval_required')
          // A queue receipt can arrive while GET still returns the previous completed turn.
          const inputIndex = messages.findIndex(({ id, role }) => id === inputId && role === 'user')
          if (inputIndex >= 0) {
            if (state === 'failed') throw new GumloopError('gumloop_session_failed')
            if (state === 'completed') {
              const answer: string[] = []
              for (const entry of messages.slice(inputIndex + 1)) {
                if (entry.role === 'user') break
                if (entry.role !== 'assistant') continue
                const text = entry.parts
                  ?.filter((part) => part.type === 'text')
                  .map((part) => part.text ?? '')
                  .join('')
                  .trim()
                const content = text || entry.content?.trim()
                if (content) answer.push(content)
              }
              if (answer.length > 0) return answer.join('\n\n')
              throw new GumloopError('gumloop_empty_reply')
            }
          }
        }
        await setTimeout(1_000, undefined, { signal })
      }
    },

    async cancel(sessionId: string): Promise<void> {
      const response = await request(sessionPath(sessionId) + '/cancel', {
        method: 'POST',
        signal: AbortSignal.timeout(5_000),
      })
      await response.body?.cancel()
      if (!response.ok) throw new GumloopError('gumloop_cancel_http_' + response.status)
    },
  }
}
