import { ReactNode, useEffect, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { api, getToken, getUser, setSession } from '../api';

/**
 * Auth gate: requires a token and (re)loads /auth/me on every mount so the
 * stored session always carries fresh roles + permissions — permission/role
 * changes made by an admin (or a redeploy that grants new permissions) apply
 * on the next page load without requiring logout/login.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const location = useLocation();
  const [checked, setChecked] = useState(false);
  // the stored session already knows the flag from the login response;
  // /auth/me below refreshes it on every mount
  const [mustChangePassword, setMustChange] = useState(!!getUser()?.mustChangePassword);
  const token = getToken();

  useEffect(() => {
    let cancelled = false;
    if (!token) {
      setChecked(true);
      return;
    }
    api<{ id: string; username: string; fullName: string; roles: string[]; permissions?: string[]; mustChangePassword?: boolean }>('/auth/me')
      .then((me) => {
        if (cancelled || !token) return;
        setSession(token, me);
        setMustChange(!!me.mustChangePassword);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  // The flag can change while this component stays mounted: the change-password
  // screen saves and calls setSession, which fires 'ams_session'. Without this
  // the router would reuse this instance with the old value and bounce the user
  // straight back to the screen they just finished.
  useEffect(() => {
    const sync = () => setMustChange(!!getUser()?.mustChangePassword);
    window.addEventListener('ams_session', sync);
    return () => window.removeEventListener('ams_session', sync);
  }, []);

  if (!token) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }
  // a hand-out password stops here: the backend refuses every other route, so
  // there is nothing useful to show behind this screen
  if (mustChangePassword && location.pathname !== '/change-password') {
    return <Navigate to="/change-password" replace />;
  }
  if (!checked) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-gray-400">
        Loading…
      </div>
    );
  }
  return <>{children}</>;
}
