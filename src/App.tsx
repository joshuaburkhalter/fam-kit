import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { PWAProvider } from './context/PWAContext';
import { Navbar } from './components/Navbar';
import { MobileNav } from './components/MobileNav';
import { ActionFab } from './components/ActionFab';
import { ErrorBoundary } from './components/ui/ErrorBoundary';
import { ActionFabProvider } from './context/ActionFabContext';
import { GroceryPage } from './pages/GroceryPage';
import { MealsPage } from './pages/MealsPage';
import { CalendarPage } from './pages/CalendarPage';
import { SettingsPage } from './pages/SettingsPage';
import { SmartHomePage } from './pages/SmartHomePage';
import { AdminPage } from './pages/AdminPage';
import { LandingPage } from './pages/LandingPage';
import { LegalPage } from './pages/LegalPage';
import { PricingPage } from './pages/PricingPage';
import { PaywallModal } from './components/PaywallModal';
import { AuthPage } from './components/AuthPage';
import { usePWA } from './context/PWAContext';
import { AppUpdatingOverlay } from './components/AppUpdatingOverlay';
import { Loader2, ArrowRight, CheckCircle2, X } from 'lucide-react';
import { Toast } from './components/ui/Toast';

const VALID_TABS = ['grocery', 'meals', 'recipes', 'calendar', 'home', 'settings', 'family', 'admin'];
const LAST_TAB_KEY = 'homebase_last_active_tab';

function resolveInitialOverlayView(): 'privacy' | 'terms' | 'pricing' | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    // If returning from Stripe checkout, dismiss any overlay to display app dashboard
    if (params.has('stripe_session_id') || params.get('stripe_status') === 'success') {
      return null;
    }

    const p = window.location.pathname.toLowerCase();
    if (p === '/privacy' || p.startsWith('/privacy')) return 'privacy';
    if (p === '/terms' || p.startsWith('/terms')) return 'terms';
    if (p === '/pricing' || p.startsWith('/pricing')) return 'pricing';
    if (params.get('view') === 'privacy') return 'privacy';
    if (params.get('view') === 'terms') return 'terms';
    if (params.get('view') === 'pricing' || params.get('tab') === 'pricing') return 'pricing';
  } catch {}
  return null;
}

function resolveInitialTab(): string {
  if (typeof window === 'undefined') return 'grocery';

  try {
    const params = new URLSearchParams(window.location.search);
    const pathname = window.location.pathname.toLowerCase();

    // 1. Google OAuth return or explicit settings request
    if (
      params.has('google_sync') ||
      params.get('tab') === 'settings' ||
      pathname.startsWith('/settings')
    ) {
      return 'settings';
    }

    // 2. Explicit tab query parameter (e.g. /?tab=calendar)
    const tabParam = params.get('tab');
    if (tabParam && VALID_TABS.includes(tabParam)) {
      return tabParam === 'recipes' ? 'meals' : tabParam;
    }

    // 3. PWA recipe share target
    const shared = params.get('shared');
    const sharedUrl = params.get('url') || params.get('text');
    if (shared || sharedUrl || pathname.startsWith('/recipes')) {
      return 'meals';
    }

    // 4. Specific known path shortcuts
    if (pathname.startsWith('/grocery')) return 'grocery';
    if (pathname.startsWith('/meals') || pathname.startsWith('/meal-planner')) return 'meals';
    if (pathname.startsWith('/calendar')) return 'calendar';

    // 5. Restore user's last visited tab from previous session
    const saved = localStorage.getItem(LAST_TAB_KEY);
    if (saved && VALID_TABS.includes(saved)) {
      return saved === 'recipes' ? 'meals' : saved;
    }
  } catch {}

  return 'grocery';
}

