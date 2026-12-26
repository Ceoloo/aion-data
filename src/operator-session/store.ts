/** Candidate explicit fixture factory, not part of the default DataLayer or a
 * browser/BFF/Runtime route. Existing Sentinel binding is the sole identity
 * source; session metadata is short-lived continuity, NEVER execute authority. */
import { lstatSync, realpathSync } from 'node:fs';
import type pg from 'pg';
import { createPool } from '../db/client.js';
import type { Queryable } from '../db/client.js';
import { createFixtureSessionCipher, sha256, sessionRef } from './crypto.js';
import type { FixtureKey, FixtureEnvelope } from './crypto.js';
export type SessionScope={issuer:string;clientId:string;tenantId:string};
export type FlowScope=SessionScope&{redirectUri:string};
export type CanonicalIdentity={principalId:string;actorId:string;tenantId:string;kind:'operator'};
export type FlowRecord=FlowScope&{stateSha256:string;browserSha256:string;nonce:string;pkceCodeVerifier:string;createdAt:number;expiresAt:number};
export type SessionRecord=SessionScope&{sessionSha256:string;subject:string;identity:CanonicalIdentity;tokenSha256:string;vaultRef:string;createdAt:number;expiresAt:number};
export type VaultRecord={accessToken:string;tokenSha256:string;expiresAt:number};
export type FixtureOperatorStoreOptions=FlowScope&{profile:'synthetic-fixture-only';connectionString:string;keys:readonly FixtureKey[];activeKeyId:string};
const REF=/^[A-Za-z0-9_-]{43}$/,HASH=/^[a-f0-9]{64}$/, ID=/^[A-Za-z0-9._:/-]{1,128}$/,TENANT=/^fixture-[A-Za-z0-9._:-]{1,120}$/;
const HTTL=900_000,FTTL=300_000;
const ROLE='aion_operator_broker',DB='aion_operator_session_test';
const failure=()=>new Error('Operator session storage unavailable');
const secret=(s:unknown):s is string=>typeof s==='string'&&REF.test(s);
const hash=(s:unknown):s is string=>typeof s==='string'&&HASH.test(s)&&!/^0+$/.test(s);
const time=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
const validToken=(v:unknown):v is string=>typeof v==='string'&&v.length>=16&&v.length<=16384&&/^[A-Za-z0-9._~+/=-]+$/.test(v);
const id=(v:unknown):v is string=>typeof v==='string'&&ID.test(v);
const sameScope=(a:SessionScope,b:SessionScope)=>a?.issuer===b.issuer&&a.clientId===b.clientId&&a.tenantId===b.tenantId;
const sameFlow=(a:FlowScope,b:FlowScope)=>sameScope(a,b)&&a.redirectUri===b.redirectUri;
const sqlNow=`floor(extract(epoch FROM clock_timestamp())*1000)::bigint`;
const where=`tenant_id=$1 AND issuer=$2 AND client_id=$3 AND redirect_uri=$4`;
const sessionCols=`session_hash,issuer,client_id,tenant_id,subject,principal_id,actor_id,token_hash,vault_ref,vault_ref_hash,created_at_ms,expires_at_ms`;
const vaultCols=`token_hash,expires_at_ms,key_id,iv,tag,ciphertext`;
const flowCols=`state_hash,browser_hash,created_at_ms,expires_at_ms,key_id,iv,tag,ciphertext`;
type FlowRow=FixtureEnvelope&{state_hash:string;browser_hash:string;created_at_ms:string;expires_at_ms:string};
type VaultRow=FixtureEnvelope&{token_hash:string;expires_at_ms:string};
type SessionRow={session_hash:string;issuer:string;client_id:string;tenant_id:string;subject:string;principal_id:string;actor_id:string;token_hash:string;vault_ref:string;vault_ref_hash:string;created_at_ms:string;expires_at_ms:string};
const clockValue=(v:string)=>{const n=Number(v);if(!time(n))throw failure();return n;};

/** Exact private socket URL profile, no TCP, arbitrary DB/owner, credentials,
 * query override or normal environment fallback. This is an activation guard,
 * not a replacement for the runner's independent cluster identity check. */
