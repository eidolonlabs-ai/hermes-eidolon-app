import { useStore } from '@nanostores/react';
import { EyeOff } from 'lucide-react';
import { useSyncExternalStore } from 'react';

import { $preferences } from '@/store';

function subscribeWindowActive(callback: () => void): () => void {
  window.addEventListener('blur', callback);
  window.addEventListener('focus', callback);
  document.addEventListener('visibilitychange', callback);
  return () => {
    window.removeEventListener('blur', callback);
    window.removeEventListener('focus', callback);
    document.removeEventListener('visibilitychange', callback);
  };
}

function getWindowActive(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus();
}

/**
 * Covers the app while its window is in the background, so chats are not
 * readable in window switchers, screen shares or over a shoulder.
 */
export function PrivacyVeil() {
  const enabled = useStore($preferences).privacyVeilEnabled;
  const active = useSyncExternalStore(subscribeWindowActive, getWindowActive, () => true);

  if (!enabled || active) return null;

  return (
    <div
      aria-hidden="true"
      className="fixed inset-0 z-[90] flex flex-col items-center justify-center gap-3 bg-[var(--muse-bg)]/80 text-[var(--muse-text-secondary)] backdrop-blur-2xl"
    >
      <EyeOff className="h-8 w-8" />
      <p className="text-sm">Hidden while in the background</p>
    </div>
  );
}
