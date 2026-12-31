import {createRequestActivity} from "./services/requestActivity.js";
// server/index.ts

import express, { type Request, Response, NextFunction } from "express";
import { registerRoutes, requireAuth, isAdmin } from "./routes.js";
import { registerAdminInsightsRoutes } from "./routes/adminInsights.routes.js";
import { registerFootballDataRoutes } from "./routes/footballData.routes.js";
import { registerDepositVerificationRoutes } from "./routes/depositVerification.routes.js";
import { registerSecurityAdminRoutes } from "./routes/securityAdmin.routes.js";
import { seedDatabase } from "./seed.js";
import { removeFantasyTestInventory } from "./services/removeFantasyTestInventory.js";
import { archiveConfirmedTestTournaments } from "./services/archiveConfirmedTestTournaments.js";
import { registerOnboardingAuditRoutes } from "./routes/onboardingAudit.routes.js";
import { redirectLegacyHostname } from "./services/canonicalHostname.js";
import { resetConfirmedTestingBalances, getPlatformFinance } from "./services/platformFinance.js";
import { registerPlatformFinanceRoutes } from "./routes/platformFinance.routes.js";
import { serveStatic } from "./static.js";
import { ensureRuntimeSchema } from "./runtime-schema.js";
import { createServer } from "http";
import fs from "fs";
import path from "path";

import session from "express-session";
import cookieParser from "cookie-parser";
import passport from "passport";
import { Strategy as GoogleStrategy } from "passport-google-oauth20";
import pgSession from "connect-pg-simple";
import { ensureFplPlayerColumns, syncFplPremierLeaguePlayers } from "./services/fplPlayerSync.js";
import { ensureApiFootballSyncSchema, startApiFootballSyncScheduler } from "./services/apiFootballSync.js";
import { registerProductionResponseFilters } from "./services/productionResponseFilter.js";
import {
  securityControlMiddleware,
  securityHeadersMiddleware,
  securityOriginGuard,
} from "./services/securityControl.js";
import { appUrl, authStartupWarnings, getSessionSecret, googleAuthEnabled, googleClientId, googleClientSecret } from "./auth-config.js";

const app = express();
const httpServer = createServer(app);
const playerImageCache = new Map<string, { expiresAt: number; url: string | null }>();
const CANONICAL_HOST = "playfantasyarena.com";

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.set("trust proxy", 1);
app.use((req, res, next) => {
  if (redirectLegacyHostname(process.env.NODE_ENV === "production", req.method, req.hostname, req.path, String(req.get('user-agent') || ''))) {
    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(308, `https://${CANONICAL_HOST}${req.originalUrl}`);
  }
  if (process.env.NODE_ENV === "production" && req.hostname.toLowerCase() === `www.${CANONICAL_HOST}`) {
    return res.redirect(308, `https://${CANONICAL_HOST}${req.originalUrl}`);
  }
  next();
});
app.use(cookieParser());

const PgSession = pgSession(session);

app.use(
  session({
    name: "fantasyarena.sid",
    proxy: true,
    store: new PgSession({ conString: process.env.DATABASE_URL, createTableIfMissing: true }),
    secret: getSessionSecret(),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 1000 * 60 * 60 * 24 * 7 },
  }),
);

app.use(passport.initialize());
app.use(passport.session());
app.use(createRequestActivity());
passport.serializeUser((user: any, done) => done(null, user));
passport.deserializeUser((user: any, done) => done(null, user));

for (const warning of authStartupWarnings) console.warn(`[auth] ${warning}`);

if (googleAuthEnabled) {
  passport.use(new GoogleStrategy({ clientID: googleClientId, clientSecret: googleClientSecret, callbackURL: String(process.env.GOOGLE_CALLBACK_URL || `${appUrl}/api/auth/google/callback`) }, async (_accessToken, _refreshToken, profile, done) => {
    try {
      const { storage } = await import("./storage.js");
      const userId = profile.id;
      const email = profile.emails?.[0]?.value || "";
      const name = profile.displayName || "";
      let user = await storage.getUser(userId);
      let isNewUser = false;
      if (!user) { await storage.createUser({ id: userId, email, name, avatarUrl: profile.photos?.[0]?.value }); user = await storage.getUser(userId); isNewUser = true; }
      const wallet = await storage.getWallet(userId);
      if (!wallet) await storage.createWallet({ userId, balance: 0, lockedBalance: 0 } as any);
      return done(null, { id: userId, name, email, photo: profile.photos?.[0]?.value, isNewUser });
    } catch (error) { console.error("Auth error:", error); return done(error as Error); }
  }));
}

