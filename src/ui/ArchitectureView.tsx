export function ArchitectureView() {
  const pipelineStages = [
    {
      step: '01. ChatGPT DOM & Adapter',
      module: 'src/core/dom/domAdapter.ts',
      responsibility:
        'Isolates ChatGPT selectors ([data-message-author-role], conversation turns) and filters UI chrome (copy buttons, toolbars, screen-reader labels).',
    },
    {
      step: '02. Message Detector',
      module: 'src/core/dom/messageDetector.ts',
      responsibility:
        'Scans available turns to build lightweight popup summaries with word counts, element feature inventories, and pre-flight degradation alerts.',
    },
    {
      step: '03. Content Extraction Engine',
      module: 'src/core/extraction/*',
      responsibility:
        'Delegates cleanly to Text, Math, Table, Code, Image, Diagram, Chart, and Link extractors. Zero coupling to Markdown, HTML, PDF, or DOCX.',
    },
    {
      step: '04. Semantic Document Model',
      module: 'src/core/model/documentModel.ts',
      responsibility:
        'Format-independent AST (SemanticDocument, DocumentSection, BlockNode, InlineNode, AssetMetadata, DiagnosticItem).',
    },
    {
      step: '05. Document Organizer',
      module: 'src/core/organizer/documentOrganizer.ts',
      responsibility:
        'Deterministic, rule-based transformation turning questions into headings, preserving user source material, absorbing pure steering commands, and falling back neutrally when ambiguous.',
    },
    {
      step: '06. Pluggable Format Renderers',
      module: 'src/core/renderers/*',
      responsibility:
        'Implements DocumentRenderer contract. Ships with MarkdownRenderer (primary) and HtmlDocumentRenderer (proving strict extensibility for future PDF/DOCX/EPUB).',
    },
    {
      step: '07. Asset Manager & Package Builder',
      module: 'src/core/packaging/*',
      responsibility:
        'Preserves original file bytes, detects true MIME types from magic bytes, deduplicates via SHA-256, and emits clean chatgpt-export.zip.',
    },
    {
      step: '08. Chrome MV3 Transport',
      module: 'src/extension/*',
      responsibility:
        'Content script runs extraction on chatgpt.com; background service worker fetches CORS-restricted CDN bytes locally; Popup triggers chrome.downloads.',
    },
  ];

  const organizationRules = [
    {
      input: 'Short topical user question (e.g. "Explain what Cloud Computing is.")',
      classification: 'user_question',
      behavior:
        'Derives clean editorial title ("Cloud Computing") or H2 section heading ("Main Advantages") when followed by an assistant response.',
    },
    {
      input: 'Pure formatting instruction (e.g. "Summarize it in a table.")',
      classification: 'user_instruction',
      behavior:
        'Absorbed without polluting the standalone document with chat steering text; optionally contributes a clean heading ("Comparison Table").',
    },
    {
      input: 'Substantive user text, uploaded images, pasted code, or tables',
      classification: 'user_source_material',
      behavior:
        'Never discarded. Preserved intact under a structured reference section ("Provided Reference Material" / "Provided Source Code").',
    },
    {
      input: 'Assistant explanation containing internal headings',
      classification: 'assistant_explanation',
      behavior:
        'Promotes leading H1 to document title when appropriate and splits internal headings cleanly while normalizing heading levels.',
    },
    {
      input: 'Disconnected or ambiguous message selection',
      classification: 'neutral fallback',
      behavior:
        'Preserved in neutral structured sections without inventing narrative facts or emitting User:/Assistant: transcript labels.',
    },
  ];

  return (
    <div className="max-w-5xl mx-auto px-6 py-8 space-y-10">
      <div className="pb-5 border-b border-slate-200">
        <h1 className="text-xl font-bold text-slate-950 tracking-tight">
          System Architecture & Module Contracts
        </h1>
        <p className="text-sm text-slate-600 mt-1 max-w-3xl">
          Strict separation between ChatGPT DOM extraction, the format-independent Semantic Document Model, deterministic document organization, and pluggable output renderers.
        </p>
      </div>

      {/* Pipeline Table */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold text-slate-900">
          01. Decoupled Processing Pipeline
        </h2>
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-left text-xs text-slate-600">
                <th className="px-4 py-2.5 font-semibold">Stage</th>
                <th className="px-4 py-2.5 font-semibold">Module Boundary</th>
                <th className="px-4 py-2.5 font-semibold">Responsibility</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {pipelineStages.map((s) => (
                <tr key={s.step} className="align-top">
                  <td className="px-4 py-3 font-medium text-slate-900 whitespace-nowrap">
                    {s.step}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-teal-800 whitespace-nowrap">
                    {s.module}
                  </td>
                  <td className="px-4 py-3 text-slate-600 text-xs leading-relaxed">
                    {s.responsibility}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Document Organization Rules */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold text-slate-900">
          02. Deterministic Document Organization Rules
        </h2>
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-left text-xs text-slate-600">
                <th className="px-4 py-2.5 font-semibold">Detected Pattern</th>
                <th className="px-4 py-2.5 font-semibold">Classification</th>
                <th className="px-4 py-2.5 font-semibold">Document Transformation</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {organizationRules.map((r) => (
                <tr key={r.classification} className="align-top">
                  <td className="px-4 py-3 text-xs text-slate-800">{r.input}</td>
                  <td className="px-4 py-3 font-mono text-xs text-teal-800 whitespace-nowrap">
                    {r.classification}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-600 leading-relaxed">{r.behavior}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Chrome MV3 Constraints & Future Renderers */}
      <section className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-3">
          <h2 className="text-base font-semibold text-slate-900">
            03. Chrome Manifest V3 Constraints
          </h2>
          <ul className="space-y-2 text-xs text-slate-600 leading-relaxed list-disc pl-4">
            <li>
              <strong className="text-slate-800">Ephemeral Service Worker:</strong> Background worker holds zero in-memory conversation state; it only proxies binary image fetches for host-permitted ChatGPT CDN origins.
            </li>
            <li>
              <strong className="text-slate-800">Local-Only Processing:</strong> All DOM parsing, semantic organization, SHA-256 hashing, and JSZip packaging occur strictly inside the browser without external APIs or LLM dependencies.
            </li>
            <li>
              <strong className="text-slate-800">Minimal Permissions:</strong> Requests only <code className="font-mono">activeTab</code>, <code className="font-mono">scripting</code>, <code className="font-mono">downloads</code>, and <code className="font-mono">storage</code>.
            </li>
            <li>
              <strong className="text-slate-800">Graceful Degradation:</strong> Tainted canvases, expired signed URLs, and missing KaTeX annotations produce explicit <code className="font-mono">DiagnosticItem</code> entries and non-silent document placeholders.
            </li>
          </ul>
        </div>

        <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-3">
          <h2 className="text-base font-semibold text-slate-900">
            04. Extensible Renderer Interface
          </h2>
          <p className="text-xs text-slate-600 leading-relaxed">
            New formats implement a single interface consuming <code className="font-mono">SemanticDocument</code> without touching any DOM extractor:
          </p>
          <pre className="p-3 rounded-md bg-slate-950 text-slate-100 font-mono text-[11px] leading-relaxed overflow-x-auto">
{`export interface DocumentRenderer {
  readonly format: 'markdown' | 'html' | 'pdf' | 'docx' | 'epub';
  readonly displayName: string;
  readonly fileExtension: string;
  render(doc: SemanticDocument, options?: RenderOptions): RenderedOutput;
}`}
          </pre>
          <p className="text-xs text-slate-500">
            Active renderers: <span className="text-slate-800 font-medium">MarkdownRenderer</span> (primary v1) · <span className="text-slate-800 font-medium">HtmlDocumentRenderer</span> (secondary proof). Planned: PDF, DOCX, EPUB.
          </p>
        </div>
      </section>
    </div>
  );
}
