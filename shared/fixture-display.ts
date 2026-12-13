// Display policy only: never infer a final whistle from elapsed minutes.
// API-Football and FPL use different club names and unrelated team IDs.
// Keep aliases explicit: removing words such as City/United globally would
// incorrectly identify different clubs as the same team.
export function footballClubKey(value: unknown): string {
  const name = String(value || "").toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ").replace(/\b(?:football club|fc|afc)\b/g, " ")
    .replace(/\s+/g, " ").trim();
  const aliases: Record<string, string> = {
    "coventry": "coventry city", "leicester": "leicester city",
    "man city": "manchester city", "man utd": "manchester united",
    "newcastle": "newcastle united", "west ham": "west ham united",
    "leeds": "leeds united", "spurs": "tottenham hotspur", "tottenham": "tottenham hotspur",
    "wolves": "wolverhampton wanderers", "wolverhampton": "wolverhampton wanderers",
    "brighton": "brighton and hove albion", "brighton hove albion": "brighton and hove albion",
    "nott m forest": "nottingham forest", "nottm forest": "nottingham forest", "nott forest": "nottingham forest",
  };
  return aliases[name] || name;
}

export function sameFootballFixture(left: any, right: any): boolean {
  for (const field of ["leagueId", "season"]) {
    if (left?.[field] && right?.[field] && Number(left[field]) !== Number(right[field])) return false;
  }
  const home = footballClubKey(left?.homeTeam?.name);
  const away = footballClubKey(left?.awayTeam?.name);
  if (!home || !away || home !== footballClubKey(right?.homeTeam?.name) || away !== footballClubKey(right?.awayTeam?.name)) return false;
  const leftAt = Date.parse(String(left?.kickoffTime || ""));
  const rightAt = Date.parse(String(right?.kickoffTime || ""));
  // Missing dates must not merge unrelated fixtures. Three hours tolerates
  // kickoff changes while keeping return legs and later gameweeks separate.
  return Number.isFinite(leftAt) && Number.isFinite(rightAt) && Math.abs(leftAt - rightAt) <= 3 * 60 * 60 * 1000;
}

export function fixtureMatchesTab(fixture: any, tab: string): boolean {
  const status = String(fixture?.status || "NS").toUpperCase();
  if (tab === "finished" || tab === "completed") return ["FT", "AET", "PEN"].includes(status);
  if (tab === "live") return ["1H", "HT", "2H", "ET", "BT", "P", "LIVE", "INT"].includes(status);
  return ["NS", "TBD", "PST"].includes(status);
}
export function fixtureClock(fixture: any): string {
  const status = String(fixture?.status || "NS");
  if (!["1H", "2H", "ET", "LIVE"].includes(status)) return status;
  const minute = Number(fixture?.elapsed || 0);
  const extra = Number(fixture?.extra || 0);
  return minute > 0 ? `${minute}${extra > 0 ? `+${extra}` : ""}′` : status;
}
// Pick one complete snapshot; mixing a score and clock from different feeds is misleading.
export function newerFixture(current: any, saved: any): any {
  if (!saved) return current;
  if (!current) return saved;
  const currentAt = new Date(current.updatedAt || 0).getTime();
  const savedAt = new Date(saved.updatedAt || 0).getTime();
  return savedAt > currentAt ? saved : current;
}
