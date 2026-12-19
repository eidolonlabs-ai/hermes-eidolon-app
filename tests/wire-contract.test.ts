/**
 * Pins the request shapes this client sends to the shapes `hermes-agent`
 * accepts (`gateway-contract.openrpc.json` + `hermes_cli/web_routers/`).
 * Request models upstream are `extra="forbid"`, so a stray or misspelled key
 * is a hard refusal rather than a no-op.
 */
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import {
  ExtraForbiddenFieldError,
  GatewayProfileSocket,
  GatewayRpcError,
  buildStrictServerRequestResponse,
  isSupportedServerRequest,
  type WebSocketLike,
} from '../src/lib/network/gateway-socket-pool';
import { HermesRestClient, resolveTokenExpiryMs } from '../src/lib/network/rest-client';
import { WebCredentialVault } from '../src/lib/security/credential-vault';
import { normalizeApprovalChoice } from '../src/store/decisions-store';

interface RecordedCall {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
  readonly isForm: boolean;
}

function makeClient(
  respond: (call: RecordedCall) => { status?: number; json?: unknown } | undefined = () => undefined,
): { client: HermesRestClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const rawBody = init?.body;
    const isForm = typeof FormData !== 'undefined' && rawBody instanceof FormData;
    const call: RecordedCall = {
      method: init?.method ?? 'GET',
      url: String(input),
      body: typeof rawBody === 'string' ? (JSON.parse(rawBody) as unknown) : undefined,
      isForm,
    };
    calls.push(call);
    const answer = respond(call) ?? {};
    return new Response(JSON.stringify(answer.json ?? { ok: true }), {
      status: answer.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const vault = new WebCredentialVault(`ks_wc_${suffix}`, `vt_wc_${suffix}`);
  return { client: new HermesRestClient({ fetchImpl, vault }), calls };
}

const server = { id: 'srv-contract', baseUrl: 'https://hermes.example.com' };
const pathOf = (call: RecordedCall | undefined): string =>
  (call?.url ?? '').replace(server.baseUrl, '');

describe('REST contract', () => {
  it('lists sessions with an archived filter the server accepts', async () => {
    const { client, calls } = makeClient(() => ({ json: { sessions: [{ id: 's1' }] } }));
    const rows = await client.listSessions(server, 'atlas', { archived: 'include', limit: 50 });
    expect(rows).toHaveLength(1);
    const url = new URL(calls[0]?.url ?? '');
    expect(url.pathname).toBe('/api/sessions');
    expect(url.searchParams.get('archived')).toBe('include');
    expect(url.searchParams.get('order')).toBe('recent');
    expect(url.searchParams.get('exclude_sources')).toContain('cron');
  });

  it('falls back to null when the cross-profile session list is not served', async () => {
    const { client } = makeClient(() => ({ status: 404, json: { detail: 'Not Found' } }));
    expect(await client.listAllProfileSessions(server)).toBeNull();
  });

  it('fences PATCH /api/sessions/:id with the mutation snapshot and request_id', async () => {
    const { client, calls } = makeClient((call) =>
      call.url.includes('/mutation-snapshot')
        ? { json: { exists: true, runtime_revision: 7, runtime_generation: 3 } }
        : undefined,
    );
    await client.patchSession(server, 'sess-1', { archived: true }, 'atlas');

    expect(pathOf(calls[0])).toBe('/api/sessions/sess-1/mutation-snapshot?profile=atlas');
    const patch = calls[1];
    expect(patch?.method).toBe('PATCH');
    // The owning profile travels in the body; the route has no query param for it.
    expect(pathOf(patch)).toBe('/api/sessions/sess-1');
    expect(patch?.body).toMatchObject({
      archived: true,
      pinned: false,
      expected_revision: 7,
      expected_generation: 3,
      profile: 'atlas',
    });
    const patchBody = (patch?.body ?? {}) as { request_id?: string };
    expect(patchBody.request_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('re-reads the snapshot and retries once when a session PATCH conflicts', async () => {
    let snapshots = 0;
    let patches = 0;
    const { client, calls } = makeClient((call) => {
      if (call.url.includes('/mutation-snapshot')) {
        snapshots += 1;
        return { json: { exists: true, runtime_revision: snapshots === 1 ? 1 : 2 } };
      }
      patches += 1;
      return patches === 1 ? { status: 409, json: { detail: 'revision_conflict' } } : undefined;
    });
    await client.patchSession(server, 'sess-1', { title: 'Renamed' });
    const sent = calls.filter((c) => c.method === 'PATCH').map((c) => c.body as Record<string, unknown>);
    expect(sent.map((b) => b['expected_revision'])).toEqual([1, 2]);
    expect(sent[0]?.['request_id']).toBe(sent[1]?.['request_id']);
  });

  it('fences DELETE in the query string and treats an absent session as deleted', async () => {
    const { client, calls } = makeClient((call) =>
      call.url.includes('/mutation-snapshot')
        ? { json: { exists: true, runtime_revision: 4, runtime_generation: null } }
        : undefined,
    );
    await client.deleteSession(server, 'sess-9', { profile: 'atlas' });
    const del = new URL(calls[1]?.url ?? '');
    expect(calls[1]?.method).toBe('DELETE');
    expect(del.searchParams.get('expected_revision')).toBe('4');
    expect(del.searchParams.get('request_id')).toBeTruthy();
    expect(del.searchParams.has('expected_generation')).toBe(false);

    const gone = makeClient(() => ({ json: { exists: false, runtime_revision: 0 } }));
    await gone.client.deleteSession(server, 'sess-gone');
    expect(gone.calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('uses the routes the server serves for schedules, curator, skills, usage and MCP OAuth', async () => {
    const { client, calls } = makeClient();
    await client.runCronJobNow(server, 'job-1', 'atlas');
    await client.updateCronJob(server, 'job-1', { name: 'Daily', schedule: '0 8 * * *' }, 'atlas');
    await client.createCronJob(server, { prompt: 'Brief me', schedule: 'every 2h', profile: 'atlas' });
    await client.getCuratorStatus(server, 'atlas');
    await client.setCuratorPaused(server, true, 'atlas');
    await client.toggleSkill(server, 'research', false, 'atlas');
    await client.getUsageAnalytics(server, 30, 'atlas');
    await client.startMcpOAuth(server, 'linear', 'atlas');
    await client.pollMcpOAuth(server, 'flow-1', 'atlas');
    await client.terminateKanbanRun(server, 12, 'home-ops');
    await client.readFileText(server, 'notes.md', 'atlas');

    const seen = calls.map((c) => `${c.method} ${pathOf(c)}`);
    expect(seen).toEqual([
      'POST /api/cron/jobs/job-1/trigger?profile=atlas',
      'PUT /api/cron/jobs/job-1?profile=atlas',
      'POST /api/cron/jobs?profile=atlas',
      'GET /api/curator?profile=atlas',
      'PUT /api/curator/paused?profile=atlas',
      'PUT /api/skills/toggle?profile=atlas',
      'GET /api/analytics/usage?days=30&profile=atlas',
      'POST /api/mcp/servers/linear/auth?profile=atlas',
      'GET /api/mcp/oauth/flows/flow-1?profile=atlas',
      'POST /api/plugins/kanban/runs/12/terminate?board=home-ops',
      'GET /api/fs/read-text?path=notes.md&profile=atlas',
    ]);
    // CronJobUpdate is `{ updates: {...} }`; CronJobCreate.schedule is a string.
    expect(calls[1]?.body).toEqual({ updates: { name: 'Daily', schedule: '0 8 * * *' } });
    expect(calls[2]?.body).toEqual({ prompt: 'Brief me', schedule: 'every 2h', deliver: 'local' });
    // The terminate route 422s without a JSON body.
    expect(calls[9]?.body).toEqual({ reason: 'Stopped by the user' });
  });

  it('routes uploads by media type and unwraps the kanban create envelope', async () => {
    const { client, calls } = makeClient((call) =>
      call.url.includes('/kanban/tasks') ? { json: { task: { id: 41, title: 'Card' } } } : undefined,
    );
    const blob = new Blob(['x']);
    const dataUrl = 'data:text/plain;base64,eA==';
    await client.uploadChatAttachment(server, { blob, name: 'a.png', mime: 'image/png', dataUrl }, 'atlas');
    await client.uploadChatAttachment(server, { blob, name: 'a.mp3', mime: 'audio/mpeg', dataUrl });
    await client.uploadChatAttachment(server, { blob, name: 'a.pdf', mime: 'application/pdf', dataUrl });

    expect(calls.map((c) => pathOf(c))).toEqual([
      '/api/chat/image-upload?profile=atlas',
      '/api/chat/media-upload',
      '/api/chat/file-upload',
    ]);
    expect(calls[0]?.body).toEqual({ data_url: dataUrl, filename: 'a.png' });
    expect(calls[2]?.isForm).toBe(true);

    const task = await client.createKanbanTask(server, { title: 'Card' });
    expect(task?.id).toBe(41);
  });

  it('reads bearer expiry as unix seconds, milliseconds, or a lifetime', () => {
    expect(resolveTokenExpiryMs({ expires_at: 1_800_000_000 })).toBe(1_800_000_000_000);
    expect(resolveTokenExpiryMs({ expires_at: 1_800_000_000_000 })).toBe(1_800_000_000_000);
    const now = Date.now();
    const fromLifetime = resolveTokenExpiryMs({ expires_in: 60 }) ?? 0;
    expect(fromLifetime).toBeGreaterThanOrEqual(now + 60_000);
    expect(resolveTokenExpiryMs({})).toBeUndefined();
  });
});

class MockWebSocket implements WebSocketLike {
  readyState = 1;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  readonly sentFrames: { id: string; method: string; params: Record<string, unknown> }[] = [];
  onSend: ((frame: { id: string; method: string; params: Record<string, unknown> }) => void) | null =
    null;

  send(data: string): void {
    const frame = JSON.parse(data) as { id: string; method: string; params: Record<string, unknown> };
    this.sentFrames.push(frame);
    if (frame.method) queueMicrotask(() => this.onSend?.(frame));
  }

  close(): void {
    this.readyState = 3;
  }

  emit(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

async function connectSocket(readyPayload: Record<string, unknown>): Promise<{
  socket: GatewayProfileSocket;
  ws: MockWebSocket;
}> {
  const ws = new MockWebSocket();
  const { client } = makeClient(() => ({ json: { ok: true, ticket: 'tkt-1' } }));
  ws.onSend = (frame) => {
    if (frame.method === 'client.capabilities') {
      ws.emit({ jsonrpc: '2.0', id: frame.id, result: { ok: true } });
    }
  };
  const socket = new GatewayProfileSocket(server, 'atlas', {
    restClient: client,
    webSocketFactory: () => {
      queueMicrotask(() =>
        ws.emit({ method: 'event', params: { type: 'gateway.ready', payload: readyPayload } }),
      );
      return ws;
    },
  });
  await socket.connect();
  return { socket, ws };
}

describe('gateway socket contract', () => {
  it('announces a known client kind and detects the session authority', async () => {
    const { socket, ws } = await connectSocket({
      replay_epoch: 'e1',
      session_authority: true,
      heartbeat: true,
    });
    expect(socket.supportsSessionAuthority()).toBe(true);
    expect(socket.getConnectionSerial()).toBe(1);
    const caps = ws.sentFrames.find((f) => f.method === 'client.capabilities');
    expect(caps?.params).toMatchObject({
      server_requests: true,
      client: { name: 'hermes-eidolon-web', kind: 'webapp' },
    });
    socket.disconnect();

    const legacy = await connectSocket({ replay_epoch: 'e1' });
    expect(legacy.socket.supportsSessionAuthority()).toBe(false);
    legacy.socket.disconnect();
  });

  it('surfaces the refusal reason and data of an RPC error', async () => {
    const { socket, ws } = await connectSocket({ replay_epoch: 'e1', session_authority: true });
    ws.onSend = (frame) => {
      ws.emit({
        jsonrpc: '2.0',
        id: frame.id,
        error: {
          code: 4001,
          message: 'stale_generation',
          data: { reason: 'stale_generation', execution_generation: 9 },
        },
      });
    };
    const err = await socket
      .call('session.interrupt', { session_id: 's', execution_generation: 1 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayRpcError);
    const rpcErr = err as GatewayRpcError;
    expect(rpcErr.reason).toBe('stale_generation');
    expect(rpcErr.data['execution_generation']).toBe(9);
    expect(rpcErr.needsResume).toBe(false);

    ws.onSend = (frame) => {
      ws.emit({ jsonrpc: '2.0', id: frame.id, error: { code: 4003, message: 'permission_denied' } });
    };
    const denied = (await socket.call('prompt.submit', {}).catch((e: unknown) => e)) as GatewayRpcError;
    // Older gateways carry the reason in `message` only.
    expect(denied.reason).toBe('permission_denied');
    expect(denied.needsResume).toBe(true);
    socket.disconnect();
  });

  it('replays with last_sequence and accepts either spelling of the cursor fields', async () => {
    const { socket, ws } = await connectSocket({ replay_epoch: 'e1', session_authority: true });
    ws.onSend = (frame) => {
      ws.emit({
        jsonrpc: '2.0',
        id: frame.id,
        result: { events: [{ type: 'message.delta' }], epoch: 'e1', latest_seq: 12 },
      });
    };
    const replay = await socket.replaySessionEventsSince('sess-1', 10);
    const sent = ws.sentFrames.find((f) => f.method === 'session.events.since');
    expect(sent?.params).toEqual({ session_id: 'sess-1', last_sequence: 10, replay_epoch: 'e1' });
    expect(replay.events).toHaveLength(1);
    expect(replay.lastSequence).toBe(12);
    expect(replay.replayEpoch).toBe('e1');
    socket.disconnect();
  });

  it('tags server requests with the connection that delivered them', async () => {
    const { socket, ws } = await connectSocket({ replay_epoch: 'e1' });
    const seen: number[] = [];
    socket.onServerRequest((req) => seen.push(req.connectionSerial));
    ws.emit({ jsonrpc: '2.0', id: 5, method: 'approval', params: { session_id: 's' } });
    expect(seen).toEqual([socket.getConnectionSerial()]);
    socket.disconnect();
  });
});

describe('server-request replies', () => {
  it('answers with the upstream result models', () => {
    expect(buildStrictServerRequestResponse(1, 'approval', { choice: 'session' }).result).toEqual({
      choice: 'session',
    });
    expect(
      buildStrictServerRequestResponse('r', 'clarify', { answers: { q1: 'yes' }, outcome: 'submitted' })
        .result,
    ).toEqual({ answers: { q1: 'yes' }, outcome: 'submitted' });
    for (const method of ['sudo', 'secret', 'vault.unlock_prompt', 'vault.code']) {
      expect(buildStrictServerRequestResponse(2, method, { value: 'v' }).result).toEqual({ value: 'v' });
    }
  });

  it('refuses the misspelled keys the old client sent', () => {
    expect(() => buildStrictServerRequestResponse(1, 'approval', { decision: 'allow_once' })).toThrow(
      ExtraForbiddenFieldError,
    );
    expect(() => buildStrictServerRequestResponse(1, 'sudo', { password: 'p' })).toThrow(
      ExtraForbiddenFieldError,
    );
    expect(() => buildStrictServerRequestResponse(1, 'vault.unlock_prompt', { passphrase: 'p' })).toThrow(
      ExtraForbiddenFieldError,
    );
  });

  it('only presents request methods it can answer', () => {
    expect(isSupportedServerRequest('approval')).toBe(true);
    expect(isSupportedServerRequest('clarify')).toBe(true);
    expect(isSupportedServerRequest('device.exec')).toBe(false);
    expect(isSupportedServerRequest('tool.approval')).toBe(false);
  });

  it('maps every approval spelling onto the wire enum', () => {
    expect(normalizeApprovalChoice('allow_once')).toBe('once');
    expect(normalizeApprovalChoice('session')).toBe('session');
    expect(normalizeApprovalChoice('allow_always')).toBe('always');
    expect(normalizeApprovalChoice('anything else')).toBe('deny');
  });
});