app.use(express.json({ limit: "256kb", verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: false, limit: "256kb" }));
app.use(securityHeadersMiddleware);
app.use(securityOriginGuard);
app.use(securityControlMiddleware);
registerProductionResponseFilters(app);

// FANTASY_ARENA_MAINTENANCE_MODE: public access remains paused while admins can
// sign in and inspect the platform. Non-admin API and page access stays blocked.
const FANTASY_ARENA_MAINTENANCE_MODE = process.env.FANTASY_ARENA_MAINTENANCE_MODE === "true";
const FANTASY_ARENA_AUTH_PATHS = new Set([
  "/api/login", "/api/auth/google", "/api/auth/google/callback",
  "/api/auth/user", "/api/auth/web/complete", "/api/auth/native/complete",
  "/api/logout", "/api/auth/logout",
]);
async function isMaintenanceAdmin(req: any): Promise<boolean> {
  const userId = String(req.authUserId || req.user?.claims?.sub || req.user?.id || "");
  if (!userId) return false;
  const adminIds = String(process.env.ADMIN_USER_IDS || "").split(",").map(value => value.trim()).filter(Boolean);
  const adminEmails = String(process.env.ADMIN_EMAILS || "lbcplaya@gmail.com,zjondreangermund@gmail.com")
    .split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
  let email = String(req.user?.email || req.user?.claims?.email || "").trim().toLowerCase();
  if (!email) {
    try {
      const { storage } = await import("./storage.js");
      email = String((await storage.getUser(userId))?.email || "").trim().toLowerCase();
    } catch {}
  }
  return adminIds.includes(userId) || Boolean(email && adminEmails.includes(email));
}
if (FANTASY_ARENA_MAINTENANCE_MODE) {
  app.use("/api", async (req: any, res, next) => {
    const requestPath = String(req.originalUrl || req.path).split("?")[0];
    if (FANTASY_ARENA_AUTH_PATHS.has(requestPath)) return next();
    if (await isMaintenanceAdmin(req)) return next();
    res.setHeader("Cache-Control", "no-store");
    return res.status(503).json({
      maintenance: true,
      message: "Fantasy Arena is undergoing maintenance. Public access is paused; your account and progress are safe.",
    });
  });
}

async function ensurePlayerImageColumns() {
  if (!process.env.DATABASE_URL) return;
  const { pool } = await import("./db.js");
  const tableCheck = await pool.query(`select to_regclass('app.players') as table_name`);
  if (!tableCheck.rows?.[0]?.table_name) { console.warn("Skipping player image column migration: app.players table does not exist yet."); return; }
  await pool.query(`ALTER TABLE app.players ADD COLUMN IF NOT EXISTS official_portrait_url text`);
  await pool.query(`ALTER TABLE app.players ADD COLUMN IF NOT EXISTS headshot_url text`);
  await pool.query(`ALTER TABLE app.players ADD COLUMN IF NOT EXISTS cutout_url text`);
  await pool.query(`ALTER TABLE app.players ADD COLUMN IF NOT EXISTS fallback_image_url text`);
  await pool.query(`ALTER TABLE app.players ADD COLUMN IF NOT EXISTS image_source text`);
  await pool.query(`ALTER TABLE app.players ADD COLUMN IF NOT EXISTS image_updated_at timestamp`);
}

