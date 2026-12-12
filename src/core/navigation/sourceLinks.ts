import type { MessageRole, MessageSourceInfo, SourceLinkRef } from '../model/documentModel';

export const EXPORTINO_HASH_PREFIX = 'exportino-msg=';

export interface ParsedSourceTarget {
  messageId: string;
  role?: MessageRole;
  index?: number;
  snippet?: string;
}

/**
 * Validates that a URL is an http(s) URL safe to emit in links.
 */
export function isSafeHttpUrl(rawUrl: string | null | undefined): rawUrl is string {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Returns true when a URL points to a live ChatGPT conversation or host.
 */
export function isChatGptUrl(rawUrl: string | null | undefined): rawUrl is string {
  if (!isSafeHttpUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    return /^(chatgpt\.com|chat\.openai\.com)$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Normalizes a conversation URL to its origin + pathname (stripping any existing hash/query noise).
 */
export function getConversationBaseUrl(rawUrl: string | null | undefined): string | null {
  if (!isSafeHttpUrl(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

/**
 * Extracts a clean, concise text snippet for resilient fallback matching if a ChatGPT message's
 * DOM ID changes across sessions or reloads.
 */
export function extractConciseSnippet(rawText: string, maxLen = 80): string | undefined {
  const normalized = rawText.replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  if (normalized.length <= maxLen) return normalized;
  return normalized.slice(0, maxLen).trim();
}

/**
 * Builds a ChatGPT deep-link URL using a hash fragment (`#exportino-msg=...`) so ChatGPT's
 * backend ignores it and always opens the conversation cleanly, while Exportino's content script
 * reads the target metadata to locate, scroll to, and highlight the exact prompt or response.
 */
export function buildMessageDeepLinkUrl(params: {
  conversationUrl: string;
  messageId: string;
  role: MessageRole;
  index?: number;
  snippet?: string;
}): string | null {
  if (!isSafeHttpUrl(params.conversationUrl)) return null;
  try {
    const parsed = new URL(params.conversationUrl);
    const hashParams = new URLSearchParams();
    hashParams.set('exportino-msg', params.messageId);
    if (params.role && params.role !== 'unknown') {
      hashParams.set('role', params.role);
    }
    if (typeof params.index === 'number' && Number.isFinite(params.index) && params.index >= 0) {
      hashParams.set('idx', String(Math.floor(params.index)));
    }
    const cleanSnippet = params.snippet ? extractConciseSnippet(params.snippet, 72) : undefined;
    if (cleanSnippet) {
      hashParams.set('q', cleanSnippet);
    }
    parsed.hash = hashParams.toString();
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Parses an `#exportino-msg=...` hash string or full URL into a structured navigation target.
 */
export function parseMessageDeepLinkHash(hashOrUrl: string | null | undefined): ParsedSourceTarget | null {
  if (!hashOrUrl) return null;
  let fragment = hashOrUrl.trim();
  const hashIdx = fragment.indexOf('#');
  if (hashIdx >= 0) {
    fragment = fragment.slice(hashIdx + 1);
  }
  if (!fragment || !fragment.includes(EXPORTINO_HASH_PREFIX)) {
    return null;
  }

  try {
    const params = new URLSearchParams(fragment);
    const messageId = params.get('exportino-msg')?.trim();
    if (!messageId) return null;

    const rawRole = params.get('role')?.trim().toLowerCase();
    const role: MessageRole | undefined =
      rawRole === 'user' || rawRole === 'assistant' ? rawRole : undefined;

    const rawIdx = params.get('idx');
    const parsedIdx = rawIdx !== null ? parseInt(rawIdx, 10) : NaN;
    const index = !Number.isNaN(parsedIdx) && parsedIdx >= 0 ? parsedIdx : undefined;

    const snippet = params.get('q')?.trim() || undefined;

    return { messageId, role, index, snippet };
  } catch {
    return null;
  }
}

/**
 * Converts a MessageSourceInfo + role + raw text into a format-independent SourceLinkRef
 * when a navigable ChatGPT conversation URL is available.
 */
export function buildSourceLinkRef(
  source: MessageSourceInfo | undefined,
  role: MessageRole,
  fallbackRawText?: string
): SourceLinkRef | null {
  if (!source?.conversationUrl || !isChatGptUrl(source.conversationUrl)) {
    return null;
  }
  const snippet = source.snippet ?? (fallbackRawText ? extractConciseSnippet(fallbackRawText, 72) : undefined);
  const deepLinkUrl = buildMessageDeepLinkUrl({
    conversationUrl: source.conversationUrl,
    messageId: source.originalMessageId,
    role,
    index: source.originalIndex,
    snippet,
  });
  if (!deepLinkUrl) return null;

  return {
    role,
    conversationId: source.conversationId,
    conversationTitle: source.conversationTitle,
    conversationUrl: getConversationBaseUrl(source.conversationUrl) ?? source.conversationUrl,
    messageId: source.originalMessageId,
    messageIndex: source.originalIndex,
    snippet,
    deepLinkUrl,
  };
}
