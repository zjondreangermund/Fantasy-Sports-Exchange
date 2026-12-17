import { sql } from "drizzle-orm";
import { isRarityEnabled } from "../../shared/rarity-availability.js";
import { pool } from "../db.js";
import { CARD_RARITIES, INITIAL_RARITY_AVAILABILITY, type CardRarity, type RarityAvailabilityRecord } from "../../shared/rarity-availability.js";

let schemaReady: Promise<void> | undefined;
function ensureSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS app.rarity_availability (
          singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
          enabled jsonb NOT NULL,
          revision integer NOT NULL DEFAULT 0,
          updated_at timestamptz NOT NULL DEFAULT now(),
          updated_by text
        );
        CREATE TABLE IF NOT EXISTS app.rarity_availability_audit (
          revision integer PRIMARY KEY,
          rarity text NOT NULL,
          old_enabled boolean NOT NULL,
          new_enabled boolean NOT NULL,
          actor text NOT NULL,
          changed_at timestamptz NOT NULL DEFAULT now()
        );
      `);
      await pool.query("INSERT INTO app.rarity_availability(singleton, enabled) VALUES (true, $1::jsonb) ON CONFLICT (singleton) DO NOTHING", [JSON.stringify(INITIAL_RARITY_AVAILABILITY)]);
    })().catch(error => { schemaReady = undefined; throw error; });
  }
  return schemaReady;
}
function record(row: any): RarityAvailabilityRecord {
  if (!row || !CARD_RARITIES.every(r => typeof row.enabled?.[r] === "boolean")) throw new Error("Invalid rarity policy");
  return { enabled: row.enabled, revision: Number(row.revision), updatedAt: new Date(row.updated_at).toISOString() };
}
export async function getRarityAvailability(): Promise<RarityAvailabilityRecord> {
  await ensureSchema();
  const result = await pool.query("SELECT enabled, revision, updated_at FROM app.rarity_availability WHERE singleton = true");
  return record(result.rows[0]);
}
export class RarityRevisionConflict extends Error {}
export async function setRarityAvailability(rarity: CardRarity, enabled: boolean, expectedRevision: number, actor: string): Promise<RarityAvailabilityRecord> {
  await ensureSchema();
  if (!actor) throw new Error("Administrator identity required");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const old = record((await client.query("SELECT enabled, revision, updated_at FROM app.rarity_availability WHERE singleton = true FOR UPDATE")).rows[0]);
    if (old.revision !== expectedRevision) throw new RarityRevisionConflict("Settings changed; refresh and try again.");
    if (old.enabled[rarity] === enabled) { await client.query("COMMIT"); return old; }
    const next = { ...old.enabled, [rarity]: enabled };
    const result = await client.query("UPDATE app.rarity_availability SET enabled = $1::jsonb, revision = revision + 1, updated_at = now(), updated_by = $2 WHERE singleton = true RETURNING enabled, revision, updated_at", [JSON.stringify(next), actor]);
    const updated = record(result.rows[0]);
    await client.query("INSERT INTO app.rarity_availability_audit(revision, rarity, old_enabled, new_enabled, actor) VALUES ($1,$2,$3,$4,$5)", [updated.revision, rarity, old.enabled[rarity], enabled, actor]);
    await client.query("COMMIT");
    return updated;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

/** Take a shared policy row lock inside the same transaction as the new obligation.
 * Admin updates cannot race a committed wallet debit or entry. Settlement and
 * existing entitlements intentionally do not use this guard.
 */
export async function assertRaritiesEnabledInTransaction(tx: any, rarities: readonly unknown[]): Promise<void> {
  await ensureSchema();
  const result = await tx.execute(sql`SELECT enabled, revision, updated_at FROM app.rarity_availability WHERE singleton = true FOR SHARE`);
  const current = record(result.rows?.[0]);
  for (const rarity of rarities) if (!isRarityEnabled(current.enabled, rarity)) throw new Error(`${String(rarity)} rarity is currently paused.`);
}
export async function assertRarityEnabled(rarity: unknown): Promise<void> {
  const current = await getRarityAvailability();
  if (!isRarityEnabled(current.enabled, rarity)) throw new Error(`${String(rarity)} rarity is currently paused.`);
}
export async function activeRarityFilter(): Promise<(rarity: unknown) => boolean> {
  const current = await getRarityAvailability();
  return rarity => isRarityEnabled(current.enabled, rarity);
}
