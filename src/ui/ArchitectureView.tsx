export function ArchitectureView() {
  const pipelineStages = [
    {
      step: '01. ChatGPT DOM & Adapter',
      module: 'src/core/dom/domAdapter.ts',
      responsibility:
        'Isolates ChatGPT selectors ([data-message-author-role], conversation IDs, titles) and filters UI chrome (copy buttons, toolbars, screen-reader labels).',
    },
    {
      step: '02. Message Detector',
      module: 'src/core/dom/messageDetector.ts',
      responsibility:
        'Scans available turns to build lightweight summaries with word counts, element feature inventories, and pre-flight degradation alerts.',
    },
    {
      step: '03. Content Extraction Engine',
      module: 'src/core/extraction/*',
      responsibility:
        'Delegates cleanly to Text, Math, Table, Code, Image, Diagram, Chart, and Link extractors. Zero coupling to Markdown, HTML, PDF, or DOCX.',
    },
    {
      step: '04. Persistent Collection Store',
      module: 'src/core/collection/collectionStore.ts',
      responsibility:
        'IndexedDB-backed local workspace storing collected message ASTs, internal source metadata, and raw binary Uint8Array assets across navigations and side panel lifecycles.',
    },
    {
      step: '05. Multi-Source Merger',
      module: 'src/core/collection/multiSourceMerger.ts',
      responsibility:
        'Rehydrates stored binary assets into one collision-free AssetManager, renumbers citation footnotes continuously, and preserves every diagnostic before handing off to the organizer.',
    },
    {
      step: '06. Document Organizer',
      module: 'src/core/organizer/documentOrganizer.ts',
      responsibility:
        'Single deterministic organizer handling both single-conversation exports and multi-conversation merges—detecting topical relationships while preserving unrelated or conflicting material intact.',
    },
    {
      step: '07. Pluggable Format Renderers',
      module: 'src/core/renderers/*',
      responsibility:
        'Implements DocumentRenderer contract. Ships with MarkdownRenderer (primary) and HtmlDocumentRenderer (proving strict extensibility for future PDF/DOCX/EPUB).',
    },
    {
      step: '08. Chrome MV3 Side Panel & Runtime',
      module: 'src/extension/*',
      responsibility:
        'Persistent chrome.sidePanel workspace stays open alongside chatgpt.com tabs, tracks active conversation switches, and coordinates local CORS-safe image fetches via the service worker.',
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
      input: 'Messages from multiple topically related conversations',
      classification: 'multi_source (related)',
      behavior:
        'Groups contiguous turns by source in user-selected order under a unified topic title while preserving distinct sections and never silently removing overlapping or conflicting details.',
    },
    {
      input: 'Messages from unrelated conversations',
      classification: 'multi_source (unrelated)',
      behavior:
        'Preserves each source topic as its own top-level section without forcing an artificial narrative or exposing internal conversation IDs in the output.',
    },
  ];

  return (
    <div className="max-w-5xl mx-auto px-6 py-8 space-y-10">
      <div className="pb-5 border-b border-slate-200">
        <h1 className="text-xl font-bold text-slate-950 tracking-tight">
          Exportino Architecture & Multi-Conversation Pipeline
        </h1>
        <p className="text-sm text-slate-600 mt-1 max-w-3xl">
          Strict separation between ChatGPT DOM extraction, persistent IndexedDB collection storage, deterministic document organization, and format-independent renderers.
        </p>
      </div>

      {/* Pipeline Table */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold text-slate-900">
          01. Unified Processing Pipeline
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
          02. Deterministic Organization & Merge Rules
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
            03. Persistent Side Panel & Storage Design
          </h2>
          <ul className="space-y-2 text-xs text-slate-600 leading-relaxed list-disc pl-4">
            <li>
              <strong className="text-slate-800">Chrome Side Panel API:</strong> Scoped to <code className="font-mono">chatgpt.com</code> and <code className="font-mono">chat.openai.com</code> tabs via <code className="font-mono">chrome.sidePanel.setOptions</code> so the workspace stays pinned across conversation navigation.
            </li>
            <li>
              <strong className="text-slate-800">IndexedDB Binary Store:</strong> Stores extracted AST items and raw <code className="font-mono">Uint8Array</code> assets locally with SHA-256 deduplication and orphan cleanup on removal—avoiding <code className="font-mono">chrome.storage.local</code> size limits.
            </li>
            <li>
              <strong className="text-slate-800">Duplicate Prevention:</strong> Every collected item carries an internal <code className="font-mono">conversationId::messageId</code> composite key that prevents accidental duplicate additions without leaking IDs into exported prose.
            </li>
            <li>
              <strong className="text-slate-800">Zero External Processing:</strong> Extraction, persistence, multi-source merging, and ZIP creation run strictly inside the browser.
            </li>
          </ul>
        </div>

        <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-3">
          <h2 className="text-base font-semibold text-slate-900">
            04. Format-Independent Renderer Contract
          </h2>
          <p className="text-xs text-slate-600 leading-relaxed">
            Both single-conversation exports and multi-conversation merged collections output the exact same <code className="font-mono">SemanticDocument</code> AST consumed by pluggable renderers:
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
            Active renderers: <span className="text-slate-800 font-medium">MarkdownRenderer</span> (primary) · <span className="text-slate-800 font-medium">HtmlDocumentRenderer</span> (secondary). Planned: PDF, DOCX, EPUB.
          </p>
        </div>
      </section>
    </div>
  );
}
