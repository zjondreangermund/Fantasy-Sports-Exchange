import pg from "pg";

const { Client } = pg;
const SEASON = "2026-27";
const GW2_FREE_COMMON_TEST_CUTOFF_UTC = Date.parse("2026-08-29T11:30:00.000Z"); // 13:30 CAT/Namibia on 29 Aug 2026, today's first Premier League kickoff
// From GW10 onward there is one FREE Cup each week; the winner rarity is
// locked at settlement, not determined by entry-card rarity.
const FREE_CUP_RARITIES = [{ tier: "common", prizeCardRarity: "rare" }];

function title(value) {
  const text = String(value || "");
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function forceGw2FreeCommonOpen(gw, tier, currentStatus) {
  return Number(gw) === 2
    && String(tier) === "common"
    && Date.now() < GW2_FREE_COMMON_TEST_CUTOFF_UTC
    && !["completed", "cancelled"].includes(String(currentStatus || "").toLowerCase());
}

async function resolveEnumSchema(client, enumName) {
  const result = await client.query(
    `SELECT n.nspname AS enum_schema
       FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE t.typname = $1
        AND t.typtype = 'e'
      ORDER BY CASE WHEN n.nspname = 'app' THEN 0 WHEN n.nspname = 'public' THEN 1 ELSE 2 END
      LIMIT 1`,
    [enumName],
  );
  return String(result.rows?.[0]?.enum_schema || "");
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined,
  });
  await client.connect();

  try {
    const [statusSchema, tierSchema, raritySchema] = await Promise.all([
      resolveEnumSchema(client, "competition_status"),
      resolveEnumSchema(client, "competition_tier"),
      resolveEnumSchema(client, "rarity"),
    ]);
    if (!statusSchema || !tierSchema || !raritySchema) {
      throw new Error("Required tournament/card enums are missing; database compatibility startup must finish first");
    }
    const statusType = `${quoteIdentifier(statusSchema)}.${quoteIdentifier("competition_status")}`;
    const tierType = `${quoteIdentifier(tierSchema)}.${quoteIdentifier("competition_tier")}`;
    const rarityType = `${quoteIdentifier(raritySchema)}.${quoteIdentifier("rarity")}`;

    // The paid official calendar sync runs immediately before this script. Clone its
    // exact gameweek windows so FREE cups always open/close/settle with the same GW.
    const paidRows = await client.query(
      `select c.id, c.game_week, c.tier::text as tier, c.status::text as status,
              c.start_date, c.end_date, c.gameweek_label,
              c.fixture_window_start, c.fixture_window_end,
              coalesce(c.reschedule_alerts_enabled, true) as reschedule_alerts_enabled
         from app.competitions c
        where c.created_by_user_id is null
          and c.season = $1
          and c.prize_key = 'ladder'
          and c.game_week between 1 and 38
          and c.tier::text in ('common','rare','unique','epic','legendary')
        order by c.game_week, c.tier::text, c.id`,
      [SEASON],
    );

    const officialBySlot = new Map();
    for (const row of paidRows.rows) {
      const key = `${Number(row.game_week)}:${String(row.tier)}`;
      if (!officialBySlot.has(key)) officialBySlot.set(key, row);
    }
    // CURRENT_TOURNAMENT_GAMEWEEK_POLICY_V1: FREE cups follow the current paid entry week.
    // Past deleted cups are historical and must not be recreated by startup sync.
    const livePaidGameweeks = [...new Set(
      paidRows.rows
        .filter((row) => ["open", "active"].includes(String(row.status || "").toLowerCase()))
        .map((row) => Number(row.game_week))
        .filter(Boolean),
    )].sort((a, b) => a - b);
    const upcomingPaidGameweeks = [...new Set(
      paidRows.rows
        .filter((row) => String(row.status || "").toLowerCase() === "upcoming")
        .map((row) => Number(row.game_week))
        .filter(Boolean),
    )].sort((a, b) => a - b);
    const currentGw = livePaidGameweeks[0] || upcomingPaidGameweeks[0] || 1;
    const expectedPaidCoverage = (39 - currentGw) * 5; // paid Prize Vault still has five rarity tiers
    const currentFuturePaidCoverage = [...officialBySlot.keys()]
      .filter((key) => Number(String(key).split(":")[0]) >= currentGw).length;
    if (currentFuturePaidCoverage !== expectedPaidCoverage) {
      throw new Error(`Cannot sync FREE Card Cups until paid current/future coverage is complete from GW${currentGw}; expected ${expectedPaidCoverage} slots, found ${currentFuturePaidCoverage}`);
    }

    await client.query("BEGIN");
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS admin_status_override text`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS admin_status_override_at timestamptz`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS admin_status_override_by varchar(255)`);
    let created = 0;
    let updated = 0;
    let preservedEntries = 0;
    let gw2CommonForcedOpen = false;

    // Hide stale past FREE cups if an earlier deployment recreated them.
    await client.query(
      `update app.competitions
          set status = 'closed'::text::${statusType}
        where created_by_user_id is null
          and season = $1
          and game_week < $2
          and fixture_window_start is not null and fixture_window_start <= now()
          and coalesce(entry_fee, 0) = 0
          and coalesce(prize_key, '') like 'free-%-card'
          and admin_status_override is null
          and status::text not in ('completed','cancelled','closed')`,
      [SEASON, currentGw],
    );

    // Remove old non-Common FREE cups across ALL gameweeks (not just future
    // weeks). Existing real entries, score history and awards remain intact:
    // only truly empty, unreferenced competitions are physically deleted.
    const obsoleteFreeCupFilter = `
      c.tier::text <> 'common'
      and coalesce(c.entry_fee, 0) = 0
      and (
        lower(coalesce(c.prize_key, '')) like 'free-%-card'
        or (c.name ilike '%free%' and c.name ilike '%cup%')
      )
    `;
    const retired = await client.query(
      `update app.competitions c
          set visibility = 'private',
              admin_status_override = null,
              status = case
                when c.status::text in ('completed','cancelled') then c.status
                when exists(select 1 from app.competition_entries e where e.competition_id=c.id)
                  then 'closed'::text::${statusType}
                else 'cancelled'::text::${statusType}
              end
        where ${obsoleteFreeCupFilter}
        returning c.id, c.name, c.status::text as status`,
    );

    let deletedUnused = 0;
    // FKs may still reference old competitions through external audit systems.
    // A savepoint means an unsafe delete is safely skipped instead of rolling
    // back the other cleanups or touching player-owned records.
    for (const row of retired.rows) {
      const hasEntries = await client.query(
        'select 1 from app.competition_entries where competition_id = $1 limit 1',
        [row.id],
      );
      if (hasEntries.rowCount) continue;
      await client.query('SAVEPOINT erase_unused_free_cup');
      try {
        const removed = await client.query(
          'delete from app.competitions where id = $1 returning id',
          [row.id],
        );
        if (removed.rowCount) deletedUnused += 1;
        await client.query('RELEASE SAVEPOINT erase_unused_free_cup');
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT erase_unused_free_cup');
        await client.query('RELEASE SAVEPOINT erase_unused_free_cup');
        console.warn('[free-cup-cleanup] Archived a referenced cup instead of deleting it:', row.id);
      }
    }
    console.log(`Retired ${retired.rows.length} non-Common FREE cups across all gameweeks; deleted ${deletedUnused} empty unreferenced cups; preserved entered/settled history.`);

    for (let gw = currentGw; gw <= 38; gw += 1) {
      for (const rarity of FREE_CUP_RARITIES) {
        const source = officialBySlot.get(`${gw}:${rarity.tier}`);
        if (!source) throw new Error(`Missing paid source window for GW${gw} ${rarity.tier}`);

        const name = `GW${gw} FREE ${title(rarity.tier)} Card Cup`;
        const prizeKey = 'free-weighted-card';
        const prizeDescription = "One FREE Common Card Cup. 1st place: Rare 95%, Unique 4.5%, Epic 0.45%, Legendary 0.05% (odds fixed and drawn once at settlement). 2nd and 3rd: Common player cards. Only eligible current Premier League players may be minted.";

        const existing = await client.query(
          `select c.id, c.status::text as status,
                  c.admin_status_override,
                  (select count(*)::int from app.competition_entries ce where ce.competition_id = c.id) as entry_count
             from app.competitions c
            where c.created_by_user_id is null
              and c.game_week = $1
              and c.tier::text = $2
              and coalesce(c.entry_fee, 0) = 0
              and (c.season = $3 or c.season is null)
              and (c.name = $4 or coalesce(c.prize_key, '') like 'free-%-card')
            order by case when c.name = $4 then 0 else 1 end, c.id
            limit 1`,
          [gw, rarity.tier, SEASON, name],
        );

        if (existing.rows.length) {
          const row = existing.rows[0];
          const forceOpen = forceGw2FreeCommonOpen(gw, rarity.tier, row.status);
          const currentStatus = String(row.status || "").toLowerCase();
          const manualOverride = String(row.admin_status_override || "").toLowerCase();
          const nextStatus = ["completed", "cancelled"].includes(currentStatus)
            ? currentStatus
            : ["open", "upcoming", "closed", "active"].includes(manualOverride)
              ? manualOverride
              : forceOpen
                ? "open"
                : String(source.status || "upcoming");
          if (forceOpen) gw2CommonForcedOpen = true;
          preservedEntries += Number(row.entry_count || 0);
          await client.query(
            `update app.competitions
                set name = $1,
                    entry_fee = 0,
                    status = $2::text::${statusType},
                    start_date = $3,
                    end_date = $4,
                    prize_card_rarity = $5::text::${rarityType},
                    visibility = 'public',
                    max_entries = 100000,
                    platform_fee_rate = 0,
                    platform_fee_total = 0,
                    prize_type = 'goods',
                    prize_description = $6,
                    prize_key = $7,
                    season = $8,
                    gameweek_label = $9,
                    fixture_window_start = $10,
                    fixture_window_end = $11,
                    reschedule_alerts_enabled = $12
              where id = $13`,
            [
              name,
              nextStatus,
              source.start_date,
              source.end_date,
              rarity.prizeCardRarity,
              prizeDescription,
              prizeKey,
              SEASON,
              source.gameweek_label || `GW ${gw}`,
              source.fixture_window_start,
              source.fixture_window_end,
              Boolean(source.reschedule_alerts_enabled),
              Number(row.id),
            ],
          );
          updated += 1;
        } else {
          const forceOpen = forceGw2FreeCommonOpen(gw, rarity.tier, source.status);
          if (forceOpen) gw2CommonForcedOpen = true;
          await client.query(
            `insert into app.competitions
              (name, tier, entry_fee, status, game_week, start_date, end_date, prize_card_rarity,
               visibility, max_entries, platform_fee_rate, platform_fee_total, prize_type, prize_description,
               prize_key, season, gameweek_label, fixture_window_start, fixture_window_end,
               reschedule_alerts_enabled, created_by_user_id)
             values
              ($1, $2::text::${tierType}, 0, $3::text::${statusType}, $4, $5, $6, $7::text::${rarityType},
               'public', 100000, 0, 0, 'goods', $8, $9, $10, $11, $12, $13, $14, null)`,
            [
              name,
              rarity.tier,
              forceOpen ? "open" : String(source.status || "upcoming"),
              gw,
              source.start_date,
              source.end_date,
              rarity.prizeCardRarity,
              prizeDescription,
              prizeKey,
              SEASON,
              source.gameweek_label || `GW ${gw}`,
              source.fixture_window_start,
              source.fixture_window_end,
              Boolean(source.reschedule_alerts_enabled),
            ],
          );
          created += 1;
        }
      }
    }

    const expectedCoverage = (39 - currentGw);
    const coverage = await client.query(
      `select count(*)::int as coverage_pairs
         from (
           select c.game_week, c.tier::text as tier
             from app.competitions c
            where c.created_by_user_id is null
              and c.season = $1
              and coalesce(c.entry_fee, 0) = 0
              and coalesce(c.prize_key, '') like 'free-%-card'
              and c.game_week between $2 and 38
              and c.tier::text = 'common'
              and c.name not like '[TEST]%'
            group by c.game_week, c.tier::text
         ) slots`,
      [SEASON, currentGw],
    );
    const coveragePairs = Number(coverage.rows?.[0]?.coverage_pairs || 0);
    if (coveragePairs !== expectedCoverage) {
      throw new Error(`FREE Card Cup coverage incomplete from GW${currentGw}: expected ${expectedCoverage} GW/rarity slots, found ${coveragePairs}`);
    }

    await client.query("COMMIT");
    console.log(`FREE Card Cups synced for ${SEASON}: current entry GW ${currentGw}, created ${created}, updated ${updated}, verified ${coveragePairs}/${expectedCoverage} current/future slots.`);
    console.log("Deleted past FREE Card Cups are not recreated.");
    console.log("Explicit admin status overrides are preserved for FREE Card Cups; background sync cannot reset a manually saved status.");
    console.log("One free Common Card Cup per gameweek; 1st Rare 95%, Unique 4.5%, Epic 0.45%, Legendary 0.05%; 2nd/3rd Common.");
    console.log(`Preserved ${preservedEntries} existing FREE Cup entries; no tournament entry rows were deleted or moved.`);
    if (gw2CommonForcedOpen) {
      console.log("GW2 FREE Common Card Cup forced OPEN until 13:30 CAT on 29 Aug 2026, today's first Premier League kickoff.");
    }
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error("Failed to sync FREE Card Cups:", error);
  process.exit(1);
});

