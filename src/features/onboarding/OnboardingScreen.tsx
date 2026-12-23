import { useStore } from '@nanostores/react';
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  Shield,
  Sparkles,
  Unlock,
} from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';

import { Button } from '@/components/ui';
import type { ServerAuthType } from '@/lib/db/schema';
import {
  buildNativeAuthorizeUrl,
  createPkceSession,
  exchangePkceToken,
  pollRelayPkceFlow,
  startRelayPkceFlow,
  type PkceCallbackResult,
  type PkceSession,
} from '@/lib/network/pkce-auth';
import {
  fetchStatusAnonymously,
  hermesRestClient,
  resolveTokenExpiryMs,
} from '@/lib/network/rest-client';
import { isCleartextWarningUrl, normalizeServerUrl } from '@/lib/protocol/address-parser';
import type { ServerStatusResponse } from '@/lib/protocol/dtos';
import { $relayCapabilities, addLiveServer } from '@/store';

import { DemoServerPickerModal } from './DemoServerPickerModal';
import { PkceCallbackPasteDialog } from './PkceCallbackPasteDialog';
import { ServerSecurityModal } from './ServerSecurityModal';

export interface OnboardingScreenProps {
  mode?: 'initial' | 'add';
  onComplete?: () => void;
  onCancel?: () => void;
}

interface ProbedServer {
  readonly normalizedUrl: string;
  readonly status: ServerStatusResponse | null;
  readonly reachable: boolean;
}

