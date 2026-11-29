import type { Express } from "express";
import { registerDailyLoginRewardRoutes } from "../routes/dailyLoginReward.routes.js";
import { strictReadOnlyGuard } from "./readOnlyGuard.js";
import {publicProviderPayload} from "../../shared/player-facing-status.js";

function isProductionTestTournament(value: any) {
  return String(value?.name || "").trim().toUpperCase().startsWith("[TEST]");
}

/**
 * Registers the final global protection layer before any application routes.
 * The strict guard is intentionally installed here because this function is
 * called immediately after the base security middleware and before route
 * registration in server/index.ts.
 */
export function registerProductionResponseFilters(app: Express) {
  app.use(strictReadOnlyGuard);
  // The existing authenticated admin endpoints retain full diagnostics.
  // Ordinary APIs expose friendly text, not technical provider error messages.
  app.use("/api", (req,res,next)=>{
    const adminRoute=/^\/admin(?:\/|$)/.test(req.path);
    const providerRoute=/^\/(?:football|epl|leagues|competitions|marketplace|user\/cards|cards|lineup|rewards|daily-login|home|player-profile)(?:\/|$)/.test(req.path);
    const sendJson=res.json.bind(res);
    res.json=((body:any)=>{
      if(adminRoute||res.locals.providerDiagnostics===true)return sendJson(body);
      return sendJson(providerRoute||res.statusCode>=400?publicProviderPayload(body):body);
    }) as typeof res.json;
    next();
  });
  registerDailyLoginRewardRoutes(app);

  app.use((req, res, next) => {
    if (req.method !== "GET" || req.path !== "/api/competitions") {
      next();
      return;
    }

    const originalJson = res.json.bind(res);
    res.json = ((body: any) => {
      if (Array.isArray(body)) {
        return originalJson(body.filter((item) => !isProductionTestTournament(item)));
      }

      if (body && Array.isArray(body.competitions)) {
        return originalJson({
          ...body,
          competitions: body.competitions.filter((item: any) => !isProductionTestTournament(item)),
        });
      }

      return originalJson(body);
    }) as typeof res.json;

    next();
  });
}
