import { Plus, Shield, Trash2 } from 'lucide-react';
import { useState } from 'react';

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui';
import { validateCustomHeaders } from '@/lib/protocol/address-parser';

interface HeaderRow {
  readonly id: string;
  key: string;
  value: string;
}

export interface ServerSecurityModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialHeaders: Readonly<Record<string, string>>;
  onSave: (headers: Record<string, string>) => void;
}

function toRows(headers: Readonly<Record<string, string>>): HeaderRow[] {
  const entries = Object.entries(headers);
  if (entries.length === 0) {
    return [{ id: 'row-0', key: '', value: '' }];
  }
  return entries.map(([key, value], idx) => ({
    id: `row-${idx}-${key}`,
    key,
    value,
  }));
}

export function ServerSecurityModal({
  open,
  onOpenChange,
  initialHeaders,
  onSave,
}: ServerSecurityModalProps) {
  const [rows, setRows] = useState<HeaderRow[]>(() => toRows(initialHeaders));
  const [errors, setErrors] = useState<string[]>([]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setRows(toRows(initialHeaders));
      setErrors([]);
    }
    onOpenChange(nextOpen);
  };

  const handleAddRow = () => {
    setRows((prev) => [...prev, { id: `row-${Date.now()}-${prev.length}`, key: '', value: '' }]);
  };

  const handleUpdateRow = (id: string, field: 'key' | 'value', nextValue: string) => {
    setRows((prev) =>
      prev.map((row) => (row.id === id ? { ...row, [field]: nextValue } : row)),
    );
    setErrors([]);
  };

  const handleRemoveRow = (id: string) => {
    setRows((prev) => {
      const next = prev.filter((row) => row.id !== id);
      return next.length > 0 ? next : [{ id: `row-${Date.now()}`, key: '', value: '' }];
    });
    setErrors([]);
  };

  const handleSave = () => {
    const rawHeaders: Record<string, string> = {};
    for (const row of rows) {
      if (!row.key.trim() && !row.value.trim()) continue;
      rawHeaders[row.key] = row.value;
    }

    const result = validateCustomHeaders(rawHeaders);
    if (!result.valid) {
      setErrors(result.errors);
      return;
    }

    onSave(result.sanitized);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Shield className="h-5 w-5 text-[var(--brand-violet-500)]" aria-hidden="true" />
            TLS, mTLS &amp; Proxy Headers
          </DialogTitle>
          <DialogDescription>
            Configure optional reverse-proxy headers (such as Cloudflare Access service tokens)
            and review browser TLS / mTLS requirements.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          {/* Custom Proxy Headers */}
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--muse-text-primary)]">
                Custom Proxy Headers
              </h3>
              <Button variant="secondary" size="sm" onClick={handleAddRow}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                Add Header
              </Button>
            </div>

            <div className="space-y-2">
              {rows.map((row, idx) => (
                <div key={row.id} className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <input
                    type="text"
                    value={row.key}
                    onChange={(e) => handleUpdateRow(row.id, 'key', e.target.value)}
                    placeholder={idx === 0 ? 'CF-Access-Client-Id' : 'Header name'}
                    aria-label={`Header name ${idx + 1}`}
                    className="min-h-11 flex-1 rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] px-3 text-sm text-[var(--muse-text-primary)] placeholder:text-[var(--muse-text-muted)] focus:border-[var(--brand-violet-500)] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={row.value}
                    onChange={(e) => handleUpdateRow(row.id, 'value', e.target.value)}
                    placeholder={idx === 0 ? 'Header value' : 'Value'}
                    aria-label={`Header value ${idx + 1}`}
                    className="min-h-11 flex-1 rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-card)] px-3 text-sm text-[var(--muse-text-primary)] placeholder:text-[var(--muse-text-muted)] focus:border-[var(--brand-violet-500)] focus:outline-none"
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => handleRemoveRow(row.id)}
                    aria-label={`Remove header ${idx + 1}`}
                  >
                    <Trash2 className="h-4 w-4 text-[var(--muse-text-secondary)]" aria-hidden="true" />
                  </Button>
                </div>
              ))}
            </div>

            <p className="text-xs text-[var(--muse-text-muted)]">
              Reserved headers (Authorization, Cookie, Host, X-Hermes-Session-Token, Sec-WebSocket-*)
              are blocked automatically.
            </p>

            {errors.length > 0 && (
              <div
                role="alert"
                className="rounded-[var(--muse-radius-md)] border border-[var(--status-red-500)]/40 bg-[var(--status-red-500)]/10 p-3 text-xs text-[var(--status-red-500)]"
              >
                {errors.map((err) => (
                  <p key={err}>{err}</p>
                ))}
              </div>
            )}
          </section>

          {/* Browser OS-Managed mTLS */}
          <section className="rounded-[var(--muse-radius-lg)] border border-[var(--muse-border)] bg-[var(--muse-card)] p-4 space-y-2">
            <h3 className="text-sm font-semibold text-[var(--muse-text-primary)]">
              Client Certificates (mTLS) in Browsers
            </h3>
            <p className="text-xs leading-relaxed text-[var(--muse-text-secondary)]">
              Web browsers cannot pass raw <code className="font-mono">.p12</code> files from
              JavaScript. Instead, install your client certificate in your OS trust store (macOS
              Keychain Access, Windows Certificate Manager, Linux NSS, or iOS/Android Profile) —
              your browser will present it automatically during the TLS handshake.
            </p>
          </section>

          {/* Reverse Proxy CORS & WebSocket Origin */}
          <section className="rounded-[var(--muse-radius-lg)] border border-[var(--muse-border)] bg-[var(--muse-card)] p-4 space-y-2">
            <h3 className="text-sm font-semibold text-[var(--muse-text-primary)]">
              Direct Static PWA &amp; Reverse-Proxy Setup
            </h3>
            <p className="text-xs leading-relaxed text-[var(--muse-text-secondary)]">
              When connecting from a hosted static PWA without the local Node relay, configure your
              reverse proxy (Caddy/Nginx) to allow this app&apos;s origin and forward WebSocket
              upgrades cleanly:
            </p>
            <pre className="overflow-x-auto rounded-[var(--muse-radius-md)] border border-[var(--muse-border)] bg-[var(--muse-bg)] p-3 font-mono text-[11px] leading-relaxed text-[var(--muse-text-secondary)]">
{`header Access-Control-Allow-Origin "https://app.hermes.eidolonlabs.ai"
header Access-Control-Allow-Headers "Authorization, Content-Type, X-Hermes-Session-Token"
reverse_proxy 127.0.0.1:9120 {
  header_up Origin http://127.0.0.1:9120
}`}
            </pre>
          </section>
        </div>

        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" onClick={handleSave}>
            Save Security Settings
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
