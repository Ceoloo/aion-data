/** Pure, offline proof; no database, socket, real key or network. Run after build. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createFixtureSessionCipher, sha256, sessionRef } from '../dist/operator-session/crypto.js';
import { fixtureOperatorSocket } from '../dist/operator-session/store.js';
const old={keyId:'fixture-old',key:randomBytes(32)},next={keyId:'fixture-next',key:randomBytes(32)};
const aad=['token','fixture-tenant-a','https://fixture.invalid/realms/proof','fixture-client','https://cc.fixture.invalid/auth/oidc/callback',sha256(sessionRef()),sha256('synthetic-token.not-live'),Date.now()+100000];
const raw='synthetic-token.not-live';
const initial=createFixtureSessionCipher([old],old.keyId);
test('authenticated encryption uses random nonce; no raw token in SQL-bound envelope',()=>{
 const a=initial.seal(raw,aad,16384),b=initial.seal(raw,aad,16384);
 assert.equal(a.iv.length,12);assert.equal(a.tag.length,16);assert.notDeepEqual(a.iv,b.iv);
 assert.notDeepEqual(a.ciphertext,b.ciphertext);assert.equal(a.ciphertext.includes(Buffer.from(raw)),false);
 assert.equal(initial.open(a,aad,16384),raw);assert.equal(initial.open(b,aad,16384),raw);
});
test('tenant/issuer/client/redirect/ref/digest/expiry or ciphertext/tag/IV substitution fails closed',()=>{
 const a=initial.seal(raw,aad,16384);
 for(let i=0;i<aad.length;i++){const changed=[...aad];changed[i]=typeof aad[i]==='number'?aad[i]+1:'other-'+aad[i];assert.throws(()=>initial.open(a,changed,16384),/cryptographic material unavailable/);}
 for(const field of ['ciphertext','tag','iv']){const altered=Buffer.from(a[field]);altered[0]^=1;assert.throws(()=>initial.open({...a,[field]:altered},aad,16384));}
});
test('explicit rotation reads prior envelopes, writes new key, missing/wrong key fails',()=>{
 const a=initial.seal(raw,aad,16384),rotated=createFixtureSessionCipher([old,next],next.keyId);
 assert.equal(rotated.open(a,aad,16384),raw);const b=rotated.seal(raw,aad,16384);assert.equal(b.key_id,next.keyId);
 assert.throws(()=>initial.open(b,aad,16384));assert.throws(()=>createFixtureSessionCipher([next],next.keyId).open(a,aad,16384));
 assert.throws(()=>createFixtureSessionCipher([{...old,key:randomBytes(32)}],old.keyId).open(a,aad,16384));
});
test('key labels are authenticated and equal key material under aliases cannot bypass rotation',()=>{
 const a=initial.seal(raw,aad,16384),alias={keyId:'fixture-alias',key:old.key};
 const separatelyNamed=createFixtureSessionCipher([alias],alias.keyId);
 assert.throws(()=>separatelyNamed.open({...a,key_id:alias.keyId},aad,16384));
 assert.throws(()=>createFixtureSessionCipher([old,alias],alias.keyId));
 assert.throws(()=>createFixtureSessionCipher([{keyId:'fixture-zero',key:Buffer.alloc(32)}],'fixture-zero'));
});
test('only fixture key IDs, exact key length, distinct IDs and bounded envelope bytes',()=>{
 for(const keys of [[{keyId:'live-key',key:randomBytes(32)}],[{...old,key:randomBytes(16)}],[old,old]])assert.throws(()=>createFixtureSessionCipher(keys,keys[0].keyId));
 assert.throws(()=>initial.seal('x'.repeat(513),aad,512));assert.throws(()=>initial.open(initial.seal(raw,aad,16384),aad,4));
 assert.match(sessionRef(),/^[A-Za-z0-9_-]{43}$/);
});
test('disposable-only Unix socket selection refuses TCP, other roles/db, URL options and false profile',()=>{
 const valid='postgresql://aion_operator_broker@localhost:5432/aion_operator_session_test?host=%2Ftmp%2Faion-operator-session.ABC123%2Fsocket';
 assert.equal(fixtureOperatorSocket(valid),'/tmp/aion-operator-session.ABC123/socket');
 for(const v of [valid.replace('localhost','127.0.0.1'),valid.replace('aion_operator_broker','postgres'),valid.replace('_session_test','_data'),valid.replace('broker@','broker:secret@'),valid+'&host=evil',valid+'&sslmode=disable',valid.replace('ABC123','../anything'),valid.replace('session.ABC123','other.ABC123'),'postgresql://aion_operator_broker@localhost:5432/aion_operator_session_test'])assert.equal(fixtureOperatorSocket(v),null);
});
test('migration scope/ACL and no authority in default repository set (static guard, not SQL execution)',()=>{
 const sql=readFileSync(new URL('../migrations/0021_operator_session_candidate.sql',import.meta.url),'utf8');
 assert.match(sql,/FORCE ROW LEVEL SECURITY/);assert.match(sql,/SECURITY DEFINER VOLATILE SET search_path=pg_catalog/);assert.match(sql,/REVOKE ALL ON ALL TABLES IN SCHEMA aion_operator_auth FROM aion_app/);
 assert.match(sql,/aion_auth\.principal_bindings/);assert.doesNotMatch(sql,/access_token|pkce_code_verifier|refresh_token/i);
 const dl=readFileSync(new URL('../src/data-layer.ts',import.meta.url),'utf8');assert.doesNotMatch(dl,/createFixtureOperatorSessionStores|aion_operator_auth/);
});
