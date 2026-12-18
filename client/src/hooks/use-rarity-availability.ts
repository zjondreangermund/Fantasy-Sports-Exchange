import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { RarityAvailabilityRecord } from "../../../shared/rarity-availability";
export const RARITY_AVAILABILITY_KEY = ["/api/rarity-availability"] as const;
export function useRarityAvailability() {
  const cache = useQueryClient();
  const previousRevision = useRef<number | undefined>(undefined);
  const query = useQuery<RarityAvailabilityRecord>({
    queryKey: RARITY_AVAILABILITY_KEY, staleTime: 0, refetchInterval: 15000,
    refetchOnWindowFocus: true, refetchOnReconnect: true,
  });
  useEffect(() => {
    const revision = query.data?.revision;
    if (revision === undefined || previousRevision.current === revision) return;
    previousRevision.current = revision;
    for (const key of ["/api/competitions", "/api/prize-vault", "/api/marketplace", "/api/marketplace/loans", "/api/auctions/active", "/api/auctions/packs/active", "/api/user/cards", "/api/cards/my"]) {
      void cache.invalidateQueries({ queryKey: [key] });
    }
  }, [query.data?.revision, cache]);
  return query;
}