export function OnboardingScreen({
  mode = 'initial',
  onComplete,
  onCancel,
}: OnboardingScreenProps) {
  const relayCaps = useStore($relayCapabilities);

  const [rawUrl, setRawUrl] = useState('');
  const [nickname, setNickname] = useState('');
  const [customHeaders, setCustomHeaders] = useState<Record<string, string>>({});
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probed, setProbed] = useState<ProbedServer | null>(null);

  const [authTab, setAuthTab] = useState<ServerAuthType>('pkce');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [sessionToken, setSessionToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [securityOpen, setSecurityOpen] = useState(false);
  const [demoPickerOpen, setDemoPickerOpen] = useState(false);
  const [pkcePasteOpen, setPkcePasteOpen] = useState(false);
  const [pendingPkce, setPendingPkce] = useState<{
    session: PkceSession;
    authorizeUrl: string;
    normalizedUrl: string;
  } | null>(null);
  const [activePkceUrl, setActivePkceUrl] = useState<string | null>(null);

  const pkceAbortRef = useRef<AbortController | null>(null);

  const parsedPreview = rawUrl.trim() ? normalizeServerUrl(rawUrl) : null;
  const cleartextWarning =
    parsedPreview?.ok === true && isCleartextWarningUrl(parsedPreview.url);

  const handleProbe = async (e?: FormEvent) => {
    e?.preventDefault();
    setProbeError(null);
    setAuthError(null);

    const parsed = normalizeServerUrl(rawUrl);
    if (!parsed.ok) {
      setProbeError(parsed.error.message);
      return;
    }

    setProbing(true);
    try {
      // Phase 1: strictly anonymous /api/status probe (credentials: 'omit', zero auth headers)
      const status = await fetchStatusAnonymously(parsed.url, {
        customHeaders,
        useRelay: relayCaps.relay,
      });
      setProbed({
        normalizedUrl: parsed.url,
        status,
        reachable: true,
      });

      if (!nickname.trim()) {
        try {
          setNickname(new URL(parsed.url).hostname);
        } catch {
          // Keep empty nickname
        }
      }

      if (status.auth_required === false) {
        setAuthTab('none');
      } else if (status.auth_flows?.includes('native_pkce')) {
        setAuthTab('pkce');
      } else if (status.auth_providers?.includes('basic') || status.auth_flows?.includes('password')) {
        setAuthTab('password');
      } else {
        setAuthTab('pkce');
      }
    } catch (err) {
      setProbed({
        normalizedUrl: parsed.url,
        status: null,
        reachable: false,
      });
      setProbeError(
        err instanceof Error
          ? `${err.message}. You can still choose an authentication method or check TLS/CORS settings.`
          : 'Unable to reach /api/status anonymously.',
      );
    } finally {
      setProbing(false);
    }
  };

  const finishPkceExchange = async (
    normalizedUrl: string,
    session: PkceSession,
    callback: PkceCallbackResult,
  ) => {
    let tempRelayId: string | null = null;
    try {
      let tokenEndpoint = `${normalizedUrl.replace(/\/+$/, '')}/auth/native/token`;
      if (relayCaps.relay) {
        tempRelayId = `pkce-${crypto.randomUUID()}`;
        await hermesRestClient.registerRelayTarget(tempRelayId, normalizedUrl, customHeaders);
        tokenEndpoint = `/api/relay/${encodeURIComponent(tempRelayId)}/auth/native/token`;
      }
      const bearer = await exchangePkceToken(tokenEndpoint, callback.code, session.codeVerifier, {
        customHeaders: relayCaps.relay ? undefined : customHeaders,
      });
      const expiresAt = resolveTokenExpiryMs(bearer);

      await addLiveServer({
        name: nickname.trim() || undefined,
        rawUrl: normalizedUrl,
        authType: 'pkce',
        credentials: {
          accessToken: bearer.access_token,
          refreshToken: bearer.refresh_token,
          expiresAtMs: expiresAt,
        },
        customHeaders,
        useRelay: relayCaps.relay,
        relayCookieSourceId: tempRelayId ?? undefined,
      });
      onComplete?.();
    } finally {
      if (tempRelayId) {
        void hermesRestClient.unregisterRelayTarget(tempRelayId).catch(() => undefined);
      }
    }
  };

  const handlePkceSignIn = async () => {
    setAuthError(null);
    const parsed = normalizeServerUrl(probed?.normalizedUrl ?? rawUrl);
    if (!parsed.ok) {
      setAuthError(parsed.error.message);
      return;
    }

    // Open the popup synchronously inside the click gesture so browsers do not
    // silently block it after async awaits.
    const popup = window.open('about:blank', '_blank');

    setSubmitting(true);
    try {
      const session = await createPkceSession();

      if (relayCaps.pkceLoopback) {
        const started = await startRelayPkceFlow(parsed.url, session);
        setActivePkceUrl(started.authorizeUrl);
        setPendingPkce({
          session,
          authorizeUrl: started.authorizeUrl,
          normalizedUrl: parsed.url,
        });
        if (popup && !popup.closed) {
          popup.location.href = started.authorizeUrl;
        } else {
          window.open(started.authorizeUrl, '_blank', 'noopener,noreferrer');
        }

        pkceAbortRef.current?.abort();
        const controller = new AbortController();
        pkceAbortRef.current = controller;

        const callback = await pollRelayPkceFlow(started.flowId, session.state, {
          signal: controller.signal,
        });
        await finishPkceExchange(parsed.url, session, callback);
      } else {
        const authorizeUrl = buildNativeAuthorizeUrl(parsed.url, session);
        setPendingPkce({
          session,
          authorizeUrl,
          normalizedUrl: parsed.url,
        });
        if (popup && !popup.closed) {
          popup.location.href = authorizeUrl;
        } else {
          window.open(authorizeUrl, '_blank', 'noopener,noreferrer');
        }
        setPkcePasteOpen(true);
      }
    } catch (err) {
      if (popup && !popup.closed && popup.location.href === 'about:blank') {
        popup.close();
      }
      setAuthError(err instanceof Error ? err.message : 'Browser sign-in failed.');
    } finally {
      setActivePkceUrl(null);
      setSubmitting(false);
    }
  };

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    const parsed = normalizeServerUrl(probed?.normalizedUrl ?? rawUrl);
    if (!parsed.ok) {
      setAuthError(parsed.error.message);
      return;
    }
    if (!password.trim()) {
      setAuthError('Enter your password.');
      return;
    }

    setSubmitting(true);
    let tempRelayId: string | null = null;
    try {
      if (relayCaps.relay) {
        tempRelayId = `login-${crypto.randomUUID()}`;
        await hermesRestClient.registerRelayTarget(tempRelayId, parsed.url, customHeaders);
      }
      const tempTarget = {
        id: tempRelayId ?? 'onboarding-temp',
        baseUrl: parsed.url,
        useRelay: relayCaps.relay,
      };
      const loginResp = await hermesRestClient.passwordLogin(
        tempTarget,
        username.trim() || 'admin',
        password,
      );
      const expiresAt = resolveTokenExpiryMs(loginResp);
      // Password sign-in answers `{ ok, next }` and keeps the session in a
      // cookie. Only the local relay can hold that cookie; a browser will not
      // send it cross-origin, so without the relay every later call is anonymous.
      const hasToken = Boolean(
        loginResp.access_token || loginResp.refresh_token || loginResp.session_token,
      );
      if (!hasToken && !relayCaps.relay) {
        throw new Error(
          'Password sign-in needs the local relay, because this server keeps the session in a cookie. Start the app with its relay, or use browser sign-in or a session token.',
        );
      }

      await addLiveServer({
        name: nickname.trim() || undefined,
        rawUrl: parsed.url,
        authType: 'password',
        credentials: {
          accessToken: loginResp.access_token,
          refreshToken: loginResp.refresh_token,
          sessionToken: loginResp.session_token,
          expiresAtMs: expiresAt,
        },
        customHeaders,
        useRelay: relayCaps.relay,
        relayCookieSourceId: tempRelayId ?? undefined,
      });
      onComplete?.();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Password sign-in failed.');
    } finally {
      if (tempRelayId) {
        void hermesRestClient.unregisterRelayTarget(tempRelayId).catch(() => undefined);
      }
      setSubmitting(false);
    }
  };

  const handleSessionTokenSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    const parsed = normalizeServerUrl(probed?.normalizedUrl ?? rawUrl);
    if (!parsed.ok) {
      setAuthError(parsed.error.message);
      return;
    }
    if (!sessionToken.trim()) {
      setAuthError('Paste your X-Hermes-Session-Token value.');
      return;
    }

    setSubmitting(true);
    try {
      await addLiveServer({
        name: nickname.trim() || undefined,
        rawUrl: parsed.url,
        authType: 'session_token',
        credentials: {
          sessionToken: sessionToken.trim(),
        },
        customHeaders,
        useRelay: relayCaps.relay,
      });
      onComplete?.();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Session token connection failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleNoAuthConnect = async () => {
    setAuthError(null);
    const parsed = normalizeServerUrl(probed?.normalizedUrl ?? rawUrl);
    if (!parsed.ok) {
      setAuthError(parsed.error.message);
      return;
    }

    setSubmitting(true);
    try {
      await addLiveServer({
        name: nickname.trim() || undefined,
        rawUrl: parsed.url,
        authType: 'none',
        customHeaders,
        useRelay: relayCaps.relay,
      });
      onComplete?.();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Connection failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const headerCount = Object.keys(customHeaders).length;

  return (
    <div className="flex min-h-screen w-full flex-col items-center justify-center bg-[var(--muse-bg)] px-4 py-10 text-[var(--muse-text-primary)]">
      <div className="w-full max-w-md space-y-6">
        {/* Brand Splash */}
        <header className="flex flex-col items-center gap-3 text-center">
          <div className="relative">
            <div
              aria-hidden="true"
              className="absolute -inset-3 rounded-full bg-[var(--brand-violet-600)]/35 blur-xl"
            />
            <img
              src="/icons/hermes-icon.png"
              alt="Eidolon for Hermes"
              width={72}
              height={72}
              className="relative h-[72px] w-[72px] rounded-2xl border border-[var(--brand-violet-500)]/40 shadow-lg"
            />
          </div>
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight text-[var(--muse-text-primary)]">
              {mode === 'add' ? 'Add Server' : 'Eidolon for Hermes'}
            </h1>
            <p className="text-sm text-[var(--muse-text-secondary)]">
              Connect to your self-hosted Hermes Agent server or explore an offline demo world.
            </p>
          </div>
          <a
            href="https://hermes.eidolonlabs.ai/setup"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-[var(--brand-violet-200)] hover:underline"
          >
            <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
            Setup Guide
          </a>
        </header>

        {/* Main Card */}
        <div className="rounded-[var(--muse-radius-xl)] border border-[var(--muse-border)] bg-[var(--muse-surface)] p-5 shadow-xl space-y-5">
          {/* Server Address Probe Form */}
          <form onSubmit={(e) => void handleProbe(e)} className="space-y-3">
            <div className="space-y-1.5">
              <label
                htmlFor="server-address"
                className="block text-xs font-semibold uppercase tracking-wider text-[var(--muse-text-secondary)]"
              >
                Server Address
              </label>
              <div className="flex gap-2">
                <input
                  id="server-address"
                  type="text"
                  value={rawUrl}
                  onChange={(e) => {
                    setRawUrl(e.target.value);
                    setProbeError(null);
                  }}
                  placeholder="https://hermes.example.com or 127.0.0.1:9120"
                  autoComplete="url"
                  className="min-h-11 flex-1 rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] px-3.5 text-sm text-[var(--muse-text-primary)] placeholder:text-[var(--muse-text-muted)] focus:border-[var(--brand-violet-500)] focus:outline-none"
                />
                <Button type="submit" variant="primary" disabled={probing || !rawUrl.trim()}>
                  {probing ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span className="sr-only sm:not-sr-only">Check</span>
                </Button>
              </div>
            </div>

            {cleartextWarning && (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-[var(--muse-radius-md)] border border-[var(--status-amber-500)]/40 bg-[var(--status-amber-500)]/10 p-3 text-xs text-[var(--status-amber-500)]"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  This address uses unencrypted <strong>http://</strong> over a public host. Prefer{' '}
                  <strong>https://</strong> or a Tailscale address to protect credentials in transit.
                </span>
              </div>
            )}

            <button
              type="button"
              onClick={() => setSecurityOpen(true)}
              className="flex min-h-11 w-full items-center justify-between rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] px-3.5 text-xs font-medium text-[var(--muse-text-secondary)] transition-colors hover:border-[var(--brand-violet-500)]/50 hover:text-[var(--muse-text-primary)] cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <Shield className="h-4 w-4 text-[var(--brand-violet-500)]" aria-hidden="true" />
                TLS, mTLS &amp; Proxy Headers (Optional)
              </span>
              {headerCount > 0 ? (
                <span className="rounded-full bg-[var(--brand-violet-600)]/20 px-2 py-0.5 text-[11px] font-semibold text-[var(--brand-violet-200)]">
                  {headerCount} set
                </span>
              ) : null}
            </button>

            {probeError && (
              <p
                role="alert"
                className="rounded-[var(--muse-radius-md)] border border-[var(--status-amber-500)]/40 bg-[var(--status-amber-500)]/10 px-3 py-2 text-xs text-[var(--status-amber-500)]"
              >
                {probeError}
              </p>
            )}

            {probed?.reachable && (
              <div className="flex items-center gap-2 rounded-[var(--muse-radius-md)] border border-[var(--status-green-500)]/40 bg-[var(--status-green-500)]/10 px-3 py-2 text-xs text-[var(--status-green-500)]">
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  Connected to <strong className="font-mono">{probed.normalizedUrl}</strong>
                  {probed.status?.version ? ` · v${probed.status.version}` : ''}
                </span>
              </div>
            )}
          </form>

          {/* Server Nickname & Auth Section (shown once probed or URL is entered) */}
          {probed && (
            <div className="space-y-4 border-t border-[var(--muse-border)] pt-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="server-nickname"
                  className="block text-xs font-semibold uppercase tracking-wider text-[var(--muse-text-secondary)]"
                >
                  Server Nickname
                </label>
                <input
                  id="server-nickname"
                  type="text"
                  value={nickname}
                  onChange={(e) => setNickname(e.target.value)}
                  placeholder="Home Lab, Mac Studio, etc."
                  className="min-h-11 w-full rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] px-3.5 text-sm text-[var(--muse-text-primary)] placeholder:text-[var(--muse-text-muted)] focus:border-[var(--brand-violet-500)] focus:outline-none"
                />
              </div>

              {/* Auth Method Selector */}
              <div
                role="tablist"
                aria-label="Authentication method"
                className="grid grid-cols-2 gap-1.5 rounded-[var(--muse-radius-md)] bg-[var(--muse-card)] p-1 sm:grid-cols-4"
              >
                {(
                  [
                    { id: 'pkce', label: 'Browser SSO' },
                    { id: 'password', label: 'Password' },
                    { id: 'session_token', label: 'Token' },
                    { id: 'none', label: 'No Auth' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={authTab === item.id}
                    onClick={() => {
                      setAuthTab(item.id);
                      setAuthError(null);
                    }}
                    className={`min-h-11 rounded-[var(--muse-radius-sm)] px-2 text-xs font-medium transition-colors cursor-pointer ${
                      authTab === item.id
                        ? 'bg-[var(--brand-violet-600)] text-white shadow-sm'
                        : 'text-[var(--muse-text-secondary)] hover:text-[var(--muse-text-primary)]'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {/* PKCE Browser SSO */}
              {authTab === 'pkce' && (
                <div className="space-y-3">
                  <Button
                    type="button"
                    variant="primary"
                    size="lg"
                    className="w-full"
                    disabled={submitting}
                    onClick={() => void handlePkceSignIn()}
                  >
                    {submitting ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <Globe className="h-4 w-4" aria-hidden="true" />
                    )}
                    {submitting && activePkceUrl ? 'Waiting for Browser Sign-In…' : 'Sign in with Browser (SSO)'}
                  </Button>
                  {submitting && activePkceUrl ? (
                    <div className="space-y-2 rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] p-3 text-xs">
                      <p className="text-[var(--muse-text-secondary)]">
                        Finish signing in on the opened browser tab. If your browser blocked the
                        popup, open it manually below:
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <a
                          href={activePkceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex min-h-9 items-center justify-center rounded-[var(--muse-radius-sm)] bg-[var(--brand-violet-600)] px-3 font-medium text-white hover:opacity-90"
                        >
                          Open Sign-In Page
                        </a>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => setPkcePasteOpen(true)}
                        >
                          Paste Callback URL
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => pkceAbortRef.current?.abort()}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : null}
                  <p className="text-center text-xs text-[var(--muse-text-muted)]">
                    {relayCaps.pkceLoopback
                      ? 'Local relay loopback detected — 1-click automatic callback.'
                      : 'Static PWA mode — opens sign-in in a new tab with guided callback paste.'}
                  </p>
                </div>
              )}

              {/* Password Form */}
              {authTab === 'password' && (
                <form onSubmit={(e) => void handlePasswordSubmit(e)} className="space-y-3">
                  <input
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="Username (default: admin)"
                    autoComplete="username"
                    aria-label="Username"
                    className="min-h-11 w-full rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] px-3.5 text-sm text-[var(--muse-text-primary)] placeholder:text-[var(--muse-text-muted)] focus:border-[var(--brand-violet-500)] focus:outline-none"
                  />
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Password"
                    autoComplete="current-password"
                    aria-label="Password"
                    className="min-h-11 w-full rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] px-3.5 text-sm text-[var(--muse-text-primary)] placeholder:text-[var(--muse-text-muted)] focus:border-[var(--brand-violet-500)] focus:outline-none"
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    size="lg"
                    className="w-full"
                    disabled={submitting}
                  >
                    {submitting ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <Lock className="h-4 w-4" aria-hidden="true" />
                    )}
                    Sign In with Password
                  </Button>
                </form>
              )}

              {/* Session Token Form */}
              {authTab === 'session_token' && (
                <form onSubmit={(e) => void handleSessionTokenSubmit(e)} className="space-y-3">
                  <input
                    type="password"
                    value={sessionToken}
                    onChange={(e) => setSessionToken(e.target.value)}
                    placeholder="X-Hermes-Session-Token"
                    aria-label="Session token"
                    className="min-h-11 w-full rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] px-3.5 font-mono text-sm text-[var(--muse-text-primary)] placeholder:text-[var(--muse-text-muted)] focus:border-[var(--brand-violet-500)] focus:outline-none"
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    size="lg"
                    className="w-full"
                    disabled={submitting}
                  >
                    {submitting ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <KeyRound className="h-4 w-4" aria-hidden="true" />
                    )}
                    Connect with Session Token
                  </Button>
                </form>
              )}

              {/* No-Auth Host Option */}
              {authTab === 'none' && (
                <div className="space-y-3">
                  <p className="text-xs leading-relaxed text-[var(--muse-text-secondary)]">
                    Connect without credentials to a local or trusted development host where
                    authentication is disabled.
                  </p>
                  <Button
                    type="button"
                    variant="primary"
                    size="lg"
                    className="w-full"
                    disabled={submitting}
                    onClick={() => void handleNoAuthConnect()}
                  >
                    {submitting ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <Unlock className="h-4 w-4" aria-hidden="true" />
                    )}
                    Connect Without Auth
                  </Button>
                </div>
              )}

              {authError && (
                <p
                  role="alert"
                  className="rounded-[var(--muse-radius-md)] border border-[var(--status-red-500)]/40 bg-[var(--status-red-500)]/10 px-3 py-2 text-xs text-[var(--status-red-500)]"
                >
                  {authError}
                </p>
              )}
            </div>
          )}
        </div>

        {/* Try Demo Mode Footer */}
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="flex items-center gap-3 text-xs text-[var(--muse-text-muted)]">
            <span>No server yet?</span>
            <Button
              type="button"
              variant="pill"
              size="pill"
              onClick={() => setDemoPickerOpen(true)}
            >
              <Sparkles className="h-4 w-4 text-[var(--brand-violet-500)]" aria-hidden="true" />
              Try Demo Mode
            </Button>
          </div>

          {mode === 'add' && onCancel && (
            <Button type="button" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          )}
        </div>
      </div>

      {/* Modals */}
      <ServerSecurityModal
        open={securityOpen}
        onOpenChange={setSecurityOpen}
        initialHeaders={customHeaders}
        onSave={setCustomHeaders}
      />

      <DemoServerPickerModal
        open={demoPickerOpen}
        onOpenChange={setDemoPickerOpen}
        onLaunched={() => onComplete?.()}
      />

      {pendingPkce && (
        <PkceCallbackPasteDialog
          open={pkcePasteOpen}
          onOpenChange={setPkcePasteOpen}
          authorizeUrl={pendingPkce.authorizeUrl}
          expectedState={pendingPkce.session.state}
          onComplete={async (callback) => {
            await finishPkceExchange(pendingPkce.normalizedUrl, pendingPkce.session, callback);
          }}
        />
      )}
    </div>
  );
}
