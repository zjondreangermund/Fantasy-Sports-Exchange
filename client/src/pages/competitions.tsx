import { useRarityAvailability } from "../hooks/use-rarity-availability";
import { isRarityEnabled } from "../../../shared/rarity-availability";
import { useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { apiRequest, queryClient } from "../lib/queryClient";
import CardThumbnail from "../components/CardThumbnail";
import TournamentLeaderboardMini from "../components/tournaments/TournamentLeaderboardMini";
import TournamentCreatorHub from "../components/tournaments/TournamentCreatorHub";
import { LiveHero, LivePageShell } from "../components/layout/LivePageShell";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Badge } from "../components/ui/badge";
import { Skeleton } from "../components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { type Competition, type CompetitionEntry, type Lineup, type PlayerCardWithPlayer } from "../../../shared/schema";
import { Clock, Copy, Crown, Gift, Shield, Sparkles, Trophy, Users, Lock, Flame } from "lucide-react";
import { useToast } from "../hooks/use-toast";
import { isUnauthorizedError } from "../lib/auth-utils";

type EnrichedEntry = CompetitionEntry & { userName?: string; userImage?: string | null };
type CompetitionWithEntries = Competition & {
  submissionClosesAt?: string;
  settlementAt?: string;
  entryOpen?: boolean;
  entries?: EnrichedEntry[];
  entryCount?: number;
  join_pin?: string | null;
  joinPin?: string | null;
  visibility?: string;
  max_entries?: number | null;
  maxEntries?: number | null;
  prizeType?: string;
  prizeDescription?: string;
  prizeKey?: string;
  prizeValue?: number;
  prizeUnlockTarget?: number;
  requiredEntrants?: number;
  currentEntrantRevenue?: number;
  prizeUnlocked?: boolean;
};

type EntryMode = "standard" | "pin";
const rarityOptions = ["common", "rare", "epic", "unique", "legendary"];

