import {auditProblem,transactionProblem} from "../services/activityPolicy.js";
import type { Express } from "express";
import { db } from "../db.js";
import { sql } from "drizzle-orm";
import { registerAdminIntegrityRoutes } from "./adminIntegrity.routes.js";
import { ensureDepositVerificationSchema } from "../services/depositVerificationSchema.js";
import { ensureWithdrawalPayoutSchema } from "../services/withdrawalPayoutSchema.js";
import { getActivePrizeForEntries } from "../services/prizeEngine.js";
import { currentPremierLeagueMintIds } from "../services/currentPremierLeagueMintPool.js";
import { registerAdminReferralRoutes } from "./adminReferrals.routes.js";
import { registerAdminNotificationAuditRoutes } from "./adminNotificationAudit.routes.js";

interface RegisterAdminRoutesDeps {
  requireAuth: any;
  isAdmin: any;
  isAdminUser: (req: any) => Promise<boolean>;
}

function toMoney(amount: unknown): number {
  const value = Number(amount);
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function rowsOf(result: any): any[] {
  return Array.isArray(result?.rows) ? result.rows : [];
}

function userIdFrom(req: any) {
  return String(req.authUserId || req.user?.claims?.sub || req.user?.id || "");
}

export function registerAdminRoutes(app: Express, deps: RegisterAdminRoutesDeps) {
  const { requireAuth, isAdmin, isAdminUser } = deps;
  registerAdminIntegrityRoutes(app, { requireAuth, isAdmin });
  registerAdminReferralRoutes(app, { requireAuth, isAdmin });
  registerAdminNotificationAuditRoutes(app, { requireAuth, isAdmin });

  // SIGNUP_FUNNEL_OBSERVABILITY_V2
  app.post("/api/marketing/funnel", async (req: any, res) => {
    try {
      const allowedEvents = new Set(["landing_view", "start_free_click", "auth_error_google", "auth_error_configuration"]);
      const event = String(req.body?.event || "").trim().slice(0, 64);
      if (!allowedEvents.has(event)) return res.status(400).json({ message: "Unsupported marketing event" });
      const visitorId = String(req.body?.visitorId || "").trim().replace(/[^a-zA-Z0-9._:-]/g, "").slice(0, 96);
      if (!visitorId) return res.status(400).json({ message: "Missing visitor identifier" });
      const meta = {
        event,
        visitorId,
        path: String(req.body?.path || "/").slice(0, 160),
        source: String(req.body?.source || "direct").slice(0, 300),
        campaign: String(req.body?.campaign || "").slice(0, 160),
        medium: String(req.body?.medium || "").slice(0, 80),
        content: String(req.body?.content || "").slice(0, 160),
        userAgent: String(req.headers["user-agent"] || "").slice(0, 300),
      };
      await db.execute(sql`insert into app.audit_logs (user_id, action, meta) values (null, 'marketing.funnel', ${JSON.stringify(meta)}::jsonb)`);
      return res.status(202).json({ ok: true });
    } catch (error) {
      console.warn("Marketing funnel event failed:", error);
      return res.status(202).json({ ok: false });
    }
  });

  app.get("/api/admin/check", requireAuth, async (req: any, res) => {
    const allowed = await isAdminUser(req);
    res.json({ isAdmin: allowed });
  });

  // SIGNUP_SOURCE_ATTRIBUTION_ADMIN_V3
  app.get("/api/admin/signup-funnel", requireAuth, isAdmin, async (req: any, res) => {
    try {
      const hours = Math.min(24 * 30, Math.max(1, Number(req.query.hours || 168) || 168));
      const intervalText = `${hours} hours`;
      const eventRows = rowsOf(await db.execute(sql`
        select meta->>'event' as event, count(distinct coalesce(nullif(meta->>'visitorId', ''), id::text))::int as count
        from app.audit_logs
        where action = 'marketing.funnel' and created_at >= now() - ${intervalText}::interval
        group by meta->>'event'
      `));
      const eventCounts = Object.fromEntries(eventRows.map((row: any) => [String(row.event || ""), Number(row.count || 0)]));

      const authStartedRow = rowsOf(await db.execute(sql`
        select count(distinct coalesce(nullif(meta->>'visitorId', ''), id::text))::int as count
        from app.audit_logs
        where action = 'marketing.auth_started' and created_at >= now() - ${intervalText}::interval
      `))[0] || {};
      const authStarted = Number(authStartedRow.count || 0);

      const cohort = rowsOf(await db.execute(sql`
        with attributed as (
          select distinct on (user_id) user_id, created_at, meta
          from app.audit_logs
          where action = 'marketing.signup_completed'
            and user_id is not null
            and created_at >= now() - ${intervalText}::interval
          order by user_id, created_at asc
        )
        select
          count(*)::int as "accountsCreated",
          count(*) filter (where nullif(btrim(u.manager_team_name), '') is not null)::int as "teamNamesCreated",
          count(*) filter (where coalesce(o.completed, false) = true)::int as "starter5Completed"
        from attributed a
        join app.users u on u.id = a.user_id
        left join app.user_onboarding o on o.user_id = u.id
      `))[0] || {};

      const unattributedRow = rowsOf(await db.execute(sql`
        select count(*)::int as count
        from app.users u
        where u.created_at >= now() - ${intervalText}::interval
          and not exists (
            select 1 from app.audit_logs a
            where a.action = 'marketing.signup_completed' and a.user_id = u.id
          )
      `))[0] || {};
      const unattributedAccounts = Number(unattributedRow.count || 0);

      const sourceRows = rowsOf(await db.execute(sql`
        with attributed as (
          select distinct on (user_id) user_id, created_at, meta
          from app.audit_logs
          where action = 'marketing.signup_completed'
            and user_id is not null
            and created_at >= now() - ${intervalText}::interval
          order by user_id, created_at asc
        )
        select
          coalesce(nullif(lower(a.meta->>'source'), ''), 'direct') as source,
          count(*)::int as signups,
          count(*) filter (where nullif(btrim(u.manager_team_name), '') is not null)::int as "teamNames",
          count(*) filter (where coalesce(o.completed, false) = true)::int as "starter5"
        from attributed a
        join app.users u on u.id = a.user_id
        left join app.user_onboarding o on o.user_id = u.id
        group by coalesce(nullif(lower(a.meta->>'source'), ''), 'direct')
        order by signups desc, source asc
      `));
      const sourceBreakdown = sourceRows.map((row: any) => ({
        source: String(row.source || "direct"),
        signups: Number(row.signups || 0),
        teamNames: Number(row.teamNames || 0),
        starter5: Number(row.starter5 || 0),
      }));

      const landingViews = Number(eventCounts.landing_view || 0);
      const startFreeClicks = Number(eventCounts.start_free_click || 0);
      const accountsCreated = Number(cohort.accountsCreated || 0);
      const teamNamesCreated = Number(cohort.teamNamesCreated || 0);
      const starter5Completed = Number(cohort.starter5Completed || 0);
      const rate = (value: number, base: number) => base > 0 ? Math.round((value / base) * 1000) / 10 : null;
      const stages = [
        { key: "landing", label: "Landing visitors", value: landingViews, rateFromPrevious: null },
        { key: "start", label: "Start Free taps", value: startFreeClicks, rateFromPrevious: rate(startFreeClicks, landingViews) },
        { key: "auth", label: "Google login started", value: authStarted, rateFromPrevious: rate(authStarted, startFreeClicks) },
        { key: "account", label: "Tracked new accounts", value: accountsCreated, rateFromPrevious: rate(accountsCreated, authStarted) },
        { key: "team", label: "Team names created", value: teamNamesCreated, rateFromPrevious: rate(teamNamesCreated, accountsCreated) },
        { key: "starter", label: "Starter 5 completed", value: starter5Completed, rateFromPrevious: rate(starter5Completed, teamNamesCreated) },
      ];
      const configuredAppUrl = String(process.env.APP_URL || "").replace(/\/$/, "");
      return res.json({
        hours, generatedAt: new Date().toISOString(), stages, events: eventCounts, authStarted, sourceBreakdown, unattributedAccounts,
        cohort: { accountsCreated, teamNamesCreated, starter5Completed },
        authErrors: { google: Number(eventCounts.auth_error_google || 0), configuration: Number(eventCounts.auth_error_configuration || 0) },
        auth: {
          appUrl: configuredAppUrl,
          expectedAppUrl: "https://playfantasyarena.com",
          appUrlMatchesExpected: configuredAppUrl === "https://playfantasyarena.com",
          googleConfigured: Boolean(String(process.env.GOOGLE_CLIENT_ID || "").trim() && String(process.env.GOOGLE_CLIENT_SECRET || "").trim()),
          expectedCallbackUrl: configuredAppUrl ? `${configuredAppUrl}/api/auth/google/callback` : "",
        },
      });
    } catch (error: any) {
      console.error("Failed to fetch signup funnel:", error);
      return res.status(500).json({ message: error?.message || "Failed to fetch signup funnel" });
    }
  });

  app.get("/api/admin/stats", requireAuth, isAdmin, async (_req: any, res) => {
    try {
      const result = await db.execute(sql`
        select
          (select count(*)::int from app.users) as users,
          (select count(*)::int from app.users where created_at >= now() - interval '24 hours') as "newSignups24h",
          (select count(*)::int from app.player_cards) as cards,
          (select count(*)::int from app.player_cards where for_sale = true) as "activeListings",
          (select count(*)::int from app.competitions) as competitions,
          (select count(*)::int from app.competition_entries) as "tournamentEntries",
          (select count(distinct user_id)::int from app.competition_entries) as "tournamentParticipants",
          (select coalesce(sum(entry_fee_paid), 0)::float from app.competition_entries) as "tournamentEntryAmount",
          (select coalesce(sum(platform_fee_total), 0)::float from app.competitions) as "tournamentPlatformFees",
          (select coalesce(sum(prize_pool_total), 0)::float from app.competitions) as "tournamentPrizePools",
          (select count(*)::int from app.auctions where status::text = 'live') as auctions,
          (select count(*)::int from app.transactions) as transactions,
          (select count(distinct user_id)::int from app.audit_logs where created_at >= now() - interval '1 day' and user_id is not null) as dau,
          (select count(distinct user_id)::int from app.audit_logs where created_at >= now() - interval '7 days' and user_id is not null) as wau,
          (select count(distinct user_id)::int from app.audit_logs where created_at >= now() - interval '30 days' and user_id is not null) as mau,
          (select count(distinct user_id)::int from app.audit_logs where created_at >= now() - interval '10 minutes' and user_id is not null) as "onlineUsersLast10Minutes",
          ((select count(*)::int from app.audit_logs a where ${auditProblem} and a.created_at >= now() - interval '24 hours') + (select count(*)::int from app.transactions t where ${transactionProblem} and t.created_at >= now() - interval '24 hours')) as "errorsLast24h",
          (select coalesce(sum(case when source_type = 'marketplace_sale' or type::text in ('marketplace_sale','sale') then abs(coalesce(gross_amount, amount, 0)) else 0 end), 0)::float from app.transactions) as "marketplaceVolume",
          (select coalesce(sum(case when source_type = 'marketplace_sale' or type::text in ('marketplace_sale','sale') then coalesce(fee_amount, 0) else 0 end), 0)::float from app.transactions) as "marketplaceFees"
      `);
      const row = rowsOf(result)[0] || {};
      return res.json({
        users: Number(row.users || 0),
        newSignups24h: Number(row.newSignups24h || 0),
        cards: Number(row.cards || 0),
        activeListings: Number(row.activeListings || 0),
        competitions: Number(row.competitions || 0),
        tournamentEntries: Number(row.tournamentEntries || 0),
        tournamentParticipants: Number(row.tournamentParticipants || 0),
        tournamentEntryAmount: toMoney(row.tournamentEntryAmount || 0),
        tournamentPlatformFees: toMoney(row.tournamentPlatformFees || 0),
        tournamentPrizePools: toMoney(row.tournamentPrizePools || 0),
        auctions: Number(row.auctions || 0),
        transactions: Number(row.transactions || 0),
        dau: Number(row.dau || 0),
        wau: Number(row.wau || 0),
        mau: Number(row.mau || 0),
        onlineUsersLast10Minutes: Number(row.onlineUsersLast10Minutes || 0),
        errorsLast24h: Number(row.errorsLast24h || 0),
        marketplaceVolume: toMoney(row.marketplaceVolume || 0),
        marketplaceFees: toMoney(row.marketplaceFees || 0),
      });
    } catch (error: any) {
      console.error("Failed to fetch admin stats:", error);
      return res.status(500).json({ message: error?.message || "Failed to fetch admin stats" });
    }
  });

  // A single database-backed contract keeps public tournament counts, admin
  // receipts, actual entry fees and payout liabilities reconcilable.
  app.get("/api/admin/tournament-financials", requireAuth, isAdmin, async (req: any, res) => {
    try {
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
      // TOURNAMENT_BANK_RECONCILIATION_V1
      await Promise.all([ensureDepositVerificationSchema(), ensureWithdrawalPayoutSchema()]);
      const requestedGameWeek = Number(req.query.gameWeek || 0);
      const requestedTier = String(req.query.tier || "").trim().toLowerCase();
      const requestedStatus = String(req.query.status || "").trim().toLowerCase();
      const search = String(req.query.q || "").trim().toLowerCase();
      const rawRows = rowsOf(await db.execute(sql`
        select
          c.id, c.name, c.tier::text as tier, c.status::text as status,
          c.game_week as "gameWeek", c.visibility, c.prize_type as "prizeType",
          c.prize_key as "prizeKey", c.created_by_user_id as "createdByUserId",
          coalesce(creator.manager_team_name, creator.name, creator.email, 'Fantasy Arena') as "creatorName",
          coalesce(c.entry_fee, 0)::float as "entryFee",
          coalesce(c.max_entries, 0)::integer as "maxEntries",
          coalesce(c.platform_fee_rate, 0)::float as "platformFeeRate",
          coalesce(c.platform_fee_total, 0)::float as "platformFees",
          coalesce(c.prize_pool_total, 0)::float as "prizePool",
          coalesce(c.refund_total, 0)::float as "refundTotal",
          coalesce(c.refunded_entry_count, 0)::integer as "refundedEntryCount",
          c.start_date as "startsAt", c.end_date as "settlesAt", c.created_at as "createdAt",
          coalesce(entry_totals.entries, 0)::integer as "entryCount",
          coalesce(entry_totals.managers, 0)::integer as "uniqueManagers",
          coalesce(entry_totals.gross, 0)::float as "grossEntryAmount",
          coalesce(entry_totals.payouts, 0)::float as "cashPayouts",
          coalesce(entry_totals.awarded_cards, 0)::integer as "awardedCards"
        from app.competitions c
        left join app.users creator on creator.id = c.created_by_user_id
        left join lateral (
          select count(*) as entries, count(distinct ce.user_id) as managers,
            sum(coalesce(ce.entry_fee_paid, 0)) as gross,
            sum(coalesce(ce.prize_amount, 0)) as payouts,
            count(ce.prize_card_id) as awarded_cards
          from app.competition_entries ce
          where ce.competition_id = c.id
        ) entry_totals on true
        where c.name not like '[TEST]%'
        order by c.game_week desc, c.created_at desc nulls last, c.id desc
      `));

      const sharedLadderEntries = new Map<string, number>();
      for (const row of rawRows) {
        const prizeKey = String(row.prizeKey || "").toLowerCase();
        const prizeType = String(row.prizeType || "goods").toLowerCase();
        const officialLadder = !row.createdByUserId && Number(row.entryFee || 0) > 0 && prizeType !== "cash_pool" && (!prizeKey || prizeKey === "ladder");
        if (!officialLadder) continue;
        const key = `${Number(row.gameWeek || 0)}:${String(row.tier || "common").toLowerCase()}`;
        sharedLadderEntries.set(key, (sharedLadderEntries.get(key) || 0) + Number(row.entryCount || 0));
      }

      const tournaments = rawRows.map((row) => {
        const entryCount = Number(row.entryCount || 0);
        const entryFee = toMoney(row.entryFee || 0);
        const grossEntryAmount = toMoney(row.grossEntryAmount || 0);
        const expectedEntryAmount = toMoney(entryCount * entryFee);
        const refundTotal = toMoney(row.refundTotal || 0);
        const prizePool = toMoney(row.prizePool || 0);
        const cashPayouts = toMoney(row.cashPayouts || 0);
        const prizeKey = String(row.prizeKey || "").toLowerCase();
        const category = prizeKey === "user-cash" || String(row.prizeType || "").toLowerCase() === "cash_pool"
          ? "user-cash"
          : prizeKey.startsWith("free-") || entryFee === 0
            ? "free-cup"
            : "prize-vault";
        const status = String(row.status || "").toLowerCase();
        const ladderKey = `${Number(row.gameWeek || 0)}:${String(row.tier || "common").toLowerCase()}`;
        const sharedEntryCount = category === "prize-vault" ? Number(sharedLadderEntries.get(ladderKey) || entryCount) : entryCount;
        const ladderState = category === "prize-vault" ? getActivePrizeForEntries(row.tier, sharedEntryCount) : null;
        const activeLadderPrize = ladderState?.activePrize || null;
        const underMinimumCashFallback = category === "prize-vault" && sharedEntryCount > 0 && !activeLadderPrize;
        const projectedWinnerCashFallback = underMinimumCashFallback ? toMoney((grossEntryAmount - refundTotal) * 0.8) : 0;
        const projectedPlatformRevenue = status === "completed"
          ? 0
          : underMinimumCashFallback
            ? toMoney((grossEntryAmount - refundTotal) * 0.2)
            : category === "user-cash"
              ? toMoney((grossEntryAmount - refundTotal) * Number(row.platformFeeRate || 0))
              : category === "prize-vault" && activeLadderPrize
                ? toMoney(Math.max(0, (grossEntryAmount - refundTotal) - Number(activeLadderPrize.value || 0)))
                : 0;
        const projectedPrizeReserve = status === "completed"
          ? toMoney(Math.max(prizePool - cashPayouts, 0))
          : underMinimumCashFallback
            ? projectedWinnerCashFallback
            : category === "user-cash"
              ? toMoney((grossEntryAmount - refundTotal) * (1 - Number(row.platformFeeRate || 0)))
              : category === "prize-vault" && activeLadderPrize
                ? toMoney(activeLadderPrize.value || 0)
                : 0;
        return {
          ...row,
          id: Number(row.id || 0),
          gameWeek: Number(row.gameWeek || 0),
          entryCount,
          uniqueManagers: Number(row.uniqueManagers || 0),
          entryFee,
          grossEntryAmount,
          expectedEntryAmount,
          entryAmountDifference: toMoney(expectedEntryAmount - grossEntryAmount),
          platformFeeRate: Number(row.platformFeeRate || 0),
          platformFees: toMoney(row.platformFees || 0),
          refundTotal,
          refundedEntryCount: Number(row.refundedEntryCount || 0),
          netCollected: toMoney(grossEntryAmount - refundTotal),
          prizePool,
          cashPayouts,
          outstandingPrizePool: toMoney(Math.max(prizePool - cashPayouts, 0)),
          awardedCards: Number(row.awardedCards || 0),
          sharedEntryCount,
          activePrizeTitle: activeLadderPrize?.title || null,
          activePrizeValue: toMoney(activeLadderPrize?.value || 0),
          underMinimumCashFallback,
          projectedWinnerCashFallback,
          projectedPlatformRevenue,
          projectedPrizeReserve,
          category,
        };
      }).filter((row) => (!requestedGameWeek || row.gameWeek === requestedGameWeek)
        && (!requestedTier || String(row.tier || "").toLowerCase() === requestedTier)
        && (!requestedStatus || String(row.status || "").toLowerCase() === requestedStatus)
        && (!search || `${row.name} ${row.creatorName} ${row.tier} ${row.category} ${row.id}`.toLowerCase().includes(search)));

      const summary = tournaments.reduce((totals, row) => ({
        tournaments: totals.tournaments + 1,
        entries: totals.entries + row.entryCount,
        paidEntries: totals.paidEntries + (row.entryFee > 0 ? row.entryCount : 0),
        freeEntries: totals.freeEntries + (row.entryFee === 0 ? row.entryCount : 0),
        grossEntryAmount: toMoney(totals.grossEntryAmount + row.grossEntryAmount),
        refunds: toMoney(totals.refunds + row.refundTotal),
        netCollected: toMoney(totals.netCollected + row.netCollected),
        platformFees: toMoney(totals.platformFees + row.platformFees),
        prizePools: toMoney(totals.prizePools + row.prizePool),
        cashPayouts: toMoney(totals.cashPayouts + row.cashPayouts),
        outstandingPrizePools: toMoney(totals.outstandingPrizePools + row.outstandingPrizePool),
        projectedPrizeReserves: toMoney(totals.projectedPrizeReserves + row.projectedPrizeReserve),
        projectedPlatformRevenue: toMoney(totals.projectedPlatformRevenue + row.projectedPlatformRevenue),
        underMinimumFallbackTournaments: totals.underMinimumFallbackTournaments + (row.underMinimumCashFallback ? 1 : 0),
        reconciliationDifferences: totals.reconciliationDifferences + (row.entryAmountDifference !== 0 ? 1 : 0),
      }), {
        tournaments: 0, entries: 0, paidEntries: 0, freeEntries: 0, grossEntryAmount: 0,
        refunds: 0, netCollected: 0, platformFees: 0, prizePools: 0, cashPayouts: 0,
        outstandingPrizePools: 0, projectedPrizeReserves: 0, projectedPlatformRevenue: 0, underMinimumFallbackTournaments: 0, reconciliationDifferences: 0,
      });

      const bankRow = rowsOf(await db.execute(sql`
        select
          (select coalesce(sum(gross_amount), 0)::float from app.deposit_verifications where status = 'approved') as "approvedDepositsGross",
          (select coalesce(sum(fee_amount), 0)::float from app.deposit_verifications where status = 'approved') as "depositFees",
          (select coalesce(sum(net_amount), 0)::float from app.deposit_verifications where status = 'approved') as "walletDepositCredits",
          (select coalesce(sum(net_amount), 0)::float from app.withdrawal_requests where status::text = 'paid') as "paidWithdrawalsNet",
          (select coalesce(sum(amount), 0)::float from app.withdrawal_requests where status::text in ('pending', 'approved', 'failed')) as "pendingWithdrawalHolds",
          (select coalesce(sum(balance), 0)::float from app.wallets) as "walletAvailableLiability",
          (select coalesce(sum(locked_balance), 0)::float from app.wallets) as "walletLockedLiability",
          (select coalesce(sum(case when status::text = 'completed' and (source_type = 'marketplace_sale' or type::text in ('marketplace_sale', 'sale')) then greatest(coalesce(fee_amount, 0), 0) else 0 end), 0)::float from app.transactions) as "marketplaceFees"
      `))[0] || {};
      const approvedDepositsGross = toMoney(bankRow.approvedDepositsGross);
      const paidWithdrawalsNet = toMoney(bankRow.paidWithdrawalsNet);
      const expectedBankCash = toMoney(approvedDepositsGross - paidWithdrawalsNet);
      const walletAvailableLiability = toMoney(bankRow.walletAvailableLiability);
      const walletLockedLiability = toMoney(bankRow.walletLockedLiability);
      const walletLiability = toMoney(walletAvailableLiability + walletLockedLiability);
      const tournamentPrizeReserve = toMoney(summary.projectedPrizeReserves || 0);
      const minimumRequiredBankReserve = toMoney(walletLiability + tournamentPrizeReserve);
      const bankReconciliation = {
        approvedDepositsGross,
        walletDepositCredits: toMoney(bankRow.walletDepositCredits),
        depositFees: toMoney(bankRow.depositFees),
        paidWithdrawalsNet,
        pendingWithdrawalHolds: toMoney(bankRow.pendingWithdrawalHolds),
        expectedBankCash,
        walletAvailableLiability,
        walletLockedLiability,
        walletLiability,
        tournamentPrizeReserve,
        minimumRequiredBankReserve,
        reserveHeadroom: toMoney(expectedBankCash - minimumRequiredBankReserve),
        recordedPlatformRevenue: toMoney(Number(bankRow.depositFees || 0) + Number(bankRow.marketplaceFees || 0) + Number(summary.platformFees || 0)),
        projectedTournamentPlatformRevenue: toMoney(summary.projectedPlatformRevenue || 0),
        marketplaceFees: toMoney(bankRow.marketplaceFees),
        note: "Expected bank cash = approved external deposits minus withdrawals marked paid. It excludes bank charges, manual off-platform transfers and physical-prize purchases not recorded in Fantasy Arena.",
      };

      return res.json({ updatedAt: new Date().toISOString(), summary, bankReconciliation, tournaments, source: "Fantasy Arena competition entries, verified external deposits, withdrawals and wallet records" });
    } catch (error: any) {
      console.error("Failed to fetch admin tournament financials:", error);
      return res.status(500).json({ message: error?.message || "Failed to fetch tournament financials" });
    }
  });

  app.get("/api/admin/traffic", requireAuth, isAdmin, async (req: any, res) => {
    try {
      // TRAFFIC_REAL_SESSIONS_V1: client.route_view audit logs record route
      // rerenders, not human visits or online users. Use browser page-view
      // sessions instead; exclude the owner and configured administrators.
      const viewerId=String(req.authUserId||req.user?.claims?.sub||req.user?.id||'');
      const adminIds=String(process.env.ADMIN_USER_IDS||'').split(',').map(v=>v.trim()).filter(Boolean);
      const adminEmails=String(process.env.ADMIN_EMAILS||'lbcplaya@gmail.com').split(',').map(v=>v.trim().toLowerCase()).filter(Boolean);
      const publicActivity=sql.join([
        sql`p.event='page_view'`,
        sql`(p.user_id is null or p.user_id <> ${viewerId})`,
        ...adminIds.map(id=>sql`(p.user_id is null or p.user_id <> ${id})`),
        ...adminEmails.map(email=>sql`lower(coalesce(u.email,'')) <> ${email}`),
      ],sql` and `);
      const counts=rowsOf(await db.execute(sql`
        select
          count(distinct p.session_id) filter(where p.created_at >= now()-interval '1 minute')::int as "requestsLastMinute",
          count(distinct p.session_id) filter(where p.created_at >= now()-interval '5 minutes')::int as "requestsLast5Minutes",
          count(distinct p.session_id) filter(where p.created_at >= now()-interval '1 hour')::int as "requestsLastHour",
          count(*) filter(where p.created_at >= now()-interval '1 hour')::int as "pageViewsLastHour",
          count(distinct p.visitor_id) filter(where p.created_at >= now()-interval '1 hour')::int as "browserVisitorsLastHour",
          count(distinct p.user_id) filter(where p.created_at >= now()-interval '10 minutes')::int as "onlineUsersLast10Minutes"
        from app.page_activity p left join app.users u on u.id=p.user_id
        where ${publicActivity}
      `))[0]||{};
      const activeUsers=rowsOf(await db.execute(sql`
        select p.user_id as "userId",
          extract(epoch from (now()-max(p.created_at)))::int as "lastSeenSecondsAgo"
        from app.page_activity p left join app.users u on u.id=p.user_id
        where ${publicActivity} and p.user_id is not null
          and p.created_at >= now()-interval '10 minutes'
        group by p.user_id order by max(p.created_at) desc limit 50
      `));
      const topRoutes=rowsOf(await db.execute(sql`
        select p.path as route,count(*)::int as count,
          count(distinct p.session_id)::int as sessions,
          0::float as "errorRate",0::float as "avgDurationMs"
        from app.page_activity p left join app.users u on u.id=p.user_id
        where ${publicActivity} and p.created_at >= now()-interval '1 hour'
        group by p.path order by count(*) desc limit 12
      `));
      return res.json({
        requestsLastMinute:Number(counts.requestsLastMinute||0),
        requestsLast5Minutes:Number(counts.requestsLast5Minutes||0),
        requestsLastHour:Number(counts.requestsLastHour||0),
        pageViewsLastHour:Number(counts.pageViewsLastHour||0),
        browserVisitorsLastHour:Number(counts.browserVisitorsLastHour||0),
        onlineUsersLast10Minutes:Number(counts.onlineUsersLast10Minutes||0),
        activeUsers,topRoutes,
        countMeaning:"Recorded page-view sessions and distinct browsers, excluding admin accounts; not HTTP requests or guaranteed human visitors.",
      });
    } catch (error: any) {
      console.error("Failed to fetch admin traffic:", error);
      return res.status(500).json({ message: "Failed to fetch traffic" });
    }
  });

  async function fetchUsers(q = "", limit = 50, offset = 0) {
    const pattern = q ? `%${q}%` : "%%";
    const result = await db.execute(sql`
      select
        u.id, u.email, coalesce(u.name, concat_ws(' ', u.first_name, u.last_name), u.manager_team_name, u.email, u.id) as name,
        u.manager_team_name as "managerTeamName", u.is_banned as "isBanned", u.created_at as "createdAt",
        coalesce(c.cards_count, 0)::int as "cardsCount",
        coalesce(l.listings_count, 0)::int as "listingsCount",
        coalesce(p.purchases_count, 0)::int as "purchasesCount",
        coalesce(w.balance, 0)::float as balance,
        coalesce(last_seen.last_seen, u.updated_at, u.created_at) as "lastSeenAt"
      from app.users u
      left join (select owner_id, count(*) as cards_count from app.player_cards where owner_id is not null group by owner_id) c on c.owner_id = u.id
      left join (select owner_id, count(*) as listings_count from app.player_cards where owner_id is not null and for_sale = true group by owner_id) l on l.owner_id = u.id
      left join (select user_id, count(*) as purchases_count from app.transactions where type::text in ('marketplace_buy','purchase') or source_type ilike '%marketplace%' group by user_id) p on p.user_id = u.id
      left join app.wallets w on w.user_id = u.id
      left join (select user_id, max(created_at) as last_seen from app.audit_logs where user_id is not null group by user_id) last_seen on last_seen.user_id = u.id
      where (${q} = '' or u.id ilike ${pattern} or coalesce(u.email,'') ilike ${pattern} or coalesce(u.name,'') ilike ${pattern} or coalesce(u.manager_team_name,'') ilike ${pattern})
      order by u.created_at desc nulls last
      limit ${limit} offset ${offset}
    `);
    const total = rowsOf(await db.execute(sql`select count(*)::int as total from app.users u where (${q} = '' or u.id ilike ${pattern} or coalesce(u.email,'') ilike ${pattern} or coalesce(u.name,'') ilike ${pattern} or coalesce(u.manager_team_name,'') ilike ${pattern})`))[0]?.total || 0;
    return { users: rowsOf(result), total: Number(total || 0) };
  }

  app.get("/api/admin/users", requireAuth, isAdmin, async (req: any, res) => {
    try {
      const page = Math.max(1, Number(req.query.page || 1));
      const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
      return res.json(await fetchUsers("", limit, (page - 1) * limit));
    } catch (error: any) {
      console.error("Failed to fetch admin users:", error);
      return res.status(500).json({ message: error?.message || "Failed to fetch users" });
    }
  });

  app.get("/api/admin/users/search", requireAuth, isAdmin, async (req: any, res) => {
    try {
      return res.json(await fetchUsers(String(req.query.q || "").trim(), 50, 0));
    } catch (error: any) {
      console.error("Failed to search admin users:", error);
      return res.status(500).json({ message: error?.message || "Failed to search users" });
    }
  });

  app.get("/api/admin/users/:id/details", requireAuth, isAdmin, async (req: any, res) => {
    try {
      const userId = String(req.params.id || "");
      const user = rowsOf(await db.execute(sql`select * from app.users where id=${userId} limit 1`))[0] || null;
      const cards = rowsOf(await db.execute(sql`select pc.*, p.name as "playerName", p.team, p.position::text as position from app.player_cards pc left join app.players p on p.id = pc.player_id where pc.owner_id=${userId} order by pc.id desc limit 100`));
      const recentTransactions = rowsOf(await db.execute(sql`select * from app.transactions where user_id=${userId} order by created_at desc nulls last limit 100`));
      const logs = rowsOf(await db.execute(sql`select * from app.audit_logs where user_id=${userId} order by created_at desc nulls last limit 100`));
      const wallet = rowsOf(await db.execute(sql`select * from app.wallets where user_id=${userId} limit 1`))[0] || null;
      return res.json({ user, cards, recentTransactions, logs, wallet });
    } catch (error: any) {
      console.error("Failed to fetch user details:", error);
      return res.status(500).json({ message: error?.message || "Failed to fetch user details" });
    }
  });

  app.get("/api/admin/logs", requireAuth, isAdmin, async (req: any, res) => {
    try {
      const limit = Math.min(250, Math.max(1, Number(req.query.limit || 100)));
      const result = await db.execute(sql`select id, user_id as "userId", action, meta, created_at as "createdAt" from app.audit_logs order by created_at desc nulls last, id desc limit ${limit}`);
      const total = rowsOf(await db.execute(sql`select count(*)::int as total from app.audit_logs`))[0]?.total || 0;
      return res.json({ logs: rowsOf(result), total: Number(total || 0) });
    } catch (error: any) {
      console.error("Failed to fetch admin logs:", error);
      return res.status(500).json({ message: error?.message || "Failed to fetch logs" });
    }
  });

  app.get("/api/admin/withdrawals", requireAuth, isAdmin, async (_req: any, res) => {
    try {
      const result = await db.execute(sql`select wr.*, u.email, coalesce(u.name, u.manager_team_name) as "userName" from app.withdrawal_requests wr left join app.users u on u.id = wr.user_id order by wr.created_at desc nulls last limit 100`);
      return res.json(rowsOf(result));
    } catch (error: any) {
      console.error("Failed to fetch withdrawals:", error);
      return res.status(500).json({ message: error?.message || "Failed to fetch withdrawals" });
    }
  });

  app.get("/api/admin/transactions", requireAuth, isAdmin, async (req: any, res) => {
    try {
      const page = Math.max(1, Number(req.query.page || 1));
      const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
      const offset = (page - 1) * limit;
      const userId = String(req.query.userId || "").trim();
      const type = String(req.query.type || "").trim();
      const q = String(req.query.q || "").trim();
      const userPattern = userId ? `%${userId}%` : "%%";
      const searchPattern = q ? `%${q}%` : "%%";
      const rowsResult = await db.execute(sql`
        select t.id, t.user_id as "userId", u.email as "userEmail", coalesce(u.name, u.manager_team_name, u.email) as "userName", t.type::text as type,
          coalesce(t.amount, 0)::float as amount, coalesce(t.gross_amount, 0)::float as "grossAmount", coalesce(t.fee_amount, 0)::float as "feeAmount", coalesce(t.net_amount, 0)::float as "netAmount",
          coalesce(t.source_type, '') as "sourceType", coalesce(t.status, 'completed') as status, coalesce(t.description, '') as description, coalesce(t.payment_method, '') as "paymentMethod", coalesce(t.external_transaction_id, '') as "externalTransactionId", t.created_at as "createdAt"
        from app.transactions t left join app.users u on u.id = t.user_id
        where (${userId} = '' or t.user_id ilike ${userPattern} or coalesce(u.email, '') ilike ${userPattern})
          and (${type} = '' or t.type::text = ${type} or coalesce(t.source_type, '') = ${type})
          and (${q} = '' or coalesce(t.description, '') ilike ${searchPattern} or coalesce(t.source_type, '') ilike ${searchPattern} or coalesce(t.external_transaction_id, '') ilike ${searchPattern})
        order by t.created_at desc nulls last, t.id desc limit ${limit} offset ${offset}
      `);
      const totalResult = await db.execute(sql`select count(*)::int as total from app.transactions t left join app.users u on u.id = t.user_id where (${userId} = '' or t.user_id ilike ${userPattern} or coalesce(u.email, '') ilike ${userPattern}) and (${type} = '' or t.type::text = ${type} or coalesce(t.source_type, '') = ${type}) and (${q} = '' or coalesce(t.description, '') ilike ${searchPattern} or coalesce(t.source_type, '') ilike ${searchPattern} or coalesce(t.external_transaction_id, '') ilike ${searchPattern})`);
      const analyticsResult = await db.execute(sql`select coalesce(sum(case when coalesce(amount,0)>0 then amount else 0 end),0)::float as "creditTotal", coalesce(sum(case when coalesce(amount,0)<0 then amount else 0 end),0)::float as "debitTotal", coalesce(sum(coalesce(amount,0)),0)::float as "netTotal" from app.transactions`);
      const breakdownResult = await db.execute(sql`select type::text as type, count(*)::int as count, coalesce(sum(coalesce(amount,0)),0)::float as amount from app.transactions group by type::text`);
      const typeBreakdown: Record<string, { count: number; amount: number }> = {};
      for (const row of rowsOf(breakdownResult)) typeBreakdown[String(row.type || "unknown")] = { count: Number(row.count || 0), amount: toMoney(row.amount || 0) };
      const analyticsRow = rowsOf(analyticsResult)[0] || {};
      const total = Number(rowsOf(totalResult)[0]?.total || 0);
      return res.json({ transactions: rowsOf(rowsResult), page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)), analytics: { creditTotal: toMoney(analyticsRow.creditTotal || 0), debitTotal: toMoney(analyticsRow.debitTotal || 0), netTotal: toMoney(analyticsRow.netTotal || 0), typeBreakdown }, filters: { userId, type, q } });
    } catch (error: any) {
      console.error("Failed to fetch admin transactions:", error);
      return res.status(500).json({ message: error?.message || "Failed to fetch admin transactions" });
    }
  });

  app.get("/api/admin/revenue", requireAuth, isAdmin, async (_req: any, res) => {
    try {
      const buildWindow = async (label: string, sinceSql: any) => {
        const txResult = await db.execute(sql`
          select
            coalesce(sum(case when source_type = 'marketplace_sale' then fee_amount else 0 end), 0)::float as marketplace_recorded,
            coalesce(sum(case when source_type = 'marketplace_sale' or type::text in ('marketplace_sale','sale') then abs(coalesce(gross_amount, amount, 0)) else 0 end), 0)::float as marketplace_volume,
            coalesce(sum(case when source_type in ('user_tournament_entry','competition_entry') or type::text = 'entry_fee' then fee_amount else 0 end), 0)::float as tournaments,
            coalesce(sum(case when source_type = 'deposit' or type::text = 'deposit' then fee_amount else 0 end), 0)::float as deposits,
            coalesce(sum(case when source_type ilike '%withdraw%' or type::text = 'withdrawal' then fee_amount else 0 end), 0)::float as withdrawals
          from app.transactions where ${sinceSql}
        `);
        const tournamentResult = await db.execute(sql`select coalesce(sum(coalesce(platform_fee_total, 0)), 0)::float as tournament_platform_fees from app.competitions where ${sinceSql}`);
        const row = rowsOf(txResult)[0] || {};
        const marketplaceVolume = toMoney(row.marketplace_volume || 0);
        const marketplace = toMoney(row.marketplace_recorded || 0);
        const tournaments = toMoney(Math.max(Number(row.tournaments || 0), Number(rowsOf(tournamentResult)[0]?.tournament_platform_fees || 0)));
        const deposits = toMoney(row.deposits || 0);
        const withdrawals = toMoney(row.withdrawals || 0);
        return { label, marketplace, marketplaceVolume, tournaments, deposits, withdrawals, total: toMoney(marketplace + tournaments + deposits + withdrawals) };
      };
      const [today, week, month, lifetime] = await Promise.all([
        buildWindow("Today", sql`created_at >= date_trunc('day', now())`),
        buildWindow("This Week", sql`created_at >= now() - interval '7 days'`),
        buildWindow("This Month", sql`created_at >= date_trunc('month', now())`),
        buildWindow("Lifetime", sql`true`),
      ]);
      return res.json({ feeRates: { tournaments: 0.1, marketplace: 0.08, withdrawals: 0, depositsUnder200: 0.02 }, windows: { today, week, month, lifetime } });
    } catch (error: any) {
      console.error("Failed to fetch admin revenue:", error);
      return res.status(500).json({ message: error?.message || "Failed to fetch admin revenue" });
    }
  });

  app.get("/api/admin/backoffice", requireAuth, isAdmin, async (_req: any, res) => {
    try {
      const row = rowsOf(await db.execute(sql`
        select
          (select count(*)::int from app.users) as "totalUsers",
          (select count(distinct user_id)::int from app.audit_logs where created_at >= now() - interval '30 days' and user_id is not null) as "activeUsers",
          (select count(*)::int from app.player_cards) as "totalCardsMinted",
          (select count(*)::int from app.player_cards where for_sale = true) as "listedCards",
          (select count(*)::int from app.transactions where source_type = 'marketplace_sale' or type::text in ('sale','marketplace_sale')) as "soldCards",
          (select count(*)::int from app.auctions where status::text = 'live') as "auctionsLive",
          (select count(*)::int from app.competitions where status::text in ('open','active','upcoming')) as "competitionsLive",
          (select count(*)::int from app.competition_entries) as "tournamentEntries",
          (select coalesce(sum(entry_fee_paid),0)::float from app.competition_entries) as "tournamentEntryAmount",
          (select coalesce(sum(platform_fee_total),0)::float from app.competitions) as "tournamentPlatformFees",
          (select coalesce(sum(prize_pool_total),0)::float from app.competitions) as "tournamentPrizePools",
          (select coalesce(sum(balance),0)::float from app.wallets) as "walletBalances",
          (select coalesce(sum(abs(coalesce(gross_amount, amount, 0))),0)::float from app.transactions where source_type='marketplace_sale' or type::text in ('sale','marketplace_sale')) as "grossMarketplaceVolume",
          (select coalesce(sum(coalesce(fee_amount,0)),0)::float from app.transactions where source_type='marketplace_sale' or type::text in ('sale','marketplace_sale')) as "platformFees",
          (select coalesce(sum(coalesce(fee_amount,0)),0)::float from app.transactions where source_type in ('user_tournament_entry','competition_entry') or type::text = 'entry_fee') as "tournamentFees",
          (select count(*)::int from app.withdrawal_requests where status::text = 'pending') as "withdrawalsPending"
      `))[0] || {};
      return res.json({ overview: {
        totalUsers: Number(row.totalUsers || 0), activeUsers: Number(row.activeUsers || 0), totalCardsMinted: Number(row.totalCardsMinted || 0),
        listedCards: Number(row.listedCards || 0), soldCards: Number(row.soldCards || 0), auctionsLive: Number(row.auctionsLive || 0),
        competitionsLive: Number(row.competitionsLive || 0), walletBalances: toMoney(row.walletBalances || 0),
        tournamentEntries: Number(row.tournamentEntries || 0), tournamentEntryAmount: toMoney(row.tournamentEntryAmount || 0),
        tournamentPlatformFees: toMoney(row.tournamentPlatformFees || 0), tournamentPrizePools: toMoney(row.tournamentPrizePools || 0),
        grossMarketplaceVolume: toMoney(row.grossMarketplaceVolume || 0), platformFees: toMoney(row.platformFees || 0),
        tournamentFees: toMoney(row.tournamentFees || 0), withdrawalsPending: Number(row.withdrawalsPending || 0)
      } });
    } catch (error: any) {
      console.error("Failed to fetch admin backoffice:", error);
      return res.status(500).json({ message: error?.message || "Failed to fetch admin backoffice" });
    }
  });

  app.get("/api/admin/risk/flags", requireAuth, isAdmin, async (_req: any, res) => {
    try {
      const result = await db.execute(sql`select id, user_id as "userId", action, meta, created_at as "createdAt" from app.audit_logs where action like 'risk.%' order by created_at desc nulls last limit 250`);
      return res.json(rowsOf(result));
    } catch (error: any) {
      console.error("Failed to fetch risk flags:", error);
      return res.status(500).json({ message: "Failed to fetch risk flags" });
    }
  });

  app.get("/api/admin/risk/users", requireAuth, isAdmin, async (_req: any, res) => {
    try {
      const result = await db.execute(sql`
        select user_id as "userId", count(*)::int as "riskScore", array_agg(action) as flags, max(created_at) as "lastSeenAt"
        from app.audit_logs where action like 'risk.%' and user_id is not null group by user_id order by count(*) desc limit 300
      `);
      return res.json(rowsOf(result).map((r) => ({ ...r, riskLevel: Number(r.riskScore || 0) >= 5 ? "high" : Number(r.riskScore || 0) >= 2 ? "medium" : "low", recent: [] })));
    } catch (error: any) {
      console.error("Failed to fetch suspicious users:", error);
      return res.status(500).json({ message: "Failed to fetch suspicious users" });
    }
  });

  app.get("/api/admin/debug/cards", requireAuth, isAdmin, async (_req: any, res) => {
    try {
      const totals = rowsOf(await db.execute(sql`select (select count(*)::int from app.users) as users, (select count(*)::int from app.player_cards) as "playerCards"`))[0] || {};
      const cardsByUser = rowsOf(await db.execute(sql`select owner_id as "userId", count(*)::int as "cardCount" from app.player_cards group by owner_id order by count(*) desc limit 30`));
      const latestCards = rowsOf(await db.execute(sql`select id, owner_id as "ownerId", player_id as "playerId", rarity::text, for_sale as "forSale", price, acquired_at as "acquiredAt" from app.player_cards order by id desc limit 20`));
      const walletRows = rowsOf(await db.execute(sql`select * from app.wallets limit 20`));
      return res.json({ totals: { users: Number(totals.users || 0), playerCards: Number(totals.playerCards || 0) }, cardsByUser, latestCards, wallets: walletRows });
    } catch (error: any) {
      console.error("Failed to load card debug snapshot:", error);
      return res.status(500).json({ message: "Failed to load card debug snapshot" });
    }
  });

  // TEMPORARY_UNIQUE_CARD_VISUAL_TEST_V1
  // Admin-only test grant with an audit-backed revoke endpoint.
  app.post("/api/admin/test-cards/temporary-unique", requireAuth, isAdmin, async (_req: any, res) => {
    try {
      const email = "lbcplaya@gmail.com";
      const result = await db.transaction(async (tx: any) => {
        const user = rowsOf(await tx.execute(sql\`
          select id, email from app.users where lower(coalesce(email,''))=\${email} limit 1
        \`))[0];
        if (!user) throw new Error("Target account was not found");
        const prior = rowsOf(await tx.execute(sql\`
          select pc.id, pc.serial_id as "serialId", p.name as "playerName"
          from app.player_cards pc join app.players p on p.id=pc.player_id
          where pc.owner_id=\${String(user.id)} and pc.serial_id like 'TEMP-UNIQUE-TEST-%'
          order by pc.id desc limit 1
        \`))[0];
        if (prior) return { alreadyGranted: true, cardId: Number(prior.id), serialId: prior.serialId, playerName: prior.playerName };

        const eligibleIds = await currentPremierLeagueMintIds(tx);
        if (!eligibleIds.length) throw new Error("No verified current Premier League players are eligible right now");
        const candidates = rowsOf(await tx.execute(sql\`
          select p.id, p.name, p.team, p.position::text as position,
            coalesce(p.total_points,0)::int as "totalPoints",
            (select count(*)::int from app.player_cards pc where pc.player_id=p.id and pc.rarity::text='unique') as "uniqueSupplyUsed"
          from app.players p
          where p.id = any(\${eligibleIds}::int[])
            and not exists (
              select 1 from app.player_cards owned
              where owned.owner_id=\${String(user.id)} and owned.player_id=p.id and owned.rarity::text='unique'
            )
            and (select count(*) from app.player_cards pc where pc.player_id=p.id and pc.rarity::text='unique') < 10
          order by coalesce(p.total_points,0) desc, p.id asc
          for update of p
          limit 30
        \`));
        if (!candidates.length) throw new Error("No eligible UNIQUE card slot is available for this account");
        const player = candidates[0];
        const serialNumber = Number(player.uniqueSupplyUsed || 0) + 1;
        const serialId = \`TEMP-UNIQUE-TEST-\${Date.now()}\`;
        const inserted = rowsOf(await tx.execute(sql\`
          insert into app.player_cards
            (player_id, owner_id, rarity, serial_id, serial_number, max_supply, level, xp, for_sale, price)
          values (\${Number(player.id)}, \${String(user.id)}, 'unique', \${serialId}, \${serialNumber}, 10, 1, 0, false, 0)
          returning id
        \`))[0];
        if (!inserted?.id) throw new Error("Temporary UNIQUE card insert did not return a card ID");
        await tx.execute(sql\`
          insert into app.audit_logs (user_id, action, meta)
          values (\${String(user.id)}, 'admin.test_card.temporary_granted',
            \${JSON.stringify({ cardId: Number(inserted.id), serialId, rarity: "unique", temporary: true, email })}::jsonb)
        \`);
        return { alreadyGranted: false, cardId: Number(inserted.id), serialId, playerName: player.name, team: player.team, position: player.position };
      });
      return res.status(result.alreadyGranted ? 200 : 201).json({ ok: true, ...result, temporary: true });
    } catch (error: any) {
      console.error("Temporary UNIQUE test-card grant failed:", error);
      return res.status(400).json({ ok: false, message: error?.message || "Temporary card grant failed" });
    }
  });

  app.delete("/api/admin/test-cards/temporary-unique/:cardId", requireAuth, isAdmin, async (req: any, res) => {
    try {
      const cardId = Number(req.params.cardId);
      if (!Number.isSafeInteger(cardId) || cardId <= 0) return res.status(400).json({ ok: false, message: "Invalid card ID" });
      const result = await db.transaction(async (tx: any) => {
        const card = rowsOf(await tx.execute(sql\`
          select id, owner_id as "ownerId", serial_id as "serialId"
          from app.player_cards where id=\${cardId} for update
        \`))[0];
        if (!card || !String(card.serialId || "").startsWith("TEMP-UNIQUE-TEST-")) {
          throw new Error("Card is not a marked temporary UNIQUE test card");
        }
        const grant = rowsOf(await tx.execute(sql\`
          select id from app.audit_logs
          where user_id=\${String(card.ownerId)}
            and action='admin.test_card.temporary_granted'
            and meta->>'cardId'=\${String(cardId)}
            and meta->>'temporary'='true'
          limit 1
        \`))[0];
        if (!grant) throw new Error("Temporary grant audit record not found; card was not changed");
        await tx.execute(sql\`delete from app.player_cards where id=\${cardId} and owner_id=\${String(card.ownerId)}\`);
        await tx.execute(sql\`
          insert into app.audit_logs (user_id, action, meta)
          values (\${String(card.ownerId)}, 'admin.test_card.temporary_revoked',
            \${JSON.stringify({ cardId, serialId: card.serialId, temporary: true })}::jsonb)
        \`);
        return { cardId, removed: true };
      });
      return res.json({ ok: true, ...result });
    } catch (error: any) {
      console.error("Temporary UNIQUE test-card revoke failed:", error);
      return res.status(400).json({ ok: false, message: error?.message || "Temporary card removal failed" });
    }
  });

}
