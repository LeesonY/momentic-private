#!/usr/bin/env node
import { Database } from '../../packages/storage/dist/index.js';
import { loadProtectedKek } from './kek.mjs';
import { Coordinator } from '../../packages/orchestrator/dist/index.js';
import { readiness } from './readiness.mjs';
import { writeFile } from 'node:fs/promises';
import { loadDatabaseUrl } from './database-url.mjs';

const connectionString = await loadDatabaseUrl();
const vault = await loadProtectedKek();
const db = new Database(connectionString);
const adminId = await db.auth(
  async (client) =>
    (
      await client.query(
        "SELECT id FROM users WHERE global_role='admin' ORDER BY created_at LIMIT 1",
      )
    ).rows[0]?.id,
);
if (!adminId) throw new Error('Bootstrap admin before starting orchestrator');
const actor = { userId: adminId };
const slots = Number(process.env.BROWSER_SLOTS || 4);
if (!Number.isSafeInteger(slots) || slots < 1)
  throw new Error('Invalid BROWSER_SLOTS');
const controlSlots = Number(
  process.env.CONTROL_SLOTS || Math.max(1, Math.floor(slots / 5)),
);
if (!Number.isSafeInteger(controlSlots) || controlSlots < 1)
  throw new Error('Invalid CONTROL_SLOTS');
const coordinator = new Coordinator({
  db,
  serviceActor: actor,
  vault,
  platformSlots: slots,
  projectSlots: slots,
  controlSlots,
});
let running = true;
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, () => {
    running = false;
  });
while (running) {
  try {
    if (await readiness({ vault: true })) {
      const ids = await db.actor(actor, async (client) =>
        (
          await client.query(
            "SELECT id FROM projects WHERE status='active' ORDER BY id",
          )
        ).rows.map((r) => r.id),
      );
      for (const id of ids) {
        if (!running) break;
        await coordinator.tick(id);
      }
      await writeFile('/tmp/orchestrator-ready', String(Date.now()));
    }
  } catch (error) {
    console.error('Orchestrator tick failed:', error.message);
  }
  if (running) await new Promise((r) => setTimeout(r, 1000));
}
await db.close();
