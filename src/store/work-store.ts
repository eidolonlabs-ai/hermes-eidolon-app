/**
 * Work hub store: Kanban boards & workflow-enforced tasks, Cron routines
 * (Schedules), and Routine Inbox deliveries.
 */

import { atom } from 'nanostores';
import { hermesDb } from '../lib/db/database';
import type { CronJobRow, InboxItemRow, KanbanTaskRow } from '../lib/db/schema';
import { tenantGuard, type DemoServerId } from '../lib/db/tenant-guard';
import { demoTransport } from '../lib/demo/demo-transport';
import { gatewaySocketPool } from '../lib/network/gateway-socket-pool';
import { hermesRestClient } from '../lib/network/rest-client';
import {
  KanbanWorkflow,
  isJsonObject,
  normalizeKanbanBoardColumns,
  parseTimestampMs,
  readNumber,
  readString,
  resolveCronScheduleLabel,
  type KanbanBoardSummaryDto,
  type KanbanCommentDto,
} from '../lib/protocol/dtos';
import { $companions } from './companions-store';
import { $activeServer, registerTenantLifecycle } from './servers-store';

export const $kanbanBoards = atom<KanbanBoardSummaryDto[]>([]);
export const $selectedBoardSlug = atom<string>('home-ops');
export const $kanbanTasks = atom<KanbanTaskRow[]>([]);
export const $cronJobs = atom<CronJobRow[]>([]);
export const $inboxItems = atom<InboxItemRow[]>([]);

function resetWorkStore(): void {
  $kanbanBoards.set([]);
  $selectedBoardSlug.set('home-ops');
  $kanbanTasks.set([]);
  $cronJobs.set([]);
  $inboxItems.set([]);
}

export async function loadWorkData(): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    const boards = demoTransport.listKanbanBoards(server.id as DemoServerId);
    $kanbanBoards.set(boards);
    const currentSlug = boards.find((b) => b.is_current)?.slug ?? boards[0]?.slug ?? 'default';
    $selectedBoardSlug.set(currentSlug);

    const [tasks, jobs, inbox] = await Promise.all([
      tenantGuard.listRows<'kanbanTasks', KanbanTaskRow>(ctx, 'kanbanTasks'),
      tenantGuard.listRows<'cronJobs', CronJobRow>(ctx, 'cronJobs'),
      tenantGuard.listRows<'inboxItems', InboxItemRow>(ctx, 'inboxItems'),
    ]);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
    $kanbanTasks.set(tasks);
    $cronJobs.set(jobs);
    $inboxItems.set(inbox.toSorted((a, b) => b.deliveredAt - a.deliveredAt));
    return;
  }

  // Hydrate cached rows first
  const [cachedTasks, cachedJobs, cachedInbox] = await Promise.all([
    tenantGuard.listRows<'kanbanTasks', KanbanTaskRow>(ctx, 'kanbanTasks'),
    tenantGuard.listRows<'cronJobs', CronJobRow>(ctx, 'cronJobs'),
    tenantGuard.listRows<'inboxItems', InboxItemRow>(ctx, 'inboxItems'),
  ]);
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
  $kanbanTasks.set(cachedTasks);
  $cronJobs.set(cachedJobs);
  $inboxItems.set(cachedInbox.toSorted((a, b) => b.deliveredAt - a.deliveredAt));

  // Refresh from live REST endpoints
  try {
    const boardsResp = await hermesRestClient.listKanbanBoards(server);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
    $kanbanBoards.set(boardsResp.boards);
    const slug =
      boardsResp.current ??
      boardsResp.boards.find((b) => b.is_current || b.active)?.slug ??
      boardsResp.boards[0]?.slug ??
      'default';
    $selectedBoardSlug.set(slug);

    const boardResp = await hermesRestClient.getKanbanBoard(server, slug);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
    const columns = normalizeKanbanBoardColumns(boardResp);
    const now = Date.now();
    const taskRows: KanbanTaskRow[] = columns.flatMap((col) =>
      col.tasks.map((t) => ({
        serverId: server.id,
        boardSlug: slug,
        taskId: t.id,
        title: t.title ?? 'Untitled card',
        body: t.body,
        status: t.status ?? col.name,
        priority: t.priority !== undefined ? String(t.priority) : undefined,
        assignee: t.assignee,
        tenant: t.tenant,
        latestSummary: t.latest_summary,
        currentRunId: t.current_run_id,
        currentRunStartedAt: parseTimestampMs(t.current_run_started_at),
        commentCount: t.comment_count ?? 0,
        progressDone: t.progress?.done,
        progressTotal: t.progress?.total,
        createdAt: parseTimestampMs(t.created_at),
        completedAt: parseTimestampMs(t.completed_at),
        updatedAt: now,
      })),
    );
    await tenantGuard.bulkPutRows(ctx, 'kanbanTasks', taskRows);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
    $kanbanTasks.set(taskRows);
  } catch {
    // Kanban plugin optional on some servers
  }

  try {
    const jobs = await hermesRestClient.listCronJobs(server);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
    const now = Date.now();
    const jobRows: CronJobRow[] = jobs.map((j) => ({
      serverId: server.id,
      profileName: j.profile ?? 'default',
      jobId: j.id,
      name: j.name ?? j.id,
      prompt: j.prompt ?? '',
      scheduleDisplay: resolveCronScheduleLabel(j),
      scheduleJson: j.schedule ? JSON.stringify(j.schedule) : undefined,
      state: j.state,
      enabled: j.enabled !== false,
      paused: j.paused === true || j.state === 'paused',
      lastStatus: j.last_status,
      lastError: j.last_error,
      lastOutput: j.last_output,
      lastRunAt: parseTimestampMs(j.last_run_at),
      nextRunAt: parseTimestampMs(j.next_run_at),
      updatedAt: now,
    }));
    await tenantGuard.bulkPutRows(ctx, 'cronJobs', jobRows);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
    $cronJobs.set(jobRows);
  } catch {
    // Keep cached cron jobs
  }

  await loadLiveInbox().catch(() => undefined);
}

