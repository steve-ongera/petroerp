/**
 * Global app state: authentication, role-based access, active legal entity, notifications, toasts.
 *
 *   const { user, can, canAny, login, logout } = useAuth();
 *   const { activeCompany, setActiveCompany, companies, notify } = useApp();
 *   api.suppliers.list({ ...companyParams() })      // adds ?company=<active>
 *
 * Active company (CHANGED):
 *   - After sign-in a company is ALWAYS selected: the saved one if still allowed, else the user's first company.
 *     A user with a single company never has to choose.
 *   - The choice is pushed to services/api.js, which adds ?company=<id> to every create (POST) that has none.
 *   - The Navbar shows it beside the role (e.g. "Group Administrator / DPK") and lets multi-company users switch.
 *
 * Access is ROLE based (the backend returns user.role = Role.code, or 'SUPERUSER' for a superuser without a role):
 *
 *   can(['MD', 'ACCOUNTANT'])  -> true when the user's role is in the list
 *   can([])                    -> Group Administrator only
 *   can(null | undefined)      -> any signed-in user
 *   can('procurement.edit')    -> legacy permission string: allowed for any signed-in user
 *
 * The Group Administrator / super user always passes.
 * `can()` only shapes the UI. The server enforces entity scoping and workflow rules.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import api, { auth, errorMessage, setActiveCompanyId, setUnauthorizedHandler } from '../services/api';

const Ctx = createContext(null);
const COMPANY_KEY = 'petroerp.company';
const IDLE_MINUTES = Number(import.meta.env?.VITE_IDLE_MINUTES || 30);

const isGroupAdminUser = (u) => !!u && (u.role === 'GROUP_ADMIN' || u.role === 'SUPERUSER');

export function AppProvider({ children }) {
  const [user, setUser] = useState(null);
  const [status, setStatus] = useState(auth.hasSession() ? 'loading' : 'anon');      // loading | authed | anon
  const [activeCompany, setActive] = useState(() => sessionStorage.getItem(COMPANY_KEY) || '');
  const [unread, setUnread] = useState(0);
  const [toasts, setToasts] = useState([]);
  const toastId = useRef(0);

  // ---------- toasts
  const dismissToast = useCallback((id) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const notify = useCallback((message, type = 'info', ms = 5000) => {
    const id = ++toastId.current;
    setToasts((t) => [...t, { id, message: typeof message === 'string' ? message : errorMessage(message), type }]);
    if (ms) setTimeout(() => dismissToast(id), ms);
    return id;
  }, [dismissToast]);

  // ---------- session
  const endSession = useCallback(() => {
    auth.logout(); setUser(null); setUnread(0); setStatus('anon');
    setActiveCompanyId(null);
  }, []);
  useEffect(() => { setUnauthorizedHandler(() => { setUser(null); setStatus('anon'); setActiveCompanyId(null); }); }, []);

  useEffect(() => {                                              // restore after a page reload
    if (status !== 'loading') return;
    auth.restore().then((u) => { setUser(u); setStatus('authed'); }).catch(() => endSession());
  }, [status, endSession]);

  const login = useCallback(async (username, password, otp) => {
    const data = await auth.login(username, password, otp);     // throws ApiError (shown by the login form)
    setUser(data.user);
    setStatus('authed');
    return data.user;
  }, []);

  const logout = useCallback(() => { endSession(); }, [endSession]);
  const refreshUser = useCallback(async () => { const u = await auth.me(); setUser(u); return u; }, []);

  // ---------- access (role based)
  const isGroupAdmin = isGroupAdminUser(user);

  const can = useCallback((roles) => {
    if (!user) return false;
    if (roles == null || typeof roles === 'string') return true;  // no restriction, or a legacy permission code
    if (isGroupAdminUser(user)) return true;
    return Array.isArray(roles) && roles.includes(user.role);     // [] => Group Administrator only
  }, [user]);

  // true when `can` passes for at least one entry (each entry is a role array, a legacy code, or null)
  const canAny = useCallback((list = []) => list.length === 0 || list.some((r) => can(r)), [can]);

  // ---------- legal entity (auto-picked)
  const companies = useMemo(() => user?.companies || [], [user]);

  const setActiveCompany = useCallback((id) => {
    const v = id ? String(id) : '';
    setActive(v);
    setActiveCompanyId(v);                                       // api.js is updated at once, not after the next render
    v ? sessionStorage.setItem(COMPANY_KEY, v) : sessionStorage.removeItem(COMPANY_KEY);
  }, []);

  // Always hold a valid company: keep the saved one if still allowed, otherwise take the user's first one.
  useEffect(() => {
    if (!user || !companies.length) return;
    const valid = activeCompany && companies.some((c) => String(c.id) === String(activeCompany));
    if (valid) { setActiveCompanyId(activeCompany); return; }
    setActiveCompany(companies[0].id);
  }, [user, companies, activeCompany, setActiveCompany]);

  const companyParams = useCallback(() => (activeCompany ? { company: activeCompany } : {}), [activeCompany]);
  const activeCompanyObj = companies.find((c) => String(c.id) === String(activeCompany)) || null;

  // ---------- notifications badge (polls while the tab is visible)
  const refreshUnread = useCallback(async () => {
    try { setUnread((await api.notifications.unread()).count); } catch { /* ignore transient errors */ }
  }, []);
  useEffect(() => {
    if (status !== 'authed') return undefined;
    refreshUnread();
    const t = setInterval(() => { if (!document.hidden) refreshUnread(); }, 60000);
    return () => clearInterval(t);
  }, [status, refreshUnread]);

  // ---------- inactivity sign-out (financial data on screen)
  useEffect(() => {
    if (status !== 'authed' || !IDLE_MINUTES) return undefined;
    let timer;
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { endSession(); notify('You were signed out after a period of inactivity.', 'warning', 8000); }, IDLE_MINUTES * 60000);
    };
    const events = ['mousemove', 'keydown', 'click', 'touchstart', 'scroll'];
    events.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    reset();
    return () => { clearTimeout(timer); events.forEach((e) => window.removeEventListener(e, reset)); };
  }, [status, endSession, notify]);

  const value = useMemo(() => ({
    user, status, login, logout, refreshUser, can, canAny, isGroupAdmin,
    companies, activeCompany, activeCompanyObj, setActiveCompany, companyParams,
    unread, refreshUnread, toasts, notify, dismissToast,
  }), [user, status, login, logout, refreshUser, can, canAny, isGroupAdmin, companies, activeCompany, activeCompanyObj,
    setActiveCompany, companyParams, unread, refreshUnread, toasts, notify, dismissToast]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

function useCtx() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth/useApp must be used inside <AppProvider>.');
  return v;
}
export const useAuth = () => {
  const { user, status, login, logout, refreshUser, can, canAny, isGroupAdmin } = useCtx();
  return { user, status, login, logout, refreshUser, can, canAny, isGroupAdmin };
};
export const useApp = () => {
  const { companies, activeCompany, activeCompanyObj, setActiveCompany, companyParams, unread, refreshUnread, toasts, notify, dismissToast } = useCtx();
  return { companies, activeCompany, activeCompanyObj, setActiveCompany, companyParams, unread, refreshUnread, toasts, notify, dismissToast };
};