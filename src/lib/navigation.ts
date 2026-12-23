// Navigation registry — single source of truth for desktop sidebar,
// mobile drawer, and mobile bottom-nav.

import {
  Activity,
  BarChart3,
  Bell,
  Brain,
  History,
  Layers,
  LayoutDashboard,
  Orbit,
  PlayCircle,
  Radio,
  Radar,
  ShieldAlert,
  ShieldCheck,
  Target,
  TrendingUp,
  Users,
  CreditCard,
  Palette,
  Menu,
  Sliders,
  Send,
} from "lucide-react";

export type NavStatus = "LIVE" | "RESEARCH" | "PROVIDER_PENDING" | "COMING_SOON" | "INTERNAL";

export type NavSection = "CORE" | "ANALYTICS" | "ALERTS" | "INTELLIGENCE" | "SYSTEM";

export type NavItem = {
  id: string;
  label: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  to?: string;
  href?: string;
  section: NavSection;
  order: number;
  status: NavStatus;
  desktopVisible: boolean;
  mobileVisible: boolean;
  mobileBottom?: boolean;
  bottomOrder?: number;
  minRole?: "guest" | "user" | "pro" | "admin" | "superadmin";
  badge?: string;
};

export const NAV_REGISTRY: NavItem[] = [
  // CORE
  {
    id: "dashboard",
    label: "Dashboard",
    icon: LayoutDashboard,
    to: "/dashboard",
    section: "CORE",
    order: 10,
    status: "LIVE",
    desktopVisible: true,
    mobileVisible: true,
    mobileBottom: true,
    bottomOrder: 1,
  },
  {
    id: "astro-levels",
    label: "Astro Levels & Cube",
    icon: Orbit,
    to: "/astro",
    section: "CORE",
    order: 20,
    status: "LIVE",
    desktopVisible: true,
    mobileVisible: true,
    mobileBottom: true,
    bottomOrder: 2,
    badge: "360° CUBE",
  },
  {
    id: "live-chart",
    label: "Live Chart",
    icon: BarChart3,
    to: "/live-chart",
    section: "CORE",
    order: 41,
    status: "LIVE",
    desktopVisible: true,
    mobileVisible: true,
    mobileBottom: true,
    bottomOrder: 3,
  },
  {
    id: "liquidity-heatmap",
    label: "Liquidity & Orderflow Desk",
    icon: Layers,
    to: "/liquidity-heatmap",
    section: "CORE",
    order: 41.5,
    status: "RESEARCH",
    desktopVisible: true,
    mobileVisible: true,
  },
  {
    id: "unicorn-radar",
    label: "Unicorn & SMT Radar",
    icon: Radar,
    to: "/unicorn-radar",
    section: "CORE",
    order: 42,
    status: "LIVE",
    desktopVisible: true,
    mobileVisible: true,
    badge: "LIVE",
  },
  {
    id: "ict-paper",
    label: "PAPER-TRADING DESK",
    icon: Activity,
    to: "/ict-paper",
    section: "CORE",
    order: 42.5,
    status: "RESEARCH",
    desktopVisible: true,
    mobileVisible: true,
    badge: "PAPER",
  },
  {
    id: "screener",
    label: "Intraday Screener",
    icon: Radar,
    to: "/screener",
    section: "CORE",
    order: 42.7,
    status: "RESEARCH",
    desktopVisible: true,
    mobileVisible: true,
    badge: "SCAN",
  },
  {
    id: "chronowheel",
    label: "ChronoWheel (GCD)",
    icon: Orbit,
    to: "/chronowheel",
    section: "CORE",
    order: 43,
    status: "LIVE",
    desktopVisible: true,
    mobileVisible: true,
    badge: "QUANT",
  },
  {
    id: "fo-ban-list",
    label: "F&O Ban & MWPL",
    icon: ShieldAlert,
    to: "/fo-ban-list",
    section: "CORE",
    order: 44,
    status: "LIVE",
    desktopVisible: true,
    mobileVisible: true,
    badge: "NSE",
  },
  {
    id: "decision",
    label: "Decision",
    icon: Brain,
    to: "/decision",
    section: "CORE",
    order: 60,
    status: "LIVE",
    desktopVisible: true,
    mobileVisible: true,
  },

  // ANALYTICS
  {
    id: "backtest",
    label: "Backtest",
    icon: History,
    to: "/backtest",
    section: "ANALYTICS",
    order: 110,
    status: "RESEARCH",
    desktopVisible: true,
    mobileVisible: true,
  },
  {
    id: "signal-accuracy",
    label: "Signal Accuracy",
    icon: BarChart3,
    to: "/signal-accuracy",
    section: "ANALYTICS",
    order: 120,
    status: "RESEARCH",
    desktopVisible: true,
    mobileVisible: true,
  },
  {
    id: "market-replay",
    label: "Market Replay",
    icon: PlayCircle,
    to: "/market-replay",
    section: "ANALYTICS",
    order: 130,
    status: "RESEARCH",
    desktopVisible: true,
    mobileVisible: true,
  },
  {
    id: "options-chain",
    label: "AI LTP Calculator",
    icon: Layers,
    to: "/options-chain",
    section: "ANALYTICS",
    order: 140,
    badge: "COA 1.0",
    status: "LIVE",
    desktopVisible: true,
    mobileVisible: true,
  },
  {
    id: "options-analytics",
    label: "Options Analytics",
    icon: Layers,
    to: "/options-analytics",
    section: "ANALYTICS",
    order: 150,
    status: "PROVIDER_PENDING",
    desktopVisible: true,
    mobileVisible: true,
  },
  {
    id: "combined-pcr",
    label: "Combined PCR",
    icon: Layers,
    to: "/combined-pcr",
    section: "ANALYTICS",
    order: 155,
    status: "RESEARCH",
    desktopVisible: true,
    mobileVisible: true,
  },
  {
    id: "market-breadth",
    label: "Market Breadth",
    icon: Activity,
    to: "/market-breadth",
    section: "ANALYTICS",
    order: 160,
    status: "PROVIDER_PENDING",
    desktopVisible: true,
    mobileVisible: true,
  },
  {
    id: "strategy-analytics",
    label: "Strategy Analytics",
    icon: BarChart3,
    to: "/strategy-analytics",
    section: "ANALYTICS",
    order: 170,
    status: "RESEARCH",
    desktopVisible: true,
    mobileVisible: true,
  },
  {
    id: "option-strategy",
    label: "NIFTY50 Buying",
    icon: Target,
    to: "/option-strategy",
    section: "ANALYTICS",
    order: 180,
    status: "LIVE",
    desktopVisible: true,
    mobileVisible: true,
  },

  // ALERTS
  {
    id: "alerts",
    label: "Alert Center",
    icon: Bell,
    to: "/alerts",
    section: "ALERTS",
    order: 210,
    status: "RESEARCH",
    desktopVisible: true,
    mobileVisible: true,
  },
  {
    id: "telegram-log",
    label: "Telegram Log",
    icon: Radio,
    to: "/telegram-log",
    section: "ALERTS",
    order: 220,
    status: "RESEARCH",
    desktopVisible: true,
    mobileVisible: true,
  },

  // INTELLIGENCE
  {
    id: "live-option-terminal",
    label: "Option Strategy Terminal",
    icon: Target,
    to: "/live-option-terminal",
    section: "INTELLIGENCE",
    order: 310,
    status: "LIVE",
    desktopVisible: true,
    mobileVisible: true,
  },
  {
    id: "ai-market-assistant",
    label: "AI Market Assistant",
    icon: Brain,
    to: "/ai-market-assistant",
    section: "INTELLIGENCE",
    order: 320,
    status: "RESEARCH",
    desktopVisible: true,
    mobileVisible: true,
  },
  {
    id: "institutional-flow",
    label: "Institutional Flow",
    icon: Activity,
    to: "/institutional-flow",
    section: "INTELLIGENCE",
    order: 330,
    status: "PROVIDER_PENDING",
    desktopVisible: true,
    mobileVisible: true,
  },
  {
    id: "multi-asset-intelligence",
    label: "Multi-Asset Intelligence",
    icon: Radio,
    to: "/multi-asset-intelligence",
    section: "INTELLIGENCE",
    order: 340,
    status: "RESEARCH",
    desktopVisible: true,
    mobileVisible: true,
  },

  // SYSTEM
  {
    id: "status",
    label: "System Status",
    icon: ShieldCheck,
    to: "/status",
    section: "SYSTEM",
    order: 410,
    status: "INTERNAL",
    desktopVisible: true,
    mobileVisible: false,
  },
  {
    id: "provider-health",
    label: "Provider Health",
    icon: ShieldCheck,
    to: "/admin/providers",
    section: "SYSTEM",
    order: 420,
    status: "INTERNAL",
    desktopVisible: true,
    mobileVisible: false,
  },
  {
    id: "admin-users",
    label: "User Management",
    icon: Users,
    to: "/admin/users",
    section: "SYSTEM",
    order: 430,
    status: "INTERNAL",
    desktopVisible: true,
    mobileVisible: false,
  },
  {
    id: "admin-plans",
    label: "Subscription Plans",
    icon: CreditCard,
    to: "/admin/plans",
    section: "SYSTEM",
    order: 440,
    status: "INTERNAL",
    desktopVisible: true,
    mobileVisible: false,
  },
  {
    id: "admin-payments",
    label: "Payments Review",
    icon: ShieldCheck,
    to: "/admin/payments",
    section: "SYSTEM",
    order: 450,
    status: "INTERNAL",
    desktopVisible: true,
    mobileVisible: false,
  },
  {
    id: "admin-theme",
    label: "Theme Studio",
    icon: Palette,
    to: "/admin/theme",
    section: "SYSTEM",
    order: 460,
    status: "INTERNAL",
    desktopVisible: true,
    mobileVisible: false,
  },
  {
    id: "admin-navigation",
    label: "Navigation Manager",
    icon: Menu,
    to: "/admin/navigation",
    section: "SYSTEM",
    order: 470,
    status: "INTERNAL",
    desktopVisible: true,
    mobileVisible: false,
  },
  {
    id: "admin-features",
    label: "Site Features",
    icon: Sliders,
    to: "/admin/features",
    section: "SYSTEM",
    order: 480,
    status: "INTERNAL",
    desktopVisible: true,
    mobileVisible: false,
  },
  {
    id: "admin-telegram",
    label: "Telegram Channels",
    icon: Send,
    to: "/admin/telegram",
    section: "SYSTEM",
    order: 490,
    status: "INTERNAL",
    desktopVisible: true,
    mobileVisible: false,
  },
];

