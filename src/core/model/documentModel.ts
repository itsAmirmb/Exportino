import type { DiagnosticItem } from './diagnostics';

export type MessageRole = 'user' | 'assistant' | 'unknown';

export type TableAlignment = 'left' | 'center' | 'right' | null;

export type AssetCategory = 'images' | 'diagrams' | 'charts';

export type ImageOrigin = 'uploaded' | 'generated' | 'embedded' | 'response';

export type DiagramKind =
  | 'mermaid'
  | 'svg'
  | 'flowchart'
  | 'sequence'
  | 'architecture'
  | 'unknown';

// ─── Inline Semantic Nodes ───────────────────────────────────────────────────

export interface TextNode {
  type: 'text';
  value: string;
}

export interface StrongNode {
  type: 'strong';
  children: InlineNode[];
}

export interface EmphasisNode {
  type: 'emphasis';
  children: InlineNode[];
}

export interface UnderlineNode {
  type: 'underline';
  children: InlineNode[];
}

export interface StrikethroughNode {
  type: 'strikethrough';
  children: InlineNode[];
}

export interface InlineCodeNode {
  type: 'inlineCode';
  value: string;
}

export interface InlineMathNode {
  type: 'inlineMath';
  latex: string;
  fallbackText?: string;
  degraded?: boolean;
}

export interface LinkNode {
  type: 'link';
  url: string;
  title?: string;
  children: InlineNode[];
  isCitation?: boolean;
  referenceId?: string;
}

export interface FootnoteRefNode {
  type: 'footnoteRef';
  id: string;
  label: string;
}

export type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export interface BadgeNode {
  type: 'badge';
  text: string;
  tone: BadgeTone;
}

export interface LineBreakNode {
  type: 'lineBreak';
}

export type InlineNode =
  | TextNode
  | StrongNode
  | EmphasisNode
  | UnderlineNode
  | StrikethroughNode
  | InlineCodeNode
  | InlineMathNode
  | LinkNode
  | FootnoteRefNode
  | BadgeNode
  | LineBreakNode;

// ─── Block Semantic Nodes ────────────────────────────────────────────────────

export interface HeadingBlockNode {
  type: 'heading';
  level: 1 | 2 | 3 | 4 | 5 | 6;
  children: InlineNode[];
}

export type VisualTone = 'neutral' | 'success' | 'info' | 'warning' | 'danger';

export type VisualAlign = 'start' | 'center' | 'end';

export interface VectorIconPath {
  d: string;
  fillRule?: 'nonzero' | 'evenodd';
  clipRule?: 'nonzero' | 'evenodd';
  stroke?: boolean;
  strokeWidth?: number;
}

export interface VectorIconSpec {
  viewBox: string;
  paths: VectorIconPath[];
  circles?: Array<{ cx: number; cy: number; r: number; stroke?: boolean; strokeWidth?: number }>;
  rects?: Array<{
    x: number;
    y: number;
    width: number;
    height: number;
    rx?: number;
    stroke?: boolean;
    strokeWidth?: number;
  }>;
  lines?: Array<{ x1: number; y1: number; x2: number; y2: number; strokeWidth?: number }>;
  polygons?: Array<{ points: string; stroke?: boolean }>;
  polylines?: Array<{ points: string; strokeWidth?: number }>;
  sizePx?: number;
  tone: VisualTone;
  colorRgb?: [number, number, number];
}

export interface ParagraphBlockNode {
  type: 'paragraph';
  children: InlineNode[];
  size?: 'xs' | 'sm' | 'md';
  tone?: 'default' | 'muted' | 'danger';
  align?: VisualAlign;
}

export interface ListItemNode {
  blocks: BlockNode[];
}

export interface ListBlockNode {
  type: 'list';
  ordered: boolean;
  start?: number;
  items: ListItemNode[];
}

export interface BlockquoteBlockNode {
  type: 'blockquote';
  children: BlockNode[];
}

export interface HorizontalRuleBlockNode {
  type: 'horizontalRule';
}

export interface CodeBlockNode {
  type: 'codeBlock';
  language: string | null;
  code: string;
  filename?: string;
}

