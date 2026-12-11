import {
  uint8ArrayToBase64,
  type ExtensionRequest,
  type ExtensionResponse,
} from './protocol';

/**
 * Chrome Manifest V3 Background Service Worker.
 * Strictly local processing: only proxies image byte fetches for active ChatGPT
 * asset domains when content scripts encounter page-origin CORS restrictions.
 * Never transmits conversation content to any external server.
 */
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
        const parsed = new URL(message.url);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          throw new Error('Unsupported asset URL protocol');
        }

        const response = await fetch(message.url, { credentials: 'include' });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} while fetching asset bytes`);
        }

        const buffer = await response.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        const mimeType = response.headers.get('content-type') ?? undefined;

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

    // Keep message channel open for async response
    return true;
  }
);
