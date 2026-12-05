/**
 * My profile.
 * - shows account, role, permissions, companies
 * - account details are loaded from the database (GET /users/:id/) before the form is shown
 * - change password (PATCH /users/:id/ with password), with show/hide toggle
 * - enable MFA (auth.mfaSetup / mfaEnable)
 */
import { useCallback, useEffect, useState } from 'react';
import { useAuth, useApp } from '../../context/AppContext';
import api, { errorMessage } from '../../services/api';

export default function Profile() {
  const { user, refreshUser } = useAuth();
  const { notify } = useApp();
  const [tab, setTab] = useState('account');
  return (
    <div className="app-content">
      <header className="page-header">
        <div className="page-header__main">
          <h1 className="page-header__title">My profile</h1>
          <p className="page-header__subtitle">Account, security and legal-entity access</p>
        </div>
      </header>

      <div className="tabs">
        <button className={`tab ${tab === 'account' ? 'active' : ''}`} onClick={() => setTab('account')}>Account</button>
        <button className={`tab ${tab === 'security' ? 'active' : ''}`} onClick={() => setTab('security')}>Security</button>
        <button className={`tab ${tab === 'access' ? 'active' : ''}`} onClick={() => setTab('access')}>Access</button>
      </div>

      {tab === 'account' && <AccountTab user={user} refreshUser={refreshUser} notify={notify} />}
      {tab === 'security' && <SecurityTab user={user} refreshUser={refreshUser} notify={notify} />}
      {tab === 'access' && <AccessTab user={user} />}
    </div>
  );
}

/* ------------------------------------------------------------ password input with eye toggle */
function EyeIcon({ off }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {off ? (
        <>
          <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
          <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
          <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
          <line x1="1" y1="1" x2="23" y2="23" />
        </>
      ) : (
        <>
          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
          <circle cx="12" cy="12" r="3" />
        </>
      )}
    </svg>
  );
}

