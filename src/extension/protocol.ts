/// <reference types="chrome" />
import type {
  DetectedMessageSummary,
  SemanticDocument,
} from '../core/model/documentModel';
import type { OutputFormatId } from '../core/renderers/rendererInterface';

export interface SerializedAssetPayload {
  id: string;
  relativePath: string;
  mimeType: string;
  sha256: string;
  base64: string;
}

export type ExtensionRequest =
  | { type: 'SCAN_CONVERSATION' }
  | {
      type: 'EXTRACT_AND_ORGANIZE';
      selectedMessageIds: string[];
      format: OutputFormatId;
    }
  | {
      type: 'FETCH_ASSET_BYTES';
      url: string;
    };

export interface ScanConversationResponse {
  ok: true;
  conversationTitle: string | null;
  messages: DetectedMessageSummary[];
}

export interface ExtractAndOrganizeResponse {
  ok: true;
  document: SemanticDocument;
  primaryFilename: string;
  mimeType: string;
  renderedContent: string;
  assets: SerializedAssetPayload[];
}

export interface FetchAssetBytesResponse {
  ok: true;
  base64: string;
  mimeType?: string;
}

export interface ExtensionErrorResponse {
  ok: false;
  error: string;
}

export type ExtensionResponse =
  | ScanConversationResponse
  | ExtractAndOrganizeResponse
  | FetchAssetBytesResponse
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
