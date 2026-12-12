import { ChatGptDomAdapter, type AdaptedMessageNode } from '../dom/domAdapter';
import { MessageDetector } from '../dom/messageDetector';
import { ContentExtractionEngine } from '../extraction/extractionEngine';
import type { BlockNode, MessageSourceInfo } from '../model/documentModel';
import { extractConciseSnippet } from '../navigation/sourceLinks';
import { AssetManager, type BinaryFetcher } from '../packaging/assetManager';
import {
  buildAssetStorageKey,
  buildCompositeSourceKey,
  type CollectedAssetRecord,
  type CollectionAddEntry,
} from './collectionTypes';

export interface ExtractForCollectionOptions {
  selectedMessageIds: string[];
  preResolvedNodes?: AdaptedMessageNode[];
  conversationIdOverride?: string;
  conversationTitleOverride?: string | null;
  conversationUrl?: string;
  binaryFetcher?: BinaryFetcher;
}

/**
 * Reuses ChatGptDomAdapter, MessageDetector, and ContentExtractionEngine to extract
 * selected messages from the current conversation as self-contained CollectionAddEntry records.
 */
export async function extractMessagesForCollection(
  domRoot: ParentNode,
  options: ExtractForCollectionOptions
): Promise<CollectionAddEntry[]> {
  const adapter = new ChatGptDomAdapter();
  const detector = new MessageDetector(adapter);
  const engine = new ContentExtractionEngine(adapter);
  const assetManager = new AssetManager(options.binaryFetcher);

  const detectedSummaries = options.preResolvedNodes
    ? detector.summarizeAdaptedNodes(options.preResolvedNodes)
    : detector.detectMessages(domRoot);
  const summaryById = new Map(detectedSummaries.map((s) => [s.id, s]));

  const resolvedConversationUrl = adapter.getConversationUrl(domRoot, options.conversationUrl);
  const extraction = await engine.extract(domRoot, {
    selectedMessageIds: options.selectedMessageIds,
    preResolvedNodes: options.preResolvedNodes,
    conversationUrl: resolvedConversationUrl,
    assetManager,
  });

  const conversationId =
    options.conversationIdOverride ?? adapter.getConversationId(domRoot, resolvedConversationUrl);
  const conversationTitle =
    options.conversationTitleOverride !== undefined
      ? options.conversationTitleOverride
      : extraction.conversationTitle;
  const allDiagnostics = extraction.diagnostics.getAll();
  const capturedAt = Date.now();

  const entries: CollectionAddEntry[] = [];

  for (const msg of extraction.messages) {
    const source: MessageSourceInfo = {
      conversationId,
      conversationTitle,
      conversationUrl: resolvedConversationUrl,
      originalMessageId: msg.id,
      originalIndex: msg.index,
      snippet: extractConciseSnippet(msg.rawText, 72),
      capturedAt,
      compositeKey: buildCompositeSourceKey(conversationId, msg.id),
    };

    const referencedAssetIds = collectReferencedAssetIds(msg.blocks);
    const assetKeyMap: Record<string, string> = {};
    const assets: CollectedAssetRecord[] = [];

    for (const assetId of referencedAssetIds) {
      const stored = assetManager.getAsset(assetId);
      if (!stored) continue;
      const storageKey = buildAssetStorageKey(stored.metadata.category, stored.metadata.sha256);
      assetKeyMap[assetId] = storageKey;
      assets.push({
        storageKey,
        metadata: stored.metadata,
        bytes: stored.bytes,
      });
    }

    const msgDiagnostics = allDiagnostics.filter((d) => d.messageId === msg.id);
    const summary = summaryById.get(msg.id);

    entries.push({
      source,
      extracted: {
        ...msg,
        source,
      },
      assets,
      assetKeyMap,
      diagnostics: msgDiagnostics,
      previewText:
        summary?.previewText ??
        (msg.rawText.length > 140 ? `${msg.rawText.slice(0, 137).trimEnd()}...` : msg.rawText),
      wordCount: summary?.wordCount ?? msg.rawText.split(/\s+/).filter(Boolean).length,
      features: summary?.features ?? {
        headings: 0,
        math: 0,
        tables: 0,
        codeBlocks: 0,
        images: 0,
        diagrams: 0,
        charts: 0,
        links: 0,
      },
    });
  }

  return entries;
}

export function collectReferencedAssetIds(blocks: BlockNode[]): string[] {
  const ids = new Set<string>();
  const walk = (nodes: BlockNode[]) => {
    for (const block of nodes) {
      if (block.type === 'image' && block.assetId) {
        ids.add(block.assetId);
      } else if (block.type === 'diagram') {
        if (block.assetId) ids.add(block.assetId);
        if (block.fallbackAssetId) ids.add(block.fallbackAssetId);
      } else if (block.type === 'flowDiagram') {
        if (block.assetId) ids.add(block.assetId);
        for (const stage of block.stages) {
          walk(stage.blocks);
        }
      } else if (block.type === 'timeline') {
        for (const item of block.items) {
          walk(item.blocks);
        }
        if (block.footerBlocks) {
          walk(block.footerBlocks);
        }
      } else if (block.type === 'chart' && block.assetId) {
        ids.add(block.assetId);
      } else if (block.type === 'blockquote' || block.type === 'callout') {
        walk(block.children);
      } else if (block.type === 'list') {
        for (const item of block.items) {
          walk(item.blocks);
        }
      }
    }
  };
  walk(blocks);
  return Array.from(ids);
}
