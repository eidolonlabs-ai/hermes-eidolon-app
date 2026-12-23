import { useStore } from '@nanostores/react';
import {
  Bell,
  Briefcase,
  CalendarClock,
  FolderOpen,
  MessageSquare,
  Mic,
  Search,
  Settings,
  Users,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import {
  CompanionArtwork,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui';
import { cn } from '@/lib/utils/cn';
import { $companions, $rooms } from '@/store';

export interface CommandPaletteModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectAgent: (profileName: string) => void;
  onSelectRoom: (roomId: string) => void;
  onNavigateTab: (tab: 'chats' | 'work' | 'library' | 'search', workSubtab?: 'board' | 'inbox' | 'schedules') => void;
  onOpenCreateRoom: () => void;
  onOpenVoice: () => void;
  onOpenAttention: () => void;
  onOpenSettings: () => void;
}

interface PaletteItem {
  readonly id: string;
  readonly group: 'Agents' | 'Group Rooms' | 'Navigate' | 'Actions';
  readonly label: string;
  readonly subtitle?: string;
  readonly keywords: string;
  readonly icon: ReactNode;
  readonly onSelect: () => void;
}

export function CommandPaletteModal({
  open,
  onOpenChange,
  onSelectAgent,
  onSelectRoom,
  onNavigateTab,
  onOpenCreateRoom,
  onOpenVoice,
  onOpenAttention,
  onOpenSettings,
}: CommandPaletteModalProps) {
  const companions = useStore($companions);
  const rooms = useStore($rooms);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setQuery('');
      setActiveIndex(0);
    }
    onOpenChange(nextOpen);
  };

  const items = useMemo<readonly PaletteItem[]>(() => {
    const closeAnd = (fn: () => void) => () => {
      onOpenChange(false);
      fn();
    };

    const agentItems: PaletteItem[] = companions.map((c) => ({
      id: `agent:${c.profileName}`,
      group: 'Agents',
      label: c.displayName,
      subtitle: c.description?.trim() || `@${c.profileName}`,
      keywords: `${c.displayName} ${c.profileName} ${c.description ?? ''} agent chat`.toLowerCase(),
      icon: (
        <CompanionArtwork
          name={c.displayName}
          src={c.avatarDataUrl}
          size="xs"
        />
      ),
      onSelect: closeAnd(() => onSelectAgent(c.profileName)),
    }));

    const roomItems: PaletteItem[] = rooms.map((r) => ({
      id: `room:${r.room_id}`,
      group: 'Group Rooms',
      label: r.name,
      subtitle: `${r.members.length} agents`,
      keywords: `${r.name} ${r.members.map((m) => m.display_name ?? m.profile ?? m.member_id ?? '').join(' ')} room group`.toLowerCase(),
      icon: <Users className="h-4 w-4 text-[var(--brand-violet-500)]" aria-hidden="true" />,
      onSelect: closeAnd(() => onSelectRoom(r.room_id)),
    }));

    const navItems: PaletteItem[] = [
      {
        id: 'nav:chats',
        group: 'Navigate',
        label: 'Chats & Your Team',
        subtitle: 'Direct chats and Group Rooms',
        keywords: 'chats team agents home'.toLowerCase(),
        icon: <MessageSquare className="h-4 w-4 text-[var(--muse-text-secondary)]" aria-hidden="true" />,
        onSelect: closeAnd(() => onNavigateTab('chats')),
      },
      {
        id: 'nav:board',
        group: 'Navigate',
        label: 'Kanban Work Board',
        subtitle: 'Track tasks across your agents',
        keywords: 'work board kanban tasks cards'.toLowerCase(),
        icon: <Briefcase className="h-4 w-4 text-[var(--muse-text-secondary)]" aria-hidden="true" />,
        onSelect: closeAnd(() => onNavigateTab('work', 'board')),
      },
      {
        id: 'nav:schedules',
        group: 'Navigate',
        label: 'Cron Jobs & Schedules',
        subtitle: 'Automated routines and briefings',
        keywords: 'schedules cron routines briefings jobs'.toLowerCase(),
        icon: <CalendarClock className="h-4 w-4 text-[var(--muse-text-secondary)]" aria-hidden="true" />,
        onSelect: closeAnd(() => onNavigateTab('work', 'schedules')),
      },
      {
        id: 'nav:library',
        group: 'Navigate',
        label: 'Media & Files Library',
        subtitle: 'Images, files, and links from recent chats',
        keywords: 'library media files links images'.toLowerCase(),
        icon: <FolderOpen className="h-4 w-4 text-[var(--muse-text-secondary)]" aria-hidden="true" />,
        onSelect: closeAnd(() => onNavigateTab('library')),
      },
      {
        id: 'nav:search',
        group: 'Navigate',
        label: 'Global Search',
        subtitle: 'Search across messages, agents, and library',
        keywords: 'search find messages'.toLowerCase(),
        icon: <Search className="h-4 w-4 text-[var(--muse-text-secondary)]" aria-hidden="true" />,
        onSelect: closeAnd(() => onNavigateTab('search')),
      },
    ];

    const actionItems: PaletteItem[] = [
      {
        id: 'action:room',
        group: 'Actions',
        label: 'Create Group Room',
        subtitle: 'Bring 2–6 agents into one thread',
        keywords: 'new create room group multi-agent'.toLowerCase(),
        icon: <Users className="h-4 w-4 text-[var(--brand-violet-500)]" aria-hidden="true" />,
        onSelect: closeAnd(onOpenCreateRoom),
      },
      {
        id: 'action:voice',
        group: 'Actions',
        label: 'Start Ambient Voice',
        subtitle: 'Hands-free voice conversation (⇧⌘V)',
        keywords: 'voice speak talk microphone ambient'.toLowerCase(),
        icon: <Mic className="h-4 w-4 text-[var(--accent-amber-500)]" aria-hidden="true" />,
        onSelect: closeAnd(onOpenVoice),
      },
      {
        id: 'action:attention',
        group: 'Actions',
        label: 'Open Activity & Approvals',
        subtitle: 'Pending decisions, active runs, and unread inbox',
        keywords: 'approvals attention notifications decisions bell'.toLowerCase(),
        icon: <Bell className="h-4 w-4 text-[var(--accent-amber-500)]" aria-hidden="true" />,
        onSelect: closeAnd(onOpenAttention),
      },
      {
        id: 'action:settings',
        group: 'Actions',
        label: 'Open Settings',
        subtitle: 'Servers, notifications, voice, appearance, and diagnostics',
        keywords: 'settings preferences theme servers'.toLowerCase(),
        icon: <Settings className="h-4 w-4 text-[var(--muse-text-secondary)]" aria-hidden="true" />,
        onSelect: closeAnd(onOpenSettings),
      },
    ];

    return [...agentItems, ...roomItems, ...navItems, ...actionItems];
  }, [
    companions,
    rooms,
    onOpenChange,
    onSelectAgent,
    onSelectRoom,
    onNavigateTab,
    onOpenCreateRoom,
    onOpenVoice,
    onOpenAttention,
    onOpenSettings,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        (item.subtitle?.toLowerCase().includes(q) ?? false) ||
        item.keywords.includes(q),
    );
  }, [items, query]);

  const clampedActiveIndex =
    filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (filtered.length === 0 ? 0 : (prev + 1) % filtered.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) =>
        filtered.length === 0 ? 0 : (prev - 1 + filtered.length) % filtered.length,
      );
    } else if (e.key === 'Enter') {
      const selected = filtered[clampedActiveIndex];
      if (selected) {
        e.preventDefault();
        selected.onSelect();
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent size="md" className="p-0 overflow-hidden">
        <DialogHeader className="sr-only">
          <DialogTitle>Quick Switcher</DialogTitle>
          <DialogDescription>
            Jump to an agent, group room, workspace tab, or action.
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-2.5 border-b border-[var(--muse-border)] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-[var(--muse-text-muted)]" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder="Jump to agent, room, board, or action…"
            aria-label="Quick switcher search"
            className="w-full bg-transparent text-sm text-[var(--muse-text-primary)] placeholder:text-[var(--muse-text-muted)] focus:outline-none"
          />
          <kbd className="hidden rounded border border-[var(--muse-border)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--muse-text-muted)] sm:inline-block">
            ESC
          </kbd>
        </div>

        <div className="max-h-[60vh] overflow-y-auto p-2" role="listbox" aria-label="Quick switcher results">
          {filtered.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-[var(--muse-text-muted)]">
              No matching agents, rooms, or actions.
            </div>
          ) : (
            filtered.map((item, idx) => {
              const isSelected = idx === clampedActiveIndex;
              const prevGroup = idx > 0 ? filtered[idx - 1]?.group : undefined;
              const showGroupHeader = item.group !== prevGroup;
              return (
                <div key={item.id}>
                  {showGroupHeader ? (
                    <div className="px-2.5 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--muse-text-muted)]">
                      {item.group}
                    </div>
                  ) : null}
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={item.onSelect}
                    className={cn(
                      'flex min-h-11 w-full items-center gap-3 rounded-[var(--muse-radius-md)] px-2.5 py-2 text-left transition-colors cursor-pointer',
                      isSelected
                        ? 'bg-[var(--brand-violet-600)]/15 text-[var(--muse-text-primary)]'
                        : 'text-[var(--muse-text-secondary)] hover:bg-[var(--muse-card)]',
                    )}
                  >
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center">
                      {item.icon}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-[var(--muse-text-primary)]">
                        {item.label}
                      </span>
                      {item.subtitle ? (
                        <span className="block truncate text-xs text-[var(--muse-text-muted)]">
                          {item.subtitle}
                        </span>
                      ) : null}
                    </span>
                  </button>
                </div>
              );
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
