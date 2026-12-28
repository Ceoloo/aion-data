// Disposable CI-only proof: old *source package*, not production image qualification.
// The DB is a fresh Postgres service on this job's runner. Refuse every other target.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import * as candidate from '../dist/index.js';

const FIXTURE_URL = 'postgresql://postgres:postgres@localhost:5432/aion_data_test';
if (process.env.GITHUB_ACTIONS !== 'true' || process.env.TEST_DATABASE_URL !== FIXTURE_URL ||
    process.env.DATABASE_URL !== FIXTURE_URL || !process.argv[2]) {
  throw new Error('Run only against the dedicated disposable GitHub Actions fixture');
}
const priorDir = resolve(process.argv[2]);
const prior = await import(pathToFileURL(resolve(priorDir, 'dist/index.js')).href);
const priorCore = await import(pathToFileURL(resolve(priorDir, 'vendor/aion-core/dist/index.js')).href);
const oldOwner = prior.createDataLayer({ connectionString: FIXTURE_URL });
const owner = candidate.createDataLayer({ connectionString: FIXTURE_URL });
let oldApp, app;
const ledger = () => owner.pool.query('SELECT * FROM schema_migrations ORDER BY version').then(r => r.rows);

async function acl(table, expected) {
  const { rows } = await owner.pool.query(
    `SELECT array(SELECT has_table_privilege('aion_app', $1, p)
      FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p) AS grants,
      (SELECT count(*)::int FROM pg_class c
       CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r',c.relowner))) a
       WHERE c.oid = $1::regclass AND a.grantee=0) AS public_grants`,
    [table],
  );
  assert.deepEqual(rows[0].grants, expected, table);
  assert.equal(rows[0].public_grants, 0, table + ': PUBLIC');
}

