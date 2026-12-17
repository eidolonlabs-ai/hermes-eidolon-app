import { useStore } from '@nanostores/react';
import {
  ChevronDown,
  ChevronRight,
  MessageCircle,
  Send,
  ShieldAlert,
  Square,
  Zap,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import {
  Button,
  CompanionArtwork,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  showToast,
} from '@/components/ui';
import type { KanbanTaskRow } from '@/lib/db/schema';
import { KanbanWorkflow, type KanbanCommentDto } from '@/lib/protocol/dtos';
import {
  $companions,
  $pendingDecisions,
  addKanbanComment,
  createSideChat,
  moveKanbanTask,
  reassignKanbanTask,
  respondToDecision,
  sendMessage,
  stopKanbanRun,
} from '@/store';

export interface KanbanCardDetailDrawerProps {
  task: KanbanTaskRow | null;
  columns: readonly string[];
  onClose: () => void;
  onDiscussInChat?: (profileName: string, sessionKey: string) => void;
}

export function KanbanCardDetailDrawer({
  task,
  columns,
  onClose,
  onDiscussInChat,
}: KanbanCardDetailDrawerProps) {
  const companions = useStore($companions);
  const pendingDecisions = useStore($pendingDecisions);

  const [detailsOpen, setDetailsOpen] = useState(true);
  const [comments, setComments] = useState<KanbanCommentDto[]>([]);
  const [commentText, setCommentText] = useState('');
  const [submittingComment, setSubmittingComment] = useState(false);
  const [stoppingRun, setStoppingRun] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      setComments([]);
      setCommentText('');
    });
    return () => {
      cancelled = true;
    };
  }, [task?.taskId]);

  const moveTargets = useMemo(() => {
    if (!task) return [];
    const cols = columns.length > 0 ? columns : KanbanWorkflow.fallbackColumns;
    return KanbanWorkflow.moveTargets(task.status, cols);
  }, [task, columns]);

  const relatedDecisions = useMemo(() => {
    if (!task) return [];
    return pendingDecisions.filter(
      (d) =>
        (task.assignee && d.profile === task.assignee) ||
        (d.summary ?? '').toLowerCase().includes(task.title.toLowerCase().slice(0, 16)),
    );
  }, [pendingDecisions, task]);

  if (!task) {
    return (
      <Sheet open={false} onOpenChange={() => undefined}>
        <SheetContent side="right" />
      </Sheet>
    );
  }

  const assignedCompanion = companions.find((c) => c.profileName === task.assignee);
  const isRunning = task.status.toLowerCase() === 'running' || Boolean(task.currentRunId);

  const handleAssigneeChange = async (nextAssignee: string) => {
    try {
      await reassignKanbanTask(task.taskId, nextAssignee, task.boardSlug);
      showToast({ title: 'Assignee updated', variant: 'success' });
    } catch (err: unknown) {
      showToast({
        title: 'Failed to reassign card',
        description: err instanceof Error ? err.message : undefined,
        variant: 'danger',
      });
    }
  };

  const handleStatusChange = async (nextStatus: string) => {
    if (nextStatus === task.status) return;
    try {
      await moveKanbanTask(task.taskId, nextStatus, task.boardSlug);
      showToast({ title: `Moved to ${nextStatus}`, variant: 'success' });
    } catch (err: unknown) {
      showToast({
        title: 'Move not allowed',
        description: err instanceof Error ? err.message : undefined,
        variant: 'danger',
      });
    }
  };

  const handleDiscuss = async () => {
    const profile = task.assignee ?? companions[0]?.profileName ?? 'default';
    try {
      const sessionKey = await createSideChat(profile, `Card: ${task.title}`);
      void sendMessage(
        profile,
        sessionKey,
        `Let's discuss Kanban card "${task.title}" (status: ${task.status}).\n\n${task.body ?? ''}`,
      );
      onClose();
      onDiscussInChat?.(profile, sessionKey);
    } catch (err: unknown) {
      showToast({
        title: 'Could not open chat',
        description: err instanceof Error ? err.message : undefined,
        variant: 'danger',
      });
    }
  };

  const handleStopRun = async () => {
    setStoppingRun(true);
    try {
      await stopKanbanRun(task.taskId, task.boardSlug);
      showToast({ title: 'Active run stopped', variant: 'warning' });
    } catch (err: unknown) {
      showToast({
        title: 'Could not stop active run',
        description: err instanceof Error ? err.message : undefined,
        variant: 'danger',
      });
    } finally {
      setStoppingRun(false);
    }
  };

  const handleAddComment = async () => {
    if (!commentText.trim()) return;
    setSubmittingComment(true);
    try {
      const created = await addKanbanComment(task.taskId, commentText.trim(), task.boardSlug);
      if (created) {
        setComments((prev) => [...prev, created]);
      }
      setCommentText('');
      showToast({ title: 'Comment added', variant: 'success' });
    } catch (err: unknown) {
      showToast({
        title: 'Failed to add comment',
        description: err instanceof Error ? err.message : undefined,
        variant: 'danger',
      });
    } finally {
      setSubmittingComment(false);
    }
  };

  return (
    <Sheet open={Boolean(task)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="max-w-lg">
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full bg-[var(--muse-pill-solid)] px-2.5 py-0.5 text-xs font-semibold capitalize text-[var(--muse-text-secondary)]">
              {task.status}
            </span>
            {isRunning ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-amber-500)]/20 px-2.5 py-0.5 text-xs font-semibold text-[var(--accent-amber-500)]">
                <Zap className="h-3 w-3" aria-hidden="true" />
                Running
              </span>
            ) : null}
          </div>
          <SheetTitle className="mt-1">{task.title}</SheetTitle>
          {task.latestSummary ? <SheetDescription>{task.latestSummary}</SheetDescription> : null}
        </SheetHeader>

        <div className="space-y-5">
          {/* Live Companion Reassignment & Column Status Picker */}
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1 text-xs font-medium text-[var(--muse-text-secondary)]">
              <span>Assignee</span>
              <div className="flex items-center gap-2">
                <CompanionArtwork
                  name={assignedCompanion?.displayName ?? task.assignee ?? 'Unassigned'}
                  seed={task.assignee ?? 'default'}
                  src={assignedCompanion?.avatarDataUrl}
                  size="sm"
                />
                <select
                  aria-label="Reassign companion"
                  value={task.assignee ?? ''}
                  onChange={(e) => void handleAssigneeChange(e.target.value)}
                  className="min-h-11 min-w-0 flex-1 rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] px-2.5 text-sm text-[var(--muse-text-primary)]"
                >
                  <option value="">Unassigned</option>
                  {companions.map((c) => (
                    <option key={c.profileName} value={c.profileName}>
                      {c.displayName}
                    </option>
                  ))}
                </select>
              </div>
            </label>

            <label className="flex flex-col gap-1 text-xs font-medium text-[var(--muse-text-secondary)]">
              <span>Move Column</span>
              <select
                aria-label="Move card to column"
                value={task.status}
                onChange={(e) => void handleStatusChange(e.target.value)}
                className="min-h-11 rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] px-2.5 text-sm capitalize text-[var(--muse-text-primary)]"
              >
                <option value={task.status}>{task.status} (current)</option>
                {moveTargets.map((target) => (
                  <option key={target} value={target}>
                    Move to {target}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" onClick={() => void handleDiscuss()} className="flex-1">
              <MessageCircle className="h-4 w-4" aria-hidden="true" />
              <span>Discuss in Chat</span>
            </Button>
            {isRunning ? (
              <Button
                variant="danger"
                disabled={stoppingRun}
                onClick={() => void handleStopRun()}
              >
                <Square className="h-4 w-4" aria-hidden="true" />
                <span>{stoppingRun ? 'Stopping…' : 'Stop Active Run'}</span>
              </Button>
            ) : null}
          </div>

          {/* Inline Task Decisions */}
          {relatedDecisions.length > 0 ? (
            <section className="space-y-2 rounded-[var(--muse-radius-lg)] border border-[var(--accent-amber-500)]/45 bg-[var(--accent-amber-500)]/10 p-3.5">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--accent-amber-500)]">
                <ShieldAlert className="h-4 w-4" aria-hidden="true" />
                <span>Pending Task Decisions</span>
              </h3>
              {relatedDecisions.map((decision) => (
                <div
                  key={decision.request_id}
                  className="rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-surface)] p-3"
                >
                  <div className="text-sm font-semibold">{decision.title ?? 'Approval'}</div>
                  {decision.summary ? (
                    <p className="mt-1 text-xs text-[var(--muse-text-secondary)]">
                      {decision.summary}
                    </p>
                  ) : null}
                  <div className="mt-2.5 flex gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => void respondToDecision(decision, 'allow_once')}
                    >
                      Allow
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={() => void respondToDecision(decision, 'deny')}
                    >
                      Deny
                    </Button>
                  </div>
                </div>
              ))}
            </section>
          ) : null}

          {/* Collapsible Details */}
          <section className="rounded-[var(--muse-radius-lg)] border border-[var(--muse-border)] bg-[var(--muse-card)] p-3.5">
            <button
              type="button"
              onClick={() => setDetailsOpen((prev) => !prev)}
              className="flex min-h-11 w-full items-center gap-2 text-left text-sm font-semibold cursor-pointer"
            >
              {detailsOpen ? (
                <ChevronDown className="h-4 w-4 text-[var(--muse-text-muted)]" />
              ) : (
                <ChevronRight className="h-4 w-4 text-[var(--muse-text-muted)]" />
              )}
              <span>Details</span>
            </button>
            {detailsOpen ? (
              <div className="mt-2 space-y-2 text-sm text-[var(--muse-text-secondary)]">
                <p className="whitespace-pre-wrap leading-relaxed">
                  {task.body || 'No additional description provided.'}
                </p>
                {task.progressTotal ? (
                  <div className="text-xs tabular-nums text-[var(--muse-text-muted)]">
                    Checklist progress: {task.progressDone ?? 0} / {task.progressTotal}
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>

          {/* Comments List + Add Comment */}
          <section className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--muse-text-muted)]">
              Comments ({Math.max(task.commentCount, comments.length)})
            </h3>

            {comments.length > 0 ? (
              <div className="space-y-2">
                {comments.map((c, idx) => (
                  <div
                    key={String(c.id ?? idx)}
                    className="rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] p-3"
                  >
                    <div className="text-xs font-semibold text-[var(--muse-text-primary)]">
                      {c.author ?? 'You'}
                    </div>
                    <p className="mt-1 text-sm text-[var(--muse-text-secondary)]">{c.body}</p>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-[var(--muse-text-muted)]">
                Add a note or follow-up instruction for this card.
              </p>
            )}

            <div className="flex items-end gap-2">
              <textarea
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                rows={2}
                placeholder="Write a comment…"
                aria-label="Add comment"
                className="min-h-11 flex-1 rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-bg)] p-2.5 text-sm text-[var(--muse-text-primary)] placeholder:text-[var(--muse-text-muted)]"
              />
              <Button
                variant="primary"
                size="icon"
                aria-label="Post comment"
                disabled={submittingComment || !commentText.trim()}
                onClick={() => void handleAddComment()}
              >
                <Send className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
          </section>
        </div>
      </SheetContent>
    </Sheet>
  );
}
