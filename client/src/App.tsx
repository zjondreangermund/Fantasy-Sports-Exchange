import CommonCollectionManager from "./components/CommonCollectionManager";
import WeeklyCommonMintDialog from "./components/WeeklyCommonMintDialog";
import InteractionActivityTracker from "./components/InteractionActivityTracker";
import {captureCommunityLink} from "./lib/community-intent";
import PageActivityTracker from "./components/PageActivityTracker";
import DepartureLoginPrompt from "./components/DepartureLoginPrompt";
import * as React from "react";
import { Switch, Route, useLocation } from "wouter";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { Monitor, Smartphone } from "lucide-react";

import { Toaster } from "./components/ui/toaster";
import { TooltipProvider } from "./components/ui/tooltip";
import { SidebarProvider, SidebarTrigger } from "./components/ui/sidebar";
import { AppSidebar } from "./components/app-sidebar";
import { ThemeProvider, ThemeToggle } from "./components/ThemeProvider";
import StadiumAmbientLayer from "./components/StadiumAmbientLayer";
import RouteSceneBackground from "./components/RouteSceneBackground";
import FloatingSupportWidget from "./components/FloatingSupportWidget";
import FloatingEventNotifications from "./components/FloatingEventNotifications";
import LivePulseDock from "./components/LivePulseDock";
import MatchdayQuickDock from "./components/MatchdayQuickDock";
import MarketplaceFloorNotice from "./components/MarketplaceFloorNotice";
import MobileNavDock from "./components/MobileNavDock";
import NativeMobileShell from "./components/native/NativeMobileShell";
import SiteFooter from "./components/SiteFooter";
import PageScene, { routeToPageSceneVariant } from "./components/PageScene";
import SecurityModeBanner from "./components/SecurityModeBanner";
import GuidedHoverHelp from "./components/GuidedHoverHelp";
import GlobalActionToasts from "./components/GlobalActionToasts";
import CommonCardRewardChoiceDialog from "./components/CommonCardRewardChoiceDialog";
import PendingPrizeClaimPopup from "./components/PendingPrizeClaimPopup";
import LoginPendingCardMintDialog from "./components/LoginPendingCardMintDialog";
import SignupWelcomePopup from "./components/SignupWelcomePopup";
import { useAuth } from "./hooks/use-auth";
import { useScrollRepair } from "./hooks/use-scroll-repair";
import { applySiteView, getSiteViewMode, isNativeMobileApp, type SiteViewMode } from "./lib/site-view";
import { Skeleton } from "./components/ui/skeleton";

import NotFound from "./pages/not-found";
import AppErrorBoundary from "./components/AppErrorBoundary";

const LandingPage = React.lazy(() => import("./pages/landing"));
const ContactPage = React.lazy(() => import("./pages/contact"));
const InstallPage = React.lazy(() => import("./pages/install"));
const FreeGameweekLandingPage = React.lazy(() => import("./pages/free-gameweek"));
const LegalCentrePage = React.lazy(() => import("./pages/legal-centre"));
const ScoringRulesPage = React.lazy(() => import("./pages/scoring-rules"));
const TrustCentrePage = React.lazy(() => import("./pages/trust-centre"));
const OnboardingPage = React.lazy(() => import("./pages/onboarding"));
const OnboardingPacksScene = React.lazy(() => import("./pages/onboarding-packs"));
const OnboardingTunnelPage = React.lazy(() => import("./pages/onboarding-tunnel"));
const CardRevealPage = React.lazy(() => import("./pages/card-reveal"));
const DashboardPage = React.lazy(() => import("./pages/dashboard"));
const NativeMobileDashboard = React.lazy(() => import("./components/native/NativeMobileDashboard"));
const AnalyticsPage = React.lazy(() => import("./pages/analytics"));
const LiveLineupPage = React.lazy(() => import("./pages/live-lineup"));
const SelectSquadPage = React.lazy(() => import("./pages/select-squad"));
const CollectionPage = React.lazy(() => import("./pages/collection-clean"));
const MarketplacePage = React.lazy(() => import("./pages/marketplace-v2"));
const AuctionsPage = React.lazy(() => import("./pages/auctions"));
const WalletPage = React.lazy(() => import("./pages/wallet"));
const AccountPage = React.lazy(() => import("./pages/account"));
const CompetitionsPage = React.lazy(() => import("./pages/competitions-vault"));
const MyEntriesPage = React.lazy(() => import("./pages/my-entries"));
const TrophyCabinetPage = React.lazy(() => import("./pages/trophy-cabinet"));
const PrizeVaultPage = React.lazy(() => import("./pages/prize-vault"));
const PremierLeaguePage = React.lazy(() => import("./pages/premier-league"));
const AdminPage = React.lazy(() => import("./pages/admin"));
const AdminLiveDataPage = React.lazy(() => import("./pages/admin-live-data"));
const CardLabPage = React.lazy(() => import("./pages/card-lab"));

