import assert from 'node:assert/strict';import {build} from 'esbuild';import {mkdtemp,rm,readFile} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';import {PGlite} from '@electric-sql/pglite';import {PgDialect} from 'drizzle-orm/pg-core';import ts from 'typescript';
const temp=await mkdtemp(path.join(tmpdir(),'current-pl-rewards-')),pg=new PGlite(),dialect=new PgDialect();
try{
 const now=new Date(),season=now.getUTCFullYear()-(now.getUTCMonth()<6?1:0);
 const names=['Current Keeper','Current Defender','Current Midfielder','Current Forward','Harvey Cartwright','Unflagged Departure','Season Reused Name','On Loan Player','Transferred Player','Stale Squad Player'];
 const players=names.map((name,i)=>({id:i+1,name,team:'Arsenal',position:['GK','DEF','MID','FWD'][i%4],fplId:i+101,code:i+1001}));
 const elements=players.slice(0,4).map(p=>({id:p.fplId,code:p.code,first_name:p.name.split(' ')[0],second_name:p.name.split(' ').slice(1).join(' '),web_name:p.name,team:1,element_type:['GK','DEF','MID','FWD'].indexOf(p.position)+1}));
 // Reused numeric FPL IDs must never turn an old identity into a current player.
 elements.push({id:players[4].fplId,code:99991,first_name:'Different',second_name:'Footballer',web_name:'Different Footballer',team:1,element_type:1});
 for(const p of players.slice(6))elements.push({id:p.fplId,code:p.code,first_name:p.name.split(' ')[0],second_name:p.name.split(' ').slice(1).join(' '),web_name:p.name,team:1,element_type:['GK','DEF','MID','FWD'].indexOf(p.position)+1});
 while(elements.length<305){const i=elements.length;elements.push({id:10000+i,code:20000+i,first_name:'Roster',second_name:'Player '+i,web_name:'Roster Player '+i,team:i%20+1,element_type:i%4+1});}
 const teams=Array.from({length:20},(_,i)=>({id:i+1,name:i?'Club '+i:'Arsenal'}));
 let bootstrap={elements,teams};let directory=players.map(p=>({apiPlayerId:500+p.id,season,apiTeamId:1,name:p.name,firstName:'',lastName:'',team:p.team,position:p.position,active:true,updatedAt:now.toISOString()}));
 directory.find(p=>p.apiPlayerId===507).season=season-1;
 directory.find(p=>p.apiPlayerId===510).updatedAt=new Date(Date.now()-72*3600000).toISOString();
 globalThis.__mintFixture={bootstrap:()=>bootstrap,directory:()=>directory,season};
 await pg.exec(`CREATE SCHEMA app;
 CREATE TABLE app.users(id varchar(255) PRIMARY KEY,created_at timestamptz);
 CREATE TABLE app.players(id integer PRIMARY KEY,name text,team text,position text,league text,status text,fpl_id int,code int,web_name text,overall int default 50,image_url text,photo text);
 CREATE TABLE app.player_provider_identities(player_id integer PRIMARY KEY,api_player_id integer,verified_at timestamptz default now());
 CREATE TABLE app.api_football_fixtures(home_team_id int,away_team_id int,league_id int,season int);
 CREATE TABLE app.api_football_players(api_player_id int,api_team_id int,season int,active boolean,updated_at timestamptz);
 CREATE TABLE app.api_football_transfers(api_player_id int,to_team_id int,transfer_date date,updated_at timestamptz);
 CREATE TABLE app.real_life_player_loans(app_player_id int,active boolean);
 CREATE TABLE app.player_cards(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,player_id int REFERENCES app.players(id),owner_id varchar(255),rarity text,serial_id text,serial_number int,max_supply int,level int,xp int,decisive_score int,last_5_scores jsonb,for_sale boolean,price real,acquired_at timestamptz default now());
 CREATE TABLE app.notifications(user_id text,type text,title text,message text);
 CREATE TABLE app.card_locks(card_id int,expires_at timestamptz,reason text default 'security_review',ref_id text);
 CREATE TABLE app.auctions(card_id int,status text);
 CREATE TABLE app.swap_offers(offered_card_id int,requested_card_id int,status text);
 CREATE TABLE app.card_loans(card_id int,status text);
 CREATE TABLE app.lineups(user_id text,card_ids jsonb,captain_id int);
 CREATE TABLE IF NOT EXISTS app.competitions(id integer PRIMARY KEY,name text,status text,tier text,entry_fee real,prize_key text);
 CREATE TABLE app.competition_entries(id integer PRIMARY KEY,user_id text,rank int,prize_card_id int,competition_id int,tiebreak_meta jsonb,lineup_card_ids jsonb);
 CREATE TABLE app.common_card_reward_choices(id serial PRIMARY KEY,user_id text,competition_entry_id int UNIQUE,status text default 'pending',replacement_card_id int,replaced_card_id int,created_at timestamptz default now(),resolved_at timestamptz);
 CREATE TABLE app.audit_logs(user_id text,action text,meta jsonb);
 INSERT INTO app.users VALUES('weekly',now()-interval '30 days'),('prize',now()-interval '30 days');`);
 for(let i=1;i<=20;i++)await pg.query('INSERT INTO app.api_football_fixtures VALUES($1,$2,39,$3)',[i,i%20+1,season]);
 for(const p of players){await pg.query("INSERT INTO app.players(id,name,team,position,league,status,fpl_id,code,web_name) VALUES($1,$2,$3,$4,'Premier League','a',$5,$6,$2)",[p.id,p.name,p.team,p.position,p.fplId,p.code]);}
 await pg.exec("UPDATE app.players SET status='i' WHERE id=3; INSERT INTO app.real_life_player_loans VALUES(8,true);");
 await pg.query("INSERT INTO app.api_football_transfers VALUES(509,999,current_date,now())");
 for(const p of directory)await pg.query('INSERT INTO app.api_football_players VALUES($1,$2,$3,$4,$5)',[p.apiPlayerId,p.apiTeamId,p.season,p.active,p.updatedAt]);
 // Freeze the recovery-window fixture, not the production deadline or live clock.
 let recoveryFixtureNow='2026-11-30T12:00:00Z';
 const fixtureSql=statement=>{const query=dialect.sqlToQuery(statement);if(query.sql.includes('WITH account AS')&&query.sql.includes('app.weekly_reward_recovery'))query.sql=query.sql.replaceAll('now()',`TIMESTAMPTZ '${recoveryFixtureNow}'`);return query;};
 const execute=async statement=>{const query=fixtureSql(statement);return pg.query(query.sql,query.params);};
 const db={execute,transaction:fn=>pg.transaction(async tx=>fn({execute:statement=>{const query=fixtureSql(statement);return tx.query(query.sql,query.params);}}))};globalThis.__mintFixture.db=db;
 const stubs={notifications:'export const ensureNotificationsSchema=async()=>{};export const createNotificationOnce=async()=>true;',db:'export const db=globalThis.__mintFixture.db;',fpl:'export const fplApi={mintBootstrap:async()=>globalThis.__mintFixture.bootstrap()};',directory:`export const apiFootballSeasonNow=()=>globalThis.__mintFixture.season;export const apiFootballPhotoUrl=(id)=>id>0?'https://media.api-sports.io/football/players/'+id+'.png':'';export const loadApiFootballPlayerDirectory=async()=>globalThis.__mintFixture.directory();export const resolveApiFootballPlayer=(p,dir)=>dir.find(x=>x.name.toLowerCase()===p.name.toLowerCase()&&x.team===p.team)||null;`};
 await build({entryPoints:['server/services/currentPremierLeagueMintPool.ts','server/services/dailyLoginReward.ts','server/services/freeCupPrizes.ts','server/services/commonCollectionPolicy.ts','server/services/commonCollectionCapSchema.ts','server/services/commonEntryPolicy.ts','server/services/weeklyRewardOutageRecovery.ts'],outdir:temp,outbase:'.',outExtension:{'.js':'.mjs'},bundle:true,platform:'node',format:'esm',plugins:[{name:'mint-fixtures',setup(b){for(const [filter,name] of [[/\/notifications\.js$/,'notifications'],[/\/db\.js$/,'db'],[/\/fplApi\.js$/,'fpl'],[/\/apiFootballPlayerDirectory\.js$/,'directory']])b.onResolve({filter},args=>args.importer.includes('node_modules')?undefined:({path:name,namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:stubs[a.path],loader:'js'}));}}]});
 const {currentPremierLeagueMintIds,currentPremierLeagueOwnedIds}=await import(path.join(temp,'server/services/currentPremierLeagueMintPool.mjs'));const {claimDailyLoginReward}=await import(path.join(temp,'server/services/dailyLoginReward.mjs'));
 assert.deepEqual((await currentPremierLeagueMintIds(db)).sort(),[1,2,3,4]); // Injury does not mean departure.
 // An owned injured or suspended footballer can remain on the official roster
 // even when the provider's active squad record is temporarily missing.
 const initialDirectory=directory;
 const midfielder=elements.find(e=>e.id===players[2].fplId);
 const defender=elements.find(e=>e.id===players[1].fplId);
 midfielder.status='i';defender.status='s';
 directory=directory.filter(p=>![502,503].includes(p.apiPlayerId));
 const keepEligible=await currentPremierLeagueOwnedIds(db);
 assert(keepEligible.includes(2)&&keepEligible.includes(3));
 assert(!keepEligible.includes(5)&&!keepEligible.includes(6)&&!keepEligible.includes(8)&&!keepEligible.includes(9));
 assert.deepEqual((await currentPremierLeagueMintIds(db)).sort(),[1,4]);
 midfielder.status='u';midfielder.news='Knee injury - recovering after surgery';
 assert((await currentPremierLeagueOwnedIds(db)).includes(3));
 midfielder.news='Transferred outside the Premier League';
 assert(!(await currentPremierLeagueOwnedIds(db)).includes(3));
 delete midfielder.status;delete midfielder.news;delete defender.status;
 directory=initialDirectory;

 let result=await claimDailyLoginReward('weekly');assert(result.claimed);assert([1,2,3,4].includes(result.card.playerId));const issuedId=result.card.id;

 // Common cap: replace exactly one owned/unprotected card atomically and retain progression.
 const {claimWeeklyCommonReward}=await import(path.join(temp,'server/services/dailyLoginReward.mjs'));
 const {reduceCommonCollection}=await import(path.join(temp,'server/services/commonCollectionPolicy.mjs'));
 await pg.exec("INSERT INTO app.users VALUES('capped',now()-interval '30 days'),('reduce',now()-interval '30 days')");
 for(let i=0;i<10;i++)await pg.query("INSERT INTO app.player_cards(player_id,owner_id,rarity,level,xp,for_sale) VALUES(5,'capped','common',4,123,false)");
 const sources=(await pg.query("SELECT id FROM app.player_cards WHERE owner_id='capped' ORDER BY id")).rows;
 let blocked=await claimWeeklyCommonReward('capped');assert.equal(blocked.claimed,false);assert.equal(blocked.cap,10);
 await assert.rejects(claimWeeklyCommonReward('capped',issuedId),/unlisted Common/);
 await pg.query("INSERT INTO app.card_locks VALUES($1,null)",[sources[0].id]);
 await assert.rejects(claimWeeklyCommonReward('capped',sources[0].id),/protected use/);
 assert.equal((await pg.query("SELECT count(*)::int n FROM app.daily_login_rewards WHERE user_id='capped'")).rows[0].n,0);
 await pg.exec("DELETE FROM app.card_locks");
 const replacement=await claimWeeklyCommonReward('capped',sources[0].id);
 assert.equal(replacement.claimed,true);assert.equal(replacement.card.player.position,'GK');assert.equal(replacement.card.rarity,'common');assert.equal(replacement.card.level,4);assert.equal(replacement.card.xp,123);
 assert.equal((await pg.query("SELECT count(*)::int n FROM app.player_cards WHERE owner_id='capped'")).rows[0].n,10);
 assert.equal((await pg.query('SELECT owner_id FROM app.player_cards WHERE id=$1',[sources[0].id])).rows[0].owner_id,null);
 assert.equal((await claimWeeklyCommonReward('capped',sources[1].id)).card.id,replacement.card.id);
 // Burn selection must retain two complete teams, validate ownership and roll back on failure.
 for(const id of [1,1,2,2,2,2,3,3,4,4,1])await pg.query("INSERT INTO app.player_cards(player_id,owner_id,rarity,level,xp,for_sale) VALUES($1,'reduce','common',1,0,false)",[id]);
 const reductionCards=(await pg.query("SELECT id,player_id FROM app.player_cards WHERE owner_id='reduce' ORDER BY id")).rows;
 await assert.rejects(reduceCommonCollection('reduce',[reductionCards.find(c=>c.player_id===3).id]),/Keep two GK/);
 assert.equal((await pg.query("SELECT count(*)::int n FROM app.player_cards WHERE owner_id='reduce'")).rows[0].n,11);
 await assert.rejects(reduceCommonCollection('reduce',[issuedId]),/Only your/);
 await assert.rejects(reduceCommonCollection('reduce',reductionCards.slice(0,9).map(c=>c.id),true),/exactly 10/);
 await assert.rejects(reduceCommonCollection('reduce',[issuedId,...reductionCards.slice(1,10).map(c=>c.id)],true),/exactly 10/);
 const keepIds=reductionCards.slice(1).map(c=>c.id);
 await pg.query("INSERT INTO app.lineups VALUES('reduce',$1::jsonb,$2)",[JSON.stringify([reductionCards[0].id,keepIds[0]]),reductionCards[0].id]);
 const {getCommonCollectionPlan}=await import(path.join(temp,'server/services/commonCollectionPolicy.mjs'));
 assert.equal((await getCommonCollectionPlan('reduce')).cards.find(c=>c.id===reductionCards[0].id).blocked,false,'A saved draft must not block reduction');
 assert.equal((await getCommonCollectionPlan('reduce')).cards.find(c=>c.id===reductionCards[0].id).replacementBlocked,true,'A saved draft still needs explicit clearing before ordinary replacement');
 await pg.exec("INSERT INTO app.competitions VALUES(776,'Old Common','completed','common',0,'free-common')");
 await pg.query("INSERT INTO app.card_locks(card_id,expires_at,reason,ref_id) VALUES($1,null,'competition','776')",[reductionCards[0].id]);
 assert.equal((await getCommonCollectionPlan('reduce')).cards.find(c=>c.id===reductionCards[0].id).blocked,false,'A completed-tournament lock must not prevent reduction');
 await pg.exec("DELETE FROM app.card_locks; DELETE FROM app.competitions WHERE id=776");

 await pg.exec("INSERT INTO app.competitions VALUES(777,'Active Common','open','common',0,'free-common')");
 await pg.query("INSERT INTO app.competition_entries(id,user_id,competition_id,lineup_card_ids) VALUES(778,'reduce',777,$1::jsonb)",[JSON.stringify([reductionCards[0].id])]);
 assert.equal((await getCommonCollectionPlan('reduce')).cards.find(c=>c.id===reductionCards[0].id).blocked,true,'Submitted entry must stay protected even without a lock row');
 await assert.rejects(reduceCommonCollection('reduce',keepIds,true),/protected use/);
 await pg.exec("DELETE FROM app.competition_entries WHERE id=778; DELETE FROM app.competitions WHERE id=777");

 const keepTeams=[[keepIds[0],keepIds[1],keepIds[5],keepIds[7],keepIds[2]],[keepIds[9],keepIds[3],keepIds[6],keepIds[8],keepIds[4]]];
 await assert.rejects(reduceCommonCollection('reduce',keepIds,true,[keepTeams[0],keepTeams[0]]),/ten different cards/);
 const wrongSlots=keepTeams.map(team=>[...team]);[wrongSlots[0][0],wrongSlots[0][1]]=[wrongSlots[0][1],wrongSlots[0][0]];
 await assert.rejects(reduceCommonCollection('reduce',keepIds,true,wrongSlots),/needs GK/);
 const keeperUtility=keepTeams.map(team=>[...team]);[keeperUtility[1][0],keeperUtility[0][4]]=[keeperUtility[0][4],keeperUtility[1][0]];
 await assert.rejects(reduceCommonCollection('reduce',keepIds,true,keeperUtility),/needs UTILITY/);
 assert.equal((await pg.query("SELECT count(*)::int n FROM app.player_cards WHERE owner_id='reduce'")).rows[0].n,11);
 // The picker must identify the same ineligible card that the transaction rejects.
 const invalidCardId=keepTeams[1][0];
 await pg.query("UPDATE app.player_cards SET player_id=5 WHERE id=$1",[invalidCardId]);
 const invalidPlan=await getCommonCollectionPlan('reduce');
 assert.equal(invalidPlan.eligibilityVerified,true);
 assert.equal(invalidPlan.cards.find(c=>c.id===invalidCardId).eligible,false);
 assert.equal(invalidPlan.cards.find(c=>c.id===keepTeams[0][0]).eligible,true);
 await assert.rejects(reduceCommonCollection('reduce',keepIds,true,keepTeams),/Team 2, GK: Harvey Cartwright.*No cards were sacrificed/);
 assert.equal((await pg.query("SELECT count(*)::int n FROM app.player_cards WHERE owner_id='reduce'")).rows[0].n,11);
 await pg.query("UPDATE app.player_cards SET player_id=1 WHERE id=$1",[invalidCardId]);
 const savedBootstrap=bootstrap;bootstrap=null;
 const unverifiedPlan=await getCommonCollectionPlan('reduce');
 assert.equal(unverifiedPlan.eligibilityVerified,false);
 assert.equal(unverifiedPlan.cards.find(c=>c.id===invalidCardId).eligible,undefined);
 await assert.rejects(reduceCommonCollection('reduce',keepIds,true,keepTeams),/eligibility could not be verified.*No cards were sacrificed/);
 assert.equal((await pg.query("SELECT count(*)::int n FROM app.player_cards WHERE owner_id='reduce'")).rows[0].n,11);
 bootstrap=savedBootstrap;
 await reduceCommonCollection('reduce',keepIds,true,keepTeams);
 const savedTeams=(await pg.query("SELECT meta->'teamCardIds' as teams FROM app.audit_logs WHERE user_id='reduce' AND action='collection.common_limit.sacrificed'")).rows[0].teams;
 assert.deepEqual(savedTeams,keepTeams);
 const draftAfter=(await pg.query("SELECT card_ids,captain_id FROM app.lineups WHERE user_id='reduce'")).rows[0];
 assert.deepEqual(draftAfter.card_ids,[keepIds[0]]);assert.equal(draftAfter.captain_id,null);
 console.log('Draft/entry protection tests passed: saved drafts can be reduced, submitted entries stay protected, and burned draft IDs/captain are cleared.');
 assert.deepEqual((await pg.query("SELECT id FROM app.player_cards WHERE owner_id='reduce' ORDER BY id")).rows.map(c=>c.id),keepIds);
 assert.equal((await pg.query('SELECT owner_id FROM app.player_cards WHERE id=$1',[reductionCards[0].id])).rows[0].owner_id,null);
 assert.equal((await pg.query("SELECT count(*)::int n FROM app.player_cards WHERE owner_id='reduce'")).rows[0].n,10);
 // Collection-only recovery for impossible squads: no eligibility bypass in normal mode.
 await pg.exec("INSERT INTO app.users VALUES('impossible',now()-interval '30 days'),('possible',now()-interval '30 days')");
 for(const playerId of [1,1,2,2,3,3,4,4,2,5,6])await pg.query("INSERT INTO app.player_cards(player_id,owner_id,rarity,level,xp,for_sale) VALUES($1,'impossible','common',1,0,false)",[playerId]);
 for(const playerId of [1,1,2,2,3,3,4,4,2,3,6])await pg.query("INSERT INTO app.player_cards(player_id,owner_id,rarity,level,xp,for_sale) VALUES($1,'possible','common',1,0,false)",[playerId]);
 const impossible=await getCommonCollectionPlan('impossible');
 assert.equal(impossible.eligibilityVerified,true);assert.equal(impossible.canKeepTwoTeams,false);
 const impossibleKeep=impossible.cards.slice(0,10).map(c=>c.id);
 const possible=await getCommonCollectionPlan('possible');
 assert.equal(possible.canKeepTwoTeams,true);
 await assert.rejects(reduceCommonCollection('possible',possible.cards.slice(0,10).map(c=>c.id),true,undefined,true),/can form two valid teams/);
 await assert.rejects(reduceCommonCollection('impossible',impossibleKeep.slice(0,9),true,undefined,true),/exactly 10/);
 await assert.rejects(reduceCommonCollection('impossible',impossibleKeep,true),/Keep two GK/);
 await pg.query("INSERT INTO app.card_locks(card_id,expires_at,reason) VALUES($1,null,'security_review')",[impossible.cards[10].id]);
 await assert.rejects(reduceCommonCollection('impossible',impossibleKeep,true,undefined,true),/protected use/);
 await pg.exec("DELETE FROM app.card_locks");
 const beforeFallback=(await pg.query("SELECT count(*)::int n FROM app.player_cards WHERE owner_id='impossible'")).rows[0].n;assert.equal(beforeFallback,11);
 await reduceCommonCollection('impossible',impossibleKeep,true,undefined,true);
 assert.deepEqual((await pg.query("SELECT id FROM app.player_cards WHERE owner_id='impossible' ORDER BY id")).rows.map(c=>c.id),impossibleKeep);
 console.log('Impossible squad fallback verified: exact ten, normal-mode and protected-card enforcement, feasible-account denial, and explicit collection-only confirmation.');
 // Expired November rewards offer the same opt-in replacement at ten.
 await pg.exec("ALTER TABLE app.users ADD COLUMN is_banned boolean default false; INSERT INTO app.users VALUES('recovery','2026-10-30T12:00:00Z',false)");
 for(let i=0;i<11;i++)await pg.query("INSERT INTO app.player_cards(player_id,owner_id,rarity,level,xp,for_sale) VALUES(5,'recovery','common',6,250,false)");
 const {getOutageRecoveryStatus,claimOutageWeeklyCard}=await import(path.join(temp,'server/services/weeklyRewardOutageRecovery.mjs'));
 recoveryFixtureNow='2026-12-10T12:00:00Z';
 assert.equal((await getOutageRecoveryStatus('recovery')).pendingWindows.length,0,'expired recovery stays closed');
 recoveryFixtureNow='2026-11-30T12:00:00Z';
 const recoveryStatus=await getOutageRecoveryStatus('recovery');assert(recoveryStatus.pendingWindows.length>0);
 const recoveryWindow=recoveryStatus.pendingWindows[0];
 await assert.rejects(claimOutageWeeklyCard('recovery',recoveryWindow),/Choose your 10/);
 const recoverySources=(await pg.query("SELECT id FROM app.player_cards WHERE owner_id='recovery' ORDER BY id")).rows.map(c=>c.id);
 await pg.query('UPDATE app.player_cards SET owner_id=null WHERE id=$1',[recoverySources[10]]);
 await assert.rejects(claimOutageWeeklyCard('recovery',recoveryWindow),/Select a Common card/);
 await assert.rejects(claimOutageWeeklyCard('recovery',recoveryWindow,issuedId),/unlisted Common/);
 await pg.query('INSERT INTO app.card_locks VALUES($1,null)',[recoverySources[0]]);
 await assert.rejects(claimOutageWeeklyCard('recovery',recoveryWindow,recoverySources[0]),/protected use/);
 await pg.exec('DELETE FROM app.card_locks');
 const recoveryRoster=bootstrap;bootstrap=null;
 await assert.rejects(claimOutageWeeklyCard('recovery',recoveryWindow,recoverySources[0]),/No card was minted/);bootstrap=recoveryRoster;
 assert.equal((await pg.query("SELECT count(*)::int n FROM app.weekly_reward_recovery WHERE user_id='recovery'")).rows[0].n,0);
 assert.equal((await pg.query('SELECT owner_id FROM app.player_cards WHERE id=$1',[recoverySources[0]])).rows[0].owner_id,'recovery');
 const recovered=await claimOutageWeeklyCard('recovery',recoveryWindow,recoverySources[0]);assert.equal(recovered.claimed,true);
 const recoveredCard=(await pg.query('SELECT pc.rarity,pc.level,pc.xp,p.position FROM app.player_cards pc JOIN app.players p ON p.id=pc.player_id WHERE pc.id=$1',[recovered.cardId])).rows[0];
 assert.deepEqual(recoveredCard,{rarity:'common',level:6,xp:250,position:'GK'});
 assert.equal((await pg.query("SELECT count(*)::int n FROM app.player_cards WHERE owner_id='recovery'")).rows[0].n,10);
 const recoveredAgain=await claimOutageWeeklyCard('recovery',recoveryWindow,recoverySources[1]);assert.equal(recoveredAgain.alreadyClaimed,true);assert.equal(recoveredAgain.cardId,recovered.cardId);
 assert.equal((await pg.query("SELECT count(*)::int n FROM app.daily_login_rewards WHERE user_id='recovery'")).rows[0].n,0);
 console.log('Missed weekly replacement tests passed: above-cap guidance, explicit selection, owned/unprotected card, rollback, same position/rarity/progression, cap ten and exact-window replay.');
 // Enforce acquisition limits only for Common; existing excess is not auto-burned.
 const {ensureCommonCollectionCapSchema}=await import(path.join(temp,'server/services/commonCollectionCapSchema.mjs'));
 await pg.exec("INSERT INTO app.users VALUES('legacy',now()-interval '30 days')");
 for(let i=0;i<11;i++)await pg.query("INSERT INTO app.player_cards(player_id,owner_id,rarity) VALUES(1,'legacy','common')");
 await ensureCommonCollectionCapSchema();
 assert.equal((await pg.query("SELECT count(*)::int n FROM app.player_cards WHERE owner_id='legacy'")).rows[0].n,11);
 await assert.rejects(pg.query("INSERT INTO app.player_cards(player_id,owner_id,rarity) VALUES(1,'capped','common')"),/limit is 10/);
 for(let i=0;i<12;i++)await pg.query("INSERT INTO app.player_cards(player_id,owner_id,rarity) VALUES(1,'capped','rare')");
 assert.equal((await pg.query("SELECT count(*)::int n FROM app.player_cards WHERE owner_id='capped' AND rarity='rare'")).rows[0].n,12);
 // GW11 remains unchanged; GW12 Common tournaments enforce two entries.
 await pg.exec("DELETE FROM app.competition_entries; INSERT INTO app.competition_entries(user_id,competition_id,id) VALUES('capped',12,91),('capped',12,92)");
 const {assertCommonEntryPolicy}=await import(path.join(temp,'server/services/commonEntryPolicy.mjs'));
 await assertCommonEntryPolicy(db,'capped',{id:12,tier:'common',gameWeek:11});
 await assertCommonEntryPolicy(db,'capped',{id:12,tier:'rare',gameWeek:12});
 await assert.rejects(assertCommonEntryPolicy(db,'capped',{id:12,tier:'common',gameWeek:12}),/at most two teams/);
 await assertCommonEntryPolicy(db,'weekly',{id:12,tier:'common',gameWeek:12});
 await assert.rejects(assertCommonEntryPolicy(db,'legacy',{id:12,tier:'common',gameWeek:12}),/best 10 Common/);
 await assertCommonEntryPolicy(db,'legacy',{id:12,tier:'rare',gameWeek:12});
 await pg.exec('DROP TABLE app.competition_entries');
 console.log('GW12 entry and Common-only acquisition tests passed; 12 Rare cards remain allowed.');
 console.log('Common policy transaction tests passed: cap, ownership, protected cards, same-position rarity and progression, claim replay, two-team sacrifice and rollback.');
 const original=bootstrap;bootstrap=null;
 result=await claimDailyLoginReward('weekly');assert.equal(result.alreadyClaimed,true);assert.equal(result.card.id,issuedId); // Replays do not reroll or need a working roster.
 await assert.rejects(claimDailyLoginReward('prize'),/No card was minted/);assert.equal((await pg.query("SELECT count(*)::int AS n FROM app.daily_login_rewards WHERE user_id='prize'")).rows[0].n,0);
 bootstrap=original;
 const originalDirectory=directory;directory=directory.map(p=>({...p,season:season-1}));await assert.rejects(currentPremierLeagueMintIds(db),/No card was minted/);directory=originalDirectory;
 const source=await readFile('server/routes/economyIntegrity.routes.ts','utf8');const start=source.indexOf('async function claimFreeCommonCupCard('),end=source.indexOf('\nasync function notifyEntryAdmins',start);
 const fn=ts.transpileModule(source.slice(start,end),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 const {resolveFreeCupClaimRarity}=await import(path.join(temp,'server/services/freeCupPrizes.mjs'));
 const {sql}=await import('drizzle-orm');const claimPrize=new Function('sql','rowsOf','awardedPrizeCardId','COMMON_COLLECTION_CAP','CARD_SUPPLY_CAP_BY_RARITY','currentPremierLeagueMintIds','createNotificationOnce','ensureCommonCardChoiceSchema','resolveFreeCupClaimRarity','lockCommonCollection',fn+';return claimFreeCommonCupCard;')(sql,r=>r.rows,a=>Number(a.prizeCardId||0),10,{common:1000,rare:100,unique:10,epic:3,legendary:1},currentPremierLeagueMintIds,async()=>{},async()=>{},resolveFreeCupClaimRarity,(await import(path.join(temp,'server/services/commonCollectionPolicy.mjs'))).lockCommonCollection);
 await pg.exec(`CREATE TABLE IF NOT EXISTS app.competitions(id integer PRIMARY KEY,name text,status text,tier text,entry_fee real,prize_key text);
 CREATE TABLE app.competition_entries(id integer PRIMARY KEY,user_id text,rank int,prize_card_id int,competition_id int,tiebreak_meta jsonb,lineup_card_ids jsonb);
 CREATE TABLE app.competition_prize_awards(entry_id int,user_id text,prize_category text,status text,metadata jsonb,updated_at timestamptz);
 INSERT INTO app.competitions VALUES(1,'Free cup','completed','common',0,'free-common');
 INSERT INTO app.competition_entries VALUES(1,'prize',1,null,1,'{"settlement":{}}'),(2,'prize',2,null,1,'{"settlement":{}}'),(3,'prize',2,null,1,'{"settlement":{"prizeAward":{"rarity":"rare"}}}'),(4,'prize',3,null,1,'{"settlement":{"prizeAward":{"rarity":"rare"}}}');`);
 for(const entry of [1,2,3,4]){const prize=await db.transaction(tx=>claimPrize(tx,'prize',entry));assert.equal(prize.rarity,entry===2?'common':'rare');assert([1,2,3,4].includes(Number((await pg.query('SELECT player_id FROM app.player_cards WHERE id=$1',[prize.id])).rows[0].player_id)));const replay=await db.transaction(tx=>claimPrize(tx,'prize',entry));assert.equal(replay.id,prize.id);assert(replay.replayed);}

 // A won Common at ten creates a durable choice instead of an eleventh card.
 await pg.exec("INSERT INTO app.users VALUES('won',now()-interval '30 days'); INSERT INTO app.competition_entries VALUES(6,'won',2,null,1,'{\"settlement\":{}}')");
 for(let i=0;i<10;i++)await pg.query("INSERT INTO app.player_cards(player_id,owner_id,rarity,level,xp,for_sale) VALUES(5,'won','common',3,42,false)");
 const wonSource=(await pg.query("SELECT id FROM app.player_cards WHERE owner_id='won' ORDER BY id LIMIT 1")).rows[0].id;
 const pendingPrize=await db.transaction(tx=>claimPrize(tx,'won',6));assert.equal(pendingPrize.pendingChoice,true);
 const choiceStart=source.indexOf('async function resolveCommonCardChoice('),choiceEnd=source.indexOf('\nasync function claimFreeCommonCupCard(',choiceStart);
 const choiceJs=ts.transpileModule(source.slice(choiceStart,choiceEnd),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 const policy=await import(path.join(temp,'server/services/commonCollectionPolicy.mjs'));
 const choose=new Function('sql','rowsOf','awardedPrizeCardId','COMMON_COLLECTION_CAP','currentPremierLeagueMintIds','createNotificationOnce','ensureCommonCardChoiceSchema','lockCommonCollection','assertCommonCardsRemovable',choiceJs+';return resolveCommonCardChoice;')(sql,r=>r.rows,a=>Number(a.prizeCardId||0),10,currentPremierLeagueMintIds,async()=>{},async()=>{},policy.lockCommonCollection,policy.assertCommonCardsRemovable);
 const won=await db.transaction(tx=>choose(tx,'won',pendingPrize.choiceId,'replace',wonSource));assert.equal(won.status,'replaced');
 const wonCard=(await pg.query('SELECT pc.level,pc.xp,pc.rarity,p.position FROM app.player_cards pc JOIN app.players p ON p.id=pc.player_id WHERE pc.id=$1',[won.card.id])).rows[0];assert.deepEqual(wonCard,{level:3,xp:42,rarity:'common',position:'GK'});
 assert.equal((await pg.query("SELECT count(*)::int n FROM app.player_cards WHERE owner_id='won'")).rows[0].n,10);
 const wonReplay=await db.transaction(tx=>choose(tx,'won',pendingPrize.choiceId,'replace',wonSource));assert.equal(wonReplay.alreadyResolved,true);
 console.log('Won Common replacement passed: pending choice at ten, same position/rarity/progression, count stays ten and replay does not mint again.');
 bootstrap=null;await pg.exec("INSERT INTO app.competition_entries VALUES(5,'prize',3,null,1,'{\"settlement\":{}}')");await assert.rejects(db.transaction(tx=>claimPrize(tx,'prize',5)),/No card was minted/);assert.equal((await pg.query('SELECT prize_card_id FROM app.competition_entries WHERE id=5')).rows[0].prize_card_id,null);bootstrap=original;
 // Exercise the real PL/pgSQL guard, not a JS approximation, including a transfer
 // arriving after candidate selection and the first grant of unowned inventory.
 const directorySource=await readFile('server/services/apiFootballPlayerDirectory.ts','utf8');const guard=directorySource.match(/sql`(create or replace function app\.guard_current_pl_owned_mint\(\)[\s\S]*?end \$\$)`/i)?.[1];assert(guard);await pg.exec(guard);await pg.exec('CREATE TRIGGER guard_current_pl_owned_mint BEFORE INSERT OR UPDATE OF owner_id ON app.player_cards FOR EACH ROW EXECUTE FUNCTION app.guard_current_pl_owned_mint()');
 await pg.exec("INSERT INTO app.player_cards(player_id,owner_id,rarity) VALUES(5,null,'common')");const unowned=(await pg.query('SELECT max(id) AS id FROM app.player_cards')).rows[0].id;
 await assert.rejects(pg.query("UPDATE app.player_cards SET owner_id='prize' WHERE id=$1",[unowned]),/unverified|unavailable/);
 await pg.exec("UPDATE app.players SET status='departed' WHERE id=1");await assert.rejects(pg.exec("INSERT INTO app.player_cards(player_id,owner_id,rarity) VALUES(1,'prize','rare')"),/unavailable/);
 await pg.exec("INSERT INTO app.api_football_transfers VALUES(502,999,current_date,now())");await assert.rejects(pg.exec("INSERT INTO app.player_cards(player_id,owner_id,rarity) VALUES(2,'prize','rare')"),/transferred/);
 await pg.exec("UPDATE app.api_football_players SET active=false WHERE api_player_id=504");await assert.rejects(pg.exec("INSERT INTO app.player_cards(player_id,owner_id,rarity) VALUES(4,'prize','rare')"),/unverified/);
 console.log('Current PL reward tests passed: stale Cartwright/reused IDs, unflagged exits, prior seasons, loans/transfers, stale squads, injured current players, real weekly/prize transactions, replay identity, unclaimed entitlement on outage, mint-time races and unowned inventory guards.');
}finally{delete globalThis.__mintFixture;await pg.close();await rm(temp,{recursive:true,force:true});}