export interface MathBlockNode {
  type: 'mathBlock';
  latex: string;
  fallbackText?: string;
  degraded?: boolean;
}

export interface TableCellNode {
  children: InlineNode[];
}

export interface TableBlockNode {
  type: 'table';
  headers: TableCellNode[];
  alignments: TableAlignment[];
  rows: TableCellNode[][];
}

export interface ImageBlockNode {
  type: 'image';
  assetId: string | null;
  relativePath?: string;
  alt: string;
  caption?: string;
  origin: ImageOrigin;
  originalUrl?: string;
  width?: number;
  height?: number;
  /** Rendered CSS display dimensions captured from the live ChatGPT layout */
  displayWidth?: number;
  displayHeight?: number;
  /** True when the image originates from an SVG diagram (`data:image/svg+xml` or `data-d-component="svg"`) */
  isSvg?: boolean;
  status: 'preserved' | 'unavailable';
  warningMessage?: string;
}

export interface DiagramBlockNode {
  type: 'diagram';
  diagramType: DiagramKind;
  source?: string;
  assetId: string | null;
  relativePath?: string;
  fallbackAssetId?: string | null;
  fallbackRelativePath?: string;
  caption?: string;
  status: 'preserved' | 'fallback_only' | 'unavailable';
  warningMessage?: string;
}

export interface ChartBlockNode {
  type: 'chart';
  title?: string;
  description?: string;
  assetId: string | null;
  relativePath?: string;
  dataTable?: TableBlockNode;
  specJson?: string;
  status: 'preserved' | 'fallback_only' | 'unavailable';
  warningMessage?: string;
}

export interface FlowStageNode {
  id: string;
  badge?: string;
  headerBadge?: BadgeNode;
  title: string;
  subtitle?: string;
  blocks: BlockNode[];
  connectorAfter?: 'arrow' | 'line' | 'none';
  connectorLabel?: string;
  surface?: 'plain' | 'tinted' | 'card';
  hasBorder?: boolean;
  borderTone?: VisualTone;
  borderColorRgb?: [number, number, number];
  align?: VisualAlign;
  icon?: VectorIconSpec;
}

export interface FlowDiagramBlockNode {
  type: 'flowDiagram';
  title?: string;
  direction: 'horizontal' | 'vertical';
  outerFramed?: boolean;
  stages: FlowStageNode[];
  mermaidSource?: string;
  assetId: string | null;
  relativePath?: string;
  status: 'preserved' | 'fallback_only' | 'unavailable';
  warningMessage?: string;
}

export interface TimelineItemNode {
  marker?: string;
  title?: string;
  blocks: BlockNode[];
}

export interface TimelineBlockNode {
  type: 'timeline';
  title?: string;
  subtitle?: string;
  connector: 'solid' | 'dashed' | 'none';
  ordered: boolean;
  items: TimelineItemNode[];
  footerBlocks?: BlockNode[];
}

export type CalloutVariant = 'note' | 'info' | 'tip' | 'warning' | 'card';

export interface CalloutBlockNode {
  type: 'callout';
  title?: string;
  variant: CalloutVariant;
  children: BlockNode[];
  /** Optional captured raster snapshot for rich DIL visual cards (nested grids, icons, badges) */
  snapshotAssetId?: string | null;
  snapshotRelativePath?: string;
}

export interface VisualRowBlockNode {
  type: 'visualRow';
  justify?: 'start' | 'between' | 'center' | 'end';
  align?: VisualAlign;
  items: BlockNode[];
}

export interface VisualGridBlockNode {
  type: 'visualGrid';
  columns: number;
  items: BlockNode[];
}

export interface VisualBoxBlockNode {
  type: 'visualBox';
  surface?: 'plain' | 'tinted' | 'card';
  hasBorder?: boolean;
  borderTone?: VisualTone;
  borderColorRgb?: [number, number, number];
  align?: VisualAlign;
  icon?: VectorIconSpec;
  title?: string;
  badge?: BadgeNode;
  /** Optional explicit box dimensions in CSS px (e.g. compact legend swatch dots like 9x9) */
  widthPx?: number;
  heightPx?: number;
  /** Optional explicit solid fill RGB color (e.g. colored legend dot `#16A34A` / `#3B82F6`) */
  fillColorRgb?: [number, number, number];
  /** Optional explicit border radius in CSS px (`9999` for circles/pills) */
  borderRadiusPx?: number;
  children: BlockNode[];
}

