import { useStore } from '@nanostores/react';
import { MessageSquarePlus, Pin, Search } from 'lucide-react';
import { useMemo, useState } from 'react';

import {
  Button,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui';
import type { CompanionRow, ConversationRow } from '@/lib/db/schema';
import {
  $conversations,
  $streamingPhaseByConversation,
  conversationMapKey,
  createSideChat,
} from '@/store';

export interface SideChatsPeekPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companion: CompanionRow;
  activeSessionKey?: string;
  onSelectChat: (profileName: string, sessionKey: string) => void;
}

export function SideChatsPeekPanel({
  open,
  onOpenChange,
  companion,
  activeSessionKey,
  onSelectChat,
}: SideChatsPeekPanelProps) {
  const conversations = useStore($conversations);
  const streamingPhases = useStore($streamingPhaseByConversation);
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);

  const companionChats = useMemo(() => {
    const q = query.trim().toLowerCase();
    return conversations
      .filter((c) => !c.isRoom && !c.archived && c.profileName === companion.profileName)
      .filter(
        (c) =>
          !q ||
          c.title.toLowerCase().includes(q) ||
          (c.preview?.toLowerCase().includes(q) ?? false),
      )
      .toSorted((a, b) => b.updatedAt - a.updatedAt);
  }, [conversations, companion.profileName, query]);

  const activeNow = useMemo(
    () =>
      companionChats.filter(
        (c) =>
          c.running || Boolean(streamingPhases[conversationMapKey(c.profileName, c.sessionKey)]),
      ),
    [companionChats, streamingPhases],
  );

  const pinned = useMemo(
    () => companionChats.filter((c) => c.pinned && !activeNow.includes(c)),
    [companionChats, activeNow],
  );

  const recent = useMemo(
    () => companionChats.filter((c) => !activeNow.includes(c) && !pinned.includes(c)),
    [companionChats, activeNow, pinned],
  );

  const handleNewChat = async () => {
    setCreating(true);
    try {
      const nextKey = await createSideChat(companion.profileName, 'New Chat');
      onSelectChat(companion.profileName, nextKey);
      onOpenChange(false);
    } finally {
      setCreating(false);
    }
  };

  const renderRow = (conv: ConversationRow) => {
    const mapKey = conversationMapKey(conv.profileName, conv.sessionKey);
    const livePhase = streamingPhases[mapKey];
    const selected = conv.sessionKey === activeSessionKey;

    return (
      <button
        key={conv.sessionKey}
        type="button"
        onClick={() => {
          onSelectChat(conv.profileName, conv.sessionKey);
          onOpenChange(false);
        }}
        className={`flex min-h-14 w-full flex-col gap-0.5 rounded-[var(--muse-radius-md)] border px-3 py-2.5 text-left transition-colors cursor-pointer ${
          selected
            ? 'border-[var(--brand-violet-500)] bg-[var(--brand-violet-600)]/15'
            : 'border-transparent bg-[var(--muse-card)] hover:border-[var(--muse-border)]'
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-sm font-medium text-[var(--muse-text-primary)]">
            {conv.title}
          </span>
          {conv.pinned ? (
            <Pin className="h-3.5 w-3.5 shrink-0 text-[var(--brand-violet-500)]" aria-hidden="true" />
          ) : null}
        </div>
        {livePhase ? (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--status-green-500)]">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--status-green-500)]" />
            {livePhase}
          </span>
        ) : conv.preview ? (
          <span className="truncate text-xs text-[var(--muse-text-secondary)]">
            {conv.preview}
          </span>
        ) : null}
      </button>
    );
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right">
        <SheetHeader>
          <SheetTitle>{companion.displayName}&apos;s Chats</SheetTitle>
          <SheetDescription>Switch threads or start a focused side chat.</SheetDescription>
        </SheetHeader>

        <div className="space-y-4">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--muse-text-muted)]"
                aria-hidden="true"
              />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search threads..."
                aria-label="Search companion chats"
                className="min-h-11 w-full rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] pl-9 pr-3 text-sm text-[var(--muse-text-primary)] placeholder:text-[var(--muse-text-muted)] focus:border-[var(--brand-violet-500)] focus:outline-none"
              />
            </div>
            <Button
              variant="primary"
              size="sm"
              disabled={creating}
              onClick={() => void handleNewChat()}
            >
              <MessageSquarePlus className="h-4 w-4" aria-hidden="true" />
              New
            </Button>
          </div>

          {activeNow.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--status-green-500)]">
                ACTIVE NOW
              </h3>
              <div className="space-y-1.5">{activeNow.map(renderRow)}</div>
            </section>
          )}

          {pinned.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--muse-text-muted)]">
                Pinned
              </h3>
              <div className="space-y-1.5">{pinned.map(renderRow)}</div>
            </section>
          )}

          <section className="space-y-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--muse-text-muted)]">
              Threads ({recent.length})
            </h3>
            {recent.length === 0 ? (
              <p className="rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] p-4 text-center text-xs text-[var(--muse-text-muted)]">
                No matching chats found.
              </p>
            ) : (
              <div className="space-y-1.5">{recent.map(renderRow)}</div>
            )}
          </section>
        </div>
      </SheetContent>
    </Sheet>
  );
}
