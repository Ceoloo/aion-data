import type { Queryable } from '../db/client.js';
import { DataError, MappingError, isDataError, toPersistenceError } from '../errors/index.js';

/** Saved in this order, so a conversation exists before its messages. Removals go the other way. */
export const CRM_KINDS = [
  'settings', 'members', 'pipelines', 'fieldDefs', 'values', 'objectTypes', 'rules', 'calendars', 'companies', 'contacts', 'threads', 'deals', 'tasks',
  'notes', 'objects', 'bookings', 'messages', 'manual', 'clicks', 'lists', 'runs', 'snippets', 'links', 'rooms', 'chats',
] as const;
export type CrmKind = (typeof CRM_KINDS)[number];
/** What this principal may do. `memberId` is who they are inside the CRM. */
export type CrmAccess = { memberId: string; edit: boolean; manage: boolean; deals: boolean; messages: boolean; all: boolean };
export interface CrmRow { kind: CrmKind; id: string; revision: number; body: Record<string, unknown> }
/** revision 0 creates; otherwise it must match the stored revision. */
export type CrmChange = CrmRow | { kind: CrmKind; id: string; revision: number; remove: true };
/** A colleague's taken time, without who it is with. */
export interface CrmBusy { id: string; calendarId: string; start: string; end: string; memberIds: string[] }
export interface CrmPage {
  access: CrmAccess; version: number;
  /** False when `rows` and `removed` are only what changed since the version asked about. */
  full: boolean;
  rows: CrmRow[]; removed: { kind: CrmKind; id: string }[];
  /** Pass back as `after`, with `version`, for the next page. */
  next: string | null;
  /** Only on the last page, and only for someone who sees just their own records. */
  busy: CrmBusy[];
}
export type CrmRefusal = 'forbidden' | 'stale' | 'in_use';
/** An expected refusal. The surrounding transaction must roll back. */
export class CrmRefusedError extends DataError {
  readonly code = 'CONCURRENCY';
  constructor(readonly reason: CrmRefusal) { super(`crm change refused: ${reason}`, { reason }); }
}

const principalPattern = /^[A-Za-z0-9._:/-]{1,128}$/;
const cursorPattern = /^([A-Za-z]{1,20})\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/;
const num = (v: unknown): number => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new MappingError('crm number out of range');
  return n;
};
type Row = Record<string, unknown>;

/**
 * Shared CRM, calendar and conversation records. Call every method inside
 * `DataLayer.transaction`: the principal is set for that transaction only.
 * Outside one it does not stick, so PostgreSQL sees no principal and refuses.
 */
export class PostgresCrmRepository {
  constructor(private readonly db: Queryable) {}

  /**
   * One page of what this principal may see. With `since`, only what changed after
   * that version. Someone limited to their own records always gets everything: a
   * record can leave their view without changing itself. Undefined when the
   * principal is not an active member.
   */
  async read(principalId: string, ask: { since?: number; version?: number; after?: string; limit: number }): Promise<CrmPage | undefined> {
    return this.run('read crm', async () => {
      // One moment in time across the queries below.
      await this.db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const access = await this.actAs(principalId);
      if (!access) return undefined;
      const version = num((await this.db.query<Row>('SELECT version FROM crm_state')).rows[0]?.version ?? 0);
      // A later page belongs to the version the first one was read at.
      if (ask.version !== undefined && ask.version !== version) throw new CrmRefusedError('stale');
      if (ask.since === version) return { access, version, full: false, rows: [], removed: [], next: null, busy: [] };
      const full = ask.since === undefined || !access.all;
      const at = ask.after === undefined ? ['', ''] : cursorPattern.exec(ask.after)?.slice(1);
      if (!at) throw new MappingError('invalid crm cursor');
      const { rows } = await this.db.query<Row>(
        `SELECT kind, id, revision, removed, CASE WHEN removed THEN NULL ELSE body END AS body FROM crm_records
          WHERE (kind, id) > ($1, $2) AND ${full ? 'NOT removed AND $3::bigint IS NOT NULL' : 'version > $3'} ORDER BY kind, id LIMIT $4`,
        [at[0], at[1], full ? 0 : ask.since, ask.limit + 1]);
      const page = rows.slice(0, ask.limit), last = page.at(-1), more = rows.length > ask.limit;
      const busy = more || access.all ? [] : (await this.db.query<Row>('SELECT * FROM aion_crm_busy()')).rows;
      return {
        access, version, full,
        rows: page.filter((r) => !r.removed).map((r) => ({ kind: r.kind as CrmKind, id: r.id as string, revision: num(r.revision), body: r.body as Row })),
        removed: page.filter((r) => r.removed).map((r) => ({ kind: r.kind as CrmKind, id: r.id as string })),
        next: more ? `${last!.kind as string}/${last!.id as string}` : null,
        busy: busy.map((r) => ({ id: r.id as string, calendarId: r.calendar_id as string, start: r.starts as string, end: r.ends as string, memberIds: r.member_ids as string[] })),
      };
    });
  }