function getCachedOverrides(): Record<string, Partial<NavItem>> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem("eb_nav_overrides");
    if (raw) return JSON.parse(raw);
  } catch {
    /* ignore localStorage parse errors */
  }
  return {};
}

function mergeWithOverrides(items: NavItem[]): NavItem[] {
  const overrides = getCachedOverrides();
  if (!overrides || Object.keys(overrides).length === 0) return items;
  return items.map((it) => {
    const ov = overrides[it.id];
    if (!ov) return it;
    return {
      ...it,
      label: ov.label ?? it.label,
      order: ov.order !== undefined ? ov.order : it.order,
      desktopVisible: ov.desktopVisible !== undefined ? ov.desktopVisible : it.desktopVisible,
      mobileVisible: ov.mobileVisible !== undefined ? ov.mobileVisible : it.mobileVisible,
      minRole: ov.minRole ?? it.minRole,
      badge: ov.badge !== undefined ? ov.badge : it.badge,
    };
  });
}

export function desktopNav(): NavItem[] {
  return mergeWithOverrides(NAV_REGISTRY)
    .filter((it) => it.desktopVisible)
    .sort((a, b) => a.order - b.order);
}

export function mobileDrawerNav(): NavItem[] {
  return mergeWithOverrides(NAV_REGISTRY)
    .filter((it) => it.mobileVisible)
    .sort((a, b) => a.order - b.order);
}

export function mobileBottomNav(): NavItem[] {
  return mergeWithOverrides(NAV_REGISTRY)
    .filter((it) => it.mobileBottom && it.mobileVisible)
    .sort((a, b) => (a.bottomOrder ?? 999) - (b.bottomOrder ?? 999));
}

// Backward-compatible exports (personal terminal — all items visible)
export type NavContext = Record<string, never>;
export function resolveNavigationForContext(_ctx: NavContext = {}): NavItem[] {
  return NAV_REGISTRY.sort((a, b) => a.order - b.order);
}
export function resolveDesktopNav(_ctx: NavContext = {}): NavItem[] {
  return desktopNav();
}
export function resolveMobileDrawerNav(_ctx: NavContext = {}): NavItem[] {
  return mobileDrawerNav();
}
export function resolveMobileBottomNav(_ctx: NavContext = {}): NavItem[] {
  return mobileBottomNav();
}
