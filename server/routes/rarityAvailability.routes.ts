import type { Express } from "express";
import { isCardRarity } from "../../shared/rarity-availability.js";
import { getRarityAvailability, setRarityAvailability, RarityRevisionConflict } from "../services/rarityAvailability.js";

export function registerRarityAvailabilityRoutes(app: Express, deps: { requireAuth: any; isAdmin: any }) {
  const { requireAuth, isAdmin } = deps;
  app.get("/api/rarity-availability", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try { return res.json(await getRarityAvailability()); }
    catch (error) { console.error("Rarity policy read failed", error); return res.status(503).json({ message: "Rarity settings unavailable" }); }
  });
  app.patch("/api/admin/rarity-availability", requireAuth, isAdmin, async (req: any, res) => {
    res.setHeader("Cache-Control", "no-store");
    const { rarity, enabled, revision } = req.body || {};
    if (!isCardRarity(rarity) || typeof enabled !== "boolean" || !Number.isSafeInteger(revision) || revision < 0) {
      return res.status(400).json({ message: "A valid rarity, boolean enabled and revision are required" });
    }
    const actor = String(req.authUserId || req.user?.claims?.sub || req.user?.id || "");
    if (!actor) return res.status(403).json({ message: "Administrator identity required" });
    try { return res.json(await setRarityAvailability(rarity, enabled, revision, actor)); }
    catch (error) {
      if (error instanceof RarityRevisionConflict) return res.status(409).json({ message: error.message });
      console.error("Rarity policy write failed", error);
      return res.status(503).json({ message: "Rarity settings update failed" });
    }
  });
}
