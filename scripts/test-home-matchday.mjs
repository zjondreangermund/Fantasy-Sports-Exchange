import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";

function compile(path, dependencies = {}) {
  const code = ts.transpileModule(fs.readFileSync(path, "utf8"), {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
  }).outputText;
  const exports = {};
  new Function("exports", "require", code)(exports, name => {
    if (name in dependencies) return dependencies[name];
    throw new Error("Unexpected import: " + name);
  });
  return exports;
}
const display = compile("shared/fixture-display.ts");
const {selectHomeMatchday, homeApiFixtureId} = compile("shared/home-matchday.ts", {"./fixture-display.js": display});
const now = Date.parse("2026-12-12T17:23:00Z");
const api = {id: 12345, apiFixtureId: 12345, leagueId: 39, season: 2026,
  kickoffTime: "2026-12-12T16:00:00Z", updatedAt: "2026-12-12T17:23:00Z",
  status: "2H", elapsed: 83, round: "Regular Season - 15", source: "api-football-database",
  homeTeam: {id: 1346, name: "Coventry", score: 0}, awayTeam: {id: 66, name: "Aston Villa", score: 5}};
const fpl = {...api, id: 15, apiFixtureId: null, fplFixtureId: 15, source: "fpl", intelligenceAvailable: false,
  updatedAt: "2026-12-12T17:25:00Z", elapsed: 78,
  homeTeam: {id: 5, name: "Coventry City", score: 0}, awayTeam: {id: 2, name: "Aston Villa", score: 4}};
const select = (live, finished = [], upcoming = []) => selectHomeMatchday(live, finished, upcoming, now, true);
for (const rows of [[api, fpl], [fpl, api], [api, fpl, api, fpl], [fpl, api, api, fpl]]) {
  const result = select(rows);
  assert.equal(result.mode, "live");
  assert.equal(result.fixtures.length, 1, "live count must count matches, not provider rows");
  assert.equal(result.fixtures[0], api, "retain the complete API snapshot in either feed order");
  assert.equal(homeApiFixtureId(result.fixtures[0]), 12345);
}
assert.equal(homeApiFixtureId(fpl), 0);
assert.equal(homeApiFixtureId({...fpl, apiFixtureId: 15}), 0, "fallback IDs cannot unlock API intelligence");
const final = {...api, status: "FT", elapsed: 90};
assert.deepEqual(select([fpl], [final]).fixtures, [final], "FPL must not resurrect a finished fixture");
assert.equal(select([fpl], [final]).mode, "recap");
const corrected = {...api, updatedAt: "2026-12-12T17:26:00Z", elapsed: 81, awayTeam: {...api.awayTeam, score: 4}};
for (const rows of [[api, corrected, fpl], [fpl, corrected, api]]) {
  assert.equal(select(rows).fixtures[0], corrected, "newer corrections may reduce score and clock");
}
assert.equal(select([api, {...api, apiFixtureId: 67890, id: 67890}]).fixtures.length, 2,
  "distinct explicit API identities must remain separate");
assert.equal(select([api, {...fpl, id: api.id, homeTeam: {name: "Manchester City"}}]).fixtures.length, 2,
  "matching numeric IDs from unrelated providers must not merge different teams");
assert.equal(display.sameFootballFixture(api, {...fpl, homeTeam: api.awayTeam, awayTeam: api.homeTeam}), false);
for (const change of [{leagueId: 45}, {season: 2025}, {kickoffTime: "2026-12-19T16:00:00Z"}, {kickoffTime: null}, {kickoffTime: "invalid"}]) {
  assert.equal(display.sameFootballFixture(api, {...fpl, ...change}), false, JSON.stringify(change));
}
assert.equal(display.sameFootballFixture({}, {}), false);
assert.notEqual(display.footballClubKey("Manchester City"), display.footballClubKey("Manchester United"));
assert.equal(display.footballClubKey("AFC Bournemouth"), display.footballClubKey("Bournemouth"));
const next = {...api, status: "NS", kickoffTime: "2026-12-12T18:00:00Z"};
assert.equal(select([], [], [next, {...fpl, status: "NS", kickoffTime: next.kickoffTime}]).fixtures.length, 1);
assert.equal(select([], [], [next]).mode, "upcoming");
assert.equal(select([api]).mode, "live", "elapsed minutes alone must never imply full time");
console.log("Home matchday duplicate feeds, safe identities, snapshot corrections and phases passed");
