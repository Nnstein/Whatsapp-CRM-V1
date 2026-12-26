import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { PGlite, type PGliteInterface } from '@electric-sql/pglite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const ACCOUNT = '00000000-0000-4000-8000-000000000001'
const CONFIG = '00000000-0000-4000-8000-000000000002'
const AGENT_A = '00000000-0000-4000-8000-000000000101'
const AGENT_B = '00000000-0000-4000-8000-000000000102'
const AGENT_C = '00000000-0000-4000-8000-000000000103'
const CONVERSATION_A = '00000000-0000-4000-8000-000000000201'
const CONVERSATION_B = '00000000-0000-4000-8000-000000000202'
const CONVERSATION_QUEUE_1 = '00000000-0000-4000-8000-000000000203'
const CONVERSATION_QUEUE_2 = '00000000-0000-4000-8000-000000000204'
const PHONE_A = '96550001111'
const PHONE_B = '96550002222'
const PHONE_C = '96550003333'

const migrationPath = resolve(
  process.cwd(),
  'supabase/migrations/054_agent_whatsapp_relay.sql',
)
const migrationSql = await readFile(migrationPath, 'utf8')

// Minimal real schema required by migration 054. The relay tables, constraints,
// PL/pgSQL functions, and subsequent queries all come from the real migration.
const BASE_SCHEMA = `
  CREATE ROLE anon;
  CREATE ROLE authenticated;
  CREATE ROLE service_role;
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (id uuid PRIMARY KEY);

  CREATE TABLE public.accounts (id uuid PRIMARY KEY);
  CREATE TABLE public.whatsapp_config (
    id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE
  );
  CREATE TABLE public.profiles (
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    notification_phone text,
    PRIMARY KEY (user_id, account_id)
  );
  CREATE TABLE public.conversations (
    id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    handling_mode text NOT NULL DEFAULT 'ai',
    ai_autoreply_disabled boolean NOT NULL DEFAULT false,
    ai_reply_count integer NOT NULL DEFAULT 0,
    assigned_agent_id uuid,
    status text NOT NULL DEFAULT 'open',
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE public.messages (id uuid PRIMARY KEY);
  CREATE TABLE public.flow_runs (
    id uuid PRIMARY KEY,
    conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
    account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    status text NOT NULL,
    ended_at timestamptz,
    end_reason text
  );

  CREATE FUNCTION public.is_account_member(uuid)
  RETURNS boolean LANGUAGE sql STABLE AS 'SELECT true';

  CREATE FUNCTION public.create_handoff_notification(uuid, uuid, text)
  RETURNS void LANGUAGE plpgsql AS 'BEGIN END';
`

interface RelaySession {
  id: string
  conversation_id: string
  agent_user_id: string
  agent_phone: string
  status: 'queued' | 'awaiting_start' | 'active' | 'ended'
}

interface CreateResult {
  created: boolean
  action: string
  session: RelaySession
}

interface EndResult {
  ended: boolean
  promoted_sessions: Array<{
    session: RelaySession
    action: 'send_freeform' | 'send_template'
  }>
}

async function seedAccount(db: PGliteInterface, conversationIds: string[]) {
  await db.exec(`
    INSERT INTO public.accounts (id) VALUES ('${ACCOUNT}');
    INSERT INTO public.whatsapp_config (id, account_id)
    VALUES ('${CONFIG}', '${ACCOUNT}');
    INSERT INTO auth.users (id) VALUES
      ('${AGENT_A}'), ('${AGENT_B}'), ('${AGENT_C}');
  `)

  for (const conversationId of conversationIds) {
    await db.query(
      'INSERT INTO public.conversations (id, account_id) VALUES ($1, $2)',
      [conversationId, ACCOUNT],
    )
  }
}

async function openWindows(db: PGliteInterface, phones: string[]) {
  for (const phone of phones) {
    await db.query(
      `INSERT INTO public.agent_whatsapp_windows (
        account_id, whatsapp_config_id, agent_phone, window_expires_at
      ) VALUES ($1, $2, $3, now() + interval '1 hour')`,
      [ACCOUNT, CONFIG, phone],
    )
  }
}

async function createHandoff(
  db: PGliteInterface,
  conversationId: string,
  agentUserId: string,
  agentPhone: string,
): Promise<CreateResult> {
  const { rows } = await db.query<{ result: CreateResult }>(
    `SELECT public.relay_create_handoff(
      $1, $2, $3, $4, $5, 'Customer summary', true
    ) AS result`,
    [ACCOUNT, conversationId, CONFIG, agentUserId, agentPhone],
  )
  return rows[0]!.result
}

async function endHandoff(db: PGliteInterface, sessionId: string): Promise<EndResult> {
  const { rows } = await db.query<{ result: EndResult }>(
    "SELECT public.relay_end_and_next($1, 'agent_end') AS result",
    [sessionId],
  )
  return rows[0]!.result
}

async function sessionStatus(db: PGliteInterface, conversationId: string) {
  const { rows } = await db.query<{ status: RelaySession['status'] }>(
    'SELECT status FROM public.agent_relay_sessions WHERE conversation_id = $1',
    [conversationId],
  )
  return rows[0]?.status
}

