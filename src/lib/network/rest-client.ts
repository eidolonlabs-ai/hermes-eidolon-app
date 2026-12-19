/**
 * Hermes Agent REST API client with:
 * - Local relay capability detection and transparent routing
 * - Phase 1 anonymous `/api/status` probing (`credentials: 'omit'`, zero auth headers, no 401 retry)
 * - Phase 2 TOFU `install_id` pinning and duplicate-server / identity-change conflict detection
 * - Coalesced `withValidBearerRetry` (proactive 45s refresh + single-flight Promise + 1-shot 401 retry)
 * - Full REST endpoint coverage (sessions, fenced 409 mutations, audio/speak, cron, kanban, mind/skills/curator, usage, MCP, uploads, files)
 */

import {
  normalizeCronJobsResponse,
  type AudioSpeakResponse,
  type ChatUploadResponse,
  type CronJobDto,
  type CuratorStatusDto,
  type HermesFileItemDto,
  type KanbanBoardResponse,
  type KanbanBoardSummaryDto,
  type KanbanCommentDto,
  type KanbanTaskDto,
  type LearningGraphResponse,
  type LoginResponse,
  type McpOAuthFlowSnapshot,
  type McpServerDto,
  type McpTestResult,
  type MutationSnapshotDto,
  type NativeBearerResponse,
  type ProfileSoulResponse,
  type ServerStatusResponse,
  type SessionMessageDto,
  type SessionSearchHitDto,
  type SessionSummaryDto,
  type SkillItemDto,
  type SocketTicketResponse,
  type UsageAnalyticsResponse,
  isJsonObject,
  readBoolean,
  readString,
} from '../protocol/dtos';
import { validateCustomHeaders } from '../protocol/address-parser';
import {
  credentialVault,
  redactSecrets,
  type ServerCredentials,
  type WebCredentialVault,
} from '../security/credential-vault';
import type { SavedServerRow } from '../db/schema';

export interface RelayCapabilities {
  readonly relay: boolean;
  readonly pkceLoopback: boolean;
}

export class HttpStatusError extends Error {
  readonly status: number;
  readonly bodyText: string;

  constructor(status: number, message: string, bodyText = '') {
    super(redactSecrets(message));
    this.name = 'HttpStatusError';
    this.status = status;
    this.bodyText = redactSecrets(bodyText);
  }
}

export class TofuIdentityConflictError extends Error {
  readonly serverId: string;
  readonly expectedInstallId: string;
  readonly actualInstallId: string;

  constructor(serverId: string, expectedInstallId: string, actualInstallId: string) {
    super(
      `Server identity changed for ${serverId}: expected install_id=${expectedInstallId}, received ${actualInstallId}`,
    );
    this.name = 'TofuIdentityConflictError';
    this.serverId = serverId;
    this.expectedInstallId = expectedInstallId;
    this.actualInstallId = actualInstallId;
  }
}

export class DuplicateInstallIdError extends Error {
  readonly existingServerId: string;
  readonly existingServerName: string;
  readonly installId: string;

  constructor(existingServerId: string, existingServerName: string, installId: string) {
    super(
      `This server (install_id=${installId}) is already saved as "${existingServerName}".`,
    );
    this.name = 'DuplicateInstallIdError';
    this.existingServerId = existingServerId;
    this.existingServerName = existingServerName;
    this.installId = installId;
  }
}

export interface ServerConnectionTarget {
  readonly id: string;
  readonly baseUrl: string;
  readonly useRelay?: boolean;
  readonly authType?: SavedServerRow['authType'];
  readonly pinnedInstallId?: string;
}

export interface RestClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly vault?: WebCredentialVault;
  readonly refreshLeadTimeMs?: number;
}

const DEFAULT_REFRESH_LEAD_MS = 45_000;

/**
 * Verifies Phase 2 TOFU `install_id` pinning:
 * - Rejects if the same `install_id` is already pinned to a different saved server URL
 * - Throws `TofuIdentityConflictError` if an already-pinned server presents a different `install_id`
 */
