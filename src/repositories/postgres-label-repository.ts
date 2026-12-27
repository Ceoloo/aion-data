import type { Queryable } from '../db/client.js';
import { DataError, MappingError, isDataError, toPersistenceError } from '../errors/index.js';

export type LabelAccess = { edit: boolean; restricted: boolean };
export interface LabelArtist { id: string; revision: number; name: string; genre: string; location: string }
export interface LabelRelease {
  id: string; revision: number; artistId: string; title: string; type: string; date: string; upc: string; state: string;
  tasks: unknown[]; tracks: unknown[];
}
export interface LabelAgreement {
  id: string; revision: number; artistId: string; type: string; counterparty: string; start: string; end: string;
  territory: string; share: number; advance: number; state: string;
}
export interface LabelEarning {
  id: string; date: string; source: string; artistId: string; release: string; song: string;
  /** Micro-dollars. */
  amount: number; streams: number | null; territory: string;
}
/** `agreements` and `earningsVersion` are null when the principal may not see them. */
export interface LabelSnapshot {
  access: LabelAccess; version: number; earningsVersion: number | null;
  artists: LabelArtist[]; releases: LabelRelease[]; agreements: LabelAgreement[] | null;
}
/** revision 0 creates; otherwise it must match the stored revision. */
export type LabelChange =
  | { kind: 'artist'; record: LabelArtist } | { kind: 'release'; record: LabelRelease } | { kind: 'agreement'; record: LabelAgreement }
  | { kind: 'artist' | 'release' | 'agreement'; remove: { id: string; revision: number } };
export interface LabelVersions { version: number; earningsVersion: number }

export type LabelRefusal = 'forbidden' | 'stale' | 'in_use' | 'duplicate_name';
/** An expected refusal. The surrounding transaction must roll back. */
export class LabelRefusedError extends DataError {
  readonly code = 'CONCURRENCY';
  constructor(readonly reason: LabelRefusal) { super(`label change refused: ${reason}`, { reason }); }
}

const TABLE = { artist: 'label_artists', release: 'label_releases', agreement: 'label_agreements' } as const;
const principalPattern = /^[A-Za-z0-9._:/-]{1,128}$/;
const num = (v: unknown): number => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new MappingError('label number out of range');
  return n;
};
type Row = Record<string, unknown>;

/**
 * Shared label records. Call every method inside `DataLayer.transaction`: the
 * principal is set for that transaction only. Outside one it does not stick, so
 * PostgreSQL sees no principal and refuses.
 */
export class PostgresLabelRepository {
  constructor(private readonly db: Queryable) {}

  /** Undefined when the principal is not an active member. */
  async snapshot(principalId: string): Promise<LabelSnapshot | undefined> {
    return this.run('read label', async () => {
      // One moment in time across the queries below.
      await this.db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const access = await this.actAs(principalId);
      if (!access) return undefined;
      const state = (await this.db.query<Row>('SELECT version, earnings_version FROM label_state')).rows[0];
      const artists = (await this.db.query<Row>('SELECT * FROM label_artists WHERE NOT removed ORDER BY lower(name), id')).rows;
      const releases = (await this.db.query<Row>('SELECT *, release_date::text AS day FROM label_releases WHERE NOT removed ORDER BY release_date, id')).rows;
      const agreements = access.restricted
        ? (await this.db.query<Row>('SELECT *, starts_on::text AS first_day, ends_on::text AS last_day FROM label_agreements WHERE NOT removed ORDER BY ends_on, id')).rows : null;
      return {
        access, version: num(state?.version ?? 0), earningsVersion: access.restricted ? num(state?.earnings_version ?? 0) : null,
        artists: artists.map(r => ({ id: r.id as string, revision: num(r.revision), name: r.name as string, genre: r.genre as string, location: r.location as string })),
        releases: releases.map(r => ({
          id: r.id as string, revision: num(r.revision), artistId: r.artist_id as string, title: r.title as string, type: r.type as string,
          date: r.day as string, upc: r.upc as string, state: r.state as string, tasks: r.tasks as unknown[], tracks: r.tracks as unknown[],
        })),
        agreements: agreements && agreements.map(r => ({
          id: r.id as string, revision: num(r.revision), artistId: r.artist_id as string, type: r.type as string, counterparty: r.counterparty as string,
          start: r.first_day as string, end: r.last_day as string, territory: r.territory as string, share: Number(r.share), advance: num(r.advance), state: r.state as string,
        })),
      };
    });
  }

  /** One page, oldest import first. Refused as stale when earnings changed since `version`. */
  async earnings(principalId: string, version: number, after: number, limit: number): Promise<{ earnings: LabelEarning[]; next: number | null }> {
    return this.run('read label earnings', async () => {
      await this.db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      if (!(await this.actAs(principalId))?.restricted) throw new LabelRefusedError('forbidden');
      const state = (await this.db.query<Row>('SELECT earnings_version FROM label_state')).rows[0];
      if (num(state?.earnings_version ?? 0) !== version) throw new LabelRefusedError('stale');
      const { rows } = await this.db.query<Row>(
        'SELECT *, sale_date::text AS day FROM label_earnings WHERE NOT removed AND seq > $1 ORDER BY seq LIMIT $2', [after, limit + 1]);
      const page = rows.slice(0, limit);
      return {
        earnings: page.map(r => ({
          id: r.id as string, date: r.day as string, source: r.source as string, artistId: r.artist_id as string, release: r.release as string,
          song: r.song as string, amount: num(r.amount), streams: r.streams === null ? null : num(r.streams), territory: r.territory as string,
        })),
        next: rows.length > limit ? num(page[page.length - 1]!.seq) : null,
      };
    });
  }

