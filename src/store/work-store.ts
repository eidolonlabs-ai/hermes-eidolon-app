/**
 * Work hub store: Kanban boards & workflow-enforced tasks, Cron routines
 * (Schedules), and Routine Inbox deliveries.
 */

import { atom } from 'nanostores';
import { hermesDb } from '../lib/db/database';
import type { CronJobRow, InboxItemRow, KanbanTaskRow } from '../lib/db/schema';
import { tenantGuard, type DemoServerId } from '../lib/db/tenant-guard';
import { demoTransport } from '../lib/demo/demo-transport';
import { hermesRestClient } from '../lib/network/rest-client';
import {
  KanbanWorkflow,
  normalizeKanbanBoardColumns,
  parseTimestampMs,
  resolveCronScheduleLabel,
  type KanbanBoardSummaryDto,
  type KanbanCommentDto,
} from '../lib/protocol/dtos';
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

  if (payload.status && payload.status !== 'ready' && payload.status !== 'triage') {
    await hermesRestClient.updateKanbanTask(server, dto.id, { status: payload.status }, boardSlug);
  }

  await selectBoard(boardSlug);
  return $kanbanTasks.get().find((t) => t.taskId === dto.id) ?? null;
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

  const comment = await hermesRestClient.createKanbanComment(server, taskId, body, boardSlug);
  await selectBoard(boardSlug);
  return comment;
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
    await hermesRestClient.stopKanbanTaskRun(server, taskId, boardSlug);
  }
  const all = await tenantGuard.listRows<'kanbanTasks', KanbanTaskRow>(ctx, 'kanbanTasks');
  $kanbanTasks.set(all);
}

// --- Cron Routines & Inbox ---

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
      schedule: { kind: 'cron', expr: payload.scheduleExpr, display: payload.scheduleDisplay },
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
    await hermesRestClient.updateCronJob(server, jobId, patch, profileName);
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

  await tenantGuard.putRow(ctx, 'inboxItems', { ...target, unread: false });
  const inbox = await tenantGuard.listRows<'inboxItems', InboxItemRow>(ctx, 'inboxItems');
  $inboxItems.set(inbox.toSorted((a, b) => b.deliveredAt - a.deliveredAt));
}

export async function markAllInboxRead(): Promise<void> {
  const ctx = tenantGuard.getCurrentContext();
  if (!ctx) return;

  const unread = $inboxItems.get().filter((i) => i.unread);
  if (unread.length === 0) return;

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