function stripXml(value: string) { return String(value || "").replace(/<!\[CDATA\[(.*?)\]\]>/gs, "$1").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").trim(); }
function normalizeSearch(value: string) { return String(value || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim(); }
function normalizeSportsDbEvent(event: any) { const hasScore = event?.intHomeScore !== null && event?.intHomeScore !== undefined && event?.intAwayScore !== null && event?.intAwayScore !== undefined; const rawStatus = String(event?.strStatus || event?.strProgress || "").toUpperCase(); const finished = hasScore || ["FT", "AET", "PEN", "MATCH FINISHED"].includes(rawStatus); return { id: event?.idEvent || `${event?.strHomeTeam}-${event?.strAwayTeam}-${event?.dateEvent}`, date: event?.strTimestamp || `${event?.dateEvent || ""}T${event?.strTime || "15:00:00"}Z`, status: finished ? "FT" : rawStatus || "NS", venue: event?.strVenue || "", homeTeam: { name: event?.strHomeTeam || "TBD", badge: event?.strHomeTeamBadge || "", score: event?.intHomeScore ?? null }, awayTeam: { name: event?.strAwayTeam || "TBD", badge: event?.strAwayTeamBadge || "", score: event?.intAwayScore ?? null } }; }
async function resolveFplPlayerImage(name: string, team: string) { const [{ fplApi }, { buildFplPlayerIndex }] = await Promise.all([import("./services/fplApi.js"), import("./services/fplPlayerIdentity.js")]); const bootstrap = await fplApi.bootstrap(); const element = buildFplPlayerIndex(bootstrap).resolve({ name, team }); if (!element) return null; return fplApi.playerPhotoUrl(element, 250); }

// MATCHDAY_API_FOOTBALL_DATABASE_FIRST_V1
// Use synchronized Premier League fixtures, not an unrelated free API which may be empty.
async function loadSynchronizedMatchdayFixtures() {
  const { pool } = await import("./db.js");
  const today = new Date();
  const season = today.getUTCMonth() >= 6 ? today.getUTCFullYear() : today.getUTCFullYear() - 1;
  const result = await pool.query(
    `select api_fixture_id, kickoff_at, status_short, home_score, away_score, venue, raw,
            home_team_id, away_team_id
       from app.api_football_fixtures
       where league_id = $1 and season = $2
         and (
           (kickoff_at >= now() - interval '3 hours' and coalesce(status_short, 'NS') in ('NS','TBD'))
           or (kickoff_at >= now() - interval '2 days' and status_short in ('1H','HT','2H','ET','BT','P','LIVE','INT'))
         )
       order by kickoff_at asc limit 30`,
    [39, season],
  );
  const fixtures = result.rows.map((row: any) => {
    const raw = row.raw || {};
    const home = raw.teams?.home || {};
    const away = raw.teams?.away || {};
    const venue = row.venue || raw.fixture?.venue || {};
    return {
      id: Number(row.api_fixture_id),
      date: row.kickoff_at ? new Date(row.kickoff_at).toISOString() : "",
      status: String(row.status_short || "NS"),
      venue: typeof venue === "string" ? venue : String(venue?.name || ""),
      homeTeam: { name: String(home.name || "Home team"), badge: String(home.logo || ""), score: row.home_score ?? null },
      awayTeam: { name: String(away.name || "Away team"), badge: String(away.logo || ""), score: row.away_score ?? null },
    };
  });
  const live = new Set(["1H","HT","2H","ET","BT","P","LIVE","INT"]);
  return {
    nextFixtures: fixtures.filter((row: any) => !live.has(row.status.toUpperCase())).slice(0, 10),
    liveGames: fixtures.filter((row: any) => live.has(row.status.toUpperCase())).slice(0, 6),
  };
}

app.get("/api/matchday/epl", async (_req, res) => {
  const result: any = {
    updatedAt: new Date().toISOString(), source: "API-Football synced fixtures + Guardian RSS",
    liveGames: [], nextFixtures: [], news: [], fixturesAvailable: false,
  };
  try {
    const saved = await loadSynchronizedMatchdayFixtures();
    result.liveGames = saved.liveGames;
    result.nextFixtures = saved.nextFixtures;
    result.fixturesAvailable = Boolean(saved.liveGames.length || saved.nextFixtures.length);
  } catch (error) {
    console.warn("[matchday] synchronized Premier League fixtures unavailable:", error);
    result.fixtureMessage = "Stored fixtures could not be loaded. Check the API-Football Sync Centre.";
  }
  // Last-resort fallback if the scheduled database sync has not yet populated upcoming matches.
  if (!result.fixturesAvailable) {
    try {
      const fixturesRes = await fetch("https://www.thesportsdb.com/api/v1/json/3/eventsnextleague.php?id=4328", {
        headers: { Accept: "application/json", "User-Agent": "FantasyArena/1.0" },
        signal: AbortSignal.timeout(7000),
      });
      if (fixturesRes.ok) {
        const payload: any = await fixturesRes.json();
        const events = Array.isArray(payload?.events) ? payload.events : [];
        const future = events.map(normalizeSportsDbEvent)
          .filter((event: any) => event.date && new Date(event.date).getTime() > Date.now() - 3 * 3600000);
        if (future.length) {
          result.nextFixtures = future.slice(0, 10);
          result.fixturesAvailable = true;
          result.source = "TheSportsDB fallback + Guardian RSS";
        }
      }
    } catch (error) { console.warn("[matchday] optional fixture fallback unavailable:", error); }
  }
  if (!result.fixturesAvailable) {
    result.fixtureMessage = "No upcoming fixtures have been synchronized yet. Use Live Data → Sync Fixtures to refresh API-Football.";
  }
  try {
    const newsRes = await fetch("https://www.theguardian.com/football/premierleague/rss", {
      headers: { Accept: "application/rss+xml,text/xml", "User-Agent": "FantasyArena/1.0" },
      signal: AbortSignal.timeout(7000),
    });
    if (newsRes.ok) {
      const xml = await newsRes.text();
      result.news = [...xml.matchAll(/<item>[\s\S]*?<\/item>/g)].slice(0, 6).map((match) => {
        const item = match[0];
        return {
          title: stripXml(item.match(/<title>([\s\S]*?)<\/title>/)?.[1] || ""),
          url: stripXml(item.match(/<link>([\s\S]*?)<\/link>/)?.[1] || ""),
          publishedAt: stripXml(item.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || ""),
          source: "The Guardian",
        };
      }).filter((item) => item.title);
    }
  } catch (error) { console.warn("[matchday] news unavailable:", error); }
  res.setHeader("Cache-Control", "private, max-age=60");
  return res.json(result);
});

app.post("/api/admin/sync-fpl-players", requireAuth, isAdmin, async (_req, res) => {
  try { const result = await syncFplPremierLeaguePlayers(); return res.json({ success: true, ...result }); }
  catch (error: any) { console.error("FPL player sync failed:", error); return res.status(500).json({ message: error?.message || "FPL player sync failed" }); }
});

app.get("/api/player-image/resolve", async (req, res) => {
  const name = String(req.query.name || "").trim(); const team = String(req.query.team || "").trim();
  if (!name || name.length < 2) return res.status(404).json({ message: "Missing player name" });
  const cacheKey = `${normalizeSearch(name)}|${normalizeSearch(team)}`; const cached = playerImageCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) { if (cached.url) return res.redirect(302, cached.url); return res.status(404).json({ message: "No exact official player image link found" }); }
  try { const fplImage = await resolveFplPlayerImage(name, team); if (fplImage) { const proxied = `/api/image-proxy?url=${encodeURIComponent(fplImage)}`; playerImageCache.set(cacheKey, { expiresAt: Date.now() + 12 * 60 * 60 * 1000, url: proxied }); res.setHeader("Cache-Control", "public, max-age=43200"); return res.redirect(302, proxied); } } catch (error) { console.warn("FPL player image resolve failed:", error); }
  playerImageCache.set(cacheKey, { expiresAt: Date.now() + 60 * 60 * 1000, url: null }); return res.status(404).json({ message: "No exact official player image link found" });
});

app.get("/api/image-proxy", async (req, res) => {
  const raw = String(req.query.url || "");
  if (!raw) return res.redirect(302, "/players/fallback.svg");
  let target: URL;
  try { target = new URL(raw); } catch { return res.redirect(302, "/players/fallback.svg"); }
  const isPremierLeague = target.protocol === "https:" && target.hostname === "resources.premierleague.com";
  const isApiFootballPlayer = target.protocol === "https:" && target.hostname === "media.api-sports.io" && /^\/football\/players\/\d+\.png$/i.test(target.pathname);
  if (!isPremierLeague && !isApiFootballPlayer) return res.status(403).json({ message: "Host or image path not allowed" });

  // CURRENT_PL_PLAYER_PHOTO_FALLBACKS_V2
  // Prefer the portrait size used by the current PL/FPL experience. A stored
  // 250x250 URL can 404 even when the same current player has a healthy 110x140
  // portrait, so canonical current assets are attempted before the raw request.
  const codeMatch = target.pathname.match(/\/players\/(?:\d+x\d+)\/p?(\d+)\.(?:png|jpg|jpeg|webp)$/i);
  const urlsToTry: string[] = [];
  if (codeMatch?.[1] && target.hostname === "resources.premierleague.com") {
    const code = codeMatch[1];
    for (const size of ["110x140", "500x500", "250x250", "40x40"]) {
      urlsToTry.push(`https://resources.premierleague.com/premierleague25/photos/players/${size}/${code}.png`);
    }
    urlsToTry.push(target.toString());
    for (const size of ["110x140", "500x500", "250x250", "110x110", "40x40"]) {
      urlsToTry.push(`https://resources.premierleague.com/premierleague/photos/players/${size}/p${code}.png`);
    }
  } else {
    urlsToTry.push(target.toString());
  }

  for (const url of Array.from(new Set(urlsToTry))) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 7000);
      const candidate = new URL(url);
      const headers: Record<string, string> = { "User-Agent": "FantasyArena/1.0", Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8" };
      if (candidate.hostname === "resources.premierleague.com") headers.Referer = "https://www.premierleague.com/";
      const response = await fetch(url, { method: "GET", redirect: "follow", signal: controller.signal, headers }).finally(() => clearTimeout(timeout));
      const contentType = String(response.headers.get("content-type") || "");
      if (response.ok && contentType.startsWith("image/")) {
        const original = Buffer.from(await response.arrayBuffer());
        res.setHeader("Content-Type", contentType);
        res.setHeader("Cache-Control", "public, max-age=86400");
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        return res.send(original);
      }
    } catch (error: any) { console.warn("image-proxy candidate failed", url, error?.message || error); }
  }

  if (String(req.query.strict || "") === "1") {
    res.setHeader("Cache-Control", "private, no-store");
    return res.status(404).json({ message: "Verified player portrait unavailable" });
  }
  res.setHeader("Cache-Control", "public, max-age=300");
  return res.redirect(302, "/players/fallback.svg");
});

