/**
 * Interactive offline Demo Transport for Eidolon for Hermes.
 * Intercepts chat streaming, pending approvals, multi-agent rooms, Kanban
 * boards, Cron routines, Mind/Soul/Skills/Curator, Usage analytics, and
 * Connected Apps / MCP when `activeServer.isDemo === true`.
 */

import { hermesDb, type HermesDatabase } from '../db/database';
import {
  tenantGuard,
  type DemoServerId,
  type ScopedTenantContext,
  type TenantGuard,
} from '../db/tenant-guard';
import type {
  ConversationRow,
  CronJobRow,
  InboxItemRow,
  KanbanTaskRow,
  LearningNodeRow,
  MessageRow,
} from '../db/schema';
import {
  KanbanWorkflow,
  type ConnectedAppsState,
  type CuratorStatusDto,
  type KanbanBoardSummaryDto,
  type KanbanCommentDto,
  type McpServerDto,
  type McpTestResult,
  type RoomMemberDto,
  type UsageAnalyticsResponse,
} from '../protocol/dtos';
import { buildDemoUsageAnalytics, getDemoPreset, type DemoCompanionSpec } from './demo-catalog';

export interface DemoStreamCallbacks {
  readonly onDelta?: (delta: string, accumulated: string) => void;
  readonly onToolStart?: (toolName: string, context: string) => void;
  readonly onToolComplete?: (toolName: string, resultText: string) => void;
  readonly onMemoryUpdated?: (summary: string) => void;
  readonly onComplete?: (message: MessageRow) => void;
}

export interface DemoTransportOptions {
  readonly db?: HermesDatabase;
  readonly guard?: TenantGuard;
  readonly wordDelayMs?: number;
}