const ADMIN_TEST_TOOLS_ENABLED = import.meta.env.DEV || import.meta.env.VITE_ENABLE_ADMIN_TEST_TOOLS === "true";

const legalInfoPaths = [
  "/about", "/contact", "/contact-us", "/help", "/faq",
  "/terms", "/terms-and-conditions", "/privacy-policy", "/rules", "/game-rules",
  "/legal/terms", "/legal/game-rules", "/legal/privacy", "/legal/aml-kyc", "/legal/cookies", "/legal/refunds",
  "/legal/responsible-play", "/legal/fair-play", "/legal/marketplace", "/legal/prize-vault", "/legal/scoring",
];
const trustInfoPaths = ["/trust/status", "/trust/security", "/trust/payments", "/trust/releases", "/trust/roadmap"];
const publicInfoPaths = [...legalInfoPaths, ...trustInfoPaths];

function RouteFallback() {
  return <div className="flex min-h-40 flex-1 items-center justify-center"><Skeleton className="h-8 w-32" /></div>;
}

function legalRouteElements() {
  return [
    <Route key="/legal/scoring" path="/legal/scoring" component={ScoringRulesPage} />,
    ...legalInfoPaths.filter((path) => path !== "/legal/scoring").map((path) => <Route key={path} path={path} component={path === "/contact" || path === "/contact-us" ? ContactPage : LegalCentrePage} />),
    ...trustInfoPaths.map((path) => <Route key={path} path={path} component={TrustCentrePage} />),
  ];
}

function AdminGate({ children }: { children: React.ReactNode }) {
  const { data, isLoading } = useQuery<{ isAdmin: boolean }>({ queryKey: ["/api/admin/check"], retry: false, staleTime: 60_000 });
  if (isLoading) return <RouteFallback />;
  if (!data?.isAdmin) {
    return <main className="flex min-h-[60vh] items-center justify-center px-4 text-white"><div className="w-full max-w-lg rounded-[2rem] border border-red-300/20 bg-slate-950/90 p-8 text-center shadow-2xl"><p className="text-xs font-black uppercase tracking-[.2em] text-red-200">Restricted area</p><h1 className="mt-3 text-3xl font-black">Admin access required</h1><p className="mt-3 text-sm leading-6 text-slate-400">This page is available only to authorised Fantasy Arena administrators.</p><a href="/" className="mt-6 inline-flex rounded-xl bg-cyan-300 px-5 py-3 text-sm font-black text-slate-950">Return to dashboard</a></div></main>;
  }
  return <>{children}</>;
}

function AdminDashboardRoute() { return <AdminGate><AdminPage /></AdminGate>; }
function AdminLiveDataRoute() { return <AdminGate><AdminLiveDataPage /></AdminGate>; }
function CardLabRoute() { return <AdminGate><CardLabPage /></AdminGate>; }
function DashboardRoute() { return isNativeMobileApp() ? <NativeMobileDashboard /> : <DashboardPage />; }

function AuthenticatedRouter() {
  const { data: onboarding, isLoading } = useQuery<{ completed: boolean }>({ queryKey: ["/api/onboarding/status"] });
  if (isLoading) return <div className="flex min-h-40 flex-1 items-center justify-center"><Skeleton className="h-8 w-32" /></div>;

  if (onboarding && !onboarding.completed) {
    return (
      <React.Suspense fallback={<RouteFallback />}>
        <Switch>
          {legalRouteElements()}
          <Route path="/onboarding" component={OnboardingPage} />
          <Route path="/onboarding-packs" component={OnboardingPacksScene} />
          <Route path="/onboarding-tunnel" component={OnboardingTunnelPage} />
          <Route path="/card-reveal" component={CardRevealPage} />
          <Route component={OnboardingPage} />
        </Switch>
      </React.Suspense>
    );
  }

  return (
    <React.Suspense fallback={<RouteFallback />}>
      <Switch>
        {legalRouteElements()}
        <Route path="/free" component={CompetitionsPage} />
        <Route path="/play-free" component={CompetitionsPage} />
        <Route path="/" component={DashboardRoute} />
        <Route path="/dashboard" component={DashboardRoute} />
        <Route path="/analytics" component={AnalyticsPage} />
        <Route path="/live-lineup" component={LiveLineupPage} />
        <Route path="/select-squad" component={SelectSquadPage} />
        <Route path="/onboarding" component={OnboardingPage} />
        <Route path="/onboarding-packs" component={OnboardingPacksScene} />
        <Route path="/onboarding-tunnel" component={OnboardingTunnelPage} />
        <Route path="/card-reveal" component={CardRevealPage} />
        <Route path="/competitions" component={CompetitionsPage} />
        <Route path="/my-entries" component={MyEntriesPage} />
        <Route path="/trophy-cabinet" component={TrophyCabinetPage} />
        <Route path="/prize-vault" component={PrizeVaultPage} />
        <Route path="/premier-league" component={PremierLeaguePage} />
        <Route path="/leagues" component={PremierLeaguePage} />
        {ADMIN_TEST_TOOLS_ENABLED ? <Route path="/card-lab" component={CardLabRoute} /> : null}
        <Route path="/collection" component={CollectionPage} />
        <Route path="/marketplace" component={MarketplacePage} />
        <Route path="/auctions" component={AuctionsPage} />
        <Route path="/wallet" component={WalletPage} />
        <Route path="/account" component={AccountPage} />
        <Route path="/profile" component={AccountPage} />
        <Route path="/admin/live-data" component={AdminLiveDataRoute} />
        <Route path="/admin" component={AdminDashboardRoute} />
        <Route component={NotFound} />
      </Switch>
    </React.Suspense>
  );
}