export function log(message: string, source = "express") { const formattedTime = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true }); console.log(`${formattedTime} [${source}] ${message}`); }

// API response bodies are intentionally excluded from logs because they may contain
// wallet data, personal details, card ownership and other private account data.
app.use((req, res, next) => {
  const start = Date.now();
  const requestPath = req.path;
  res.on("finish", () => {
    if (!requestPath.startsWith("/api")) return;
    const duration = Date.now() - start;
    log(`${req.method} ${requestPath} ${res.statusCode} in ${duration}ms`);
  });
  next();
});

(async () => {
  try { await ensurePlayerImageColumns(); await ensureFplPlayerColumns(); } catch (error) { console.warn("Could not ensure player columns:", error); }
  try { await ensureApiFootballSyncSchema(); } catch (error) { console.warn("Could not prepare API-Football sync tables:", error); }
  try { await seedDatabase(); } catch (error) { console.warn("Could not auto-seed player/card data:", error); }
  registerDepositVerificationRoutes(app, { requireAuth, isAdmin });
  await ensureRuntimeSchema();
  try {
    await resetConfirmedTestingBalances();
    await archiveConfirmedTestTournaments();
    console.log('[live-platform-finance]', await getPlatformFinance());
  } catch (error) { console.error('[confirmed-testing-reset] Failed; transaction rolled back:', error); }
  registerPlatformFinanceRoutes(app, { requireAuth, isAdmin });
  registerOnboardingAuditRoutes(app, { requireAuth, isAdmin });
  try { await removeFantasyTestInventory(); } catch (error) { console.error("Fantasy test inventory cleanup failed:", error); }
  registerSecurityAdminRoutes(app, { requireAuth, isAdmin });
  registerFootballDataRoutes(app);
  try { const result = await syncFplPremierLeaguePlayers(); console.log("FPL Premier League player sync complete:", result); } catch (error) { console.warn("Could not sync FPL Premier League players:", error); }
  await registerRoutes(httpServer, app);
  registerAdminInsightsRoutes(app, { requireAuth, isAdmin });
  if (!FANTASY_ARENA_MAINTENANCE_MODE) startApiFootballSyncScheduler();
  else console.log("[maintenance] API-Football sync scheduler paused");
  app.use((err: any, _req: Request, res: Response, next: NextFunction) => { const status = err.status || err.statusCode || 500; const message = err.message || "Internal Server Error"; console.error("Internal Server Error:", err); if (res.headersSent) return next(err); return res.status(status).json({ message }); });
  if (FANTASY_ARENA_MAINTENANCE_MODE) {
    // Keep the full application available only to authenticated administrators.
    // Everyone else receives the standalone maintenance page, including deep links.
    app.use(async (req: any, res, next) => {
      if (req.method !== "GET" || !req.accepts("html")) return next();
      if (req.path.startsWith("/api/") || req.path.startsWith("/assets/") ||
          req.path.startsWith("/brand/") || req.path.startsWith("/images/") ||
          req.path.startsWith("/icons/") || /\.(?:js|css|png|jpe?g|webp|svg|ico|woff2?|ttf|json|webmanifest)$/i.test(req.path)) return next();
      if (await isMaintenanceAdmin(req)) return next();
      res.setHeader("Cache-Control", "no-store");
      return res.sendFile(path.resolve(process.cwd(), "dist", "public", "maintenance.html"));
    });
  }
  const builtClientIndex = path.resolve(process.cwd(), "dist", "public", "index.html"); const hasBuiltClient = fs.existsSync(builtClientIndex);
  if (process.env.NODE_ENV === "development" && !hasBuiltClient) { const { setupVite } = await import("./vite.js"); await setupVite(httpServer, app); } else { serveStatic(app); }
  const port = parseInt(process.env.PORT || "5000", 10); httpServer.listen({ port, host: "0.0.0.0", reusePort: true }, () => log(`serving on port ${port}`));
})();
