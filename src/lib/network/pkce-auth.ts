/**
 * RFC 7636 S256 PKCE authentication helpers for Hermes Agent (`native_pkce`),
 * supporting both Local Relay Loopback (1-click) and Static Cloud PWA manual
 * callback URL paste (`completeFromCallbackUrl`).
 */

import type { NativeBearerResponse } from '../protocol/dtos';

export const STATIC_PKCE_REDIRECT_URI = 'http://127.0.0.1:49120/auth/callback';

export interface PkceSession {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly state: string;
  readonly createdAt: number;
}

export interface PkceCallbackResult {
  readonly code: string;
  readonly state: string;
}

export interface RelayPkceStartResult {
  readonly flowId: string;
  readonly authorizeUrl: string;
  readonly redirectUri: string;
}

export interface RelayPkcePollResult {
  readonly status: 'pending' | 'complete' | 'expired';
  readonly code?: string;
  readonly state?: string;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Generates an RFC 7636 S256 PKCE session:
 * - 32-byte random base64url `codeVerifier`
 * - SHA-256 base64url `codeChallenge`
 * - 16-byte random base64url `state`
 */
export async function createPkceSession(): Promise<PkceSession> {
  const verifierBytes = crypto.getRandomValues(new Uint8Array(32));
  const stateBytes = crypto.getRandomValues(new Uint8Array(16));
  const codeVerifier = bytesToBase64Url(verifierBytes);
  const state = bytesToBase64Url(stateBytes);

  const challengeBuffer = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(codeVerifier),
  );
  const codeChallenge = bytesToBase64Url(new Uint8Array(challengeBuffer));

  return {
    codeVerifier,
    codeChallenge,
    state,
    createdAt: Date.now(),
  };
}

/**
 * Builds the Hermes `/auth/native/authorize` URL for manual / static PWA PKCE.
 */
export function buildNativeAuthorizeUrl(
  baseUrl: string,
  session: PkceSession,
  redirectUri: string = STATIC_PKCE_REDIRECT_URI,
): string {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const url = new URL(`${normalizedBase}/auth/native/authorize`);
  url.searchParams.set('code_challenge', session.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', session.state);
  url.searchParams.set('redirect_uri', redirectUri);
  return url.toString();
}

/**
 * Parses and validates a pasted callback URL (e.g. from static PWA mode where
 * `http://127.0.0.1:49120/auth/callback?code=...&state=...` fails to load in
 * the popup and the user pastes the address bar URL).
 */
export function completeFromCallbackUrl(
  callbackUrl: string,
  expectedState: string,
): PkceCallbackResult {
  const trimmed = callbackUrl.trim();
  if (!trimmed) {
    throw new Error('Paste the full callback URL from your browser address bar.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid callback URL format.');
  }

  const errorParam = parsed.searchParams.get('error');
  if (errorParam) {
    const desc = parsed.searchParams.get('error_description');
    throw new Error(desc ? `${errorParam}: ${desc}` : `Authentication error: ${errorParam}`);
  }

  const code = parsed.searchParams.get('code')?.trim();
  const state = parsed.searchParams.get('state')?.trim();

  if (!code) {
    throw new Error('Callback URL is missing the authorization code.');
  }
  if (!state || state !== expectedState) {
    throw new Error('PKCE state mismatch. Start sign-in again to prevent CSRF.');
  }

  return { code, state };
}

/**
 * Starts a local relay loopback PKCE listener (`POST /api/relay/pkce/start`).
 */
export async function startRelayPkceFlow(
  baseUrl: string,
  session: PkceSession,
  fetchImpl: typeof fetch = fetch,
): Promise<RelayPkceStartResult> {
  const response = await fetchImpl('/api/relay/pkce/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl,
      codeChallenge: session.codeChallenge,
      state: session.state,
    }),
  });

  if (!response.ok) {
    throw new Error(`Failed to start local PKCE relay (HTTP ${response.status})`);
  }

  const data = (await response.json()) as Partial<RelayPkceStartResult>;
  if (!data.flowId || !data.authorizeUrl || !data.redirectUri) {
    throw new Error('Invalid response from local PKCE relay.');
  }
  return {
    flowId: data.flowId,
    authorizeUrl: data.authorizeUrl,
    redirectUri: data.redirectUri,
  };
}

/**
 * Polls `GET /api/relay/pkce/poll/:flowId` until the loopback listener receives
 * the callback, times out, or is aborted.
 */
export async function pollRelayPkceFlow(
  flowId: string,
  expectedState: string,
  options: {
    readonly fetchImpl?: typeof fetch;
    readonly pollIntervalMs?: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<PkceCallbackResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const pollIntervalMs = options.pollIntervalMs ?? 750;
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      await cancelRelayPkceFlow(flowId, fetchFn).catch(() => undefined);
      throw new Error('PKCE sign-in cancelled.');
    }

    const response = await fetchFn(`/api/relay/pkce/poll/${encodeURIComponent(flowId)}`, {
      method: 'GET',
      cache: 'no-store',
      signal: options.signal,
    });

    if (!response.ok) {
      throw new Error(`PKCE relay poll failed (HTTP ${response.status})`);
    }

    const data = (await response.json()) as RelayPkcePollResult;
    if (data.status === 'complete') {
      if (!data.code) {
        throw new Error('PKCE callback completed without an authorization code.');
      }
      if (!data.state || data.state !== expectedState) {
        throw new Error('PKCE state mismatch.');
      }
      return { code: data.code, state: data.state };
    }

    if (data.status === 'expired') {
      throw new Error('PKCE sign-in session expired. Please try again.');
    }

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, pollIntervalMs);
      options.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new Error('PKCE sign-in cancelled.'));
        },
        { once: true },
      );
    });
  }

  await cancelRelayPkceFlow(flowId, fetchFn).catch(() => undefined);
  throw new Error('PKCE sign-in timed out.');
}

export async function cancelRelayPkceFlow(
  flowId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await fetchImpl(`/api/relay/pkce/${encodeURIComponent(flowId)}`, {
    method: 'DELETE',
  });
}

/**
 * Exchanges an authorization code + PKCE `code_verifier` at `POST /auth/native/token`.
 */
export async function exchangePkceToken(
  tokenEndpointUrl: string,
  code: string,
  codeVerifier: string,
  options: {
    readonly fetchImpl?: typeof fetch;
    readonly customHeaders?: Record<string, string>;
  } = {},
): Promise<NativeBearerResponse> {
  const fetchFn = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...options.customHeaders,
  };

  const response = await fetchFn(tokenEndpointUrl, {
    method: 'POST',
    credentials: 'omit',
    headers,
    body: JSON.stringify({
      code,
      code_verifier: codeVerifier,
    }),
  });

  if (!response.ok) {
    throw new Error(`Token exchange failed (HTTP ${response.status})`);
  }

  return (await response.json()) as NativeBearerResponse;
}
