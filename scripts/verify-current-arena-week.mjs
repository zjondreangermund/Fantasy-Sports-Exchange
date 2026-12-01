import assert from "node:assert/strict";
import fs from "node:fs";
import { arenaCalendarWeek, currentArenaDisplayWeek, currentArenaOpenCups } from "../client/src/lib/arena-current-gameweek.ts";

const now = new Date("2026-10-14T08:00:00.000Z");
const official = (week, status, startDate) => ({
  id: week * 10, name: `GW${week} Common Prize Ladder`, gameWeek: week,
  tier: "common", entryFee: 10, status, visibility: "public", startDate,
});
const free = (week, status, entryOpen = true) => ({
  id: week, name: `GW${week} FREE Common Card Cup`, gameWeek: week,
  tier: "common", entryFee: 0, status, entryOpen, visibility: "public",
});
const legacy = {
  id: 129, name: "FREE Rare Card Cup - GW29", gameWeek: 29, entryFee: 0,
  status: "open", entryOpen: true, visibility: "public",
  startDate: "2026-09-15T00:00:00Z",
};
const fixtures = [
  official(6, "active", "2026-10-13T00:00:00Z"),
  official(7, "upcoming", "2026-10-20T00:00:00Z"),
  official(29, "upcoming", "2027-04-07T00:00:00Z"),
  free(6, "active"),
  free(7, "open"), // real admin-opened next gameweek
  free(29, "upcoming"),
  legacy, // old, mistakenly open in live DB
];

assert.equal(arenaCalendarWeek(fixtures, now), 6, "GW6 is the current official opening window");
assert.equal(currentArenaDisplayWeek(fixtures, now), 6, "active GW6 remains current even if GW7 is opened early");
assert.equal(currentArenaOpenCups(fixtures, now).length, 0, "Home must not promote a later week while GW6 is unsettled");
assert.equal(currentArenaOpenCups(fixtures, now).some(row=>row.gameWeek===29), false, "GW29 must not appear in Home");

const stillCurrent = [...fixtures, free(6, "open")];
assert.equal(currentArenaDisplayWeek(stillCurrent, now), 6, "an enterable current GW beats next week's cup");
assert.equal(currentArenaOpenCups(stillCurrent, now)[0]?.gameWeek, 6, "choose earliest eligible opened week");

const nextTuesday = new Date("2026-10-21T08:00:00.000Z");
assert.equal(arenaCalendarWeek(fixtures, nextTuesday), 6, "a new Tuesday never advances an unsettled week");
assert.equal(currentArenaOpenCups(fixtures, nextTuesday).length, 0);
const settled = fixtures.map(row=>row.gameWeek===6?{...row,status:"completed"}:row.gameWeek===7?{...row,status:"open"}:row);
assert.equal(currentArenaDisplayWeek(settled, nextTuesday), 7, "advance after prior settlement");
assert.equal(currentArenaOpenCups(settled, nextTuesday)[0]?.gameWeek, 7);

const closedCurrent = fixtures.map((row) => row.gameWeek === 7 ? { ...row, status: "upcoming" } : row);
assert.equal(currentArenaOpenCups(closedCurrent, now).length, 0, "a future legacy GW29 cannot stand in for an upcoming GW7");
assert.equal(currentArenaDisplayWeek(closedCurrent, now), 6, "show scheduled GW6 when no current/next week is open");
assert.equal(arenaCalendarWeek([legacy], now), null, "legacy tournaments alone cannot establish the current GW");
assert.equal(currentArenaDisplayWeek([legacy], now), 0, "without a valid calendar never falsely show GW29");

const restricted = [...fixtures, { ...free(6, "open"), visibility: "private" }, { ...free(6, "open"), entryOpen: false }];
assert.equal(currentArenaOpenCups(restricted, now).length, 0, "do not show private or already-closed entry windows");

const routes = fs.readFileSync("server/routes.ts", "utf8");
const seed = fs.readFileSync("server/seed.ts", "utf8");
const archive = fs.readFileSync("server/services/archiveConfirmedTestTournaments.ts", "utf8");
assert.ok(!routes.includes("await seedCompetitions()"), "server startup must not recreate old GW27-GW30 cups");
assert.ok(seed.includes("LEGACY_GW27_SEED_DISABLED"), "old seeder must stay disabled");
assert.ok(archive.includes("LEGACY_FUTURE_GW_QUARANTINE_V1"), "unused legacy cups must be archived");
assert.ok(archive.includes("c.admin_status_override is null"), "manual statuses must be protected");
assert.ok(archive.includes("not exists (select 1 from app.competition_entries"), "entered cups must be protected");


