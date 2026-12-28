import { afterAll, beforeAll, expect, it } from 'vitest';
import { readMigrations, type DataLayer } from '../../src/index.js';
import { createTestDataLayer, resetSchema } from '../setup/test-db.js';

/** 0027 on a database that already holds side effects under the global key. */
let dl: DataLayer;

beforeAll(async () => {
  dl = createTestDataLayer();
  await resetSchema(dl);
});
afterAll(async () => {
  await resetSchema(dl);
  await dl.migrate();
  await dl.close();
});

const insert = (id: string, tenant: string, key: string) =>
  dl.pool.query(
    `INSERT INTO external_side_effects
       (side_effect_id, execution_id, tenant_id, service_key, idempotency_key,
        requested_action, performed_at, status)
     VALUES ($1, 'exe_old', $2, 'crm.task.create@1', $3, 'task.create', now(), 'succeeded')`,
    [id, tenant, key],
  );

it('keeps every stored row and moves uniqueness from the key to tenant plus key', async () => {
  for (const m of readMigrations().filter((x) => Number(x.version) < 27)) {
    await dl.pool.query(m.sql);
  }
  await insert('ese_1', 'tenant-a', 'k1');
  await insert('ese_2', 'tenant-b', 'k2');
  await expect(insert('ese_3', 'tenant-b', 'k1')).rejects.toMatchObject({ code: '23505' });
  const before = (await dl.pool.query('SELECT * FROM external_side_effects ORDER BY 1')).rows;

  await dl.pool.query(readMigrations().find((x) => x.version === '0027')!.sql);

  const after = (await dl.pool.query('SELECT * FROM external_side_effects ORDER BY 1')).rows;
  expect(after).toEqual(before);
  await insert('ese_3', 'tenant-b', 'k1');
  await expect(insert('ese_4', 'tenant-a', 'k1')).rejects.toMatchObject({ code: '23505' });
});