export function verifyTofuInstallId(
  targetServer: Pick<SavedServerRow, 'id' | 'pinnedInstallId'>,
  observedInstallId: string | undefined,
  allSavedServers: readonly Pick<SavedServerRow, 'id' | 'name' | 'pinnedInstallId'>[],
): string | undefined {
  const normalized = observedInstallId?.trim();
  if (!normalized) return targetServer.pinnedInstallId;

  if (targetServer.pinnedInstallId && targetServer.pinnedInstallId !== normalized) {
    throw new TofuIdentityConflictError(
      targetServer.id,
      targetServer.pinnedInstallId,
      normalized,
    );
  }

  const duplicate = allSavedServers.find(
    (other) => other.id !== targetServer.id && other.pinnedInstallId === normalized,
  );
  if (duplicate) {
    throw new DuplicateInstallIdError(duplicate.id, duplicate.name, normalized);
  }

  return normalized;
}

/**
 * Detects whether the optional Node local relay server is running alongside
 * this SPA (`GET /api/relay-capabilities`).
 */
export async function detectRelayCapabilities(
  fetchImpl: typeof fetch = fetch,
): Promise<RelayCapabilities> {
  try {
    const response = await fetchImpl('/api/relay-capabilities', {
      method: 'GET',
      cache: 'no-store',
    });
    if (!response.ok) {
      return { relay: false, pkceLoopback: false };
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
      return { relay: false, pkceLoopback: false };
    }
    const data: unknown = await response.json();
    if (!isJsonObject(data)) {
      return { relay: false, pkceLoopback: false };
    }
    return {
      relay: readBoolean(data['relay']) === true && readBoolean(data['ok']) === true,
      pkceLoopback: readBoolean(data['pkceLoopback']) === true,
    };
  } catch {
    return { relay: false, pkceLoopback: false };
  }
}

/**
 * Phase 1 anonymous status probe:
 * MUST send `credentials: 'omit'`, ZERO `Authorization` or `X-Hermes-Session-Token`
 * headers, and NEVER retry on 401.
 */
export async function fetchStatusAnonymously(
  baseUrl: string,
  options: {
    readonly fetchImpl?: typeof fetch;
    readonly customHeaders?: Record<string, string>;
    readonly signal?: AbortSignal;
    readonly useRelay?: boolean;
  } = {},
): Promise<ServerStatusResponse> {
  const fetchFn = options.fetchImpl ?? fetch;
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const sanitizedCustom = options.customHeaders
    ? validateCustomHeaders(options.customHeaders).sanitized
    : {};

  let probeId: string | null = null;
  let statusUrl = `${cleanBase}/api/status`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  try {
    if (options.useRelay) {
      probeId = `probe-${crypto.randomUUID()}`;
      const regRes = await fetchFn('/api/relay/targets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: probeId,
          baseUrl: cleanBase,
          customHeaders: sanitizedCustom,
        }),
        signal: options.signal,
      });
      if (!regRes.ok) {
        const text = await regRes.text().catch(() => '');
        throw new HttpStatusError(
          regRes.status,
          `Relay target registration failed (HTTP ${regRes.status})`,
          text,
        );
      }
      statusUrl = `/api/relay/${encodeURIComponent(probeId)}/api/status`;
    } else {
      Object.assign(headers, sanitizedCustom);
    }

    const response = await fetchFn(statusUrl, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      headers,
      signal: options.signal,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new HttpStatusError(
        response.status,
        `Anonymous status probe failed (HTTP ${response.status})`,
        text,
      );
    }

    return (await response.json()) as ServerStatusResponse;
  } finally {
    if (probeId) {
      void fetchFn(`/api/relay/targets/${encodeURIComponent(probeId)}`, {
        method: 'DELETE',
      }).catch(() => undefined);
    }
  }
}

export class HermesRestClient {
  private readonly fetchFn: typeof fetch;
  private readonly vault: WebCredentialVault;
  private readonly refreshLeadTimeMs: number;
  private readonly inFlightRefreshes = new Map<string, Promise<ServerCredentials>>();

  constructor(options: RestClientOptions = {}) {
    this.fetchFn = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.vault = options.vault ?? credentialVault;
    this.refreshLeadTimeMs = options.refreshLeadTimeMs ?? DEFAULT_REFRESH_LEAD_MS;
  }

  buildEndpointUrl(server: ServerConnectionTarget, path: string): string {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    if (server.useRelay) {
      return `/api/relay/${encodeURIComponent(server.id)}${cleanPath}`;
    }
    return `${server.baseUrl.replace(/\/+$/, '')}${cleanPath}`;
  }

