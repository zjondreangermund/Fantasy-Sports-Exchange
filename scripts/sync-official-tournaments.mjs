import pg from "pg";

const { Client } = pg;
const SEASON = "2026-27";
const CAT_OFFSET_MS = 2 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RARITIES = [
  { tier: "common", fee: 10, prizeCardRarity: "rare" },
  { tier: "rare", fee: 50, prizeCardRarity: "rare" },
  { tier: "unique", fee: 100, prizeCardRarity: "unique" },
  { tier: "epic", fee: 250, prizeCardRarity: "epic" },
  { tier: "legendary", fee: 500, prizeCardRarity: "legendary" },
];

function title(tier) {
  return tier.charAt(0).toUpperCase() + tier.slice(1);
}

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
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

function catTuesdayBefore(date) {
  const shifted = new Date(date.getTime() + CAT_OFFSET_MS);
  const day = shifted.getUTCDay();
  const daysBack = (day - 2 + 7) % 7;
  shifted.setUTCDate(shifted.getUTCDate() - daysBack);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() - CAT_OFFSET_MS);
}

// The end of the last fixture is not a fixed clock time. Allow 3 hours
// after its scheduled kickoff, then verify that every eligible match is FT.
// The score service will postpone finalization if football runs longer.
function expectedPostMatchCutoff(lastKickoff) {
  return new Date(lastKickoff.getTime() + 3 * 60 * 60 * 1000);
}

function fallbackFirstKickoff(gw) {
  // GW1 starts Friday 21 Aug 2026 at 21:00 CAT. Later fallback windows advance weekly.
  return new Date(Date.UTC(2026, 7, 21 + (Math.max(1, gw) - 1) * 7, 19, 0, 0));
}

function fallbackLastKickoff(gw) {
  // A safe full-weekend fallback: Monday evening after the Friday first kickoff.
  return new Date(fallbackFirstKickoff(gw).getTime() + 3 * DAY_MS);
}

