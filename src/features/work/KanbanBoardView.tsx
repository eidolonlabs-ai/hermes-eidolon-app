import {
  DndContext,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { CSS } from '@dnd-kit/utilities';
import { useStore } from '@nanostores/react';
import {
  CheckSquare,
  Columns3,
  LayoutGrid,
  MessageCircle,
  MessageSquare,
  MoreHorizontal,
  Plus,
  Zap,
} from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';

import {
  Button,
  CompanionArtwork,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  showToast,
} from '@/components/ui';
import type { CompanionRow, KanbanTaskRow } from '@/lib/db/schema';
import { KanbanWorkflow } from '@/lib/protocol/dtos';
import { cn } from '@/lib/utils/cn';
import {
  $companions,
  $kanbanBoards,
  $kanbanTasks,
  $selectedBoardSlug,
  createSideChat,
  moveKanbanTask,
  selectBoard,
  sendMessage,
} from '@/store';
import { KanbanCardDetailDrawer } from './KanbanCardDetailDrawer';
import { NewKanbanCardModal } from './NewKanbanCardModal';

export interface KanbanBoardViewProps {
  onOpenChat?: (profileName: string, sessionKey: string) => void;
}

const DEFAULT_COLUMNS = ['triage', 'todo', 'ready', 'running', 'review', 'blocked', 'done'] as const;

const STATUS_BADGE_CLASSES: Readonly<Record<string, string>> = {
  triage: 'bg-[var(--muse-pill-solid)] text-[var(--muse-text-secondary)]',
  todo: 'bg-[var(--muse-pill-solid)] text-[var(--muse-text-primary)]',
  ready: 'bg-[var(--brand-violet-600)]/20 text-[var(--brand-violet-500)]',
  running: 'bg-[var(--accent-amber-500)]/20 text-[var(--accent-amber-500)]',
  review: 'bg-sky-500/20 text-sky-400',
  blocked: 'bg-[var(--status-red-500)]/20 text-[var(--status-red-500)]',
  done: 'bg-[var(--status-green-500)]/20 text-[var(--status-green-500)]',
};

interface KanbanCardItemProps {
  task: KanbanTaskRow;
  companion?: CompanionRow;
  columns: readonly string[];
  draggable?: boolean;
  onSelect: (task: KanbanTaskRow) => void;
  onMove: (task: KanbanTaskRow, targetStatus: string) => void;
  onDiscuss: (task: KanbanTaskRow) => void;
}

function KanbanCardItem({
  task,
  companion,
  columns,
  draggable = false,
  onSelect,
  onMove,
  onDiscuss,
}: KanbanCardItemProps) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: task.taskId,
    disabled: !draggable,
    data: { task },
  });

  const style = transform ? { transform: CSS.Translate.toString(transform) } : undefined;
  const moveTargets = KanbanWorkflow.moveTargets(task.status, columns);
  const isRunning = task.status.toLowerCase() === 'running' || Boolean(task.currentRunId);
  const statusClass =
    STATUS_BADGE_CLASSES[task.status.toLowerCase()] ??
    'bg-[var(--muse-pill-solid)] text-[var(--muse-text-secondary)]';

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...(draggable ? { ...attributes, ...listeners } : {})}
      className={cn(
        'group rounded-[var(--muse-radius-card)] border border-[var(--muse-border)] bg-[var(--muse-card)] p-4 transition-colors',
        draggable && 'cursor-grab active:cursor-grabbing',
        isDragging && 'z-40 opacity-80 shadow-2xl ring-2 ring-[var(--brand-violet-500)]',
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          onClick={() => onSelect(task)}
          className="min-h-11 min-w-0 flex-1 text-left cursor-pointer"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-semibold capitalize', statusClass)}>
              {task.status}
            </span>
            {isRunning ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-amber-500)]/20 px-2 py-0.5 text-[11px] font-semibold text-[var(--accent-amber-500)]">
                <Zap className="h-3 w-3" aria-hidden="true" />
                Running
              </span>
            ) : null}
          </div>
          <h3 className="mt-2 text-sm font-semibold leading-snug text-[var(--muse-text-primary)]">
            {task.title}
          </h3>
          {task.latestSummary || task.body ? (
            <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-[var(--muse-text-secondary)]">
              {task.latestSummary ?? task.body}
            </p>
          ) : null}
        </button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label={`Card actions for ${task.title}`}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => onDiscuss(task)}>
              <MessageCircle className="h-4 w-4" aria-hidden="true" />
              <span>Discuss in Chat</span>
            </DropdownMenuItem>
            {moveTargets.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Move to</DropdownMenuLabel>
                {moveTargets.map((target) => (
                  <DropdownMenuItem key={target} onSelect={() => onMove(task, target)}>
                    <span className="capitalize">{target}</span>
                  </DropdownMenuItem>
                ))}
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--muse-border)]/70 pt-2.5 text-xs text-[var(--muse-text-muted)]">
        <div className="flex items-center gap-2 min-w-0">
          {task.assignee ? (
            <>
              <CompanionArtwork
                name={companion?.displayName ?? task.assignee}
                seed={task.assignee}
                src={companion?.avatarDataUrl}
                size="xs"
              />
              <span className="truncate">{companion?.displayName ?? task.assignee}</span>
            </>
          ) : (
            <span>Unassigned</span>
          )}
        </div>

        <div className="flex items-center gap-3 tabular-nums">
          {task.progressTotal ? (
            <span className="inline-flex items-center gap-1">
              <CheckSquare className="h-3.5 w-3.5" aria-hidden="true" />
              {task.progressDone ?? 0}/{task.progressTotal}
            </span>
          ) : null}
          <span className="inline-flex items-center gap-1">
            <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
            {task.commentCount}
          </span>
        </div>
      </div>
    </div>
  );
}

