/// <reference types="chrome" />
import type { DiagnosticItem } from '../core/model/diagnostics';
import type {
  AssetMetadata,
  ContentFeatureCounts,
  DetectedMessageSummary,
  ExtractedMessage,
  MessageRole,
  MessageSourceInfo,
  SemanticDocument,
} from '../core/model/documentModel';
import type { ParsedSourceTarget } from '../core/navigation/sourceLinks';
import type { OutputFormatId } from '../core/renderers/rendererInterface';

export interface SerializedAssetPayload {
  id: string;
  relativePath: string;
  mimeType: string;
  sha256: string;
  base64: string;
}

export interface SerializedCollectionAsset {
  storageKey: string;
  metadata: AssetMetadata;
  base64: string;
}

export interface SerializedCollectionEntry {
  source: MessageSourceInfo;
  extracted: ExtractedMessage;
  assets: SerializedCollectionAsset[];
  assetKeyMap: Record<string, string>;
  diagnostics: DiagnosticItem[];
  previewText: string;
  wordCount: number;
  features: ContentFeatureCounts;
}

export type ExtensionRequest =
  | { type: 'SCAN_CONVERSATION'; forceHydrate?: boolean }
  | { type: 'CANCEL_HYDRATION' }
  | { type: 'RESET_CACHE' }
  | {
      type: 'EXTRACT_AND_ORGANIZE';
      selectedMessageIds: string[];
      expectedConversationId?: string;
      expectedConversationUrl?: string;
      format: OutputFormatId;
      includeSourceLinks?: boolean;
      includeTableOfContents?: boolean;
    }
  | {
      type: 'EXTRACT_FOR_COLLECTION';
      selectedMessageIds: string[];
      expectedConversationId?: string;
      expectedConversationUrl?: string;
    }
  | {
      type: 'FETCH_ASSET_BYTES';
      url: string;
    }
  | {
      type: 'SCROLL_TO_MESSAGE';
      target: ParsedSourceTarget;
    }
  | {
      type: 'GET_PENDING_NAVIGATION';
    };

export interface ScanConversationResponse {
  ok: true;
  conversationId: string;
  conversationTitle: string | null;
  conversationUrl?: string;
  messages: DetectedMessageSummary[];
  isTransitioning?: boolean;
  cancelled?: boolean;
  interrupted?: boolean;
  snapshotSeq?: number;
  runtimeInstanceId?: string;
}

export interface CancelHydrationResponse {
  ok: true;
  cancelled: boolean;
  conversationId: string;
  conversationTitle: string | null;
  conversationUrl?: string;
  messages: DetectedMessageSummary[];
  snapshotSeq?: number;
  runtimeInstanceId?: string;
}

export interface ResetCacheResponse {
  ok: true;
  cleared: true;
}

export interface ExtractAndOrganizeResponse {
  ok: true;
  document: SemanticDocument;
  primaryFilename: string;
  mimeType: string;
  renderedContent: string;
  assets: SerializedAssetPayload[];
}

export interface ExtractForCollectionResponse {
  ok: true;
  entries: SerializedCollectionEntry[];
}

export interface FetchAssetBytesResponse {
  ok: true;
  base64: string;
  mimeType?: string;
}

export interface ScrollToMessageResponse {
  ok: true;
  found: boolean;
  matchedBy?: 'id' | 'snippet' | 'index';
  role?: MessageRole;
}

export interface PendingNavigationResponse {
  ok: true;
  target: ParsedSourceTarget | null;
}

export interface ConversationChangedNotification {
  type: 'CONVERSATION_CHANGED';
  conversationId: string;
  conversationTitle: string | null;
  conversationUrl: string;
  messages: DetectedMessageSummary[];
  snapshotSeq?: number;
  runtimeInstanceId?: string;
}

export interface ExtensionErrorResponse {
  ok: false;
  error: string;
}

export type ExtensionResponse =
  | ScanConversationResponse
  | CancelHydrationResponse
  | ResetCacheResponse
  | ExtractAndOrganizeResponse
  | ExtractForCollectionResponse
  | FetchAssetBytesResponse
  | ScrollToMessageResponse
  | PendingNavigationResponse
  | ExtensionErrorResponse;

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
