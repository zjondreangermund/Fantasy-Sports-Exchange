export const CARD_RARITIES = ["common", "rare", "unique", "epic", "legendary"] as const;
export type CardRarity = typeof CARD_RARITIES[number];
export type RarityAvailability = Record<CardRarity, boolean>;
export const INITIAL_RARITY_AVAILABILITY: Readonly<RarityAvailability> = Object.freeze({
  common: true, rare: true, unique: true, epic: false, legendary: false,
});
export interface RarityAvailabilityRecord {
  enabled: RarityAvailability;
  revision: number;
  updatedAt: string;
}
export function isCardRarity(value: unknown): value is CardRarity {
  return typeof value === "string" && (CARD_RARITIES as readonly string[]).includes(value);
}
export function isRarityEnabled(policy: RarityAvailability, rarity: unknown): boolean {
  return isCardRarity(rarity) && policy[rarity] === true;
}
