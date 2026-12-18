import { assertRaritiesEnabledInTransaction } from "../services/rarityAvailability.js";
import { assertCommonEntryPolicy } from "../services/commonEntryPolicy.js";
import { assertCommonCardsRemovable, lockCommonCollection } from "../services/commonCollectionPolicy.js";
import {currentPremierLeagueMintIds} from "../services/currentPremierLeagueMintPool.js";
import type { Express } from "express";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "../db.js";
import { storage } from "../storage.js";
import { drawFreeCupFirstPrize, resolveFreeCupClaimRarity } from "../services/freeCupPrizes.js";
import { CARD_SUPPLY_CAP_BY_RARITY } from "../../shared/card-economy.js";
import { awardedPrizeCardId } from "../services/prizeCardIdentity.js";
import { fplApi } from "../services/fplApi.js";
import { buildFplPlayerIndex } from "../services/fplPlayerIdentity.js";
import { loadApiFootballPlayerDirectory, resolveApiFootballPlayer } from "../services/apiFootballPlayerDirectory.js";
import { loadApiFootballGameweekScoringContext } from "../services/apiFootballScoringBridge.js";
import { ScoreUpdateService } from "../services/scoreUpdater.js";
import { runApiFootballSync } from "../services/apiFootballSync.js";
import { gameweekSettlementReadiness } from "../services/gameweekSettlementReady.js";
import { buildGameweekFixtureStatus } from "../services/gameweekPlayerFixtures.js";
import { loadVerifiedFinalFixtureEvidence, loadVerifiedFinalFixtureIds } from "../services/verifiedMatchFinish.js";
import { rankCompetitionEntries } from "../services/tournamentRules.js";
import { getActivePrizeForEntries } from "../services/prizeEngine.js";
import { createNotificationOnce, ensureNotificationsSchema } from "../services/notifications.js";
import { notifyGw10EntrantsSettlementIfSettled } from "../services/gameweekBreakNotice.js";
import { openNextGameweekIfComplete } from "../services/gameweekRollover.js";
import { TOURNAMENT_REQUIRED_POSITIONS, TOURNAMENT_UTILITY_POSITIONS, validateTournamentRarityLineup } from "../../shared/game-rules.js";
import {
  getWalletPostingIntegrityReport,
  postWalletAmountExactlyOnce,
  tournamentPayoutPostingKey,
} from "../services/walletPosting.js";

interface RegisterEconomyIntegrityRoutesDeps {
  requireAuth: any;
}

const DEFAULT_ADMIN_EMAIL = "lbcplaya@gmail.com";
const PREMIER_LEAGUE_KEYS = new Set(["premierleague", "englishpremierleague", "epl"]);
let cardLockGuardPromise: Promise<void> | null = null;
let prizeAwardSchemaPromise: Promise<void> | null = null;
const COMMON_COLLECTION_CAP = 10;

function rowsOf(result: any): any[] {
  return Array.isArray(result?.rows) ? result.rows : [];
}