  /**
   * All of the changes, or none. `version` is what the caller had read. If any
   * booking changed since, a save that includes a booking is refused as stale, so
   * two devices cannot take the same time.
   */
  async save(principalId: string, version: number, changes: readonly CrmChange[]): Promise<{ version: number }> {
    return this.run('save crm', async () => {
      const access = await this.actAs(principalId);
      if (!access?.edit) throw new CrmRefusedError('forbidden');
      const saved = num((await this.db.query<Row>(
        `INSERT INTO crm_state (tenant_id, version) VALUES (public.aion_request_tenant_id(), 1)
         ON CONFLICT (tenant_id) DO UPDATE SET version = crm_state.version + 1 RETURNING version`)).rows[0]!.version);
      if (version >= saved) throw new CrmRefusedError('stale');
      const has = (kind: CrmKind, removing: boolean) => changes.some((c) => c.kind === kind && 'remove' in c === removing);
      if (has('bookings', false) && (await this.db.query<Row>("SELECT aion_crm_changed_since('bookings', $1) AS changed", [version])).rows[0]!.changed) throw new CrmRefusedError('stale');
      for (const kind of CRM_KINDS) {
        const mine = changes.filter((c): c is CrmRow => c.kind === kind && !('remove' in c));
        await this.each(mine.filter((c) => c.revision === 0), `INSERT INTO crm_records (tenant_id, kind, id, body) SELECT public.aion_request_tenant_id(), $1, c.id, c.body FROM ${CHANGES}`, kind);
        await this.each(mine.filter((c) => c.revision !== 0), `UPDATE crm_records r SET body = c.body FROM ${CHANGES} WHERE r.kind = $1 AND r.id = c.id AND r.revision = c.revision AND NOT r.removed`, kind);
      }
      for (const kind of [...CRM_KINDS].reverse()) {
        await this.each(changes.filter((c) => c.kind === kind && 'remove' in c), `UPDATE crm_records r SET removed = true FROM ${CHANGES} WHERE r.kind = $1 AND r.id = c.id AND r.revision = c.revision AND NOT r.removed`, kind);
      }
      await this.db.query('SET CONSTRAINTS ALL IMMEDIATE'); // surface "in use" here, not at commit
      if ((has('deals', false) || has('pipelines', false) || has('pipelines', true)) && (await this.db.query<Row>('SELECT aion_crm_loose_deals() AS loose')).rows[0]!.loose) throw new CrmRefusedError('in_use');
      return { version: saved };
    });
  }

  private async each(list: readonly CrmChange[], sql: string, kind: CrmKind): Promise<void> {
    if (!list.length) return;
    const done = await this.db.query(sql, [kind, JSON.stringify(list.map((c) => ({ id: c.id, revision: c.revision, ...('body' in c ? { body: c.body } : {}) })))]);
    if (done.rowCount !== list.length) throw new CrmRefusedError('stale');
  }
  private async actAs(principalId: string): Promise<CrmAccess | undefined> {
    if (!principalPattern.test(principalId)) throw new CrmRefusedError('forbidden');
    await this.db.query("SELECT set_config('aion.crm_principal', $1, true)", [principalId]);
    const r = (await this.db.query<Row>(
      "SELECT aion_crm_member() AS member, aion_crm_can('edit') AS edit, aion_crm_can('manage') AS manage, aion_crm_can('deals') AS deals, aion_crm_can('messages') AS messages, aion_crm_can('all') AS everyone")).rows[0]!;
    return typeof r.member === 'string'
      ? { memberId: r.member, edit: r.edit === true, manage: r.manage === true, deals: r.deals === true, messages: r.messages === true, all: r.everyone === true } : undefined;
  }
  private async run<T>(op: string, fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (err) {
      if (isDataError(err)) throw err;
      const { code } = err as { code?: string };
      if (code === '42501') throw new CrmRefusedError('forbidden');
      if (code === '23505') throw new CrmRefusedError('stale');
      if (code === '23503') throw new CrmRefusedError('in_use');
      throw toPersistenceError(op, err);
    }
  }
}
const CHANGES = 'jsonb_to_recordset($2::jsonb) AS c(id text, revision integer, body jsonb)';
