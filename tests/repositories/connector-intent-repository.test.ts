import { afterAll,beforeAll,beforeEach,describe,expect,it } from 'vitest';
import { newRequestId } from '@aion/core';
import { createDataLayer,type DataLayer,type ConnectorIntentInput } from '../../src/index.js';
import { createTestDataLayer,ensureMigrated,testConnectionString,truncateAll } from '../setup/test-db.js';
import { makeAgent } from '../setup/fixtures.js';

const ROLE='aion_intake_probe';
describe('UIF-003 durable connector intake receipts (real PostgreSQL)',()=>{
  let admin:DataLayer, app:DataLayer, tenant:string|undefined, input:ConnectorIntentInput;
  function connect(){
    const url=new URL(testConnectionString());url.username=ROLE;url.password=ROLE;
    return createDataLayer({connectionString:url.toString(),tenantContext:()=>tenant});
  }
  beforeAll(async()=>{
    admin=createTestDataLayer();await ensureMigrated(admin);
    await admin.pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${ROLE}') THEN
      CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE}' NOSUPERUSER NOBYPASSRLS;
    END IF; END $$`);
    await admin.pool.query(`GRANT USAGE ON SCHEMA public, aion_auth TO ${ROLE}`);
    await admin.pool.query(`GRANT SELECT ON aion_auth.connector_bindings TO ${ROLE}`);
    await admin.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON connector_intent_receipts TO ${ROLE}`);
    app=connect();
  });
  afterAll(async()=>{await app.close();await admin.close();});
  beforeEach(async()=>{
    await truncateAll(admin);tenant='tenant-a';
    const actor=makeAgent({tenantId:tenant});await admin.actors.save(actor);
    input={tenantId:tenant,source:'paperclip',sourceInstance:'ops-1',externalRef:'issue:42',
      principalId:'fixture-ian',actorId:actor.actorId,principalKind:'agent-worker',bindingVersion:1,
      capability:'code.review',requestId:newRequestId()};
    await admin.pool.query(`INSERT INTO aion_auth.connector_bindings
      (tenant_id,source,source_instance,principal_id,actor_id,principal_kind,permissions,capabilities,status,expires_at,provisioned_by,changed_by)
      VALUES ($1,$2,$3,$4,$5,$6,ARRAY['reference.read','intent.submit'],ARRAY['code.review','code.test'],
        'active',now()+interval '1 hour','fixture-admin','fixture-admin')`,
      [input.tenantId,input.source,input.sourceInstance,input.principalId,input.actorId,input.principalKind]);
  });
  it('inserts once across concurrent independent requests and recovers original ID after restart',async()=>{
    const accepted=await Promise.all(Array.from({length:8},()=>app.connectorIntents.acceptOnce({...input,requestId:newRequestId()})));
    expect(accepted.filter(r=>r?.inserted)).toHaveLength(1);
    const original=accepted.find(r=>r?.inserted)!.receipt;
    expect(accepted.every(r=>r?.receipt.requestId===original.requestId)).toBe(true);
    expect(original.state).toBe('received');
    const fresh=connect();
    try{
      expect(await fresh.connectorIntents.getReceipt(input)).toEqual(original);
      expect(await fresh.connectorIntents.acceptOnce({...input,requestId:newRequestId()})).toEqual({receipt:original,inserted:false});
    }finally{await fresh.close();}
    const {rows}=await admin.pool.query<{n:number}>('SELECT count(*)::int AS n FROM connector_intent_receipts');
    expect(rows[0]?.n).toBe(1);
  });
  it('denies changing capability/source/principal/actor or stale version without overwriting',async()=>{
    const first=await app.connectorIntents.acceptOnce(input);
    expect(first?.inserted).toBe(true);
    for(const altered of [{...input,capability:'code.test'},{...input,source:'forge' as const},{...input,sourceInstance:'other'},
      {...input,principalId:'other'},{...input,actorId:'act_other'},{...input,bindingVersion:2}]){
      expect(await app.connectorIntents.acceptOnce({...altered,requestId:newRequestId()})).toBeUndefined();
    }
    expect(await app.connectorIntents.getReceipt(input)).toEqual(first?.receipt);
    await admin.pool.query("UPDATE aion_auth.connector_bindings SET version=2");
    expect(await app.connectorIntents.getReceipt(input)).toBeUndefined();
    const replay=await app.connectorIntents.acceptOnce({...input,bindingVersion:2,requestId:newRequestId()});
    expect(replay?.inserted).toBe(false);expect(replay?.receipt).toEqual(first?.receipt);
  });
  it('requires tenant and current operation permissions, revocation and expiry stop future reads/writes',async()=>{
    await app.connectorIntents.acceptOnce(input);
    tenant='tenant-b';expect(await app.connectorIntents.getReceipt(input)).toBeUndefined();
    expect(await app.connectorIntents.acceptOnce(input)).toBeUndefined();
    tenant=undefined;expect(await app.connectorIntents.getReceipt(input)).toBeUndefined();
    expect(await admin.connectorIntents.getReceipt(input)).toBeUndefined();
    tenant='tenant-a';
    await admin.pool.query("UPDATE aion_auth.connector_bindings SET permissions=ARRAY['reference.read'],capabilities='{}',version=2");
    expect(await app.connectorIntents.getReceipt({...input,bindingVersion:2})).toBeDefined();
    expect(await app.connectorIntents.acceptOnce({...input,bindingVersion:2})).toBeUndefined();
    await admin.pool.query("UPDATE aion_auth.connector_bindings SET status='revoked',version=3");
    expect(await app.connectorIntents.getReceipt({...input,bindingVersion:3})).toBeUndefined();
    await admin.pool.query("UPDATE aion_auth.connector_bindings SET status='active',expires_at=now()-interval '1 second',version=4");
    expect(await app.connectorIntents.getReceipt({...input,bindingVersion:4})).toBeUndefined();
  });
  it('RLS denies raw app updates/deletes and wrong scope inserts',async()=>{
    await app.connectorIntents.acceptOnce(input);
    const direct=connect();const client=await direct.pool.connect();
    try{
      await client.query("SELECT set_config('aion.tenant_id','tenant-a',false)");
      expect((await client.query("UPDATE connector_intent_receipts SET request_id='req_altered'")).rowCount).toBe(0);
      expect((await client.query('DELETE FROM connector_intent_receipts')).rowCount).toBe(0);
      await expect(client.query(`INSERT INTO connector_intent_receipts
        (tenant_id,source,source_instance,external_ref,principal_id,actor_id,principal_kind,binding_version,capability,request_id)
        VALUES ('tenant-a','paperclip','ops-1','issue:99',$1,$2,'agent-worker',1,'deployment.execute',$3)`,
        [input.principalId,input.actorId,newRequestId()])).rejects.toMatchObject({code:'42501'});
    }finally{client.release(true);await direct.close();}
    expect(await app.connectorIntents.getReceipt(input)).toBeDefined();
  });
});
