import { createHmac } from 'node:crypto'
import { expect, test } from 'bun:test'
import type { KeikiTurn } from '@onkeiki/channels'
import { createGumloopHandler, type GumloopHandlerOptions } from '../src/index.js'

const secret = 'test-signing-secret'
const agent = 'keiki-agent'
const gumloopAgent = 'gumloop-agent'

function turn(turnId: string, conversationId = 'chat-a'): KeikiTurn {
  const apiBase = 'https://keiki.example/api/v1'
  return {
    type: 'keiki.turn',
    version: 1,
    agentId: agent,
    turnId,
    conversationId,
    channel: { channel: 'sms' },
    heldBack: false,
    silent: false,
    quietLoop: false,
    messages: [{ text: turnId }],
    context: {},
    instructions: '',
    history: [],
    keiki: { apiBase, turnUrl: apiBase + '/turns/' + turnId, mcpUrl: apiBase + '/harness/mcp' },
    deadline: new Date(Date.now() + 10_000).toISOString(),
  }
}

function dispatch(payload: KeikiTurn, signingSecret = secret): Request {
  const body = JSON.stringify(payload)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = createHmac('sha256', signingSecret).update(timestamp + '.' + body).digest('hex')
  return new Request('https://bridge.example/keiki/turn', {
    method: 'POST',
    body,
    headers: { 'Keiki-Turn-Id': payload.turnId, 'Keiki-Signature': 't=' + timestamp + ',v1=' + signature },
  })
}

function fixture() {
  const jobs: Promise<void>[] = []
  const sessions = new Map<string, string>()
  const transcript = new Map<string, object[]>()
  const replies: unknown[] = []
  const completions: unknown[] = []
  const submissions: { sessionId: string; key: string | null }[] = []
  let approvalRequired = false

  const fetcher: NonNullable<GumloopHandlerOptions['fetch']> = async (input, init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    if (url.hostname === 'keiki.example') {
      expect(headers.get('Authorization')).toMatch(/^Bearer kts1\./)
      const body: unknown = await new Response(init?.body).json()
      if (url.pathname.endsWith('/messages')) replies.push(body)
      else if (url.pathname.endsWith('/complete')) completions.push(body)
      else throw new Error('Unexpected Keiki URL')
      return Response.json({ ok: true })
    }

    expect(url.hostname).toBe('api.gumloop.com')
    expect(headers.get('Authorization')).toBe('Bearer test-gumloop-key')
    if (url.pathname === '/api/v1/agents/' + gumloopAgent + '/sessions') {
      expect(await new Response(init?.body).json()).toEqual({})
      const id = 'session-' + (transcript.size + 1)
      transcript.set(id, [])
      return Response.json({ session: { id } }, { status: 201 })
    }
    const sessionId = url.pathname.split('/')[4]
    const messages = transcript.get(sessionId)
    if (!messages) throw new Error('Unexpected session')
    if (url.pathname.endsWith('/messages')) {
      const key = headers.get('Idempotency-Key')
      submissions.push({ sessionId, key })
      const body = await new Response(init?.body).json()
      expect(body.delivery).toBe('queued')
      expect(typeof body.input).toBe('string')
      const id = 'msg-' + key
      messages.push(
        { id, role: 'user', content: body.input, parts: null },
        { id: null, role: 'assistant', content: null, parts: [
          { type: 'text', text: 'Reply to ' },
          { type: 'tool_invocation', result: { internal: true } },
          { type: 'text', text: body.input },
        ] },
      )
      return Response.json({ status: 'accepted', message_id: id }, { status: 202 })
    }
    return Response.json({ session: { state: approvalRequired ? 'approval_required' : 'completed', messages } })
  }

  const options: GumloopHandlerOptions = {
    keikiAgentId: agent,
    signingSecret: secret,
    gumloopAgentId: gumloopAgent,
    gumloopApiKey: 'test-gumloop-key',
    sessions: {
      get: (key) => sessions.get(key),
      set: (key, id) => { sessions.set(key, id) },
    },
    waitUntil: (job) => { jobs.push(job) },
    fetch: fetcher,
  }

  return { options, jobs, replies, completions, submissions, requireApproval: () => { approvalRequired = true } }
}

test('a signed dispatch replies once and later turns retain only their own chat session', async () => {
  const f = fixture()
  const handler = createGumloopHandler(f.options)
  const first = turn('order-4731')
  expect((await handler(dispatch(first))).status).toBe(202)
  expect((await handler(dispatch(first))).status).toBe(202)
  await Promise.all(f.jobs)

  // Simulate reopening the handler while keeping its durable session store.
  const reopened = createGumloopHandler(f.options)
  expect((await reopened(dispatch(turn('follow-up')))).status).toBe(202)
  await Promise.all(f.jobs)
  expect((await reopened(dispatch({ ...turn('live-test'), heldBack: true }))).status).toBe(202)
  expect((await reopened(dispatch(turn('other-chat', 'chat-b')))).status).toBe(202)
  await Promise.all(f.jobs)

  expect(f.submissions.slice(0, 2)).toEqual([
    { sessionId: 'session-1', key: first.turnId },
    { sessionId: 'session-1', key: 'follow-up' },
  ])
  expect(new Set(f.submissions.map(({ sessionId }) => sessionId)).size).toBe(3)
  expect(f.replies).toContainEqual({ text: 'Reply to follow-up', idempotencyKey: 'follow-up' })
  expect(f.replies.filter((reply) => JSON.stringify(reply).includes(first.turnId))).toHaveLength(1)
  expect(f.completions).toEqual(Array.from({ length: 4 }, () => ({ status: 'completed' })))
})

test('invalid signatures and mismatched agents never reach Gumloop', async () => {
  const f = fixture()
  const handler = createGumloopHandler(f.options)
  expect((await handler(dispatch(turn('bad-signature'), 'wrong-key'))).status).toBe(401)
  expect((await handler(dispatch({ ...turn('wrong-agent'), agentId: 'different-agent' }))).status).toBe(401)
  expect(f.jobs).toHaveLength(0)
})

test('a silent turn is settled and Gumloop approval is surfaced without delivering partial text', async () => {
  const f = fixture()
  f.requireApproval()
  const handler = createGumloopHandler(f.options)
  await handler(dispatch({ ...turn('silent'), silent: true }))
  await Promise.all(f.jobs)
  await handler(dispatch(turn('pending-approval')))
  await Promise.all(f.jobs)
  expect(f.submissions).toHaveLength(1)
  expect(f.replies).toHaveLength(0)
  expect(f.completions).toEqual([
    { status: 'completed' },
    { status: 'failed', error: 'gumloop_approval_required' },
  ])
})