function AuthenticatedApp() {
  const [siteView, setSiteView] = React.useState<SiteViewMode>(() => getSiteViewMode());
  const [location] = useLocation();
  const nativeApp = isNativeMobileApp();
  const isPlayRoute = location.startsWith("/competitions") || location.startsWith("/my-entries") || location.startsWith("/trophy-cabinet") || location.startsWith("/prize-vault") || location.startsWith("/free") || location.startsWith("/play-free");
  const isInfoRoute = publicInfoPaths.includes(location);
  const showMarketplaceFloors = location.startsWith("/collection") || location.startsWith("/marketplace");
  const style = { "--sidebar-width": "16rem", "--sidebar-width-icon": "3rem" };
  const { data: user } = useQuery<{ managerTeamName?: string }>({ queryKey: ["/api/user"] });
  const { data: onboardingStatus, isLoading: onboardingStatusLoading } = useQuery<{ completed: boolean }>({ queryKey: ["/api/onboarding/status"] });
  const teamName = user?.managerTeamName || "Your Stadium";
  useScrollRepair(location);

  React.useEffect(() => {
    const controller = new AbortController();
    fetch("/api/audit/client-event", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: "route_view", path: location, title: document.title, ts: new Date().toISOString() }), signal: controller.signal }).catch(() => {});
    return () => controller.abort();
  }, [location]);

  if (onboardingStatusLoading) {
    return <div className="flex h-[100dvh] w-full items-center justify-center overflow-hidden bg-[#02040d]"><RouteFallback /></div>;
  }

  // Incomplete signup deliberately lives outside SidebarProvider/app-shell.
  // This prevents dashboard chrome and the global app scroll rules from taking
  // space away from the starter draft, and gives onboarding its own touch scroll.
  if (onboardingStatus && !onboardingStatus.completed) {
    return <div className="h-[100dvh] w-full overflow-hidden bg-[#02040d]"><AppErrorBoundary key={location} scope={`onboarding-route:${location}`}><AuthenticatedRouter /></AppErrorBoundary></div>;
  }

  // The native APK is intentionally its own compact mobile product. It reuses
  // the same authenticated routes and APIs, but never mounts the desktop sidebar,
  // stadium layers, floating docks or desktop view controls.
  if (nativeApp) {
    return <NativeMobileShell><AuthenticatedRouter /></NativeMobileShell>;
  }

  return (
    <SidebarProvider className="h-[100dvh] min-h-0 overflow-hidden" style={style as React.CSSProperties}>
      <div className={`app-shell flex h-full min-h-0 w-full overflow-hidden bg-black ${isPlayRoute ? "play-route-shell" : ""}`}>
        <AppSidebar />
        <div className={`app-content relative isolate flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${isPlayRoute ? "play-route-content" : ""}`}>
          <RouteSceneBackground pathname={location} />
          {!isPlayRoute && !isInfoRoute && <StadiumAmbientLayer teamName={teamName} />}
          <header className="relative z-50 flex shrink-0 items-center justify-between gap-2 border-b border-white/10 bg-black/80 p-2">
            <div className="flex min-w-0 items-center gap-2"><SidebarTrigger data-testid="button-sidebar-toggle" className="h-10 w-10 shrink-0 rounded-xl border border-white/15 bg-white/5" /><span className="truncate text-xs font-bold text-white/65">Show / hide menu</span></div>
            <div className="flex shrink-0 items-center gap-1.5"><button type="button" onClick={() => setSiteView(applySiteView(siteView === "desktop" ? "mobile" : "desktop"))} aria-label={siteView === "desktop" ? "Switch to mobile site view" : "Switch to desktop site view"} title={siteView === "desktop" ? "Switch to mobile view" : "Switch to desktop view"} className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/15 bg-white/5 px-2 text-[11px] font-bold text-white/75 hover:bg-white/10">{siteView === "desktop" ? <Smartphone className="h-4 w-4" /> : <Monitor className="h-4 w-4" />}<span className="hidden sm:inline">{siteView === "desktop" ? "Mobile view" : "Desktop view"}</span></button><ThemeToggle /></div>
          </header>
          {!isInfoRoute && <AppErrorBoundary scope="LivePulseDock" optional><LivePulseDock /></AppErrorBoundary>}
          {showMarketplaceFloors && <MarketplaceFloorNotice />}
          <main className={`app-scroll-root relative z-10 flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto ${isPlayRoute ? "play-route-scroll" : ""}`} data-app-scroll-root>
            <div className="app-page-content min-w-0 flex-none" data-page-scroll-content data-fixed-docks={isInfoRoute ? "false" : "true"}><AppErrorBoundary key={location} scope={`route:${location}`}><AuthenticatedRouter /></AppErrorBoundary></div>
            {isInfoRoute && <SiteFooter />}
          </main>
          {!isInfoRoute && <AppErrorBoundary scope="MatchdayQuickDock" optional><MatchdayQuickDock /></AppErrorBoundary>}
          {!isInfoRoute && <MobileNavDock />}
          {!isInfoRoute && <AppErrorBoundary scope="FloatingEventNotifications" optional><FloatingEventNotifications /></AppErrorBoundary>}

        </div>
      </div>
    </SidebarProvider>
  );
}

