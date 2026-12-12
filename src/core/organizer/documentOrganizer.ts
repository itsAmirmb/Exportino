import type { DiagnosticsCollector } from '../model/diagnostics';
import type {
  AssetMetadata,
  BlockNode,
  DocumentSection,
  ExtractedMessage,
  HeadingBlockNode,
  InlineNode,
  MessageClassification,
  OrganizationDecision,
  ReferenceEntry,
  SectionKind,
  SemanticDocument,
  SourceLinkRef,
} from '../model/documentModel';
import { buildSourceLinkRef } from '../navigation/sourceLinks';

export interface OrganizeInput {
  conversationTitle: string | null;
  messages: ExtractedMessage[];
  references: ReferenceEntry[];
  assets: AssetMetadata[];
  diagnostics: DiagnosticsCollector;
}

const PURE_INSTRUCTION_PATTERNS = [
  /^(please\s+)?(make|keep|rewrite|reformat|format|convert|summarize|shorten|expand|simplify|translate|turn)\s+(it|this|that|the\s+above)\b/i,
  /^(now\s+)?(put|show|present)\s+(it|this|that)\s+(in|as)\s+a\s+(table|list|diagram|chart|bullet)/i,
  /^(continue|go\s+on|more\s+details|elaborate|be\s+more\s+concise)\.?$/i,
];

const QUESTION_PREFIX_STRIPPERS: Array<{ regex: RegExp; prefix?: string }> = [
  { regex: /^(?:can|could|would)\s+you\s+(?:please\s+)?explain\s+(?:what|how|why)\s+/i },
  { regex: /^(?:can|could|would)\s+you\s+(?:please\s+)?(?:describe|summarize|list|show\s+me|give\s+me|write|provide|compare|derive|prove)\s+/i },
  { regex: /^(?:please\s+)?explain\s+(?:what|how|why)\s+/i },
  { regex: /^(?:please\s+)?explain\s+/i },
  { regex: /^(?:please\s+)?describe\s+/i },
  { regex: /^(?:please\s+)?(?:define|outline|summarize|illustrate|derive|prove|compare)\s+/i },
  { regex: /^what\s+(?:is|are)\s+(?:its|their|the)\s+/i },
  { regex: /^what\s+(?:is|are)\s+/i },
  { regex: /^how\s+(?:does|do|can|to)\s+/i, prefix: 'How ' },
  { regex: /^why\s+(?:does|do|is|are)\s+/i, prefix: 'Why ' },
  { regex: /^give\s+(?:me\s+)?(?:an?\s+)?/i },
  { regex: /^show\s+(?:me\s+)?(?:an?\s+)?/i },
  { regex: /^list\s+(?:the\s+)?/i },
];

const TRAILING_AUXILIARIES = /\s+(?:is|are|works|work|means|mean|does|do)\s*$/i;

const SMALL_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'from', 'in', 'into',
  'nor', 'of', 'on', 'or', 'over', 'per', 'the', 'to', 'up', 'via', 'with',
]);

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'could', 'do', 'does',
  'explain', 'for', 'from', 'guide', 'how', 'in', 'into', 'is', 'it', 'its',
  'main', 'notes', 'of', 'on', 'or', 'overview', 'please', 'review', 'section',
  'show', 'that', 'the', 'their', 'this', 'to', 'using', 'what', 'when', 'why',
  'with', 'would', 'your',
]);

/**
 * Deterministic, structure-aware Document Organizer.
 * Transforms selected ChatGPT messages (from a single conversation or a merged
 * multi-conversation collection) into a standalone SemanticDocument without
 * inventing facts, discarding user source material, or emitting chat labels.
 */
export class DocumentOrganizer {
  private sectionSeq = 0;

  public organize(input: OrganizeInput): SemanticDocument {
    this.sectionSeq = 0;
    const { conversationTitle, messages, references, assets, diagnostics } = input;

    if (messages.length === 0) {
      return {
        title: conversationTitle,
        titleSource: conversationTitle ? 'conversation_title' : 'none',
        sections: [],
        references,
        assets,
        diagnostics: diagnostics.getAll(),
        organizationTrace: [],
      };
    }

    // Detect whether collected messages span multiple source conversations
    const distinctConversations = new Set(
      messages
        .map((m) => m.source?.conversationId)
        .filter((id): id is string => Boolean(id))
    );

    if (distinctConversations.size > 1) {
      return this.organizeMultiSource(input);
    }

    return this.organizeSingleSource(input);
  }

