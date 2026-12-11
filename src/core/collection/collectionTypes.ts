import type { DiagnosticItem } from '../model/diagnostics';
import type {
  AssetMetadata,
  ContentFeatureCounts,
  ExtractedMessage,
  MessageSourceInfo,
} from '../model/documentModel';

export interface CollectedAssetRecord {
  /** Stable storage key: "<category>:<sha256>" to deduplicate binaries across conversations */
  storageKey: string;
  metadata: AssetMetadata;
  bytes: Uint8Array;
}

export interface CollectedMessageItem {
  /** Unique ID within the collection */
  itemId: string;
  /** Internal traceability metadata identifying source conversation and message */
  source: MessageSourceInfo;
  /** Extracted format-independent semantic AST for this message */
  extracted: ExtractedMessage;
  /** Maps original assetId inside extracted.blocks -> CollectedAssetRecord.storageKey */
  assetKeyMap: Record<string, string>;
  /** Diagnostics recorded when this specific message was extracted */
  diagnostics: DiagnosticItem[];
  /** Compact UI summary fields */
  previewText: string;
  wordCount: number;
  features: ContentFeatureCounts;
  /** User-visible sequential order index (0-based) */
  order: number;
}

export interface CollectionAddEntry {
  source: MessageSourceInfo;
  extracted: ExtractedMessage;
  assets: CollectedAssetRecord[];
  assetKeyMap: Record<string, string>;
  diagnostics: DiagnosticItem[];
  previewText: string;
  wordCount: number;
  features: ContentFeatureCounts;
}

export interface CollectionAddResult {
  added: CollectedMessageItem[];
  skippedDuplicates: MessageSourceInfo[];
}

export function buildCompositeSourceKey(conversationId: string, messageId: string): string {
  return `${conversationId}::${messageId}`;
}

export function buildAssetStorageKey(category: AssetMetadata['category'], sha256: string): string {
  return `${category}:${sha256}`;
}
