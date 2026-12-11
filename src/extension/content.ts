import { extractMessagesForCollection } from '../core/collection/collectionExtractor';
import { ChatGptDomAdapter } from '../core/dom/domAdapter';
import { MessageDetector } from '../core/dom/messageDetector';
import { ContentExtractionEngine } from '../core/extraction/extractionEngine';
import { DocumentOrganizer } from '../core/organizer/documentOrganizer';
import { AssetManager, decodeDataUri, type BinaryFetcher } from '../core/packaging/assetManager';
import { HtmlDocumentRenderer } from '../core/renderers/htmlRenderer';
import { MarkdownRenderer } from '../core/renderers/markdownRenderer';
import {
  base64ToUint8Array,
  uint8ArrayToBase64,
  type ExtensionRequest,
  type ExtensionResponse,
  type FetchAssetBytesResponse,
} from './protocol';

const adapter = new ChatGptDomAdapter();
const detector = new MessageDetector(adapter);
const engine = new ContentExtractionEngine(adapter);
const organizer = new DocumentOrganizer();
const markdownRenderer = new MarkdownRenderer();
const htmlRenderer = new HtmlDocumentRenderer();

/**
 * Binary fetcher that decodes data: URIs locally, fetches same-origin/blob URLs directly,
 * and delegates cross-origin oaiusercontent URLs to the MV3 Service Worker to preserve original bytes.
 */
const extensionBinaryFetcher: BinaryFetcher = async (url: string) => {
  if (url.startsWith('data:')) {
    const decoded = decodeDataUri(url);
    if (!decoded) throw new Error('Invalid data URI');
    return decoded;
  }
  if (url.startsWith('blob:') || url.startsWith(window.location.origin)) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      mimeType: res.headers.get('content-type') ?? undefined,
    };
  }

  const response = await chrome.runtime.sendMessage<ExtensionRequest, ExtensionResponse>({
    type: 'FETCH_ASSET_BYTES',
    url,
  });

  if (!response || !response.ok) {
    throw new Error(response && !response.ok ? response.error : 'Background fetch unavailable');
  }
  const fetchResp = response as FetchAssetBytesResponse;
  return {
    bytes: base64ToUint8Array(fetchResp.base64),
    mimeType: fetchResp.mimeType,
  };
};

chrome.runtime.onMessage.addListener(
  (
    request: ExtensionRequest,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (response: ExtensionResponse) => void
  ) => {
    if (request.type === 'SCAN_CONVERSATION') {
      try {
        const conversationUrl = window.location.href;
        const conversationId = adapter.getConversationId(document, conversationUrl);
        const conversationTitle = adapter.getConversationTitle(document);
        const messages = detector.detectMessages(document);
        sendResponse({
          ok: true,
          conversationId,
          conversationTitle,
          conversationUrl,
          messages,
        });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return false;
    }

    if (request.type === 'EXTRACT_FOR_COLLECTION') {
      (async () => {
        try {
          const entries = await extractMessagesForCollection(document, {
            selectedMessageIds: request.selectedMessageIds,
            conversationUrl: window.location.href,
            binaryFetcher: extensionBinaryFetcher,
          });

          const serialized = entries.map((entry) => ({
            source: entry.source,
            extracted: entry.extracted,
            assetKeyMap: entry.assetKeyMap,
            diagnostics: entry.diagnostics,
            previewText: entry.previewText,
            wordCount: entry.wordCount,
            features: entry.features,
            assets: entry.assets.map((a) => ({
              storageKey: a.storageKey,
              metadata: a.metadata,
              base64: uint8ArrayToBase64(a.bytes),
            })),
          }));

          sendResponse({
            ok: true,
            entries: serialized,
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

    if (request.type === 'EXTRACT_AND_ORGANIZE') {
      (async () => {
        try {
          const assetManager = new AssetManager(extensionBinaryFetcher);
          const extracted = await engine.extract(document, {
            selectedMessageIds: request.selectedMessageIds,
            assetManager,
          });

          const semanticDoc = organizer.organize({
            conversationTitle: extracted.conversationTitle,
            messages: extracted.messages,
            references: extracted.references,
            assets: assetManager.getAllMetadata(),
            diagnostics: extracted.diagnostics,
          });

          const renderer = request.format === 'html' ? htmlRenderer : markdownRenderer;
          const rendered = renderer.render(semanticDoc);

          const serializedAssets = assetManager.getAllAssets().map((stored) => ({
            id: stored.metadata.id,
            relativePath: stored.metadata.relativePath,
            mimeType: stored.metadata.mimeType,
            sha256: stored.metadata.sha256,
            base64: uint8ArrayToBase64(stored.bytes),
          }));

          sendResponse({
            ok: true,
            document: semanticDoc,
            primaryFilename: rendered.primaryFilename,
            mimeType: rendered.mimeType,
            renderedContent: rendered.content,
            assets: serializedAssets,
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

    return false;
  }
);
