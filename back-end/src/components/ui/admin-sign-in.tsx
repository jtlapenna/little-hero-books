'use client';
import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { ArrowRight, Eye, EyeOff, Loader2, LockKeyhole, UserRound } from 'lucide-react';
import adminMark from '../../../public/lhl-admin-mark.webp';
import story from './sign-in-story.webp';
import './admin-sign-in.css';
import { LEGACY_ADMIN_LOGIN_PATH } from '@/lib/admin-login-target';

const hydrationSubscribe = () => () => undefined;
const clientReady = () => true;
const serverReady = () => false;
type Props = { enabled: boolean; returnTo: string; signedOut: boolean };
export function AdminSignIn({ enabled, returnTo, signedOut }: Props) {
  const ready = useSyncExternalStore(hydrationSubscribe, clientReady, serverReady);
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (signedOut) return;
    const controller = new AbortController();
    fetch('/api/admin/session', { cache: 'no-store', referrerPolicy: 'same-origin', signal: controller.signal }).then(response => {
      if (response.ok) window.location.replace(returnTo);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [returnTo, signedOut]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    setShowPassword(false);
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/auth/sign-in', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: fields.get('username'),
          password: fields.get('password'),
          remember: fields.has('remember'),
          returnTo,
        }),
        signal: AbortSignal.timeout(15000),
      });
      const data = await response.json() as { error?: string; redirectTo?: string };
      if (!response.ok || !data.redirectTo) throw new Error(data.error || 'Sign-in could not be completed. Please try again.');
      window.location.replace(data.redirectTo);
    } catch (cause) {
      setError(cause instanceof Error && !['TimeoutError', 'TypeError', 'SyntaxError'].includes(cause.name)
        ? cause.message : 'We could not reach sign-in. Check your connection and try again.');
      setBusy(false);
    }
  }
  return (
    <main className="admin-login" aria-labelledby="sign-in-title">
      <img className="login-story" src={story.src} alt="" fetchPriority="low" />
      <section className="login-sheet">
        <div className="admin-brand">
          <img width="28" height="33" src={adminMark.src} alt="" />
          <span>Little Hero Labs</span><small>Admin</small>
        </div>
        <h1 id="sign-in-title" className="admin-title">Welcome back</h1>
        {signedOut && <p role="status" className="mt-3 text-sm">You’re signed out on this device.</p>}
        {!enabled ? (
          <>
            <p className="admin-subtitle">Sign in with your administrator account.</p>
            <a className="admin-button-primary mt-6 w-full" href={`${LEGACY_ADMIN_LOGIN_PATH}?returnTo=${encodeURIComponent(returnTo)}`}>
              Continue to sign in <ArrowRight size={18} aria-hidden />
            </a>
          </>
        ) : (
          <>
            <noscript><p className="mt-4 text-red-800">Enable JavaScript in your browser to sign in.</p></noscript>
            <form method="post" onSubmit={submit} className="mt-6" aria-busy={busy}>
              <label className="font-semibold" htmlFor="admin-username">Username or email</label>
              <div className="relative mt-2 mb-4">
                <UserRound aria-hidden size={19} className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-[var(--admin-muted)]" />
                <input className="login-field pl-11 text-base" id="admin-username" name="username"
                  autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                  required maxLength={320} aria-invalid={!!error} aria-describedby={error ? 'signin-error' : undefined}
                  disabled={!ready || busy} />
              </div>
              <label className="font-semibold" htmlFor="admin-password">Password</label>
              <div className="relative mt-2">
                <LockKeyhole aria-hidden size={19} className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-[var(--admin-muted)]" />
                <input className="login-field pl-11 text-base" id="admin-password" name="password"
                  type={showPassword ? 'text' : 'password'} autoComplete="current-password" autoCapitalize="none"
                  autoCorrect="off" spellCheck={false} required maxLength={1024} aria-invalid={!!error}
                  aria-describedby={error ? 'signin-error' : undefined} disabled={!ready || busy} />
                <button type="button" className="absolute inset-y-0 right-0 grid w-12 place-items-center rounded-lg text-[var(--admin-muted)]"
                  disabled={!ready || busy} onClick={() => setShowPassword(value => !value)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'} aria-controls="admin-password">
                  {showPassword ? <EyeOff aria-hidden size={19} /> : <Eye aria-hidden size={19} />}
                </button>
              </div>
              <label className="my-4 flex min-h-11 cursor-pointer items-start gap-3 text-sm">
                <input type="checkbox" className="mt-0.5 size-[18px] shrink-0 accent-[var(--admin-accent)]"
                  name="remember" disabled={!ready || busy} />
                <span>Keep me signed in for 30 days
                  <span className="block text-[var(--admin-muted)]">Only on a device you trust.</span>
                </span>
              </label>
              {error && <p id="signin-error" role="alert" className="mb-4 rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p>}
              <button className="admin-button-primary w-full" type="submit" disabled={!ready || busy}>
                {!ready ? 'Loading sign-in…' : busy ? 'Signing in…' : 'Sign in'}
                {busy ? <Loader2 size={18} className="motion-safe:animate-spin" aria-hidden /> : <ArrowRight size={18} aria-hidden />}
              </button>
            </form>
          </>
        )}
      </section>
    </main>
  );
}