function PasswordInput({ value, onChange, autoComplete = 'new-password', required = true }) {
  const [show, setShow] = useState(false);
  return (
    <div style={{ position: 'relative' }}>
      <input
        type={show ? 'text' : 'password'}
        className="input"
        autoComplete={autoComplete}
        value={value}
        onChange={onChange}
        required={required}
        style={{ paddingRight: 42, width: '100%' }}
      />
      <button
        type="button"
        onClick={() => setShow((s) => !s)}
        aria-label={show ? 'Hide password' : 'Show password'}
        title={show ? 'Hide password' : 'Show password'}
        style={{
          position: 'absolute', top: 0, right: 0, height: '100%', width: 40,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'transparent', border: 'none', cursor: 'pointer', color: 'inherit', opacity: 0.65,
        }}
      >
        <EyeIcon off={show} />
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------ account */
const pick = (u) => ({
  first_name: u?.first_name || '',
  last_name: u?.last_name || '',
  email: u?.email || '',
  phone: u?.phone || '',
});

function AccountTab({ user, refreshUser, notify }) {
  const [form, setForm] = useState(pick(null));
  const [username, setUsername] = useState(user?.username || '');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Fetch the saved record from the database first, so the form never starts blank.
  const load = useCallback(async () => {
    if (!user?.id) return;
    setLoading(true); setLoadError('');
    try {
      const fresh = await api.users.get(user.id);
      setForm(pick(fresh));
      setUsername(fresh.username || user.username || '');
    } catch (err) {
      setLoadError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [user?.id, user?.username]);

  useEffect(() => { load(); }, [load]);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const save = async (e) => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const saved = await api.users.patch(user.id, form);
      if (saved) setForm(pick(saved));
      await refreshUser();
      notify('Profile updated.', 'success');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <div className="card__body"><p className="text-muted">Loading your details…</p></div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="card">
        <div className="card__body">
          <p className="field-error" role="alert">{loadError}</p>
          <button className="btn" onClick={load}>Try again</button>
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <div className="card__body">
        <form onSubmit={save} className="form-grid">
          <div className="field">
            <label className="label">First name</label>
            <input className="input" value={form.first_name} onChange={set('first_name')} />
          </div>
          <div className="field">
            <label className="label">Last name</label>
            <input className="input" value={form.last_name} onChange={set('last_name')} />
          </div>
          <div className="field">
            <label className="label">Email</label>
            <input type="email" className="input" value={form.email} onChange={set('email')} />
          </div>
          <div className="field">
            <label className="label">Phone</label>
            <input className="input" value={form.phone} onChange={set('phone')} />
          </div>
          <div className="field col-span-2">
            <label className="label">Username</label>
            <input className="input" value={username} readOnly />
            <span className="field-hint">Usernames are managed by an administrator.</span>
          </div>
          {error && <p className="field-error col-span-2" role="alert">{error}</p>}
          <div className="form-actions col-span-2">
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save changes'}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ security */
function SecurityTab({ user, refreshUser, notify }) {
  const [pw, setPw] = useState({ next: '', confirm: '' });
  const [pwErr, setPwErr] = useState('');
  const [pwBusy, setPwBusy] = useState(false);

  const [mfa, setMfa] = useState({ secret: '', otpauth_uri: '', otp: '', step: 'idle' });
  const [mfaErr, setMfaErr] = useState('');
  const [mfaBusy, setMfaBusy] = useState(false);

  const changePassword = async (e) => {
    e.preventDefault();
    setPwErr('');
    if (pw.next !== pw.confirm) return setPwErr('Passwords do not match.');
    if (pw.next.length < 10) return setPwErr('Password must be at least 10 characters.');
    setPwBusy(true);
    try {
      await api.users.patch(user.id, { password: pw.next });
      setPw({ next: '', confirm: '' });
      notify('Password changed.', 'success');
    } catch (err) {
      setPwErr(errorMessage(err));
    } finally {
      setPwBusy(false);
    }
  };

  const startMfa = async () => {
    setMfaErr(''); setMfaBusy(true);
    try {
      const res = await api.auth.mfaSetup();
      setMfa({ secret: res.secret, otpauth_uri: res.otpauth_uri, otp: '', step: 'confirm' });
    } catch (err) {
      setMfaErr(errorMessage(err));
    } finally {
      setMfaBusy(false);
    }
  };

  const confirmMfa = async (e) => {
    e.preventDefault();
    setMfaErr(''); setMfaBusy(true);
    try {
      await api.auth.mfaEnable(mfa.otp);
      await refreshUser();
      setMfa({ secret: '', otpauth_uri: '', otp: '', step: 'idle' });
      notify('Two-factor authentication enabled.', 'success');
    } catch (err) {
      setMfaErr(errorMessage(err));
    } finally {
      setMfaBusy(false);
    }
  };

  return (
    <div className="stack">
      <div className="card">
        <div className="card__header"><h2 className="card__title">Change password</h2></div>
        <div className="card__body">
          <form onSubmit={changePassword} className="form" style={{ maxWidth: 420 }}>
            <div className="field">
              <label className="label label--required">New password</label>
              <PasswordInput value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
              <span className="field-hint">At least 10 characters.</span>
            </div>
            <div className="field">
              <label className="label label--required">Confirm new password</label>
              <PasswordInput value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />
            </div>
            {pwErr && <p className="field-error" role="alert">{pwErr}</p>}
            <div className="form-actions">
              <button className="btn btn-primary" disabled={pwBusy}>{pwBusy ? 'Saving…' : 'Change password'}</button>
            </div>
          </form>
        </div>
      </div>

      <div className="card">
        <div className="card__header">
          <h2 className="card__title">Two-factor authentication</h2>
          <span className={`badge ${user?.mfa_enabled ? 'badge--success' : 'badge--neutral'}`}>
            {user?.mfa_enabled ? 'Enabled' : 'Disabled'}
          </span>
        </div>
        <div className="card__body">
          {user?.mfa_enabled ? (
            <p className="text-muted">Your account is protected by an authenticator app.</p>
          ) : mfa.step === 'idle' ? (
            <>
              <p className="text-muted mb-3">
                Add a second factor to your sign-in. You will need an authenticator app (Google Authenticator, Authy, 1Password…).
              </p>
              {mfaErr && <p className="field-error" role="alert">{mfaErr}</p>}
              <button className="btn btn-primary" onClick={startMfa} disabled={mfaBusy}>
                {mfaBusy ? 'Preparing…' : 'Enable 2FA'}
              </button>
            </>
          ) : (
            <form onSubmit={confirmMfa} className="form" style={{ maxWidth: 480 }}>
              <p className="text-muted">Scan this secret into your authenticator app, then enter a code below.</p>
              <div className="field">
                <label className="label">Secret</label>
                <input className="input mono" value={mfa.secret} readOnly />
              </div>
              <div className="field">
                <label className="label">Provisioning URI</label>
                <input className="input mono" value={mfa.otpauth_uri} readOnly />
              </div>
              <div className="field">
                <label className="label label--required">Authenticator code</label>
                <input className="input" inputMode="numeric" maxLength={6}
                       value={mfa.otp} onChange={(e) => setMfa({ ...mfa, otp: e.target.value })} required />
              </div>
              {mfaErr && <p className="field-error" role="alert">{mfaErr}</p>}
              <div className="form-actions">
                <button type="button" className="btn" onClick={() => setMfa({ secret: '', otpauth_uri: '', otp: '', step: 'idle' })}>Cancel</button>
                <button className="btn btn-primary" disabled={mfaBusy}>{mfaBusy ? 'Confirming…' : 'Confirm and enable'}</button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ access */
function AccessTab({ user }) {
  return (
    <div className="stack">
      <div className="card">
        <div className="card__header"><h2 className="card__title">Role</h2></div>
        <div className="card__body">
          <div className="kv">
            <div className="kv__item">
              <div className="kv__label">Role</div>
              <div className="kv__value">{user?.role_name || user?.role || '—'}</div>
            </div>
            <div className="kv__item">
              <div className="kv__label">Username</div>
              <div className="kv__value mono">{user?.username}</div>
            </div>
            <div className="kv__item">
              <div className="kv__label">Email</div>
              <div className="kv__value">{user?.email || '—'}</div>
            </div>
            <div className="kv__item">
              <div className="kv__label">2FA</div>
              <div className="kv__value">{user?.mfa_enabled ? 'Enabled' : 'Disabled'}</div>
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card__header"><h2 className="card__title">Legal entities</h2></div>
        <div className="card__body">
          {!user?.companies?.length ? (
            <div className="table-empty">
              <div className="table-empty__title">No legal entities</div>
              <div>Ask a Group Administrator to grant access.</div>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr><th>Code</th><th>Name</th><th>Country</th><th>Currency</th></tr>
                </thead>
                <tbody>
                  {user.companies.map((c) => (
                    <tr key={c.id}>
                      <td className="mono">{c.code}</td>
                      <td>{c.name}</td>
                      <td>{c.country}</td>
                      <td>{c.currency}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      <div className="card">
        <div className="card__header"><h2 className="card__title">Permissions ({user?.permissions?.length || 0})</h2></div>
        <div className="card__body">
          {!user?.permissions?.length ? (
            <p className="text-muted">No permissions assigned.</p>
          ) : (
            <div className="chip-list">
              {user.permissions.map((p) => (
                <span key={p} className="chip mono">{p}</span>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}