function PublicRouter() {
  return <React.Suspense fallback={<RouteFallback />}><Switch>{legalRouteElements()}<Route path="/free" component={FreeGameweekLandingPage} /><Route path="/play-free" component={FreeGameweekLandingPage} /><Route component={LandingPage} /></Switch></React.Suspense>;
}

function AppContent() {
  const { user, isLoading } = useAuth();
  React.useEffect(()=>{captureCommunityLink();},[]);
  React.useEffect(() => { const params = new URLSearchParams(window.location.search); const ref = String(params.get("ref") || "").trim(); if (ref) localStorage.setItem("fantasy_referral_code", ref); }, []);
  React.useEffect(() => { if (!user) return; const code = localStorage.getItem("fantasy_referral_code"); if (!code) return; fetch("/api/referrals/claim", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) }).then(() => localStorage.removeItem("fantasy_referral_code")).catch(() => {}); }, [user]);
  if (window.location.pathname.replace(/\/$/, "") === "/install") return <React.Suspense fallback={<RouteFallback />}><InstallPage /></React.Suspense>;
  if (isLoading) return <div className="flex min-h-screen items-center justify-center bg-background"><div className="flex flex-col items-center gap-4"><Skeleton className="h-12 w-12 rounded-md" /><Skeleton className="h-4 w-32" /></div></div>;
  if (!user) { const pathname = window.location.pathname || "/"; return <PageScene variant={routeToPageSceneVariant(pathname, false)} className="min-h-screen"><PublicRouter /></PageScene>; }
  return <><AuthenticatedApp />{!isNativeMobileApp()?<AppErrorBoundary scope="FloatingSupportWidget" optional><FloatingSupportWidget /></AppErrorBoundary>:null}</>;
}

export default function App() {
  const nativeApp = isNativeMobileApp();
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <TooltipProvider>
          <AppErrorBoundary scope="SecurityModeBanner" optional><SecurityModeBanner /></AppErrorBoundary>
          {!nativeApp ? <AppErrorBoundary scope="GuidedHoverHelp" optional><GuidedHoverHelp /></AppErrorBoundary> : null}
          <AppErrorBoundary scope="ActivityTracker" optional><PageActivityTracker /><InteractionActivityTracker /></AppErrorBoundary>
          <AppContent />
          <AppErrorBoundary scope="SignupWelcomePopup" optional><SignupWelcomePopup /></AppErrorBoundary>
          <AppErrorBoundary scope="PendingPrizeClaimPopup" optional><PendingPrizeClaimPopup /></AppErrorBoundary>
          <AppErrorBoundary scope="DepartureLoginPrompt" optional><DepartureLoginPrompt /></AppErrorBoundary>
          <AppErrorBoundary scope="LoginPendingCardMintDialog" optional><LoginPendingCardMintDialog /></AppErrorBoundary>
          <AppErrorBoundary scope="CommonCardRewardChoiceDialog" optional><CommonCardRewardChoiceDialog />
          <WeeklyCommonMintDialog />
          <CommonCollectionManager /></AppErrorBoundary>
          <AppErrorBoundary scope="GlobalActionToasts" optional><GlobalActionToasts /></AppErrorBoundary>
          <Toaster />
        </TooltipProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