export async function selectBoard(slug: string): Promise<void> {
  $selectedBoardSlug.set(slug);
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx || server.isDemo) return;

  try {
    const boardResp = await hermesRestClient.getKanbanBoard(server, slug);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
    const columns = normalizeKanbanBoardColumns(boardResp);
    const now = Date.now();
    const taskRows: KanbanTaskRow[] = columns.flatMap((col) =>
      col.tasks.map((t) => ({
        serverId: server.id,
        boardSlug: slug,
        taskId: t.id,
        title: t.title ?? 'Untitled card',
        body: t.body,
        status: t.status ?? col.name,
        priority: t.priority !== undefined ? String(t.priority) : undefined,
        assignee: t.assignee,
        latestSummary: t.latest_summary,
        currentRunId: t.current_run_id,
        currentRunStartedAt: parseTimestampMs(t.current_run_started_at),
        commentCount: t.comment_count ?? 0,
        updatedAt: now,
      })),
    );
    await tenantGuard.bulkPutRows(ctx, 'kanbanTasks', taskRows);
    const allTasks = await tenantGuard.listRows<'kanbanTasks', KanbanTaskRow>(ctx, 'kanbanTasks');
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
    $kanbanTasks.set(allTasks);
  } catch {
    // Keep cached
  }
}

export async function createKanbanTask(payload: {
  readonly title: string;
  readonly body?: string;
  readonly status?: string;
  readonly assignee?: string;
  readonly boardSlug?: string;
}): Promise<KanbanTaskRow | null> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return null;
  const boardSlug = payload.boardSlug ?? $selectedBoardSlug.get();

  if (server.isDemo) {
    const created = await demoTransport.createKanbanTask(ctx, boardSlug, payload);
    const all = await tenantGuard.listRows<'kanbanTasks', KanbanTaskRow>(ctx, 'kanbanTasks');
    $kanbanTasks.set(all);
    return created;
  }

  const dto = await hermesRestClient.createKanbanTask(server, {
    title: payload.title,
    body: payload.body,
    triage: payload.status === 'triage',
    assignee: payload.assignee,
    boardSlug,
  });

  // Create has no status: any column other than ready/triage is a follow-up move.
  if (dto && payload.status && payload.status !== 'ready' && payload.status !== 'triage') {
    await hermesRestClient.updateKanbanTask(
      server,
      String(dto.id),
      { status: payload.status },
      boardSlug,
    );
  }

  await selectBoard(boardSlug);
  if (!dto) return null;
  return $kanbanTasks.get().find((t) => String(t.taskId) === String(dto.id)) ?? null;
}

