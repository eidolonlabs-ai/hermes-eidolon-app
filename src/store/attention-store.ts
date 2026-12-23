/**
 * Computed Activity & Attention store covering all 5 live sections:
 * 1. `pendingDecisions` (Needs Your Decision)
 * 2. `workingNow` (live streaming / active tool phases)
 * 3. `boardReview` (Kanban cards in `review` column)
 * 4. `unreadInbox` (unread routine inbox deliveries)
 * 5. `finishedUnread` (finished conversations with unread replies)
 */

import { computed } from 'nanostores';
import type { ConversationRow, InboxItemRow, KanbanTaskRow } from '../lib/db/schema';
import { tenantGuard } from '../lib/db/tenant-guard';
import type { PendingDecisionDto } from '../lib/protocol/dtos';
import { $pendingDecisions } from './decisions-store';
import { $companions } from './companions-store';
import { $preferences } from './preferences-store';
import {
  $conversations,
  $streamingPhaseByConversation,
  conversationMapKey,
  loadConversations,
  onTurnFinished,
} from './sessions-store';
import { $inboxItems, $kanbanTasks, markAllInboxRead } from './work-store';

export interface WorkingNowItem {
  readonly profileName: string;
  readonly sessionKey: string;
  readonly title: string;
  readonly phase: string;
}

export interface AttentionSummary {
  readonly pendingDecisions: readonly PendingDecisionDto[];
  readonly workingNow: readonly WorkingNowItem[];
  readonly boardReview: readonly KanbanTaskRow[];
  readonly unreadInbox: readonly InboxItemRow[];
  readonly finishedUnread: readonly ConversationRow[];
}

export const $attentionSummary = computed(
  [$pendingDecisions, $conversations, $streamingPhaseByConversation, $kanbanTasks, $inboxItems],
  (
    pendingDecisions,
    conversations,
    streamingPhases,
    kanbanTasks,
    inboxItems,
  ): AttentionSummary => {
    const workingNow: WorkingNowItem[] = [];
    for (const conv of conversations) {
      const key = conversationMapKey(conv.profileName, conv.sessionKey);
      const phase = streamingPhases[key];
      if (phase || conv.running) {
        workingNow.push({
          profileName: conv.profileName,
          sessionKey: conv.sessionKey,
          title: conv.title,
          phase: phase ?? 'Working...',
        });
      }
    }

    const boardReview = kanbanTasks.filter((t) => t.status.toLowerCase() === 'review');
    const unreadInbox = inboxItems.filter((i) => i.unread);
    const finishedUnread = conversations.filter((c) => !c.archived && c.unread && !c.running);

    return {
      pendingDecisions,
      workingNow,
      boardReview,
      unreadInbox,
      finishedUnread,
    };
  },
);

export const $attentionBadgeCount = computed($attentionSummary, (summary): number => {
  return (
    summary.pendingDecisions.length +
    summary.boardReview.length +
    summary.unreadInbox.length +
    summary.finishedUnread.length
  );
});

export async function markAllAttentionRead(): Promise<void> {
  const ctx = tenantGuard.getCurrentContext();
  if (!ctx) return;

  await markAllInboxRead();

  const unreadConvs = $conversations.get().filter((c) => c.unread);
  if (unreadConvs.length > 0) {
    await tenantGuard.bulkPutRows(
      ctx,
      'conversations',
      unreadConvs.map((c) => ({ ...c, unread: false })),
    );
    await loadConversations();
  }
}

// --- Browser notifications (replies, approvals, routines, and subagents) ---

export type NotificationCategory = 'reply' | 'approval' | 'routine' | 'subagent';