async function fetchJsonBestEffort(url, fallback) {
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { "user-agent": "FantasyArena/2026-27" },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`${url} returned ${response.status}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
  console.warn(`Live FPL fetch unavailable for ${url}; using complete 38-gameweek fallback schedule.`, lastError);
  return fallback;
}

async function ensureCompetitionTierValues(client) {
  const enumSchema = await resolveEnumSchema(client, "competition_tier");
  if (!enumSchema) {
    throw new Error("Base schema is missing the competition_tier enum; database schema push must complete before tournament sync");
  }
  const qualifiedType = `${quoteIdentifier(enumSchema)}.${quoteIdentifier("competition_tier")}`;
  for (const value of ["common", "rare", "unique", "epic", "legendary"]) {
    await client.query(`ALTER TYPE ${qualifiedType} ADD VALUE IF NOT EXISTS '${value}'`);
  }
}

function plannedStatus({ first, start, settlement, now }) {
  if (now.getTime() >= settlement.getTime()) return "closed";
  if (now.getTime() >= first.getTime()) return "active";
  if (now.getTime() >= start.getTime()) return "open";
  return "upcoming";
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined,
  });
  await client.connect();

  try {
    await ensureCompetitionTierValues(client);
    const statusEnumSchema = await resolveEnumSchema(client, "competition_status");
    if (!statusEnumSchema) throw new Error("Base schema is missing the competition_status enum");
    const competitionStatusType = `${quoteIdentifier(statusEnumSchema)}.${quoteIdentifier("competition_status")}`;

    // Do not let a temporary FPL network failure leave production with only the manually-created gameweeks.
    // We always create all 38 × 5 official slots. Live fixture data replaces the fallback dates whenever available.
    const [fixturesPayload, bootstrapPayload] = await Promise.all([
      fetchJsonBestEffort("https://fantasy.premierleague.com/api/fixtures/", []),
      fetchJsonBestEffort("https://fantasy.premierleague.com/api/bootstrap-static/", { events: [] }),
    ]);
    const fixtures = Array.isArray(fixturesPayload) ? fixturesPayload : [];
    const bootstrap = bootstrapPayload && typeof bootstrapPayload === "object" ? bootstrapPayload : { events: [] };

    const events = Array.isArray(bootstrap?.events) ? bootstrap.events : [];
    const byGw = new Map();
    for (const fixture of fixtures) {
      const gw = Number(fixture?.event);
      if (!gw || !fixture?.kickoff_time) continue;
      const kickoff = new Date(fixture.kickoff_time);
      if (!Number.isFinite(kickoff.getTime())) continue;
      const row = byGw.get(gw) || [];
      row.push(kickoff);
      byGw.set(gw, row);
    }

    const firstKickoffByGw = new Map();
    for (let gw = 1; gw <= 38; gw += 1) {
      const kickoffs = [...(byGw.get(gw) || [])].sort((a, b) => a.getTime() - b.getTime());
      if (kickoffs[0]) firstKickoffByGw.set(gw, kickoffs[0]);
    }

    const now = new Date();
    const currentEvent =
      events.find((event) => event.is_current) ||
      events.find((event) => event.is_next) ||
      [...events].reverse().find((event) => event.finished) ||
      events[0];
    const fplCurrentGw = Math.max(1, Math.min(38, Number(currentEvent?.id || 1)));

    const windows = [];
    for (let gw = 1; gw <= 38; gw += 1) {
      const scheduledKickoffs = [...(byGw.get(gw) || [])].sort((a, b) => a.getTime() - b.getTime());
      const nextFirst = firstKickoffByGw.get(gw + 1) || null;
      const deadline = Date.parse(String(events.find((e) => Number(e?.id) === gw)?.deadline_time || ""));
      const weekStart = Number.isFinite(deadline) ? deadline
        : scheduledKickoffs[0]?.getTime() || fallbackFirstKickoff(gw).getTime();
      // A postponed match may keep its original FPL event number even though
      // its new kickoff is weeks later. Only this GW's seven-day window counts.
      const weekEnd = Math.min(weekStart + 7 * DAY_MS, nextFirst?.getTime() || Infinity);
      const eligibleKickoffs = scheduledKickoffs.filter((kickoff) =>
        kickoff.getTime() >= weekStart - 3 * 60 * 60 * 1000 && kickoff.getTime() < weekEnd);
      const first = eligibleKickoffs[0] || scheduledKickoffs[0] || fallbackFirstKickoff(gw);
      // Several genuine postponements can leave fewer than five in-week
      // matches. That is NOT an incomplete schedule when the provider still
      // lists the other (moved) fixtures for the round.
      const liveWindowCompleteEnough = scheduledKickoffs.length >= 5 && eligibleKickoffs.length > 0;
      const last = liveWindowCompleteEnough
        ? eligibleKickoffs[eligibleKickoffs.length - 1]
        : fallbackLastKickoff(gw);
      const start = catTuesdayBefore(first);
      const settlement = expectedPostMatchCutoff(last);
      windows.push({
        gw,
        first,
        last,
        start,
        settlement,
        nextFirst,
        usedFallback: !scheduledKickoffs.length || !liveWindowCompleteEnough,
        excludedPostponed: Math.max(0, scheduledKickoffs.length - eligibleKickoffs.length),
      });
    }

    // CURRENT_TOURNAMENT_GAMEWEEK_POLICY_V1: tournament entry weeks roll on their Tuesday opening window.
    // This can be one week ahead of FPL's is_current flag after the previous fixtures finish.
    const entryWindowGw = windows.reduce((latest, window) =>
      now.getTime() >= window.start.getTime() ? Math.max(latest, Number(window.gw || 0)) : latest, 0);
    const currentGw = Math.max(fplCurrentGw, entryWindowGw || 1);

    await client.query("BEGIN");
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS created_by_user_id varchar(255)`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS prize_type text DEFAULT 'goods'`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS prize_description text`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS prize_key text`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS visibility text DEFAULT 'public'`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS max_entries integer`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS platform_fee_rate real DEFAULT 0.2`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS platform_fee_total real DEFAULT 0`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS season text`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS gameweek_label text`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS fixture_window_start timestamp`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS fixture_window_end timestamp`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS reschedule_alerts_enabled boolean DEFAULT true`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS admin_status_override text`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS admin_status_override_at timestamptz`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS admin_status_override_by varchar(255)`);
    await client.query(`ALTER TABLE IF EXISTS app.competitions ADD COLUMN IF NOT EXISTS auto_opened_after_settlement boolean NOT NULL DEFAULT false`);

    let created = 0;
    let updated = 0;
    let preservedEntries = 0;
    let excludedPostponed = 0;
    let fallbackWindows = 0;
    let migratedUnsettledHistoricalCutoffs = 0;
    // GW11 must not be automatically opened by the calendar while any GW10
    // tournament remains unsettled. The notification worker owns the timed
    // 18:00 CAT release; previously completed entry snapshots are untouched.
    const gw10State = await client.query(`
      select count(*) filter(where created_by_user_id is null and
        coalesce(prize_key,'') in ('ladder','free-weighted-card'))::int as official_count,
        count(*) filter(where created_by_user_id is null and
        coalesce(prize_key,'') in ('ladder','free-weighted-card') and
        status::text='completed')::int as completed_official_count,
        count(*) filter(where status::text not in ('completed','cancelled'))::int as unsettled_count
      from app.competitions
      where season='2026-27' and game_week=10 and name not like '[TEST]%'
    `);
    const progress = gw10State.rows[0] || {};
    const gw10Settled = Number(progress.official_count || 0) >= 6
      && Number(progress.official_count || 0) === Number(progress.completed_official_count || 0)
      && Number(progress.unsettled_count || 0) === 0;

    // An opening calendar date must never retire an earlier still-enterable cup.
    // Close only when the recorded first kickoff has actually passed.
    const retiredPast = await client.query(
      `update app.competitions
          set status = 'closed'::text::${competitionStatusType}
        where created_by_user_id is null
          and season = $1
          and game_week < $2
          and admin_status_override is null
          and fixture_window_start is not null and fixture_window_start <= now()
          and status::text not in ('completed', 'cancelled', 'closed')
        returning id`,
      [SEASON, currentGw],
    );

    // SETTLEMENT_FIRST_RESTORE_V1: repair cups prematurely closed by the old
    // Tuesday rollover, but ONLY with a verified future kickoff and no manual override.
    for (const window of windows) {
      if (window.gw >= currentGw || window.usedFallback || now.getTime() >= window.first.getTime()) continue;
      await client.query(
        `update app.competitions set status='open'::text::${competitionStatusType},
          fixture_window_start=$3, fixture_window_end=$4
          where season=$1 and game_week=$2 and created_by_user_id is null
            and coalesce(prize_key,'') in ('ladder','free-weighted-card')
            and status::text='closed' and admin_status_override is null
            and start_date<=now()`,
        [SEASON,window.gw,window.first,window.last],
      );
    }

    // Recover unsettled earlier GWs (including GW10) without touching any
    // completed, cancelled, or manually controlled historical competition.
    // Never shorten dates when only a fallback fixture schedule is available.
    for (const window of windows) {
      if (window.gw >= currentGw || window.usedFallback) continue;
      const migrated = await client.query(
        `update app.competitions
            set end_date=$3
          where season=$1 and game_week=$2
            and created_by_user_id is null
            and coalesce(prize_key,'') in ('ladder','free-weighted-card')
            and status::text not in ('completed','cancelled')
            and admin_status_override is null and end_date>$3`,
        [SEASON, window.gw, window.settlement],
      );
      migratedUnsettledHistoricalCutoffs += migrated.rowCount || 0;
    }

    for (const window of windows) {
      if (window.gw < currentGw) continue;
      const status = window.gw === 11 && !gw10Settled
        ? "upcoming" : plannedStatus({ ...window, now });
      excludedPostponed += window.excludedPostponed;
      if (window.usedFallback) fallbackWindows += 1;
      for (const rarity of RARITIES) {
        const name = `GW${window.gw} ${title(rarity.tier)} Prize Ladder`;
        const dateSource = window.usedFallback ? "Temporary fallback dates are in use and will refresh from live FPL fixtures on the next successful sync." : "Dates are synced from live FPL fixtures.";
        const scheduleNote = `${title(rarity.tier)} Prize Vault ladder. Entries lock at the first Premier League kickoff. Scores become eligible for final verification after the last Premier League fixture finishes (allowing approximately 3 hours after scheduled kickoff). Settlement waits for all eligible fixtures to be confirmed finished and API-Football player statistics to be verified. A postponed fixture rescheduled outside its original seven-day gameweek window is excluded, even when the next gameweek starts later. FA Cup matches do not count. ${dateSource}`;

        const existing = await client.query(
          `select c.id, c.status::text as status, c.start_date as existing_start_date,
             c.admin_status_override, c.auto_opened_after_settlement,
             (select count(*)::int from app.competition_entries ce where ce.competition_id = c.id) as entry_count
           from app.competitions c
           where c.created_by_user_id is null
             and c.game_week = $1
             and c.tier::text = $2
             and (c.season = $4 or c.season is null)
             and (
               c.name = $3
               or c.name ~* ('^' || initcap($2) || ' Tournament - GW' || $1 || '$')
               or c.name ~* ('^GW' || $1 || ' ' || initcap($2) || ' (Prize )?Ladder$')
             )
           order by case when c.name = $3 then 0 else 1 end, c.id asc
           limit 1`,
          [window.gw, rarity.tier, name, SEASON],
        );

        if (existing.rows.length) {
          const row = existing.rows[0];
          const currentStatus = String(row.status || "").toLowerCase();
          const manualOverride = String(row.admin_status_override || "").toLowerCase();
          // An early opening caused by the preceding GW's verified settlement
          // is durable across the calendar sync. Real kickoff still controls
          // lineup locking and scoring; after kickoff normal status wins.
          const earlyOpen = Boolean(row.auto_opened_after_settlement)
            && now.getTime() < window.first.getTime();
          const nextStatus = ["completed", "cancelled"].includes(currentStatus)
            ? currentStatus
            : ["open", "upcoming", "closed", "active"].includes(manualOverride)
              ? manualOverride
              : earlyOpen ? "open" : status;
          const earlyStart = new Date(String(row.existing_start_date || ""));
          const syncedStart = earlyOpen && Number.isFinite(earlyStart.getTime())
            ? new Date(Math.min(earlyStart.getTime(), window.start.getTime()))
            : window.start;
          preservedEntries += Number(row.entry_count || 0);
          await client.query(
            `update app.competitions
             set name = $1,
                 entry_fee = $2,
                 status = $3::text::${competitionStatusType},
                 start_date = $4,
                 end_date = $5,
                 prize_card_rarity = $6,
                 visibility = 'public',
                 max_entries = 100000,
                 platform_fee_rate = 0,
                 platform_fee_total = 0,
                 prize_type = 'goods',
                 prize_description = $7,
                 prize_key = 'ladder',
                 season = $8,
                 gameweek_label = $9,
                 fixture_window_start = $10,
                 fixture_window_end = $11,
                 reschedule_alerts_enabled = true
             where id = $12`,
            [
              name,
              rarity.fee,
              nextStatus,
              syncedStart,
              window.settlement,
              rarity.prizeCardRarity,
              scheduleNote,
              SEASON,
              `GW ${window.gw}`,
              window.first,
              window.last,
              Number(row.id),
            ],
          );
          updated += 1;
        } else {
          await client.query(
            `insert into app.competitions
              (name, tier, entry_fee, status, game_week, start_date, end_date, prize_card_rarity, visibility, max_entries,
               platform_fee_rate, platform_fee_total, prize_type, prize_description, prize_key, season, gameweek_label,
               fixture_window_start, fixture_window_end, reschedule_alerts_enabled)
             values ($1,$2,$3,$4,$5,$6,$7,$8,'public',100000,0,0,'goods',$9,'ladder',$10,$11,$12,$13,true)`,
            [
              name,
              rarity.tier,
              rarity.fee,
              status,
              window.gw,
              window.start,
              window.settlement,
              rarity.prizeCardRarity,
              scheduleNote,
              SEASON,
              `GW ${window.gw}`,
              window.first,
              window.last,
            ],
          );
          created += 1;
        }
      }
    }

    // Only current/future slots are required. Existing past rows are preserved,
    // but deleted past weeks stay deleted.
    const expectedCoverage = (39 - currentGw) * RARITIES.length;
    const coverageResult = await client.query(
      `select count(*)::int as coverage_pairs
         from (
           select c.game_week, c.tier::text as tier
             from app.competitions c
            where c.created_by_user_id is null
              and c.season = $1
              and c.prize_key = 'ladder'
              and c.game_week between $2 and 38
              and c.tier::text in ('common','rare','unique','epic','legendary')
            group by c.game_week, c.tier::text
         ) coverage`,
      [SEASON, currentGw],
    );
    const coveragePairs = Number(coverageResult.rows?.[0]?.coverage_pairs || 0);
    if (coveragePairs !== expectedCoverage) {
      throw new Error(`Official tournament coverage incomplete from GW${currentGw}: expected ${expectedCoverage} unique GW/rarity slots, found ${coveragePairs}`);
    }

    await client.query("COMMIT");
    console.log(`Official tournaments synced for ${SEASON}. Current entry GW: ${currentGw}. Created ${created}, updated ${updated}, retired stale past rows ${retiredPast.rowCount || 0}.`);
    console.log(`Verified ${coveragePairs}/${expectedCoverage} current/future official GW/rarity slots (GW${currentGw}-GW38).`);
    console.log("Deleted past official tournaments are not recreated.");
    console.log("Explicit admin status overrides are preserved; startup schedule sync only controls tournaments still in automatic status mode.");
    console.log(`Preserved ${preservedEntries} existing official tournament entries; startup sync did not delete user teams.`);
    console.log(`Updated ${migratedUnsettledHistoricalCutoffs} past unsettled official cup cutoff(s) using verified scheduled fixture windows; completed history was preserved.`);
    console.log(`Excluded ${excludedPostponed} postponed fixture assignment(s) moved outside their original seven-day gameweek windows.`);
    console.log(`${fallbackWindows} gameweek window(s) used fallback dates because live FPL fixture data was unavailable/incomplete; these refresh automatically on the next successful sync.`);
    console.log("Official/admin Prize Ladder tournaments use a 0% platform fee. User-created cash tournaments keep their separate creator fee rules.");
    console.log("Official settlement is eligible after the final Premier League match is confirmed finished and final API-Football statistics are verified; fixtures postponed outside their original gameweek are excluded.");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error("Official tournament sync failed:", error);
  process.exitCode = 1;
});
