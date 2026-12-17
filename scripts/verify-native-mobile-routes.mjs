import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const read = (relative) => fs.readFileSync(path.join(root, relative), "utf8");

const app = read("client/src/App.tsx");
const shell = read("client/src/components/native/NativeMobileShell.tsx");
const boundary = read("client/src/components/native/NativeRouteBoundary.tsx");
const nativeCss = read("client/src/native-mobile.css");
const play = read("client/src/components/native/NativePlayPage.tsx");
const squad = read("client/src/components/native/NativeSquadPage.tsx");
const enteredTeam = read("client/src/components/tournaments/TournamentEntryTeamCard.tsx");
const enteredLineupPatch = read("scripts/apply-entered-team-lineup-view.mjs");
const cards = read("client/src/components/native/NativeCardsPage.tsx");
const thumbnail = read("client/src/components/CardThumbnail.tsx");
const wallet = read("client/src/components/native/NativeWalletPage.tsx");
const market = read("client/src/components/native/NativeMarketPage.tsx");
const updatePrompt = read("client/src/components/native/NativeAppUpdatePrompt.tsx");
const routeBridge = read("client/src/components/native/NativeFullRouteBridge.tsx");
const prebuild = read("scripts/prepare-play-gameweek-navigation.mjs");

const requiredWebsiteRoutes = [
  "/",
  "/competitions",
  "/live-lineup",
  "/collection",
  "/marketplace",
  "/prize-vault",
  "/wallet",
  "/premier-league",
  "/account",
  "/legal/scoring",
  "/help",
];

const additionalFullWebsiteRoutes = ["/my-entries"]; // Native Play opens full site; not a dock tab.

const requiredCompactMappings = [
  "NativeHomePage",
  "NativePlayPage",
  "NativeSquadPage",
  "NativeCardsPage",
  "NativeMarketPage",
  "NativeVaultPage",
  "NativeWalletPage",
  "NativePremierLeaguePage",
  "NativeClubPage",
];

const failures = [];
const expect = (condition, message) => { if (!condition) failures.push(message); };

for (const route of requiredWebsiteRoutes) {
  if (!shell.includes(`href: \"${route}\"`) && !shell.includes(`href=\"${route}\"`) && !shell.includes(`href=\"${route}?`)) {
    failures.push(`APK shell no longer links to required route ${route}`);
  }
  if (route !== "/" && !app.includes(`\"${route}\"`)) {
    failures.push(`Website router no longer declares required route ${route}`);
  }
}

for (const component of requiredCompactMappings) {
  if (!shell.includes(component)) failures.push(`APK compact mapping missing ${component}`);
}

const shellCanSwitchToFull = shell.includes('get("nativeFull")') && shell.includes('=== "1"');
const recoveryCanOpenFull = boundary.includes('searchParams.set("nativeFull", "1")') && boundary.includes("window.location.replace(fullWebsiteUrl())");
expect(shellCanSwitchToFull && recoveryCanOpenFull, "APK lost its automatic live website/full-route escape hatch");
expect(shell.includes("NativeRouteBoundary"), "APK shell lost its blank-route recovery boundary");

/* Query-only routes need a hard same-WebView navigation because Wouter's route
   location is path-based. Without this, Full tools and /account?tab=inbox can
   look like dead buttons while the compact component remains mounted. */
expect(updatePrompt.includes("useNativeFullRouteBridge"), "Native shell lifecycle no longer mounts the full-route/query bridge");
expect(routeBridge.includes('get("nativeFull") === "1"'), "Native route bridge no longer recognizes Full tools routes");
expect(routeBridge.includes("samePathQueryChange"), "Native route bridge no longer handles same-path query navigation");
expect(routeBridge.includes("window.location.assign"), "Native route bridge no longer performs a same-WebView hard navigation");