function buildPersonaReply(companion: DemoCompanionSpec, userPrompt: string): string {
  const promptLower = userPrompt.toLowerCase();
  const topicSnippet = userPrompt.trim().slice(0, 90);

  switch (companion.personaSlug) {
    case 'hermes':
      return `Got it — here is the crisp read on "${topicSnippet}":\n\n1. **Immediate move:** Keep the scope reversible and verify state before touching production.\n2. **Delegation:** Atlas can validate the config delta while Lyra trims the notes.\n\nI updated your operational notes so this carries into tomorrow's 07:00 briefing.`;
    case 'atlas':
      return `Checked \`olympus\` telemetry and config pins for "${topicSnippet}".\n\n- **Latency / Overhead:** Negligible (< 4 ms local SQLite WAL).\n- **Rollback:** One-command generation switch verified before 19:00 movie night.\n\nReady to execute whenever you approve the change.`;
    case 'lyra':
      return `Here is the sharper angle on "${topicSnippet}": lead with a concrete sensory image rather than an abstract claim.\n\nIf you trim the opening by a third, the core argument lands twice as cleanly.`;
    case 'helios':
      return `Love the momentum on "${topicSnippet}". Keep the pacing sustainable—give yourself 20 minutes of dawn breathing room before the rush, and keep the transition simple.`;
    case 'sophia':
      return `Looking at "${topicSnippet}" through a RevOps lens: tighten the 14-day proof-of-value hook first, then measure partner-led demo conversion before expanding headcount.`;
    case 'elena':
      return `¡Qué buena pregunta! Thinking about "${topicSnippet}" the way we read coastal resilience: watch the baseline signal first, protect the symbiotic feedback loops, and measure across full cycles.`;
    case 'samantha':
      return `What strikes me about "${topicSnippet}" is the quiet assumption underneath it. What if we didn't rush to optimize it, and instead asked what actually feels alive in it?`;
    case 'rachel':
      return `Oh, there's a spark hiding right inside "${topicSnippet}"! Imagine opening with one unforgettable visual metaphor and letting the rest unfold from that single image.`;
    case 'dotty':
      return `Pull up a stool, sugar. On "${topicSnippet}", take a breath first—pour yourself a Starlight Tonic, keep the signal warm, and don't let the noise upstairs rush your hand.`;
    case 'becky':
      return `okay wait "${topicSnippet}" is literally track 5 energy ✨ marshmellow just blinked twice which means we're committing to the dramatic bridge immediately.`;
    case 'debby':
      return `This is such a luminous spark! "${topicSnippet}" already has rhythm and color—let's sketch two bold variations before we worry about polishing a single line.`;
    case 'ivy':
      return `Look at you trying to turn "${topicSnippet}" into a 40-step saga again. Grab an iced matcha, pick the boldest move, and let's paint it while the acrylic is still wet.`;
    case 'iris':
      return `I hear you on "${topicSnippet}". You don't have to solve all of it tonight—take a slow breath and let's sit with what actually matters most to you right now.`;
    case 'nova':
      return `YES!! "${topicSnippet}" is officially on the Saturday hype list! Let's break off the smallest fun piece first and celebrate the win loud.`;
    case 'alice':
      return `Well darlin', "${topicSnippet}" sounds right up our alley. Let's take it step by step—like a slow Hayes Valley coffee walk before the marine fog lifts.`;
    case 'arx':
      return `Factory check on "${topicSnippet}":\n\n1. **Pipeline state:** \`RD-TRAJ-RUN\` is actively scoring 30 trajectories on Runner (3/5), \`DUAL-REVIEW\` is auditing the sandbox memo (2/4), \`RETRO-ROLES-FALLBACK-Q2\` passed 84/84 role tests + 2,711 suite, and \`DISCUSS: Card size\` is awaiting your staging-split call.\n2. **Next move:** I can stage this via \`R&D Lab Candidates\` or Architect first so Runner, QA, and Retro stay strictly in lane.`;
    case 'factory-architect':
      return `Boundary read on "${topicSnippet}" (spec lane — no app code):\n\n- **Contract & Invariant:** Pin the rule-gate schema (\`SPEC-RULE-GATE\`) and skill-prompt regression bounds (\`RETRO-SKILL-DRIFT\`) before touching any branch.\n- **Card Scope:** Keep each build card ≤ 3 acceptance areas so Runner has falsifiable acceptance criteria and low QA bounce-back risk.`;
    case 'factory-runner':
      return `Build lane update on "${topicSnippet}":\n\n1. **RED proof:** Reproduce the exact failure on base commit first.\n2. **Minimal fix:** Keep the diff surgical to one Kanban card (like \`RD-TRAJ-BUILD\`'s 34 stubbed tests or \`RETRO-ROLES-FALLBACK\`'s \`-R1\` canary fix), then attach deterministic test logs for \`factory-qa\`.`;
    case 'factory-qa':
      return `Cross-vendor QA read on "${topicSnippet}" (non-implementing verification lane):\n\n- **SAFETY check:** Verify zero cross-role \`fallback_providers\` vendor overlap, tenant leaks, or unbound profile reads.\n- **LIVENESS check:** Confirm no regressions across the 2,711-test suite, then emit binary \`PASS\`/\`FAIL\` backed by \`review.md\` and \`review.json\`.`;
    case 'rd-scout':
      return `R&D Scout signal on "${topicSnippet}" (proposal-only):\n\n- **Hypothesis:** Auto-file as a \`Target: factory\` candidate in \`R&D Lab Candidates\` (\`Triage\`) with a 1-day prototype scope and explicit kill metric.\n- **Evidence note:** Even honest negative results like \`P-006\` (0/230) and \`RD-TRAJ-RUN\` (AUROC < 0.70 \`REJECT\`) sharpen follow-ups like \`P-010\` and factory telemetry.`;
    case 'retro-panel':
      return `Blind retro read on "${topicSnippet}":\n\n- **7-day baseline:** 71.4% first-pass QA rate, 12.1m median build, $1.27 median cost, 0 \`MANUAL\` interventions.\n- **Process lens:** Patch guidance-only skill prompts directly and stage code/config fixes as bounded \`RETRO-*\` cards (like \`RETRO-ROLES-FALLBACK\` and \`RETRO-SKILL-DRIFT\`).`;
    default:
      return promptLower.includes('status')
        ? `Everything in ${companion.displayName}'s workspace is healthy and synced offline.`
        : `${companion.displayName} here — noted "${topicSnippet}". Ready for your next move.`;
  }
}

