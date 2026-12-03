import { useState } from 'react';
import { useAuth } from '../../context/AppContext';
import { errorMessage, fieldErrors } from '../../services/api';
import logo from '../../assets/petro_logo.png';

/* Inline icons, so the login page needs no icon font */
const Icon = ({ children, ...props }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.9"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
    {...props}
  >
    {children}
  </svg>
);

const UserIcon = (props) => (
  <Icon {...props}>
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21c0-4 3.6-7 8-7s8 3 8 7" />
  </Icon>
);

const LockIcon = (props) => (
  <Icon {...props}>
    <rect x="4" y="10.5" width="16" height="10.5" rx="2.5" />
    <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
    <path d="M12 15v2.5" />
  </Icon>
);

const ShieldIcon = (props) => (
  <Icon {...props}>
    <path d="M12 2.5 4 5.5V11c0 5 3.4 8.800 8 10.500 4.600-1.700 8-5.500 8-10.500V5.500z" />
    <path d="m8.500 12 2.500 2.500 4.500-5" />
  </Icon>
);

const EyeIcon = ({ off }) => (
  <Icon>
    <path d="M1.500 12S5.500 5 12 5s10.500 7 10.500 7-4 7-10.500 7S1.500 12 1.500 12z" />
    <circle cx="12" cy="12" r="3.200" />
    {off && <path d="M4 3l16 18" />}
  </Icon>
);

const SignInIcon = () => (
  <Icon strokeWidth="2.600">
    <path d="M14 3h4.500A2.500 2.500 0 0 1 21 5.500v13a2.500 2.500 0 0 1-2.500 2.500H14" />
    <path d="M2.500 12H14M9.500 7l5 5-5 5" />
  </Icon>
);

export default function Login() {
  const { login } = useAuth();
  const [form, setForm] = useState({ username: '', password: '', otp: '' });
  const [needOtp, setNeedOtp] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErr, setFieldErr] = useState({});

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setError(''); setFieldErr({});
    try {
      await login(form.username.trim(), form.password, form.otp.trim() || undefined);
      // redirect handled by <LoginRoute> using location.state.from
    } catch (err) {
      const msg = errorMessage(err);
      if (/otp|authenticator/i.test(msg)) setNeedOtp(true);
      setFieldErr(fieldErrors(err));
      setError(msg);
    } finally {
      setBusy(false);
    }
  };

  const fieldClass = (k) => `login-field${fieldErr[k] ? ' has-error' : ''}`;

  return (
    <div className="login-screen">
      <div className="login-wrap">
        <div className="login-card">
          <img className="login-logo" src={logo} alt="PetroERP: Plan, Manage, Grow" />

          <h1>Welcome Back</h1>
          <p className="login-card__sub">Sign in to your PetroERP account</p>

          <form onSubmit={submit} className="login-form">
            {/* Username */}
            <div className={fieldClass('username')}>
              <label className="sr-only" htmlFor="username">Username</label>
              <div className="login-input-wrap">
                <UserIcon className="login-input-icon" />
                <input
                  id="username"
                  className="login-input"
                  placeholder="Username"
                  autoFocus
                  autoComplete="username"
                  value={form.username}
                  onChange={set('username')}
                  required
                />
              </div>
              {fieldErr.username && <span className="form-text-error">{fieldErr.username}</span>}
            </div>

            {/* Password */}
            <div className={fieldClass('password')}>
              <label className="sr-only" htmlFor="password">Password</label>
              <div className="login-input-wrap login-input-wrap--password">
                <LockIcon className="login-input-icon" />
                <input
                  id="password"
                  type={showPassword ? 'text' : 'password'}
                  className="login-input"
                  placeholder="Password"
                  autoComplete="current-password"
                  value={form.password}
                  onChange={set('password')}
                  required
                />
                <button
                  type="button"
                  className="login-eye"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  title={showPassword ? 'Hide password' : 'Show password'}
                >
                  <EyeIcon off={showPassword} />
                </button>
              </div>
              {fieldErr.password && <span className="form-text-error">{fieldErr.password}</span>}
            </div>

            {/* Authenticator code (only when required) */}
            {needOtp && (
              <div className={fieldClass('otp')}>
                <label className="sr-only" htmlFor="otp">Authenticator code</label>
                <div className="login-input-wrap">
                  <ShieldIcon className="login-input-icon" />
                  <input
                    id="otp"
                    className="login-input"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="6-digit authenticator code"
                    value={form.otp}
                    onChange={set('otp')}
                    required
                  />
                </div>
                {fieldErr.otp && <span className="form-text-error">{fieldErr.otp}</span>}
              </div>
            )}

            {error && <div className="alert alert-danger" role="alert">{error}</div>}

            <button type="submit" className="login-btn" disabled={busy}>
              {busy ? (
                <>
                  <span className="spinner spinner--sm login-spinner" aria-hidden="true" />
                  Signing in…
                </>
              ) : (
                <>
                  <SignInIcon />
                  Sign In
                </>
              )}
            </button>

            <p className="login-note"><span>Need an account? Contact your administrator.</span></p>
          </form>
        </div>

        <p className="login-foot">© {new Date().getFullYear()} PetroERP. All rights reserved.</p>
      </div>
    </div>
  );
}