  /**
   * Organizes messages collected across multiple ChatGPT conversations using the
   * same deterministic rules. Respects user collection order, groups contiguous
   * turns from each source conversation, detects genuine topical relationships,
   * and preserves unrelated or conflicting material intact without inventing narrative.
   */
  private organizeMultiSource(input: OrganizeInput): SemanticDocument {
    const { messages, references, assets, diagnostics } = input;

    interface SourceRun {
      conversationId: string;
      conversationTitle: string | null;
      messages: ExtractedMessage[];
    }

    // Partition into contiguous source runs so user's chosen collection ordering is respected
    const runs: SourceRun[] = [];
    for (const msg of messages) {
      const convId = msg.source?.conversationId ?? 'unknown-source';
      const convTitle = msg.source?.conversationTitle ?? null;
      const lastRun = runs[runs.length - 1];
      if (lastRun && lastRun.conversationId === convId) {
        lastRun.messages.push(msg);
      } else {
        runs.push({
          conversationId: convId,
          conversationTitle: convTitle,
          messages: [msg],
        });
      }
    }

    // Organize each contiguous source run with the exact single-source pipeline
    const organizedRuns = runs.map((run) => {
      // Within each contiguous run from the same conversation, preserve original order if strictly ascending/non-custom
      const subDoc = this.organizeSingleSource({
        conversationTitle: run.conversationTitle,
        messages: run.messages,
        references: [],
        assets: [],
        diagnostics,
      });
      const topicTitle = subDoc.title || run.conversationTitle || null;
      const keywords = this.extractTopicKeywords(topicTitle, subDoc.sections);
      return { run, subDoc, topicTitle, keywords };
    });

    // Determine whether source runs share meaningful topical overlap
    const sharedKeywords = this.findSharedDomainKeywords(organizedRuns.map((r) => r.keywords));
    const isTopicallyRelated = sharedKeywords.length > 0;

    const unifiedSections: DocumentSection[] = [];
    const unifiedTrace: OrganizationDecision[] = [];

    // Annotate trace items with internal source conversation title (never exposed in Markdown)
    for (const entry of organizedRuns) {
      for (const decision of entry.subDoc.organizationTrace) {
        unifiedTrace.push({
          ...decision,
          sourceConversationTitle: entry.run.conversationTitle,
        });
      }
    }

    let documentTitle: string | null = null;
    let titleSource: SemanticDocument['titleSource'] = 'neutral_fallback';

    if (isTopicallyRelated) {
      // Related conversations: infer unified title from the primary shared topic or first topic title
      const firstTopicTitle = organizedRuns.find((r) => r.topicTitle)?.topicTitle ?? null;
      documentTitle = firstTopicTitle ?? this.toEditorialTitleCase(sharedKeywords.slice(0, 3).join(' & '));
      titleSource = 'opening_question';

      // Preserve every source's sections cleanly in user-chosen order without merging/rewriting text
      for (let idx = 0; idx < organizedRuns.length; idx++) {
        const { subDoc, topicTitle } = organizedRuns[idx];
        const shouldWrapUnderTopic =
          idx > 0 &&
          topicTitle &&
          topicTitle.toLowerCase() !== documentTitle.toLowerCase() &&
          (subDoc.sections.length > 1 ||
            !subDoc.sections[0]?.heading ||
            subDoc.sections[0].heading === 'Introduction' ||
            subDoc.sections[0].heading === 'Overview');

        if (shouldWrapUnderTopic && topicTitle) {
          unifiedSections.push(this.wrapSubDocumentAsSection(topicTitle, subDoc));
        } else {
          for (const sec of subDoc.sections) {
            // Avoid duplicate "Introduction" headings on subsequent related sources
            if (idx > 0 && (sec.heading === 'Introduction' || sec.heading === 'Overview') && topicTitle) {
              unifiedSections.push({ ...sec, heading: topicTitle });
            } else {
              unifiedSections.push(sec);
            }
          }
        }
      }
    } else {
      // Unrelated conversations: never force an artificial narrative; preserve each topic cleanly
      const distinctTitles = organizedRuns
        .map((r) => r.topicTitle)
        .filter((t): t is string => Boolean(t));
      const uniqueTitles = Array.from(new Set(distinctTitles));
      documentTitle =
        uniqueTitles.length === 2
          ? `${uniqueTitles[0]} & ${uniqueTitles[1]}`
          : 'Collected Reference Notes';
      titleSource = 'neutral_fallback';

      diagnostics.info(
        'MERGE_UNRELATED_SOURCES_PRESERVED',
        `Merged ${organizedRuns.length} distinct source topics without forcing an artificial narrative relationship.`
      );

      for (let idx = 0; idx < organizedRuns.length; idx++) {
        const { subDoc, topicTitle } = organizedRuns[idx];
        const heading = topicTitle || `Topic ${idx + 1}`;
        unifiedSections.push(this.wrapSubDocumentAsSection(heading, subDoc));
      }
    }

    return {
      title: documentTitle,
      titleSource,
      sections: unifiedSections,
      references,
      assets,
      diagnostics: diagnostics.getAll(),
      organizationTrace: unifiedTrace,
    };
  }