  /** All of the changes, or none. */
  async save(principalId: string, changes: readonly LabelChange[]): Promise<LabelVersions> {
    return this.run('save label', async () => {
      const access = await this.actAs(principalId);
      if (!access?.edit || (!access.restricted && changes.some(c => c.kind === 'agreement'))) throw new LabelRefusedError('forbidden');
      const versions = await this.lock(false);
      for (const c of changes) if ((await this.apply(c)) !== 1) throw new LabelRefusedError('stale');
      await this.db.query('SET CONSTRAINTS ALL IMMEDIATE'); // surface "in use" here, not at commit
      return versions;
    });
  }

  /** `version` is the earnings version the caller checked its file against, so two
   * devices importing the same file cannot both succeed. */
  async addEarnings(principalId: string, version: number, rows: readonly LabelEarning[]): Promise<LabelVersions> {
    return this.changeEarnings(principalId, version, async () => {
      await this.db.query(
        `INSERT INTO label_earnings (tenant_id, id, sale_date, source, artist_id, release, song, amount, streams, territory, imported_by)
         SELECT public.aion_request_tenant_id(), r.id, r.date::date, r.source, r."artistId", r.release, r.song, r.amount, r.streams, r.territory, ''
           FROM jsonb_to_recordset($1::jsonb) AS r(id text, date text, source text, "artistId" text, release text, song text, amount bigint, streams bigint, territory text)`,
        [JSON.stringify(rows)]);
    });
  }
  async clearEarnings(principalId: string, version: number): Promise<LabelVersions> {
    return this.changeEarnings(principalId, version, async () => {
      await this.db.query('UPDATE label_earnings SET removed = true WHERE NOT removed');
    });
  }

  private changeEarnings(principalId: string, version: number, write: () => Promise<void>): Promise<LabelVersions> {
    return this.run('change label earnings', async () => {
      const access = await this.actAs(principalId);
      if (!access?.edit || !access.restricted) throw new LabelRefusedError('forbidden');
      const versions = await this.lock(true);
      if (versions.earningsVersion !== version + 1) throw new LabelRefusedError('stale');
      await write();
      await this.db.query('SET CONSTRAINTS ALL IMMEDIATE');
      return versions;
    });
  }

  private async actAs(principalId: string): Promise<LabelAccess | undefined> {
    if (!principalPattern.test(principalId)) throw new LabelRefusedError('forbidden');
    await this.db.query("SELECT set_config('aion.label_principal', $1, true)", [principalId]);
    const row = (await this.db.query<Row>("SELECT aion_label_can('read') AS member, aion_label_can('edit') AS edit, aion_label_can('restricted') AS restricted")).rows[0]!;
    return row.member === true ? { edit: row.edit === true, restricted: row.restricted === true } : undefined;
  }
  /** Takes the label's lock until the transaction ends. */
  private async lock(earnings: boolean): Promise<LabelVersions> {
    const row = (await this.db.query<Row>(
      `INSERT INTO label_state (tenant_id, version, earnings_version) VALUES (public.aion_request_tenant_id(), 1, $1)
       ON CONFLICT (tenant_id) DO UPDATE SET version = label_state.version + 1, earnings_version = label_state.earnings_version + $1
       RETURNING version, earnings_version`, [earnings ? 1 : 0])).rows[0]!;
    return { version: num(row.version), earningsVersion: num(row.earnings_version) };
  }
  private async apply(c: LabelChange): Promise<number> {
    const write = async (sql: string, params: unknown[]) => (await this.db.query(sql, params)).rowCount ?? 0;
    if ('remove' in c) return write(`UPDATE ${TABLE[c.kind]} SET removed = true WHERE id = $1 AND revision = $2 AND NOT removed`, [c.remove.id, c.remove.revision]);
    const [columns, values]: [string[], unknown[]] =
      c.kind === 'artist' ? [['name', 'genre', 'location'], [c.record.name, c.record.genre, c.record.location]]
      : c.kind === 'release' ? [['artist_id', 'title', 'type', 'release_date', 'upc', 'state', 'tasks', 'tracks'],
          [c.record.artistId, c.record.title, c.record.type, c.record.date, c.record.upc, c.record.state, JSON.stringify(c.record.tasks), JSON.stringify(c.record.tracks)]]
      : [['artist_id', 'type', 'counterparty', 'starts_on', 'ends_on', 'territory', 'share', 'advance', 'state'],
          [c.record.artistId, c.record.type, c.record.counterparty, c.record.start, c.record.end, c.record.territory, c.record.share, c.record.advance, c.record.state]];
    const { id, revision } = c.record;
    if (revision === 0) {
      return write(`INSERT INTO ${TABLE[c.kind]} (tenant_id, id, updated_by, ${columns.join(', ')})
        VALUES (public.aion_request_tenant_id(), $1, '', ${columns.map((_, i) => `$${i + 2}`).join(', ')})`, [id, ...values]);
    }
    return write(`UPDATE ${TABLE[c.kind]} SET ${columns.map((n, i) => `${n} = $${i + 3}`).join(', ')} WHERE id = $1 AND revision = $2 AND NOT removed`, [id, revision, ...values]);
  }
  private async run<T>(op: string, fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (err) {
      if (isDataError(err)) throw err;
      const { code, constraint } = err as { code?: string; constraint?: string };
      if (code === '42501') throw new LabelRefusedError('forbidden');
      if (code === '23505') throw new LabelRefusedError(constraint === 'label_artists_name_idx' ? 'duplicate_name' : 'stale');
      if (code === '23503') throw new LabelRefusedError('in_use');
      throw toPersistenceError(op, err);
    }
  }
}
