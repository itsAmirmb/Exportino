import { DiagnosticsCollector } from '../model/diagnostics';
import type {
  BlockNode,
  ExtractedMessage,
  InlineNode,
  ReferenceEntry,
} from '../model/documentModel';
import type { OrganizeInput } from '../organizer/documentOrganizer';
import { AssetManager } from '../packaging/assetManager';
import type { CollectionStore } from './collectionStore';
import type { CollectedAssetRecord, CollectedMessageItem } from './collectionTypes';

export interface MultiSourceMergeResult {
  organizeInput: OrganizeInput;
  assetManager: AssetManager;
}

/**
 * Prepares collected messages from one or more ChatGPT conversations for the
 * existing DocumentOrganizer by:
 * 1. Rehydrating all persistent binary assets into a unified AssetManager with collision-free paths.
 * 2. Remapping citation/footnote IDs across sources so references stay continuous and deduplicated.
 * 3. Preserving every extraction diagnostic and flagging any missing stored asset explicitly.
 * 4. Respecting user collection order while preserving original content untouched.
 */
export async function prepareMultiSourceMerge(
  items: CollectedMessageItem[],
  store: CollectionStore
): Promise<MultiSourceMergeResult> {
  const orderedItems = [...items].sort((a, b) => a.order - b.order);
  const assetManager = new AssetManager();
  const diagnostics = new DiagnosticsCollector();

  // Gather every unique binary asset key referenced across the collection
  const allAssetKeys: string[] = [];
  for (const item of orderedItems) {
    for (const key of Object.values(item.assetKeyMap)) {
      allAssetKeys.push(key);
    }
  }
  const storedAssets = await store.getAssetsByKeys(allAssetKeys);

  // Register rehydrated assets once per storageKey into the unified AssetManager
  const storageKeyToUnified = new Map<string, { assetId: string; relativePath: string }>();
  for (const [storageKey, record] of storedAssets.entries()) {
    const unified = await registerRehydratedAsset(assetManager, record);
    storageKeyToUnified.set(storageKey, unified);
  }

  // Remap references continuously across all collected messages
  const unifiedRefs: ReferenceEntry[] = [];
  const urlToUnifiedRefId = new Map<string, string>();
  let refSeq = 0;

  const mergedMessages: ExtractedMessage[] = [];

  for (const item of orderedItems) {
    // Carry forward original extraction warnings/errors with source context
    for (const diag of item.diagnostics) {
      diagnostics.add(diag.severity, diag.code, diag.message, {
        messageId: item.source.compositeKey,
        elementType: diag.elementType,
        detail: diag.detail,
      });
    }

    // Build per-message footnote ID remap table
    const localRefRemap = new Map<string, string>();
    const remappedMsgRefs: ReferenceEntry[] = [];
    for (const ref of item.extracted.references) {
      const existingId = urlToUnifiedRefId.get(ref.url);
      if (existingId) {
        localRefRemap.set(ref.id, existingId);
        const existingEntry = unifiedRefs.find((r) => r.id === existingId);
        if (existingEntry) remappedMsgRefs.push(existingEntry);
      } else {
        refSeq += 1;
        const newId = String(refSeq);
        urlToUnifiedRefId.set(ref.url, newId);
        localRefRemap.set(ref.id, newId);
        const entry: ReferenceEntry = { ...ref, id: newId };
        unifiedRefs.push(entry);
        remappedMsgRefs.push(entry);
      }
    }

    // Deep-clone and remap asset paths & footnote references inside blocks
    const remappedBlocks = remapBlocks(
      item.extracted.blocks,
      item.assetKeyMap,
      storageKeyToUnified,
      localRefRemap,
      diagnostics,
      item.source.compositeKey
    );

    mergedMessages.push({
      ...item.extracted,
      id: item.itemId,
      blocks: remappedBlocks,
      references: remappedMsgRefs,
      source: item.source,
    });
  }

  // Infer single conversation title only if every collected item comes from the same conversation
  const distinctConvIds = new Set(orderedItems.map((i) => i.source.conversationId));
  const conversationTitle =
    distinctConvIds.size === 1 ? orderedItems[0]?.source.conversationTitle ?? null : null;

  return {
    assetManager,
    organizeInput: {
      conversationTitle,
      messages: mergedMessages,
      references: unifiedRefs,
      assets: assetManager.getAllMetadata(),
      diagnostics,
    },
  };
}