function money(value: unknown) {
  const n = Number(value || 0);
  if (!Number.isFinite(n)) return "0.00";
  return n.toFixed(2);
}
function n(value: unknown) { const x = Number(value || 0); return Number.isFinite(x) ? x : 0; }
function normalizeTier(value: unknown) { return String(value || "common").toLowerCase(); }
function getInviteLink(pin: string) { const base = typeof window !== "undefined" ? window.location.origin : ""; return `${base}/join/${pin}`; }
function tournamentCountdown(comp: CompetitionWithEntries) {
  const raw = comp.submissionClosesAt;
  if (!raw) return comp.entryOpen === false ? "Locked" : comp.status === "open" ? "Open now" : String(comp.status || "Arena ready");
  const target = new Date(raw).getTime();
  if (!Number.isFinite(target)) return comp.entryOpen === false ? "Locked" : comp.status === "open" ? "Open now" : String(comp.status || "Arena ready");
  const diff = target - Date.now();
  if (diff <= 0) return "Locked";
  const totalMinutes = Math.ceil(diff / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}
function tournamentSettlementLabel(comp: CompetitionWithEntries) {
  const raw = comp.settlementAt || (comp as any).endDate || (comp as any).end_date;
  if (!raw) return "After final Premier League match";
  const date = new Date(String(raw));
  if (!Number.isFinite(date.getTime())) return "After final Premier League match";
  return new Intl.DateTimeFormat("en-NA", {
    timeZone: "Africa/Windhoek",
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date) + " CAT";
}
function isFreeCardCup(comp: CompetitionWithEntries) {
  const key = String(comp.prizeKey || "").toLowerCase();
  return Number(comp.entryFee ?? 0) === 0 && (key.startsWith("free-") || /FREE.*Card Cup/i.test(String(comp.name || "")));
}
function isPrizeVaultTournament(comp: CompetitionWithEntries) {
  const key = String(comp.prizeKey || "ladder").toLowerCase();
  return Number(comp.entryFee ?? 0) > 0 && key === "ladder";
}

function prizeProgress(comp: CompetitionWithEntries) {
  const revenue = n(comp.currentEntrantRevenue) || n(comp.entryFee) * n(comp.entryCount);
  const target = n(comp.prizeUnlockTarget);
  return target > 0 ? Math.min(100, Math.round((revenue / target) * 100)) : 100;
}

export default function CompetitionsPage() {
  const availability = useRarityAvailability();
  const rarityEnabled = (rarity: unknown) => Boolean(availability.data && isRarityEnabled(availability.data.enabled, rarity));
  const { toast } = useToast();
  const initialPin = typeof window !== "undefined" ? (window.location.pathname.match(/\/join\/([A-Z0-9]+)/i)?.[1] || "") : "";
  const [selectedComp, setSelectedComp] = useState<CompetitionWithEntries | null>(null);
  const [entryMode, setEntryMode] = useState<EntryMode>("standard");
  const [selectedCards, setSelectedCards] = useState<number[]>([]);
  const [captainId, setCaptainId] = useState<number | null>(null);
  const [pinCode, setPinCode] = useState(initialPin.toUpperCase());
  const [pinTournament, setPinTournament] = useState<CompetitionWithEntries | null>(null);
  const [createdPin, setCreatedPin] = useState<string | null>(null);
  const [createForm, setCreateForm] = useState({ name: "Friday Friends Cup", tier: "common", entryFee: "30", maxEntries: "10", visibility: "private" });

  const { data: competitions, isLoading } = useQuery<CompetitionWithEntries[]>({
    queryKey: ["/api/competitions"],
    queryFn: async () => {
      const res = await fetch("/api/competitions", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch tournaments");
      const data = await res.json();
      return Array.isArray(data) ? data : data?.competitions || [];
    },
  });
  const { data: myCards } = useQuery<PlayerCardWithPlayer[]>({ queryKey: ["/api/user/cards"], queryFn: async () => { const res = await fetch("/api/user/cards", { credentials: "include" }); if (!res.ok) throw new Error("Failed to fetch my cards"); const data = await res.json(); return Array.isArray(data) ? data : data.cards || []; } });
  const { data: savedLineup } = useQuery<{ lineup: Lineup; cards: PlayerCardWithPlayer[] }>({ queryKey: ["/api/lineup"], queryFn: async () => { const res = await fetch("/api/lineup", { credentials: "include" }); if (!res.ok) return { lineup: { id: 0, userId: "", cardIds: [], captainId: null } as Lineup, cards: [] }; return res.json(); } });
  const { data: myEntries } = useQuery<CompetitionEntry[]>({ queryKey: ["/api/competitions/my-entries"], queryFn: async () => { const res = await fetch("/api/competitions/my-entries", { credentials: "include" }); if (!res.ok) return []; return res.json(); } });

  const liveComps = useMemo(() => (Array.isArray(competitions) ? competitions : []).filter((c) => c.status === "open" || c.status === "active"), [competitions]);
  const upcomingComps = useMemo(() => (Array.isArray(competitions) ? competitions : []).filter((c) => c.status === "upcoming"), [competitions]);
  const completedComps = useMemo(() => (Array.isArray(competitions) ? competitions : []).filter((c) => c.status === "completed"), [competitions]);
  const myEntryByCompetitionId = useMemo(() => new Map((Array.isArray(myEntries) ? myEntries : []).map((entry) => [entry.competitionId, entry] as const)), [myEntries]);
  const enteredCompetitionIds = new Set((Array.isArray(myEntries) ? myEntries : []).map((entry) => entry.competitionId));
  const myLiveComps = liveComps.filter((comp) => myEntryByCompetitionId.has(comp.id));
  const myCommonCards = (Array.isArray(myCards) ? myCards : []).filter((card) => normalizeTier(card.rarity) === "common" && !card.forSale);
  const totalUnlockedValue = liveComps.reduce((sum, comp) => sum + (comp.prizeUnlocked ? n(comp.prizeValue) : 0), 0);
  const nextUnlock = [...liveComps].filter((c) => !c.prizeUnlocked && n(c.requiredEntrants) > 0).sort((a, b) => n(a.requiredEntrants) - n(b.requiredEntrants))[0];

  const currentPremierLeagueCard = (card: PlayerCardWithPlayer) => {
    const player = card.player as any;
    const status = String(player?.status || "").trim().toLowerCase();
    const premierLeagueStatus = String(player?.premierLeagueStatus || "").trim().toLowerCase();
    if (["departed", "superseded", "unlinked", "archived"].includes(status)) return false;
    if (premierLeagueStatus === "outside-premier-league") return false;
    if (player?.selectionEligibility?.eligible === false) return false;
    const league = String(player?.league || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
    return ["premierleague", "englishpremierleague", "epl"].includes(league) || player?.premierLeagueEligible === true;
  };

  const requiredTier = normalizeTier(selectedComp?.tier);
  const availableCards = (Array.isArray(myCards) ? myCards : []).filter((card) => card && rarityEnabled(card.rarity) && !card.forSale && currentPremierLeagueCard(card)).filter((card) => !selectedComp || (requiredTier === "common" || normalizeTier(card.rarity) === requiredTier));
  const selectedCardObjects = availableCards.filter((card) => selectedCards.includes(card.id));
  const positionCounts: Record<string, number> = {};
  selectedCardObjects.forEach((card) => { const pos = card.player?.position || ""; positionCounts[pos] = (positionCounts[pos] || 0) + 1; });
  const hasGK = (positionCounts.GK || 0) >= 1;
  const hasDEF = (positionCounts.DEF || 0) >= 1;
  const hasMID = (positionCounts.MID || 0) >= 1;
  const hasFWD = (positionCounts.FWD || 0) >= 1;
  const lineupValid = selectedCards.length === 5 && hasGK && hasDEF && hasMID && hasFWD;

  const cardIdsForTier = (ids: unknown, tier: string) => {
    const sourceIds = Array.isArray(ids) ? ids.map((id) => Number(id)).filter((id) => Number.isFinite(id)) : [];
    const allowed = new Set((Array.isArray(myCards) ? myCards : []).filter((card) => rarityEnabled(card.rarity) && !card.forSale && currentPremierLeagueCard(card) && (normalizeTier(tier) === "common" || normalizeTier(card.rarity) === normalizeTier(tier))).map((card) => card.id));
    return sourceIds.filter((id) => allowed.has(id)).slice(0, 5);
  };
  const previousEntryForTier = (tier: string, excludeCompetitionId?: number) => [...(Array.isArray(myEntries) ? myEntries : [])].filter((entry) => entry.competitionId !== excludeCompetitionId && Array.isArray(entry.lineupCardIds) && entry.lineupCardIds.length > 0).sort((a: any, b: any) => new Date(b.joinedAt || 0).getTime() - new Date(a.joinedAt || 0).getTime()).find((entry) => cardIdsForTier(entry.lineupCardIds, tier).length === 5);
  const previousEntry = selectedComp ? previousEntryForTier(selectedComp.tier, selectedComp.id) : undefined;
  const previousLineupIds = cardIdsForTier(previousEntry?.lineupCardIds, selectedComp?.tier || "");
  const savedLineupIds = cardIdsForTier(savedLineup?.lineup?.cardIds, selectedComp?.tier || "");

  const applyLineupPreset = (ids: unknown, label: string) => {
    if (!selectedComp) return;
    const validIds = cardIdsForTier(ids, selectedComp.tier);
    if (validIds.length !== 5) return toast({ title: `${label} not available`, description: `You need 5 eligible cards for the ${selectedComp.tier} tournament.`, variant: "destructive" });
    setSelectedCards(validIds); setCaptainId(validIds[0]);
    toast({ title: `${label} applied`, description: "Review your captain before entering." });
  };

  const openCompetitionAction = (comp: CompetitionWithEntries, mode: EntryMode = "standard") => {
    if (comp.status !== "open") return toast({ title: "Tournament unavailable", description: "This tournament is not open for new entries." });
    if (comp.entryOpen === false) return toast({ title: "Submission closed", description: "This gameweek is locked at the first Premier League kickoff." });
    setSelectedComp(comp); setEntryMode(mode);
    const savedIds = cardIdsForTier(savedLineup?.lineup?.cardIds, comp.tier);
    const previousIds = cardIdsForTier(previousEntryForTier(comp.tier, comp.id)?.lineupCardIds, comp.tier);
    const startingIds = savedIds.length === 5 ? savedIds : previousIds;
    setSelectedCards(startingIds); setCaptainId(startingIds[0] || null);
  };
  const toggleCard = (cardId: number) => setSelectedCards((prev) => { if (prev.includes(cardId)) { const remaining = prev.filter((id) => id !== cardId); if (captainId === cardId) setCaptainId(remaining[0] || null); return remaining; } if (prev.length >= 5) return prev; const next = [...prev, cardId]; if (!captainId) setCaptainId(cardId); return next; });

  const joinMutation = useMutation({
    mutationFn: async () => {
      if (!selectedComp || !captainId) throw new Error("Select a tournament and captain");
      const pin = selectedComp.join_pin || selectedComp.joinPin || pinCode;
      const res = await apiRequest("POST", "/api/competitions/join", { competitionId: selectedComp.id, pin: entryMode === "pin" ? pin : undefined, cardIds: selectedCards, captainId });
      return res.json();
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["/api/competitions"] }); queryClient.invalidateQueries({ queryKey: ["/api/competitions/my-entries"] }); queryClient.invalidateQueries({ queryKey: ["/api/wallet"] }); setSelectedComp(null); setSelectedCards([]); setCaptainId(null); toast({ title: "Entered tournament!", description: "Only Premier League points recorded for this gameweek before Tuesday settlement count. Cup matches do not count." }); },
    onError: (error: any) => { if (isUnauthorizedError(error)) { toast({ title: "Unauthorized", variant: "destructive" }); setTimeout(() => { window.location.href = "/api/login"; }, 500); return; } toast({ title: "Error", description: error.message, variant: "destructive" }); },
  });
  const createTournamentMutation = useMutation({
    mutationFn: async () => (await apiRequest("POST", "/api/user-tournaments/create", { name: createForm.name, tier: createForm.tier, entryFee: Number(createForm.entryFee || 0), maxEntries: Number(createForm.maxEntries || 0), visibility: createForm.visibility })).json(),
    onSuccess: (data: any) => { queryClient.invalidateQueries({ queryKey: ["/api/competitions"] }); const nextPin = data?.pin || data?.tournament?.join_pin || null; setCreatedPin(nextPin); toast({ title: "Tournament created", description: nextPin ? `PIN: ${nextPin}` : "Your tournament is live." }); },
    onError: (error: any) => toast({ title: "Could not create tournament", description: error.message, variant: "destructive" }),
  });
  const findPinMutation = useMutation({
    mutationFn: async () => { const pin = pinCode.trim().toUpperCase(); if (!pin) throw new Error("Enter a PIN code"); const res = await fetch(`/api/user-tournaments/pin/${encodeURIComponent(pin)}`, { credentials: "include" }); const data = await res.json().catch(() => ({})); if (!res.ok) throw new Error(data?.message || "Tournament not found"); return data.tournament || data; },
    onSuccess: (tournament: CompetitionWithEntries) => setPinTournament(tournament),
    onError: (error: any) => toast({ title: "PIN not found", description: error.message, variant: "destructive" }),
  });

  const createdInviteLink = createdPin ? getInviteLink(createdPin) : "";
  const foundInviteLink = pinCode ? getInviteLink(pinCode.trim().toUpperCase()) : "";
  const platformFeePreview = Number(createForm.entryFee || 0) * 0.2;
  const prizePreview = Number(createForm.entryFee || 0) * 0.8;

  return (
    <LivePageShell tone="arena">
      <LiveHero eyebrow="Fantasy Arena" title="Tournament Arena" description="Entries lock at the first Premier League kickoff. Scores freeze at Tuesday 23:59 CAT; FA Cup matches and later rescheduled fixtures do not count." />
      <section className="space-y-4">
        <div className="relative grid gap-3 md:grid-cols-4">
          <ArenaPulse label="Live stadium" value={`${liveComps.length} cups`} helper={`${upcomingComps.length} upcoming`} icon={<Flame className="h-4 w-4" />} />
          <ArenaPulse label="Entrants" value={String(liveComps.reduce((sum, comp) => sum + Number(comp.entryCount || 0), 0))} helper="This gameweek only" icon={<Users className="h-4 w-4" />} />
          <ArenaPulse label="Unlocked prizes" value={`N$${money(totalUnlockedValue)}`} helper={nextUnlock ? `Next: ${nextUnlock.prizeDescription}` : "Prize Vault ready"} icon={<Trophy className="h-4 w-4" />} />
          <ArenaPulse label="Ready cards" value={String(myCommonCards.length)} helper="Common eligible" icon={<Sparkles className="h-4 w-4" />} />
        </div>
        {nextUnlock && <Card className="border-emerald-300/20 bg-emerald-300/10 p-4 text-emerald-50"><div className="flex flex-wrap items-center justify-between gap-3"><div><b>Next prize unlock:</b> {nextUnlock.prizeDescription} needs {nextUnlock.requiredEntrants} entrants. Current: {nextUnlock.entryCount || 0}. Progress {prizeProgress(nextUnlock)}%.</div><Link href="/prize-vault"><Button size="sm" variant="outline" className="border-emerald-200/40 text-emerald-50"><Gift className="mr-2 h-4 w-4" />View Vault</Button></Link></div></Card>}
      </section>

      <Tabs defaultValue={initialPin ? "pin" : "live"} className="w-full">
        <TabsList className="arena-filter-chips mb-4 flex h-auto flex-wrap justify-start gap-2 bg-transparent p-0"><TabsTrigger value="live" className="rounded-full border border-white/15 bg-black/30 px-4 text-white">🔴 Public</TabsTrigger><TabsTrigger value="pin" className="rounded-full border border-white/15 bg-black/30 px-4 text-white">🔐 Join by PIN</TabsTrigger><TabsTrigger value="create" className="rounded-full border border-white/15 bg-black/30 px-4 text-white">➕ Create</TabsTrigger><TabsTrigger value="mine" className="rounded-full border border-white/15 bg-black/30 px-4 text-white">🏟 My Tournaments</TabsTrigger><TabsTrigger value="my-live" className="rounded-full border border-white/15 bg-black/30 px-4 text-white">⭐ My Live</TabsTrigger><TabsTrigger value="completed" className="rounded-full border border-white/15 bg-black/30 px-4 text-white">✅ Completed</TabsTrigger></TabsList>
        <TabsContent value="live">{isLoading ? <LoadingGrid /> : liveComps.length > 0 ? <CompetitionGrid comps={liveComps} enteredIds={enteredCompetitionIds} onJoin={(comp) => openCompetitionAction(comp)} /> : <EmptyCard text="No public live tournaments available." />}</TabsContent>
        <TabsContent value="my-live">{myLiveComps.length > 0 ? <CompetitionGrid comps={myLiveComps} enteredIds={enteredCompetitionIds} onJoin={(comp) => openCompetitionAction(comp)} /> : <EmptyCard text="You are not currently entered in a live tournament." />}</TabsContent>
        <TabsContent value="completed">{isLoading ? <LoadingGrid /> : completedComps.length > 0 ? <CompetitionGrid comps={completedComps} enteredIds={enteredCompetitionIds} onJoin={(comp) => openCompetitionAction(comp)} /> : <EmptyCard text="No completed tournaments yet." />}</TabsContent>
        <TabsContent value="mine"><TournamentCreatorHub /></TabsContent>
        <TabsContent value="pin"><Card className="cinematic-glass space-y-4 border-white/10 bg-white/[0.06] p-5 text-white backdrop-blur-xl"><div className="flex items-center gap-2"><Shield className="w-5 h-5 text-amber-300" /><h2 className="font-semibold text-lg">Join a Private Tournament</h2></div><p className="text-sm text-white/55">Enter the PIN from the tournament creator. Entries lock at the first Premier League kickoff. Cup matches and matches played after Tuesday settlement do not count.</p><div className="grid gap-3 sm:grid-cols-[1fr_auto]"><input className="rounded-xl border border-white/10 bg-black/40 px-4 py-3 text-lg uppercase tracking-[0.25em] text-white" placeholder="PIN CODE" value={pinCode} onChange={(e) => setPinCode(e.target.value.toUpperCase())} /><Button onClick={() => findPinMutation.mutate()} disabled={findPinMutation.isPending}>{findPinMutation.isPending ? "Searching..." : "Find Tournament"}</Button></div>{pinCode && <div className="rounded-xl border border-white/10 bg-black/30 p-3 text-xs text-white/55 break-all">Invite link: {foundInviteLink}</div>}{pinTournament && <Card className="p-4 border-amber-400/20 bg-amber-400/10 text-white"><div className="flex flex-wrap items-start justify-between gap-3"><div><h3 className="font-bold text-lg">{pinTournament.name}</h3><p className="text-sm text-white/50">{pinTournament.entryCount || 0}{(pinTournament.max_entries || pinTournament.maxEntries) ? ` / ${pinTournament.max_entries || pinTournament.maxEntries}` : ""} players joined</p></div><Badge className="capitalize">{pinTournament.tier}</Badge></div><PrizeEconomics comp={pinTournament} /><TournamentLeaderboardMini competitionId={pinTournament.id} compact /><Button onClick={() => openCompetitionAction(pinTournament, "pin")}>Choose Lineup & Join</Button></Card>}</Card></TabsContent>
        <TabsContent value="create"><Card className="cinematic-glass space-y-4 border-white/10 bg-white/[0.06] p-5 text-white backdrop-blur-xl"><div className="flex items-center gap-2"><Crown className="w-5 h-5 text-yellow-300" /><h2 className="font-semibold text-lg">Create Tournament</h2></div><div className="grid gap-3 md:grid-cols-2"><label className="space-y-1 text-sm"><span className="text-white/55">Name</span><input className="w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-white" value={createForm.name} onChange={(e) => setCreateForm({ ...createForm, name: e.target.value })} /></label><label className="space-y-1 text-sm"><span className="text-white/55">Rarity</span><select className="w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2 capitalize text-white" value={createForm.tier} onChange={(e) => setCreateForm({ ...createForm, tier: e.target.value })}>{rarityOptions.filter(rarityEnabled).map((tier) => <option key={tier} value={tier}>{tier}</option>)}</select></label><label className="space-y-1 text-sm"><span className="text-white/55">Entry Fee (N$)</span><input type="number" min="0" className="w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-white" value={createForm.entryFee} onChange={(e) => setCreateForm({ ...createForm, entryFee: e.target.value })} /></label><label className="space-y-1 text-sm"><span className="text-white/55">Max Players</span><input type="number" min="2" className="w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-white" value={createForm.maxEntries} onChange={(e) => setCreateForm({ ...createForm, maxEntries: e.target.value })} /></label><label className="space-y-1 text-sm md:col-span-2"><span className="text-white/55">Visibility</span><select className="w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-white" value={createForm.visibility} onChange={(e) => setCreateForm({ ...createForm, visibility: e.target.value })}><option value="private">Private PIN</option><option value="public">Public</option></select></label></div><div className="grid sm:grid-cols-3 gap-2"><InfoPill label="Platform fee" value={`N$${money(platformFeePreview)}`} helper="20% per entry." /><InfoPill label="Prize pool" value={`N$${money(prizePreview)}`} helper="80% per entry." /><InfoPill label="GW reset" value="0 pts" helper="Each gameweek starts fresh." /></div><Button onClick={() => createTournamentMutation.mutate()} disabled={createTournamentMutation.isPending}>{createTournamentMutation.isPending ? "Creating..." : "Create Tournament"}</Button>{createdPin && <div className="rounded-xl border border-green-400/30 bg-green-400/10 p-4 text-sm space-y-3"><div><div className="text-white/55 mb-1">Private tournament PIN</div><div className="flex items-center gap-2"><code className="text-2xl font-bold tracking-[0.3em]">{createdPin}</code><Button size="sm" variant="outline" onClick={() => { navigator.clipboard?.writeText(createdPin); toast({ title: "PIN copied" }); }}><Copy className="w-4 h-4" /></Button></div></div><div><div className="text-white/55 mb-1">Invite link</div><div className="flex items-center gap-2"><code className="text-xs break-all rounded bg-black/40 px-2 py-1">{createdInviteLink}</code><Button size="sm" variant="outline" onClick={() => { navigator.clipboard?.writeText(createdInviteLink); toast({ title: "Invite link copied" }); }}><Copy className="w-4 h-4" /></Button></div></div></div>}</Card></TabsContent>
      </Tabs>

      <Dialog open={!!selectedComp} onOpenChange={() => setSelectedComp(null)}>
        <DialogContent className="max-w-4xl max-h-[85vh] overflow-auto">
          <DialogHeader><DialogTitle>Enter {selectedComp?.name}</DialogTitle></DialogHeader>
          {selectedComp && <div className="py-4 space-y-4"><div className="rounded-xl border border-primary/20 bg-primary/5 p-3 text-sm text-muted-foreground">This tournament accepts <span className="font-semibold text-foreground">{selectedComp.tier === "common" ? "any rarity" : selectedComp.tier}</span> cards under its rarity rules. Pick 5 cards and set a captain. Only Premier League points for GW{selectedComp.gameWeek} recorded before {tournamentSettlementLabel(selectedComp)} count. FA Cup matches do not count.</div><PrizeEconomics comp={selectedComp} /><TournamentLeaderboardMini competitionId={selectedComp.id} /><div className="grid gap-2 sm:grid-cols-2"><Button variant="outline" onClick={() => applyLineupPreset(savedLineupIds, "Saved lineup")} disabled={savedLineupIds.length !== 5}>Use Saved Lineup ({savedLineupIds.length}/5)</Button><Button variant="outline" onClick={() => applyLineupPreset(previousLineupIds, "Previous tournament lineup")} disabled={previousLineupIds.length !== 5}>Use Previous Lineup ({previousLineupIds.length}/5)</Button></div><p className="text-sm text-muted-foreground">Selected: {selectedCards.length}/5. Need at least 1 GK, 1 DEF, 1 MID and 1 FWD.</p>{selectedCards.length > 0 && !lineupValid && <div className="flex flex-wrap gap-1">{!hasGK && <Badge variant="outline" className="text-red-400 border-red-400">Need GK</Badge>}{!hasDEF && <Badge variant="outline" className="text-red-400 border-red-400">Need DEF</Badge>}{!hasMID && <Badge variant="outline" className="text-red-400 border-red-400">Need MID</Badge>}{!hasFWD && <Badge variant="outline" className="text-red-400 border-red-400">Need FWD</Badge>}</div>}<div className="flex flex-wrap gap-4 justify-center max-h-96 overflow-auto preserve-3d" style={{ transformStyle: "preserve-3d" }}>{availableCards.map((card) => <div key={card.id} className="relative card-3d-container bg-transparent shadow-none p-0" style={{ transformStyle: "preserve-3d", minHeight: "300px" }}><CardThumbnail card={card} size="sm" selected={selectedCards.includes(card.id)} selectable onClick={() => toggleCard(card.id)} />{selectedCards.includes(card.id) && <button className={`absolute -top-1 -left-1 z-30 w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold transition-all ${captainId === card.id ? "bg-yellow-500 text-black" : "bg-muted text-muted-foreground hover:bg-yellow-500 hover:text-black"}`} onClick={(e) => { e.stopPropagation(); setCaptainId(card.id); }} title="Set captain">C</button>}</div>)}</div></div>}
          <DialogFooter><Button variant="outline" onClick={() => setSelectedComp(null)}>Cancel</Button><Button onClick={() => joinMutation.mutate()} disabled={!lineupValid || !captainId || joinMutation.isPending}>{joinMutation.isPending ? "Entering..." : selectedComp?.entryFee ? `Enter (N$${money(selectedComp.entryFee)})` : "Enter Free"}</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </LivePageShell>
  );
}

function PrizeEconomics({ comp }: { comp: CompetitionWithEntries }) {
  const freeCardCup = isFreeCardCup(comp);
  const vaultTournament = isPrizeVaultTournament(comp);
  const revenue = n(comp.currentEntrantRevenue) || n(comp.entryFee) * n(comp.entryCount);
  const target = n(comp.prizeUnlockTarget);
  const progress = prizeProgress(comp);
  if (freeCardCup) {
    const weighted = String(comp.prizeKey || "").toLowerCase() === "free-weighted-card";
    return <div className="space-y-2 rounded-xl border border-emerald-300/20 bg-emerald-300/10 p-3 text-sm text-emerald-50">
      <p className="font-black">FREE Card Cup • GW{comp.gameWeek} • N$0 entry</p>
      <p className="text-xs text-white/80">
        {weighted ? "1st prize: Rare 95%, Unique 4.5%, Epic 0.45%, Legendary 0.05%. 2nd and 3rd: Common card each." : String(comp.prizeDescription || "Card prizes for the top three finishers")}
      </p>
      <p className="text-xs text-white/60">All accepted entries share one leaderboard. Winner rarity is frozen once at settlement, with no entry threshold to unlock card prizes.</p>
      <InfoPill label="All FREE Cup entries" value={String(comp.entryCount || 0)} helper="All managers in this tournament" />
    </div>;
  }
  if (!vaultTournament) {
    return <div className="rounded-xl border border-cyan-300/20 bg-cyan-300/10 p-3 text-sm text-cyan-50">
      <p className="font-black">{comp.prizeDescription || "Tournament prize pool"}</p>
      <p className="mt-1 text-xs text-white/65">This tournament is not part of the official Prize Vault. Entry: {"N$" + money(comp.entryFee)}</p>
    </div>;
  }
  return <div className="space-y-2 rounded-xl border border-emerald-300/20 bg-emerald-300/10 p-3 text-sm text-emerald-50">
    <div className="flex flex-wrap items-center justify-between gap-2"><div><b>{comp.prizeDescription || "Prize Vault prize"}</b>{comp.prizeValue ? ` • value N$${money(comp.prizeValue)}` : ""}</div><Link href="/prize-vault" className="text-xs font-bold underline">View Prize Vault</Link></div>
    <div className="grid gap-2 sm:grid-cols-4">
      <InfoPill label="Entry" value={`N$${money(comp.entryFee)}`} helper="Per manager" />
      <InfoPill label="Prize Vault qualifying entries" value={String(comp.entryCount || 0)} helper="This GW only" />
      <InfoPill label="Unlock target" value={`N$${money(target)}`} helper="Prize ladder" />
      <InfoPill label="Current revenue" value={`N$${money(revenue)}`} helper={comp.prizeUnlocked ? "Unlocked" : `${progress}% unlocked`} />
    </div>
    <div className="h-2 overflow-hidden rounded-full bg-black/30"><div className="h-full rounded-full bg-emerald-300" style={{ width: `${progress}%` }} /></div>
    <p className="text-xs text-emerald-100/70">Only paid qualifying entries contribute to the Prize Vault. Free Cup entries are separate.</p>
  </div>;
}
function ArenaPulse({ label, value, helper, icon }: { label: string; value: string; helper: string; icon: ReactNode }) { return <div className="rounded-3xl border border-white/10 bg-black/30 p-4 shadow-[inset_0_1px_0_rgba(255,255,255,.08)]"><div className="mb-3 flex items-center justify-between"><div className="rounded-2xl border border-cyan-300/20 bg-cyan-300/10 p-2 text-cyan-100">{icon}</div><span className="text-[10px] font-black uppercase tracking-[0.22em] text-white/35">Arena</span></div><div className="text-[11px] uppercase tracking-[0.2em] text-white/45">{label}</div><div className="mt-1 text-2xl font-black text-white">{value}</div><div className="mt-1 text-xs text-white/45">{helper}</div></div>; }
function InfoPill({ label, value, helper }: { label: string; value: string; helper: string }) { return <div className="rounded-2xl border border-white/10 bg-black/25 p-3"><div className="text-[11px] uppercase tracking-[0.2em] text-white/45">{label}</div><div className="text-lg font-bold mt-1 text-white">{value}</div><div className="text-xs text-white/45 mt-1">{helper}</div></div>; }
function LoadingGrid() { return <div className="grid grid-cols-1 md:grid-cols-2 gap-4">{Array.from({ length: 2 }).map((_, i) => <Skeleton key={i} className="h-56 rounded-[2rem]" />)}</div>; }
function EmptyCard({ text }: { text: string }) { return <Card className="p-8 text-center border-white/10 bg-white/[0.06] text-white backdrop-blur-xl"><p className="text-white/55">{text}</p></Card>; }
function CompetitionGrid({ comps, enteredIds, onJoin }: { comps: CompetitionWithEntries[]; enteredIds: Set<number>; onJoin: (comp: CompetitionWithEntries) => void }) { return <div className="grid grid-cols-1 md:grid-cols-2 gap-4">{comps.map((comp) => <CompetitionCard key={comp.id} comp={comp} entered={enteredIds.has(comp.id)} onJoin={() => onJoin(comp)} />)}</div>; }
function CompetitionCard({ comp, entered, onJoin }: { comp: CompetitionWithEntries; entered: boolean; onJoin: () => void }) { const entryCount = n(comp.entryCount || (comp.entries || []).length); const maxEntries = n(comp.max_entries || comp.maxEntries); const progress = maxEntries ? Math.min(100, Math.round((entryCount / maxEntries) * 100)) : prizeProgress(comp); const countdown = tournamentCountdown(comp); const settlement = tournamentSettlementLabel(comp); const schedule = comp.entryOpen === false || comp.status === "active" || comp.status === "closed" ? `settles ${settlement}` : `entries lock in ${countdown}`; return <Card className="group relative overflow-hidden rounded-[2rem] border-white/10 bg-slate-950/70 p-0 text-white backdrop-blur-xl shadow-[0_24px_80px_rgba(2,6,23,.28)]"><div className="p-5 space-y-4"><div className="flex items-start justify-between gap-3"><div><Badge className="capitalize bg-primary/20 text-primary-foreground">{comp.tier}</Badge><h3 className="mt-2 text-xl font-black">{comp.name}</h3><p className="text-xs text-white/45">GW {comp.gameWeek} • {schedule}</p></div>{entered ? <Badge className="bg-emerald-400/20 text-emerald-100">Entered</Badge> : comp.entryOpen === false ? <Badge className="bg-red-400/20 text-red-100"><Lock className="mr-1 h-3 w-3" />Locked</Badge> : <Badge className="bg-cyan-400/20 text-cyan-100">Open</Badge>}</div><div className="rounded-xl border border-white/10 bg-white/[0.04] p-3 text-xs text-white/55"><Clock className="mr-2 inline h-3.5 w-3.5" />Premier League gameweek points only. Cup matches and fixtures after settlement are excluded.</div><PrizeEconomics comp={comp} /><div className="grid grid-cols-2 gap-2 text-sm"><InfoPill label="Entrants" value={`${entryCount}${maxEntries ? `/${maxEntries}` : ""}`} helper="This GW only" /><InfoPill label="Progress" value={`${progress}%`} helper={comp.prizeUnlocked ? "Prize unlocked" : "Prize locked"} /></div><div className="h-2 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full bg-cyan-300" style={{ width: `${progress}%` }} /></div><Button onClick={onJoin} disabled={entered || comp.entryOpen === false} className="w-full rounded-xl bg-primary font-bold">{entered ? "Already Entered" : comp.entryOpen === false ? "Closed" : `Enter N$${money(comp.entryFee)}`}</Button></div></Card>; }