export async function moveKanbanTask(
  taskId: string,
  targetStatus: string,
  boardSlug: string = $selectedBoardSlug.get(),
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.moveKanbanTask(
      ctx,
      boardSlug,
      taskId,
      targetStatus,
      KanbanWorkflow.fallbackColumns,
    );
    const all = await tenantGuard.listRows<'kanbanTasks', KanbanTaskRow>(ctx, 'kanbanTasks');
    $kanbanTasks.set(all);
    return;
  }

  await hermesRestClient.updateKanbanTask(server, taskId, { status: targetStatus }, boardSlug);
  const existing = await hermesDb.kanbanTasks.get([server.id, boardSlug, taskId]);
  if (existing) {
    await tenantGuard.putRow(ctx, 'kanbanTasks', {
      ...existing,
      status: targetStatus,
      updatedAt: Date.now(),
    });
    const all = await tenantGuard.listRows<'kanbanTasks', KanbanTaskRow>(ctx, 'kanbanTasks');
    $kanbanTasks.set(all);
  }
}

export async function reassignKanbanTask(
  taskId: string,
  assignee: string,
  boardSlug: string = $selectedBoardSlug.get(),
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.reassignKanbanTask(ctx, boardSlug, taskId, assignee);
  } else {
    await hermesRestClient.updateKanbanTask(server, taskId, { assignee }, boardSlug);
    const existing = await hermesDb.kanbanTasks.get([server.id, boardSlug, taskId]);
    if (existing) {
      await tenantGuard.putRow(ctx, 'kanbanTasks', {
        ...existing,
        assignee,
        updatedAt: Date.now(),
      });
    }
  }
  const all = await tenantGuard.listRows<'kanbanTasks', KanbanTaskRow>(ctx, 'kanbanTasks');
  $kanbanTasks.set(all);
}

export async function addKanbanComment(
  taskId: string,
  body: string,
  boardSlug: string = $selectedBoardSlug.get(),
): Promise<KanbanCommentDto | null> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx || !body.trim()) return null;

  if (server.isDemo) {
    const comment = await demoTransport.addKanbanComment(ctx, boardSlug, taskId, body);
    const all = await tenantGuard.listRows<'kanbanTasks', KanbanTaskRow>(ctx, 'kanbanTasks');
    $kanbanTasks.set(all);
    return comment;
  }

  // The route answers `{ ok: true }`; the refreshed board carries the comment.
  await hermesRestClient.createKanbanComment(server, taskId, body, boardSlug);
  await selectBoard(boardSlug);
  return null;
}

export async function stopKanbanRun(
  taskId: string,
  boardSlug: string = $selectedBoardSlug.get(),
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.stopKanbanTaskRun(ctx, boardSlug, taskId);
  } else {
    const task = $kanbanTasks
      .get()
      .find((t) => String(t.taskId) === String(taskId) && t.boardSlug === boardSlug);
    if (task?.currentRunId === undefined || task.currentRunId === null) {
      throw new Error('This card has no running worker to stop.');
    }
    await hermesRestClient.terminateKanbanRun(server, task.currentRunId, boardSlug);
    await selectBoard(boardSlug);
    return;
  }
  const all = await tenantGuard.listRows<'kanbanTasks', KanbanTaskRow>(ctx, 'kanbanTasks');
  $kanbanTasks.set(all);
}

// --- Cron Routines & Inbox ---

function localTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