export interface PlaceholderBlockNode {
  type: 'placeholder';
  originalType: string;
  reason: string;
  diagnosticId?: string;
}

export type BlockNode =
  | HeadingBlockNode
  | ParagraphBlockNode
  | ListBlockNode
  | BlockquoteBlockNode
  | HorizontalRuleBlockNode
  | CodeBlockNode
  | MathBlockNode
  | TableBlockNode
  | ImageBlockNode
  | DiagramBlockNode
  | FlowDiagramBlockNode
  | TimelineBlockNode
  | CalloutBlockNode
  | VisualRowBlockNode
  | VisualGridBlockNode
  | VisualBoxBlockNode
  | ChartBlockNode
  | PlaceholderBlockNode;

// ─── References & Assets ─────────────────────────────────────────────────────

export interface ReferenceEntry {
  id: string;
  label: string;
  url: string;
  title?: string;
}

export interface AssetMetadata {
  id: string;
  category: AssetCategory;
  filename: string;
  relativePath: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
  originUrl?: string;
  description?: string;
}

// ─── Message Detection & Extraction Intermediate Model ───────────────────────

export interface ContentFeatureCounts {
  headings: number;
  math: number;
  tables: number;
  codeBlocks: number;
  images: number;
  diagrams: number;
  charts: number;
  links: number;
}

export interface DetectedMessageSummary {
  id: string;
  index: number;
  role: MessageRole;
  previewText: string;
  wordCount: number;
  features: ContentFeatureCounts;
  hasPotentialIssues: boolean;
}

export interface MessageSourceInfo {
  conversationId: string;
  conversationTitle: string | null;
  conversationUrl?: string;
  originalMessageId: string;
  originalIndex: number;
  snippet?: string;
  capturedAt: number;
  compositeKey: string;
}

export interface SourceLinkRef {
  role: MessageRole;
  conversationId: string;
  conversationTitle: string | null;
  conversationUrl: string;
  messageId: string;
  messageIndex: number;
  snippet?: string;
  deepLinkUrl: string;
}

export interface ExtractedMessage {
  id: string;
  index: number;
  role: MessageRole;
  rawText: string;
  blocks: BlockNode[];
  references: ReferenceEntry[];
  incomplete: boolean;
  /** Internal source traceability metadata (never exposed in exported document prose) */
  source?: MessageSourceInfo;
}

// ─── Semantic Document Model (Format-Independent Output of Organizer) ────────

export type MessageClassification =
  | 'user_question'
  | 'user_instruction'
  | 'user_source_material'
  | 'assistant_explanation'
  | 'followup_clarification'
  | 'standalone_note';

export type SectionKind =
  | 'introduction'
  | 'topic'
  | 'source_material'
  | 'example'
  | 'clarification'
  | 'neutral';

export interface DocumentSection {
  id: string;
  heading: string | null;
  level: 2 | 3 | 4 | 5 | 6;
  kind: SectionKind;
  blocks: BlockNode[];
  subsections: DocumentSection[];
  /** Original ChatGPT source references (prompt and/or assistant response) for direct navigation */
  sources?: SourceLinkRef[];
}

export interface OrganizationDecision {
  messageId: string;
  sourceRole: MessageRole;
  sourceConversationTitle?: string | null;
  classification: MessageClassification;
  action: string;
  derivedHeading?: string;
}

export interface SemanticDocument {
  title: string | null;
  titleSource: 'conversation_title' | 'first_heading' | 'opening_question' | 'neutral_fallback' | 'none';
  sections: DocumentSection[];
  references: ReferenceEntry[];
  assets: AssetMetadata[];
  diagnostics: DiagnosticItem[];
  organizationTrace: OrganizationDecision[];
}

export interface ExtractionProgressEvent {
  stage:
    | 'detecting'
    | 'extracting'
    | 'resolving_assets'
    | 'organizing'
    | 'rendering'
    | 'packaging'
    | 'complete';
  percent: number;
  detail: string;
}
