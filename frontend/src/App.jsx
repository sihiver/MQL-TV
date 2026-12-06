import { useState } from "react";
import { useAuth } from "./context/AuthContext.jsx";
import { NAV_ITEMS, PAGES } from "./constants/pages";
import { useApiHealth } from "./hooks/useApiHealth";
import BackendSettingsPage from "./pages/BackendSettingsPage";
import ChannelsPage from "./pages/ChannelsPage";
import DashboardPage from "./pages/DashboardPage";
import EpgMappingPage from "./pages/EpgMappingPage";
import PackagesPage from "./pages/PackagesPage";
import SubscriptionsPage from "./pages/SubscriptionsPage";
import UsersPage from "./pages/UsersPage";
import AppUpdatesPage from "./pages/AppUpdatesPage";

const VALID_PAGES = new Set(Object.values(PAGES));

function getInitialPage() {
  const saved = localStorage.getItem("admin_page");
  return saved && VALID_PAGES.has(saved) ? saved : PAGES.DASHBOARD;
}

export default function AdminApp() {
  const { user, logout } = useAuth();
  const [page, setPage] = useState(getInitialPage);
  const [notifications, setNotif] = useState(3);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const apiOnline = useApiHealth();

  const currentNav = NAV_ITEMS.find((n) => n.id === page) || NAV_ITEMS[0];

  const navigate = (id) => {
    localStorage.setItem("admin_page", id);
    setPage(id);
    setIsMobileMenuOpen(false);
  };

  const handleLogout = async () => {
    await logout();
  };

  const NavList = () => (
    <nav className="sidebar-nav" aria-label="Navigasi utama">
      {NAV_ITEMS.map((n) => {
        const active = page === n.id;
        return (
          <button
            key={n.id}
            type="button"
            onClick={() => navigate(n.id)}
            aria-current={active ? "page" : undefined}
            className={`sidebar-item ${active ? "sidebar-item--active" : ""}`}
          >
            <i className={`bi ${n.icon}`} aria-hidden="true" />
            <span>{n.label}</span>
          </button>
        );
      })}
    </nav>
  );

  return (
    <div className="admin-shell">
      {/* Desktop Left Sidebar */}
      <aside className="admin-sidebar" aria-label="Sidebar Admin">
        <div className="sidebar-brand">
          <div className="brand-lockup">
            <span className="brand-lockup__primary">MQL</span>
            <span className="brand-lockup__accent">TV</span>
            <span className="brand-lockup__tag">ADMIN</span>
          </div>
        </div>

        <div className="sidebar-scroll">
          <div className="sidebar-section-label">MENU UTAMA</div>
          <NavList />
        </div>

        <div className="sidebar-footer">
          <div className="sidebar-user">
            <div className="avatar" title={user?.name}>
              {user?.name?.[0]?.toUpperCase() || "A"}
            </div>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="user-chip__name">{user?.name}</div>
              <div className="user-chip__email">{user?.email}</div>
            </div>
          </div>
          <button type="button" onClick={handleLogout} className="sidebar-logout" title="Keluar">
            <i className="bi bi-box-arrow-right" aria-hidden="true" />
            <span>Keluar</span>
          </button>
        </div>
      </aside>

      {/* Main Column */}
      <div className="admin-workspace">
        <header className="admin-header">
          <div className="admin-header__left">
            <button
              type="button"
              className="hamburger-btn"
              aria-label="Buka menu navigasi"
              aria-expanded={isMobileMenuOpen}
              onClick={() => setIsMobileMenuOpen((v) => !v)}
            >
              <i className={`bi ${isMobileMenuOpen ? "bi-x-lg" : "bi-list"}`} aria-hidden="true" />
            </button>
            <div className="header-page-title">
              <i className={`bi ${currentNav.icon}`} aria-hidden="true" />
              <span>{currentNav.label}</span>
            </div>
          </div>

          <div className="admin-header__right">
            <div className="api-pill">
              <span className={`api-pill__dot ${apiOnline === false ? "is-offline" : "is-online"}`} />
              <span className="api-pill__text mobile-hide">
                {apiOnline === false ? "API OFFLINE" : "API ONLINE"}
              </span>
            </div>

            <button
              type="button"
              onClick={() => setNotif(0)}
              className="icon-btn"
              aria-label="Notifikasi"
              title="Notifikasi"
            >
              <i className="bi bi-bell" aria-hidden="true" />
              {notifications > 0 && <span className="notif-badge">{notifications}</span>}
            </button>
          </div>
        </header>

        {isMobileMenuOpen && (
          <div className="nav-mobile-overlay" onClick={() => setIsMobileMenuOpen(false)}>
            <div className="nav-mobile-menu" onClick={(e) => e.stopPropagation()}>
              <div className="sidebar-brand" style={{ padding: "4px 6px 14px", borderBottom: "1px solid var(--border-subtle)" }}>
                <div className="brand-lockup">
                  <span className="brand-lockup__primary">MQL</span>
                  <span className="brand-lockup__accent">TV</span>
                  <span className="brand-lockup__tag">ADMIN</span>
                </div>
              </div>

              <div className="nav-mobile-profile">
                <div className="nav-mobile-profile__row">
                  <div className="avatar">{user?.name?.[0]?.toUpperCase() || "A"}</div>
                  <div style={{ minWidth: 0 }}>
                    <div className="user-chip__name">{user?.name}</div>
                    <div className="user-chip__email">{user?.email}</div>
                  </div>
                </div>
                <button type="button" onClick={handleLogout} className="nav-mobile-logout">
                  <i className="bi bi-box-arrow-right" aria-hidden="true" />
                  <span>Keluar Aplikasi</span>
                </button>
              </div>

              <NavList />
            </div>
          </div>
        )}

        <main className="admin-main">
          {page === PAGES.DASHBOARD && <DashboardPage apiOnline={apiOnline} />}
          {page === PAGES.CHANNELS && <ChannelsPage />}
          {page === PAGES.EPG_MAPPING && <EpgMappingPage />}
          {page === PAGES.USERS && <UsersPage />}
          {page === PAGES.PACKAGES && <PackagesPage />}
          {page === PAGES.SUBSCRIPTIONS && <SubscriptionsPage />}
          {page === PAGES.APP_UPDATES && <AppUpdatesPage />}
          {page === PAGES.SETTINGS && <BackendSettingsPage />}
        </main>
      </div>
    </div>
  );
}