interface SwimlaneColumnProps {
  column: string;
  count: number;
  children: ReactNode;
}

function SwimlaneColumn({ column, count, children }: SwimlaneColumnProps) {
  const { setNodeRef, isOver } = useDroppable({ id: column });
  const isLocked = KanbanWorkflow.lockedColumns.has(column.toLowerCase());

  return (
    <div
      ref={setNodeRef}
      className={cn(
        'flex w-72 shrink-0 flex-col rounded-[var(--muse-radius-xl)] border p-3 transition-colors',
        isOver && !isLocked
          ? 'border-[var(--brand-violet-500)] bg-[var(--brand-violet-600)]/10'
          : 'border-[var(--muse-border)] bg-[var(--muse-surface)]',
      )}
    >
      <div className="mb-3 flex items-center justify-between px-1">
        <span className="text-xs font-semibold uppercase tracking-wider text-[var(--muse-text-secondary)]">
          {column}
        </span>
        <span className="rounded-full bg-[var(--muse-pill-solid)] px-2 py-0.5 text-xs font-semibold tabular-nums text-[var(--muse-text-secondary)]">
          {count}
        </span>
      </div>
      <div className="flex flex-1 flex-col gap-2.5">{children}</div>
    </div>
  );
}

export function KanbanBoardView({ onOpenChat }: KanbanBoardViewProps) {
  const boards = useStore($kanbanBoards);
  const selectedBoardSlug = useStore($selectedBoardSlug);
  const allTasks = useStore($kanbanTasks);
  const companions = useStore($companions);

  const [assigneeFilter, setAssigneeFilter] = useState<string>('all');
  const [columnFilter, setColumnFilter] = useState<string | null>(null);
  const [desktopSwimlanes, setDesktopSwimlanes] = useState<boolean>(true);
  const [newCardOpen, setNewCardOpen] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const boardTasks = useMemo(
    () => allTasks.filter((t) => t.boardSlug === selectedBoardSlug),
    [allTasks, selectedBoardSlug],
  );

  const columns = useMemo(() => {
    const present = new Set<string>(DEFAULT_COLUMNS);
    for (const task of boardTasks) {
      if (task.status) present.add(task.status.toLowerCase());
    }
    return Array.from(present);
  }, [boardTasks]);

  const assigneeFilteredTasks = useMemo(
    () =>
      assigneeFilter === 'all'
        ? boardTasks
        : boardTasks.filter((t) => t.assignee === assigneeFilter),
    [boardTasks, assigneeFilter],
  );

  const activeCount = useMemo(
    () =>
      assigneeFilteredTasks.filter(
        (t) => t.status.toLowerCase() !== 'done' && t.status.toLowerCase() !== 'archived',
      ).length,
    [assigneeFilteredTasks],
  );

  // Default to 'active' when there are active cards; fall back to 'all' when only done cards exist.
  const effectiveColumnFilter =
    columnFilter ?? (activeCount === 0 && assigneeFilteredTasks.length > 0 ? 'all' : 'active');

  const visibleTasks = useMemo(() => {
    if (effectiveColumnFilter === 'all') return assigneeFilteredTasks;
    if (effectiveColumnFilter === 'active') {
      return assigneeFilteredTasks.filter(
        (t) => t.status.toLowerCase() !== 'done' && t.status.toLowerCase() !== 'archived',
      );
    }
    return assigneeFilteredTasks.filter((t) => t.status.toLowerCase() === effectiveColumnFilter);
  }, [assigneeFilteredTasks, effectiveColumnFilter]);

  const swimlaneColumns = useMemo(() => {
    if (effectiveColumnFilter === 'active') {
      return columns.filter((col) => col !== 'done' && col !== 'archived');
    }
    if (effectiveColumnFilter === 'all') {
      if (activeCount === 0 && assigneeFilteredTasks.length > 0) {
        const nonEmpty = columns.filter((col) =>
          assigneeFilteredTasks.some((t) => t.status.toLowerCase() === col),
        );
        return nonEmpty.length > 0 ? nonEmpty : columns;
      }
      return columns;
    }
    return columns.filter((col) => col === effectiveColumnFilter);
  }, [columns, effectiveColumnFilter, activeCount, assigneeFilteredTasks]);

  const selectedTask = useMemo(
    () => boardTasks.find((t) => t.taskId === selectedTaskId) ?? null,
    [boardTasks, selectedTaskId],
  );

  const companionByProfile = useMemo(
    () => new Map(companions.map((c) => [c.profileName, c])),
    [companions],
  );

  const handleMove = async (task: KanbanTaskRow, targetStatus: string) => {
    const allowed = KanbanWorkflow.moveTargets(task.status, columns);
    if (!allowed.includes(targetStatus)) {
      showToast({
        title: `Cannot move from ${task.status} to ${targetStatus}`,
        description: 'This column transition is managed by the server workflow.',
        variant: 'warning',
      });
      return;
    }
    try {
      await moveKanbanTask(task.taskId, targetStatus, task.boardSlug);
      showToast({ title: `Moved "${task.title}" to ${targetStatus}`, variant: 'success' });
    } catch (err: unknown) {
      showToast({
        title: 'Failed to move card',
        description: err instanceof Error ? err.message : undefined,
        variant: 'danger',
      });
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over) return;
    const targetColumn = String(over.id);
    const draggedTask = boardTasks.find((t) => t.taskId === String(active.id));
    if (!draggedTask || draggedTask.status.toLowerCase() === targetColumn.toLowerCase()) return;
    void handleMove(draggedTask, targetColumn);
  };

  const handleDiscuss = async (task: KanbanTaskRow) => {
    const profile = task.assignee ?? companions[0]?.profileName ?? 'default';
    try {
      const sessionKey = await createSideChat(profile, `Card: ${task.title}`);
      void sendMessage(
        profile,
        sessionKey,
        `Let's discuss "${task.title}" (${task.status}).\n\n${task.body ?? ''}`,
      );
      onOpenChat?.(profile, sessionKey);
    } catch (err: unknown) {
      showToast({
        title: 'Could not open chat',
        description: err instanceof Error ? err.message : undefined,
        variant: 'danger',
      });
    }
  };

  return (
    <div className="space-y-4">
      {/* Toolbar: Board switcher, Assignee filter, Layout toggle, + New Card */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Select Kanban board"
            value={selectedBoardSlug}
            onChange={(e) => void selectBoard(e.target.value)}
            className="min-h-11 rounded-full border border-[var(--muse-border)] bg-[var(--muse-card)] px-4 text-sm font-medium text-[var(--muse-text-primary)]"
          >
            {boards.map((b) => {
              const slug = b.slug ?? b.name ?? 'default';
              return (
                <option key={slug} value={slug}>
                  {b.name ?? b.title ?? slug}
                </option>
              );
            })}
            {boards.length === 0 ? <option value={selectedBoardSlug}>Default Board</option> : null}
          </select>

          <select
            aria-label="Filter by companion assignee"
            value={assigneeFilter}
            onChange={(e) => setAssigneeFilter(e.target.value)}
            className="min-h-11 rounded-full border border-[var(--muse-border)] bg-[var(--muse-card)] px-4 text-sm text-[var(--muse-text-primary)]"
          >
            <option value="all">All Assignees</option>
            {companions.map((c) => (
              <option key={c.profileName} value={c.profileName}>
                {c.displayName}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2">
          {/* Desktop >= 1024px Swimlanes vs Card Grid toggle */}
          <div className="hidden lg:inline-flex rounded-full border border-[var(--muse-border)] bg-[var(--muse-card)] p-1">
            <button
              type="button"
              onClick={() => setDesktopSwimlanes(true)}
              aria-label="Multi-column swimlanes"
              className={cn(
                'inline-flex min-h-11 items-center gap-1.5 rounded-full px-3.5 text-xs font-medium transition-colors cursor-pointer',
                desktopSwimlanes
                  ? 'bg-[var(--brand-violet-600)] text-white'
                  : 'text-[var(--muse-text-secondary)]',
              )}
            >
              <Columns3 className="h-4 w-4" aria-hidden="true" />
              <span>Swimlanes</span>
            </button>
            <button
              type="button"
              onClick={() => setDesktopSwimlanes(false)}
              aria-label="Adaptive card grid"
              className={cn(
                'inline-flex min-h-11 items-center gap-1.5 rounded-full px-3.5 text-xs font-medium transition-colors cursor-pointer',
                !desktopSwimlanes
                  ? 'bg-[var(--brand-violet-600)] text-white'
                  : 'text-[var(--muse-text-secondary)]',
              )}
            >
              <LayoutGrid className="h-4 w-4" aria-hidden="true" />
              <span>Grid</span>
            </button>
          </div>

          <Button variant="primary" size="sm" onClick={() => setNewCardOpen(true)}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            <span>New Card</span>
          </Button>
        </div>
      </div>

      {/* Column Filter Chips */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        <button
          type="button"
          onClick={() => setColumnFilter('active')}
          className={cn(
            'min-h-11 shrink-0 rounded-full border px-3.5 text-xs font-medium tabular-nums transition-colors cursor-pointer',
            effectiveColumnFilter === 'active'
              ? 'border-[var(--brand-violet-500)] bg-[var(--brand-violet-600)] text-white'
              : 'border-[var(--muse-border)] bg-[var(--muse-card)] text-[var(--muse-text-secondary)]',
          )}
        >
          Active ({activeCount})
        </button>
        <button
          type="button"
          onClick={() => setColumnFilter('all')}
          className={cn(
            'min-h-11 shrink-0 rounded-full border px-3.5 text-xs font-medium tabular-nums transition-colors cursor-pointer',
            effectiveColumnFilter === 'all'
              ? 'border-[var(--brand-violet-500)] bg-[var(--brand-violet-600)] text-white'
              : 'border-[var(--muse-border)] bg-[var(--muse-card)] text-[var(--muse-text-secondary)]',
          )}
        >
          All ({assigneeFilteredTasks.length})
        </button>
        {columns.map((col) => {
          const count = assigneeFilteredTasks.filter((t) => t.status.toLowerCase() === col).length;
          return (
            <button
              key={col}
              type="button"
              onClick={() => setColumnFilter(col)}
              className={cn(
                'min-h-11 shrink-0 rounded-full border px-3.5 text-xs font-medium capitalize tabular-nums transition-colors cursor-pointer',
                effectiveColumnFilter === col
                  ? 'border-[var(--brand-violet-500)] bg-[var(--brand-violet-600)] text-white'
                  : 'border-[var(--muse-border)] bg-[var(--muse-card)] text-[var(--muse-text-secondary)]',
              )}
            >
              {col} ({count})
            </button>
          );
        })}
      </div>

      {/* Desktop Swimlanes (lg:block when enabled) */}
      {desktopSwimlanes ? (
        <div className="hidden lg:block">
          <DndContext sensors={sensors} onDragEnd={handleDragEnd}>
            <div className="flex gap-3 overflow-x-auto pb-3">
              {swimlaneColumns.map((col) => {
                const colTasks = assigneeFilteredTasks.filter(
                  (t) => t.status.toLowerCase() === col,
                );
                return (
                  <SwimlaneColumn key={col} column={col} count={colTasks.length}>
                    {colTasks.map((task) => (
                      <KanbanCardItem
                        key={task.taskId}
                        task={task}
                        companion={task.assignee ? companionByProfile.get(task.assignee) : undefined}
                        columns={columns}
                        draggable
                        onSelect={(t) => setSelectedTaskId(t.taskId)}
                        onMove={(t, target) => void handleMove(t, target)}
                        onDiscuss={(t) => void handleDiscuss(t)}
                      />
                    ))}
                    {colTasks.length === 0 ? (
                      <div className="rounded-[var(--muse-radius-md)] border border-dashed border-[var(--muse-border)] p-4 text-center text-xs text-[var(--muse-text-muted)]">
                        Empty
                      </div>
                    ) : null}
                  </SwimlaneColumn>
                );
              })}
            </div>
          </DndContext>
        </div>
      ) : null}

      {/* Adaptive Card Grid (always shown on mobile/tablet; shown on desktop when Grid toggled) */}
      <div className={cn(desktopSwimlanes ? 'lg:hidden' : 'block')}>
        {visibleTasks.length === 0 ? (
          <div className="rounded-[var(--muse-radius-xl)] border border-dashed border-[var(--muse-border)] p-10 text-center text-sm text-[var(--muse-text-secondary)]">
            No Kanban cards match the current filter.
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {visibleTasks.map((task) => (
              <KanbanCardItem
                key={task.taskId}
                task={task}
                companion={task.assignee ? companionByProfile.get(task.assignee) : undefined}
                columns={columns}
                onSelect={(t) => setSelectedTaskId(t.taskId)}
                onMove={(t, target) => void handleMove(t, target)}
                onDiscuss={(t) => void handleDiscuss(t)}
              />
            ))}
          </div>
        )}
      </div>

      <NewKanbanCardModal
        open={newCardOpen}
        onOpenChange={setNewCardOpen}
        columns={columns}
        boardSlug={selectedBoardSlug}
      />

      <KanbanCardDetailDrawer
        task={selectedTask}
        columns={columns}
        onClose={() => setSelectedTaskId(null)}
        onDiscussInChat={onOpenChat}
      />
    </div>
  );
}
