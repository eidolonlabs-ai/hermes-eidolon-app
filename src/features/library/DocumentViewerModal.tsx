import DOMPurify from 'dompurify';
import { Code2, Copy, Download, Eye, FileText } from 'lucide-react';
import { useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  showToast,
} from '@/components/ui';
import { cn } from '@/lib/utils/cn';

export interface DocumentViewerModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  pathOrUrl: string;
  content: string;
}

export function DocumentViewerModal({
  open,
  onOpenChange,
  title,
  pathOrUrl,
  content,
}: DocumentViewerModalProps) {
  const isMarkdown = /\.(?:md|markdown)$/i.test(pathOrUrl) || /\.(?:md|markdown)$/i.test(title);
  const [mode, setMode] = useState<'rendered' | 'source'>(isMarkdown ? 'rendered' : 'source');

  const safeContent = useMemo(() => DOMPurify.sanitize(content), [content]);

  const formattedJson = useMemo(() => {
    if (!/\.json$/i.test(pathOrUrl) && !/\.json$/i.test(title)) return content;
    try {
      return JSON.stringify(JSON.parse(content), null, 2);
    } catch {
      return content;
    }
  }, [content, pathOrUrl, title]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      showToast({ title: 'Copied document content', variant: 'success' });
    } catch {
      showToast({ title: 'Clipboard unavailable', variant: 'warning' });
    }
  };

  const handleDownload = () => {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = title.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'document.txt';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="xl" className="flex max-h-[90vh] flex-col gap-4">
        <DialogHeader className="mb-0">
          <DialogTitle className="flex items-center gap-2 truncate">
            <FileText className="h-5 w-5 text-[var(--brand-violet-500)]" aria-hidden="true" />
            <span className="truncate">{title}</span>
          </DialogTitle>
          <DialogDescription className="truncate font-mono text-xs">
            {pathOrUrl}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            role="group"
            aria-label="Document view mode"
            className="inline-flex rounded-full border border-[var(--muse-border)] bg-[var(--muse-card)] p-1"
          >
            <button
              type="button"
              onClick={() => setMode('rendered')}
              className={cn(
                'inline-flex min-h-11 items-center gap-1.5 rounded-full px-3.5 text-xs font-medium transition-colors cursor-pointer',
                mode === 'rendered'
                  ? 'bg-[var(--brand-violet-600)] text-white'
                  : 'text-[var(--muse-text-secondary)]',
              )}
            >
              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Rendered</span>
            </button>
            <button
              type="button"
              onClick={() => setMode('source')}
              className={cn(
                'inline-flex min-h-11 items-center gap-1.5 rounded-full px-3.5 text-xs font-medium transition-colors cursor-pointer',
                mode === 'source'
                  ? 'bg-[var(--brand-violet-600)] text-white'
                  : 'text-[var(--muse-text-secondary)]',
              )}
            >
              <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Source</span>
            </button>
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

        <div className="min-h-[260px] flex-1 overflow-y-auto rounded-[var(--muse-radius-lg)] border border-[var(--muse-border)] bg-[var(--muse-bg)] p-5">
          {mode === 'rendered' && isMarkdown ? (
            <article className="prose prose-sm max-w-none dark:prose-invert prose-headings:text-[var(--muse-text-primary)] prose-p:text-[var(--muse-text-secondary)] prose-a:text-[var(--brand-violet-500)] prose-code:text-[var(--muse-text-primary)]">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{safeContent}</ReactMarkdown>
            </article>
          ) : (
            <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-[var(--muse-text-primary)]">
              {mode === 'rendered' ? formattedJson : content}
            </pre>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
