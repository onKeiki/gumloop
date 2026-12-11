import { Database } from 'bun:sqlite'
import { createGumloopHandler } from '@onkeiki/gumloop'

function required(name: string): string {
  const value = Bun.env[name]?.trim()
  if (!value) throw new Error('Set ' + name + ' before starting the Gumloop example.')
  return value
}

const keikiAgentId = required('KEIKI_AGENT_ID')
const signingSecret = required('KEIKI_SIGNING_SECRET')
const gumloopAgentId = required('GUMLOOP_AGENT_ID')
const gumloopApiKey = required('GUMLOOP_API_KEY')

const database = new Database(Bun.env.GUMLOOP_SESSION_DB ?? import.meta.dir + '/sessions.sqlite')
database.run('CREATE TABLE IF NOT EXISTS sessions (conversation_key TEXT PRIMARY KEY, session_id TEXT NOT NULL)')
const find = database.query<{ session_id: string }, [string]>(
  'SELECT session_id FROM sessions WHERE conversation_key = ?',
)
const save = database.query(
  'INSERT INTO sessions (conversation_key, session_id) VALUES (?, ?) ON CONFLICT (conversation_key) DO UPDATE SET session_id = excluded.session_id',
)

const handleTurn = createGumloopHandler({
  keikiAgentId,
  signingSecret,
  gumloopAgentId,
  gumloopApiKey,
  sessions: {
    get: (key) => find.get(key)?.session_id,
    set: (key, sessionId) => { save.run(key, sessionId) },
  },
})

const server = Bun.serve({
  port: Number(Bun.env.PORT ?? 8789),
  fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/health' && request.method === 'GET') return new Response('ok')
    if (pathname === '/keiki/turn') return handleTurn(request)
    return new Response(null, { status: 404 })
  },
})

console.log('Gumloop agent webhook listening on port ' + server.port + ' at /keiki/turn')
