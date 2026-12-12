import {
  isChatGptUrl,
  parseMessageDeepLinkHash,
  type ParsedSourceTarget,
} from '../core/navigation/sourceLinks';
import {
  uint8ArrayToBase64,
  type ExtensionRequest,
  type ExtensionResponse,
  type ScrollToMessageResponse,
} from './protocol';

interface PendingNavigationEntry {
  target: ParsedSourceTarget;
  url: string;
  expiresAt: number;
}

const PENDING_NAVIGATION_TTL_MS = 60_000;
const pendingNavigations = new Map<number, PendingNavigationEntry>();

const OPENAI_CREDENTIAL_HOSTS = [
  'chatgpt.com',
  'chat.openai.com',
  'oaiusercontent.com',
  'openai.com',
];

function isOpenAiOrigin(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return OPENAI_CREDENTIAL_HOSTS.some((h) => lower === h || lower.endsWith(`.${h}`));
}

function looksLikeHtmlErrorPage(bytes: Uint8Array, mimeType?: string): boolean {
  const mime = mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mime === 'image/svg+xml') return false;
  if (mime.startsWith('image/')) return false;

  const head = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.slice(0, 256))
    .trimStart()
    .toLowerCase();
  return (
    mime === 'text/html' ||
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<head')
  );
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 15000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAssetBytesResilient(url: string): Promise<{
  bytes: Uint8Array;
  mimeType?: string;
}> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported asset URL protocol: ${parsed.protocol}`);
  }

  const acceptHeader = 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8';
  const openAiHost = isOpenAiOrigin(parsed.hostname);

  const attempts: RequestInit[] = openAiHost
    ? [
        { credentials: 'include', redirect: 'follow', headers: { Accept: acceptHeader } },
        {
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'follow',
          headers: { Accept: acceptHeader },
        },
      ]
    : [
        {
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'follow',
          headers: { Accept: acceptHeader },
        },
        {
          credentials: 'omit',
          referrerPolicy: 'origin',
          redirect: 'follow',
          headers: { Accept: acceptHeader },
        },
        {
          credentials: 'include',
          redirect: 'follow',
          headers: { Accept: acceptHeader },
        },
      ];

  let lastError = 'Failed to fetch asset';

  for (const init of attempts) {
    try {
      const response = await fetchWithTimeout(parsed.href, init);
      if (!response.ok) {
        lastError = `HTTP ${response.status} ${response.statusText || ''}`.trim();
        continue;
      }

      const buffer = await response.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const mimeType = response.headers.get('content-type') ?? undefined;

      if (bytes.byteLength === 0) {
        lastError = 'Empty 0-byte response';
        continue;
      }

      if (looksLikeHtmlErrorPage(bytes, mimeType)) {
        lastError = `Remote host returned HTML (${mimeType || 'text/html'}) instead of image data`;
        continue;
      }

      return { bytes, mimeType };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  throw new Error(lastError);
}

function configureSidePanelBehavior(): void {
  if (!chrome.sidePanel?.setPanelBehavior) return;
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => {
      // Ignore if sidePanel API is unavailable in the current browser version
    });
}

configureSidePanelBehavior();

chrome.runtime.onInstalled.addListener(() => {
  configureSidePanelBehavior();
});

chrome.runtime.onStartup.addListener(() => {
  configureSidePanelBehavior();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const candidateUrl = changeInfo.url ?? tab?.url;
  if (changeInfo.url && isChatGptUrl(changeInfo.url)) {
    const parsedTarget = parseMessageDeepLinkHash(changeInfo.url);
    if (parsedTarget) {
      pendingNavigations.set(tabId, {
        target: parsedTarget,
        url: changeInfo.url,
        expiresAt: Date.now() + PENDING_NAVIGATION_TTL_MS,
      });
    }
  }

  if (changeInfo.status === 'complete' && candidateUrl && isChatGptUrl(candidateUrl)) {
    const pending = pendingNavigations.get(tabId);
    if (!pending) return;
    if (Date.now() > pending.expiresAt) {
      pendingNavigations.delete(tabId);
      return;
    }

    chrome.tabs
      .sendMessage<ExtensionRequest, ExtensionResponse>(
        tabId,
        { type: 'SCROLL_TO_MESSAGE', target: pending.target },
        { frameId: 0 }
      )
      .then((res) => {
        if (res && res.ok && (res as ScrollToMessageResponse).found) {
          pendingNavigations.delete(tabId);
        }
      })
      .catch(() => {
        // Content script may still be initializing; it will pull GET_PENDING_NAVIGATION on boot
      });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingNavigations.delete(tabId);
});

chrome.runtime.onMessage.addListener(
  (
    message: ExtensionRequest,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response: ExtensionResponse) => void
  ) => {
    if (message.type === 'GET_PENDING_NAVIGATION') {
      const tabId = sender.tab?.id;
      if (tabId === undefined) {
        sendResponse({ ok: true, target: null });
        return false;
      }

      const pending = pendingNavigations.get(tabId);
      if (!pending || Date.now() > pending.expiresAt) {
        pendingNavigations.delete(tabId);
        sendResponse({ ok: true, target: null });
        return false;
      }

      pendingNavigations.delete(tabId);
      sendResponse({ ok: true, target: pending.target });
      return false;
    }

    if (message.type !== 'FETCH_ASSET_BYTES') {
      return false;
    }

    (async () => {
      try {
        const { bytes, mimeType } = await fetchAssetBytesResilient(message.url);
        sendResponse({
          ok: true,
          base64: uint8ArrayToBase64(bytes),
          mimeType,
        });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    return true;
  }
);
