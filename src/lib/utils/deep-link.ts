/**
 * Launch links, matching the mobile apps' `hermes://ask|voice|approvals` routes:
 * `/?action=ask&prompt=…`, `/?action=voice`, `/?action=approvals`.
 *
 * Any site can link here, so these only navigate. `ask` fills the composer and
 * never sends; nothing here switches servers or touches credentials.
 */
export type AppDeepLink =
  | { readonly kind: 'ask'; readonly prompt?: string }
  | { readonly kind: 'voice' }
  | { readonly kind: 'approvals' };

const MAX_PROMPT_LENGTH = 4_000;

export function parseDeepLink(search: string): AppDeepLink | null {
  const params = new URLSearchParams(search);
  const action = params.get('action')?.trim().toLowerCase();
  switch (action) {
    case 'ask':
    case 'chat': {
      const prompt = params.get('prompt')?.trim().slice(0, MAX_PROMPT_LENGTH);
      return prompt ? { kind: 'ask', prompt } : { kind: 'ask' };
    }
    case 'share': {
      const prompt = buildSharedPrompt(params);
      return prompt ? { kind: 'ask', prompt } : { kind: 'ask' };
    }
    case 'voice':
      return { kind: 'voice' };
    case 'approvals':
    case 'attention':
      return { kind: 'approvals' };
    default:
      return null;
  }
}

function buildSharedPrompt(params: URLSearchParams): string | undefined {
  const title = params.get('title')?.trim() ?? '';
  const text = params.get('text')?.trim() ?? '';
  const url = params.get('url')?.trim() ?? '';
  const parts: string[] = [];
  if (title) parts.push(title);
  if (text && text !== title) parts.push(text);
  if (url && !text.includes(url) && !title.includes(url)) parts.push(url);
  const combined = parts.join('\n').trim().slice(0, MAX_PROMPT_LENGTH);
  return combined || undefined;
}

let launchLink: AppDeepLink | null | undefined;

function readLaunchLink(): AppDeepLink | null {
  if (launchLink !== undefined) return launchLink;
  if (typeof window === 'undefined') {
    launchLink = null;
    return launchLink;
  }
  launchLink = parseDeepLink(window.location.search);
  if (launchLink) {
    // Drop the link from the address bar so a reload does not replay it.
    const url = new URL(window.location.href);
    url.searchParams.delete('action');
    url.searchParams.delete('prompt');
    url.searchParams.delete('title');
    url.searchParams.delete('text');
    url.searchParams.delete('url');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }
  return launchLink;
}

/** The link the app was opened with, if it has not been acted on yet. */
export function peekLaunchDeepLink(): AppDeepLink | null {
  return readLaunchLink();
}

/** Returns the launch link once; later calls return null. */
export function takeLaunchDeepLink(): AppDeepLink | null {
  const link = readLaunchLink();
  launchLink = null;
  return link;
}
