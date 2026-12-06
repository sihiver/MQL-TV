export const PAGES = {
  DASHBOARD: "dashboard",
  CHANNELS: "channels",
  EPG_MAPPING: "epg-mapping",
  USERS: "users",
  SUBSCRIPTIONS: "subscriptions",
  PACKAGES: "packages",
  SETTINGS: "settings",
  APP_UPDATES: "app-updates",
};

export const NAV_ITEMS = [
  { id: PAGES.DASHBOARD, icon: "bi-grid-1x2-fill", label: "Dashboard" },
  { id: PAGES.CHANNELS, icon: "bi-tv-fill", label: "Channel" },
  { id: PAGES.EPG_MAPPING, icon: "bi-calendar2-week-fill", label: "EPG" },
  { id: PAGES.USERS, icon: "bi-people-fill", label: "Users" },
  { id: PAGES.PACKAGES, icon: "bi-box-seam-fill", label: "Paket" },
  { id: PAGES.SUBSCRIPTIONS, icon: "bi-credit-card-2-front-fill", label: "Subscription" },
  { id: PAGES.APP_UPDATES, icon: "bi-cloud-arrow-up-fill", label: "Updates" },
  { id: PAGES.SETTINGS, icon: "bi-sliders", label: "Konfigurasi" },
];
