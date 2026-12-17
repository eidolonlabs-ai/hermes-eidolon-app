import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HermesDatabase } from '../src/lib/db/database';
import type { CompanionRow } from '../src/lib/db/schema';
import {
  DEMO_SERVER_IDS,
  StaleWorkspaceGenerationError,
  TenantGuard,
} from '../src/lib/db/tenant-guard';
import { WebCredentialVault } from '../src/lib/security/credential-vault';
import { DEMO_SERVER_PRESETS } from '../src/lib/demo/demo-catalog';
import { resetDemoServer, seedDemoWorld } from '../src/lib/demo/demo-seeder';
import { DemoTransport } from '../src/lib/demo/demo-transport';

describe('4 Built-In Interactive Offline Demo Worlds', () => {
  let db: HermesDatabase;
  let vault: WebCredentialVault;
  let guard: TenantGuard;
  let transport: DemoTransport;

  beforeEach(() => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    db = new HermesDatabase(`test_demo_db_${suffix}`);
    vault = new WebCredentialVault(`test_demo_ks_${suffix}`, `test_demo_vt_${suffix}`);
    guard = new TenantGuard(db, vault);
    transport = new DemoTransport({ db, guard, wordDelayMs: 0 });
  });

  afterEach(async () => {
    await db.delete();
  });

  it('seeds all 4 demo worlds cleanly under TenantGuard with 4 companions, 2 rooms, and 8 Kanban tasks each', async () => {
    expect(DEMO_SERVER_PRESETS).toHaveLength(4);

    for (const presetId of DEMO_SERVER_IDS) {
      const { server, context, preset } = await seedDemoWorld(presetId, { db, guard });
      expect(server.id).toBe(presetId);
      expect(server.isDemo).toBe(true);
      expect(context.serverId).toBe(presetId);

      const companions = await guard.listRows(context, 'companions');
      expect(companions).toHaveLength(4);

      const conversations = await guard.listRows(context, 'conversations');
      // 4 direct main chats + 2 group rooms
      expect(conversations).toHaveLength(6);

      const decisions = await guard.listRows(context, 'pendingDecisions');
      expect(decisions).toHaveLength(1);

      const tasks = await guard.listRows(context, 'kanbanTasks');
      expect(tasks).toHaveLength(8);

      const jobs = await guard.listRows(context, 'cronJobs');
      expect(jobs.length).toBe(preset.routines.length);

      const usage = transport.getUsageAnalytics(presetId, 90);
      expect(usage.daily).toHaveLength(90);
      expect(usage.totals.total_sessions).toBeGreaterThan(0);
    }
  });

  it('enforces strict tenant isolation when switching between demo worlds', async () => {
    const { context: homeCtx } = await seedDemoWorld('demo', { db, guard });
    const { context: stratCtx } = await seedDemoWorld('demo-strategy', { db, guard });

    expect(stratCtx.generation).toBeGreaterThan(homeCtx.generation);

    // Stale context from Home Ops cannot read or write after switching to Strategy & Science
    await expect(
      transport.streamDirectMessage(homeCtx, 'default', 'demo-hermes-main', 'hello?'),
    ).rejects.toThrow(StaleWorkspaceGenerationError);

    // Active Strategy & Science context only sees Sophia/Elena/Samantha/Rachel
    const stratCompanions = await guard.listRows<'companions', CompanionRow>(stratCtx, 'companions');
    const names = stratCompanions.map((c) => c.displayName);
    expect(names).toContain('Sophia');
    expect(names).not.toContain('Hermes');
  });

  it('streams persona replies, resolves approvals, runs room turns, moves Kanban cards, executes routines, and resets cleanly', async () => {
    const { context, preset } = await seedDemoWorld('demo', { db, guard });

    // 1. Streaming direct message with tool calls + memory update
    let deltaCount = 0;
    let toolStarted = false;
    let memoryUpdated = false;
    const reply = await transport.streamDirectMessage(
      context,
      'default',
      preset.defaultMainSessionKey,
      'Check solar reserve and ZFS snapshot plan',
      {
        onDelta: () => {
          deltaCount += 1;
        },
        onToolStart: () => {
          toolStarted = true;
        },
        onMemoryUpdated: () => {
          memoryUpdated = true;
        },
      },
    );
    expect(deltaCount).toBeGreaterThan(3);
    expect(toolStarted).toBe(true);
    expect(memoryUpdated).toBe(true);
    expect(reply.content.length).toBeGreaterThan(20);

    // 2. Resolve pending approval
    await transport.resolvePendingDecision(
      context,
      preset.pendingApproval.requestId,
      'allow_once',
    );
    expect(await guard.listRows(context, 'pendingDecisions')).toHaveLength(0);

    // 3. Multi-agent room creation, rename, member edit, messaging, and disband
    const room = await transport.createRoom(context, 'Test Salon', ['default', 'atlas', 'lyra']);
    await transport.renameRoom(context, room.sessionKey, 'Renamed Salon');
    const roomReplies = await transport.sendRoomMessage(
      context,
      room.sessionKey,
      'What should we prioritize this weekend?',
    );
    expect(roomReplies.length).toBeGreaterThanOrEqual(2);
    await transport.updateRoomMembers(context, room.sessionKey, ['default', 'helios']);
    await transport.disbandRoom(context, room.sessionKey);

    // 4. Kanban create, move (workflow enforced), comment, and stop active run
    const newTask = await transport.createKanbanTask(context, 'home-ops', {
      title: 'Verify UPS battery test',
      status: 'ready',
      assignee: 'atlas',
    });
    const moved = await transport.moveKanbanTask(context, 'home-ops', newTask.taskId, 'done');
    expect(moved.status).toBe('done');
    await expect(
      transport.moveKanbanTask(context, 'home-ops', newTask.taskId, 'running'),
    ).rejects.toThrow(/cannot move task/i);
    await transport.addKanbanComment(context, 'home-ops', newTask.taskId, 'Looks solid');
    expect(transport.getKanbanComments('demo', 'home-ops', newTask.taskId)).toHaveLength(1);

    // 5. Cron Run Now delivers an unread inbox item
    const inboxDelivery = await transport.runCronJobNow(
      context,
      'default',
      'cron-morning-briefing',
    );
    expect(inboxDelivery.unread).toBe(true);

    // 6. Bundled markdown doc + Soul edit
    const doc = await transport.readDemoDocument(context, '/demo/files/homelab-audit.md');
    expect(doc).toContain('Olympus Homelab Audit');
    await transport.updateSoulMarkdown(context, 'default', '# Custom Soul');
    expect(await transport.getSoulMarkdown(context, 'default')).toBe('# Custom Soul');

    // 7. Reset Demo Server restores factory state
    const resetResult = await resetDemoServer('demo', { db, guard });
    expect(await guard.listRows(resetResult.context, 'pendingDecisions')).toHaveLength(1);
    expect(await guard.listRows(resetResult.context, 'kanbanTasks')).toHaveLength(8);
    expect(await transport.getSoulMarkdown(resetResult.context, 'default')).toContain(
      'Personal Chief of Staff',
    );
  });
});