const nativeDir = path.join(root, "client/src/components/native");
for (const file of fs.readdirSync(nativeDir).filter((name) => name.endsWith(".tsx"))) {
  const source = fs.readFileSync(path.join(nativeDir, file), "utf8");
  const fullRouteLinks = source.match(/href=(?:\"[^\"]*nativeFull=1[^\"]*\"|\{`[^`]*nativeFull=1[^`]*`\})/g) || [];
  for (const link of fullRouteLinks) {
    const route = link.match(/\/(?:competitions|my-entries|live-lineup|collection|marketplace|prize-vault|wallet|premier-league|account|legal\/scoring|help)/)?.[0];
    if (!route || ![...requiredWebsiteRoutes, ...additionalFullWebsiteRoutes].includes(route)) failures.push(`${file} has an unverified nativeFull destination: ${link}`);
  }
}

for (const route of additionalFullWebsiteRoutes) {
  expect(app.includes(`path="${route}"`), `Full website router no longer declares ${route}`);
}

/* Bottom navigation must reserve real layout height. If it floats over the
   scroller again, the last tournament/card/entry disappears behind the tabs. */
expect(nativeCss.includes(".arena-bottom-dock"), "Native CSS no longer owns bottom dock clearance");
expect(nativeCss.includes("position: relative !important"), "Bottom dock is floating over native page content again");
expect(nativeCss.includes("main[data-app-scroll-root]"), "Native app scroll root override is missing");
expect(nativeCss.includes("-webkit-overflow-scrolling: touch"), "Native momentum scrolling guard is missing");
expect(nativeCss.includes("touch-action: pan-y"), "Native vertical touch scrolling guard is missing");
expect(nativeCss.includes("scroll-padding-bottom"), "Native app lost bottom scroll clearance");
expect(nativeCss.includes("z-index: auto !important"), "Native content still traps fixed sub-screens below the bottom dock");
expect(nativeCss.includes('[role="dialog"][class*="fixed"][class*="inset-0"] > section'), "Native dialogs lost their independent scroll guard");
expect(nativeCss.includes('[data-native-market] > [class*="fixed"][class*="inset-0"] > section'), "Marketplace purchase sheet lost its independent scroll guard");
expect(nativeCss.includes(":has([role=\"dialog\"])") || nativeCss.includes(':has([role="dialog"])'), "Native dock is no longer hidden while a modal/sub-screen is open");
expect(market.includes("fixed inset-0 z-[120] flex items-end"), "Marketplace purchase sheet structure changed without updating the native scroll guard");

/* Compact pages share a React Query cache with full website pages. Response
   objects and arrays must be normalized before array methods are called. */
expect(play.includes("listFrom<Tournament>(competitionsRaw"), "Play does not normalize cached competition response shapes");
expect(play.includes("listFrom<PlayerCardWithPlayer>(cardsRaw"), "Play does not normalize cached card response shapes");
expect(play.includes("listFrom<CompetitionEntry>(entriesRaw"), "Play does not normalize cached entry response shapes");
expect(squad.includes("listFrom<Tournament>(competitionsRaw"), "Squad does not normalize cached competition response shapes");
expect(squad.includes("listFrom<CompetitionEntry>(entriesRaw"), "Squad does not normalize cached entry response shapes");
expect(cards.includes("normalizeCards(cardsRaw)"), "Collection does not normalize cached card response shapes");
expect(wallet.includes("arrayFrom<Transaction>(transactionsRaw"), "Wallet does not normalize cached transaction response shapes");

/* Every tournament/gameweek surface should retain the rarity neon language.
   Squad now delegates its rarity treatment to the reusable submitted-team card
   so the exact same tournament entry renders consistently on compact and full views. */
for (const token of ["text-cyan-50", "text-blue-100", "text-fuchsia-100", "text-rose-100", "text-amber-100"]) {
  expect(play.includes(token), `Play rarity neon palette is missing ${token}`);
}
for (const token of ["#e2e8f0", "#38bdf8", "#c084fc", "#fb7185", "#fbbf24"]) {
  expect(enteredTeam.includes(token), `Entered-team rarity neon palette is missing ${token}`);
}
expect(squad.includes("TournamentEntryTeamCard"), "Native Squad no longer renders submitted tournament teams");
expect(squad.includes("Your entered teams"), "Native Squad no longer explains that squads are tournament entries");
expect(enteredLineupPatch.includes("Your tournament squads"), "Detailed lineup no longer adds the entered tournament teams section");
expect(enteredTeam.includes("/entries/${entryId}"), "Entered-team card no longer loads the immutable submitted lineup scoring endpoint");
expect(play.includes("Gameweek {currentGameweek} · {rarity}"), "Play hero no longer shows rarity-colored gameweek context");
expect(play.includes("GW{gameweek || \"-\"}"), "Tournament cards no longer show gameweek badges");

/* Collection must stay static and centered on Android. The xs stabilization
   patch must run before Vite, otherwise the old animated glow/3D compositor is
   already baked into the client bundle by the time the server build patches it. */
expect(prebuild.includes('await import("./apply-starter-draft-mobile-rendering.mjs")'), "Compact xs card stabilization no longer runs before the client build");
expect(thumbnail.includes("showMeta?: boolean"), "CardThumbnail lost compact metadata control");
expect(cards.includes('size="xs" showMeta={false}'), "Native Collection is not using compact metadata-free cards");
expect(cards.includes("data-native-static-card-grid"), "Native Collection lost its static card grid marker");
expect(cards.includes("justify-items-center gap-x-1 gap-y-2.5"), "Native Collection cards are no longer centered in their grid blocks");
expect(cards.includes('className="w-[96px] max-w-full" data-native-static-card'), "Native Collection card/footer width is no longer locked together");
expect(cards.includes("grid-cols-[minmax(0,1fr)_auto]"), "Native Collection position and GW points are no longer anchored to the same card width");
expect(!cards.includes("active:scale-[.985]"), "Native Collection reintroduced animated card tile scaling");
expect(nativeCss.includes("[data-native-static-card-grid] *"), "Native Collection lost its transition/animation compositor guard");
expect(nativeCss.includes(".fa-card-lift > span[aria-hidden=\"true\"]"), "Native Collection no longer suppresses the legacy moving glow fallback");
expect(cards.includes("gameweekPoints(card).toFixed(2)"), "Native Collection no longer anchors GW points to each card tile");


expect(play.includes('data-entry-inline-error role="alert"'), "Mobile entry errors must be visible in the foreground lineup footer");
expect(play.includes("onError: (error: any) => setEntryIssue("), "Server entry errors must be displayed inline rather than behind the lineup");
expect(!play.includes("<CaptainRequiredDialog"), "Native captain selection must not open a second modal behind the lineup");
expect(play.includes('data-entry-captain-picker'), "Captain choices must remain inside the native lineup");
expect(play.includes('grid grid-cols-2 gap-2 sm:grid-cols-3'), "All five captain choices must be visible without horizontal scrolling");
const submitStart=play.indexOf("  const submitEntry = () => {");
const submitEnd=play.indexOf("  const pinMutation",submitStart);
const submitSource=play.slice(submitStart,submitEnd);
function exerciseNativeEntry(complete,captainId,selectedIds,pending=false,rarityEnabled=true) {
  let issue="",prompt=false,posts=0,scrolls=0;
  const lock={current:false};
  const mutation={isPending:pending,mutate:()=>{posts++;}};
  const run=new Function("complete","captainId","selectedIds","submissionLock","joinMutation","setEntryIssue","setCaptainPrompt","captainSectionRef","policy","isRarityEnabled","selectedTier","selectedCards",submitSource+";return submitEntry;");
  const submit=run(complete,captainId,selectedIds,lock,mutation,v=>{issue=v;},v=>{prompt=v;},{current:{scrollIntoView:()=>{scrolls++;}}},{common:rarityEnabled},(policy,rarity)=>policy[rarity]===true,"common",selectedIds.map(()=>({rarity:"common"})));
  submit();submit();
  return {issue,prompt,posts,scrolls};
}
expect(exerciseNativeEntry(true,1,[1,2,3,4,5],false,false).posts===0,"Paused rarity cannot submit from stale mobile selection");
const noCaptain=exerciseNativeEntry(true,null,[1,2,3,4,5]);
expect(noCaptain.posts===0 && noCaptain.prompt && noCaptain.issue.includes("Team not submitted"),"Missing captain must show an inline explanation, not submit");
expect(exerciseNativeEntry(false,1,[1,2]).posts===0,"Incomplete teams must never submit");
expect(exerciseNativeEntry(true,9,[1,2,3,4,5]).posts===0,"Captain must be part of the selected five");
expect(exerciseNativeEntry(true,1,[1,2,3,4,5]).posts===1,"Valid entry submits once even on rapid double tap");
expect(exerciseNativeEntry(true,1,[1,2,3,4,5],true).posts===0,"Pending entry must not resubmit");
if (failures.length) {
  console.error("Native mobile route/layout verification failed:\n- " + failures.join("\n- "));
  process.exit(1);
}

console.log(`Native mobile route/layout verification passed (${requiredWebsiteRoutes.length} live routes, ${requiredCompactMappings.length} compact mappings, query/full-route bridge, sub-screen scrolling, cache normalization, rarity neon, entered tournament teams and static centered cards).`);
