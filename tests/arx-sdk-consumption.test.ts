import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DefaultArxAuthProvider,
  HermesRestClient,
  PINNED_HERMES_TAG,
  WebCredentialVault,
  checkHermesVersionCompatibility,
  getCustomAuthProvider,
  registerCustomAuthProvider,
  resolveBlueprintBoardMap,
} from '@arx/core';
import {
  RelayTargetRegistry,
  attachRelayToServer,
  createRelayMiddleware,
  toRelayTargetSummary,
  validateTargetUrl,
} from '@arx/relay';
import { ARX_THEME_PACKS } from '@arx/ui';

describe('Arx Platform SDK Downstream Consumption (@arx/* v0.2.0)', () => {
  afterEach(() => {
    registerCustomAuthProvider(null);
  });

  it('consumes @arx/core v1.0.6 wire contract compatibility and blueprint resolver', () => {
    expect(PINNED_HERMES_TAG).toBe('v1.0.6');
    expect(checkHermesVersionCompatibility('1.0.6').compatible).toBe(true);
    expect(checkHermesVersionCompatibility('1.0.4').compatible).toBe(false);
    expect(typeof resolveBlueprintBoardMap).toBe('function');
  });

  it('consumes @arx/ui theme packs and @arx/relay target validator', () => {
    expect(ARX_THEME_PACKS['muse-warm']).toBeDefined();
    expect(ARX_THEME_PACKS['arx-industrial']).toBeDefined();
    expect(typeof createRelayMiddleware).toBe('function');
    expect(typeof attachRelayToServer).toBe('function');
    expect(() => validateTargetUrl('http://169.254.169.254/latest/meta-data')).toThrow();
  });

  it('supports Tier-1 ArxAuthProvider header/ticket hooks and redacts @arx/relay TLS target metadata', async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const vault = new WebCredentialVault(`ks_sdk_${suffix}`, `vt_sdk_${suffix}`);
    expect(new DefaultArxAuthProvider(vault)).toBeDefined();

    registerCustomAuthProvider({
      resolveHeaders: () => ({
        Authorization: 'Bearer eidolon-byo-jwt',
        'X-Custom-Edge': 'edge-1',
      }),
      mintSocketTicket: async (serverId) => `ticket-${serverId}`,
    });
    expect(getCustomAuthProvider()).not.toBeNull();

    let capturedAuth: string | undefined;
    const mockFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedAuth = headers['Authorization'];
      return new Response(JSON.stringify({ ok: true, version: '1.0.6' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const client = new HermesRestClient({ fetchImpl: mockFetch, vault });
    await client.fetchAuthenticatedStatus({
      id: 'srv-eidolon',
      baseUrl: 'https://hermes.example.com',
    });
    expect(capturedAuth).toBe('Bearer eidolon-byo-jwt');
    expect(
      await client.mintSocketTicket({
        id: 'srv-eidolon',
        baseUrl: 'https://hermes.example.com',
      }),
    ).toBe('ticket-srv-eidolon');

    // Verify RelayTargetRegistry TLS summary redaction
    const registry = new RelayTargetRegistry();
    const registered = registry.register({
      serverId: 'srv-tls-meta',
      baseUrl: 'https://hermes.example.com',
      customHeaders: { 'CF-Access-Client-Secret': 'never-echo-me' },
      tls: {
        pfxBase64: Buffer.from('pkcs12-fixture').toString('base64'),
        passphrase: 'secret-pfx-passphrase',
        caPem: '-----BEGIN CERTIFICATE-----\nTESTCA\n-----END CERTIFICATE-----',
      },
    });
    const summary = toRelayTargetSummary(registered);
    expect(summary).toEqual({
      serverId: 'srv-tls-meta',
      baseUrl: 'https://hermes.example.com',
      hasClientCert: true,
      hasCustomCa: true,
    });
    expect(JSON.stringify(summary)).not.toContain('secret-pfx-passphrase');
    expect(JSON.stringify(summary)).not.toContain('never-echo-me');
    expect(JSON.stringify(summary)).not.toContain('BEGIN CERTIFICATE');
    registry.delete('srv-tls-meta');
  });
});