  async registerRelayTarget(
    serverId: string,
    baseUrl: string,
    customHeaders: Record<string, string> = {},
    inheritCookiesFrom?: string,
  ): Promise<void> {
    const validated = validateCustomHeaders(customHeaders);
    if (!validated.valid) {
      throw new Error(validated.errors.join(' '));
    }
    const response = await this.fetchFn('/api/relay/targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId,
        baseUrl,
        customHeaders: validated.sanitized,
        ...(inheritCookiesFrom ? { inheritCookiesFrom } : {}),
      }),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new HttpStatusError(
        response.status,
        `Failed to register relay target (HTTP ${response.status})`,
        text,
      );
    }
  }

  async unregisterRelayTarget(serverId: string): Promise<void> {
    await this.fetchFn(`/api/relay/targets/${encodeURIComponent(serverId)}`, {
      method: 'DELETE',
    }).catch(() => undefined);
  }

  /**
   * Computes `expiresAtMs` from a `NativeBearerResponse`.
   */
  private computeExpiresAtMs(resp: NativeBearerResponse): number | undefined {
    if (typeof resp.expires_at === 'number' && Number.isFinite(resp.expires_at)) {
      return resp.expires_at < 1_000_000_000_000
        ? resp.expires_at * 1000
        : resp.expires_at;
    }
    if (typeof resp.expires_in === 'number' && Number.isFinite(resp.expires_in)) {
      return Date.now() + resp.expires_in * 1000;
    }
    return undefined;
  }

  /**
   * Single-flight coalesced refresh per `server.id`. Concurrent callers share
   * the same in-flight refresh Promise.
   */
  async refreshBearerToken(server: ServerConnectionTarget): Promise<ServerCredentials> {
    const existingPromise = this.inFlightRefreshes.get(server.id);
    if (existingPromise) {
      return existingPromise;
    }

    const refreshPromise = (async (): Promise<ServerCredentials> => {
      const creds = await this.vault.loadCredentials(server.id);
      if (!creds?.refreshToken) {
        throw new HttpStatusError(401, 'Session expired and no refresh token is available.');
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...creds.customHeaders,
      };

      const url = this.buildEndpointUrl(server, '/auth/native/refresh');
      const response = await this.fetchFn(url, {
        method: 'POST',
        credentials: 'omit',
        headers,
        body: JSON.stringify({
          refresh_token: creds.refreshToken,
          provider: creds.provider ?? '',
        }),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new HttpStatusError(
          response.status,
          `Token refresh failed (HTTP ${response.status})`,
          text,
        );
      }

      const payload = (await response.json()) as NativeBearerResponse;
      if (!payload.access_token) {
        throw new HttpStatusError(401, 'Token refresh did not return an access_token.');
      }

      const updated: ServerCredentials = {
        ...creds,
        accessToken: payload.access_token,
        refreshToken: payload.refresh_token ?? creds.refreshToken,
        provider: payload.provider ?? creds.provider,
        userId: payload.user_id ?? creds.userId,
        expiresAtMs: this.computeExpiresAtMs(payload),
      };

      await this.vault.saveCredentials(server.id, updated);
      return updated;
    })();

    this.inFlightRefreshes.set(server.id, refreshPromise);
    try {
      return await refreshPromise;
    } finally {
      this.inFlightRefreshes.delete(server.id);
    }
  }

  private buildAuthHeaders(
    creds: ServerCredentials | null,
    extraHeaders?: Record<string, string>,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (creds?.customHeaders) {
      const validated = validateCustomHeaders(creds.customHeaders);
      Object.assign(headers, validated.sanitized);
    }
    if (extraHeaders) {
      Object.assign(headers, extraHeaders);
    }
    if (creds?.accessToken) {
      headers['Authorization'] = `Bearer ${creds.accessToken}`;
    } else if (creds?.sessionToken) {
      headers['X-Hermes-Session-Token'] = creds.sessionToken;
    }
    return headers;
  }

  /**
   * Executes an authenticated HTTP request with:
   * - Proactive bearer refresh 45s before `expiresAtMs`
   * - Coalesced single-flight refresh per server
   * - 1-shot reactive `401` refresh & retry
   */
  async withValidBearerRetry(
    server: ServerConnectionTarget,
    path: string,
    init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> } = {},
  ): Promise<Response> {
    let creds = await this.vault.loadCredentials(server.id);

    // Proactive refresh if access token expires within lead time
    if (
      creds?.accessToken &&
      creds.refreshToken &&
      creds.expiresAtMs !== undefined &&
      Date.now() + this.refreshLeadTimeMs >= creds.expiresAtMs
    ) {
      creds = await this.refreshBearerToken(server);
    }

    const url = this.buildEndpointUrl(server, path);
    const firstResponse = await this.fetchFn(url, {
      ...init,
      credentials: 'omit',
      headers: this.buildAuthHeaders(creds, init.headers),
    });

    if (firstResponse.status !== 401 || !creds?.refreshToken) {
      return firstResponse;
    }

    // 1-shot reactive refresh & retry
    const refreshedCreds = await this.refreshBearerToken(server);
    return this.fetchFn(url, {
      ...init,
      credentials: 'omit',
      headers: this.buildAuthHeaders(refreshedCreds, init.headers),
    });
  }

  private async requestJson<T>(
    server: ServerConnectionTarget,
    path: string,
    init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> } = {},
  ): Promise<T> {
    const response = await this.withValidBearerRetry(server, path, init);
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new HttpStatusError(
        response.status,
        `Request to ${path} failed (HTTP ${response.status})`,
        text,
      );
    }
    return (await response.json()) as T;
  }

  // --- Auth & Status ---

  async fetchAuthenticatedStatus(server: ServerConnectionTarget): Promise<ServerStatusResponse> {
    return this.requestJson<ServerStatusResponse>(server, '/api/status', {
      method: 'GET',
      cache: 'no-store',
    });
  }

  async passwordLogin(
    server: ServerConnectionTarget,
    username: string,
    password: string,
    provider = 'basic',
  ): Promise<LoginResponse> {
    const creds = await this.vault.loadCredentials(server.id);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...creds?.customHeaders,
    };
    const url = this.buildEndpointUrl(server, '/auth/password-login');
    const response = await this.fetchFn(url, {
      method: 'POST',
      credentials: 'omit',
      headers,
      body: JSON.stringify({ provider, username, password, next: '' }),
    });
    const data = (await response.json().catch(() => ({ ok: false }))) as LoginResponse;
    if (!response.ok || !data.ok) {
      throw new HttpStatusError(
        response.status,
        data.error ?? `Password login failed (HTTP ${response.status})`,
      );
    }
    return data;
  }

  /**
   * Mints a single-use WebSocket ticket via `/api/webapp/socket-ticket`,
   * falling back to `/api/auth/ws-ticket` on older Hermes servers.
   */
  async mintSocketTicket(server: ServerConnectionTarget, profile?: string): Promise<string> {
    const params = new URLSearchParams({ socket: 'gateway' });
    if (profile && profile.trim().length > 0) {
      params.set('profile', profile.trim());
    }

    const primaryPath = `/api/webapp/socket-ticket?${params.toString()}`;
    const primaryResp = await this.withValidBearerRetry(server, primaryPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    if (primaryResp.ok) {
      const data = (await primaryResp.json()) as SocketTicketResponse;
      if (data.ticket) return data.ticket;
    }

    if (primaryResp.status !== 404 && primaryResp.status !== 405) {
      const text = await primaryResp.text().catch(() => '');
      throw new HttpStatusError(
        primaryResp.status,
        `Socket ticket request failed (HTTP ${primaryResp.status})`,
        text,
      );
    }

    const fallbackParams = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    const fallbackResp = await this.withValidBearerRetry(
      server,
      `/api/auth/ws-ticket${fallbackParams}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } },
    );

    if (!fallbackResp.ok) {
      const text = await fallbackResp.text().catch(() => '');
      throw new HttpStatusError(
        fallbackResp.status,
        `Fallback socket ticket request failed (HTTP ${fallbackResp.status})`,
        text,
      );
    }

    const fallbackData = (await fallbackResp.json()) as SocketTicketResponse;
    if (!fallbackData.ticket) {
      throw new Error('Server returned an empty WebSocket ticket.');
    }
    return fallbackData.ticket;
  }

  // --- Server-Voice Read-Aloud ---

  async speakText(
    server: ServerConnectionTarget,
    text: string,
    profile?: string,
  ): Promise<AudioSpeakResponse> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    return this.requestJson<AudioSpeakResponse>(server, `/api/audio/speak${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
  }

  // --- Sessions & Fenced Mutations ---

  async listSessions(
    server: ServerConnectionTarget,
    profile?: string,
    options: { readonly includeArchived?: boolean; readonly limit?: number } = {},
  ): Promise<SessionSummaryDto[]> {
    const params = new URLSearchParams();
    if (profile) params.set('profile', profile);
    if (options.includeArchived) params.set('archived', 'true');
    if (options.limit) params.set('limit', String(options.limit));
    const qs = params.toString();
    const raw = await this.requestJson<unknown>(server, `/api/sessions${qs ? `?${qs}` : ''}`, {
      method: 'GET',
    });
    if (Array.isArray(raw)) return raw as SessionSummaryDto[];
    if (isJsonObject(raw) && Array.isArray(raw['sessions'])) {
      return raw['sessions'] as SessionSummaryDto[];
    }
    return [];
  }

  async getSessionMessages(
    server: ServerConnectionTarget,
    sessionId: string,
    profile?: string,
    limit = 150,
  ): Promise<SessionMessageDto[]> {
    const params = new URLSearchParams({
      limit: String(limit),
      order: 'latest',
      include_compacted: 'true',
      inline_images: 'false',
    });
    if (profile) params.set('profile', profile);
    const raw = await this.requestJson<unknown>(
      server,
      `/api/sessions/${encodeURIComponent(sessionId)}/messages?${params.toString()}`,
      { method: 'GET' },
    );
    if (Array.isArray(raw)) return raw as SessionMessageDto[];
    if (isJsonObject(raw) && Array.isArray(raw['messages'])) {
      return raw['messages'] as SessionMessageDto[];
    }
    return [];
  }

  async searchSessions(
    server: ServerConnectionTarget,
    query: string,
    profile?: string,
    limit = 30,
  ): Promise<SessionSearchHitDto[]> {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    if (profile) params.set('profile', profile);
    const data = await this.requestJson<{ results?: SessionSearchHitDto[] }>(
      server,
      `/api/sessions/search?${params.toString()}`,
      { method: 'GET' },
    );
    return data.results ?? [];
  }

  /**
   * Fenced `PATCH /api/sessions/:id` with automatic 409 snapshot retry.
   */
  async patchSession(
    server: ServerConnectionTarget,
    sessionId: string,
    patch: {
      readonly title?: string;
      readonly pinned?: boolean;
      readonly archived?: boolean;
      readonly expected_revision?: number;
    },
    profile?: string,
  ): Promise<MutationSnapshotDto> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    const path = `/api/sessions/${encodeURIComponent(sessionId)}${query}`;

    const sendPatch = async (body: Record<string, unknown>): Promise<Response> =>
      this.withValidBearerRetry(server, path, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    let response = await sendPatch({ ...patch });
    if (response.status === 409) {
      const conflictBody = (await response.json().catch(() => ({}))) as MutationSnapshotDto;
      const latestRevision = conflictBody.revision;
      if (latestRevision !== undefined) {
        response = await sendPatch({
          ...patch,
          expected_revision: latestRevision,
        });
      }
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new HttpStatusError(
        response.status,
        `Failed to update session ${sessionId} (HTTP ${response.status})`,
        text,
      );
    }

    return (await response.json().catch(() => ({ session_id: sessionId }))) as MutationSnapshotDto;
  }

  /**
   * Fenced `DELETE /api/sessions/:id` with automatic 409 snapshot retry.
   */
  async deleteSession(
    server: ServerConnectionTarget,
    sessionId: string,
    options: { readonly profile?: string; readonly expectedRevision?: number } = {},
  ): Promise<MutationSnapshotDto> {
    const buildPath = (revision?: number): string => {
      const params = new URLSearchParams();
      if (options.profile) params.set('profile', options.profile);
      if (revision !== undefined) params.set('expected_revision', String(revision));
      const qs = params.toString();
      return `/api/sessions/${encodeURIComponent(sessionId)}${qs ? `?${qs}` : ''}`;
    };

    let response = await this.withValidBearerRetry(
      server,
      buildPath(options.expectedRevision),
      { method: 'DELETE' },
    );

    if (response.status === 409) {
      const conflictBody = (await response.json().catch(() => ({}))) as MutationSnapshotDto;
      if (conflictBody.revision !== undefined) {
        response = await this.withValidBearerRetry(
          server,
          buildPath(conflictBody.revision),
          { method: 'DELETE' },
        );
      }
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new HttpStatusError(
        response.status,
        `Failed to delete session ${sessionId} (HTTP ${response.status})`,
        text,
      );
    }

    return (await response.json().catch(() => ({ session_id: sessionId }))) as MutationSnapshotDto;
  }

  // --- Cron Jobs (Schedules) ---

  async listCronJobs(server: ServerConnectionTarget, profile?: string): Promise<CronJobDto[]> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    const raw = await this.requestJson<unknown>(server, `/api/cron/jobs${query}`, {
      method: 'GET',
    });
    return normalizeCronJobsResponse(raw);
  }

  async createCronJob(
    server: ServerConnectionTarget,
    payload: {
      readonly name: string;
      readonly prompt: string;
      readonly schedule: string | Record<string, unknown>;
      readonly profile?: string;
    },
  ): Promise<CronJobDto> {
    const query = payload.profile ? `?profile=${encodeURIComponent(payload.profile)}` : '';
    return this.requestJson<CronJobDto>(server, `/api/cron/jobs${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async updateCronJob(
    server: ServerConnectionTarget,
    jobId: string,
    payload: Record<string, unknown>,
    profile?: string,
  ): Promise<CronJobDto> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    return this.requestJson<CronJobDto>(
      server,
      `/api/cron/jobs/${encodeURIComponent(jobId)}${query}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    );
  }

  async deleteCronJob(
    server: ServerConnectionTarget,
    jobId: string,
    profile?: string,
  ): Promise<void> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    await this.requestJson<unknown>(
      server,
      `/api/cron/jobs/${encodeURIComponent(jobId)}${query}`,
      { method: 'DELETE' },
    );
  }

  async runCronJobNow(
    server: ServerConnectionTarget,
    jobId: string,
    profile?: string,
  ): Promise<void> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    await this.requestJson<unknown>(
      server,
      `/api/cron/jobs/${encodeURIComponent(jobId)}/run${query}`,
      { method: 'POST' },
    );
  }

  async setCronJobPaused(
    server: ServerConnectionTarget,
    jobId: string,
    paused: boolean,
    profile?: string,
  ): Promise<void> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    const action = paused ? 'pause' : 'resume';
    await this.requestJson<unknown>(
      server,
      `/api/cron/jobs/${encodeURIComponent(jobId)}/${action}${query}`,
      { method: 'POST' },
    );
  }

  // --- Kanban Plugin ---

  async listKanbanBoards(
    server: ServerConnectionTarget,
  ): Promise<{ boards: KanbanBoardSummaryDto[]; current?: string }> {
    return this.requestJson<{ boards: KanbanBoardSummaryDto[]; current?: string }>(
      server,
      '/api/plugins/kanban/boards',
      { method: 'GET' },
    );
  }

  async getKanbanBoard(
    server: ServerConnectionTarget,
    boardSlug?: string,
  ): Promise<KanbanBoardResponse> {
    const query = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : '';
    return this.requestJson<KanbanBoardResponse>(
      server,
      `/api/plugins/kanban/board${query}`,
      { method: 'GET' },
    );
  }

  async createKanbanTask(
    server: ServerConnectionTarget,
    payload: {
      readonly title: string;
      readonly body?: string;
      readonly triage?: boolean;
      readonly assignee?: string;
      readonly boardSlug?: string;
    },
  ): Promise<KanbanTaskDto> {
    const query = payload.boardSlug ? `?board=${encodeURIComponent(payload.boardSlug)}` : '';
    return this.requestJson<KanbanTaskDto>(server, `/api/plugins/kanban/tasks${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: payload.title,
        body: payload.body,
        triage: payload.triage ?? false,
        assignee: payload.assignee,
      }),
    });
  }

  async updateKanbanTask(
    server: ServerConnectionTarget,
    taskId: string,
    patch: {
      readonly status?: string;
      readonly assignee?: string;
      readonly title?: string;
      readonly body?: string;
    },
    boardSlug?: string,
  ): Promise<KanbanTaskDto> {
    const query = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : '';
    return this.requestJson<KanbanTaskDto>(
      server,
      `/api/plugins/kanban/tasks/${encodeURIComponent(taskId)}${query}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      },
    );
  }

  async getKanbanTaskDetail(
    server: ServerConnectionTarget,
    taskId: string,
    boardSlug?: string,
  ): Promise<{ task?: KanbanTaskDto; comments: KanbanCommentDto[] }> {
    const query = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : '';
    return this.requestJson<{ task?: KanbanTaskDto; comments: KanbanCommentDto[] }>(
      server,
      `/api/plugins/kanban/tasks/${encodeURIComponent(taskId)}${query}`,
      { method: 'GET' },
    );
  }

  async createKanbanComment(
    server: ServerConnectionTarget,
    taskId: string,
    body: string,
    boardSlug?: string,
  ): Promise<KanbanCommentDto> {
    const query = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : '';
    return this.requestJson<KanbanCommentDto>(
      server,
      `/api/plugins/kanban/tasks/${encodeURIComponent(taskId)}/comments${query}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body }),
      },
    );
  }

  async stopKanbanTaskRun(
    server: ServerConnectionTarget,
    taskId: string,
    boardSlug?: string,
  ): Promise<void> {
    const query = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : '';
    await this.requestJson<unknown>(
      server,
      `/api/plugins/kanban/tasks/${encodeURIComponent(taskId)}/stop${query}`,
      { method: 'POST' },
    );
  }

  // --- Mind: Soul, Learning Graph, Skills & Curator ---

  async getProfileSoul(
    server: ServerConnectionTarget,
    profile: string,
  ): Promise<ProfileSoulResponse> {
    return this.requestJson<ProfileSoulResponse>(
      server,
      `/api/profiles/${encodeURIComponent(profile)}/soul`,
      { method: 'GET' },
    );
  }

  async updateProfileSoul(
    server: ServerConnectionTarget,
    profile: string,
    content: string,
  ): Promise<void> {
    await this.requestJson<unknown>(
      server,
      `/api/profiles/${encodeURIComponent(profile)}/soul`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      },
    );
  }

  async updateProfileDescription(
    server: ServerConnectionTarget,
    profile: string,
    description: string,
  ): Promise<void> {
    await this.requestJson<unknown>(
      server,
      `/api/profiles/${encodeURIComponent(profile)}/description`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description }),
      },
    );
  }

  async getLearningGraph(
    server: ServerConnectionTarget,
    profile?: string,
  ): Promise<LearningGraphResponse> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    return this.requestJson<LearningGraphResponse>(server, `/api/learning/graph${query}`, {
      method: 'GET',
    });
  }

  async editLearningNode(
    server: ServerConnectionTarget,
    id: string,
    content: string,
    profile?: string,
  ): Promise<{ ok: boolean; message?: string }> {
    return this.requestJson<{ ok: boolean; message?: string }>(server, '/api/learning/node', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, content, profile }),
    });
  }

  async deleteLearningNode(
    server: ServerConnectionTarget,
    id: string,
    profile?: string,
  ): Promise<{ ok: boolean; message?: string }> {
    return this.requestJson<{ ok: boolean; message?: string }>(server, '/api/learning/node', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, profile }),
    });
  }

  async listSkills(server: ServerConnectionTarget, profile?: string): Promise<SkillItemDto[]> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    const raw = await this.requestJson<unknown>(server, `/api/skills${query}`, { method: 'GET' });
    if (Array.isArray(raw)) return raw as SkillItemDto[];
    if (isJsonObject(raw) && Array.isArray(raw['skills'])) {
      return raw['skills'] as unknown as SkillItemDto[];
    }
    return [];
  }

  async toggleSkill(
    server: ServerConnectionTarget,
    name: string,
    enabled: boolean,
    profile?: string,
  ): Promise<void> {
    await this.requestJson<unknown>(server, '/api/skills/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, enabled, profile }),
    });
  }

  async getCuratorStatus(
    server: ServerConnectionTarget,
    profile?: string,
  ): Promise<CuratorStatusDto> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    return this.requestJson<CuratorStatusDto>(server, `/api/curator/status${query}`, {
      method: 'GET',
    });
  }

  async setCuratorPaused(
    server: ServerConnectionTarget,
    paused: boolean,
    profile?: string,
  ): Promise<void> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    await this.requestJson<unknown>(server, `/api/curator/pause${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused }),
    });
  }

  async triggerCuratorRun(server: ServerConnectionTarget, profile?: string): Promise<void> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    await this.requestJson<unknown>(server, `/api/curator/run${query}`, { method: 'POST' });
  }

  // --- Usage Analytics ---

  async getUsageAnalytics(
    server: ServerConnectionTarget,
    days = 30,
    profile?: string,
  ): Promise<UsageAnalyticsResponse> {
    const params = new URLSearchParams({ days: String(days) });
    if (profile) params.set('profile', profile);
    return this.requestJson<UsageAnalyticsResponse>(
      server,
      `/api/usage?${params.toString()}`,
      { method: 'GET' },
    );
  }

  // --- MCP Connectors ---

  async listMcpServers(
    server: ServerConnectionTarget,
    profile?: string,
  ): Promise<McpServerDto[]> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    const data = await this.requestJson<{ servers?: McpServerDto[] }>(
      server,
      `/api/mcp/servers${query}`,
      { method: 'GET' },
    );
    return data.servers ?? [];
  }

  async testMcpServer(
    server: ServerConnectionTarget,
    name: string,
    profile?: string,
  ): Promise<McpTestResult> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    const raw = await this.requestJson<unknown>(
      server,
      `/api/mcp/servers/${encodeURIComponent(name)}/test${query}`,
      { method: 'POST' },
    );
    if (!isJsonObject(raw)) {
      return { ok: false, toolCount: 0, error: 'Unreadable reply from server' };
    }
    const ok = readBoolean(raw['ok']) === true;
    const tools = Array.isArray(raw['tools']) ? raw['tools'].length : 0;
    const error = readString(raw['error']);
    return ok
      ? { ok: true, toolCount: tools }
      : { ok: false, toolCount: 0, error: error ?? 'Connection failed' };
  }

  async startMcpOAuth(
    server: ServerConnectionTarget,
    name: string,
    profile?: string,
  ): Promise<McpOAuthFlowSnapshot> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    return this.requestJson<McpOAuthFlowSnapshot>(
      server,
      `/api/mcp/servers/${encodeURIComponent(name)}/oauth/start${query}`,
      { method: 'POST' },
    );
  }

  async pollMcpOAuth(
    server: ServerConnectionTarget,
    flowId: string,
    profile?: string,
  ): Promise<McpOAuthFlowSnapshot> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    return this.requestJson<McpOAuthFlowSnapshot>(
      server,
      `/api/mcp/oauth/${encodeURIComponent(flowId)}${query}`,
      { method: 'GET' },
    );
  }

  // --- Uploads & Files ---

  async uploadChatFile(
    server: ServerConnectionTarget,
    dataUrl: string,
    filename?: string,
    profile?: string,
  ): Promise<ChatUploadResponse> {
    const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
    return this.requestJson<ChatUploadResponse>(server, `/api/chat/upload${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data_url: dataUrl, filename }),
    });
  }

  async listFiles(
    server: ServerConnectionTarget,
    dirPath = '',
    profile?: string,
  ): Promise<HermesFileItemDto[]> {
    const params = new URLSearchParams();
    if (dirPath) params.set('path', dirPath);
    if (profile) params.set('profile', profile);
    const qs = params.toString();
    const data = await this.requestJson<{
      files?: HermesFileItemDto[];
      entries?: HermesFileItemDto[];
      items?: HermesFileItemDto[];
    }>(server, `/api/fs/list${qs ? `?${qs}` : ''}`, { method: 'GET' });
    return data.files ?? data.entries ?? data.items ?? [];
  }

  async readFileText(
    server: ServerConnectionTarget,
    filePath: string,
    profile?: string,
  ): Promise<string> {
    const params = new URLSearchParams({ path: filePath });
    if (profile) params.set('profile', profile);
    const data = await this.requestJson<{ content?: string; text?: string }>(
      server,
      `/api/fs/read?${params.toString()}`,
      { method: 'GET' },
    );
    return data.content ?? data.text ?? '';
  }

  async downloadFileBlob(
    server: ServerConnectionTarget,
    filePath: string,
    profile?: string,
  ): Promise<{ blob: Blob; mimeType: string }> {
    const params = new URLSearchParams({ path: filePath });
    if (profile) params.set('profile', profile);
    const response = await this.withValidBearerRetry(
      server,
      `/api/fs/download?${params.toString()}`,
      { method: 'GET' },
    );
    if (!response.ok) {
      throw new HttpStatusError(
        response.status,
        `Failed to download file ${filePath} (HTTP ${response.status})`,
      );
    }
    const blob = await response.blob();
    const mimeType =
      response.headers.get('content-type')?.split(';')[0]?.trim() ||
      blob.type ||
      'application/octet-stream';
    return { blob, mimeType };
  }

  async fetchFileDataUrl(
    server: ServerConnectionTarget,
    filePath: string,
    profile?: string,
  ): Promise<string> {
    const { blob, mimeType } = await this.downloadFileBlob(server, filePath, profile);
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }
    return `data:${mimeType};base64,${btoa(binary)}`;
  }
}

export const hermesRestClient = new HermesRestClient();
