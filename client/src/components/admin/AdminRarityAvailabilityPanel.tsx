import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CARD_RARITIES, type CardRarity, type RarityAvailabilityRecord } from "../../../../shared/rarity-availability";
import { useRarityAvailability, RARITY_AVAILABILITY_KEY } from "../../hooks/use-rarity-availability";
import { apiRequest } from "../../lib/queryClient";
import { Button } from "../ui/button";
export default function AdminRarityAvailabilityPanel() {
  const policy = useRarityAvailability();
  const cache = useQueryClient();
  const change = useMutation({
    mutationFn: async (input: { rarity: CardRarity; enabled: boolean; revision: number }) => {
      const res = await apiRequest("PATCH", "/api/admin/rarity-availability", input);
      return res.json() as Promise<RarityAvailabilityRecord>;
    },
    onSuccess: data => { cache.setQueryData(RARITY_AVAILABILITY_KEY, data); },
    onSettled: () => { void cache.invalidateQueries({ queryKey: RARITY_AVAILABILITY_KEY }); },
  });
  return <section className="space-y-4 rounded-xl border border-white/15 bg-black/30 p-4 text-white">
    <h2 className="text-xl font-bold">Card Rarity Control</h2>
    <p className="text-sm text-amber-200">Integration preview: these settings are saved, but public transaction enforcement is not yet connected. Do not use as a production pause switch.</p>
    {policy.isLoading ? <p>Loading settings…</p> : null}
    {policy.isError ? <p role="alert">Settings unavailable. <Button onClick={() => void policy.refetch()}>Retry</Button></p> : null}
    {change.isError ? <p role="alert">Change was not confirmed. Refresh settings and try again.</p> : null}
    {policy.data && !policy.isError ? CARD_RARITIES.map(rarity => {
      const enabled = policy.data!.enabled[rarity];
      return <div key={rarity} className="flex items-center justify-between gap-4 border-t border-white/10 py-3">
        <div><div className="font-bold capitalize">{rarity}</div><p className="text-sm text-white/70">{enabled ? "Enabled in policy" : "Paused in policy"}</p></div>
        <Button aria-label={(enabled ? "Pause " : "Enable ") + rarity} disabled={change.isPending} variant={enabled ? "outline" : "default"} onClick={() => {
          if (!window.confirm((enabled ? "Pause " : "Enable ") + rarity + " in the draft availability policy?")) return;
          change.mutate({rarity, enabled: !enabled, revision: policy.data!.revision});
        }}>{enabled ? "Pause" : "Enable"}</Button>
      </div>;
    }) : null}
  </section>;
}