function readScheduleExpr(scheduleJson: string | undefined): string | undefined {
  if (!scheduleJson) return undefined;
  try {
    const parsed: unknown = JSON.parse(scheduleJson);
    if (typeof parsed === 'string') return parsed.trim() || undefined;
    if (isJsonObject(parsed)) return readString(parsed['expr']);
  } catch {
    // Not JSON: treat the raw text as the expression
    return scheduleJson.trim() || undefined;
  }
  return undefined;
}

/**
 * Routine deliveries (`inbox.list`), one call per companion on that profile's
 * socket. Optional on older gateways, so every failure keeps the cached rows.
 */
async function loadLiveInbox(): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || server.isDemo || !ctx) return;

  const profiles = $companions.get().map((c) => c.profileName);
  if (profiles.length === 0) return;
  const pages = await Promise.all(
    profiles.map(async (profileName): Promise<InboxItemRow[] | null> => {
      try {
        const socket = await gatewaySocketPool.ensureSocket(server, profileName);
        const raw = await socket.call('inbox.list', { limit: 200 });
        const items = isJsonObject(raw) && Array.isArray(raw['items']) ? raw['items'] : [];
        const rows: InboxItemRow[] = [];
        for (const item of items) {
          if (!isJsonObject(item)) continue;
          const sessionId = readString(item['session_id']);
          if (!sessionId) continue;
          rows.push({
            serverId: server.id,
            profileName,
            itemId: sessionId,
            sessionId,
            jobId: readString(item['job_id']) ?? '',
            jobName: readString(item['job_name']) ?? 'Routine',
            preview: readString(item['preview']) ?? '',
            unread: item['unread'] === true,
            running: item['running'] === true,
            deliveredAt: parseTimestampMs(readNumber(item['delivered_at'])) ?? Date.now(),
          });
        }
        return rows;
      } catch {
        return null;
      }
    }),
  );
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
  // A profile whose call failed keeps its cached rows.
  const failed = new Set(profiles.filter((_, idx) => pages[idx] === null));
  const kept = $inboxItems.get().filter((row) => failed.has(row.profileName));
  const fresh = pages.flatMap((page) => page ?? []);
  if (failed.size === profiles.length) return;

  await tenantGuard.withTenantWrite(ctx, 'inboxItems', async () => {
    const stale = $inboxItems
      .get()
      .filter((row) => !failed.has(row.profileName))
      .map((row) => [row.serverId, row.profileName, row.itemId] as [string, string, string]);
    await hermesDb.inboxItems.bulkDelete(stale);
  });
  await tenantGuard.bulkPutRows(ctx, 'inboxItems', fresh);
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
  $inboxItems.set([...kept, ...fresh].toSorted((a, b) => b.deliveredAt - a.deliveredAt));
}

export async function createCronJob(payload: {
  readonly profileName: string;
  readonly name: string;
  readonly prompt: string;
  readonly scheduleDisplay: string;
  readonly scheduleExpr: string;
}): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.createCronJob(ctx, payload);
  } else {
    await hermesRestClient.createCronJob(server, {
      name: payload.name,
      prompt: payload.prompt,
      // The server parses a schedule *string*; the label is derived there.
      schedule: payload.scheduleExpr,
      timezone: localTimeZone(),
      profile: payload.profileName,
    });
  }
  await loadWorkData();
}

export async function updateCronJob(
  jobId: string,
  profileName: string,
  patch: Partial<Pick<CronJobRow, 'name' | 'prompt' | 'scheduleDisplay' | 'scheduleJson'>>,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (!server.isDemo) {
    // Local row fields are not wire fields: send the server's own keys.
    const expr = readScheduleExpr(patch.scheduleJson);
    await hermesRestClient.updateCronJob(
      server,
      jobId,
      {
        name: patch.name,
        prompt: patch.prompt,
        ...(expr ? { schedule: expr, timezone: localTimeZone() } : {}),
      },
      profileName,
    );
  }

  const existing = await hermesDb.cronJobs.get([server.id, profileName, jobId]);
  if (existing) {
    await tenantGuard.putRow(ctx, 'cronJobs', {
      ...existing,
      ...patch,
      updatedAt: Date.now(),
    });
  }
  const jobs = await tenantGuard.listRows<'cronJobs', CronJobRow>(ctx, 'cronJobs');
  $cronJobs.set(jobs);
}

