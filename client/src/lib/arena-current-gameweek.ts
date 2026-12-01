/**
 * The weekly competition schedule is the source of truth for the Home/Play tabs.
 * A tournament's status alone does not establish the current gameweek: an old
 * seeded or manually opened future GW must not advance the entire app to GW29.
 *
 * We use the official paid Prize Ladder calendar's start dates, falling back
 * to the synced FREE Card Cup calendar. Admin status overrides remain intact:
 * The earliest started unsettled official week remains current until settlement.
 */
export type ArenaWeekCompetition = {
  name?: string | null;
  status?: string | null;
  gameWeek?: number | null;
  game_week?: number | null;
  startDate?: string | Date | null;
  start_date?: string | Date | null;
  entryOpen?: boolean | null;
  submissionClosesAt?: string | Date | null;
  visibility?: string | null;
  entryFee?: number | null;
  entry_fee?: number | null;
};

const OFFICIAL_LADDER = /^GW\d+ (Common|Rare|Unique|Epic|Legendary) Prize Ladder$/i;
const OFFICIAL_FREE_CUP = /^GW\d+ FREE (Common|Rare|Unique|Epic|Legendary) Card Cup$/i;

export function arenaCompetitionWeek(row: ArenaWeekCompetition): number {
  const gw = Number(row.gameWeek ?? row.game_week ?? 0);
  return Number.isInteger(gw) && gw >= 1 && gw <= 38 ? gw : 0;
}

function startTime(row: ArenaWeekCompetition): number {
  const date = row.startDate ?? row.start_date;
  const timestamp = date == null ? NaN : new Date(date).getTime();
  return Number.isFinite(timestamp) ? timestamp : NaN;
}

export function arenaCalendarWeek<T extends ArenaWeekCompetition>(
  competitions: readonly T[],
  now: Date = new Date(),
): number | null {
  const eligible = competitions.filter((row) =>
    arenaCompetitionWeek(row) > 0 &&
    String(row.visibility || "public").toLowerCase() !== "private" &&
    Number.isFinite(startTime(row)),
  );
  // Never infer the current week from arbitrary tournaments, entry counts, or
  // old GW27-GW30 FREE Rare Card Cup rows.
  const officialRows=eligible.filter(row=>OFFICIAL_LADDER.test(String(row.name||""))||OFFICIAL_FREE_CUP.test(String(row.name||"")));
  const terminal=(row:T)=>["completed","cancelled"].includes(String(row.status||"").toLowerCase());
  // Historical closed cups can remain in the database indefinitely. A later
  // completed official week establishes a progress boundary, not a reason
  // to settle or mutate any earlier competition. Keep partial settlement
  // in that boundary week visible until its remaining official cups finish.
  const completedWeeks=officialRows.filter(row=>String(row.status||"").toLowerCase()==="completed"&&startTime(row)<=now.getTime()).map(arenaCompetitionWeek);
  const settledBoundary=completedWeeks.length?Math.max(...completedWeeks):0;
  const currentRows=officialRows.filter(row=>arenaCompetitionWeek(row)>=settledBoundary);
  const pending=currentRows.filter(row=>startTime(row)<=now.getTime()&&["open","active","closed","upcoming"].includes(String(row.status||"").toLowerCase()));
  if(pending.length)return Math.min(...pending.map(arenaCompetitionWeek));
  // Once the current week is fully terminal, select the next scheduled week
  // rather than falling back to the most recently completed calendar date.
  const remaining=currentRows.filter(row=>!terminal(row));
  if(remaining.length){
    const next=[...remaining].sort((a,b)=>arenaCompetitionWeek(a)-arenaCompetitionWeek(b)||startTime(a)-startTime(b));
    return arenaCompetitionWeek(next[0]);
  }
  const paidCalendar = currentRows.filter((row) => OFFICIAL_LADDER.test(String(row.name || "")));
  const freeCalendar = currentRows.filter((row) => OFFICIAL_FREE_CUP.test(String(row.name || "")));
  const calendar = paidCalendar.length > 0 ? paidCalendar : freeCalendar;
  if (!calendar.length) return null;

  const timestamp = now.getTime();
  const started = calendar.filter((row) => startTime(row) <= timestamp);
  if (started.length) {
    started.sort((a, b) => startTime(b) - startTime(a) || arenaCompetitionWeek(b) - arenaCompetitionWeek(a));
    return arenaCompetitionWeek(started[0]);
  }
  // Before the first official opening, show only the first scheduled week.
  const upcoming = [...calendar].sort((a, b) => startTime(a) - startTime(b) || arenaCompetitionWeek(a) - arenaCompetitionWeek(b));
  return arenaCompetitionWeek(upcoming[0]);
}

export function currentArenaOpenCups<T extends ArenaWeekCompetition>(
  competitions: readonly T[],
  now: Date = new Date(),
): T[] {
  const calendarWeek = arenaCalendarWeek(competitions, now);
  if (!calendarWeek) return [];

  return competitions
    .filter((row) => {
      const week = arenaCompetitionWeek(row);
      return week === calendarWeek &&
        String(row.status || "").toLowerCase() === "open" &&
        row.entryOpen !== false &&
        (row.submissionClosesAt==null||new Date(row.submissionClosesAt).getTime()>now.getTime()) &&
        String(row.visibility || "public").toLowerCase() !== "private" &&
        !String(row.name || "").startsWith("[TEST]");
    })
    .sort((a, b) => {
      const weekDelta = arenaCompetitionWeek(a) - arenaCompetitionWeek(b);
      if (weekDelta) return weekDelta; // current entry week, then manually opened next week
      const freeA = Number(a.entryFee ?? a.entry_fee ?? 0) === 0 ? 1 : 0;
      const freeB = Number(b.entryFee ?? b.entry_fee ?? 0) === 0 ? 1 : 0;
      return freeB - freeA || String(a.name || "").localeCompare(String(b.name || ""));
    });
}

export function currentArenaDisplayWeek<T extends ArenaWeekCompetition>(
  competitions: readonly T[],
  now: Date = new Date(),
): number {
  return arenaCalendarWeek(competitions, now) || 0;
}
