import { FormEvent, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api, setSession } from '../api';
import { Input } from '../components/ui';

/**
 * Where to land after signing in: the page RequireAuth bounced the user from
 * (it passes `state={{ from: location }}`), else the dashboard. Only in-app
 * paths are honoured — a state object can never send the browser off-site.
 */
function returnTo(state: unknown): string {
  const from = (state as { from?: { pathname?: string; search?: string } } | null)?.from;
  const path = typeof from?.pathname === 'string' ? from.pathname : '';
  if (!path.startsWith('/') || path.startsWith('//') || path === '/login') return '/';
  return `${path}${typeof from?.search === 'string' ? from.search : ''}`;
}

export default function Login() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      // a stray space from copy/paste is invisible but makes the lookup miss
      const res = await api<{ accessToken: string; user: never; permissions?: string[] }>('/auth/login', {
        method: 'POST',
        body: { username: username.trim(), password },
      });
      // store the user payload with fresh roles + permissions from the login response
      const user = res.user as unknown as { mustChangePassword?: boolean };
      setSession(res.accessToken, { ...(res.user as object), permissions: res.permissions } as never);
      // an administrator-issued password is replaced before anything else
      navigate(user?.mustChangePassword ? '/change-password' : returnTo(location.state), { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-blue-900 via-blue-800 to-blue-600 px-4">
      <div className="w-full max-w-sm bg-white rounded-2xl shadow-2xl p-8">
        {/* logo as the hero — large and centred so the mark stays legible */}
        <div className="flex flex-col items-center text-center mb-6">
          <img src="/GLG.png" alt="GLG logo" className="w-32 h-32 object-contain" />
          <h1 className="text-lg font-bold text-gray-900 mt-2">AMS Login</h1>
          <p className="text-xs text-gray-400">Administration Management System</p>
        </div>

        <form onSubmit={submit} className="space-y-4">
          <div>
            <label htmlFor="login-username" className="block text-sm text-gray-600 mb-1">Username</label>
            <Input id="login-username"
              name="username"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              required
              minLength={3}
              maxLength={64}
              disabled={loading}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="username"
              autoFocus
            />
          </div>
          <div>
            <label htmlFor="login-password" className="block text-sm text-gray-600 mb-1">Password</label>
            <Input id="login-password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              minLength={6}
              maxLength={128}
              disabled={loading}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
            />
          </div>

          {error && (
            <div role="alert" className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full py-2.5 rounded-lg bg-gold text-gray-900 font-medium hover:bg-gold-light disabled:opacity-50 transition-colors"
          >
            {loading ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </div>
    </div>
  );
}