export async function deleteCronJob(jobId: string, profileName = 'default'): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.deleteCronJob(ctx, profileName, jobId);
  } else {
    await hermesRestClient.deleteCronJob(server, jobId, profileName);
    await tenantGuard.withTenantWrite(ctx, 'cronJobs', async () => {
      await hermesDb.cronJobs.delete([server.id, profileName, jobId]);
    });
  }
  const jobs = await tenantGuard.listRows<'cronJobs', CronJobRow>(ctx, 'cronJobs');
  $cronJobs.set(jobs);
}

export async function triggerCronJob(jobId: string, profileName = 'default'): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.runCronJobNow(ctx, profileName, jobId);
    const [jobs, inbox] = await Promise.all([
      tenantGuard.listRows<'cronJobs', CronJobRow>(ctx, 'cronJobs'),
      tenantGuard.listRows<'inboxItems', InboxItemRow>(ctx, 'inboxItems'),
    ]);
    $cronJobs.set(jobs);
    $inboxItems.set(inbox.toSorted((a, b) => b.deliveredAt - a.deliveredAt));
    return;
  }

  await hermesRestClient.runCronJobNow(server, jobId, profileName);
  await loadWorkData();
}

export async function toggleCronJobPaused(
  jobId: string,
  paused: boolean,
  profileName = 'default',
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.setCronJobPaused(ctx, profileName, jobId, paused);
  } else {
    await hermesRestClient.setCronJobPaused(server, jobId, paused, profileName);
    const existing = await hermesDb.cronJobs.get([server.id, profileName, jobId]);
    if (existing) {
      await tenantGuard.putRow(ctx, 'cronJobs', {
        ...existing,
        paused,
        state: paused ? 'paused' : 'active',
        updatedAt: Date.now(),
      });
    }
  }
  const jobs = await tenantGuard.listRows<'cronJobs', CronJobRow>(ctx, 'cronJobs');
  $cronJobs.set(jobs);
}

export async function markInboxRead(itemId: string, profileName?: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  const target = $inboxItems
    .get()
    .find((i) => i.itemId === itemId && (!profileName || i.profileName === profileName));
  if (!target) return;

  if (!server.isDemo && target.unread) {
    // `InboxReadParams` is `{ session_id, read }` (+ profile).
    void gatewaySocketPool
      .ensureSocket(server, target.profileName)
      .then((socket) => socket.call('inbox.read', { session_id: target.sessionId, read: true }))
      .catch(() => undefined);
  }

  await tenantGuard.putRow(ctx, 'inboxItems', { ...target, unread: false });
  const inbox = await tenantGuard.listRows<'inboxItems', InboxItemRow>(ctx, 'inboxItems');
  $inboxItems.set(inbox.toSorted((a, b) => b.deliveredAt - a.deliveredAt));
}

export async function markAllInboxRead(): Promise<void> {
  const ctx = tenantGuard.getCurrentContext();
  if (!ctx) return;

  const unread = $inboxItems.get().filter((i) => i.unread);
  if (unread.length === 0) return;

  const server = $activeServer.get();
  if (server && !server.isDemo) {
    for (const item of unread) {
      void gatewaySocketPool
        .ensureSocket(server, item.profileName)
        .then((socket) => socket.call('inbox.read', { session_id: item.sessionId, read: true }))
        .catch(() => undefined);
    }
  }

  await tenantGuard.bulkPutRows(
    ctx,
    'inboxItems',
    unread.map((i) => ({ ...i, unread: false })),
  );
  const inbox = await tenantGuard.listRows<'inboxItems', InboxItemRow>(ctx, 'inboxItems');
  $inboxItems.set(inbox.toSorted((a, b) => b.deliveredAt - a.deliveredAt));
}

registerTenantLifecycle({
  hydrate: async () => {
    await loadWorkData();
  },
  reset: resetWorkStore,
});