export function shouldFireBrowserNotification(
  category: NotificationCategory,
  prefs: Pick<
    import('./preferences-store').UserPreferences,
    | 'notificationsEnabled'
    | 'notifyReplies'
    | 'notifyApprovals'
    | 'notifyRoutines'
    | 'notifyQuietOnDesktop'
    | 'notifySubagents'
  >,
  visibilityState: DocumentVisibilityState,
  hasFocus: boolean,
): boolean {
  if (!prefs.notificationsEnabled) return false;
  const isActiveInTab = visibilityState === 'visible' && hasFocus;
  if (category === 'approval') {
    if (!prefs.notifyApprovals) return false;
    return !isActiveInTab;
  }
  if (isActiveInTab && prefs.notifyQuietOnDesktop) return false;
  switch (category) {
    case 'reply':
      return prefs.notifyReplies;
    case 'routine':
      return prefs.notifyRoutines;
    case 'subagent':
      return prefs.notifySubagents;
  }
}

function canNotify(category: NotificationCategory): boolean {
  if (typeof Notification === 'undefined' || typeof document === 'undefined') return false;
  if (Notification.permission !== 'granted') return false;
  const hasFocus = typeof document.hasFocus === 'function' ? document.hasFocus() : false;
  return shouldFireBrowserNotification(category, $preferences.get(), document.visibilityState, hasFocus);
}

function companionLabel(profileName: string | undefined): string {
  if (!profileName) return 'Your agent';
  return $companions.get().find((c) => c.profileName === profileName)?.displayName ?? profileName;
}

function notify(title: string, body: string, tag: string): void {
  try {
    // `tag` collapses repeats for the same chat / request into one alert.
    const notification = new Notification(title, { body, tag });
    notification.addEventListener('click', () => window.focus());
  } catch {
    // Some browsers only allow notifications from a service worker.
  }
}

onTurnFinished((profileName, sessionKey) => {
  const isSubagent =
    sessionKey.startsWith('subagent:') || sessionKey.includes(':subagent:');
  const category: NotificationCategory = isSubagent ? 'subagent' : 'reply';
  if (!canNotify(category)) return;
  const conversation = $conversations
    .get()
    .find((c) => c.profileName === profileName && c.sessionKey === sessionKey);
  notify(
    isSubagent
      ? `${companionLabel(profileName)} subagent finished`
      : `${companionLabel(profileName)} replied`,
    $preferences.get().showMessagePreviews && conversation?.title
      ? conversation.title
      : 'Open Eidolon to read the reply.',
    `${category}:${profileName}:${sessionKey}`,
  );
});

const announcedDecisions = new Set<string>();
$pendingDecisions.listen((decisions) => {
  const live = new Set(decisions.map((d) => d.request_id));
  for (const id of announcedDecisions) {
    if (!live.has(id)) announcedDecisions.delete(id);
  }
  for (const decision of decisions) {
    if (announcedDecisions.has(decision.request_id)) continue;
    announcedDecisions.add(decision.request_id);
    if (!canNotify('approval')) continue;
    notify(
      decision.kind === 'clarify'
        ? `${companionLabel(decision.profile)} has a question`
        : `${companionLabel(decision.profile)} needs your approval`,
      decision.title ?? 'Open Eidolon to respond.',
      `decision:${decision.request_id}`,
    );
  }
});

let inboxInitialized = false;
const announcedInbox = new Set<string>();
$inboxItems.listen((items) => {
  if (!inboxInitialized) {
    inboxInitialized = true;
    for (const item of items) {
      announcedInbox.add(item.itemId);
    }
    return;
  }
  const live = new Set(items.map((i) => i.itemId));
  for (const id of announcedInbox) {
    if (!live.has(id)) announcedInbox.delete(id);
  }
  for (const item of items) {
    if (announcedInbox.has(item.itemId)) continue;
    announcedInbox.add(item.itemId);
    if (!item.unread || !canNotify('routine')) continue;
    notify(
      `${companionLabel(item.profileName)} routine finished`,
      $preferences.get().showMessagePreviews && item.jobName
        ? item.jobName
        : 'Open Work → Inbox to review the delivery.',
      `routine:${item.itemId}`,
    );
  }
});
