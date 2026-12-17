import { useQuery } from "@tanstack/react-query";
import type { RarityAvailabilityRecord } from "../../../shared/rarity-availability";
export const RARITY_AVAILABILITY_KEY = ["/api/rarity-availability"] as const;
export function useRarityAvailability() {
  return useQuery<RarityAvailabilityRecord>({
    queryKey: RARITY_AVAILABILITY_KEY, staleTime: 0, refetchInterval: 15000,
    refetchOnWindowFocus: true, refetchOnReconnect: true,
  });
}