const dec1 = new Date("2026-12-01T04:37:00Z");
const overlap = [
  official(12,"completed","2026-11-24T00:00:00Z"),
  {...official(13,"open","2026-12-01T00:00:00Z"),entryOpen:true,submissionClosesAt:"2026-12-01T19:30:00Z"},
  {...official(14,"open","2026-12-01T00:00:00Z"),entryOpen:true,submissionClosesAt:"2026-12-05T12:30:00Z"},
];
assert.equal(currentArenaDisplayWeek(overlap,dec1),13,"same Tuesday open dates must not hide GW13");
assert.deepEqual(currentArenaOpenCups(overlap,dec1).map(row=>row.gameWeek),[13]);
const pendingSettlement=overlap.map(row=>row.gameWeek===13?{...row,status:"closed",entryOpen:false}:row);
assert.equal(currentArenaDisplayWeek(pendingSettlement,dec1),13,"closed is not settled");
assert.equal(currentArenaOpenCups(pendingSettlement,dec1).length,0);
const done=overlap.map(row=>row.gameWeek===13?{...row,status:"completed"}:row);
assert.equal(currentArenaDisplayWeek(done,dec1),14,"advance only when the earlier cups are settled");
assert.equal(currentArenaOpenCups(overlap,new Date("2026-12-01T19:31:00Z")).length,0,"never reopen past kickoff");
const cancelled=overlap.map(row=>row.gameWeek===13?{...row,status:"cancelled"}:row);
assert.equal(currentArenaDisplayWeek(cancelled,dec1),14,"cancelled cups are terminal");
console.log("Arena GW regression passed: overlapping weeks, locked settlement, no late entry, completed/cancelled rollover, legacy exclusion.");

const historicalClosed = [
  official(1,"closed","2026-08-18T00:00:00Z"),
  official(2,"closed","2026-08-25T00:00:00Z"),
  {...free(3,"closed",false),startDate:"2026-09-01T00:00:00Z"},
  ...overlap,
];
assert.equal(currentArenaDisplayWeek(historicalClosed,dec1),13,"stale historical closed cups cannot pull Play back to GW1 after GW12 completed");
assert.deepEqual(currentArenaOpenCups(historicalClosed,dec1).map(row=>row.gameWeek),[13]);
const historicalWaiting=historicalClosed.map(row=>row.gameWeek===13?{...row,status:"closed",entryOpen:false}:row);
assert.equal(currentArenaDisplayWeek(historicalWaiting,dec1),13,"GW13 remains current while awaiting settlement");
const partial=[...historicalWaiting,{...free(13,"completed",false),startDate:"2026-12-01T00:00:00Z"}];
assert.equal(currentArenaDisplayWeek(partial,dec1),13,"one settled GW13 cup does not advance an unfinished GW13");
const allDone=partial.map(row=>row.gameWeek===13?{...row,status:"completed"}:row);
assert.equal(currentArenaDisplayWeek(allDone,dec1),14,"only advance after current official cups finish");
assert.equal(currentArenaDisplayWeek([...historicalClosed,{...official(38,"completed","2027-05-20T00:00:00Z")}],dec1),13,"future-dated completed records cannot move the progress boundary");
assert.equal(currentArenaDisplayWeek([official(12,"completed","2026-11-24T00:00:00Z"),official(13,"upcoming","2026-12-02T00:00:00Z")],dec1),13,"show next scheduled week after prior settlement");
assert.equal(currentArenaDisplayWeek([],dec1),0,"no data must never manufacture GW1");
console.log("Historical boundary regression passed: stale GW1, partial settlement, next scheduled week and missing data.");

const staleEmpty={...official(7,"closed","2026-10-20T00:00:00Z"),entryCount:0,entryOpen:false,submissionClosesAt:"2026-10-24T11:30:00Z",endDate:"2026-10-26T22:00:00Z"};
const onlyHistoricalCompletion=official(6,"completed","2026-10-13T00:00:00Z");
const realShape=[onlyHistoricalCompletion,staleEmpty,...overlap.filter(row=>row.gameWeek!==12)];
assert.equal(currentArenaDisplayWeek(realShape,dec1),13,"empty historical GW7 must not block GW13 even without a later completed record");
assert.equal(currentArenaOpenCups(realShape,dec1)[0]?.gameWeek,13);
assert.equal(currentArenaDisplayWeek(realShape.map(row=>row.gameWeek===7?{...row,entryCount:1}:row),dec1),7,"never ignore an entered unsettled cup");
assert.equal(currentArenaDisplayWeek(realShape.map(row=>row.gameWeek===7?{...row,entryCount:undefined}:row),dec1),7,"missing entry count is not zero");
assert.equal(currentArenaDisplayWeek(realShape.map(row=>row.gameWeek===7?{...row,endDate:"2026-12-02T22:00:00Z"}:row),dec1),7,"do not ignore an empty cup before its settlement window ends");
const allEmptyCurrent=realShape.map(row=>row.gameWeek===13?{...row,status:"closed",entryCount:0,entryOpen:false,endDate:"2026-12-03T22:00:00Z"}:row);
assert.equal(currentArenaDisplayWeek(allEmptyCurrent,new Date("2026-12-02T08:00:00Z")),13,"empty current cup stays current during its fixture window");
assert.equal(currentArenaDisplayWeek(allEmptyCurrent,new Date("2026-12-04T08:00:00Z")),14,"expired empty cup cannot block rollover");
console.log("Expired zero-entry cup regression passed.");
