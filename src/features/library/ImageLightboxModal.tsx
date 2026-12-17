import { Copy, Download, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { useState, type WheelEvent } from 'react';

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  showToast,
} from '@/components/ui';

export interface ImageLightboxModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  src: string | null;
  title?: string;
  sizeBytes?: number;
}

function formatBytes(bytes?: number): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function clampZoom(next: number): number {
  return Math.min(5, Math.max(1, Number(next.toFixed(2))));
}

export function ImageLightboxModal({
  open,
  onOpenChange,
  src,
  title = 'Image Preview',
  sizeBytes,
}: ImageLightboxModalProps) {
  const [zoom, setZoom] = useState(1);
  const [dimensions, setDimensions] = useState<{ w: number; h: number } | null>(null);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setZoom(1);
      setDimensions(null);
    }
    onOpenChange(nextOpen);
  };

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const delta = event.deltaY < 0 ? 0.35 : -0.35;
    setZoom((prev) => clampZoom(prev + delta));
  };

  const handleDoubleClick = () => {
    setZoom((prev) => (prev > 1 ? 1 : 2.5));
  };

  const handleCopy = async () => {
    if (!src) return;
    try {
      await navigator.clipboard.writeText(src);
      showToast({ title: 'Image link copied', variant: 'success' });
    } catch {
      showToast({ title: 'Clipboard unavailable', variant: 'warning' });
    }
  };

  const handleDownload = () => {
    if (!src) return;
    const link = document.createElement('a');
    link.href = src;
    link.download = title.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'image';
    link.rel = 'noopener noreferrer';
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const formattedSize = formatBytes(sizeBytes);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent size="full" className="flex max-h-[92vh] flex-col gap-3 p-4 sm:p-5">
        <DialogHeader className="mb-0">
          <DialogTitle className="truncate">{title}</DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
            {dimensions ? (
              <span className="rounded-full bg-[var(--muse-pill-solid)] px-2.5 py-0.5">
                {dimensions.w} × {dimensions.h}
              </span>
            ) : null}
            {formattedSize ? (
              <span className="rounded-full bg-[var(--muse-pill-solid)] px-2.5 py-0.5">
                {formattedSize}
              </span>
            ) : null}
            <span className="rounded-full bg-[var(--muse-pill-solid)] px-2.5 py-0.5">
              {Math.round(zoom * 100)}%
            </span>
          </DialogDescription>
        </DialogHeader>

        <div
          onWheel={handleWheel}
          onDoubleClick={handleDoubleClick}
          className="relative flex min-h-[320px] flex-1 items-center justify-center overflow-auto rounded-[var(--muse-radius-lg)] border border-[var(--muse-border)] bg-black/85 p-4"
        >
          {src ? (
            <img
              src={src}
              alt={title}
              onLoad={(e) => {
                setDimensions({
                  w: e.currentTarget.naturalWidth,
                  h: e.currentTarget.naturalHeight,
                });
              }}
              style={{
                transform: `scale(${zoom})`,
                transformOrigin: 'center center',
              }}
              className="max-h-[65vh] max-w-full rounded-md object-contain transition-transform duration-150 select-none"
            />
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Button
              variant="secondary"
              size="icon"
              aria-label="Zoom out"
              disabled={zoom <= 1}
              onClick={() => setZoom((z) => clampZoom(z - 0.5))}
            >
              <ZoomOut className="h-4 w-4" aria-hidden="true" />
            </Button>
            <Button
              variant="secondary"
              size="icon"
              aria-label="Zoom in"
              disabled={zoom >= 5}
              onClick={() => setZoom((z) => clampZoom(z + 0.5))}
            >
              <ZoomIn className="h-4 w-4" aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={zoom === 1}
              onClick={() => setZoom(1)}
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Reset</span>
            </Button>
          </div>

          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => void handleCopy()}>
              <Copy className="h-4 w-4" aria-hidden="true" />
              <span>Copy</span>
            </Button>
            <Button variant="primary" size="sm" onClick={handleDownload}>
              <Download className="h-4 w-4" aria-hidden="true" />
              <span>Download</span>
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