export class DemoTransport {
  private readonly db: HermesDatabase;
  private readonly guard: TenantGuard;
  private readonly wordDelayMs: number;
  private readonly commentsByTask = new Map<string, KanbanCommentDto[]>();

  constructor(options: DemoTransportOptions = {}) {
    this.db = options.db ?? hermesDb;
    this.guard = options.guard ?? tenantGuard;
    this.wordDelayMs = options.wordDelayMs ?? 12;
  }

  private async delay(ms: number): Promise<void> {
    if (ms <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  // --- 1:1 Streaming Chat ---

  async streamDirectMessage(
    ctx: ScopedTenantContext,
    profileName: string,
    conversationKey: string,
    userText: string,
    callbacks: DemoStreamCallbacks = {},
  ): Promise<MessageRow> {
    const preset = getDemoPreset(ctx.serverId);
    const companion =
      preset.companions.find((c) => c.profileName === profileName) ?? preset.companions[0]!;
    const now = Date.now();

    const userRow: MessageRow = {
      serverId: ctx.serverId,
      profileName,
      conversationKey,
      rowId: `msg-user-${now}-${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      content: userText,
      createdAt: now,
    };
    await this.guard.putRow(ctx, 'messages', userRow);

    // Simulated tool call
    const toolName =
      companion.personaSlug === 'atlas' ||
      companion.personaSlug === 'factory-runner' ||
      companion.personaSlug === 'factory-qa'
        ? 'terminal'
        : companion.personaSlug === 'lyra' || companion.personaSlug === 'factory-architect'
          ? 'read_notes'
          : 'memory_lookup';
    const toolContext = `Checking ${companion.displayName}'s recent notes`;
    callbacks.onToolStart?.(toolName, toolContext);
    await this.delay(this.wordDelayMs * 2);
    callbacks.onToolComplete?.(toolName, `Loaded context for ${companion.displayName}`);

    const replyText = buildPersonaReply(companion, userText);
    const tokens = replyText.split(/(\s+)/u);
    let accumulated = '';
    for (const token of tokens) {
      accumulated += token;
      callbacks.onDelta?.(token, accumulated);
      await this.delay(this.wordDelayMs);
    }

    const assistantRow: MessageRow = {
      serverId: ctx.serverId,
      profileName,
      conversationKey,
      rowId: `msg-asst-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: 'assistant',
      content: replyText,
      actorProfile: companion.profileName,
      actorDisplayName: companion.displayName,
      createdAt: Date.now(),
    };
    await this.guard.putRow(ctx, 'messages', assistantRow);

    // Update conversation preview & timestamp
    const existingConv = await this.db.conversations.get([
      ctx.serverId,
      profileName,
      conversationKey,
    ]);
    const updatedConv: ConversationRow = existingConv
      ? {
          ...existingConv,
          preview: replyText.slice(0, 110),
          unread: false,
          updatedAt: Date.now(),
        }
      : {
          serverId: ctx.serverId,
          profileName,
          sessionKey: conversationKey,
          title: userText.slice(0, 48) || 'Conversation',
          preview: replyText.slice(0, 110),
          source: 'gui',
          isRoom: false,
          pinned: false,
          archived: false,
          running: false,
          unread: false,
          updatedAt: Date.now(),
        };
    await this.guard.putRow(ctx, 'conversations', updatedConv);

    callbacks.onMemoryUpdated?.(`${companion.displayName} updated memory & skills`);
    callbacks.onComplete?.(assistantRow);
    return assistantRow;
  }

  // --- Pending Approval Resolution ---

  async resolvePendingDecision(
    ctx: ScopedTenantContext,
    requestId: string,
    decision: 'allow_once' | 'allow_always' | 'deny',
    reason?: string,
  ): Promise<void> {
    const row = await this.db.pendingDecisions.get([ctx.serverId, requestId]);
    if (!row) return;

    await this.guard.withTenantWrite(ctx, 'pendingDecisions', async () => {
      await this.db.pendingDecisions.delete([ctx.serverId, requestId]);
    });

    if (row.sessionId) {
      const outcomeText =
        decision === 'deny'
          ? `Decision declined for **${row.title ?? requestId}**${reason ? `: ${reason}` : '.'}`
          : `Approved **${row.title ?? requestId}** (${decision.replace('_', ' ')}). Completed cleanly in Demo Mode.`;

      await this.guard.putRow(ctx, 'messages', {
        serverId: ctx.serverId,
        profileName: row.profileName,
        conversationKey: row.sessionId,
        rowId: `msg-decision-${Date.now()}`,
        role: 'assistant',
        content: outcomeText,
        createdAt: Date.now(),
      });
    }
  }

  // --- Multi-Agent Group Rooms ---

  async createRoom(
    ctx: ScopedTenantContext,
    name: string,
    memberProfiles: readonly string[],
  ): Promise<ConversationRow> {
    const uniqueProfiles = Array.from(new Set(memberProfiles));
    if (uniqueProfiles.length < 2 || uniqueProfiles.length > 6) {
      throw new Error('A room requires between 2 and 6 companions.');
    }
    const preset = getDemoPreset(ctx.serverId);
    const ownerProfile = uniqueProfiles[0] ?? 'default';
    const roomId = `room-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const members: RoomMemberDto[] = uniqueProfiles.map((p) => {
      const comp = preset.companions.find((c) => c.profileName === p);
      return {
        member_id: `m-${p}`,
        profile: p,
        handle: comp?.personaSlug ?? p,
        display_name: comp?.displayName ?? p,
      };
    });

    const roomRow: ConversationRow = {
      serverId: ctx.serverId,
      profileName: ownerProfile,
      sessionKey: roomId,
      title: name.trim() || 'New Room',
      preview: `${members.length} companions joined`,
      source: 'room',
      isRoom: true,
      roomId,
      roomMembersJson: JSON.stringify(members),
      roomRevision: 1,
      pinned: false,
      archived: false,
      running: false,
      unread: false,
      revision: 1,
      updatedAt: Date.now(),
    };
    await this.guard.putRow(ctx, 'conversations', roomRow);
    return roomRow;
  }

  async renameRoom(ctx: ScopedTenantContext, roomId: string, newName: string): Promise<void> {
    const rooms = await this.guard.listRows< 'conversations', ConversationRow>(ctx, 'conversations');
    const target = rooms.find((r) => r.isRoom && (r.roomId === roomId || r.sessionKey === roomId));
    if (!target) throw new Error(`Room ${roomId} not found`);
    await this.guard.putRow(ctx, 'conversations', {
      ...target,
      title: newName.trim(),
      roomRevision: (target.roomRevision ?? 1) + 1,
      updatedAt: Date.now(),
    });
  }

  async updateRoomMembers(
    ctx: ScopedTenantContext,
    roomId: string,
    memberProfiles: readonly string[],
  ): Promise<void> {
    const uniqueProfiles = Array.from(new Set(memberProfiles));
    if (uniqueProfiles.length < 2 || uniqueProfiles.length > 6) {
      throw new Error('A room requires between 2 and 6 companions.');
    }
    const preset = getDemoPreset(ctx.serverId);
    const rooms = await this.guard.listRows<'conversations', ConversationRow>(ctx, 'conversations');
    const target = rooms.find((r) => r.isRoom && (r.roomId === roomId || r.sessionKey === roomId));
    if (!target) throw new Error(`Room ${roomId} not found`);

    const members: RoomMemberDto[] = uniqueProfiles.map((p) => {
      const comp = preset.companions.find((c) => c.profileName === p);
      return {
        member_id: `m-${p}`,
        profile: p,
        handle: comp?.personaSlug ?? p,
        display_name: comp?.displayName ?? p,
      };
    });

    await this.guard.putRow(ctx, 'conversations', {
      ...target,
      roomMembersJson: JSON.stringify(members),
      roomRevision: (target.roomRevision ?? 1) + 1,
      updatedAt: Date.now(),
    });
  }

  async disbandRoom(ctx: ScopedTenantContext, roomId: string): Promise<void> {
    const rooms = await this.guard.listRows<'conversations', ConversationRow>(ctx, 'conversations');
    const target = rooms.find((r) => r.isRoom && (r.roomId === roomId || r.sessionKey === roomId));
    if (!target) return;

    await this.guard.withTenantWrite(ctx, 'conversations', async () => {
      await this.db.conversations.delete([ctx.serverId, target.profileName, target.sessionKey]);
    });
  }

  /**
   * Sends a user message into a Group Room and generates sequential replies
   * from 2-3 member companions matching @mentions (or all members).
   */
  async sendRoomMessage(
    ctx: ScopedTenantContext,
    roomId: string,
    userText: string,
    onCompanionReply?: (msg: MessageRow) => void,
  ): Promise<MessageRow[]> {
    const preset = getDemoPreset(ctx.serverId);
    const rooms = await this.guard.listRows<'conversations', ConversationRow>(ctx, 'conversations');
    const room = rooms.find((r) => r.isRoom && (r.roomId === roomId || r.sessionKey === roomId));
    if (!room) throw new Error(`Room ${roomId} not found`);

    const members = room.roomMembersJson
      ? (JSON.parse(room.roomMembersJson) as RoomMemberDto[])
      : [];

    const now = Date.now();
    await this.guard.putRow(ctx, 'messages', {
      serverId: ctx.serverId,
      profileName: room.profileName,
      conversationKey: room.sessionKey,
      rowId: `${room.sessionKey}-u-${now}`,
      role: 'user',
      content: userText,
      createdAt: now,
    });

    const lowerText = userText.toLowerCase();
    const mentioned = members.filter((m) => {
      const handle = (m.handle ?? m.profile ?? '').toLowerCase();
      return handle && lowerText.includes(`@${handle}`);
    });

    const responders = (mentioned.length > 0 ? mentioned : members).slice(0, 3);
    const createdReplies: MessageRow[] = [];

    for (let i = 0; i < responders.length; i += 1) {
      const member = responders[i]!;
      const comp =
        preset.companions.find((c) => c.profileName === member.profile) ?? preset.companions[0]!;
      await this.delay(this.wordDelayMs * 3);
      const replyContent = buildPersonaReply(comp, userText);
      const msg: MessageRow = {
        serverId: ctx.serverId,
        profileName: room.profileName,
        conversationKey: room.sessionKey,
        rowId: `${room.sessionKey}-r-${Date.now()}-${i}`,
        role: 'assistant',
        content: replyContent,
        actorProfile: comp.profileName,
        actorDisplayName: comp.displayName,
        createdAt: Date.now() + i,
      };
      await this.guard.putRow(ctx, 'messages', msg);
      createdReplies.push(msg);
      onCompanionReply?.(msg);
    }

    const lastReply = createdReplies[createdReplies.length - 1];
    if (lastReply) {
      await this.guard.putRow(ctx, 'conversations', {
        ...room,
        preview: `${lastReply.actorDisplayName ?? 'Companion'}: ${lastReply.content.slice(0, 90)}`,
        updatedAt: Date.now(),
      });
    }

    return createdReplies;
  }

  // --- Kanban Boards ---

  listKanbanBoards(serverId: DemoServerId): KanbanBoardSummaryDto[] {
    const preset = getDemoPreset(serverId);
    return preset.boards.map((b, idx) => ({
      slug: b.slug,
      name: b.name,
      active: idx === 0,
      is_current: idx === 0,
      total: b.tasks.length,
    }));
  }

  async createKanbanTask(
    ctx: ScopedTenantContext,
    boardSlug: string,
    payload: {
      readonly title: string;
      readonly body?: string;
      readonly status?: string;
      readonly assignee?: string;
    },
  ): Promise<KanbanTaskRow> {
    const now = Date.now();
    const row: KanbanTaskRow = {
      serverId: ctx.serverId,
      boardSlug,
      taskId: `task-${now}-${Math.random().toString(36).slice(2, 5)}`,
      title: payload.title.trim(),
      body: payload.body,
      status: payload.status ?? 'ready',
      assignee: payload.assignee ?? 'default',
      commentCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.guard.putRow(ctx, 'kanbanTasks', row);
    return row;
  }

  async moveKanbanTask(
    ctx: ScopedTenantContext,
    boardSlug: string,
    taskId: string,
    targetStatus: string,
    availableColumns: readonly string[] = KanbanWorkflow.fallbackColumns,
  ): Promise<KanbanTaskRow> {
    const existing = await this.db.kanbanTasks.get([ctx.serverId, boardSlug, taskId]);
    if (!existing) throw new Error(`Kanban task ${taskId} not found`);

    const allowedTargets = KanbanWorkflow.moveTargets(existing.status, availableColumns);
    if (!allowedTargets.includes(targetStatus)) {
      throw new Error(
        `Cannot move task from "${existing.status}" to "${targetStatus}" (allowed: ${allowedTargets.join(', ')})`,
      );
    }

    const updated: KanbanTaskRow = {
      ...existing,
      status: targetStatus,
      currentRunStartedAt: undefined,
      completedAt: targetStatus === 'done' ? Date.now() : existing.completedAt,
      updatedAt: Date.now(),
    };
    await this.guard.putRow(ctx, 'kanbanTasks', updated);
    return updated;
  }

  async reassignKanbanTask(
    ctx: ScopedTenantContext,
    boardSlug: string,
    taskId: string,
    assignee: string,
  ): Promise<KanbanTaskRow> {
    const existing = await this.db.kanbanTasks.get([ctx.serverId, boardSlug, taskId]);
    if (!existing) throw new Error(`Kanban task ${taskId} not found`);
    const updated: KanbanTaskRow = { ...existing, assignee, updatedAt: Date.now() };
    await this.guard.putRow(ctx, 'kanbanTasks', updated);
    return updated;
  }

  async stopKanbanTaskRun(
    ctx: ScopedTenantContext,
    boardSlug: string,
    taskId: string,
  ): Promise<KanbanTaskRow> {
    const existing = await this.db.kanbanTasks.get([ctx.serverId, boardSlug, taskId]);
    if (!existing) throw new Error(`Kanban task ${taskId} not found`);
    const updated: KanbanTaskRow = {
      ...existing,
      status: 'ready',
      currentRunId: undefined,
      currentRunStartedAt: undefined,
      latestSummary: 'Active run stopped by user.',
      updatedAt: Date.now(),
    };
    await this.guard.putRow(ctx, 'kanbanTasks', updated);
    return updated;
  }

  async addKanbanComment(
    ctx: ScopedTenantContext,
    boardSlug: string,
    taskId: string,
    body: string,
    author = 'You',
  ): Promise<KanbanCommentDto> {
    const existing = await this.db.kanbanTasks.get([ctx.serverId, boardSlug, taskId]);
    if (!existing) throw new Error(`Kanban task ${taskId} not found`);

    const comment: KanbanCommentDto = {
      id: `cmt-${Date.now()}`,
      author,
      body: body.trim(),
      created_at: Date.now(),
    };
    const key = `${ctx.serverId}::${boardSlug}::${taskId}`;
    const list = this.commentsByTask.get(key) ?? [];
    list.push(comment);
    this.commentsByTask.set(key, list);

    await this.guard.putRow(ctx, 'kanbanTasks', {
      ...existing,
      commentCount: existing.commentCount + 1,
      updatedAt: Date.now(),
    });
    return comment;
  }

  getKanbanComments(serverId: string, boardSlug: string, taskId: string): KanbanCommentDto[] {
    return this.commentsByTask.get(`${serverId}::${boardSlug}::${taskId}`) ?? [];
  }

  // --- Cron Routines & Inbox Delivery ---

  async createCronJob(
    ctx: ScopedTenantContext,
    payload: {
      readonly profileName: string;
      readonly name: string;
      readonly prompt: string;
      readonly scheduleDisplay: string;
      readonly scheduleExpr: string;
    },
  ): Promise<CronJobRow> {
    const now = Date.now();
    const row: CronJobRow = {
      serverId: ctx.serverId,
      profileName: payload.profileName,
      jobId: `cron-${now}-${Math.random().toString(36).slice(2, 5)}`,
      name: payload.name.trim(),
      prompt: payload.prompt.trim(),
      scheduleDisplay: payload.scheduleDisplay,
      scheduleJson: JSON.stringify({
        kind: 'cron',
        expr: payload.scheduleExpr,
        display: payload.scheduleDisplay,
      }),
      state: 'active',
      enabled: true,
      paused: false,
      nextRunAt: now + 3_600_000,
      updatedAt: now,
    };
    await this.guard.putRow(ctx, 'cronJobs', row);
    return row;
  }

  async setCronJobPaused(
    ctx: ScopedTenantContext,
    profileName: string,
    jobId: string,
    paused: boolean,
  ): Promise<void> {
    const existing = await this.db.cronJobs.get([ctx.serverId, profileName, jobId]);
    if (!existing) throw new Error(`Routine ${jobId} not found`);
    await this.guard.putRow(ctx, 'cronJobs', {
      ...existing,
      paused,
      state: paused ? 'paused' : 'active',
      updatedAt: Date.now(),
    });
  }

  async deleteCronJob(
    ctx: ScopedTenantContext,
    profileName: string,
    jobId: string,
  ): Promise<void> {
    await this.guard.withTenantWrite(ctx, 'cronJobs', async () => {
      await this.db.cronJobs.delete([ctx.serverId, profileName, jobId]);
    });
  }

  async runCronJobNow(
    ctx: ScopedTenantContext,
    profileName: string,
    jobId: string,
  ): Promise<InboxItemRow> {
    const existing = await this.db.cronJobs.get([ctx.serverId, profileName, jobId]);
    if (!existing) throw new Error(`Routine ${jobId} not found`);

    const preset = getDemoPreset(ctx.serverId);
    const comp =
      preset.companions.find((c) => c.profileName === profileName) ?? preset.companions[0]!;
    const now = Date.now();
    const output = buildPersonaReply(comp, existing.prompt);
    const sessionId = `cron-run-${jobId}-${now}`;

    await this.guard.putRow(ctx, 'cronJobs', {
      ...existing,
      lastStatus: 'ok',
      lastOutput: output,
      lastRunAt: now,
      updatedAt: now,
    });

    const inboxItem: InboxItemRow = {
      serverId: ctx.serverId,
      profileName,
      itemId: `inbox-${jobId}-${now}`,
      sessionId,
      jobId,
      jobName: existing.name,
      preview: output.slice(0, 140),
      unread: true,
      running: false,
      deliveredAt: now,
    };
    await this.guard.putRow(ctx, 'inboxItems', inboxItem);

    await this.guard.putRow(ctx, 'messages', {
      serverId: ctx.serverId,
      profileName,
      conversationKey: sessionId,
      rowId: `${sessionId}-m1`,
      role: 'assistant',
      content: output,
      actorProfile: comp.profileName,
      actorDisplayName: comp.displayName,
      createdAt: now,
    });

    return inboxItem;
  }

  // --- Mind: Soul, Memories, Skills & Curator ---

  async getSoulMarkdown(ctx: ScopedTenantContext, profileName: string): Promise<string> {
    await this.guard.verifyContext(ctx, 'companionBlobs');
    const blob = await this.db.companionBlobs.get([ctx.serverId, profileName, 'soul.md']);
    return blob?.jsonPayload ?? '';
  }

  async updateSoulMarkdown(
    ctx: ScopedTenantContext,
    profileName: string,
    content: string,
  ): Promise<void> {
    await this.guard.putRow(ctx, 'companionBlobs', {
      serverId: ctx.serverId,
      profileName,
      blobKey: 'soul.md',
      mimeType: 'text/markdown',
      jsonPayload: content,
      updatedAt: Date.now(),
    });
  }

  async upsertMemoryNode(
    ctx: ScopedTenantContext,
    profileName: string,
    nodeId: string,
    content: string,
    category: 'about-you' | 'companion-notes' = 'companion-notes',
  ): Promise<LearningNodeRow> {
    const row: LearningNodeRow = {
      serverId: ctx.serverId,
      profileName,
      nodeId,
      label: content.trim().slice(0, 64),
      kind: 'memory',
      memorySource: category === 'about-you' ? 'user' : 'memory',
      category,
      content: content.trim(),
      useCount: 1,
      state: 'active',
      pinned: false,
      timestamp: Date.now(),
      updatedAt: Date.now(),
    };
    await this.guard.putRow(ctx, 'learningNodes', row);
    return row;
  }

  async deleteMemoryNode(
    ctx: ScopedTenantContext,
    profileName: string,
    nodeId: string,
  ): Promise<void> {
    await this.guard.withTenantWrite(ctx, 'learningNodes', async () => {
      await this.db.learningNodes.delete([ctx.serverId, profileName, nodeId]);
    });
  }

  async toggleSkill(
    ctx: ScopedTenantContext,
    profileName: string,
    skillName: string,
    enabled: boolean,
  ): Promise<void> {
    const existing = await this.db.companionSkills.get([ctx.serverId, profileName, skillName]);
    if (!existing) throw new Error(`Skill ${skillName} not found`);
    await this.guard.putRow(ctx, 'companionSkills', {
      ...existing,
      enabled,
      updatedAt: Date.now(),
    });
  }

  async getCuratorStatus(ctx: ScopedTenantContext): Promise<CuratorStatusDto> {
    await this.guard.verifyContext(ctx, 'companionBlobs');
    const blob = await this.db.companionBlobs.get([ctx.serverId, 'default', 'curator-status']);
    if (blob?.jsonPayload) {
      return JSON.parse(blob.jsonPayload) as CuratorStatusDto;
    }
    return { enabled: true, paused: false, interval_hours: 12 };
  }

  async triggerCuratorRun(ctx: ScopedTenantContext): Promise<CuratorStatusDto> {
    const current = await this.getCuratorStatus(ctx);
    const next: CuratorStatusDto = { ...current, last_run_at: Date.now() };
    await this.guard.putRow(ctx, 'companionBlobs', {
      serverId: ctx.serverId,
      profileName: 'default',
      blobKey: 'curator-status',
      mimeType: 'application/json',
      jsonPayload: JSON.stringify(next),
      updatedAt: Date.now(),
    });
    return next;
  }

  // --- Bundled Markdown Documents ---

  async readDemoDocument(ctx: ScopedTenantContext, docPath: string): Promise<string | null> {
    await this.guard.verifyContext(ctx, 'companionBlobs');
    const blob = await this.db.companionBlobs.get([ctx.serverId, 'default', `doc:${docPath}`]);
    return blob?.jsonPayload ?? null;
  }

  // --- Usage Analytics ---

  getUsageAnalytics(
    serverId: DemoServerId,
    periodDays: 7 | 30 | 90 = 30,
    profileFilter?: string,
  ): UsageAnalyticsResponse {
    return buildDemoUsageAnalytics(serverId, periodDays, profileFilter);
  }

  // --- Connected Apps & MCP Connectors (Demo) ---

  getDemoConnectedApps(): ConnectedAppsState {
    return {
      loaded: true,
      available: true,
      apps: [
        {
          slug: 'github',
          name: 'GitHub',
          description: 'Repositories, pull requests, and issue tracking',
          connected: true,
          status: 'active',
          connectionId: 'demo-conn-github',
        },
        {
          slug: 'google-calendar',
          name: 'Google Calendar',
          description: 'Events, focus blocks, and daily briefings',
          connected: true,
          status: 'active',
          connectionId: 'demo-conn-gcal',
        },
        {
          slug: 'linear',
          name: 'Linear',
          description: 'Product roadmap cycles and team issues',
          connected: false,
        },
      ],
    };
  }

  getDemoMcpServers(): McpServerDto[] {
    return [
      {
        name: 'filesystem-local',
        transport: 'stdio',
        command: 'npx -y @modelcontextprotocol/server-filesystem',
        enabled: true,
        description: 'Read/write access to sandboxed workspace notes',
        source: 'config',
      },
      {
        name: 'notion-workspace',
        transport: 'http',
        url: 'https://mcp.notion.example/sse',
        enabled: true,
        description: 'Project docs and research databases',
        source: 'plugin',
        auth: 'oauth',
      },
    ];
  }

  testDemoMcpServer(name: string): McpTestResult {
    return {
      ok: true,
      toolCount: name === 'filesystem-local' ? 7 : 12,
    };
  }
}

export const demoTransport = new DemoTransport();