  private wrapSubDocumentAsSection(heading: string, subDoc: SemanticDocument): DocumentSection {
    if (subDoc.sections.length === 1 && !subDoc.sections[0].heading) {
      return this.createSection(
        heading,
        2,
        subDoc.sections[0].kind,
        subDoc.sections[0].blocks,
        subDoc.sections[0].sources
      );
    }

    // If the single child section is just "Introduction" or "Overview" with no subsections, collapse directly
    if (
      subDoc.sections.length === 1 &&
      subDoc.sections[0].subsections.length === 0 &&
      (subDoc.sections[0].heading === 'Introduction' || subDoc.sections[0].heading === 'Overview')
    ) {
      return this.createSection(
        heading,
        2,
        'topic',
        subDoc.sections[0].blocks,
        subDoc.sections[0].sources
      );
    }

    const parent = this.createSection(heading, 2, 'topic', []);
    for (const child of subDoc.sections) {
      if (!child.heading && child.subsections.length === 0) {
        parent.blocks.push(...this.demoteBlockHeadings(child.blocks, 1));
        if (child.sources && child.sources.length > 0) {
          parent.sources = this.mergeSourceRefs(parent.sources, child.sources);
        }
      } else {
        parent.subsections.push(this.demoteSectionDepth(child, 1));
      }
    }
    return parent;
  }

  private demoteSectionDepth(section: DocumentSection, delta: number): DocumentSection {
    const nextLevel = Math.min(6, section.level + delta) as 2 | 3 | 4 | 5 | 6;
    return {
      ...section,
      level: nextLevel,
      blocks: this.demoteBlockHeadings(section.blocks, delta),
      subsections: section.subsections.map((sub) => this.demoteSectionDepth(sub, delta)),
    };
  }

  private demoteBlockHeadings(blocks: BlockNode[], delta: number): BlockNode[] {
    return blocks.map((b) => {
      if (b.type !== 'heading') return b;
      const next = Math.min(6, b.level + delta) as 1 | 2 | 3 | 4 | 5 | 6;
      return { ...b, level: next };
    });
  }

  private extractTopicKeywords(title: string | null, sections: DocumentSection[]): Set<string> {
    const textParts: string[] = [];
    if (title) textParts.push(title);
    for (const s of sections) {
      if (s.heading) textParts.push(s.heading);
      for (const sub of s.subsections) {
        if (sub.heading) textParts.push(sub.heading);
      }
    }
    const tokens = textParts
      .join(' ')
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
    return new Set(tokens);
  }