async function registerRehydratedAsset(
  assetManager: AssetManager,
  record: CollectedAssetRecord
): Promise<{ assetId: string; relativePath: string }> {
  const filename = record.metadata.filename;
  const dotIdx = filename.lastIndexOf('.');
  const ext = dotIdx >= 0 ? filename.slice(dotIdx + 1) : undefined;
  const prefixMatch = filename.match(/^([a-zA-Z0-9_-]+)-\d+\./);
  const preferredPrefix = prefixMatch?.[1];

  const meta = await assetManager.registerBytes({
    category: record.metadata.category,
    bytes: record.bytes,
    declaredMime: record.metadata.mimeType,
    hintUrl: record.metadata.originUrl,
    preferredPrefix,
    forceExt: ext === 'mmd' || ext === 'svg' || ext === 'png' ? ext : undefined,
    description: record.metadata.description,
  });

  return {
    assetId: meta.id,
    relativePath: meta.relativePath,
  };
}

function remapBlocks(
  blocks: BlockNode[],
  assetKeyMap: Record<string, string>,
  unifiedAssets: Map<string, { assetId: string; relativePath: string }>,
  refRemap: Map<string, string>,
  diagnostics: DiagnosticsCollector,
  compositeKey: string
): BlockNode[] {
  return blocks.map((block): BlockNode => {
    switch (block.type) {
      case 'heading':
        return { ...block, children: remapInlines(block.children, refRemap) };
      case 'paragraph':
        return { ...block, children: remapInlines(block.children, refRemap) };
      case 'blockquote':
        return {
          ...block,
          children: remapBlocks(
            block.children,
            assetKeyMap,
            unifiedAssets,
            refRemap,
            diagnostics,
            compositeKey
          ),
        };
      case 'callout': {
        const next = {
          ...block,
          children: remapBlocks(
            block.children,
            assetKeyMap,
            unifiedAssets,
            refRemap,
            diagnostics,
            compositeKey
          ),
        };
        if (block.snapshotAssetId) {
          const snapKey = assetKeyMap[block.snapshotAssetId];
          const unifiedSnap = snapKey ? unifiedAssets.get(snapKey) : undefined;
          if (unifiedSnap) {
            next.snapshotAssetId = unifiedSnap.assetId;
            next.snapshotRelativePath = unifiedSnap.relativePath;
          } else {
            next.snapshotAssetId = null;
            next.snapshotRelativePath = undefined;
          }
        }
        return next;
      }
      case 'visualBox':
        return {
          ...block,
          children: remapBlocks(
            block.children,
            assetKeyMap,
            unifiedAssets,
            refRemap,
            diagnostics,
            compositeKey
          ),
        };
      case 'visualRow':
        return {
          ...block,
          items: remapBlocks(
            block.items,
            assetKeyMap,
            unifiedAssets,
            refRemap,
            diagnostics,
            compositeKey
          ),
        };
      case 'visualGrid':
        return {
          ...block,
          items: remapBlocks(
            block.items,
            assetKeyMap,
            unifiedAssets,
            refRemap,
            diagnostics,
            compositeKey
          ),
        };
      case 'list':
        return {
          ...block,
          items: block.items.map((item) => ({
            blocks: remapBlocks(
              item.blocks,
              assetKeyMap,
              unifiedAssets,
              refRemap,
              diagnostics,
              compositeKey
            ),
          })),
        };
      case 'table':
        return {
          ...block,
          headers: block.headers.map((c) => ({ children: remapInlines(c.children, refRemap) })),
          rows: block.rows.map((r) =>
            r.map((c) => ({ children: remapInlines(c.children, refRemap) }))
          ),
        };
      case 'image': {
        if (!block.assetId || block.status === 'unavailable') return { ...block };
        const storageKey = assetKeyMap[block.assetId];
        const unified = storageKey ? unifiedAssets.get(storageKey) : undefined;
        if (!unified) {
          diagnostics.warn(
            'MERGE_ASSET_MISSING',
            `Stored binary asset for image "${block.alt}" could not be found during merge.`,
            { messageId: compositeKey, elementType: 'image' }
          );
          return {
            ...block,
            assetId: null,
            relativePath: undefined,
            status: 'unavailable',
            warningMessage: 'Binary asset was missing from local collection storage during merge.',
          };
        }
        return {
          ...block,
          assetId: unified.assetId,
          relativePath: unified.relativePath,
        };
      }
      case 'diagram': {
        const next = { ...block };
        if (block.assetId) {
          const key = assetKeyMap[block.assetId];
          const unified = key ? unifiedAssets.get(key) : undefined;
          if (unified) {
            next.assetId = unified.assetId;
            next.relativePath = unified.relativePath;
          } else {
            diagnostics.warn(
              'MERGE_ASSET_MISSING',
              `Stored diagram asset "${block.caption || block.diagramType}" was unavailable during merge.`,
              { messageId: compositeKey, elementType: 'diagram' }
            );
            next.assetId = null;
            next.relativePath = undefined;
            if (!next.source) next.status = 'unavailable';
          }
        }
        if (block.fallbackAssetId) {
          const fbKey = assetKeyMap[block.fallbackAssetId];
          const unifiedFb = fbKey ? unifiedAssets.get(fbKey) : undefined;
          if (unifiedFb) {
            next.fallbackAssetId = unifiedFb.assetId;
            next.fallbackRelativePath = unifiedFb.relativePath;
          } else {
            next.fallbackAssetId = null;
            next.fallbackRelativePath = undefined;
          }
        }
        return next;
      }
      case 'flowDiagram': {
        const next = {
          ...block,
          stages: block.stages.map((stage) => ({
            ...stage,
            blocks: remapBlocks(
              stage.blocks,
              assetKeyMap,
              unifiedAssets,
              refRemap,
              diagnostics,
              compositeKey
            ),
          })),
        };
        if (block.assetId) {
          const key = assetKeyMap[block.assetId];
          const unified = key ? unifiedAssets.get(key) : undefined;
          if (unified) {
            next.assetId = unified.assetId;
            next.relativePath = unified.relativePath;
          } else {
            next.assetId = null;
            next.relativePath = undefined;
            next.status = next.mermaidSource ? 'fallback_only' : 'unavailable';
          }
        }
        return next;
      }
      case 'timeline': {
        return {
          ...block,
          items: block.items.map((item) => ({
            ...item,
            blocks: remapBlocks(
              item.blocks,
              assetKeyMap,
              unifiedAssets,
              refRemap,
              diagnostics,
              compositeKey
            ),
          })),
          footerBlocks: block.footerBlocks
            ? remapBlocks(
                block.footerBlocks,
                assetKeyMap,
                unifiedAssets,
                refRemap,
                diagnostics,
                compositeKey
              )
            : undefined,
        };
      }
      case 'chart': {
        const next = { ...block };
        if (block.assetId) {
          const key = assetKeyMap[block.assetId];
          const unified = key ? unifiedAssets.get(key) : undefined;
          if (unified) {
            next.assetId = unified.assetId;
            next.relativePath = unified.relativePath;
          } else {
            diagnostics.warn(
              'MERGE_ASSET_MISSING',
              `Stored chart asset "${block.title || 'Chart'}" was unavailable during merge.`,
              { messageId: compositeKey, elementType: 'chart' }
            );
            next.assetId = null;
            next.relativePath = undefined;
            next.status = next.dataTable ? 'fallback_only' : 'unavailable';
          }
        }
        if (block.dataTable) {
          next.dataTable = {
            ...block.dataTable,
            headers: block.dataTable.headers.map((c) => ({
              children: remapInlines(c.children, refRemap),
            })),
            rows: block.dataTable.rows.map((r) =>
              r.map((c) => ({ children: remapInlines(c.children, refRemap) }))
            ),
          };
        }
        return next;
      }
      default:
        return { ...block };
    }
  });
}

function remapInlines(nodes: InlineNode[], refRemap: Map<string, string>): InlineNode[] {
  return nodes.map((node): InlineNode => {
    switch (node.type) {
      case 'footnoteRef': {
        const mapped = refRemap.get(node.id);
        return mapped ? { ...node, id: mapped } : { ...node };
      }
      case 'strong':
      case 'emphasis':
      case 'underline':
      case 'strikethrough':
      case 'link':
        return { ...node, children: remapInlines(node.children, refRemap) };
      default:
        return { ...node };
    }
  });
}