function toMoney(amount: unknown): number {
  const value = Number(amount);
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function asObject(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}

function normalizeLeague(value: unknown): string {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function isPremierLeague(value: unknown): boolean {
  return PREMIER_LEAGUE_KEYS.has(normalizeLeague(value));
}

function isOfficialPrizeVaultCompetition(competition: any): boolean {
  return String(competition?.visibility || "public").toLowerCase() === "public"
    && !competition?.createdByUserId
    && String(competition?.prizeKey || "").toLowerCase() === "ladder"
    && String(competition?.prizeType || "goods").toLowerCase() === "goods";
}

async function resolveEntryDeadline(gameWeek: number, fallbackStart: unknown): Promise<Date> {
  const [bootstrap, fixtures] = await Promise.all([fplApi.bootstrap(), fplApi.fixturesLive()]);
  const event = (Array.isArray(bootstrap?.events) ? bootstrap.events : []).find((row: any) => Number(row?.id) === Number(gameWeek));
  // Use the same first-match kickoff cutoff displayed by GET /api/competitions.
  const firstKickoff = (Array.isArray(fixtures) ? fixtures : [])
    .filter((fixture: any) => Number(fixture?.event) === Number(gameWeek) && fixture?.kickoff_time)
    .map((fixture: any) => new Date(String(fixture.kickoff_time)))
    .filter((date: Date) => Number.isFinite(date.getTime()))
    .sort((a: Date, b: Date) => a.getTime() - b.getTime())[0];
  if (firstKickoff) return firstKickoff;
  // If the fixture feed is unavailable, use the earlier FPL deadline as a safe fallback.
  const eventDeadline = event?.deadline_time ? new Date(String(event.deadline_time)) : null;
  if (eventDeadline && Number.isFinite(eventDeadline.getTime())) return eventDeadline;
  const fallback = new Date(String(fallbackStart || ""));
  if (Number.isFinite(fallback.getTime())) return fallback;
  throw new Error("Unable to verify the Premier League entry deadline");
}

async function ensureCardLockGuard(): Promise<void> {
  if (!cardLockGuardPromise) {
    cardLockGuardPromise = (async () => {
      await db.execute(sql`
        create or replace function app.prevent_locked_card_transfer()
        returns trigger
        language plpgsql
        as $$
        begin
          if exists (
            select 1
            from app.card_locks cl
            where cl.card_id = old.id
              and (cl.expires_at is null or cl.expires_at > now())
          ) and (
            new.owner_id is distinct from old.owner_id
            or (new.for_sale is distinct from old.for_sale and new.for_sale = true)
          ) then
            raise exception 'Card is locked for competition';
          end if;
          return new;
        end;
        $$
      `);
      await db.execute(sql`drop trigger if exists player_cards_lock_guard on app.player_cards`);
      await db.execute(sql`
        create trigger player_cards_lock_guard
        before update of owner_id, for_sale on app.player_cards
        for each row execute function app.prevent_locked_card_transfer()
      `);
    })().catch((error) => {
      cardLockGuardPromise = null;
      throw error;
    });
  }
  await cardLockGuardPromise;
}

async function ensurePrizeAwardSchema(): Promise<void> {
  if (!prizeAwardSchemaPromise) {
    prizeAwardSchemaPromise = (async () => {
      await db.execute(sql`
        create table if not exists app.competition_prize_awards (
          id bigserial primary key,
          competition_id integer not null,
          entry_id integer not null,
          user_id varchar(255) not null,
          game_week integer not null,
          rarity text not null,
          prize_key text not null,
          prize_title text not null,
          prize_value real not null default 0,
          prize_category text,
          status text not null default 'pending_claim',
          metadata jsonb not null default '{}'::jsonb,
          created_at timestamp not null default now(),
          updated_at timestamp not null default now(),
          unique (competition_id, entry_id)
        )
      `);
      await db.execute(sql`create index if not exists competition_prize_awards_user_idx on app.competition_prize_awards (user_id, created_at desc)`);
      await db.execute(sql`create index if not exists competition_prize_awards_status_idx on app.competition_prize_awards (status, created_at desc)`);
    })().catch((error) => {
      prizeAwardSchemaPromise = null;
      throw error;
    });
  }
  await prizeAwardSchemaPromise;
}

async function isAdminUser(userId: string): Promise<boolean> {
  if (!userId) return false;
  const configuredIds = String(process.env.ADMIN_USER_IDS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (configuredIds.includes(userId)) return true;

  const configuredEmails = String(process.env.ADMIN_EMAILS || DEFAULT_ADMIN_EMAIL)
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const user = rowsOf(await db.execute(sql`
    select lower(coalesce(email, '')) as email
    from app.users
    where id = ${userId}
    limit 1
  `))[0];
  return Boolean(user?.email && configuredEmails.includes(String(user.email).toLowerCase()));
}

async function ensureCommonCardChoiceSchema(executor: any = db) {
  await executor.execute(sql`
    create table if not exists app.common_card_reward_choices (
      id bigserial primary key,
      user_id varchar(255) not null references app.users(id),
      competition_entry_id integer not null unique references app.competition_entries(id),
      status text not null default 'pending' check (status in ('pending','replaced','forfeited')),
      replacement_card_id integer references app.player_cards(id),
      replaced_card_id integer references app.player_cards(id),
      created_at timestamptz not null default now(),
      resolved_at timestamptz
    )
  `);
}

async function resolveCommonCardChoice(tx:any,userId:string,choiceId:number,action:string,replaceCardId:number){
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`common-cap:${userId}`}))`);
  await ensureCommonCardChoiceSchema(tx);
  const choice=rowsOf(await tx.execute(sql`
    select x.id,x.status,x.competition_entry_id as "entryId",x.replacement_card_id as "replacementCardId",ce.rank,ce.prize_card_id as "prizeCardId",ce.tiebreak_meta -> 'settlement' -> 'prizeAward' as "settlementAward",c.id as "competitionId"
    from app.common_card_reward_choices x join app.competition_entries ce on ce.id=x.competition_entry_id join app.competitions c on c.id=ce.competition_id
    where x.id=${choiceId} and x.user_id=${userId} for update of x,ce
  `))[0];
  if(!choice)throw new Error("Common card choice not found");
  if(String(choice.status)!=="pending")return {alreadyResolved:true,status:String(choice.status),cardId:Number(choice.replacementCardId||0)||null};
  const issuedCardId = awardedPrizeCardId(choice);
  if (issuedCardId > 0) {
    await tx.execute(sql`update app.common_card_reward_choices set status='replaced',replacement_card_id=${issuedCardId},resolved_at=now() where id=${choiceId} and status='pending'`);
    return {alreadyResolved:true,replayed:true,status:"replaced",cardId:issuedCardId};
  }
  if(action==="keep"){
    await tx.execute(sql`update app.common_card_reward_choices set status='forfeited',resolved_at=now() where id=${choiceId} and status='pending'`);
    await tx.execute(sql`update app.competition_prize_awards set status='declined',updated_at=now()
      where entry_id=${Number(choice.entryId)} and user_id=${userId} and prize_category='card' and status='pending_claim'`);
    return {status:"forfeited",keptExisting:true};
  }
  if(action!=="replace"||!Number.isInteger(replaceCardId)||replaceCardId<=0)throw new Error("Choose an eligible Common card to replace");
  await lockCommonCollection(tx,userId);
  const commonCount=Number(rowsOf(await tx.execute(sql`select count(*)::int as count from app.player_cards where owner_id=${userId} and rarity::text='common'`))[0]?.count||0);
  if(commonCount>COMMON_COLLECTION_CAP)throw new Error("Reduce to 10 Commons in Collection before replacing a won card");
  if(commonCount<COMMON_COLLECTION_CAP)throw new Error("Your collection is below the Common card cap; claim the prize normally");
  const source=rowsOf(await tx.execute(sql`select pc.id,pc.level,pc.xp,p.position::text as position from app.player_cards pc join app.players p on p.id=pc.player_id where pc.id=${replaceCardId} and pc.owner_id=${userId} and pc.rarity::text='common' and pc.for_sale=false for update of pc`))[0];
  if(!source)throw new Error("That Common card cannot be replaced");
  await assertCommonCardsRemovable(tx,userId,[replaceCardId]);
  const mintEligiblePlayerIds=await currentPremierLeagueMintIds(tx);
  const candidate=rowsOf(await tx.execute(sql`
    select p.id as "playerId",p.name as "playerName",p.team as "playerTeam" from app.players p
    where regexp_replace(lower(coalesce(p.league,'')), '[^a-z0-9]+', '', 'g') in ('premierleague','englishpremierleague','epl')
      and p.id=any(${`{${mintEligiblePlayerIds.join(",")}}`}::int[])
      and p.position::text=${String(source.position)}
      and coalesce(p.fpl_id,0)>0 and lower(coalesce(p.status,'')) not in ('departed','superseded','unlinked','archived')
      and not exists(select 1 from app.player_cards owned where owned.owner_id=${userId} and owned.player_id=p.id and owned.rarity::text='common')
      and (select count(*) from app.player_cards supply where supply.player_id=p.id and supply.rarity::text='common')<1000
    order by random() limit 1
  `))[0];
  if(!candidate)throw new Error("No non-duplicate Premier League Common card is currently available");
  const playerId=Number(candidate.playerId);
  await tx.execute(sql`select pg_advisory_xact_lock(99242,${playerId})`);
  await tx.execute(sql`update app.player_cards set owner_id=null,for_sale=false,price=0 where id=${replaceCardId} and owner_id=${userId}`);
  const state=rowsOf(await tx.execute(sql`select count(*)::int as count,coalesce(max(serial_number),0)::int as "maxSerial" from app.player_cards where player_id=${playerId} and rarity::text='common'`))[0];
  if(Number(state?.count||0)>=1000)throw new Error("The selected player supply was exhausted; please try again");
  const nextSerial=Number(state?.maxSerial||0)+1;
  const initials=String(candidate.playerName||"PLAYER").split(/\s+/).filter(Boolean).map((part:string)=>part[0]).join("").toUpperCase().slice(0,3)||"PLY";
  const serialId=`${initials}-C-${playerId}-${String(nextSerial).padStart(4,"0")}`;
  const card=rowsOf(await tx.execute(sql`
    insert into app.player_cards (player_id,owner_id,rarity,serial_id,serial_number,max_supply,level,xp,decisive_score,last_5_scores,for_sale,price,acquired_at)
    values (${playerId},${userId},'common',${serialId},${nextSerial},1000,${Number(source.level||1)},${Number(source.xp||0)},35,'[0,0,0,0,0]'::jsonb,false,0,now()) returning id,rarity::text as rarity
  `))[0];
  const entryId=Number(choice.entryId);
  await tx.execute(sql`update app.competition_entries set prize_card_id=${Number(card.id)} where id=${entryId} and prize_card_id is null`);
  await tx.execute(sql`update app.common_card_reward_choices set status='replaced',replacement_card_id=${Number(card.id)},replaced_card_id=${replaceCardId},resolved_at=now() where id=${choiceId} and status='pending'`);
  await tx.execute(sql`update app.competition_prize_awards set status='claimed',
    metadata=jsonb_set(coalesce(metadata,'{}'::jsonb),'{cardId}',to_jsonb(${Number(card.id)}::integer),true),updated_at=now()
    where entry_id=${entryId} and user_id=${userId} and prize_category='card' and status='pending_claim'`);
  await createNotificationOnce(tx,{userId,type:"runner_up",title:`Common replacement claimed — ${String(candidate.playerName)}`,message:`${String(candidate.playerName)} (${String(candidate.playerTeam)}) replaced one Common card. Your collection remains at ${COMMON_COLLECTION_CAP}, with no duplicate player card.`,dedupeKey:`competition:${Number(choice.competitionId)}:entry:${entryId}:common-cap-replaced`});
  return {status:"replaced",card:{...card,playerName:String(candidate.playerName),playerTeam:String(candidate.playerTeam)}};
}

async function claimFreeCommonCupCard(tx: any, userId: string, entryId: number) {
  await tx.execute(sql`select pg_advisory_xact_lock(99241, ${entryId})`);
  const award = rowsOf(await tx.execute(sql`
    select ce.id as "entryId", ce.user_id as "userId", ce.rank, ce.prize_card_id as "prizeCardId",
      ce.tiebreak_meta -> 'settlement' -> 'prizeAward' as "settlementAward",
      (select pa.metadata from app.competition_prize_awards pa where pa.entry_id=ce.id and pa.user_id=ce.user_id and pa.prize_category='card' limit 1) as "awardMetadata",
      (ce.tiebreak_meta -> 'settlement' -> 'prizeAward' ->> 'rarity') as "awardRarity",
      (select pa.status from app.competition_prize_awards pa where pa.entry_id=ce.id and pa.user_id=ce.user_id and pa.prize_category='card' limit 1) as "awardStatus",
      c.id as "competitionId", c.name as "competitionName", c.status::text as "competitionStatus",
      c.tier::text as tier, coalesce(c.entry_fee,0)::float as "entryFee",
      coalesce(c.prize_key,'') as "prizeKey"
    from app.competition_entries ce
    join app.competitions c on c.id=ce.competition_id
    where ce.id=${entryId}
    for update of ce
  `))[0];
  if (!award || String(award.userId) !== userId) throw new Error("Prize claim not found");
  const rank = Number(award.rank || 0);
  if(String(award.awardStatus)==="declined")throw new Error("This Common prize was declined; your existing collection was kept.");
  const freeCommonCup = String(award.competitionStatus) === "completed"
    && Number(award.entryFee || 0) <= 0
    && String(award.prizeKey || "").toLowerCase().startsWith("free-")
    && rank >= 1 && rank <= 3;
  if (!freeCommonCup) throw new Error("This entry has no FREE Cup card prize to claim");

  const existingCardId = awardedPrizeCardId(award);
  if (existingCardId > 0) {
    const existing = rowsOf(await tx.execute(sql`
      select pc.id, pc.rarity::text as rarity, pc.owner_id = ${userId} as "inCollection", p.name as "playerName", p.team as "playerTeam"
      from app.player_cards pc join app.players p on p.id=pc.player_id
      where pc.id=${existingCardId}
      limit 1
    `))[0];
    if (!existing) throw new Error("The original prize card is unavailable; no replacement was minted");
    // Repair only the missing link from proven historical award metadata.
    // Never transfer ownership or choose a different player on a repeated claim.
    await tx.execute(sql`update app.competition_entries set prize_card_id=${existingCardId}
      where id=${entryId} and user_id=${userId} and prize_card_id is null`);
    await tx.execute(sql`update app.competition_prize_awards set status='claimed',
      metadata=jsonb_set(coalesce(metadata,'{}'::jsonb),'{cardId}',to_jsonb(${existingCardId}::integer),true),updated_at=now()
      where entry_id=${entryId} and user_id=${userId} and prize_category='card' and status='pending_claim'`);
    return { ...existing, competitionId: Number(award.competitionId), entryId, rank, replayed: true };
  }

  // Never reroll rarity when the player claims later: use the exact award
  // written at settlement, with legacy Rare/Common fallback.
  const recordedRarity = String(award.awardRarity || award.settlementAward?.rarity || "").toLowerCase();
  const rarity = resolveFreeCupClaimRarity(rank, recordedRarity);
  const maxSupply = CARD_SUPPLY_CAP_BY_RARITY[rarity as keyof typeof CARD_SUPPLY_CAP_BY_RARITY];
  if(rarity==="common"){
    await lockCommonCollection(tx,userId);
    const commonCount=Number(rowsOf(await tx.execute(sql`select count(*)::int as count from app.player_cards where owner_id=${userId} and rarity::text='common'`))[0]?.count||0);
    if(commonCount>=COMMON_COLLECTION_CAP){
      await ensureCommonCardChoiceSchema(tx);
      const choice=rowsOf(await tx.execute(sql`
        insert into app.common_card_reward_choices(user_id,competition_entry_id) values(${userId},${entryId})
        on conflict(competition_entry_id) do update set competition_entry_id=excluded.competition_entry_id
        returning id,status,replacement_card_id as "replacementCardId"
      `))[0];
      if(String(choice?.status)==="replaced"&&Number(choice?.replacementCardId||0)>0){
        const existing=rowsOf(await tx.execute(sql`select pc.id,pc.rarity::text as rarity,p.name as "playerName",p.team as "playerTeam" from app.player_cards pc join app.players p on p.id=pc.player_id where pc.id=${Number(choice.replacementCardId)} and pc.owner_id=${userId}`))[0];
        return {...existing,competitionId:Number(award.competitionId),entryId,rank,replayed:true};
      }
      if(String(choice?.status)==="forfeited")throw new Error("This Common prize was kept as your existing collection");
      await createNotificationOnce(tx,{userId,type:"runner_up",title:"Choose your Common card replacement",message:`Your Common collection has reached ${COMMON_COLLECTION_CAP} cards. Keep your current collection or replace one eligible Common card to claim this prize. No card has been minted yet.`,dedupeKey:`competition:${Number(award.competitionId)}:entry:${entryId}:common-cap-choice`});
      return {pendingChoice:true,choiceId:Number(choice.id),cap:COMMON_COLLECTION_CAP,competitionId:Number(award.competitionId),entryId,rank,replayed:false};
    }
  }
  const mintEligiblePlayerIds = await currentPremierLeagueMintIds(tx);
  const candidates = rowsOf(await tx.execute(sql`
    select p.id as "playerId", p.name as "playerName", p.team as "playerTeam"
    from app.players p
    where regexp_replace(lower(coalesce(p.league,'')), '[^a-z0-9]+', '', 'g') in ('premierleague','englishpremierleague','epl')
      and p.id=any(${`{${mintEligiblePlayerIds.join(",")}}`}::int[])
      and coalesce(p.fpl_id,0) > 0
      and lower(coalesce(p.status,'')) not in ('departed','superseded','unlinked','archived')
      and not exists (
        select 1 from app.player_cards owned
        where owned.owner_id=${userId} and owned.player_id=p.id and owned.rarity::text=${rarity}
      )
      and (select count(*) from app.player_cards supply where supply.player_id=p.id and supply.rarity::text=${rarity}) < ${maxSupply}
    order by random()
    limit 200
  `));

  let card: any = null;
  for (const candidate of candidates) {
    const playerId = Number(candidate.playerId);
    await tx.execute(sql`select pg_advisory_xact_lock(99242, ${playerId})`);
    const state = rowsOf(await tx.execute(sql`
      select count(*)::int as count, coalesce(max(serial_number),0)::int as "maxSerial",
        exists(select 1 from app.player_cards where owner_id=${userId} and player_id=${playerId} and rarity::text=${rarity}) as owned
      from app.player_cards where player_id=${playerId} and rarity::text=${rarity}
    `))[0];
    if (Boolean(state?.owned) || Number(state?.count || 0) >= maxSupply) continue;
    const nextSerial = Number(state?.maxSerial || 0) + 1;
    const initials = String(candidate.playerName || "PLAYER").split(/\s+/).filter(Boolean).map((part: string) => part[0]).join("").toUpperCase().slice(0,3) || "PLY";
    const serialId = initials + "-" + rarity.charAt(0).toUpperCase() + "-" + playerId + "-" + String(nextSerial).padStart(4,"0");
    card = rowsOf(await tx.execute(sql`
      insert into app.player_cards
        (player_id,owner_id,rarity,serial_id,serial_number,max_supply,level,xp,decisive_score,last_5_scores,for_sale,price,acquired_at)
      values
        (${playerId},${userId},${rarity},${serialId},${nextSerial},${maxSupply},1,0,35,'[0,0,0,0,0]'::jsonb,false,0,now())
      returning id, rarity::text as rarity
    `))[0];
    if (card) {
      card.playerName = String(candidate.playerName);
      card.playerTeam = String(candidate.playerTeam);
      break;
    }
  }
  if (!card) throw new Error("No eligible current Premier League prize card is available");

  const prizeTitle = "Random " + rarity.charAt(0).toUpperCase() + rarity.slice(1) + " Player Card";
  await tx.execute(sql`
    update app.competition_entries
    set prize_card_id=${Number(card.id)},
      tiebreak_meta=jsonb_set(coalesce(tiebreak_meta,'{}'::jsonb),'{settlement,prizeAward}',
        ${JSON.stringify({ key: "free-card-claimed", category: "card", value: 0 })}::jsonb
          || jsonb_build_object(
            'title', ${prizeTitle}::text,
            'rarity', ${rarity}::text,
            'cardId', ${Number(card.id)}::integer,
            'claimed', true
          ), true)
    where id=${entryId} and user_id=${userId} and prize_card_id is null
  `);
  await tx.execute(sql`update app.competition_prize_awards set status='claimed',
    metadata=jsonb_set(coalesce(metadata,'{}'::jsonb),'{cardId}',to_jsonb(${Number(card.id)}::integer),true),updated_at=now()
    where entry_id=${entryId} and user_id=${userId} and prize_category='card' and status='pending_claim'`);
  if(rarity==="common") {
    await ensureCommonCardChoiceSchema(tx);
    await tx.execute(sql`update app.common_card_reward_choices set status='replaced',replacement_card_id=${Number(card.id)},resolved_at=now() where competition_entry_id=${entryId} and user_id=${userId} and status='pending'`);
  }
  await createNotificationOnce(tx, {
    userId,
    type: rank === 1 ? "win" : "runner_up",
    title: "🏆 Prize claimed — " + String(card.playerName),
    message: "Congratulations! Your random " + rarity.toUpperCase() + " prize card is " + String(card.playerName) + " (" + String(card.playerTeam) + "). Exactly one card was added to your Collection.",
    dedupeKey: "competition:" + Number(award.competitionId) + ":entry:" + entryId + ":free-card-claimed",
  });
  return { ...card, competitionId: Number(award.competitionId), entryId, rank, replayed: false };
}

async function notifyEntryAdmins(userId: string, competitionId: number, message: string) {
  const emails = String(process.env.ADMIN_EMAILS || DEFAULT_ADMIN_EMAIL).split(",").map(x=>x.trim().toLowerCase()).filter(Boolean);
  const ids = String(process.env.ADMIN_USER_IDS || "").split(",").map(x=>x.trim()).filter(Boolean);
  const admins = rowsOf(await db.execute(sql`select id from app.users where lower(email) in (select value from jsonb_array_elements_text(${JSON.stringify(emails)}::jsonb)) or id in (select value from jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`));
  for (const admin of admins) await createNotificationOnce(db, {userId: String(admin.id), title: "Tournament entry needs attention", message: `User ${userId}, tournament ${competitionId}: ${message}. See Admin → Activity for every attempt.`, dedupeKey: `admin:entry-rejected:${userId}:${competitionId}:${new Date().toISOString().slice(0,10)}`});
}

export function registerEconomyIntegrityRoutes(app: Express, deps: RegisterEconomyIntegrityRoutesDeps) {
  const { requireAuth } = deps;

  app.post("/api/competitions/join", requireAuth, async (req: any, res) => {
    let outcomeMessage = "Entry request completed";
    const originalJson = res.json.bind(res);
    res.json = ((body: any) => { outcomeMessage = String(body?.message || outcomeMessage).slice(0, 500); return originalJson(body); }) as any;
    res.once("finish", () => {
      const userId = String(req.authUserId || "");
      const competitionId = Number(req.body?.competitionId) || null;
      const action = res.statusCode < 400 ? "competition.entry.accepted" : "competition.entry.rejected";
      const meta = { competitionId, status: res.statusCode, message: outcomeMessage };
      void db.execute(sql`insert into app.audit_logs(user_id,action,meta) values(${userId},${action},${JSON.stringify(meta)}::jsonb)`)
        .catch(error => console.error("Entry audit failed", error));
      if (res.statusCode >= 400 && competitionId) {
        void notifyEntryAdmins(userId, competitionId, outcomeMessage).catch(error => console.error("Admin entry notice failed", error));
      }
    });
    try {
      await ensureCardLockGuard();
      const userId = String(req.authUserId || "");
      const competitionId = Number(req.body?.competitionId);
      const cardIds = Array.isArray(req.body?.cardIds)
        ? req.body.cardIds.map(Number).filter((id: number) => Number.isInteger(id) && id > 0)
        : [];
      const captainId = Number(req.body?.captainId);

      if (!Number.isInteger(competitionId) || competitionId <= 0 || cardIds.length !== 5 || new Set(cardIds).size !== 5) {
        return res.status(400).json({ message: "Tournament ID and exactly 5 different card IDs required" });
      }
      if (!cardIds.includes(captainId)) {
        return res.status(400).json({ message: "Captain must be one of the five selected cards" });
      }

      const cardIdsJson = JSON.stringify(cardIds);

      const preview = rowsOf(await db.execute(sql`
        select id, game_week as "gameWeek", start_date as "startDate"
        from app.competitions
        where id = ${competitionId}
        limit 1
      `))[0];
      if (!preview) return res.status(404).json({ message: "Tournament not found" });
      const entryDeadline = await resolveEntryDeadline(Number(preview.gameWeek || 0), preview.startDate);
      const [officialBootstrap, apiScoringContext] = await Promise.all([
        fplApi.bootstrap(),
        loadApiFootballGameweekScoringContext(Number(preview.gameWeek || 0)).catch(() => null),
      ]);
      const apiFootballDirectory = apiScoringContext?.directory || await loadApiFootballPlayerDirectory(undefined,true).catch(() => []);
      const departedApiFootballDirectory = apiScoringContext?.departedDirectory || [];
      const officialPlayerIndex = buildFplPlayerIndex(officialBootstrap);

      const entry = await db.transaction(async (tx) => {
        const competition = rowsOf(await tx.execute(sql`
          select id, name, tier::text as tier, status::text as status,
            coalesce(entry_fee, 0)::float as "entryFee", max_entries as "maxEntries",
            game_week as "gameWeek", start_date as "startDate"
          from app.competitions
          where id = ${competitionId}
          for update
        `))[0];
        if (!competition) throw new Error("Tournament not found");
        if (Number(competition.gameWeek || 0) !== Number(preview.gameWeek || 0)) throw new Error("Tournament schedule changed; reopen the entry window and try again");
        if (String(competition.status) !== "open") throw new Error("Tournament is not open for entries");
        if (req.body?.assistantExpectedEntryFee != null && Number(req.body.assistantExpectedEntryFee) !== Number(competition.entryFee)) throw new Error("Entry fee changed; prepare a new team preview");
        if (Date.now() >= entryDeadline.getTime()) throw new Error("Gameweek entries are closed");
        await assertCommonEntryPolicy(tx,userId,competition);

        await tx.execute(sql`
          select pg_advisory_xact_lock(87421, selected.card_id)
          from (
            select value::int as card_id
            from jsonb_array_elements_text(${cardIdsJson}::jsonb)
          ) selected
          order by selected.card_id
        `);

        const storedCards = rowsOf(await tx.execute(sql`
          select pc.id, pc.owner_id as "ownerId", pc.rarity::text as rarity,
            pc.for_sale as "forSale", pc.player_id as "playerId",
            p.position::text as position, p.league as league, p.status as status,
            p.name as "playerName", p.team as team, p.fpl_id as "fplId",
            p.code as code, p.web_name as "webName"
          from app.player_cards pc
          join app.players p on p.id = pc.player_id
          where pc.id in (
            select value::int
            from jsonb_array_elements_text(${cardIdsJson}::jsonb)
          )
          for update of pc
        `));
        const cards = storedCards.map((card) => {
          const storedStatus = String(card.status || "").trim().toLowerCase();
          const storedLeague = String(card.league || "").trim().toLowerCase();
          const departedApiFootballPlayer = resolveApiFootballPlayer(
            { ...card, name: card.playerName },
            departedApiFootballDirectory,
          );
          const explicitlyDeparted = Boolean(departedApiFootballPlayer)
            || ["departed", "superseded", "unlinked", "archived", "loaned_out"].includes(storedStatus)
            || (storedLeague && !["premier league", "english premier league", "epl"].includes(storedLeague));
          if (explicitlyDeparted) {
            return {
              ...card,
              league: "Outside Premier League",
              selectionProvider: departedApiFootballPlayer ? "API-Football transfer" : "stored player status",
              departed: true,
            };
          }

          const officialPlayer = officialPlayerIndex.resolve({
            name: card.playerName,
            team: card.team,
            position: card.position,
            fplId: card.fplId,
            code: card.code,
            webName: card.webName,
          });
          const canonical = officialPlayer ? officialPlayerIndex.canonical(officialPlayer) : null;
          const apiFootballPlayer = resolveApiFootballPlayer({ ...card, name: card.playerName, ...(canonical || {}) }, apiFootballDirectory);
          if (!apiFootballPlayer) return { ...card, scoringIdentityLinked: false };
          return {
            ...card,
            league: "Premier League",
            position: canonical?.position || card.position || apiFootballPlayer?.position,
            selectionProvider: "API-Football",
            scoringIdentityLinked: true,
            departed: false,
          };
        });
        const cardById = new Map(cards.map((card) => [Number(card.id), card]));
        const orderedCards = cardIds.map((cardId: number) => cardById.get(cardId));

        if (cards.length !== 5 || orderedCards.some((card: any) => !card) || cards.some((card) => String(card.ownerId) !== userId)) {
          throw new Error("You don't own all selected cards");
        }
        if (cards.some((card) => Boolean(card.forSale))) {
          throw new Error("Cannot use marketplace-listed cards.");
        }
        if (new Set(cards.map((card) => Number(card.playerId))).size !== 5) {
          throw new Error("Lineup must use 5 different players");
        }
        const ineligiblePlayer = cards.find((card) => Boolean(card.departed) || card.scoringIdentityLinked === false || !isPremierLeague(card.league));
        if (ineligiblePlayer) {
          const reason = Boolean(ineligiblePlayer.departed)
            ? "has left the Premier League and cannot be selected"
            : "is not linked to a current Premier League player";
          throw new Error(`Premier League tournaments only accept current Premier League player cards. ${ineligiblePlayer.playerName || "This player"} ${reason}.`);
        }
        for (let index = 0; index < TOURNAMENT_REQUIRED_POSITIONS.length; index += 1) {
          if (String(orderedCards[index]?.position || "").toUpperCase() !== TOURNAMENT_REQUIRED_POSITIONS[index]) {
            const card = orderedCards[index];
            throw new Error(`Invalid lineup order: select GK, DEF, MID, FWD, then one Utility player. ${card?.playerName || "This player"} is linked as ${card?.position || "unknown position"} by ${card?.selectionProvider || "stored card data"}; ${TOURNAMENT_REQUIRED_POSITIONS[index]} is required in this slot.`);
          }
        }
        const utilityPosition = String(orderedCards[4]?.position || "").toUpperCase();
        if (!TOURNAMENT_UTILITY_POSITIONS.includes(utilityPosition as typeof TOURNAMENT_UTILITY_POSITIONS[number])) {
          throw new Error("Utility player must be an unused defender, midfielder or forward.");
        }
        await assertRaritiesEnabledInTransaction(tx, [competition.tier, ...cards.map(card => card.rarity)]);
        const rarityValidation = validateTournamentRarityLineup(cards.map((card) => card.rarity), competition.tier);
        if (!rarityValidation.valid) throw new Error(rarityValidation.message);

        const overlappingEntry = rowsOf(await tx.execute(sql`
          select ce.id
          from app.competition_entries ce
          where ce.competition_id = ${competitionId}
            and ce.user_id = ${userId}
            and exists (
              select 1
              from jsonb_array_elements_text(coalesce(ce.lineup_card_ids, '[]'::jsonb)) as used(card_id)
              where used.card_id::int in (
                select value::int
                from jsonb_array_elements_text(${cardIdsJson}::jsonb)
              )
            )
          limit 1
          for update
        `))[0];
        if (overlappingEntry) {
          throw new Error("Each tournament entry must use five different unused cards.");
        }

        const countRow = rowsOf(await tx.execute(sql`
          select count(*)::int as count
          from app.competition_entries
          where competition_id = ${competitionId}
        `))[0];
        const maxEntries = Number(competition.maxEntries || 0);
        if (maxEntries > 0 && Number(countRow?.count || 0) >= maxEntries) throw new Error("Tournament is full");

        await tx.execute(sql`
          delete from app.card_locks cl using app.competitions c
          where cl.reason='competition' and cl.ref_id=c.id::text
            and c.status::text in ('completed','cancelled')
            and cl.card_id in (select value::int from jsonb_array_elements_text(${cardIdsJson}::jsonb))
        `);
        const lockedCard = rowsOf(await tx.execute(sql`
          select card_id as "cardId"
          from app.card_locks
          where card_id in (
            select value::int
            from jsonb_array_elements_text(${cardIdsJson}::jsonb)
          )
            and (expires_at is null or expires_at > now())
          limit 1
        `))[0];
        if (lockedCard) throw new Error("One or more selected cards are already locked in a submitted team");

        const entryFee = toMoney(competition.entryFee);
        if (entryFee > 0) {
          const wallet = rowsOf(await tx.execute(sql`
            update app.wallets
            set balance = balance - ${entryFee}
            where user_id = ${userId} and balance >= ${entryFee}
            returning user_id
          `))[0];
          if (!wallet) throw new Error("Insufficient balance for entry fee");
          await tx.execute(sql`
            insert into app.transactions
              (user_id, type, amount, gross_amount, fee_amount, net_amount, source_type, status, description)
            values
              (${userId}, 'entry_fee', ${-entryFee}, ${entryFee}, 0, ${-entryFee},
               'tournament_entry', 'completed', ${`Entered tournament: ${competition.name}`})
          `);
        }

        const createdEntry = rowsOf(await tx.execute(sql`
          insert into app.competition_entries
            (competition_id, user_id, entry_fee_paid, lineup_card_ids, captain_id, total_score, joined_at)
          values
            (${competitionId}, ${userId}, ${entryFee}, ${cardIdsJson}::jsonb, ${captainId}, 0, now())
          returning *
        `))[0];

        await tx.execute(sql`
          insert into app.card_locks (card_id, user_id, reason, ref_id, created_at)
          select selected.card_id, ${userId}, 'competition', ${String(competitionId)}, now()
          from (
            select value::int as card_id
            from jsonb_array_elements_text(${cardIdsJson}::jsonb)
          ) selected
        `);

        return createdEntry;
      });

      let scoreRefresh: { updatedEntries: number; skipped: boolean } | null = null;
      try {
        const result = await new ScoreUpdateService(storage).updateCompetition(competitionId);
        scoreRefresh = {
          updatedEntries: Number(result.updatedCount || 0),
          skipped: Boolean(result.skipped),
        };
      } catch (error: any) {
        console.warn(`[scoring] Immediate scoring refresh failed for new tournament entry ${entry.id}; the scheduled refresh will retry:`, error?.message || error);
      }

      return res.json({ success: true, message: "Successfully submitted tournament team", entryId: entry.id, scoreRefresh });
    } catch (error: any) {
      const message = error?.message || "Failed to join tournament";
      const validationMessages = [
        "Tournament is full",
        "Entry fee changed; prepare a new team preview",
        "Insufficient balance for entry fee",
        "Tournament is not open for entries",
        "Gameweek entries are closed",
        "One or more selected cards are already locked in a submitted team",
        "Each tournament entry must use five different unused cards.",
        "Premier League tournaments only accept current Premier League player cards.",
        "Invalid lineup order: select GK, DEF, MID, FWD, then one Utility player.",
        "Lineup must use 5 different players",
        "Cannot use marketplace-listed cards.",
        "You don't own all selected cards",
        "Tournament schedule changed; reopen the entry window and try again",
        "Unable to verify the Premier League entry deadline",
      ];
      const status = message === "Tournament not found" ? 404 :
        validationMessages.includes(message) || message.includes("tournaments require") || message.includes("tournaments may only use") ? 400 : 500;
      if (status === 500) console.error("Failed to join competition atomically:", error);
      return res.status(status).json({ message });
    }
  });

  app.post("/api/competitions/prizes/:entryId/claim", requireAuth, async (req: any, res) => {
    try {
      await ensurePrizeAwardSchema();
      await ensureNotificationsSchema();
      const userId = String(req.authUserId || "");
      const entryId = Number(req.params.entryId);
      if (!Number.isInteger(entryId) || entryId <= 0) return res.status(400).json({ message: "Valid prize entry required" });
      const card = await db.transaction(async(tx) => {await lockCommonCollection(tx,userId);return claimFreeCommonCupCard(tx,userId,entryId);});
      return res.json({ success:true,card,pendingChoice:card.pendingChoice===true,message:card.pendingChoice?"Choose whether to keep your collection or replace one Common card":card.replayed?"Prize already claimed":"Prize card claimed successfully" });
    } catch (error: any) {
      const message = error?.message || "Could not claim prize card";
      const status = message === "Prize claim not found" ? 404 : message.includes("no FREE Common Cup") ? 400 : 500;
      if (status === 500) console.error("Failed to claim FREE Common Cup card:", error);
      return res.status(status).json({ message });
    }
  });

  app.get("/api/common-card-reward-choices",requireAuth,async(req:any,res)=>{
    try{
      await ensureCommonCardChoiceSchema();
      const userId=String(req.authUserId||"");
      await ensurePrizeAwardSchema();
      // Recover recorded Common wins at the cap before the user taps Mint.
      // This creates a pending choice only; no cards are minted or sacrificed.
      await db.execute(sql`insert into app.common_card_reward_choices(user_id,competition_entry_id)
        select pa.user_id,pa.entry_id from app.competition_prize_awards pa
        join app.competition_entries ce on ce.id=pa.entry_id and ce.user_id=pa.user_id
        join app.competitions c on c.id=ce.competition_id
        where pa.user_id=${userId} and pa.status='pending_claim' and pa.prize_category='card'
          and pa.rarity='common' and ce.prize_card_id is null and c.status::text='completed'
          and (select count(*) from app.player_cards where owner_id=${userId} and rarity::text='common')>=${COMMON_COLLECTION_CAP}
        on conflict(competition_entry_id) do nothing`);
      const choices=rowsOf(await db.execute(sql`select x.id,x.status,x.created_at as "createdAt",ce.id as "entryId",ce.rank,c.name as "competitionName" from app.common_card_reward_choices x join app.competition_entries ce on ce.id=x.competition_entry_id join app.competitions c on c.id=ce.competition_id where x.user_id=${userId} and x.status='pending' and ce.prize_card_id is null and (select count(*) from app.player_cards where owner_id=${userId} and rarity::text='common')>=${COMMON_COLLECTION_CAP} order by x.created_at asc`));
      const cards=choices.length?rowsOf(await db.execute(sql`
        select pc.id,p.name as "playerName",p.team,p.position::text as position,p.image_url as "imageUrl" from app.player_cards pc join app.players p on p.id=pc.player_id
        where pc.owner_id=${userId} and pc.rarity::text='common' and pc.for_sale=false
          and not exists(select 1 from app.competition_entries ce join app.competitions c on c.id=ce.competition_id where c.status::text in ('active','closed') and ce.lineup_card_ids @> to_jsonb(array[pc.id]::integer[]))
        order by p.position::text,p.name,pc.id
      `)):[];
      return res.json({cap:COMMON_COLLECTION_CAP,choices,cards});
    }catch(error:any){console.error("Failed to load Common card choices:",error);return res.status(500).json({message:error?.message||"Failed to load Common card choices"});}
  });

  app.post("/api/common-card-reward-choices/:choiceId",requireAuth,async(req:any,res)=>{
    try{
      const choiceId=Number(req.params.choiceId);
      if(!Number.isInteger(choiceId)||choiceId<=0)return res.status(400).json({message:"Valid reward choice required"});
      const result=await db.transaction(tx=>resolveCommonCardChoice(tx,String(req.authUserId||""),choiceId,String(req.body?.action||"").toLowerCase(),Number(req.body?.replaceCardId||0)));
      return res.json({success:true,...result});
    }catch(error:any){const message=String(error?.message||"Could not resolve Common card choice");const status=/not found/i.test(message)?404:/choose|cannot|below|available|exhausted/i.test(message)?400:500;if(status===500)console.error("Failed to resolve Common card choice:",error);return res.status(status).json({message});}
  });


  // GW_RECOVERY_AUDIT_V1: read-only settlement integrity check (never distributes rewards).
  app.get("/api/admin/competitions/recovery-audit/:gameWeek", requireAuth, async (req: any, res) => {
    try {
      if (!(await isAdminUser(String(req.authUserId || "")))) return res.status(403).json({ message: "Admin access required" });
      const gameWeek = Number(req.params.gameWeek);
      if (!Number.isInteger(gameWeek) || gameWeek < 1 || gameWeek > 38) return res.status(400).json({ message: "Invalid gameweek" });
      const records = rowsOf(await db.execute(sql`
        select c.id, c.name, c.tier::text as tier, c.status::text as status,
          c.end_date as "endDate", c.created_by_user_id as "createdByUserId",
          (select count(*)::int from app.competition_entries ce where ce.competition_id=c.id) as "entryCount",
          (select count(*)::int from app.competition_entries ce where ce.competition_id=c.id
             and (ce.tiebreak_meta -> 'scoring' ->> 'complete' is distinct from 'true'
               or ce.tiebreak_meta -> 'scoring' ->> 'final' is distinct from 'true'
               or coalesce((ce.tiebreak_meta -> 'scoring' ->> 'gameWeek')::int,0) <> c.game_week)) as "unverifiedEntries",
          (select count(*)::int from app.competition_entries ce where ce.competition_id=c.id
             and ce.payout_posting_key is not null) as "paidEntryCount",
          (select count(*)::int from app.competition_entries ce where ce.competition_id=c.id
             and ce.prize_card_id is not null) as "mintedPrizeCount",
          (select count(*)::int from app.competition_prize_awards a where a.competition_id=c.id) as "prizeAwardCount",
          (select count(*)::int from app.competition_prize_awards a where a.competition_id=c.id
             and a.status='pending_claim') as "unclaimedAwardCount",
          (select count(*)::int from app.card_locks cl where cl.reason='competition'
             and cl.ref_id=c.id::text and (cl.expires_at is null or cl.expires_at>now())) as "activeCardLocks"
        from app.competitions c where c.game_week=${gameWeek} order by c.id
      `));
      // Explain whether all 13 entries are merely provisional or whether
      // particular players have truly missing provider data. This read-only
      // diagnostic cannot turn unfinished cards into verified zero scores.
      const snapshots = rowsOf(await db.execute(sql`
        select ce.id as "entryId", ce.competition_id as "competitionId",
               coalesce(ce.tiebreak_meta -> 'scoring','{}'::jsonb) as "scoring"
        from app.competition_entries ce
        join app.competitions c on c.id=ce.competition_id
        where c.game_week=${gameWeek}
      `));
      const snapshotHealth = new Map<number, {
        missing: number; provisional: number; incomplete: number;
        wrongGameweek: number; cardFailures: Map<number,any>;
      }>();
      for (const entry of snapshots) {
        const cupId = Number(entry.competitionId || 0);
        if (!snapshotHealth.has(cupId)) snapshotHealth.set(cupId, {
          missing:0, provisional:0, incomplete:0, wrongGameweek:0, cardFailures:new Map(),
        });
        const health = snapshotHealth.get(cupId)!;
        const state = asObject(entry.scoring);
        if (!Object.keys(state).length) health.missing++;
        if (state.final !== true) health.provisional++;
        if (state.complete !== true) health.incomplete++;
        if (Number(state.gameWeek || 0) !== gameWeek) health.wrongGameweek++;
        for (const card of Array.isArray(state.cardScores) ? state.cardScores : []) {
          const cardId = Number(card?.cardId || 0);
          if (cardId && (String(card?.identityStatus || "") !== "verified" ||
            (Array.isArray(state.unresolvedCardIds) && state.unresolvedCardIds.map(Number).includes(cardId)))) {
            health.cardFailures.set(cardId, {
              cardId, playerName: String(card.officialPlayerName || "Unknown player"),
              status: String(card.identityStatus || "unverified"),
              explanation: String(card.identityMessage || "Official provider statistics are still pending").slice(0,300),
            });
          }
        }
      }
      const [fixtureFeed, officialBootstrap] = await Promise.all([
        fplApi.fixturesLive().catch(() => []), fplApi.bootstrap().catch(() => ({events:[],teams:[]})),
      ]);
      const deadlineTime = (Array.isArray(officialBootstrap?.events) ? officialBootstrap.events : [])
        .find((event: any) => Number(event?.id) === gameWeek)?.deadline_time;
      const finalEvidence = await loadVerifiedFinalFixtureEvidence(gameWeek, fixtureFeed, officialBootstrap);
      const confirmedFinalFixtureIds = finalEvidence.finalFixtureIds;
      const matchInfo = buildGameweekFixtureStatus(fixtureFeed, officialBootstrap, gameWeek);
      const tournaments = records.map((row: any) => {
        const readiness = gameweekSettlementReadiness(fixtureFeed, gameWeek, row.endDate, Date.now(), {
          deadlineTime, confirmedFinalFixtureIds, useFixtureCutoff: !row.createdByUserId,
        });
        const settlementCutoffPassed = readiness.code !== "SETTLEMENT_CUTOFF_NOT_REACHED" && readiness.code !== "MISSING_SETTLEMENT_CUTOFF";
        return {
          ...row,
          settlementCutoffPassed,
          fixtureReadiness: readiness,
          snapshotHealth: (() => {
            const h = snapshotHealth.get(Number(row.id));
            return { missing: h?.missing || 0, provisional: h?.provisional || 0,
              incomplete: h?.incomplete || 0, wrongGameweek: h?.wrongGameweek || 0,
              pendingCards: [...(h?.cardFailures.values() || [])].slice(0,30),
              totalDistinctPendingCards: h?.cardFailures.size || 0,
            };
          })(),
          unfinishedFixtureDetails: readiness.unfinishedFixtures.map((fixture: any) => {
            const live = matchInfo.fixtures.find((f: any) => Number(f.id) === fixture.id);
            const provider = finalEvidence.fixtures.find((f: any) => Number(f.fplFixtureId) === fixture.id);
            return {
              ...fixture,
              homeTeam: live?.homeTeam || "Unknown home team",
              awayTeam: live?.awayTeam || "Unknown away team",
              verifiedByApiFootball: confirmedFinalFixtureIds.has(fixture.id),
              apiFootballMatched: Boolean(provider?.apiFootballMatched),
              apiFootballFixtureId: provider?.apiFootballFixtureId || null,
              apiFootballStatus: provider?.apiFootballStatus || null,
              apiFootballRound: provider?.apiFootballRound || null,
              apiFootballHomeScore: provider?.apiFootballHomeScore ?? null,
              apiFootballAwayScore: provider?.apiFootballAwayScore ?? null,
              apiFootballUpdatedAt: provider?.apiFootballUpdatedAt || null,
              apiFootballStatsReady: Boolean(provider?.apiFootballStatsReady),
              providerFailureReason: provider?.failureReason || "no-provider-fixture",
              status: live?.reason || "unverified",
            };
          }),
          postponedFixtureDetails: matchInfo.fixtures.filter((fixture: any) => fixture.excluded),
          recoveryStatus: row.status === "completed"
            ? "Completed — preserve existing payouts and prizes; review mismatches before changes"
            : row.status === "cancelled" ? "Cancelled — do not resettle"
            : !readiness.ready ? `Blocked: ${readiness.message}`
            : Number(row.unverifiedEntries || 0) > 0 ? "Blocked: one or more entries lack a verified final scoring snapshot; refresh API-Football"
            : "Settlement cutoff passed; confirm final fixture coverage and use normal settlement",
        };
      });
      return res.json({ gameWeek, readOnly: true, tournaments, originalGameweekWindowEnd: matchInfo.windowEnd,
        sourceFixtureEvidence: finalEvidence.fixtures,
        notice: "This audit does not update scoring, unlock cards, reopen completed cups or reissue any awards." });
    } catch (error) {
      console.error("[gw-recovery-audit] failed:", error);
      return res.status(500).json({ message: "GW recovery audit unavailable" });
    }
  });

  app.get("/api/admin/entry-monitor", requireAuth, async (req: any, res) => {
    try {
      if (!(await isAdminUser(String(req.authUserId || "")))) return res.status(403).json({message:"Admin access required"});
      const [entries, locks] = await Promise.all([
        db.execute(sql`select ce.id, ce.user_id as "userId", u.email, c.name, c.game_week as "gameWeek", c.status, ce.rank, ce.total_score as "totalScore"
          from app.competition_entries ce join app.competitions c on c.id=ce.competition_id left join app.users u on u.id=ce.user_id
          where c.name not like '[TEST]%' and ce.user_id not like 'test-bot-%'
          order by ce.joined_at desc, ce.id desc limit 100`),
        db.execute(sql`select cl.card_id as "cardId", cl.user_id as "userId", u.email, cl.ref_id as "refId", c.name, c.game_week as "gameWeek", c.status, c.end_date as "endDate"
          from app.card_locks cl left join app.competitions c on c.id::text=cl.ref_id left join app.users u on u.id=cl.user_id
          where cl.reason='competition' and (cl.expires_at is null or cl.expires_at>now())
            and (c.name is null or c.name not like '[TEST]%') and cl.user_id not like 'test-bot-%'
          order by cl.created_at desc limit 100`),
      ]);
      return res.json({entries:rowsOf(entries),locks:rowsOf(locks)});
    } catch(error) {console.error("Entry monitor failed",error);return res.status(500).json({message:"Unable to load entry monitor"});}
  });

  app.get("/api/admin/wallet-postings/integrity", requireAuth, async (req: any, res) => {
    try {
      const adminId = String(req.authUserId || "");
      if (!(await isAdminUser(adminId))) return res.status(403).json({ message: "Admin access required" });
      return res.json(await getWalletPostingIntegrityReport());
    } catch (error: any) {
      console.error("Failed to inspect wallet postings:", error);
      return res.status(500).json({ message: error?.message || "Failed to inspect wallet postings" });
    }
  });


  // GW_SETTLEMENT_ROLLOVER_V1: Open the next official week only after ALL
  // non-cancelled tournaments in this season/week have completed settlement.
  // GW_SCORE_REFRESH_V1. Recalculate provisional entries only; NEVER settle,
  // unlock, mint cards, transfer funds or alter completed tournament history.
  app.post("/api/admin/competitions/refresh-gameweek-scores/:gameWeek", requireAuth, async (req: any, res) => {
    try {
      if (!(await isAdminUser(String(req.authUserId || ""))))
        return res.status(403).json({ message: "Admin access required" });
      const gameWeek = Number(req.params.gameWeek);
      if (!Number.isInteger(gameWeek) || gameWeek < 1 || gameWeek > 38)
        return res.status(400).json({ message: "Valid gameweek between 1 and 38 required" });
      const active = rowsOf(await db.execute(sql`
        select c.id, c.name, c.status::text as status
        from app.competitions c
        where c.game_week=${gameWeek}
          and c.status::text in ('active','closed')
          and c.name not like '[TEST]%'
          and exists(select 1 from app.competition_entries ce where ce.competition_id=c.id)
        order by c.id
      `));
      const results: any[] = [];
      for (const cup of active) {
        try {
          const scoring = await new ScoreUpdateService(storage).updateCompetition(Number(cup.id));
          results.push({
            id:Number(cup.id),name:String(cup.name || ""),updatedEntries:scoring.updatedCount,
            totalEntries:scoring.totalEntries,final:scoring.final,complete:scoring.complete,
            unresolvedCardIds:scoring.unresolvedCardIds || [],
            message:scoring.skipped ? scoring.reason || "Skipped" :
              scoring.final && scoring.complete ? "Verified final scoring snapshots saved; safe for normal settlement" :
              scoring.final ? "Final match verified; player statistics or links still incomplete" :
              "Waiting for confirmed final match or post-match cutoff",
          });
        } catch (error: any) {
          console.warn(`[gw-score-refresh] GW${gameWeek} competition ${Number(cup.id)} is not ready:`,error?.message||error);
          results.push({ id:Number(cup.id),name:String(cup.name||""),final:false,complete:false,
            message:String(error?.message || "Scoring refresh failed"),unresolvedCardIds:[] });
        }
      }
      return res.json({
        gameWeek, readOnlyAwards:true, refreshed:results.length,
        fullyVerified:results.filter(row=>row.complete && row.final).length,
        results,
        notice:"Entry scores only. No tournament settlement, card unlocks or prizes were issued.",
      });
    } catch (error) {
      console.error("[gw-score-refresh] failed:",error);
      return res.status(500).json({message:"Unable to refresh gameweek entry scores"});
    }
  });

  // Keep Premier League kickoff (fixture_window_start) and scoring cutoffs unchanged.
  const settleSingleCompetition = async (req: any, res: any) => {
    try {
      await ensureCardLockGuard();
      await ensurePrizeAwardSchema();
      await ensureNotificationsSchema();
      const adminId = String(req.authUserId || "");
      if (!(await isAdminUser(adminId))) return res.status(403).json({ message: "Admin access required" });
      const competitionId = Number(req.params.id);
      if (!Number.isInteger(competitionId) || competitionId <= 0) return res.status(400).json({ message: "Valid tournament required" });

      const preview = await storage.getCompetition(competitionId);
      if (!preview) return res.status(404).json({ message: "Tournament not found" });
      // Never rewrite already settled points, award metadata or claimed cards.
      if (String(preview.status) === "completed") return res.json({ success: true, replayed: true, message: "Tournament already settled; all original points and rewards preserved" });
      if (String(preview.status) !== "completed") {
        let scoring = await new ScoreUpdateService(storage).updateCompetition(competitionId);
        // A completed fixture can precede its finalized API-Football player statistics.
        // On manual settlement, retry the provider sync once and rescore; never bypass validation.
        if (scoring.final && !scoring.complete) {
          try {
            const refresh = await runApiFootballSync("completed_stats");
            console.info(`[settlement] API-Football final-stat refresh for competition ${competitionId}: ${refresh.message}`);
            scoring = await new ScoreUpdateService(storage).updateCompetition(competitionId);
          } catch (syncError) {
            console.warn(`[settlement] provider refresh failed for competition ${competitionId}:`, syncError);
          }
        }
        if (scoring.skipped && scoring.reason === "Tournament entries are still open") throw new Error("Tournament entries are still open");
        if (!scoring.final) throw new Error("Gameweek scores are still provisional");
        if (!scoring.complete) {
          const unresolvedIds = Array.isArray(scoring.unresolvedCardIds)
            ? scoring.unresolvedCardIds.map((id: any) => Number(id || 0)).filter((id: number) => id > 0)
            : [];
          let unresolvedLabel = "";
          if (unresolvedIds.length) {
            const unresolvedRows = rowsOf(await db.execute(sql`
              select pc.id, coalesce(p.name,'Unknown player') as name
              from app.player_cards pc
              left join app.players p on p.id=pc.player_id
              where pc.id in (${sql.join(unresolvedIds.map((id: number) => sql`${id}`), sql`, `)})
              order by pc.id
            `));
            unresolvedLabel = unresolvedRows.length
              ? `: ${unresolvedRows.map((row: any) => String(row.name || `card ${row.id}`)).join(", ")}`
              : "";
          }
          return res.status(409).json({ code: "SCORING_NOT_VERIFIED", message: `Settlement blocked: not all player statistics have been verified by API-Football${unresolvedLabel}. A player with zero points is not necessarily missing data. Refresh API-Football completed-fixture statistics and retry. No prizes were issued.`, unresolvedCardIds: unresolvedIds, incompleteCount: unresolvedIds.length, canSettle: false });
        }
      }

      const entries = await storage.getCompetitionEntries(competitionId);
      const ranked = await rankCompetitionEntries(storage, entries);
      if (!ranked.length) return res.status(400).json({ message: "Cannot settle a tournament without entries" });

      const settlement: any = await db.transaction(async (tx) => {
        const competition = rowsOf(await tx.execute(sql`
          select id, name, status::text as status, tier::text as tier, game_week as "gameWeek",
            coalesce(entry_fee, 0)::float as "entryFee", coalesce(platform_fee_rate, case when created_by_user_id is not null then 0.1 else 0 end)::float as "platformFeeRate",
            coalesce(prize_type, 'goods') as "prizeType", coalesce(prize_key, '') as "prizeKey",
            coalesce(prize_description, '') as "prizeDescription", coalesce(visibility, 'public') as visibility, season,
            prize_card_rarity::text as "prizeCardRarity", created_by_user_id as "createdByUserId"
          from app.competitions
          where id = ${competitionId}
          for update
        `))[0];
        if (!competition) throw new Error("Tournament not found");
        if (!["active", "closed", "completed"].includes(String(competition.status))) {
          throw new Error("Tournament must be closed before settlement");
        }
        const alreadyCompleted = String(competition.status) === "completed";
        if (alreadyCompleted) return { replayed: true, prizeVault: false, winnersCount: 0, prizeAward: null, cardLocksReleased: false };

        const lockedEntries = rowsOf(await tx.execute(sql`
          select id, user_id as "userId", coalesce(entry_fee_paid, 0)::float as "entryFeePaid",
            coalesce(total_score, 0)::float as "totalScore", coalesce(prize_amount, 0)::float as "prizeAmount",
            prize_card_id as "prizeCardId", payout_posting_key as "payoutPostingKey", payout_transaction_id as "payoutTransactionId",
            coalesce(tiebreak_meta, '{}'::jsonb) as "tiebreakMeta"
          from app.competition_entries
          where competition_id = ${competitionId}
          order by id
          for update
        `));
        const rankedIds = ranked.map((entry: any) => Number(entry.id)).sort((a: number, b: number) => a - b);
        const lockedIds = lockedEntries.map((entry: any) => Number(entry.id)).sort((a: number, b: number) => a - b);
        if (rankedIds.length !== lockedIds.length || rankedIds.some((id: number, index: number) => id !== lockedIds[index])) {
          throw new Error("Tournament entries changed during settlement; recalculate rankings and retry");
        }

        if (!alreadyCompleted) {
          for (const entry of lockedEntries) {
            const snapshot = asObject(asObject(entry.tiebreakMeta).scoring);
            if (Number(snapshot.version || 0) < 2 || Number(snapshot.gameWeek || 0) !== Number(competition.gameWeek || 0) || !snapshot.final || !snapshot.complete) {
              throw new Error("Final scoring snapshot is missing or incomplete");
            }
            if (toMoney(snapshot.totalScore) !== toMoney(entry.totalScore)) throw new Error("Stored score does not match the final scoring snapshot");
          }
        }

        const paidFees = lockedEntries.reduce((sum: number, entry: any) => sum + toMoney(entry.entryFeePaid), 0);
        const grossPool = toMoney(paidFees || ranked.length * Number(competition.entryFee || 0));
        const prizeType = String(competition.prizeType || "goods").toLowerCase();
        const prizeVault = isOfficialPrizeVaultCompetition(competition);
        const freeCardCup = Number(competition.entryFee || 0) <= 0 && Boolean(competition.prizeCardRarity)
          && String(competition.prizeKey || "").toLowerCase().startsWith("free-");
        const cashPoolEnabled = prizeType === "cash_pool" || prizeType === "goods_plus_cash";
        const nonCashAwardEnabled = !freeCardCup && (prizeVault || ["goods", "goods_plus_cash", "packs", "sponsor_prize"].includes(prizeType));
        let payoutPercentages = [0.6, 0.3, 0.1];

        let sharedEntries = ranked.length;
        let prizeAward: any = null;
        if (prizeVault) {
          const shared = rowsOf(await tx.execute(sql`
            select count(*)::int as count
            from app.competition_entries ce
            join app.competitions c on c.id = ce.competition_id
            where c.game_week = ${Number(competition.gameWeek)}
              and c.season is not distinct from ${competition.season}
              and c.status::text <> 'cancelled'
              and c.tier::text = ${String(competition.tier)}
              and coalesce(c.visibility, 'public') = 'public'
              and coalesce(c.prize_key, '') = 'ladder'
              and c.created_by_user_id is null
          `))[0];
          sharedEntries = Number(shared?.count || 0);
          prizeAward = getActivePrizeForEntries(competition.tier, sharedEntries).activePrize;
        } else if (nonCashAwardEnabled) {
          prizeAward = {
            key: String(competition.prizeKey || `competition-${competitionId}-prize`),
            title: String(competition.prizeDescription || "Tournament prize"),
            value: 0,
            category: prizeType,
          };
        }

        // PRIZE_LADDER_APPROVAL_CASH_V1
        // PRIZE_LADDER_UNDER_MINIMUM_CASH_FALLBACK_V1
        const underMinimumCashFallback = prizeVault && !prizeAward && grossPool > 0;
        const cashPayoutEnabled = cashPoolEnabled || prizeVault;
        if (underMinimumCashFallback) payoutPercentages = [1];
        if (prizeVault) payoutPercentages = [1];
        const feeRate = Math.max(0, Math.min(1, Number(competition.platformFeeRate ?? (competition.createdByUserId ? 0.1 : 0))));
        const prizeValue = prizeAward ? toMoney(prizeAward.value || 0) : 0;
        const cashPrizePool = prizeVault
          ? (underMinimumCashFallback ? toMoney(grossPool * 0.8) : prizeValue)
          : cashPoolEnabled ? toMoney(grossPool - toMoney(grossPool * feeRate)) : 0;
        const platformFee = underMinimumCashFallback
          ? toMoney(grossPool * 0.2)
          : cashPayoutEnabled ? toMoney(Math.max(0,grossPool - cashPrizePool)) : toMoney(Math.max(0, grossPool - prizeValue));
        const prizePool = cashPayoutEnabled ? cashPrizePool : prizeValue;
        if(req.body?.previewOnly===true && !prizeVault) throw new Error("This tournament is not a Prize Ladder. No settlement was performed.");
        let approvedPrizeReview:any=null;
        if(prizeVault) {
          if(toMoney(paidFees)!==grossPool || lockedEntries.some(e=>Number(e.entryFeePaid)<=0))throw new Error("Prize Ladder payment records are incomplete. No payout issued.");
          if(cashPrizePool<=0||cashPrizePool>grossPool)throw new Error("Prize Ladder prize exceeds verified collected fees or has no payable amount. No payout issued.");
          const winner=ranked[0];
          const review={competitionId,competitionName:String(competition.name),gameWeek:Number(competition.gameWeek),
            tier:String(competition.tier),entryCount:ranked.length,sharedEntries,grossPool,platformFee,
            prizeTitle:prizeAward?.title||"80% collected entry fees (minimum not reached)",prizeKey:prizeAward?.key||"cash-fallback",
            cashAmount:cashPrizePool,winnerEntryId:Number(winner.id),winnerUserId:String(winner.userId),winnerPoints:Number(winner.totalScore),
            underMinimumCashFallback};
          // Bind approval to exact results, money, admin and frozen scores.
          const approvalToken=createHash("sha256").update(JSON.stringify({adminId,review,ranked:ranked.map(e=>[Number(e.id),String(e.userId),Number(e.totalScore),e.tiebreak]),locked:lockedEntries.map(e=>{const scoring={...asObject(asObject(e.tiebreakMeta).scoring)};delete scoring.updatedAt;delete scoring.finalizedAt;return [Number(e.id),e.totalScore,scoring];})})).digest("hex");
          if(req.body?.previewOnly===true || req.skipNextGameweekRollover || req.body?.approvalToken!==approvalToken) {
            const user=rowsOf(await tx.execute(sql`select email from app.users where id=${review.winnerUserId}`))[0];
            return {approvalRequired:true,review:{...review,winnerEmail:String(user?.email||"")},approvalToken};
          }
          approvedPrizeReview={...review,approvedBy:adminId,approvalToken};
          if(prizeAward)prizeAward={...prizeAward,originalCategory:prizeAward.category,category:"cash",cashEquivalent:true};
        }

        if (alreadyCompleted && cashPayoutEnabled) {
          for (let index = 0; index < ranked.length; index += 1) {
            const rankedEntry = ranked[index];
            const lockedEntry = lockedEntries.find((entry: any) => Number(entry.id) === Number(rankedEntry.id));
            const payout = toMoney(cashPrizePool * (payoutPercentages[index] || 0));
            const expectedKey = payout > 0 ? tournamentPayoutPostingKey(competitionId, Number(rankedEntry.id)) : null;
            if (!lockedEntry || toMoney(lockedEntry.prizeAmount) !== payout || String(lockedEntry.payoutPostingKey || "") !== String(expectedKey || "")) {
              throw new Error("Completed tournament payout state no longer matches calculated rankings");
            }
          }
        }

        let replayedPostings = 0;
        for (let index = 0; index < ranked.length; index += 1) {
          const rankedEntry = ranked[index];
          const entryId = Number(rankedEntry.id);
          const payout = cashPayoutEnabled ? toMoney(cashPrizePool * (payoutPercentages[index] || 0)) : 0;
          const settlementMeta = {
            ...rankedEntry.tiebreak,
            competitionId,
            gameWeek: Number(competition.gameWeek),
            prizeType,
            prizeVault,
            sharedEntries,
            prizeAward: index === 0 ? prizeAward : null,
            underMinimumCashFallback,
            platformFeeRateApplied: underMinimumCashFallback ? 0.2 : feeRate,
            prizeApproval: index===0 ? approvedPrizeReview : null,
            settledAt: new Date().toISOString(),
          };
          await tx.execute(sql`
            update app.competition_entries
            set rank = ${index + 1}, prize_amount = ${payout},
                tiebreak_meta = jsonb_set(coalesce(tiebreak_meta, '{}'::jsonb), '{settlement}', ${JSON.stringify(settlementMeta)}::jsonb, true)
            where id = ${entryId} and competition_id = ${competitionId}
          `);
          if (payout <= 0) continue;

          const winnerId = String(rankedEntry.userId || "");
          const postingKey = tournamentPayoutPostingKey(competitionId, entryId);
          const posting = await postWalletAmountExactlyOnce(tx, {
            postingKey,
            userId: winnerId,
            amount: payout,
            transactionType: "tournament_payout",
            sourceType: "tournament_settlement",
            description: `Tournament payout competition:${competitionId} rank:${index + 1} entry:${entryId}`,
            actorUserId: adminId,
            reason: `Tournament ${competitionId} rank ${index + 1} cash payout`,
            metadata: { competitionId, entryId, rank: index + 1, grossPool, platformFee, prizePool: cashPrizePool },
            auditAction: "wallet.tournament_payout.completed",
          });
          if (posting.replayed) replayedPostings += 1;
          await tx.execute(sql`
            update app.competition_entries
            set payout_posting_key = ${posting.postingKey},
                payout_transaction_id = ${posting.transactionId},
                payout_completed_at = coalesce(payout_completed_at, now())
            where id = ${entryId} and competition_id = ${competitionId}
          `);
          await createNotificationOnce(tx, {
            userId: winnerId,
            type: index === 0 ? "win" : "runner_up",
            title: prizeVault && index===0 ? `Prize Ladder winner — ${competition.name}` : `Congratulations — #${index + 1} in ${competition.name}`,
            message: underMinimumCashFallback && index===0
              ? `Prize Ladder minimum entry threshold was not reached. Your 80% winner share (N$${payout.toFixed(2)}) has been credited to your Fantasy Arena wallet. You may request a withdrawal.`
              : prizeVault && index===0
                ? `You won ${prizeAward?.title||"the Prize Ladder"}. The cash equivalent of N$${payout.toFixed(2)} has been credited to your Fantasy Arena wallet. You may request a withdrawal.`
                : `Congratulations from the Fantasy Arena Team! You finished #${index + 1} in ${competition.name} with ${toMoney(rankedEntry.totalScore).toFixed(1)} points. N$${payout.toFixed(2)} has been credited to your Fantasy Arena wallet.`,
            dedupeKey: `competition:${competitionId}:entry:${entryId}:cash-congratulations`,
          });
        }

        // FREE_CARD_CUP_AUTO_AWARD_V3_TOP3_CLAIMS
        // Freeze each rarity only once in the award ledger; the member mints
        // later using the stored award (never another draw at claim time).
        let freeCardAward: any = null;
        if (freeCardCup) {
          for (let index = 0; index < Math.min(3, ranked.length); index += 1) {
            const placed = ranked[index];
            const placedEntryId = Number(placed.id);
            const placedUserId = String(placed.userId || "");
            const placedRank = index + 1;
            const rarity = index === 0
              ? String(competition.prizeKey) === "free-weighted-card"
                ? drawFreeCupFirstPrize()
                : String(competition.prizeCardRarity || "rare")
              : "common";
            const oldEntry = lockedEntries.find((entry: any) => Number(entry.id) === placedEntryId);
            const existingCardId = Number(oldEntry?.prizeCardId || 0);
            const placedPrize = {
              key: "free-card-rank-" + placedRank,
              title: "Random " + rarity.charAt(0).toUpperCase() + rarity.slice(1) + " Player Card",
              value: 0, category: "card", rarity, rank: placedRank,
              claimPending: existingCardId <= 0, cardId: existingCardId || null,
            };
            if (index === 0) {
              prizeAward = placedPrize;
              freeCardAward = {rarity,cardId:existingCardId||null,claimed:existingCardId>0};
            }
            await tx.execute(sql`
              update app.competition_entries
              set tiebreak_meta = jsonb_set(coalesce(tiebreak_meta, '{}'::jsonb),
                '{settlement,prizeAward}', ${JSON.stringify(placedPrize)}::jsonb, true)
              where id=${placedEntryId} and competition_id=${competitionId}
            `);
            await tx.execute(sql`
              insert into app.competition_prize_awards
                (competition_id,entry_id,user_id,game_week,rarity,prize_key,prize_title,prize_value,prize_category,status,metadata)
              values
                (${competitionId},${placedEntryId},${placedUserId},${Number(competition.gameWeek)},
                 ${rarity},${String(placedPrize.key)},${String(placedPrize.title)},0,'card',
                 ${existingCardId>0 ? 'claimed' : 'pending_claim'},
                 ${JSON.stringify({rank:placedRank,freeCup:true,oneCardOnly:true,weighted:competition.prizeKey==='free-weighted-card'})}::jsonb)
              on conflict (competition_id,entry_id) do nothing
            `);
            await createNotificationOnce(tx, {
              userId: placedUserId,
              type: index === 0 ? "win" : "runner_up",
              title: "Congratulations — #" + placedRank + " wins a " + rarity.toUpperCase() + " card",
              message: "You finished #" + placedRank + " in " + competition.name + " with "
                + toMoney(placed.totalScore).toFixed(1) + " points. Your "
                + rarity.toUpperCase() + " card is reserved. Open Trophy Cabinet and tap Mint.",
              dedupeKey: "competition:" + competitionId + ":entry:" + placedEntryId + ":free-card-claim-ready",
            });
          }
        }
        let awardRecord: any = freeCardAward ? {
          competitionId, entryId: Number(ranked[0].id), userId: String(ranked[0].userId || ""),
          gameWeek: Number(competition.gameWeek), rarity: freeCardAward.rarity,
          prizeKey: String(prizeAward?.key || "free-card-rank-1"),
          prizeTitle: String(prizeAward?.title || "Random Rare Player Card"),
          prizeValue: 0, prizeCategory: "card",
          status: freeCardAward.claimed ? "claimed" : "pending_claim",
          cardId: freeCardAward.cardId,
        } : null;
        if (prizeVault && prizeAward) {
          // The wallet posting is the award. Do not create a second claimable physical prize.
          awardRecord={competitionId,entryId:Number(ranked[0].id),userId:String(ranked[0].userId),prizeKey:prizeAward.key,prizeTitle:prizeAward.title,prizeValue:cashPrizePool,prizeCategory:"cash",status:"credited"};
        }
        if (nonCashAwardEnabled && prizeAward && !prizeVault) {
          const winner = ranked[0];
          const winnerEntryId = Number(winner.id);
          const winnerUserId = String(winner.userId || "");
          await tx.execute(sql`
            insert into app.competition_prize_awards
              (competition_id, entry_id, user_id, game_week, rarity, prize_key, prize_title, prize_value, prize_category, status, metadata)
            values
              (${competitionId}, ${winnerEntryId}, ${winnerUserId}, ${Number(competition.gameWeek)}, ${String(competition.tier)},
               ${String(prizeAward.key || "prize")}, ${String(prizeAward.title || "Tournament prize")}, ${toMoney(prizeAward.value || 0)},
               ${String(prizeAward.category || prizeType)}, 'pending_claim',
               ${JSON.stringify({ sharedEntries, requiredEntrants: prizeAward.requiredEntrants || null, unlockTarget: prizeAward.unlockTarget || null, prizeVault })}::jsonb)
            on conflict (competition_id, entry_id) do nothing
          `);
          awardRecord = rowsOf(await tx.execute(sql`
            select competition_id as "competitionId", entry_id as "entryId", user_id as "userId", game_week as "gameWeek",
              rarity, prize_key as "prizeKey", prize_title as "prizeTitle", coalesce(prize_value, 0)::float as "prizeValue",
              prize_category as "prizeCategory", status
            from app.competition_prize_awards
            where competition_id = ${competitionId} and entry_id = ${winnerEntryId}
            limit 1
          `))[0];
          if (!awardRecord || String(awardRecord.prizeKey) !== String(prizeAward.key || "prize") || toMoney(awardRecord.prizeValue) !== toMoney(prizeAward.value || 0)) {
            throw new Error("Prize Vault award state no longer matches the unlocked prize");
          }

          const valuedAt = toMoney(awardRecord.prizeValue) > 0 ? `, valued at N$${toMoney(awardRecord.prizeValue).toFixed(2)}` : "";
          await createNotificationOnce(tx, {
            userId: winnerUserId,
            type: "win",
            title: `Congratulations — you won ${awardRecord.prizeTitle}`,
            message: `Congratulations from the Fantasy Arena Team! You won ${competition.name} with ${toMoney(winner.totalScore).toFixed(1)} points and earned ${awardRecord.prizeTitle}${valuedAt}. Next steps: open My Teams & Prizes and start the prize claim; confirm your contact and delivery details; complete any required identity and age verification; then wait for Fantasy Arena to confirm prize availability and fulfilment. If the advertised prize is unavailable, an equivalent prize or approved equivalent value may be offered, subject to availability.`,
            dedupeKey: `competition:${competitionId}:entry:${winnerEntryId}:prize-congratulations`,
          });
        }

        await tx.execute(sql`
          update app.competitions
          set status = 'completed', platform_fee_total = ${platformFee}, prize_pool_total = ${prizePool}
          where id = ${competitionId}
        `);
        await tx.execute(sql`
          delete from app.card_locks
          where reason = 'competition' and ref_id = ${String(competitionId)}
        `);
        await tx.execute(sql`
          insert into app.audit_logs (user_id, action, meta)
          values (${adminId}, 'admin.tournament.settled', ${JSON.stringify({ competitionId, grossPool, platformFee, prizePool, prizeType, prizeVault, sharedEntries, prizeAward: awardRecord, cardLocksReleased: true, replayedPostings })}::jsonb)
        `);

        return {
          grossPool,
          platformFee,
          prizePool,
          prizeType,
          prizeVault,
          underMinimumCashFallback,
          sharedEntries,
          prizeAward: awardRecord,
          winnersCount: cashPayoutEnabled ? Math.min(payoutPercentages.filter(value=>value>0).length,ranked.length) : freeCardCup ? Math.min(3,ranked.length) : awardRecord ? 1 : 0,
          replayedPostings,
          replayed: alreadyCompleted,
        };
      });

      if(settlement.approvalRequired) return res.status(req.body?.previewOnly===true?200:409).json({success:false,code:"PRIZE_APPROVAL_REQUIRED",message:"Review the exact Prize Ladder winner and cash amount before approving settlement.",...settlement});
      let nextGameweek: any = null;
      if (!req.skipNextGameweekRollover) {
        try {
          nextGameweek = await openNextGameweekIfComplete(Number(preview.gameWeek || 0));
        } catch (rolloverError) {
          console.error("[gw-rollover] Settlement completed but next week could not be opened:", rolloverError);
          nextGameweek = { status: "error", opened: 0, gameWeek: Number(preview.gameWeek || 0) + 1 };
        }
      }
      let breakNotice: any = null;
      if (!req.skipNextGameweekRollover) {
        try {
          breakNotice = await notifyGw10EntrantsSettlementIfSettled(Number(preview.gameWeek || 0));
        } catch (noticeError) {
          console.error("[gw10-break] Tournament settled but break notification could not be sent:", noticeError);
        }
      }
      return res.json({
        success: true,
        nextGameweek,
        breakNotice,
        message: settlement.replayed
          ? "Tournament settlement already completed and verified"
          : settlement.prizeVault
            ? "Prize Ladder settled and cash equivalent credited to the winner’s wallet"
            : "Tournament settled with final scoring snapshots and exactly-once rewards",
        winner: ranked[0] || null,
        winnersCount: settlement.winnersCount,
        settlement,
      });
    } catch (error: any) {
      const message = error?.message || "Failed to settle tournament";
      const validationMessages = [
        "Tournament must be closed before settlement",
        "Cannot settle a tournament without entries",
        "Tournament entries changed during settlement; recalculate rankings and retry",
        "Completed tournament payout state no longer matches calculated rankings",
        "Prize Vault award state no longer matches the unlocked prize",
        "Tournament entries are still open",
        "Gameweek scores are still provisional",
        "Final scoring is incomplete for one or more cards",
        "Final scoring snapshot is missing or incomplete",
        "Stored score does not match the final scoring snapshot",
      ];
      const status = message === "Tournament not found" ? 404 : validationMessages.includes(message) ? 400 : 500;
      if (status === 500) console.error("Failed to settle competition atomically:", error);
      return res.status(status).json({ message });
    }
  };
  app.post("/api/admin/competitions/settle/:id", requireAuth, settleSingleCompetition);

  // Settle a whole gameweek. Existing per-tournament scoring, provider checks,
  // wallet idempotency and prize claims remain authoritative for entered cups.
  // Empty tournaments can be completed after their own settlement cutoff,
  // without inventing a score, winner or payout.
  app.post("/api/admin/competitions/settle-gameweek/:gameWeek", requireAuth, async (req: any, res) => {
    try {
      const adminId = String(req.authUserId || "");
      if (!(await isAdminUser(adminId))) return res.status(403).json({ message: "Admin access required" });
      const gameWeek = Number(req.params.gameWeek);
      if (!Number.isInteger(gameWeek) || gameWeek < 1 || gameWeek > 38) {
        return res.status(400).json({ message: "Valid gameweek between 1 and 38 required" });
      }
      const cups = rowsOf(await db.execute(sql`
        select c.id, c.name, c.status::text as status, c.end_date as "endDate",
          c.prize_key as "prizeKey", c.created_by_user_id as "createdByUserId", count(ce.id)::integer as "entryCount"
        from app.competitions c
        left join app.competition_entries ce on ce.competition_id=c.id
        where c.game_week=${gameWeek} and c.name not like '[TEST]%'
          and c.status::text <> 'cancelled'
        group by c.id
        order by c.id
      `));
      const results: Array<{ id: number; name: string; result: string; message: string; code?: string; cutoffAt?: string; unresolvedCardIds?: number[]; entryCount?: number }> = [];
      const [fixtures, officialBootstrap] = await Promise.all([
        fplApi.fixturesLive().catch(() => []), fplApi.bootstrap().catch(() => ({events:[],teams:[]})),
      ]);
      const deadlineTime = (Array.isArray(officialBootstrap?.events) ? officialBootstrap.events : [])
        .find((event: any) => Number(event?.id) === gameWeek)?.deadline_time;
      let confirmedFinalFixtureIds = await loadVerifiedFinalFixtureIds(gameWeek, fixtures, officialBootstrap);
      // An official match can have finished while the FPL finished flag or
      // saved provider round/status lags. On an explicit admin settlement,
      // refresh the authoritative API-Football fixture feed ONCE before
      // returning a misleading "unfinished" result. This never issues awards
      // or overrides required verified player statistics.
      const unconfirmedPastFixtures = fixtures.filter((fixture: any) => (
        Number(fixture?.event) === gameWeek &&
        fixture?.finished !== true &&
        Number.isFinite(Date.parse(String(fixture?.kickoff_time || ""))) &&
        Date.parse(String(fixture?.kickoff_time)) < Date.now() - 3 * 3600_000 &&
        !confirmedFinalFixtureIds.has(Number(fixture?.id || 0))
      ));
      if (unconfirmedPastFixtures.length) {
        try {
          const refresh = await runApiFootballSync("fixtures");
          console.info(`[settlement] refreshed GW${gameWeek} completed-match evidence: ${refresh.message}`);
          confirmedFinalFixtureIds = await loadVerifiedFinalFixtureIds(gameWeek, fixtures, officialBootstrap);
        } catch (error) {
          console.warn(`[settlement] GW${gameWeek} provider FT refresh unavailable; keeping settlement blocked:`, error);
        }
      }

      for (const cup of cups) {
        const id = Number(cup.id);
        const name = String(cup.name || "Tournament");
        if (String(cup.status) === "completed") {
          results.push({ id, name, result: "already_completed", message: "Existing settlement and prizes preserved" });
          continue;
        }
        const readiness = gameweekSettlementReadiness(fixtures, gameWeek, cup.endDate, Date.now(), {
          deadlineTime, confirmedFinalFixtureIds, useFixtureCutoff: !cup.createdByUserId,
        });
        if (!readiness.ready) {
          results.push({ id, name, result: "blocked", message: readiness.message, code: readiness.code, cutoffAt: readiness.cutoffAt || String(cup.endDate || "") });
          continue;
        }
        if (Number(cup.entryCount || 0) === 0) {
          try {
            const settled = await db.transaction(async (tx) => {
              const locked = rowsOf(await tx.execute(sql`
                select id, status::text as status, end_date as "endDate"
                from app.competitions where id=${id} for update
              `))[0];
              if (!locked || String(locked.status) === "cancelled") throw new Error("Tournament no longer eligible");
              if (String(locked.status) === "completed") return false;
              if (!["open", "active", "closed"].includes(String(locked.status))) throw new Error("Tournament is not ready");
              if (!gameweekSettlementReadiness(fixtures, gameWeek, locked.endDate, Date.now(), {
                deadlineTime, confirmedFinalFixtureIds, useFixtureCutoff: !cup.createdByUserId,
              }).ready) throw new Error("Eligible in-week Premier League matches are not all verified finished");
              const entries = rowsOf(await tx.execute(sql`select id from app.competition_entries where competition_id=${id} limit 1`));
              if (entries.length) throw new Error("An entry was added; retry the normal settlement");
              await tx.execute(sql`update app.competitions set status='completed',platform_fee_total=0,prize_pool_total=0 where id=${id}`);
              await tx.execute(sql`delete from app.card_locks where reason='competition' and ref_id=${String(id)}`);
              await tx.execute(sql`insert into app.audit_logs(user_id,action,meta)
                values(${adminId},'admin.tournament.empty_settled',${JSON.stringify({competitionId:id,gameWeek,empty:true})}::jsonb)`);
              return true;
            });
            results.push({ id, name, result: settled ? "settled_empty" : "already_completed", message: "No entries; closed without rewards" });
          } catch (error: any) {
            results.push({ id, name, result: "blocked", message: String(error?.message || "Could not settle empty tournament") });
          }
          continue;
        }

        if(String(cup.prizeKey||"").toLowerCase()==="ladder"&&!cup.createdByUserId){
          results.push({id,name,result:"blocked",code:"PRIZE_APPROVAL_REQUIRED",message:"Open this tournament to review the winner and cash equivalent, then approve settlement individually.",entryCount:Number(cup.entryCount||0)});
          continue;
        }
        const captured = {
          statusCode: 200, payload: null as any,
          status(code: number) { this.statusCode = code; return this; },
          json(payload: any) { this.payload = payload; return this; },
        };
        const childRequest = Object.create(req);
        childRequest.body={};
        childRequest.params = { ...req.params, id: String(id) };
        childRequest.skipNextGameweekRollover = true;
        await settleSingleCompetition(childRequest, captured);
        results.push({
          id, name,
          result: captured.statusCode < 300 && captured.payload?.success ? "settled" : "blocked",
          message: String(captured.payload?.message || "Settlement failed"),
          code: String(captured.payload?.code || ""),
          unresolvedCardIds: Array.isArray(captured.payload?.unresolvedCardIds) ? captured.payload.unresolvedCardIds : [],
          entryCount: Number(cup.entryCount || 0),
        });
      }
      const failed = results.filter(row => row.result === "blocked").length;
      let nextGameweek: any = { status: "settlement_incomplete", opened: 0, gameWeek: gameWeek + 1 };
      if (failed === 0) {
        try {
          nextGameweek = await openNextGameweekIfComplete(gameWeek);
        } catch (rolloverError) {
          console.error("[gw-rollover] Settlement completed but next week could not be opened:", rolloverError);
          nextGameweek = { status: "error", opened: 0, gameWeek: gameWeek + 1 };
        }
      }
      let breakNotice: any = null;
      if (failed === 0) {
        try {
          breakNotice = await notifyGw10EntrantsSettlementIfSettled(gameWeek);
        } catch (noticeError) {
          console.error("[gw10-break] Gameweek settled but international-break notifications could not be queued:", noticeError);
        }
      }
      return res.status(failed ? 207 : 200).json({
        success: failed === 0, gameWeek, total: results.length, blocked: failed, nextGameweek, breakNotice,
        settled: results.filter(row => row.result === "settled" || row.result === "settled_empty").length,
        results,
      });
    } catch (error: any) {
      console.error("Gameweek settlement failed", error);
      return res.status(500).json({ message: "Unable to run gameweek settlement" });
    }
  });
}

