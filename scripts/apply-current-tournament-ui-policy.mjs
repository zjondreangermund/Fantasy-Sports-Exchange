import fs from "node:fs";

const file = "client/src/pages/competitions-vault.tsx";
const marker = "CURRENT_TOURNAMENT_UI_GAMEWEEK_V1";
let source = fs.readFileSync(file, "utf8");

if (source.includes(marker)) {
  console.log("[current-tournament-ui] current-gameweek selector already applied");
  process.exit(0);
}

const playMarker = source.indexOf("PLAY_SETTLEMENT_CURRENT_GW_V1");
const currentStart = source.indexOf("  const currentGw = useMemo(() => {", Math.max(0, playMarker));
const latestCompletedStart = source.indexOf("  const latestCompletedGw = useMemo(() => {", currentStart);
if (playMarker < 0 || currentStart < 0 || latestCompletedStart <= currentStart) {
  throw new Error("[current-tournament-ui] Play current-gameweek block was not generated before final rollover policy");
}

const replacement = `  // ${marker}: keep the earliest unsettled official gameweek current.\n  const currentGw = useMemo(() => currentArenaDisplayWeek(competitions), [competitions]);\n\n`;\n
if (!source.includes('import {currentArenaDisplayWeek}')) source = 'import {currentArenaDisplayWeek} from "../lib/arena-current-gameweek";\n' + source;\nsource = source.slice(0, currentStart) + replacement + source.slice(latestCompletedStart);
if (!source.includes('import {currentArenaDisplayWeek}')) source = 'import {currentArenaDisplayWeek} from "../lib/arena-current-gameweek";\n' + source;
fs.writeFileSync(file, source);
console.log("[current-tournament-ui] Tournament Play now defaults to the earliest unsettled official gameweek");