describe('migration 054 duplicate-phone preflight', () => {
  it('rejects existing normalized duplicates with actionable details', async () => {
    const db = await PGlite.create()
    try {
      await db.exec(BASE_SCHEMA)
      await db.exec(`
        INSERT INTO public.accounts (id) VALUES ('${ACCOUNT}');
        INSERT INTO auth.users (id) VALUES ('${AGENT_A}'), ('${AGENT_B}');
        INSERT INTO public.profiles (user_id, account_id, notification_phone)
        VALUES
          ('${AGENT_A}', '${ACCOUNT}', '+965 5000 1111'),
          ('${AGENT_B}', '${ACCOUNT}', '96550001111');
      `)

      const error = await db.exec(migrationSql).then(
        () => null,
        (cause: unknown) => cause as Error,
      )

      expect(error).toBeInstanceOf(Error)
      expect(error?.message).toContain('duplicate normalized profiles.notification_phone')
      expect(error?.message).toContain(ACCOUNT)
      expect(error?.message).toContain(PHONE_A)
      expect(error?.message).toContain(AGENT_A)
      expect(error?.message).toContain(AGENT_B)
    } finally {
      await db.close()
    }
  }, 30_000)
})

describe('migration 054 PostgreSQL relay queue lifecycle', () => {
  let templateDb: PGlite
  let db: PGliteInterface

  beforeAll(async () => {
    templateDb = await PGlite.create()
    await templateDb.exec(BASE_SCHEMA)
    await templateDb.exec(migrationSql)
  }, 30_000)

  beforeEach(async () => {
    db = await templateDb.clone()
  })

  afterEach(async () => {
    await db.close()
  })

  afterAll(async () => {
    await templateDb.close()
  })

  it('skips a queued customer whose agent is occupied elsewhere', async () => {
    await seedAccount(db, [
      CONVERSATION_A,
      CONVERSATION_B,
      CONVERSATION_QUEUE_1,
      CONVERSATION_QUEUE_2,
    ])
    await openWindows(db, [PHONE_A, PHONE_B])

    const ending = await createHandoff(db, CONVERSATION_A, AGENT_A, PHONE_A)
    await createHandoff(db, CONVERSATION_B, AGENT_B, PHONE_B)

    // Oldest queue row matches the ending phone, but Agent B is occupied on PHONE_B.
    expect((await createHandoff(db, CONVERSATION_QUEUE_1, AGENT_B, PHONE_A)).action).toBe('queued')
    expect((await createHandoff(db, CONVERSATION_QUEUE_2, AGENT_C, PHONE_A)).action).toBe('queued')

    const result = await endHandoff(db, ending.session.id)

    expect(result.ended).toBe(true)
    expect(result.promoted_sessions.map((item) => item.session.conversation_id)).toEqual([
      CONVERSATION_QUEUE_2,
    ])
    expect(await sessionStatus(db, CONVERSATION_QUEUE_1)).toBe('queued')
    expect(await sessionStatus(db, CONVERSATION_QUEUE_2)).toBe('active')
    expect(await sessionStatus(db, CONVERSATION_B)).toBe('active')
  })

  it('skips a queued customer whose phone is occupied elsewhere', async () => {
    await seedAccount(db, [
      CONVERSATION_A,
      CONVERSATION_B,
      CONVERSATION_QUEUE_1,
      CONVERSATION_QUEUE_2,
    ])
    await openWindows(db, [PHONE_A, PHONE_B])

    const ending = await createHandoff(db, CONVERSATION_A, AGENT_A, PHONE_A)
    await createHandoff(db, CONVERSATION_B, AGENT_B, PHONE_B)

    // Agent A is free after the ending session, but PHONE_B remains occupied by Agent B.
    expect((await createHandoff(db, CONVERSATION_QUEUE_1, AGENT_A, PHONE_B)).action).toBe('queued')
    expect((await createHandoff(db, CONVERSATION_QUEUE_2, AGENT_C, PHONE_A)).action).toBe('queued')

    const result = await endHandoff(db, ending.session.id)

    expect(result.ended).toBe(true)
    expect(result.promoted_sessions.map((item) => item.session.conversation_id)).toEqual([
      CONVERSATION_QUEUE_2,
    ])
    expect(await sessionStatus(db, CONVERSATION_QUEUE_1)).toBe('queued')
    expect(await sessionStatus(db, CONVERSATION_QUEUE_2)).toBe('active')
    expect(await sessionStatus(db, CONVERSATION_B)).toBe('active')
  })

  it('promotes two independent slots after an agent phone reassignment', async () => {
    await seedAccount(db, [
      CONVERSATION_A,
      CONVERSATION_QUEUE_1,
      CONVERSATION_QUEUE_2,
    ])
    await openWindows(db, [PHONE_A, PHONE_B, PHONE_C])

    const ending = await createHandoff(db, CONVERSATION_A, AGENT_A, PHONE_A)

    // One customer waits for Agent A; the other waits for the phone Agent A vacates.
    expect((await createHandoff(db, CONVERSATION_QUEUE_1, AGENT_A, PHONE_B)).action).toBe('queued')
    expect((await createHandoff(db, CONVERSATION_QUEUE_2, AGENT_B, PHONE_A)).action).toBe('queued')

    const result = await endHandoff(db, ending.session.id)

    expect(result.ended).toBe(true)
    expect(result.promoted_sessions.map((item) => item.session.conversation_id)).toEqual([
      CONVERSATION_QUEUE_1,
      CONVERSATION_QUEUE_2,
    ])
    expect(result.promoted_sessions.map((item) => item.action)).toEqual([
      'send_freeform',
      'send_freeform',
    ])
    expect(await sessionStatus(db, CONVERSATION_QUEUE_1)).toBe('active')
    expect(await sessionStatus(db, CONVERSATION_QUEUE_2)).toBe('active')
  })
})