export function fixtureOperatorSocket(connectionString:string):string|null{
 try{
  const u=new URL(connectionString),params=[...u.searchParams];
  if(!['postgresql:','postgres:'].includes(u.protocol)||u.hostname!=='localhost'||u.port!=='5432'||u.username!==ROLE||u.password||u.pathname!=='/'+DB||u.hash||params.length!==1||params[0]?.[0]!=='host')return null;
  const socket=params[0][1];return /^\/tmp\/aion-operator-session\.[A-Za-z0-9]+\/socket$/.test(socket)?socket:null;
 }catch{return null;}
}
function validateProfile(c:FixtureOperatorStoreOptions):string{
 try{
  const exactUrl=(s:string)=>{const u=new URL(s);if(u.protocol!=='https:'||!u.hostname.endsWith('.invalid')||u.username||u.password||u.search||u.hash||u.href!==s||s.length>512)throw failure();return u;};
  const issuer=exactUrl(c.issuer),redirect=exactUrl(c.redirectUri);
  const socket=fixtureOperatorSocket(c.connectionString);
  if(c.profile!=='synthetic-fixture-only'||!/^\/realms\/[A-Za-z0-9_-]+$/.test(issuer.pathname)||redirect.pathname!=='/auth/oidc/callback'||redirect.origin===issuer.origin||!id(c.clientId)||!c.clientId.includes('fixture')||!TENANT.test(c.tenantId)||!socket)throw failure();
  // No inherited PG connection override or credential; fixture runner uses env -i.
  if(Object.keys(process.env).some(k=>/^PG[A-Z_]+$/.test(k)&&process.env[k]))throw failure();
  const root=socket.slice(0,-'/socket'.length),uid=process.getuid?.();
  for(const d of [root,socket]){const st=lstatSync(d);if(realpathSync(d)!==d||!st.isDirectory()||(st.mode&0o777)!==0o700||st.uid!==uid)throw failure();}
  const st=lstatSync(socket+'/.s.PGSQL.5432');if(!st.isSocket()||st.uid!==uid||(st.mode&0o077)!==0)throw failure();
  return socket;
 }catch{throw failure();}
}
function sessionFromRow(r:SessionRow,c:FlowScope):SessionRecord{
 const createdAt=clockValue(r.created_at_ms),expiresAt=clockValue(r.expires_at_ms);
 if(r.issuer!==c.issuer||r.client_id!==c.clientId||r.tenant_id!==c.tenantId||!hash(r.session_hash)||!id(r.subject)||!id(r.principal_id)||!id(r.actor_id)||!hash(r.token_hash)||!secret(r.vault_ref)||sha256(r.vault_ref)!==r.vault_ref_hash||expiresAt<=createdAt||expiresAt-createdAt>HTTL)throw failure();
 return {sessionSha256:r.session_hash,issuer:c.issuer,clientId:c.clientId,tenantId:c.tenantId,subject:r.subject,identity:{principalId:r.principal_id,actorId:r.actor_id,tenantId:c.tenantId,kind:'operator'},tokenSha256:r.token_hash,vaultRef:r.vault_ref,createdAt,expiresAt};
}
export function createFixtureOperatorSessionStores(options:FixtureOperatorStoreOptions){
 validateProfile(options);
 const c:FlowScope=Object.freeze({issuer:options.issuer,clientId:options.clientId,tenantId:options.tenantId,redirectUri:options.redirectUri});
 const scope=[c.tenantId,c.issuer,c.clientId,c.redirectUri] as const;
 const cipher=createFixtureSessionCipher(options.keys,options.activeKeyId);
 const pool=createPool({connectionString:options.connectionString,ssl:false,maxConnections:4,connectionTimeoutMs:5000,statementTimeoutMs:5000,applicationName:'aion-operator-session-fixture'});
 // Never expose pg error details. Dedicated fixture pool only; no shared checkout.
 pool.on('error',()=>{});
 async function tx<T>(fn:(db:Queryable)=>Promise<T>):Promise<T>{
  let client:pg.PoolClient|undefined;
  try{
   client=await pool.connect();await client.query('BEGIN');
   const check=await client.query<{role:string;db:string;addr:string|null;rolsuper:boolean;rolbypassrls:boolean;rolinherit:boolean;rolcreaterole:boolean;rolcreatedb:boolean;rolreplication:boolean;member:boolean;forbidden:boolean}>(`SELECT current_user AS role,current_database() AS db,inet_server_addr() AS addr,rolsuper,rolbypassrls,rolinherit,rolcreaterole,rolcreatedb,rolreplication,EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid) AS member,(EXISTS(SELECT 1 FROM pg_catalog.pg_class cl JOIN pg_catalog.pg_namespace ns ON ns.oid=cl.relnamespace
    WHERE ns.nspname IN ('public','aion_auth') AND CASE
      WHEN cl.relkind='S' THEN pg_catalog.has_sequence_privilege(current_user,cl.oid,'USAGE,SELECT,UPDATE')
      WHEN cl.relkind IN ('r','p','v','m','f') THEN pg_catalog.has_table_privilege(current_user,cl.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR pg_catalog.has_any_column_privilege(current_user,cl.oid,'SELECT,INSERT,UPDATE,REFERENCES')
      ELSE false END)
    OR EXISTS(SELECT 1 FROM pg_catalog.pg_namespace ns WHERE ns.nspname IN ('public','aion_auth','aion_operator_auth') AND pg_catalog.has_schema_privilege(current_user,ns.oid,'CREATE'))
    OR EXISTS(SELECT 1 FROM pg_catalog.pg_class cl JOIN pg_catalog.pg_namespace ns ON ns.oid=cl.relnamespace WHERE ns.nspname='aion_operator_auth' AND cl.relowner=pg_roles.oid)
    OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc fn JOIN pg_catalog.pg_namespace ns ON ns.oid=fn.pronamespace WHERE ns.nspname IN ('public','aion_auth') AND (fn.prosecdef OR fn.provolatile='v') AND pg_catalog.has_function_privilege(current_user,fn.oid,'EXECUTE'))) AS forbidden FROM pg_roles WHERE rolname=current_user`);
   const r=check.rows[0];if(!r||r.role!==ROLE||r.db!==DB||r.addr!==null||r.rolsuper||r.rolbypassrls||r.rolinherit||r.rolcreaterole||r.rolcreatedb||r.rolreplication||r.member||r.forbidden)throw failure();
   await client.query(`SELECT set_config('aion.tenant_id',$1,true),set_config('aion.operator_issuer',$2,true),set_config('aion.operator_client',$3,true),set_config('aion.operator_redirect',$4,true)`,[...scope]);
   const value=await fn(client);await client.query('COMMIT');client.release();client=undefined;return value;
  }catch{
   if(client){try{await client.query('ROLLBACK');}catch{/* destroy ambiguous connection */}client.release(true);}
   // A commit response lost in transit is not permission to retry a callback.
   // Caller gets generic uncertainty, and bounded orphan cleanup uses TTL.
   throw failure();
  }
 }
 const flowAad=(state:string,browser:string,createdAt:number,expiresAt:number)=>['flow',...scope,state,browser,createdAt,expiresAt];
 const tokenAad=(ref:string,digest:string,expiry:number)=>['token',...scope,ref,digest,expiry];
 const deleteVault=async(db:Queryable,ref:string)=>{await db.query(`DELETE FROM aion_operator_auth.token_vault WHERE ${where} AND ref_hash=$5`,[...scope,sha256(ref)]);};
 const flows={
  async create(r:FlowRecord):Promise<boolean>{
   if(!sameFlow(r,c)||!hash(r.stateSha256)||!hash(r.browserSha256)||!secret(r.nonce)||!secret(r.pkceCodeVerifier)||!time(r.createdAt)||!time(r.expiresAt)||r.expiresAt-r.createdAt!==FTTL)return false;
   const encrypted=cipher.seal(JSON.stringify([r.nonce,r.pkceCodeVerifier]),flowAad(r.stateSha256,r.browserSha256,r.createdAt,r.expiresAt),512);
   return tx(async db=>(await db.query(`INSERT INTO aion_operator_auth.flows(tenant_id,issuer,client_id,redirect_uri,state_hash,browser_hash,created_at_ms,expires_at_ms,key_id,iv,tag,ciphertext)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12 WHERE $7::bigint<=${sqlNow}+3000 AND $8::bigint>${sqlNow}
    ON CONFLICT DO NOTHING`,[...scope,r.stateSha256,r.browserSha256,r.createdAt,r.expiresAt,encrypted.key_id,encrypted.iv,encrypted.tag,encrypted.ciphertext])).rowCount===1);
  },
  async consume(state:string,browser:string,now:number,s:FlowScope):Promise<FlowRecord|null>{
   if(!sameFlow(s,c)||!hash(state)||!hash(browser)||!time(now))return null;
   // Atomic claim, retained for cancel. A failed/ambiguous grant cannot replay.
   const row=await tx(async db=>(await db.query<FlowRow>(`UPDATE aion_operator_auth.flows SET status='claimed'
    WHERE ${where} AND state_hash=$5 AND browser_hash=$6 AND status='pending' AND expires_at_ms>$7 AND expires_at_ms>${sqlNow}
    RETURNING ${flowCols}`,[...scope,state,browser,now])).rows[0]);
   if(!row)return null;
   try{
    const createdAt=clockValue(row.created_at_ms),expiresAt=clockValue(row.expires_at_ms);
    if(row.state_hash!==state||row.browser_hash!==browser||createdAt>now||expiresAt<=now||expiresAt-createdAt!==FTTL)return null;
    const value:unknown=JSON.parse(cipher.open(row,flowAad(state,browser,createdAt,expiresAt),512));
    if(!Array.isArray(value)||value.length!==2||!secret(value[0])||!secret(value[1]))return null;
    return {...c,stateSha256:state,browserSha256:browser,nonce:value[0],pkceCodeVerifier:value[1],createdAt,expiresAt};
   }catch{return null;}
  },
  async commit(state:string,browser:string,now:number,s:FlowScope,r:SessionRecord):Promise<boolean>{
   if(!sameFlow(s,c)||!sameScope(r,c)||!hash(state)||!hash(browser)||!time(now)||!hash(r.sessionSha256)||!id(r.subject)||!id(r.identity?.principalId)||!id(r.identity?.actorId)||r.identity.kind!=='operator'||r.identity.tenantId!==c.tenantId||!hash(r.tokenSha256)||!secret(r.vaultRef)||!time(r.createdAt)||!time(r.expiresAt)||r.createdAt>now||r.expiresAt<=now||r.expiresAt-r.createdAt>HTTL)return false;
   return tx(async db=>{
    // Claim and cancel serialize on this exact flow row. Never recreate it.
    const f=await db.query<{state_hash:string}>(`SELECT state_hash FROM aion_operator_auth.flows WHERE ${where} AND state_hash=$5 AND browser_hash=$6 AND status='claimed' AND expires_at_ms>$7 AND expires_at_ms>${sqlNow} FOR UPDATE`,[...scope,state,browser,now]);
    if(f.rowCount!==1)return false;
    const refHash=sha256(r.vaultRef);
    const v=await db.query<{ref_hash:string}>(`SELECT ref_hash FROM aion_operator_auth.token_vault WHERE ${where} AND ref_hash=$5 AND token_hash=$6 AND expires_at_ms=$7 AND expires_at_ms>${sqlNow} FOR UPDATE`,[...scope,refHash,r.tokenSha256,r.expiresAt]);
    if(v.rowCount!==1)return false;
    const binding=await db.query<{version:number|null}>(`SELECT aion_operator_auth.current_binding_version($1,$2,$3,$4,$5,$6) AS version`,[c.issuer,r.subject,c.clientId,c.tenantId,r.identity.principalId,r.identity.actorId]);
    const version=binding.rows[0]?.version;if(typeof version!=='number'||!Number.isSafeInteger(version)||version<1)return false;
    const made=await db.query(`INSERT INTO aion_operator_auth.sessions(tenant_id,issuer,client_id,redirect_uri,session_hash,flow_state_hash,subject,principal_id,actor_id,binding_version,token_hash,vault_ref,vault_ref_hash,created_at_ms,expires_at_ms)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15 WHERE $15::bigint>${sqlNow} ON CONFLICT DO NOTHING`,[...scope,r.sessionSha256,state,r.subject,r.identity.principalId,r.identity.actorId,version,r.tokenSha256,r.vaultRef,refHash,r.createdAt,r.expiresAt]);
    if(made.rowCount!==1)return false;
    const updated=await db.query(`UPDATE aion_operator_auth.flows SET status='committed' WHERE ${where} AND state_hash=$5 AND status='claimed'`,[...scope,state]);
    if(updated.rowCount!==1)throw failure(); // rollback session creation
    return true;
   });
  },
  async cancelBrowser(browser:string,s:FlowScope):Promise<SessionRecord[]>{
   if(!sameFlow(s,c)||!hash(browser))return [];
   return tx(async db=>{
    const f=await db.query<{state_hash:string}>(`SELECT state_hash FROM aion_operator_auth.flows WHERE ${where} AND browser_hash=$5 FOR UPDATE`,[...scope,browser]);
    const state=f.rows[0]?.state_hash;if(!state)return [];
    const revoked=(await db.query<SessionRow>(`DELETE FROM aion_operator_auth.sessions WHERE ${where} AND flow_state_hash=$5 RETURNING ${sessionCols}`,[...scope,state])).rows.map(r=>sessionFromRow(r,c));
    await db.query(`DELETE FROM aion_operator_auth.flows WHERE ${where} AND state_hash=$5`,[...scope,state]);
    // Same Data transaction deletes linked ciphertext, broker's later vault
    // delete is idempotent; a pre-commit orphan is removed by TTL sweep.
    for(const old of revoked)await deleteVault(db,old.vaultRef);
    return revoked;
   });
  },
 };
 const sessions={
  async get(key:string,now:number,s:SessionScope):Promise<SessionRecord|null>{
   if(!sameScope(s,c)||!hash(key)||!time(now))return null;
   return tx(async db=>{
    const result=await db.query<SessionRow>(`SELECT ${sessionCols} FROM aion_operator_auth.sessions s WHERE ${where} AND session_hash=$5 AND expires_at_ms>$6 AND expires_at_ms>${sqlNow}
     AND binding_version=aion_operator_auth.current_binding_version(s.issuer,s.subject,s.client_id,s.tenant_id,s.principal_id,s.actor_id)
     AND EXISTS (SELECT 1 FROM aion_operator_auth.token_vault v WHERE v.tenant_id=s.tenant_id AND v.issuer=s.issuer AND v.client_id=s.client_id AND v.redirect_uri=s.redirect_uri AND v.ref_hash=s.vault_ref_hash AND v.token_hash=s.token_hash AND v.expires_at_ms=s.expires_at_ms)`,[...scope,key,now]);
    const row=result.rows[0];if(!row)return null;const record=sessionFromRow(row,c);return record.createdAt<=now&&record.expiresAt>now?record:null;
   });
  },
  async revoke(key:string,s:SessionScope):Promise<SessionRecord|null>{
   if(!sameScope(s,c)||!hash(key))return null;
   return tx(async db=>{
    const row=(await db.query<SessionRow>(`DELETE FROM aion_operator_auth.sessions WHERE ${where} AND session_hash=$5 RETURNING ${sessionCols}`,[...scope,key])).rows[0];
    if(!row)return null;const record=sessionFromRow(row,c);await deleteVault(db,record.vaultRef);return record;
   });
  },
 };
 const vault={
  async put(r:VaultRecord):Promise<string>{
   if(!validToken(r.accessToken)||!hash(r.tokenSha256)||sha256(r.accessToken)!==r.tokenSha256||!time(r.expiresAt))throw failure();
   const ref=sessionRef(),digest=sha256(ref),sealed=cipher.seal(r.accessToken,tokenAad(digest,r.tokenSha256,r.expiresAt),16384);
   const created=await tx(async db=>(await db.query(`INSERT INTO aion_operator_auth.token_vault(tenant_id,issuer,client_id,redirect_uri,ref_hash,token_hash,expires_at_ms,key_id,iv,tag,ciphertext)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11 WHERE $7::bigint>${sqlNow} AND $7::bigint<=${sqlNow}+900000 ON CONFLICT DO NOTHING`,[...scope,digest,r.tokenSha256,r.expiresAt,sealed.key_id,sealed.iv,sealed.tag,sealed.ciphertext])).rowCount===1);
   if(!created)throw failure();return ref;
  },
  async get(ref:string,now:number):Promise<VaultRecord|null>{
   if(!secret(ref)||!time(now))return null;
   const digest=sha256(ref),row=await tx(async db=>(await db.query<VaultRow>(`SELECT ${vaultCols} FROM aion_operator_auth.token_vault v WHERE ${where} AND ref_hash=$5 AND expires_at_ms>$6 AND expires_at_ms>${sqlNow}
    AND EXISTS (SELECT 1 FROM aion_operator_auth.sessions s WHERE s.tenant_id=v.tenant_id AND s.issuer=v.issuer AND s.client_id=v.client_id AND s.redirect_uri=v.redirect_uri AND s.vault_ref_hash=v.ref_hash AND s.token_hash=v.token_hash AND s.expires_at_ms=v.expires_at_ms
     AND s.binding_version=aion_operator_auth.current_binding_version(s.issuer,s.subject,s.client_id,s.tenant_id,s.principal_id,s.actor_id))`,[...scope,digest,now])).rows[0]);
   if(!row)return null;
   try{const expiresAt=clockValue(row.expires_at_ms);if(!hash(row.token_hash)||expiresAt<=now)return null;const accessToken=cipher.open(row,tokenAad(digest,row.token_hash,expiresAt),16384);return validToken(accessToken)&&sha256(accessToken)===row.token_hash?{accessToken,tokenSha256:row.token_hash,expiresAt}:null;}catch{return null;}
  },
  async delete(ref:string):Promise<void>{if(!secret(ref))throw failure();await tx(db=>deleteVault(db,ref));},
 };
 /** Explicit owner-run bounded cleanup, no automatic worker or traffic. Uses
  * DB authoritative expiry, never caller-adjusted time. No cleanup of active
  * linked sessions on initial five-minute flow expiry. */
 async function sweepExpired(limit=100):Promise<{sessions:number;vault:number;flows:number}>{
  if(!Number.isSafeInteger(limit)||limit<1||limit>256)throw failure();
  return tx(async db=>{
   const a=await db.query(`DELETE FROM aion_operator_auth.sessions WHERE ${where} AND session_hash IN (SELECT session_hash FROM aion_operator_auth.sessions WHERE ${where} AND expires_at_ms<=${sqlNow} ORDER BY expires_at_ms LIMIT $5 FOR UPDATE SKIP LOCKED)`,[...scope,limit]);
   const b=await db.query(`DELETE FROM aion_operator_auth.token_vault WHERE ${where} AND ref_hash IN (SELECT ref_hash FROM aion_operator_auth.token_vault WHERE ${where} AND expires_at_ms<=${sqlNow} ORDER BY expires_at_ms LIMIT $5 FOR UPDATE SKIP LOCKED)`,[...scope,limit]);
   const f=await db.query(`DELETE FROM aion_operator_auth.flows WHERE ${where} AND state_hash IN (SELECT state_hash FROM aion_operator_auth.flows f WHERE ${where} AND expires_at_ms<=${sqlNow} AND (status<>'committed' OR expires_at_ms+900000<=${sqlNow}) AND NOT EXISTS(SELECT 1 FROM aion_operator_auth.sessions s WHERE s.tenant_id=f.tenant_id AND s.issuer=f.issuer AND s.client_id=f.client_id AND s.redirect_uri=f.redirect_uri AND s.flow_state_hash=f.state_hash) ORDER BY expires_at_ms LIMIT $5 FOR UPDATE SKIP LOCKED)`,[...scope,limit]);
   return {sessions:a.rowCount??0,vault:b.rowCount??0,flows:f.rowCount??0};
  });
 }
 return {flows,sessions,vault,sweepExpired,close:async()=>pool.end()};
}
