import { useStore } from '@nanostores/react';
import {
  CalendarClock,
  MessageCircle,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';

import {
  Button,
  CompanionArtwork,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  StatusIndicator,
  showToast,
} from '@/components/ui';
import type { CronJobRow } from '@/lib/db/schema';
import {
  $companions,
  $cronJobs,
  createSideChat,
  deleteCronJob,
  sendMessage,
  toggleCronJobPaused,
  triggerCronJob,
} from '@/store';
import { RoutineBuilderModal } from './RoutineBuilderModal';

export interface SchedulesViewProps {
  onOpenChat?: (profileName: string, sessionKey: string) => void;
}

export function SchedulesView({ onOpenChat }: SchedulesViewProps) {
  const jobs = useStore($cronJobs);
  const companions = useStore($companions);

  const [builderOpen, setBuilderOpen] = useState(false);
  const [editingJob, setEditingJob] = useState<CronJobRow | null>(null);
  const [deletingJob, setDeletingJob] = useState<CronJobRow | null>(null);

  const handleRunNow = async (job: CronJobRow) => {
    try {
      await triggerCronJob(job.jobId, job.profileName);
      showToast({
        title: `Ran "${job.name}"`,
        description: 'Output delivered to Routine Inbox.',
        variant: 'success',
      });
    } catch (err: unknown) {
      showToast({
        title: 'Could not run routine',
        description: err instanceof Error ? err.message : undefined,
        variant: 'danger',
      });
    }
  };

  const handleTogglePaused = async (job: CronJobRow) => {
    try {
      await toggleCronJobPaused(job.jobId, !job.paused, job.profileName);
      showToast({
        title: job.paused ? `Resumed "${job.name}"` : `Paused "${job.name}"`,
        variant: 'default',
      });
    } catch (err: unknown) {
      showToast({
        title: 'Could not update routine state',
        description: err instanceof Error ? err.message : undefined,
        variant: 'danger',
      });
    }
  };

  const handleDiscuss = async (job: CronJobRow) => {
    try {
      const sessionKey = await createSideChat(job.profileName, `Routine: ${job.name}`);
      void sendMessage(
        job.profileName,
        sessionKey,
        `Let's review my scheduled routine "${job.name}" (${job.scheduleDisplay ?? 'custom'}).\n\nPrompt: ${job.prompt}`,
      );
      onOpenChat?.(job.profileName, sessionKey);
    } catch (err: unknown) {
      showToast({
        title: 'Could not open chat',
        description: err instanceof Error ? err.message : undefined,
        variant: 'danger',
      });
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingJob) return;
    try {
      await deleteCronJob(deletingJob.jobId, deletingJob.profileName);
      showToast({ title: `Deleted "${deletingJob.name}"`, variant: 'default' });
      setDeletingJob(null);
    } catch (err: unknown) {
      showToast({
        title: 'Could not delete routine',
        description: err instanceof Error ? err.message : undefined,
        variant: 'danger',
      });
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-[var(--muse-text-secondary)]">
          Recurring briefings and automated companion jobs.
        </p>
        <Button
          variant="primary"
          size="sm"
          onClick={() => {
            setEditingJob(null);
            setBuilderOpen(true);
          }}
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          <span>New Routine</span>
        </Button>
      </div>

      {jobs.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-[var(--muse-radius-xl)] border border-dashed border-[var(--muse-border)] px-6 py-16 text-center">
          <CalendarClock className="h-10 w-10 text-[var(--muse-text-muted)]" aria-hidden="true" />
          <h3 className="mt-3 text-base font-semibold text-[var(--muse-text-primary)]">
            No Scheduled Routines
          </h3>
          <p className="mt-1 max-w-sm text-sm text-[var(--muse-text-secondary)]">
            Create your first daily briefing, weekly audit, or repeating check-in.
          </p>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {jobs.map((job) => {
            const companion = companions.find((c) => c.profileName === job.profileName);
            return (
              <div
                key={`${job.profileName}:${job.jobId}`}
                className="flex flex-col justify-between rounded-[var(--muse-radius-card)] border border-[var(--muse-border)] bg-[var(--muse-card)] p-4"
              >
                <div className="space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <CompanionArtwork
                        name={companion?.displayName ?? job.profileName}
                        seed={job.profileName}
                        src={companion?.avatarDataUrl}
                        size="sm"
                      />
                      <div className="min-w-0">
                        <h3 className="truncate text-sm font-semibold text-[var(--muse-text-primary)]">
                          {job.name}
                        </h3>
                        <p className="text-xs text-[var(--muse-text-secondary)]">
                          {job.scheduleDisplay ?? 'Custom schedule'} ·{' '}
                          {companion?.displayName ?? job.profileName}
                        </p>
                      </div>
                    </div>
                    <StatusIndicator
                      kind={job.paused ? 'paused' : 'active'}
                      label={job.paused ? 'Paused' : 'Active'}
                      showLabel
                    />
                  </div>

                  <p className="line-clamp-2 text-xs leading-relaxed text-[var(--muse-text-secondary)]">
                    {job.prompt}
                  </p>

                  {job.lastOutput ? (
                    <div className="rounded-[var(--muse-radius-md)] bg-[var(--muse-surface)] px-3 py-2 text-xs text-[var(--muse-text-muted)] line-clamp-2">
                      Last output: {job.lastOutput}
                    </div>
                  ) : null}
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-1.5 border-t border-[var(--muse-border)]/70 pt-3">
                  <Button variant="secondary" size="sm" onClick={() => void handleRunNow(job)}>
                    <Play className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Run Now</span>
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => void handleTogglePaused(job)}>
                    <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{job.paused ? 'Resume' : 'Pause'}</span>
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => void handleDiscuss(job)}>
                    <MessageCircle className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Discuss</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Edit ${job.name}`}
                    onClick={() => {
                      setEditingJob(job);
                      setBuilderOpen(true);
                    }}
                  >
                    <Pencil className="h-4 w-4" aria-hidden="true" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Delete ${job.name}`}
                    onClick={() => setDeletingJob(job)}
                    className="text-[var(--status-red-500)] hover:bg-[var(--status-red-500)]/15 hover:text-[var(--status-red-500)]"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <RoutineBuilderModal
        open={builderOpen}
        onOpenChange={setBuilderOpen}
        editingJob={editingJob}
        onDraftInChat={onOpenChat}
      />

      <Dialog
        open={Boolean(deletingJob)}
        onOpenChange={(open) => {
          if (!open) setDeletingJob(null);
        }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>Delete Routine?</DialogTitle>
            <DialogDescription>
              Permanently remove “{deletingJob?.name}”? Existing inbox deliveries will remain in your
              history.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setDeletingJob(null)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void handleConfirmDelete()}>
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
