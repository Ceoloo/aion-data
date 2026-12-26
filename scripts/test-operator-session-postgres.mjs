/** Actual PG16 fixture-only acceptance. Never invoke from normal integration
 * tests or with live credentials. The shell runner creates the only DB. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createHumanActor } from '@aion/core';
import { createDataLayer, createFixtureOperatorSessionStores } from '../dist/index.js';
import { sha256, sessionRef } from '../dist/operator-session/crypto.js';
const root=process.env.AION_OPERATOR_SESSION_FIXTURE_ROOT;
assert.ok(process.env.AION_OPERATOR_SESSION_FIXTURE_ONLY==='1'&&root&&/^\/tmp\/aion-operator-session\.[A-Za-z0-9]+$/.test(root),'private disposable runner required');
for(const path of [root,join(root,'socket')]){
 const st=lstatSync(path);assert.ok(st.isDirectory());assert.equal(realpathSync(path),path);assert.equal(st.mode&0o777,0o700);assert.equal(st.uid,process.getuid());
}
const sock=lstatSync(join(root,'socket','.s.PGSQL.5432'));assert.ok(sock.isSocket());assert.equal(sock.mode&0o077,0);assert.equal(sock.uid,process.getuid());
const dbName='aion_operator_session_test',scopeA={issuer:'https://assistant-fixture.invalid/realms/disposable',clientId:'assistant-fixture-console',tenantId:'fixture-tenant-a',redirectUri:'https://cc.fixture.invalid/auth/oidc/callback'},scopeB={...scopeA,tenantId:'fixture-tenant-b'};
const role='aion_operator_broker',url=(who,db)=>`postgresql://${who}@localhost:5432/${db}?host=${encodeURIComponent(join(root,'socket'))}`;
const key1={keyId:'fixture-one',key:randomBytes(32)},key2={keyId:'fixture-two',key:randomBytes(32)};
const opts=(s,keys=[key1],activeKeyId=key1.keyId)=>({...s,profile:'synthetic-fixture-only',connectionString:url(role,dbName),keys,activeKeyId});
const dl=(who,db)=>createDataLayer({connectionString:url(who,db),ssl:false,connectionTimeoutMs:3000,statementTimeoutMs:5000});
const actorA=createHumanActor({name:'Synthetic Alice',permissions:[]}),actorB=createHumanActor({name:'Synthetic Bob',permissions:[]});
const identityA={principalId:'fixture-assistant-read-alice',actorId:actorA.actorId,tenantId:scopeA.tenantId,kind:'operator'},identityB={principalId:'fixture-assistant-read-bob',actorId:actorB.actorId,tenantId:scopeB.tenantId,kind:'operator'};
const token=()=>`fixture-${sessionRef()}.not-live`,flow=s=>{const createdAt=Date.now();return {...s,stateSha256:sha256(sessionRef()),browserSha256:sha256(sessionRef()),nonce:sessionRef(),pkceCodeVerifier:sessionRef(),createdAt,expiresAt:createdAt+300000};};
async function pending(stores,s,identity,subject){
 const f=flow(s);assert.equal(await stores.flows.create(f),true);assert.deepEqual(await stores.flows.consume(f.stateSha256,f.browserSha256,Date.now(),s),f);
 const createdAt=Date.now(),expiresAt=createdAt+120000,accessToken=token(),tokenSha256=sha256(accessToken);
 const record={issuer:s.issuer,clientId:s.clientId,tenantId:s.tenantId,subject,identity,sessionSha256:sha256(sessionRef()),tokenSha256,vaultRef:await stores.vault.put({accessToken,tokenSha256,expiresAt}),createdAt,expiresAt};
 return {f,record,accessToken};
}
const commit=(stores,s,x)=>stores.flows.commit(x.f.stateSha256,x.f.browserSha256,Date.now(),s,x.record);
const loggerGuard=()=>{throw Error('Network fetch forbidden in PG session fixture');};

test('real isolated PostgreSQL: additive migration, least privilege, races and encrypted durable session lifecycle',async t=>{
 const realFetch=globalThis.fetch;globalThis.fetch=loggerGuard;
 const bootstrap=dl('fixture_admin','postgres');let admin,a,b,aRotated,aNoOld,scoped;
 try{
  const observed=await bootstrap.pool.query("SELECT current_user AS role,current_database() AS db,inet_server_addr() AS addr,current_setting('data_directory') AS data_dir,current_setting('listen_addresses') AS listens,current_setting('log_statement') AS log_stmt,current_setting('log_parameter_max_length_on_error') AS error_params");
  assert.deepEqual(observed.rows[0],{role:'fixture_admin',db:'postgres',addr:null,data_dir:join(root,'db'),listens:'',log_stmt:'none',error_params:'0'});
  assert.equal((await bootstrap.pool.query("SELECT count(*)::int n FROM pg_database WHERE datname NOT IN ('postgres','template0','template1')")).rows[0].n,0);
  await bootstrap.pool.query('CREATE ROLE aion_app NOLOGIN NOSUPERUSER NOBYPASSRLS');
  await bootstrap.pool.query('CREATE ROLE aion_operator_broker LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT');
  await bootstrap.pool.query('CREATE DATABASE aion_operator_session_test');
  admin=dl('fixture_admin',dbName);
  const probe=await admin.pool.query('SELECT current_database() AS db,inet_server_addr() AS addr');assert.deepEqual(probe.rows[0],{db:dbName,addr:null});
  const applied=await admin.migrate();assert.equal(applied.length,23);assert.ok(applied.every(x=>x.status==='applied'));assert.deepEqual(applied.slice(-3).map(x=>x.version),['0021','0022','0023']);assert.ok((await admin.migrate()).every(x=>x.status==='skipped'));
  await admin.actors.save(actorA);await admin.actors.save(actorB);
  for(const [s,identity,subject] of [[scopeA,identityA,'fixture-alice'],[scopeB,identityB,'fixture-bob']]){
   await admin.pool.query(`INSERT INTO aion_auth.principal_bindings(issuer,subject,client_id,principal_id,actor_id,kind,tenant_ids,roles,status,provisioned_by,changed_by) VALUES ($1,$2,$3,$4,$5,'operator',$6,ARRAY['invoke'],'active','fixture','fixture')`,[s.issuer,subject,s.clientId,identity.principalId,identity.actorId,[s.tenantId]]);
  }
  a=createFixtureOperatorSessionStores(opts(scopeA));b=createFixtureOperatorSessionStores(opts(scopeB));
  await t.test('new dedicated role cannot access canonical registry or execution state, generic app cannot see session schema, forced RLS',async()=>{
   const q=await admin.pool.query(`SELECT has_schema_privilege('aion_app','aion_operator_auth','USAGE') AS app_schema,has_table_privilege('aion_operator_broker','aion_auth.principal_bindings','SELECT') AS broker_registry,has_table_privilege('aion_operator_broker','public.runs','INSERT') AS broker_runs,has_table_privilege('aion_operator_broker','aion_operator_auth.flows','TRUNCATE') AS broker_truncate,has_function_privilege('aion_app','aion_operator_auth.current_binding_version(text,text,text,text,text,text)','EXECUTE') AS app_function`);
   assert.deepEqual(q.rows[0],{app_schema:false,broker_registry:false,broker_runs:false,broker_truncate:false,app_function:false});
   const flags=await admin.pool.query("SELECT count(*)::int n FROM pg_class JOIN pg_namespace n ON n.oid=relnamespace WHERE nspname='aion_operator_auth' AND relrowsecurity AND relforcerowsecurity");assert.equal(flags.rows[0].n,3);
   scoped=dl(role,dbName);assert.equal((await scoped.pool.query('SELECT * FROM aion_operator_auth.flows')).rowCount,0);
   await assert.rejects(()=>scoped.pool.query('SELECT * FROM aion_auth.principal_bindings'),{code:'42501'});
   await assert.rejects(()=>scoped.pool.query('SELECT * FROM public.runs'),{code:'42501'});
   // Accidental unrelated column/table access must disable the entire factory,
   // not just permissions on selected example tables. These are disposable grants.
   for(const [grant,revoke] of [['GRANT SELECT(name) ON public.actors TO aion_operator_broker','REVOKE SELECT(name) ON public.actors FROM aion_operator_broker'],['GRANT INSERT ON public.missions TO aion_operator_broker','REVOKE INSERT ON public.missions FROM aion_operator_broker'],['GRANT CREATE ON SCHEMA public TO aion_operator_broker','REVOKE CREATE ON SCHEMA public FROM aion_operator_broker']]){
    await admin.pool.query(grant);try{await assert.rejects(()=>a.flows.create(flow(scopeA)),/Operator session storage unavailable/);}finally{await admin.pool.query(revoke);}
   }

  });
  await t.test('one-use exact browser/state/tenant claim is durable across reopened pools',async()=>{
   const f=flow(scopeA);assert.equal(await a.flows.create(f),true);
   assert.equal(await b.flows.consume(f.stateSha256,f.browserSha256,Date.now(),scopeB),null);
   assert.equal(await a.flows.consume(f.stateSha256,sha256(sessionRef()),Date.now(),scopeA),null);
   const observed=await admin.pool.query('SELECT ciphertext,iv,tag FROM aion_operator_auth.flows WHERE state_hash=$1',[f.stateSha256]);
   const encrypted=observed.rows[0];assert.equal(encrypted.ciphertext.includes(Buffer.from(f.nonce)),false);assert.equal(encrypted.ciphertext.includes(Buffer.from(f.pkceCodeVerifier)),false);
   const claimed=await Promise.all([a.flows.consume(f.stateSha256,f.browserSha256,Date.now(),scopeA),a.flows.consume(f.stateSha256,f.browserSha256,Date.now(),scopeA)]);assert.equal(claimed.filter(Boolean).length,1);
   await a.close();a=createFixtureOperatorSessionStores(opts(scopeA));assert.equal(await a.flows.consume(f.stateSha256,f.browserSha256,Date.now(),scopeA),null);
   await a.flows.cancelBrowser(f.browserSha256,scopeA);
  });
  await t.test('canonical binding, encrypted vault and exact per-session read; independent role cannot cross scope',async()=>{
   const x=await pending(a,scopeA,identityA,'fixture-alice');assert.equal(await a.vault.get(x.record.vaultRef,Date.now()),null); // not linked
   assert.equal(await commit(a,scopeA,x),true);assert.equal(await commit(a,scopeA,x),false);
   assert.deepEqual(await a.sessions.get(x.record.sessionSha256,Date.now(),scopeA),x.record);
   assert.equal((await a.vault.get(x.record.vaultRef,Date.now())).accessToken,x.accessToken);
   assert.equal(await b.sessions.get(x.record.sessionSha256,Date.now(),scopeB),null);assert.equal(await b.vault.get(x.record.vaultRef,Date.now()),null);
   assert.equal(await b.sessions.revoke(x.record.sessionSha256,scopeB),null);
   const raw=await admin.pool.query('SELECT ciphertext,iv,tag,token_hash FROM aion_operator_auth.token_vault WHERE ref_hash=$1',[sha256(x.record.vaultRef)]);assert.equal(raw.rows[0].ciphertext.includes(Buffer.from(x.accessToken)),false);assert.equal(raw.rows[0].token_hash,x.record.tokenSha256);
   const c=await scoped.pool.connect();try{await c.query('BEGIN');await c.query("SELECT set_config('aion.tenant_id',$1,true),set_config('aion.operator_issuer',$2,true),set_config('aion.operator_client',$3,true),set_config('aion.operator_redirect',$4,true)",[scopeB.tenantId,scopeB.issuer,scopeB.clientId,scopeB.redirectUri]);assert.equal((await c.query('SELECT * FROM aion_operator_auth.sessions WHERE session_hash=$1',[x.record.sessionSha256])).rowCount,0);assert.equal((await c.query('DELETE FROM aion_operator_auth.sessions WHERE session_hash=$1',[x.record.sessionSha256])).rowCount,0);await c.query('ROLLBACK');}finally{c.release();}
   await admin.pool.query("UPDATE aion_auth.principal_bindings SET status='revoked',version=version+1 WHERE subject='fixture-alice'");assert.equal(await a.sessions.get(x.record.sessionSha256,Date.now(),scopeA),null);assert.equal(await a.vault.get(x.record.vaultRef,Date.now()),null);
   await admin.pool.query("UPDATE aion_auth.principal_bindings SET status='active',version=version+1 WHERE subject='fixture-alice'");assert.equal(await a.sessions.get(x.record.sessionSha256,Date.now(),scopeA),null); // old version never revived
   await a.sessions.revoke(x.record.sessionSha256,scopeA);assert.equal((await admin.pool.query('SELECT * FROM aion_operator_auth.token_vault WHERE ref_hash=$1',[sha256(x.record.vaultRef)])).rowCount,0);
  });
  await t.test('logout/supersede while claimed or committed never leaves usable session; competing commit/cancel serializes',async()=>{
   const lost=await pending(a,scopeA,identityA,'fixture-alice');await a.flows.cancelBrowser(lost.f.browserSha256,scopeA);assert.equal(await commit(a,scopeA,lost),false);await a.vault.delete(lost.record.vaultRef);
   const made=await pending(a,scopeA,identityA,'fixture-alice');assert.equal(await commit(a,scopeA,made),true);
   assert.deepEqual(await a.flows.cancelBrowser(made.f.browserSha256,scopeA),[made.record]);assert.equal(await a.sessions.get(made.record.sessionSha256,Date.now(),scopeA),null);assert.equal(await a.vault.get(made.record.vaultRef,Date.now()),null);
   const racing=await pending(a,scopeA,identityA,'fixture-alice');await Promise.all([commit(a,scopeA,racing),a.flows.cancelBrowser(racing.f.browserSha256,scopeA)]);assert.equal(await a.sessions.get(racing.record.sessionSha256,Date.now(),scopeA),null);assert.equal(await a.vault.get(racing.record.vaultRef,Date.now()),null);await a.vault.delete(racing.record.vaultRef);
  });
  await t.test('wrong canonical actor or tenant never commits, vault orphan expires, no generic grants',async()=>{
   const x=await pending(a,scopeA,{...identityB,tenantId:scopeA.tenantId},'fixture-alice');assert.equal(await commit(a,scopeA,x),false);
   await admin.pool.query('UPDATE aion_operator_auth.token_vault SET expires_at_ms=1 WHERE ref_hash=$1',[sha256(x.record.vaultRef)]);
   assert.equal((await a.sweepExpired(20)).vault,1);assert.equal(await a.vault.get(x.record.vaultRef,Date.now()),null);await a.flows.cancelBrowser(x.f.browserSha256,scopeA);
  });
  await t.test('reopen with rotated keys, missing/tampered envelopes deny, exact revoke deletes ciphertext',async()=>{
   const x=await pending(a,scopeA,identityA,'fixture-alice');assert.equal(await commit(a,scopeA,x),true);
   aRotated=createFixtureOperatorSessionStores(opts(scopeA,[key1,key2],key2.keyId));aNoOld=createFixtureOperatorSessionStores(opts(scopeA,[key2],key2.keyId));
   assert.equal((await aRotated.vault.get(x.record.vaultRef,Date.now())).accessToken,x.accessToken);assert.equal(await aNoOld.vault.get(x.record.vaultRef,Date.now()),null);
   const newSession=await pending(aRotated,scopeA,identityA,'fixture-alice');assert.equal(await commit(aRotated,scopeA,newSession),true);
   const raw=(await admin.pool.query('SELECT key_id FROM aion_operator_auth.token_vault WHERE ref_hash=$1',[sha256(newSession.record.vaultRef)])).rows[0];assert.equal(raw.key_id,key2.keyId);
   await admin.pool.query('UPDATE aion_operator_auth.token_vault SET tag=set_byte(tag,0,get_byte(tag,0)#1) WHERE ref_hash=$1',[sha256(x.record.vaultRef)]);assert.equal(await aRotated.vault.get(x.record.vaultRef,Date.now()),null);
   await aRotated.sessions.revoke(x.record.sessionSha256,scopeA);await aRotated.sessions.revoke(newSession.record.sessionSha256,scopeA);
  });
  for(const table of ['runs','executions','approvals','events','external_side_effects','connector_intent_receipts'])assert.equal((await admin.pool.query(`SELECT count(*)::int n FROM public.${table}`)).rows[0].n,0);
 }finally{
  for(const store of [a,b,aRotated,aNoOld])if(store)await store.close();if(scoped)await scoped.close();if(admin)await admin.close();await bootstrap.close();globalThis.fetch=realFetch;
 }
});