try {
  const probe = await owner.pool.query("SELECT current_database() AS db, inet_server_addr()::text AS host");
  assert.equal(probe.rows[0].db, 'aion_data_test');
  assert.equal((await owner.pool.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows[0].ledger, null);
  await owner.pool.query("CREATE ROLE aion_app LOGIN PASSWORD 'local_fixture_only' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE");
  const initial = await oldOwner.migrate();
  assert.equal(initial.length, 15);
  assert.ok(initial.every(r => r.status === 'applied'));
  const before = await ledger();

  // Apply the old source's contract for this narrow adapter smoke, not a real
  // environment's broad grant script. Runtime grants are tested separately.
  await owner.pool.query('GRANT USAGE ON SCHEMA public TO aion_app; GRANT SELECT, INSERT, UPDATE ON public.actors TO aion_app');
  const url = new URL(FIXTURE_URL);
  url.username = 'aion_app';
  url.password = 'local_fixture_only';
  oldApp = prior.createDataLayer({ connectionString: url.toString() });
  const actor = priorCore.createHumanActor({ name:'Before migration', permissions:[], allowedTools:[] });
  await oldApp.actors.save(actor);
  const binding = { issuer:'https://auth.example.test/realms/aion', subject:'fixture-sub', clientId:'fixture-client' };
  await owner.pool.query(
    `INSERT INTO aion_auth.principal_bindings
         (issuer,subject,client_id,principal_id,actor_id,kind,tenant_ids,roles,status,provisioned_by,changed_by)
      VALUES ($1,$2,$3,'fixture-principal',$4,'operator',ARRAY['tenant-a'],ARRAY['invoke'],'active','fixture','fixture')`,
    [binding.issuer,binding.subject,binding.clientId,actor.actorId],
  );
  assert.equal((await oldApp.identityBindings.getActive(binding)).actorId, actor.actorId);

  const all = candidate.readMigrations();
  assert.deepEqual(all.slice(0,15).map(m => [m.version,m.name,m.checksum]),
                   prior.readMigrations().map(m => [m.version,m.name,m.checksum]));
  const upgrade = await owner.migrate();
  assert.deepEqual(upgrade.filter(r => r.status === 'applied').map(r => r.version), ['0016','0017','0018','0019','0020','0022','0023','0024','0025','0027']);
  const after = await ledger();
  assert.deepEqual(after.slice(0,15), before);
  assert.deepEqual(after.map(r => [r.version,r.name,r.checksum]), all.map(m => [m.version,m.name,m.checksum]));
  assert.ok((await owner.migrate()).every(r => r.status === 'skipped'));
  assert.ok((await oldOwner.migrate()).every(r => r.status === 'skipped'));
  assert.deepEqual(await ledger(), after);

  // The earlier package really reads/writes the migrated schema, without
  // dropping/rewriting newer migrations or substituting a new Core version.
  assert.equal((await oldApp.actors.get(actor.actorId)).name,'Before migration');
  await oldApp.actors.save({ ...actor, name:'After migration' });
  assert.equal((await oldApp.actors.get(actor.actorId)).name,'After migration');
  assert.equal((await oldApp.identityBindings.getActive(binding)).actorId, actor.actorId);

  const mutable = [true,true,false,false,false,false,false];
  const readOnly = [true,false,false,false,false,false,false];
  for (const t of ['public.forge_audit_events','public.interoperability_links','public.connector_intent_receipts']) {
    await acl(t, mutable);
    const { rows } = await owner.pool.query('SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid=$1::regclass', [t]);
    assert.deepEqual(rows[0], { relrowsecurity:true, relforcerowsecurity:true });
  }
  for (const t of ['aion_auth.principal_bindings','aion_auth.connector_bindings']) await acl(t, readOnly);
  const auth = await owner.pool.query("SELECT has_schema_privilege('aion_app','aion_auth','USAGE') AS usage, has_schema_privilege('aion_app','aion_auth','CREATE') AS can_create");
  assert.deepEqual(auth.rows[0], { usage:true, can_create:false });

  // Even if a broad grant gives UPDATE/DELETE, forced RLS must deny all audit
  // modification. Simulate only within a transaction that always rolls back.
  app = candidate.createDataLayer({ connectionString:url.toString(), tenantContext: () => 'tenant-a' });
  const event = {eventId:randomUUID(),schemaVersion:'forge.audit.v1',recordedAt:'2026-01-01T00:00:00Z',
    type:'forge.session.requested',requestId:'forge-fixture-0001',tenantId:'tenant-a',
    principalId:'fixture-principal',actorId:actor.actorId,workspaceId:'fixture-workspace',template:'reviewer'};
  assert.deepEqual(await app.forgeAudit.append(event), {eventId:event.eventId,committed:true});
  const client = await owner.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('GRANT UPDATE, DELETE ON public.forge_audit_events TO aion_app');
    await client.query('SET LOCAL ROLE aion_app');
    await client.query("SELECT set_config('aion.tenant_id','tenant-a',true)");
    assert.equal((await client.query('SELECT event_id FROM public.forge_audit_events WHERE event_id=$1',[event.eventId])).rowCount,1);
    assert.equal((await client.query("UPDATE public.forge_audit_events SET workspace_id='changed' WHERE event_id=$1",[event.eventId])).rowCount,0);
    assert.equal((await client.query('DELETE FROM public.forge_audit_events WHERE event_id=$1',[event.eventId])).rowCount,0);
    await client.query("SELECT set_config('aion.tenant_id','tenant-b',true)");
    assert.equal((await client.query('SELECT event_id FROM public.forge_audit_events WHERE event_id=$1',[event.eventId])).rowCount,0);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  await acl('public.forge_audit_events',mutable);
  console.log('PASS: immutable ordered migration ledger, prior-source adapter smoke, ACLs, forced RLS, and denied broad-grant audit mutation.');
  console.log('Scope: isolated synthetic source/package proof only; no production image digest pair, migration rollout, grants replay, or staging authorization established.');
} finally {
  if (app) await app.close();
  if (oldApp) await oldApp.close();
  await oldOwner.close();
  await owner.close();
}
