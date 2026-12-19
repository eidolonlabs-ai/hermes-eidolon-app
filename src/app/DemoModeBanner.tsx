import { useStore } from '@nanostores/react';
import { Plug, Sparkles } from 'lucide-react';

import { Button } from '@/components/ui';
import { $activeServer } from '@/store';

export interface DemoModeBannerProps {
  onSwitchDemo: () => void;
  onConnectServer: () => void;
}

export function DemoModeBanner({ onSwitchDemo, onConnectServer }: DemoModeBannerProps) {
  const activeServer = useStore($activeServer);

  if (!activeServer?.isDemo) {
    return null;
  }

  return (
    <div
      role="region"
      aria-label="Demo mode banner"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--brand-violet-600)]/30 bg-[var(--brand-violet-900)]/25 px-3 py-1.5 text-sm text-[var(--muse-text-primary)]"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Sparkles className="h-4 w-4 shrink-0 text-[var(--brand-violet-500)]" aria-hidden="true" />
        <span className="truncate font-medium">Demo · {activeServer.name}</span>
      </div>
      <div className="flex items-center gap-2">
        <Button
          variant="pill"
          size="sm"
          onClick={onSwitchDemo}
          className="h-9 min-h-11 px-3 text-xs"
        >
          Switch Demo
        </Button>
        <Button
          variant="primary"
          size="sm"
          onClick={onConnectServer}
          className="h-9 min-h-11 px-3 text-xs"
        >
          <Plug className="h-3.5 w-3.5" aria-hidden="true" />
          Connect
        </Button>
      </div>
    </div>
  );
}