  private findSharedDomainKeywords(keywordSets: Array<Set<string>>): string[] {
    if (keywordSets.length < 2) return [];
    const counts = new Map<string, number>();
    for (const set of keywordSets) {
      for (const word of set) {
        counts.set(word, (counts.get(word) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .filter(([, count]) => count >= 2)
      .sort((a, b) => b[1] - a[1])
      .map(([word]) => word);
  }

  private organizeSingleSource(input: OrganizeInput): SemanticDocument {
    const { conversationTitle, messages, references, assets, diagnostics } = input;
    const trace: OrganizationDecision[] = [];

    if (messages.length === 0) {
      return {
        title: conversationTitle,
        titleSource: conversationTitle ? 'conversation_title' : 'none',
        sections: [],
        references,
        assets,
        diagnostics: diagnostics.getAll(),
        organizationTrace: trace,
      };
    }

    // Step 1: Classify every message deterministically
    const classified = messages.map((msg, idx) => ({
      msg,
      classification: this.classifyMessage(msg, idx, messages),
    }));

    // Step 2: Determine safe document title
    const titleDecision = this.inferDocumentTitle(conversationTitle, classified);
    let documentTitle = titleDecision.title;
    const titleSource = titleDecision.source;
    const consumedFirstHeadingMsgId = titleDecision.consumedHeadingMsgId;
    const openingTopicUsedAsTitleMsgId = titleDecision.openingQuestionMsgId;

    // Step 3: Build coherent document sections while preserving order and fidelity
    const sections: DocumentSection[] = [];
    let pendingHeading: { text: string; kind: SectionKind; fromMsgId: string } | null = null;
    let pendingPromptSources: SourceLinkRef[] = [];
    let isFirstContentSection = true;

    const consumePendingPromptSources = (): SourceLinkRef[] => {
      const captured = pendingPromptSources;
      pendingPromptSources = [];
      return captured;
    };

    for (let i = 0; i < classified.length; i++) {
      const { msg, classification } = classified[i];
      const next = classified[i + 1];
      const msgSourceRef = buildSourceLinkRef(msg.source, msg.role, msg.rawText);
      const msgSources = msgSourceRef ? [msgSourceRef] : [];

      if (classification === 'user_question') {
        const derived = this.deriveHeadingFromQuestion(msg.rawText);

        // If this opening question established the overall document title and is followed by an explanation,
        // frame the opening explanation as "Introduction" (unless the assistant already starts with its own heading).
        if (msg.id === openingTopicUsedAsTitleMsgId && next && next.msg.role === 'assistant') {
          pendingHeading = {
            text: 'Introduction',
            kind: 'introduction',
            fromMsgId: msg.id,
          };
          pendingPromptSources = this.mergeSourceRefs(pendingPromptSources, msgSources);
          trace.push({
            messageId: msg.id,
            sourceRole: msg.role,
            classification,
            action: `Inferred document title "${documentTitle}" and framed following explanation as "Introduction".`,
            derivedHeading: 'Introduction',
          });
          continue;
        }

        // If followed by an assistant response, promote the question to a section heading
        if (next && next.msg.role === 'assistant') {
          const kind: SectionKind = /example|sample|walkthrough|demo/i.test(msg.rawText)
            ? 'example'
            : 'topic';
          pendingHeading = {
            text: derived || 'Additional Details',
            kind,
            fromMsgId: msg.id,
          };
          pendingPromptSources = this.mergeSourceRefs(pendingPromptSources, msgSources);
          trace.push({
            messageId: msg.id,
            sourceRole: msg.role,
            classification,
            action: `Converted prompt into section heading "${pendingHeading.text}".`,
            derivedHeading: pendingHeading.text,
          });
          continue;
        }

        // Unanswered user question (no assistant message selected after it): preserve neutrally so nothing is silently lost
        const combinedSources = this.mergeSourceRefs(consumePendingPromptSources(), msgSources);
        sections.push(
          this.createSection(derived || 'Topic Inquiry', 2, 'neutral', msg.blocks, combinedSources)
        );
        trace.push({
          messageId: msg.id,
          sourceRole: msg.role,
          classification,
          action: 'No following explanation selected; preserved question content in neutral section.',
          derivedHeading: derived || 'Topic Inquiry',
        });
        continue;
      }

      if (classification === 'user_instruction') {
        const hintHeading = this.deriveHeadingFromInstruction(msg.rawText);
        if (next && next.msg.role === 'assistant') {
          if (hintHeading) {
            pendingHeading = {
              text: hintHeading,
              kind: 'topic',
              fromMsgId: msg.id,
            };
          }
          pendingPromptSources = this.mergeSourceRefs(pendingPromptSources, msgSources);
          trace.push({
            messageId: msg.id,
            sourceRole: msg.role,
            classification,
            action: hintHeading
              ? `Absorbed formatting instruction and queued section heading "${hintHeading}".`
              : 'Absorbed pure formatting/steering instruction without emitting chat noise.',
            derivedHeading: hintHeading ?? undefined,
          });
          continue;
        }
        // Standalone selected instruction with no following output -> keep neutrally
        const combinedSources = this.mergeSourceRefs(consumePendingPromptSources(), msgSources);
        sections.push(this.createSection('Notes', 2, 'neutral', msg.blocks, combinedSources));
        trace.push({
          messageId: msg.id,
          sourceRole: msg.role,
          classification,
          action: 'Preserved standalone user instruction neutrally.',
        });
        continue;
      }

      if (classification === 'user_source_material') {
        const inferredHeading = this.inferSourceMaterialHeading(msg);
        const normalizedBlocks = this.normalizeBlockHeadings(msg.blocks, 3);
        const combinedSources = this.mergeSourceRefs(consumePendingPromptSources(), msgSources);
        sections.push(
          this.createSection(
            inferredHeading,
            2,
            'source_material',
            normalizedBlocks,
            combinedSources
          )
        );
        isFirstContentSection = false;
        trace.push({
          messageId: msg.id,
          sourceRole: msg.role,
          classification,
          action: `Preserved substantive user-provided source material under "${inferredHeading}".`,
          derivedHeading: inferredHeading,
        });
        continue;
      }

      // Assistant explanation / follow-up clarification / standalone note
      let blocks = [...msg.blocks];
      const pairedPromptSources = consumePendingPromptSources();
      const primaryExchangeSources = this.mergeSourceRefs(pairedPromptSources, msgSources);

      // Strip the very first H1 if we promoted it to the document title
      if (
        msg.id === consumedFirstHeadingMsgId &&
        blocks.length > 0 &&
        blocks[0].type === 'heading'
      ) {
        blocks = blocks.slice(1);
      }

      // Check whether the assistant message already begins with its own structural heading
      const firstBlockIsHeading = blocks.length > 0 && blocks[0].type === 'heading';
      const hasMultipleInternalHeadings =
        blocks.filter((b) => b.type === 'heading').length >= 2;

      if (firstBlockIsHeading || hasMultipleInternalHeadings) {
        // Split cleanly by top-level internal headings so we preserve authentic document structure
        const splitSections = this.splitByInternalHeadings(
          blocks,
          pendingHeading?.text ?? (isFirstContentSection && documentTitle ? 'Overview' : null),
          pendingHeading?.kind ?? (isFirstContentSection ? 'introduction' : 'topic'),
          primaryExchangeSources,
          msgSources
        );
        sections.push(...splitSections);
        trace.push({
          messageId: msg.id,
          sourceRole: msg.role,
          classification,
          action: `Integrated ${splitSections.length} structured section(s) from internal headings.`,
          derivedHeading: splitSections[0]?.heading ?? undefined,
        });
        pendingHeading = null;
        isFirstContentSection = false;
        continue;
      }

      // Otherwise attach under pending heading or derive/fallback safely
      const normalizedBlocks = this.normalizeBlockHeadings(blocks, 3);
      if (pendingHeading) {
        const targetLevel: 2 | 3 =
          classification === 'followup_clarification' && sections.length > 0 ? 3 : 2;
        if (targetLevel === 3 && sections.length > 0) {
          sections[sections.length - 1].subsections.push(
            this.createSection(
              pendingHeading.text,
              3,
              'clarification',
              normalizedBlocks,
              primaryExchangeSources
            )
          );
        } else {
          sections.push(
            this.createSection(
              pendingHeading.text,
              2,
              pendingHeading.kind,
              normalizedBlocks,
              primaryExchangeSources
            )
          );
        }
        trace.push({
          messageId: msg.id,
          sourceRole: msg.role,
          classification,
          action: `Placed content under "${pendingHeading.text}" (H${targetLevel}).`,
          derivedHeading: pendingHeading.text,
        });
        pendingHeading = null;
        isFirstContentSection = false;
        continue;
      }

      // No pending heading and no internal headings: decide safely whether neutral fallback is needed
      if (sections.length === 0 && documentTitle) {
        sections.push(
          this.createSection(
            'Overview',
            2,
            'introduction',
            normalizedBlocks,
            primaryExchangeSources
          )
        );
        trace.push({
          messageId: msg.id,
          sourceRole: msg.role,
          classification,
          action: 'Placed opening content under "Overview".',
          derivedHeading: 'Overview',
        });
      } else {
        const neutralHeading = sections.length === 0 ? null : `Section ${sections.length + 1}`;
        sections.push(
          this.createSection(
            neutralHeading,
            2,
            'neutral',
            normalizedBlocks,
            primaryExchangeSources
          )
        );
        diagnostics.info(
          'ORGANIZATION_NEUTRAL_FALLBACK',
          `Message #${msg.index + 1} did not have a clear topical heading; preserved in neutral structured section.`,
          { messageId: msg.id }
        );
        trace.push({
          messageId: msg.id,
          sourceRole: msg.role,
          classification,
          action: 'Preserved content in neutral structured section without inventing narrative.',
          derivedHeading: neutralHeading ?? undefined,
        });
      }
      isFirstContentSection = false;
    }

    // If document title is still null and first section has a clear heading, keep cleanly or leave null
    if (!documentTitle && sections.length === 1 && sections[0].heading && sections[0].kind !== 'neutral') {
      documentTitle = sections[0].heading;
      sections[0].heading = null;
    }

    return {
      title: documentTitle,
      titleSource,
      sections,
      references,
      assets,
      diagnostics: diagnostics.getAll(),
      organizationTrace: trace,
    };
  }

  private classifyMessage(
    msg: ExtractedMessage,
    index: number,
    all: ExtractedMessage[]
  ): MessageClassification {
    if (msg.role === 'assistant') {
      const prev = all[index - 1];
      if (
        prev &&
        prev.role === 'user' &&
        /^(what about|how about|and\s+|can you clarify|could you clarify|wait,|why does that)/i.test(
          prev.rawText.trim()
        )
      ) {
        return 'followup_clarification';
      }
      return 'assistant_explanation';
    }

    if (msg.role === 'user') {
      const hasMediaOrStructuredData = msg.blocks.some(
        (b) =>
          b.type === 'image' ||
          b.type === 'codeBlock' ||
          b.type === 'table' ||
          b.type === 'diagram' ||
          b.type === 'flowDiagram' ||
          b.type === 'timeline' ||
          b.type === 'callout' ||
          b.type === 'chart' ||
          b.type === 'mathBlock'
      );
      const wordCount = msg.rawText.split(/\s+/).filter(Boolean).length;
      const paragraphCount = msg.blocks.filter((b) => b.type === 'paragraph').length;

      // Substantial user input, uploaded files, code, or tables MUST be preserved as source material
      if (hasMediaOrStructuredData || wordCount >= 32 || paragraphCount >= 2) {
        return 'user_source_material';
      }

      const trimmed = msg.rawText.trim();
      if (PURE_INSTRUCTION_PATTERNS.some((re) => re.test(trimmed))) {
        return 'user_instruction';
      }

      return 'user_question';
    }

    return 'standalone_note';
  }

  private inferDocumentTitle(
    conversationTitle: string | null,
    classified: Array<{ msg: ExtractedMessage; classification: MessageClassification }>
  ): {
    title: string | null;
    source: SemanticDocument['titleSource'];
    consumedHeadingMsgId?: string;
    openingQuestionMsgId?: string;
  } {
    // 1. Check if the first assistant message explicitly starts with an H1 heading
    const firstAssistant = classified.find((c) => c.msg.role === 'assistant');
    if (firstAssistant) {
      const firstBlock = firstAssistant.msg.blocks[0];
      if (firstBlock && firstBlock.type === 'heading' && firstBlock.level === 1) {
        const headingText = this.inlineToPlainText(firstBlock.children).trim();
        if (headingText) {
          return {
            title: headingText,
            source: 'first_heading',
            consumedHeadingMsgId: firstAssistant.msg.id,
          };
        }
      }
    }

    // 2. If opening message is a clear topical user question (e.g. "Explain what Cloud Computing is.")
    const first = classified[0];
    if (first && first.classification === 'user_question') {
      const derived = this.deriveHeadingFromQuestion(first.msg.rawText);
      if (derived && derived.length >= 3 && derived.length <= 80) {
        return {
          title: derived,
          source: 'opening_question',
          openingQuestionMsgId: first.msg.id,
        };
      }
    }

    // 3. Use explicit conversation title from DOM if meaningful
    if (conversationTitle && conversationTitle.trim().length >= 3) {
      return {
        title: conversationTitle.trim(),
        source: 'conversation_title',
      };
    }

    // 4. Fallback: first H2 in first assistant message if single-message export
    if (classified.length === 1 && firstAssistant) {
      const firstBlock = firstAssistant.msg.blocks[0];
      if (firstBlock && firstBlock.type === 'heading') {
        const headingText = this.inlineToPlainText(firstBlock.children).trim();
        if (headingText) {
          return {
            title: headingText,
            source: 'first_heading',
            consumedHeadingMsgId: firstAssistant.msg.id,
          };
        }
      }
    }

    return { title: null, source: 'none' };
  }

  public deriveHeadingFromQuestion(rawQuestion: string): string {
    let text = rawQuestion.replace(/\s+/g, ' ').trim();
    if (!text) return '';

    // Take only the primary sentence if multiple short sentences
    const firstSentence = text.split(/(?<=[.?!])\s+/)[0] ?? text;
    text = firstSentence.replace(/[?!.:]+$/, '').trim();

    let keptPrefix = '';
    for (const rule of QUESTION_PREFIX_STRIPPERS) {
      if (rule.regex.test(text)) {
        text = text.replace(rule.regex, '').trim();
        if (rule.prefix) {
          keptPrefix = rule.prefix;
        }
        break;
      }
    }

    text = text.replace(TRAILING_AUXILIARIES, '').trim();
    text = text.replace(/^(?:the|a|an)\s+/i, '').trim();

    if (!text) return '';
    const combined = `${keptPrefix}${text}`.trim();
    return this.toEditorialTitleCase(combined);
  }

  private deriveHeadingFromInstruction(rawText: string): string | null {
    const lower = rawText.toLowerCase();
    if (lower.includes('table') || lower.includes('compare') || lower.includes('comparison')) {
      return 'Comparison Table';
    }
    if (lower.includes('summary') || lower.includes('summarize')) {
      return 'Summary';
    }
    if (lower.includes('diagram') || lower.includes('flowchart') || lower.includes('architecture')) {
      return 'System Diagram';
    }
    if (lower.includes('chart') || lower.includes('plot') || lower.includes('graph')) {
      return 'Data Visualization';
    }
    if (lower.includes('example') || lower.includes('code')) {
      return 'Implementation Example';
    }
    return null;
  }

  private inferSourceMaterialHeading(msg: ExtractedMessage): string {
    const hasImage = msg.blocks.some((b) => b.type === 'image');
    const hasCode = msg.blocks.some((b) => b.type === 'codeBlock');
    const hasTable = msg.blocks.some((b) => b.type === 'table');

    if (hasImage && !hasCode && !hasTable) return 'Provided Visual Reference';
    if (hasCode && !hasImage) return 'Provided Source Code';
    if (hasTable && !hasImage) return 'Provided Data Table';
    return 'Provided Reference Material';
  }

  private splitByInternalHeadings(
    blocks: BlockNode[],
    introHeading: string | null,
    introKind: SectionKind,
    firstSectionSources: SourceLinkRef[] = [],
    subsequentSources: SourceLinkRef[] = []
  ): DocumentSection[] {
    const result: DocumentSection[] = [];
    const headingLevels = blocks
      .filter((b): b is HeadingBlockNode => b.type === 'heading')
      .map((h) => h.level);
    const minLevel = headingLevels.length > 0 ? Math.min(...headingLevels) : 2;

    let currentSection: DocumentSection | null = null;
    let currentSub: DocumentSection | null = null;

    const nextTopSectionSources = () =>
      result.length === 0 ? firstSectionSources : subsequentSources;

    for (const block of blocks) {
      if (block.type === 'heading') {
        const headingText = this.inlineToPlainText(block.children).trim();
        const relativeDepth = block.level - minLevel;

        if (relativeDepth === 0) {
          currentSub = null;
          currentSection = this.createSection(
            headingText || 'Section',
            2,
            'topic',
            [],
            nextTopSectionSources()
          );
          result.push(currentSection);
        } else {
          const clampedLevel = Math.min(6, 2 + relativeDepth) as 3 | 4 | 5 | 6;
          if (!currentSection) {
            currentSection = this.createSection(
              introHeading,
              2,
              introKind,
              [],
              nextTopSectionSources()
            );
            result.push(currentSection);
          }
          if (clampedLevel === 3) {
            currentSub = this.createSection(headingText || 'Subsection', 3, 'topic', []);
            currentSection.subsections.push(currentSub);
          } else {
            const target = currentSub ?? currentSection;
            target.blocks.push({ ...block, level: clampedLevel });
          }
        }
      } else {
        if (!currentSection) {
          currentSection = this.createSection(
            introHeading,
            2,
            introKind,
            [],
            nextTopSectionSources()
          );
          result.push(currentSection);
        }
        if (currentSub) {
          currentSub.blocks.push(block);
        } else {
          currentSection.blocks.push(block);
        }
      }
    }

    const nonEmpty = result.filter((s) => s.blocks.length > 0 || s.subsections.length > 0);
    if (nonEmpty.length > 0 && firstSectionSources.length > 0) {
      nonEmpty[0].sources = this.mergeSourceRefs(firstSectionSources, nonEmpty[0].sources);
    }
    return nonEmpty;
  }

  private normalizeBlockHeadings(blocks: BlockNode[], baseLevel: 2 | 3 | 4): BlockNode[] {
    const headings = blocks.filter((b): b is HeadingBlockNode => b.type === 'heading');
    if (headings.length === 0) return blocks;
    const minLevel = Math.min(...headings.map((h) => h.level));
    const shift = baseLevel - minLevel;
    if (shift === 0) return blocks;
    return blocks.map((b) => {
      if (b.type !== 'heading') return b;
      const nextLevel = Math.max(2, Math.min(6, b.level + shift)) as 1 | 2 | 3 | 4 | 5 | 6;
      return { ...b, level: nextLevel };
    });
  }

  private mergeSourceRefs(
    existing: SourceLinkRef[] | undefined,
    incoming: SourceLinkRef[] | undefined
  ): SourceLinkRef[] {
    const merged: SourceLinkRef[] = [];
    const seen = new Set<string>();
    for (const list of [existing, incoming]) {
      if (!list) continue;
      for (const ref of list) {
        const key = `${ref.conversationId}::${ref.messageId}::${ref.role}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(ref);
      }
    }
    return merged;
  }

  private createSection(
    heading: string | null,
    level: 2 | 3 | 4 | 5 | 6,
    kind: SectionKind,
    blocks: BlockNode[],
    sources?: SourceLinkRef[]
  ): DocumentSection {
    this.sectionSeq += 1;
    return {
      id: `sec-${String(this.sectionSeq).padStart(3, '0')}`,
      heading,
      level,
      kind,
      blocks,
      subsections: [],
      sources: sources && sources.length > 0 ? sources : undefined,
    };
  }

  private inlineToPlainText(nodes: InlineNode[]): string {
    return nodes
      .map((n) => {
        switch (n.type) {
          case 'text':
          case 'inlineCode':
            return n.value;
          case 'inlineMath':
            return n.fallbackText ?? n.latex;
          case 'strong':
          case 'emphasis':
          case 'underline':
          case 'strikethrough':
          case 'link':
            return this.inlineToPlainText(n.children);
          case 'footnoteRef':
            return '';
          case 'badge':
            return n.text;
          case 'lineBreak':
            return ' ';
        }
      })
      .join('');
  }

  private toEditorialTitleCase(input: string): string {
    const words = input.split(/\s+/).filter(Boolean);
    return words
      .map((word, idx) => {
        // Preserve acronyms & camelCase identifiers (e.g. SQL, HTTP, KaTeX, JavaScript)
        if (/^[A-Z0-9]{2,}$/.test(word) || /[a-z][A-Z]/.test(word)) {
          return word;
        }
        const lower = word.toLowerCase();
        if (idx > 0 && idx < words.length - 1 && SMALL_WORDS.has(lower)) {
          return lower;
        }
        return lower.charAt(0).toUpperCase() + lower.slice(1);
      })
      .join(' ');
  }
}
