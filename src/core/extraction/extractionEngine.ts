import { buildCompositeSourceKey } from '../collection/collectionTypes';
import { ChatGptDomAdapter, type AdaptedMessageNode } from '../dom/domAdapter';
import { DiagnosticsCollector } from '../model/diagnostics';
import type {
  ExtractedMessage,
  ExtractionProgressEvent,
  MessageSourceInfo,
  ReferenceEntry,
} from '../model/documentModel';
import { extractConciseSnippet } from '../navigation/sourceLinks';
import { AssetManager } from '../packaging/assetManager';
import { LinkExtractor } from './linkExtractor';
import { TextExtractor } from './textExtractor';

export interface ExtractionResult {
  conversationTitle: string | null;
  messages: ExtractedMessage[];
  references: ReferenceEntry[];
  assetManager: AssetManager;
  diagnostics: DiagnosticsCollector;
}

export interface ExtractionOptions {
  selectedMessageIds: string[];
  expectedConversationId?: string;
  preResolvedNodes?: AdaptedMessageNode[];
  conversationUrl?: string;
  assetManager?: AssetManager;
  diagnostics?: DiagnosticsCollector;
  onProgress?: (event: ExtractionProgressEvent) => void;
}

export class ContentExtractionEngine {
  private adapter: ChatGptDomAdapter;
  private textExtractor: TextExtractor;

  constructor(adapter: ChatGptDomAdapter = new ChatGptDomAdapter()) {
    this.adapter = adapter;
    this.textExtractor = new TextExtractor();
  }

  public async extract(
    root: ParentNode,
    options: ExtractionOptions
  ): Promise<ExtractionResult> {
    const assetManager = options.assetManager ?? new AssetManager();
    const diagnostics = options.diagnostics ?? new DiagnosticsCollector();
    const linkExtractor = new LinkExtractor();
    const allReferences: ReferenceEntry[] = [];

    options.onProgress?.({
      stage: 'detecting',
      percent: 10,
      detail: 'Locating selected messages in ChatGPT DOM',
    });

    const conversationUrl = this.adapter.getConversationUrl(root, options.conversationUrl);
    const conversationId = this.adapter.getConversationId(root, conversationUrl);
    if (
      options.expectedConversationId &&
      options.expectedConversationId !== conversationId &&
      !(options.expectedConversationId === 'conv-new-chat' && conversationId !== 'conv-new-chat')
    ) {
      throw new Error(
        `Conversation mismatch during extraction (expected "${options.expectedConversationId}", active "${conversationId}").`
      );
    }

    const conversationTitle = this.adapter.getConversationTitle(root);
    const capturedAt = Date.now();
    const allNodes = options.preResolvedNodes ?? this.adapter.getMessageNodes(root);
    const uniqueRequestedIds = Array.from(new Set(options.selectedMessageIds));
    const selectedSet = new Set(uniqueRequestedIds);
    const seenTargetIds = new Set<string>();
    const targetNodes = allNodes.filter((n) => {
      if (!selectedSet.has(n.id) || seenTargetIds.has(n.id)) return false;
      seenTargetIds.add(n.id);
      return true;
    });
    const foundIds = new Set(targetNodes.map((n) => n.id));

    // Never silently omit selected messages — explicitly report if any requested ID is missing
    for (const requestedId of uniqueRequestedIds) {
      if (!foundIds.has(requestedId)) {
        diagnostics.warn(
          'MESSAGE_MISSING_FROM_DOM',
          `Selected message "${requestedId}" was not mounted in the active DOM and could not be recovered.`,
          { messageId: requestedId }
        );
      }
    }

    const extractedMessages: ExtractedMessage[] = [];

    for (let i = 0; i < targetNodes.length; i++) {
      const node = targetNodes[i];
      const progressPercent = 15 + Math.round(((i + 1) / Math.max(targetNodes.length, 1)) * 50);
      options.onProgress?.({
        stage: 'extracting',
        percent: progressPercent,
        detail: `Extracting message ${i + 1} of ${targetNodes.length}`,
      });

      const msgRefs: ReferenceEntry[] = [];
      const diagBefore = diagnostics.getAll().length;

      const blocks = await this.textExtractor.extractBlocks(node.contentRoot, {
        messageId: node.id,
        role: node.role,
        adapter: this.adapter,
        assetManager,
        diagnostics,
        references: msgRefs,
        linkExtractor,
      });

      const diagAfter = diagnostics.getAll().length;
      const hadErrorOrWarning = diagnostics
        .getAll()
        .slice(diagBefore, diagAfter)
        .some((d) => d.severity === 'warning' || d.severity === 'error');

      if (hadErrorOrWarning) {
        diagnostics.info(
          'MESSAGE_PARTIALLY_EXTRACTED',
          `Message #${node.index + 1} extracted with ${diagAfter - diagBefore} fidelity warning(s); best available representations preserved.`,
          { messageId: node.id }
        );
      }

      for (const ref of msgRefs) {
        if (!allReferences.some((r) => r.id === ref.id)) {
          allReferences.push(ref);
        }
      }

      const clone = node.contentRoot.cloneNode(true) as HTMLElement;
      clone
        .querySelectorAll(
          'button, [data-chatgpt-chrome], [data-markdown-copy="exclude"], .turn-action-controls, [hidden], .sr-only, annotation, [role="toolbar"], [role="separator"], h4[data-conversation-role], h5[data-conversation-role], h6[data-conversation-role]'
        )
        .forEach((n) => n.remove());
      const rawText = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
      const source: MessageSourceInfo = {
        conversationId,
        conversationTitle,
        conversationUrl,
        originalMessageId: node.id,
        originalIndex: node.index,
        snippet: extractConciseSnippet(rawText, 72),
        capturedAt,
        compositeKey: buildCompositeSourceKey(conversationId, node.id),
      };

      extractedMessages.push({
        id: node.id,
        index: node.index,
        role: node.role,
        rawText,
        blocks,
        references: msgRefs,
        incomplete: hadErrorOrWarning,
        source,
      });
    }

    options.onProgress?.({
      stage: 'resolving_assets',
      percent: 70,
      detail: `Preserved ${assetManager.getAllAssets().length} local asset(s)`,
    });

    return {
      conversationTitle,
      messages: extractedMessages,
      references: allReferences,
      assetManager,
      diagnostics,
    };
  }
}
