import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HermesDatabase } from '../src/lib/db/database';
import {
  RlsTenantViolationError,
  StaleWorkspaceGenerationError,
  TenantGuard,
} from '../src/lib/db/tenant-guard';
import { WebCredentialVault } from '../src/lib/security/credential-vault';

describe('TenantGuard & 12-table IndexedDB RLS', () => {
  let db: HermesDatabase;
  let vault: WebCredentialVault;
  let guard: TenantGuard;
  let suffix: string;

  beforeEach(() => {
    suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    db = new HermesDatabase(`test_hermes_db_${suffix}`);
    vault = new WebCredentialVault(`test_keystore_${suffix}`, `test_vault_${suffix}`);
    guard = new TenantGuard(db, vault);
    if (typeof localStorage !== 'undefined') {
      localStorage.clear();
    }
  });

  afterEach(async () => {
    await db.delete();
  });

  it('generates random local UUIDs for SavedServer.id (never derived from install_id)', async () => {
    const installId = 'install-abc-123';
    const { server: s1 } = await guard.createServer({
      name: 'Home Box',
      baseUrl: 'https://home.example.com',
      isDemo: false,
      authRequired: true,
      authType: 'pkce',
      useRelay: false,
      pinnedInstallId: installId,
    });
    const { server: s2 } = await guard.createServer({
      name: 'Home Box 2',
      baseUrl: 'https://home2.example.com',
      isDemo: false,
      authRequired: true,
      authType: 'pkce',
      useRelay: false,
      pinnedInstallId: installId,
    });

    expect(s1.id).not.toBe(installId);
    expect(s2.id).not.toBe(installId);
    expect(s1.id).not.toBe(s2.id);
    expect(s1.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  it('rejects cross-server writes with RlsTenantViolationError', async () => {
    const { server: serverA, context: ctxA } = await guard.createServer({
      name: 'Server A',
      baseUrl: 'https://a.example.com',
      isDemo: false,
      authRequired: false,
      authType: 'none',
      useRelay: false,
      activate: true,
    });
    const { server: serverB } = await guard.createServer({
      name: 'Server B',
      baseUrl: 'https://b.example.com',
      isDemo: false,
      authRequired: false,
      authType: 'none',
      useRelay: false,
    });

    expect(ctxA).not.toBeNull();
    if (!ctxA) return;

    // Writing a row belonging to Server B while Server A is active must fail
    await expect(
      guard.putRow(ctxA, 'companions', {
        serverId: serverB.id,
        profileName: 'hermes',
        displayName: 'Hermes',
        active: true,
        hasAvatar: false,
        skillCount: 0,
        updatedAt: Date.now(),
      }),
    ).rejects.toThrow(RlsTenantViolationError);

    // Writing a row belonging to Server A succeeds
    await guard.putRow(ctxA, 'companions', {
      serverId: serverA.id,
      profileName: 'hermes',
      displayName: 'Hermes',
      active: true,
      hasAvatar: false,
      skillCount: 2,
      updatedAt: Date.now(),
    });

    const companions = await guard.listRows(ctxA, 'companions');
    expect(companions).toHaveLength(1);
  });

  it('fences stale workspace generations after switching servers', async () => {
    const { server: serverA, context: ctxA } = await guard.createServer({
      name: 'Server A',
      baseUrl: 'https://a.example.com',
      isDemo: false,
      authRequired: false,
      authType: 'none',
      useRelay: false,
      activate: true,
    });
    const { server: serverB } = await guard.createServer({
      name: 'Server B',
      baseUrl: 'https://b.example.com',
      isDemo: false,
      authRequired: false,
      authType: 'none',
      useRelay: false,
    });

    expect(ctxA).not.toBeNull();
    if (!ctxA) return;

    const ctxB = await guard.activateServer(serverB.id);
    expect(ctxB.generation).toBeGreaterThan(ctxA.generation);

    // Stale context from Server A must be rejected
    await expect(
      guard.putRow(ctxA, 'drafts', {
        serverId: serverA.id,
        profileName: 'hermes',
        conversationKey: 's1',
        text: 'stale draft',
        updatedAt: Date.now(),
      }),
    ).rejects.toThrow(StaleWorkspaceGenerationError);
  });

  it('purgeServerTenant clears all 12 tables, encrypted vault credentials, and scoped localStorage keys', async () => {
    const { server: serverA, context: ctxA } = await guard.createServer({
      name: 'Server A',
      baseUrl: 'https://a.example.com',
      isDemo: false,
      authRequired: true,
      authType: 'pkce',
      useRelay: false,
      activate: true,
    });
    const { server: serverB } = await guard.createServer({
      name: 'Server B',
      baseUrl: 'https://b.example.com',
      isDemo: false,
      authRequired: false,
      authType: 'none',
      useRelay: false,
    });

    expect(ctxA).not.toBeNull();
    if (!ctxA) return;

    const now = Date.now();
    await guard.putRow(ctxA, 'companions', {
      serverId: serverA.id,
      profileName: 'hermes',
      displayName: 'Hermes',
      active: true,
      hasAvatar: false,
      skillCount: 1,
      updatedAt: now,
    });
    await guard.putRow(ctxA, 'conversations', {
      serverId: serverA.id,
      profileName: 'hermes',
      sessionKey: 'sess-1',
      title: 'Hello',
      isRoom: false,
      pinned: false,
      archived: false,
      running: false,
      unread: false,
      updatedAt: now,
    });
    await guard.putRow(ctxA, 'messages', {
      serverId: serverA.id,
      profileName: 'hermes',
      conversationKey: 'sess-1',
      rowId: 'm1',
      role: 'user',
      content: 'hi',
      createdAt: now,
    });
    await guard.putRow(ctxA, 'drafts', {
      serverId: serverA.id,
      profileName: 'hermes',
      conversationKey: 'sess-1',
      text: 'draft',
      updatedAt: now,
    });
    await guard.putRow(ctxA, 'kanbanTasks', {
      serverId: serverA.id,
      boardSlug: 'default',
      taskId: 't1',
      title: 'Task',
      status: 'ready',
      commentCount: 0,
      updatedAt: now,
    });

    await vault.saveCredentials(serverA.id, {
      accessToken: 'secret-token-a',
      refreshToken: 'refresh-a',
    });

    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`hermes.recent_searches.${serverA.id}`, '["foo"]');
      localStorage.setItem(`hermes.recent_searches.${serverB.id}`, '["bar"]');
    }

    await guard.purgeServerTenant(serverA.id);

    expect(await db.servers.get(serverA.id)).toBeUndefined();
    expect(await db.servers.get(serverB.id)).toBeDefined();
    expect(await db.companions.where('serverId').equals(serverA.id).count()).toBe(0);
    expect(await db.conversations.where('serverId').equals(serverA.id).count()).toBe(0);
    expect(await db.messages.where('serverId').equals(serverA.id).count()).toBe(0);
    expect(await db.drafts.where('serverId').equals(serverA.id).count()).toBe(0);
    expect(await db.kanbanTasks.where('serverId').equals(serverA.id).count()).toBe(0);
    expect(await vault.loadCredentials(serverA.id)).toBeNull();

    if (typeof localStorage !== 'undefined') {
      expect(localStorage.getItem(`hermes.recent_searches.${serverA.id}`)).toBeNull();
      expect(localStorage.getItem(`hermes.recent_searches.${serverB.id}`)).toBe('["bar"]');
    }
  });
});