export const AppContent: React.FC = () => {
  const { currentUser, isLoadingAuth, hasActiveAccess, verifyCheckoutSession } = usePWA();
  const [activeTab, setActiveTabState] = useState<string>(resolveInitialTab);
  const [visitedTabs, setVisitedTabs] = useState<Record<string, boolean>>(() => {
    const init = resolveInitialTab();
    return { [init]: true };
  });
  const tabScrollPositions = useRef<Record<string, number>>({});
  const pendingScrollRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (pendingScrollRef.current !== null && typeof window !== 'undefined') {
      const targetY = pendingScrollRef.current;
      pendingScrollRef.current = null;
      window.scrollTo({ top: targetY, left: 0, behavior: 'instant' as ScrollBehavior });
    }
  }, [activeTab]);

  const handleOpenPricing = useCallback(() => {
    window.history.pushState({}, '', '/pricing');
    setOverlayView('pricing');
  }, []);
  const [overlayView, setOverlayView] = useState<'privacy' | 'terms' | 'pricing' | null>(resolveInitialOverlayView);
  const [stripeSuccessMessage, setStripeSuccessMessage] = useState<string | null>(null);
  const [showAuthModal, setShowAuthModal] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      return (
        params.has('auth') ||
        params.has('login') ||
        params.has('register') ||
        params.has('join')
      );
    }
    return false;
  });
  const [authInitialTab, setAuthInitialTab] = useState<'login' | 'register'>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      return params.has('register') || params.has('join') ? 'register' : 'login';
    }
    return 'login';
  });
  const [showLandingForUser, setShowLandingForUser] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      return params.get('landing') === 'true' || params.get('view') === 'about';
    }
    return false;
  });

  const setActiveTab = (tab: string, replace: boolean = false) => {
    if (!VALID_TABS.includes(tab)) return;
    if (tab === activeTab) {
      // Tapping the active tab scrolls smoothly back to top (standard mobile UX)
      window.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
      return;
    }

    // Save scroll offset of the current tab before navigating away
    if (typeof window !== 'undefined') {
      tabScrollPositions.current[activeTab] = window.scrollY;
    }

    pendingScrollRef.current = tabScrollPositions.current[tab] || 0;
    setVisitedTabs((prev) => (prev[tab] ? prev : { ...prev, [tab]: true }));
    setActiveTabState(tab);

    try {
      localStorage.setItem(LAST_TAB_KEY, tab);
    } catch {}

    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (tab === 'grocery') {
        url.searchParams.delete('tab');
      } else {
        url.searchParams.set('tab', tab);
      }
      url.searchParams.delete('recipe');
      if (tab !== 'meals' && tab !== 'recipes') {
        url.searchParams.delete('subtab');
      }

      const newPath = url.pathname + (url.search ? url.search : '') + (url.hash ? url.hash : '');
      if (replace) {
        window.history.replaceState({ tab, type: 'tab' }, '', newPath);
      } else {
        window.history.pushState({ tab, type: 'tab' }, '', newPath);
      }
    }
  };

  // Prevent browser from auto-scrolling to saved history scroll offsets on tab switches
  useEffect(() => {
    if (typeof window !== 'undefined' && 'scrollRestoration' in window.history) {
      window.history.scrollRestoration = 'manual';
    }
  }, []);

  // Always scroll window to top whenever overlay changes
  useEffect(() => {
    if (overlayView) {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
    }
  }, [overlayView]);

  // Sync initial root state in history
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const currentTab = resolveInitialTab();
    const url = new URL(window.location.href);
    if (currentTab !== 'grocery' && !url.searchParams.has('tab')) {
      url.searchParams.set('tab', currentTab);
    }
    const newPath = url.pathname + (url.search ? url.search : '') + (url.hash ? url.hash : '');
    if (!window.history.state || !window.history.state.tab) {
      window.history.replaceState({ tab: currentTab, type: 'root' }, '', newPath);
    }
  }, []);

  // Intercept global link clicks to /privacy, /terms, /pricing and handle browser back/forward (phone back button)
  useEffect(() => {
    const handleLocationChange = (e: PopStateEvent) => {
      // 1. If popstate was triggered by an open drawer, cook mode, or recipe detail,
      // let their respective popstate handlers handle closing the view without shifting tabs.
      if (
        e.state?.type === 'drawer' ||
        e.state?.type === 'cook_mode' ||
        e.state?.type === 'recipe_detail' ||
        e.state?.type === 'admin_modal'
      ) {
        return;
      }

      // 2. Overlay views (privacy, terms, pricing)
      const overlay = resolveInitialOverlayView();
      setOverlayView(overlay);

      // 3. Modals (auth modal, landing)
      const params = new URLSearchParams(window.location.search);
      if (params.get('landing') === 'true' || params.get('view') === 'about' || e.state?.type === 'user_landing') {
        setShowLandingForUser(true);
      } else {
        setShowLandingForUser(false);
      }

      if (params.has('auth') || params.has('login') || params.has('register') || params.has('join') || e.state?.type === 'auth_modal') {
        setShowAuthModal(true);
      } else {
        setShowAuthModal(false);
      }

      // 4. Tab navigation from history state or URL parameter
      const stateTab = e.state?.tab;
      const urlTab = params.get('tab');
      const targetTab = stateTab || (urlTab && VALID_TABS.includes(urlTab) ? urlTab : 'grocery');
      setActiveTabState((prev) => {
        if (prev !== targetTab) {
          if (typeof window !== 'undefined') {
            tabScrollPositions.current[prev] = window.scrollY;
          }
          try {
            localStorage.setItem(LAST_TAB_KEY, targetTab);
          } catch {}
          pendingScrollRef.current = tabScrollPositions.current[targetTab] || 0;
          setVisitedTabs((prev) => (prev[targetTab] ? prev : { ...prev, [targetTab]: true }));
          return targetTab;
        }
        return prev;
      });
    };

    const handleLinkClick = (e: MouseEvent) => {
      const target = (e.target as HTMLElement).closest('a');
      if (!target) return;
      const href = target.getAttribute('href');
      if (href === '/privacy' || href?.startsWith('/privacy')) {
        e.preventDefault();
        window.history.pushState({ type: 'overlay', overlay: 'privacy' }, '', '/privacy');
        setOverlayView('privacy');
      } else if (href === '/terms' || href?.startsWith('/terms')) {
        e.preventDefault();
        window.history.pushState({ type: 'overlay', overlay: 'terms' }, '', '/terms');
        setOverlayView('terms');
      } else if (href === '/pricing' || href?.startsWith('/pricing')) {
        e.preventDefault();
        window.history.pushState({ type: 'overlay', overlay: 'pricing' }, '', '/pricing');
        setOverlayView('pricing');
      }
    };

    window.addEventListener('popstate', handleLocationChange);
    document.addEventListener('click', handleLinkClick);

    return () => {
      window.removeEventListener('popstate', handleLocationChange);
      document.removeEventListener('click', handleLinkClick);
    };
  }, [activeTab]);

  // Handle URL parameters for PWA share_target, OAuth callbacks, and Stripe Checkout returns
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (
      window.location.pathname.startsWith('/settings') ||
      params.has('google_sync') ||
      params.get('tab') === 'settings'
    ) {
      setActiveTab('settings');
    }
    const shared = params.get('shared');
    const sharedUrl = params.get('url') || params.get('text');
    if (shared || sharedUrl) {
      setActiveTab('meals');
    }

    // Stripe checkout return verification
    const stripeSessionId = params.get('stripe_session_id') || params.get('session_id');
    const stripeStatus = params.get('stripe_status');
    if (stripeSessionId) {
      verifyCheckoutSession(stripeSessionId)
        .then((res: any) => {
          if (res.success) {
            setOverlayView(null);
            setStripeSuccessMessage(res.message || 'Payment confirmed! Welcome to Homebase.');
            // Clean up query string and reset path to root
            window.history.replaceState({}, document.title, '/');
          }
        })
        .catch((err: any) => {
          console.error('Failed to verify Stripe session:', err);
        });
    } else if (stripeStatus === 'success') {
      setOverlayView(null);
      setStripeSuccessMessage('Payment confirmed! Welcome to Homebase.');
      window.history.replaceState({}, document.title, '/');
    }
  }, [verifyCheckoutSession]);

  // Top priority overlay views: Privacy Policy, Terms of Service, or Pricing
  if (overlayView === 'privacy' || overlayView === 'terms') {
    return (
      <LegalPage
        type={overlayView}
        onBack={() => {
          setOverlayView(null);
          if (window.history.length > 1) {
            window.history.back();
          } else {
            window.history.pushState({}, '', '/');
          }
        }}
      />
    );
  }

  if (overlayView === 'pricing') {
    return (
      <PricingPage
        onBack={() => {
          setOverlayView(null);
          if (window.history.length > 1) {
            window.history.back();
          } else {
            window.history.pushState({}, '', '/');
          }
        }}
        onOpenAuth={(mode) => {
          setAuthInitialTab(mode || 'login');
          setShowAuthModal(true);
          setOverlayView(null);
        }}
      />
    );
  }

  if (isLoadingAuth) {
    return (
      <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center gap-3 text-emerald-400">
        <Loader2 className="w-8 h-8 animate-spin" />
        <span className="text-xs text-slate-400 font-medium">Loading Homebase...</span>
      </div>
    );
  }

  // If user is not logged in: Show the public Landing Page by default
  if (!currentUser) {
    if (showAuthModal) {
      return (
        <AuthPage
          initialTab={authInitialTab}
          onBackToLanding={() => setShowAuthModal(false)}
        />
      );
    }
    return (
      <LandingPage
        onOpenAuth={(mode) => {
          setAuthInitialTab(mode || 'login');
          setShowAuthModal(true);
        }}
        onOpenPricing={() => {
          window.history.pushState({}, '', '/pricing');
          setOverlayView('pricing');
        }}
      />
    );
  }

  // If user is logged in, but their household does not have active closed beta invite access -> Closed Beta Gate
  if (!hasActiveAccess) {
    return <PaywallModal />;
  }

  // If logged in and active, but specifically requested to see the Landing Page / Install guide
  if (showLandingForUser) {
    return (
      <div className="relative">
        <LandingPage
          onOpenAuth={() => setShowLandingForUser(false)}
          onOpenPricing={() => {
            window.history.pushState({}, '', '/pricing');
            setOverlayView('pricing');
          }}
        />
        <div className="fixed bottom-6 right-6 z-50">
          <button
            onClick={() => setShowLandingForUser(false)}
            className="px-5 py-3 rounded-2xl bg-gradient-to-r from-emerald-500 to-teal-400 hover:from-emerald-400 hover:to-teal-300 text-slate-950 text-xs font-bold shadow-xl shadow-emerald-500/25 flex items-center gap-2 transition-all hover:scale-105 cursor-pointer"
          >
            <span>Return to App</span>
            <ArrowRight className="w-4 h-4" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background text-slate-100 flex flex-col selection:bg-emerald-500/30 selection:text-emerald-300">
      <Navbar activeTab={activeTab} setActiveTab={setActiveTab} onOpenPricing={handleOpenPricing} />

      <Toast
        message={stripeSuccessMessage}
        onClose={() => setStripeSuccessMessage(null)}
        icon={<CheckCircle2 className="w-4 h-4 text-emerald-400" />}
      />

      <main className="flex-1 w-full overflow-x-hidden">
        {/* Grocery Page: persistent keep-alive */}
        <div className={activeTab === 'grocery' ? 'block' : 'hidden'}>
          {visitedTabs['grocery'] && (
            <ErrorBoundary fallbackTitle="Unable to load grocery list">
              <GroceryPage />
            </ErrorBoundary>
          )}
        </div>

        {/* Meals & Recipes Page: persistent keep-alive */}
        <div className={(activeTab === 'meals' || activeTab === 'recipes') ? 'block' : 'hidden'}>
          {(visitedTabs['meals'] || visitedTabs['recipes']) && (
            <ErrorBoundary fallbackTitle="Unable to load meals & recipes">
              <MealsPage />
            </ErrorBoundary>
          )}
        </div>

        {/* Calendar Page: persistent keep-alive */}
        <div className={activeTab === 'calendar' ? 'block' : 'hidden'}>
          {visitedTabs['calendar'] && (
            <ErrorBoundary fallbackTitle="Unable to load calendar">
              <CalendarPage />
            </ErrorBoundary>
          )}
        </div>

        {/* Home Assistant / Smart Home: kept dynamic as requested so live updates/streams only run when active */}
        {activeTab === 'home' && (
          <ErrorBoundary fallbackTitle="Unable to load smart home controls">
            <SmartHomePage />
          </ErrorBoundary>
        )}

        {/* Settings & Family Page: persistent keep-alive */}
        <div className={(activeTab === 'settings' || activeTab === 'family') ? 'block' : 'hidden'}>
          {(visitedTabs['settings'] || visitedTabs['family']) && (
            <ErrorBoundary fallbackTitle="Unable to load settings">
              <SettingsPage onOpenPricing={handleOpenPricing} />
            </ErrorBoundary>
          )}
        </div>

        {/* Admin Page: dynamic mount */}
        {activeTab === 'admin' && (
          <ErrorBoundary fallbackTitle="Unable to load admin console">
            <AdminPage
              onBack={() => {
                if (window.history.length > 1) {
                  window.history.back();
                } else {
                  setActiveTab('grocery');
                }
              }}
            />
          </ErrorBoundary>
        )}
      </main>

      <MobileNav activeTab={activeTab} setActiveTab={setActiveTab} />
      <ActionFab activeTab={activeTab} />
    </div>
  );
};

export function App() {
  return (
    <PWAProvider>
      <ActionFabProvider>
        <AppContent />
      </ActionFabProvider>
      <AppUpdatingOverlay />
    </PWAProvider>
  );
}

export default App;
