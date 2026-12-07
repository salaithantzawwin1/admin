import { FormEvent, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, clearSession, getUser, refreshSession, setSession } from '../api';
import { Input } from '../components/ui';
import { PasswordStrength, passwordOk } from '../components/PasswordStrength';
import { toast } from '../components/Toast';

/**
 * Where an account with `mustChangePassword` is held.
 *
 * An administrator hands out a password; until its owner replaces it the
 * backend refuses every other route (403 PASSWORD_CHANGE_REQUIRED), so this
 * screen is the only way forward. It still asks for the current password:
 * knowing the hand-out password is not the same as being its owner.
 */
export default function ForcePasswordChange() {
  const me = getUser();
  const navigate = useNavigate();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const mismatch = confirm.length > 0 && next !== confirm;
  const canSave = !!current && passwordOk(next) && next === confirm && !busy;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    setError('');
    setBusy(true);
    try {
      const res = await api<{ accessToken?: string }>('/auth/change-password', {
        method: 'POST',
        body: { currentPassword: current, newPassword: next },
      });
      // the change invalidated the old token; keep the new one, then pull the
      // fresh profile (flag false) so the gate does not bounce straight back
      if (res.accessToken) setSession(res.accessToken, getUser() ?? me!);
      await refreshSession();
      toast('Password changed');
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change the password');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-blue-900 via-blue-800 to-blue-600 px-4">
      <div className="w-full max-w-md bg-white rounded-2xl shadow-2xl p-8">
        <div className="flex flex-col items-center text-center mb-5">
          <img src="/GLG.png" alt="GLG logo" className="w-24 h-24 object-contain" />
          <h1 className="text-lg font-bold text-gray-900 mt-2">Set a new password</h1>
          <p className="text-xs text-gray-500 mt-1">
            {me?.fullName ? `${me.fullName}, your` : 'Your'} password was issued by an administrator — choose your own to continue.
          </p>
        </div>

        <form onSubmit={submit} className="space-y-3">
          <div>
            <label htmlFor="force-current" className="block text-sm text-gray-600 mb-1">Current (issued) password</label>
            <Input
              id="force-current"
              type="password"
              autoComplete="current-password"
              required
              disabled={busy}
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
              autoFocus
            />
          </div>
          <div>
            <label htmlFor="force-new" className="block text-sm text-gray-600 mb-1">New password</label>
            <Input
              id="force-new"
              type="password"
              autoComplete="new-password"
              required
              disabled={busy}
              value={next}
              onChange={(e) => setNext(e.target.value)}
            />
            <PasswordStrength value={next} />
          </div>
          <div>
            <label htmlFor="force-confirm" className="block text-sm text-gray-600 mb-1">Repeat new password</label>
            <Input
              id="force-confirm"
              type="password"
              autoComplete="new-password"
              required
              disabled={busy}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              invalid={mismatch}
              error={mismatch ? 'The two passwords do not match' : undefined}
            />
          </div>

          {error && (
            <div role="alert" className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>
          )}

          <button
            type="submit"
            disabled={!canSave}
            className="w-full py-2.5 rounded-lg bg-gold text-gray-900 font-medium hover:bg-gold-light disabled:opacity-50 transition-colors"
          >
            {busy ? 'Saving…' : 'Set password and continue'}
          </button>
        </form>

        <button
          type="button"
          className="mt-4 w-full text-xs text-gray-500 hover:text-gray-700"
          onClick={() => {
            clearSession();
            navigate('/login', { replace: true });
          }}
        >
          Sign out instead
        </button>
      </div>
    </div>
  );
}
