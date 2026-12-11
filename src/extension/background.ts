import {
  uint8ArrayToBase64,
  type ExtensionRequest,
  type ExtensionResponse,
} from './protocol';

const CHATGPT_ORIGINS = ['https://chatgpt.com', 'https://chat.openai.com'];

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

chrome.tabs.onUpdated.addListener(async (tabId, _info, tab) => {
  if (!tab.url || !chrome.sidePanel) return;
  try {
    const url = new URL(tab.url);
    const isChatGpt = CHATGPT_ORIGINS.includes(url.origin);
    await chrome.sidePanel.setOptions({
      tabId,
      path: 'sidepanel.html',
      enabled: isChatGpt,
    });
  } catch {
    // Ignore non-standard internal chrome:// URLs
  }
});

chrome.runtime.onMessage.addListener(
  (
    message: ExtensionRequest,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (response: ExtensionResponse) => void
  ) => {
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
