import {
  GENERATED_ILLUSTRATION_PNG,
  UPLOADED_ARCHITECTURE_PNG,
} from './syntheticAssets';

export interface ConversationFixture {
  id: string;
  name: string;
  category: string;
  description: string;
  conversationTitle: string;
  /** Default selected message IDs (if omitted, all messages are selected) */
  defaultSelectedIds?: string[];
  /** Realistic ChatGPT DOM HTML fragment */
  html: string;
}

const ARCHITECTURE_SVG = `<svg data-diagram="true" data-diagram-kind="architecture" width="440" height="160" viewBox="0 0 440 160" xmlns="http://www.w3.org/2000/svg">
  <rect x="0" y="0" width="440" height="160" rx="8" fill="#f8fafc" stroke="#e2e8f0" />
  <rect x="20" y="50" width="100" height="54" rx="6" fill="#ffffff" stroke="#0f766e" stroke-width="1.5" />
  <text x="70" y="74" text-anchor="middle" font-family="sans-serif" font-size="11" font-weight="600" fill="#0f172a">DOM Adapter</text>
  <text x="70" y="90" text-anchor="middle" font-family="sans-serif" font-size="9" fill="#475569">Message Nodes</text>
  <line x1="120" y1="77" x2="164" y2="77" stroke="#0f766e" stroke-width="1.5" />
  <polygon points="164,73 172,77 164,81" fill="#0f766e" />
  <rect x="172" y="50" width="106" height="54" rx="6" fill="#0f766e" />
  <text x="225" y="74" text-anchor="middle" font-family="sans-serif" font-size="11" font-weight="600" fill="#ffffff">Semantic AST</text>
  <text x="225" y="90" text-anchor="middle" font-family="sans-serif" font-size="9" fill="#ccfbf1">Format-Agnostic</text>
  <line x1="278" y1="77" x2="322" y2="77" stroke="#0f766e" stroke-width="1.5" />
  <polygon points="322,73 330,77 322,81" fill="#0f766e" />
  <rect x="330" y="50" width="90" height="54" rx="6" fill="#ffffff" stroke="#334155" stroke-width="1.5" />
  <text x="375" y="74" text-anchor="middle" font-family="sans-serif" font-size="11" font-weight="600" fill="#0f172a">Renderers</text>
  <text x="375" y="90" text-anchor="middle" font-family="sans-serif" font-size="9" fill="#475569">MD · HTML · PDF</text>
</svg>`;

const MERMAID_RENDERED_SVG = `<svg width="360" height="120" viewBox="0 0 360 120" xmlns="http://www.w3.org/2000/svg">
  <rect width="360" height="120" rx="6" fill="#ffffff" stroke="#e2e8f0" />
  <rect x="18" y="38" width="84" height="42" rx="4" fill="#f0fdfa" stroke="#0f766e" />
  <text x="60" y="63" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#0f172a">Client</text>
  <line x1="102" y1="59" x2="138" y2="59" stroke="#475569" stroke-width="1.5" />
  <rect x="138" y="38" width="84" height="42" rx="4" fill="#f8fafc" stroke="#334155" />
  <text x="180" y="63" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#0f172a">API Gateway</text>
  <line x1="222" y1="59" x2="258" y2="59" stroke="#475569" stroke-width="1.5" />
  <rect x="258" y="38" width="84" height="42" rx="4" fill="#f0fdfa" stroke="#0f766e" />
  <text x="300" y="63" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#0f172a">Worker Pool</text>
</svg>`;

export const CONVERSATION_FIXTURES: ConversationFixture[] = [
  {
    id: 'simple-cloud-computing',
    name: '01. Cloud Computing (Spec Example)',
    category: 'Simple conversation',
    description: 'Verifies turning Q&A messages into a clean titled article without User/Assistant labels.',
    conversationTitle: 'Cloud Computing Overview',
    html: `
      <div data-conversation-title="Cloud Computing Overview">
        <article data-testid="conversation-turn-1" data-message-author-role="user" data-message-id="cc-1">
          <div data-message-content><p>Explain what Cloud Computing is.</p></div>
        </article>
        <article data-testid="conversation-turn-2" data-message-author-role="assistant" data-message-id="cc-2">
          <div class="markdown">
            <p>Cloud Computing is a model for delivering configurable computing resources—including servers, storage, databases, networking, and analytics—over the internet on an on-demand basis.</p>
            <p>Instead of owning and maintaining physical data centers, organizations provision capacity dynamically and pay strictly for the resources they consume.</p>
          </div>
          <div data-chatgpt-chrome="true"><button>Copy</button></div>
        </article>
        <article data-testid="conversation-turn-3" data-message-author-role="user" data-message-id="cc-3">
          <div data-message-content><p>What are its main advantages?</p></div>
        </article>
        <article data-testid="conversation-turn-4" data-message-author-role="assistant" data-message-id="cc-4">
          <div class="markdown">
            <p>Cloud computing provides several operational and economic advantages:</p>
            <ul>
              <li><strong>Elastic scalability:</strong> Workloads scale up or down automatically in response to real-time traffic demand.</li>
              <li><strong>Capital efficiency:</strong> Replaces fixed hardware procurement with variable, usage-based operational expenditure.</li>
              <li><strong>Global reliability:</strong> Multi-region replication improves fault tolerance and disaster recovery.</li>
            </ul>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'multiple-selected-subset',
    name: '02. Selective Multi-Message Export',
    category: 'Multiple selected messages',
    description: 'Selects a non-contiguous subset (turns 3–6) while ignoring earlier warm-up turns.',
    conversationTitle: 'PostgreSQL Indexing Guide',
    defaultSelectedIds: ['pg-3', 'pg-4', 'pg-5', 'pg-6'],
    html: `
      <div data-conversation-title="PostgreSQL Indexing Guide">
        <article data-message-author-role="user" data-message-id="pg-1">
          <div data-message-content><p>Hi, I need help with databases today.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="pg-2">
          <div class="markdown"><p>Sure! Let me know which database engine and workload you are tuning.</p></div>
        </article>
        <article data-message-author-role="user" data-message-id="pg-3">
          <div data-message-content><p>Explain how B-Tree indexes work in PostgreSQL.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="pg-4">
          <div class="markdown">
            <p>A B-Tree index stores sorted key pointers in a balanced tree structure, enabling logarithmic lookup time for equality and range predicates.</p>
            <p>PostgreSQL uses B-Tree as its default index type whenever you run <code>CREATE INDEX</code> without specifying an access method.</p>
          </div>
        </article>
        <article data-message-author-role="user" data-message-id="pg-5">
          <div data-message-content><p>When should you use a GIN index instead?</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="pg-6">
          <div class="markdown">
            <p>Use a <strong>Generalized Inverted Index (GIN)</strong> when column values contain multiple searchable elements, such as <code>JSONB</code> documents, arrays, or full-text search vectors (<code>tsvector</code>).</p>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'mixed-user-source-and-assistant',
    name: '03. Mixed User Source & Steering',
    category: 'Mixed user and assistant messages',
    description: 'Preserves substantive user-provided schema/code while absorbing a pure formatting instruction.',
    conversationTitle: 'Order Query Optimization',
    html: `
      <div data-conversation-title="Order Query Optimization">
        <article data-message-author-role="user" data-message-id="mix-1">
          <div data-message-content>
            <p>Here is our production order reporting query and observed latency profile. The table currently holds 42 million rows and the reporting job times out during end-of-month reconciliation windows.</p>
            <pre data-language="sql"><code class="language-sql">SELECT customer_id, SUM(total_cents)
FROM orders
WHERE status = 'settled'
  AND created_at >= '2026-01-01'
GROUP BY customer_id;</code></pre>
            <p>We need an indexing strategy that avoids full sequential scans while keeping write amplification minimal.</p>
          </div>
        </article>
        <article data-message-author-role="assistant" data-message-id="mix-2">
          <div class="markdown">
            <h2>Root Cause &amp; Partial Covering Index</h2>
            <p>Filtering on <code>status = 'settled'</code> alongside a range predicate on <code>created_at</code> benefits most from a partial composite index.</p>
            <pre data-language="sql"><code class="language-sql">CREATE INDEX CONCURRENTLY idx_orders_settled_created
ON orders (created_at, customer_id)
INCLUDE (total_cents)
WHERE status = 'settled';</code></pre>
          </div>
        </article>
        <article data-message-author-role="user" data-message-id="mix-3">
          <div data-message-content><p>Summarize it in a table.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="mix-4">
          <div class="markdown">
            <table>
              <thead>
                <tr><th align="left">Strategy</th><th align="right">Scan Type</th><th align="right">Write Overhead</th></tr>
              </thead>
              <tbody>
                <tr><td>Baseline (no index)</td><td align="right">Seq Scan</td><td align="right">None</td></tr>
                <tr><td>Partial Covering Index</td><td align="right">Index-Only Scan</td><td align="right">Low</td></tr>
              </tbody>
            </table>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'complex-markdown',
    name: '04. Rich Editorial & Nested Lists',
    category: 'Complex Markdown',
    description: 'Tests H1–H4 hierarchy, bold, italic, underline, strikethrough, nested ordered/unordered lists, blockquotes, and horizontal rules.',
    conversationTitle: 'Technical Writing Style Standards',
    html: `
      <div data-conversation-title="Technical Writing Style Standards">
        <article data-message-author-role="assistant" data-message-id="md-1">
          <div class="markdown">
            <h1>Technical Documentation Standards</h1>
            <p>Clear engineering documents rely on <strong>precise terminology</strong>, <em>disciplined structure</em>, <u>explicit constraints</u>, and the removal of <del>ambiguous filler phrases</del>.</p>
            <blockquote>
              <p>Every heading should communicate a concrete decision or concept, never a vague placeholder.</p>
            </blockquote>
            <hr />
            <h2>Document Structure Checklist</h2>
            <ol>
              <li>
                <p>Establish scope and audience up front.</p>
                <ul>
                  <li>State prerequisites clearly.</li>
                  <li>Define non-goals to bound expectations.</li>
                </ul>
              </li>
              <li>
                <p>Organize explanations from invariants to edge cases.</p>
                <ol start="3">
                  <li>Document failure modes alongside recovery steps.</li>
                  <li>Link authoritative references directly.</li>
                </ol>
              </li>
            </ol>
            <h3>Verification Criteria</h3>
            <p>Reviewers verify structural fidelity against the <a href="https://commonmark.org/help/" title="CommonMark Reference">CommonMark specification</a>.</p>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'mathematical-formulas',
    name: '05. Linear Algebra & KaTeX Math',
    category: 'Mathematical formulas',
    description: 'Tests inline LaTeX, block equations, matrices, multi-line aligned derivations, and degraded fallback diagnostics.',
    conversationTitle: 'Eigenvalues and Matrix Decomposition',
    html: `
      <div data-conversation-title="Eigenvalues and Matrix Decomposition">
        <article data-message-author-role="user" data-message-id="math-1">
          <div data-message-content><p>Explain Eigenvalue Decomposition and Singular Value Decomposition.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="math-2">
          <div class="markdown">
            <p>For a square matrix <span class="katex"><math><semantics><annotation encoding="application/x-tex">A \\in \\mathbb{R}^{n \\times n}</annotation></semantics></math><span class="katex-html">A ∈ ℝ^(n×n)</span></span>, a non-zero vector <span class="katex"><math><semantics><annotation encoding="application/x-tex">\\mathbf{v}</annotation></semantics></math><span class="katex-html">v</span></span> is an eigenvector with eigenvalue <span class="katex"><math><semantics><annotation encoding="application/x-tex">\\lambda</annotation></semantics></math><span class="katex-html">λ</span></span> when:</p>
            <div class="katex-display">
              <span class="katex"><math display="block"><semantics><annotation encoding="application/x-tex">A\\mathbf{v} = \\lambda \\mathbf{v}</annotation></semantics></math><span class="katex-html">Av = λv</span></span>
            </div>
            <p>For a concrete 2×2 symmetric matrix:</p>
            <div class="katex-display">
              <span class="katex"><math display="block"><semantics><annotation encoding="application/x-tex">A = \\begin{bmatrix} 4 &amp; 1 \\\\ 1 &amp; 3 \\end{bmatrix}</annotation></semantics></math><span class="katex-html">[4 1; 1 3]</span></span>
            </div>
            <p>Its multi-line characteristic polynomial derivation is:</p>
            <div class="katex-display">
              <span class="katex"><math display="block"><semantics><annotation encoding="application/x-tex">\\begin{aligned}\n\\det(A - \\lambda I) &amp;= (4 - \\lambda)(3 - \\lambda) - 1 \\\\\n&amp;= \\lambda^2 - 7\\lambda + 11 = 0\n\\end{aligned}</annotation></semantics></math><span class="katex-html">det(A - λI) = λ² - 7λ + 11 = 0</span></span>
            </div>
            <p>Inaccessible annotation fallback test: <span class="katex"><span class="katex-html">σ₁ ≥ σ₂ ≥ 0</span></span>.</p>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'tables-alignment-formatting',
    name: '06. Aligned Tables & Nested Cells',
    category: 'Tables',
    description: 'Verifies table headers, left/center/right column alignment, and bold/code/inline-math/links inside cells.',
    conversationTitle: 'Consensus Protocol Comparison',
    html: `
      <div data-conversation-title="Consensus Protocol Comparison">
        <article data-message-author-role="user" data-message-id="tbl-1">
          <div data-message-content><p>Compare Raft, Paxos, and PBFT consensus protocols.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="tbl-2">
          <div class="markdown">
            <p>The table below compares fault tolerance, message complexity, and primary specifications:</p>
            <table>
              <thead>
                <tr>
                  <th align="left">Protocol</th>
                  <th align="center">Fault Model</th>
                  <th align="right">Quorum Size</th>
                  <th align="left">Reference</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td align="left"><strong>Raft</strong></td>
                  <td align="center">Crash-stop</td>
                  <td align="right"><span class="katex"><math><semantics><annotation encoding="application/x-tex">\\lfloor n/2 \\rfloor + 1</annotation></semantics></math><span class="katex-html">⌊n/2⌋ + 1</span></span></td>
                  <td align="left"><a href="https://raft.github.io/raft.pdf">Ongaro &amp; Ousterhout</a></td>
                </tr>
                <tr>
                  <td align="left"><strong>Multi-Paxos</strong></td>
                  <td align="center">Crash-stop</td>
                  <td align="right"><code>2f + 1</code></td>
                  <td align="left"><a href="https://lamport.azurewebsites.net/pubs/paxos-simple.pdf">Lamport (2001)</a></td>
                </tr>
                <tr>
                  <td align="left"><strong>PBFT</strong></td>
                  <td align="center">Byzantine</td>
                  <td align="right"><code>3f + 1</code></td>
                  <td align="left"><a href="https://pmg.csail.mit.edu/papers/osdi99.pdf">Castro &amp; Liskov</a></td>
                </tr>
              </tbody>
            </table>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'code-blocks-indentation',
    name: '07. Multi-Language Code & Indentation',
    category: 'Code blocks',
    description: 'Tests exact indentation preservation, language identification, UI chrome removal, and nested backtick fence escaping.',
    conversationTitle: 'Deterministic Retry Backoff Implementation',
    html: `
      <div data-conversation-title="Deterministic Retry Backoff Implementation">
        <article data-message-author-role="user" data-message-id="code-1">
          <div data-message-content><p>Show an exponential backoff helper in TypeScript and Python.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="code-2">
          <div class="markdown">
            <p>Use <code>computeDelayMs</code> with a bounded cap to avoid thundering-herd retries.</p>
            <div data-chatgpt-chrome="true" class="chatgpt-toolbar"><span data-code-lang>typescript</span><button class="copy-code-btn">Copy code</button></div>
            <pre data-language="typescript"><code class="language-typescript">export function computeDelayMs(attempt: number, baseMs = 200, maxMs = 10_000): number {
  const exp = baseMs * Math.pow(2, attempt);
  if (exp >= maxMs) {
    return maxMs;
  }
  return exp;
}</code></pre>
            <p>Equivalent implementation in Python:</p>
            <pre data-language="python"><code class="language-python">def compute_delay_ms(attempt: int, base_ms: int = 200, max_ms: int = 10_000) -> int:
    exp = base_ms * (2 ** attempt)
    return min(exp, max_ms)</code></pre>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'uploaded-images',
    name: '08. User-Uploaded Image Integrity',
    category: 'Uploaded images',
    description: 'Extracts a user-uploaded PNG preserving original bytes and exact SHA-256 hash inside assets/images/.',
    conversationTitle: 'Service Mesh Topology Review',
    html: `
      <div data-conversation-title="Service Mesh Topology Review">
        <article data-message-author-role="user" data-message-id="up-1">
          <div data-message-content>
            <p>Here is our current edge-to-worker topology diagram from the internal runbook. Please review the single-link handoff between ingress and compute nodes.</p>
            <figure>
              <img src="${UPLOADED_ARCHITECTURE_PNG.dataUri}" alt="Ingress to Worker Topology" data-image-origin="uploaded" width="220" height="120" />
              <figcaption>Uploaded production topology schematic</figcaption>
            </figure>
          </div>
        </article>
        <article data-message-author-role="assistant" data-message-id="up-2">
          <div class="markdown">
            <h2>Topology Assessment</h2>
            <p>The direct single-hop link between the ingress node and worker pool simplifies latency budgeting, but introducing a redundant active-active proxy pair removes the single point of failure.</p>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'generated-images',
    name: '09. Generated Image Preservation',
    category: 'Generated images',
    description: 'Extracts a ChatGPT-generated PNG with lossless byte fidelity and relative Markdown reference.',
    conversationTitle: 'Editorial Cover Concept',
    html: `
      <div data-conversation-title="Editorial Cover Concept">
        <article data-message-author-role="user" data-message-id="gen-1">
          <div data-message-content><p>Generate a minimalist alpine dusk illustration for our annual report cover.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="gen-2">
          <div class="markdown" data-generated-image="true">
            <p>Here is the minimalist layered ridge composition with muted teal and slate tones:</p>
            <figure>
              <img src="${GENERATED_ILLUSTRATION_PNG.dataUri}" alt="Minimalist Alpine Dusk Cover" data-image-origin="generated" width="220" height="120" />
              <figcaption>Generated cover artwork — layered dusk horizon</figcaption>
            </figure>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'mermaid-diagrams',
    name: '10. Mermaid Flow & Sequence Diagrams',
    category: 'Mermaid diagrams',
    description: 'Preserves original Mermaid source (.mmd + fenced block) alongside rendered SVG static fallback.',
    conversationTitle: 'Asynchronous Job Dispatch Flow',
    html: `
      <div data-conversation-title="Asynchronous Job Dispatch Flow">
        <article data-message-author-role="user" data-message-id="mmd-1">
          <div data-message-content><p>Illustrate the asynchronous job dispatch sequence with Mermaid.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="mmd-2">
          <div class="markdown">
            <p>The gateway enqueues jobs immediately and streams completion events asynchronously:</p>
            <div data-mermaid-container="true" data-diagram-title="Job Dispatch Architecture" data-mermaid-source="flowchart LR&#10;  Client[Client App] --&gt; GW[API Gateway]&#10;  GW --&gt; Pool[Worker Pool]">
              ${MERMAID_RENDERED_SVG}
            </div>
            <p>Sequence interaction detail:</p>
            <pre data-language="mermaid"><code class="language-mermaid">sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant W as Worker
  C->>G: POST /jobs
  G-->>C: 202 Accepted (job_id)
  G->>W: Dispatch Task
  W-->>G: Result Stored</code></pre>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'svg-diagrams',
    name: '11. Standalone Vector SVG Diagram',
    category: 'SVG',
    description: 'Serializes inline architectural SVG diagrams with valid XML namespace into assets/diagrams/.',
    conversationTitle: 'Format-Independent Export Pipeline',
    html: `
      <div data-conversation-title="Format-Independent Export Pipeline">
        <article data-message-author-role="user" data-message-id="svg-1">
          <div data-message-content><p>Describe the decoupled document conversion pipeline.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="svg-2">
          <div class="markdown">
            <p>Decoupling extraction from rendering ensures new output targets (PDF, DOCX, EPUB) require zero changes to DOM parsing.</p>
            <figure>
              ${ARCHITECTURE_SVG}
              <figcaption>Pipeline stages from ChatGPT DOM to independent format renderers</figcaption>
            </figure>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'canvas-charts',
    name: '12. Canvas Chart & Data Fallback',
    category: 'Charts',
    description: 'Rasterizes a live <canvas> chart to PNG in assets/charts/ while preserving the accessible data table.',
    conversationTitle: 'Inference Latency Benchmarks',
    html: `
      <div data-conversation-title="Inference Latency Benchmarks">
        <article data-message-author-role="user" data-message-id="cht-1">
          <div data-message-content><p>Plot P95 inference latency across batch sizes 1 through 32.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="cht-2">
          <div class="markdown">
            <p>Latency scales sub-linearly up to batch size 8 before memory bandwidth saturation increases tail latency:</p>
            <figure data-chart="true" data-chart-title="P95 Inference Latency by Batch Size">
              <canvas data-chart-demo="latency" width="420" height="210" aria-label="P95 Inference Latency by Batch Size"></canvas>
              <figcaption>P95 latency measured in milliseconds across batch sizes</figcaption>
              <table>
                <thead>
                  <tr><th align="left">Batch Size</th><th align="right">P95 Latency (ms)</th></tr>
                </thead>
                <tbody>
                  <tr><td>1</td><td align="right">18</td></tr>
                  <tr><td>4</td><td align="right">27</td></tr>
                  <tr><td>8</td><td align="right">41</td></tr>
                  <tr><td>16</td><td align="right">64</td></tr>
                  <tr><td>32</td><td align="right">109</td></tr>
                </tbody>
              </table>
            </figure>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'mixed-content-complete',
    name: '13. Mixed-Content & Fidelity Diagnostics',
    category: 'Mixed-content documents',
    description: 'Comprehensive end-to-end document with math, code, tables, citations, uploaded image, SVG, canvas chart, AND a simulated unavailable image to verify graceful degradation.',
    conversationTitle: 'Transformer Attention Mechanics',
    html: `
      <div data-conversation-title="Transformer Attention Mechanics">
        <article data-message-author-role="user" data-message-id="full-1">
          <div data-message-content><p>Explain Scaled Dot-Product Attention in Transformer models.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="full-2">
          <div class="markdown">
            <p>Scaled dot-product attention computes relevance weights between queries <span class="katex"><math><semantics><annotation encoding="application/x-tex">Q</annotation></semantics></math><span class="katex-html">Q</span></span>, keys <span class="katex"><math><semantics><annotation encoding="application/x-tex">K</annotation></semantics></math><span class="katex-html">K</span></span>, and values <span class="katex"><math><semantics><annotation encoding="application/x-tex">V</annotation></semantics></math><span class="katex-html">V</span></span>, normalized by key dimension <span class="katex"><math><semantics><annotation encoding="application/x-tex">\\sqrt{d_k}</annotation></semantics></math><span class="katex-html">√d_k</span></span><sup><a href="https://arxiv.org/abs/1706.03762" data-citation="true" data-citation-label="Vaswani et al., 2017">1</a></sup>.</p>
            <div class="katex-display">
              <span class="katex"><math display="block"><semantics><annotation encoding="application/x-tex">\\mathrm{Attention}(Q, K, V) = \\mathrm{softmax}\\!\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right) V</annotation></semantics></math><span class="katex-html">Attention(Q, K, V) = softmax(QKᵀ / √d_k) V</span></span>
            </div>
            <p>Dividing by <span class="katex"><math><semantics><annotation encoding="application/x-tex">\\sqrt{d_k}</annotation></semantics></math><span class="katex-html">√d_k</span></span> prevents large dot products from pushing the softmax function into vanishing-gradient regions<sup><a href="https://jalammar.github.io/illustrated-transformer/" data-citation="true" data-citation-label="Illustrated Transformer">2</a></sup>.</p>
          </div>
        </article>
        <article data-message-author-role="user" data-message-id="full-3">
          <div data-message-content>
            <p>Here is our reference hardware topology schematic and a latency measurement pass from the evaluation cluster. Include the implementation code and complexity comparison.</p>
            <figure>
              <img src="${UPLOADED_ARCHITECTURE_PNG.dataUri}" alt="Cluster Topology Reference" data-image-origin="uploaded" width="220" height="120" />
              <figcaption>Uploaded cluster topology schematic</figcaption>
            </figure>
          </div>
        </article>
        <article data-message-author-role="assistant" data-message-id="full-4">
          <div class="markdown">
            <h2>Reference Implementation</h2>
            <pre data-language="python"><code class="language-python">import math
import torch

def scaled_dot_product_attention(q, k, v):
    d_k = q.size(-1)
    scores = torch.matmul(q, k.transpose(-2, -1)) / math.sqrt(d_k)
    weights = torch.softmax(scores, dim=-1)
    return torch.matmul(weights, v)</code></pre>
            <h2>Complexity &amp; Latency Profile</h2>
            <table>
              <thead>
                <tr><th align="left">Layer Type</th><th align="center">Complexity / Layer</th><th align="right">Sequential Ops</th></tr>
              </thead>
              <tbody>
                <tr><td>Self-Attention</td><td align="center"><span class="katex"><math><semantics><annotation encoding="application/x-tex">O(n^2 \\cdot d)</annotation></semantics></math><span class="katex-html">O(n² · d)</span></span></td><td align="right"><code>O(1)</code></td></tr>
                <tr><td>Recurrent</td><td align="center"><span class="katex"><math><semantics><annotation encoding="application/x-tex">O(n \\cdot d^2)</annotation></semantics></math><span class="katex-html">O(n · d²)</span></span></td><td align="right"><code>O(n)</code></td></tr>
              </tbody>
            </table>
            <figure data-chart="true" data-chart-title="P95 Inference Latency by Batch Size">
              <canvas data-chart-demo="latency" width="420" height="210" aria-label="P95 Inference Latency by Batch Size"></canvas>
              <figcaption>Measured P95 batch latency</figcaption>
            </figure>
            <figure>
              ${ARCHITECTURE_SVG}
              <figcaption>Pipeline dataflow overview</figcaption>
            </figure>
            <p>Simulated expired remote image for graceful degradation verification:</p>
            <img src="https://files.oaiusercontent.com/expired-signed-asset.png" alt="Expired Remote Attention Heatmap" data-simulate-broken="true" />
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'visual-structure-flow-diagrams',
    name: '14. Visual Flow Diagrams, Arrows & Callout Cards',
    category: 'Visual Structure',
    description: 'Verifies preservation of connected multi-stage HTML+SVG diagrams, connecting arrows, bordered stage cards, visual hierarchy, and callout boxes across Markdown & HTML.',
    conversationTitle: 'Retrieval-Augmented Generation Pipeline',
    html: `
      <div data-conversation-title="Retrieval-Augmented Generation Pipeline">
        <article data-message-author-role="user" data-message-id="vis-1">
          <div data-message-content><p>Show the stages of a production RAG pipeline with a visual diagram and key operational notes.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="vis-2">
          <div class="markdown">
            <p>A production RAG pipeline links four sequential stages with explicit boundaries and data transformations:</p>
            <div class="p-4 border rounded-xl" data-diagram-title="Production RAG Dataflow" style="border: 1px solid #cbd5e1; border-radius: 12px; padding: 16px;">
              <div class="flex flex-col">
                <div class="border rounded-lg p-3" style="border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px;">
                  <div>Step 1</div>
                  <div><strong>Document Ingestion &amp; Chunking</strong></div>
                  <p>Parse PDFs and HTML into overlapping semantic chunks with stable source metadata.</p>
                </div>
                <div class="flex items-center justify-center py-2" aria-label="arrow down">
                  <svg width="20" height="24" viewBox="0 0 20 24"><line x1="10" y1="2" x2="10" y2="18" stroke="currentColor" stroke-width="2" /><path d="M5 14 L10 20 L15 14" stroke="currentColor" stroke-width="2" fill="none" /></svg>
                  <span>normalized chunks</span>
                </div>
                <div class="border rounded-lg p-3" style="border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px;">
                  <div>Step 2</div>
                  <div><strong>Dense + Sparse Indexing</strong></div>
                  <p>Generate vector embeddings alongside BM25 lexical indices for hybrid recall.</p>
                </div>
                <div class="flex items-center justify-center py-2" aria-label="arrow down">
                  <svg width="20" height="24" viewBox="0 0 20 24"><line x1="10" y1="2" x2="10" y2="18" stroke="currentColor" stroke-width="2" /><path d="M5 14 L10 20 L15 14" stroke="currentColor" stroke-width="2" fill="none" /></svg>
                  <span>top-k candidates</span>
                </div>
                <div class="border rounded-lg p-3" style="border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px;">
                  <div>Step 3</div>
                  <div><strong>Cross-Encoder Reranking &amp; Synthesis</strong></div>
                  <p>Score retrieved passages jointly with the query and generate grounded citations.</p>
                </div>
              </div>
            </div>
            <aside class="callout note-box" data-callout="note" style="border: 1px solid #cbd5e1; padding: 12px; border-radius: 8px;">
              <p><strong>Latency Budget Guideline</strong></p>
              <p>Keep retrieval and reranking under 250 ms combined so total time-to-first-token stays responsive.</p>
            </aside>
            <div class="p-4 border rounded-xl" data-diagram-title="Retrieval Strategy Comparison" style="border: 1px solid #cbd5e1; border-radius: 12px; padding: 16px;">
              <div class="flex flex-row gap-3">
                <div class="border rounded-lg p-3" style="border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px;">
                  <div><strong>Dense Retrieval</strong></div>
                  <p>Semantic vector similarity for paraphrased queries.</p>
                </div>
                <div class="border rounded-lg p-3" style="border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px;">
                  <div><strong>Sparse BM25</strong></div>
                  <p>Exact lexical matching for IDs, codes, and rare terms.</p>
                </div>
                <div class="border rounded-lg p-3" style="border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px;">
                  <div><strong>Hybrid Fusion</strong></div>
                  <p>Reciprocal rank fusion combining both signals.</p>
                </div>
              </div>
            </div>
            <p>Inline notation such as Query → Embedding → Index remains plain prose without fabricated diagrams.</p>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'chatgpt-dil-timeline-and-zero-false-arrows',
    name: '15. ChatGPT DIL Timeline, Dividers, Badges & Recharts',
    category: 'Visual Structure',
    description: 'Verifies real ChatGPT DIL responses: media rows with subtle dividers, numbered vertical timelines without invented arrows, status badges, Recharts SVG charts, and non-arrow icons.',
    conversationTitle: 'Social Network Challenges Timeline',
    html: `
      <div data-conversation-title="Social Network Challenges Timeline">
        <article data-message-author-role="user" data-message-id="dil-1">
          <div data-message-content><p>Outline historical social network challenges and provide a timeline and visual summary.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="dil-2">
          <div data-dil-response="" data-d-direction="col">
            <div data-d-component="title" data-size="lg">1. Historical development of social networks</div>
            <div data-d-component="box">
              <div data-d-component="row" data-d-direction="row" class="flex flex-row gap-3">
                <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" alt="1970s ARPANET terminal" width="104" height="104" />
                <div data-d-component="box">
                  <p><strong>1970–1989: Early online communities</strong></p>
                  <ul><li>1973: Community Memory.</li><li>1988: IRC.</li></ul>
                  <span data-d-component="badge" data-color="success">Early foundations established</span>
                </div>
              </div>
              <div data-d-component="divider" role="separator" class="h-px bg-slate-200"></div>
              <div data-d-component="row" data-d-direction="row" class="flex flex-row gap-3">
                <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" alt="2010s mobile social apps" width="104" height="104" />
                <div data-d-component="box">
                  <p><strong>2010–2016: Mobile and algorithmic era</strong></p>
                  <ul><li>2010: Instagram.</li><li>2012: Facebook reaches one billion users.</li></ul>
                  <span data-d-component="badge" data-color="info">New large-scale challenges emerge</span>
                </div>
              </div>
            </div>

            <table>
              <thead><tr><th>Event</th><th>Date</th></tr></thead>
              <tbody>
                <tr><td>Current status</td><td><span data-d-component="badge" data-color="warning">Partially solved</span></td></tr>
              </tbody>
            </table>

            <p>Checkmark icon between paragraphs must never become a flow arrow:</p>
            <div><svg width="16" height="16" viewBox="0 0 24 24"><path d="M4 12 L9 17 L20 6" stroke="currentColor" stroke-width="2" fill="none" /></svg></div>
            <p>→ Leading arrow prose line must also stay plain prose.</p>

            <div data-d-component="box" class="border rounded-lg p-3" style="border: 1px solid #cbd5e1; border-radius: 12px; padding: 16px;">
              <div data-d-component="title" data-size="lg">Social Networks: 53 years of evolution</div>
              <div data-d-component="text" data-color="secondary">1973–2026 · Major milestones and challenges</div>
              <div data-d-component="list" data-connector="solid" data-marker="number">
                <div data-d-component="list-item">
                  <p><strong>1973–1988 · Foundations</strong></p>
                  <ul><li>1973: Community Memory.</li><li>1988: IRC.</li></ul>
                  <p>Challenge: Managing online communities.</p>
                </div>
                <div data-d-component="list-item">
                  <p><strong>2025–2026 · Current era</strong></p>
                  <ul><li>Generative AI and synthetic identities.</li></ul>
                  <span data-d-component="badge" data-color="danger">Major challenges remain open</span>
                </div>
              </div>
              <div data-d-component="text" data-color="secondary">Historical references preserved.</div>
            </div>

            <div class="border rounded-lg p-3" data-widget-type="charts_widget_v2">
              <div data-d-component="title" data-size="md">Evolution of major social-network challenges</div>
              <p>Illustrative classification of when different challenge areas became prominent.</p>
              <div class="recharts-wrapper">
                <svg class="recharts-surface" width="420" height="180" viewBox="0 0 420 180">
                  <rect x="40" y="120" width="40" height="40" fill="#0f766e" />
                  <rect x="120" y="60" width="40" height="100" fill="#0f766e" />
                  <text x="60" y="174" font-size="11" fill="#334155">1973–1989</text>
                  <text x="140" y="174" font-size="11" fill="#334155">2023–2026</text>
                </svg>
              </div>
            </div>
          </div>
        </article>
      </div>
    `,
  },
  {
    id: 'persian-bidi-and-smart-image-layout',
    name: '16. Persian Mixed RTL/LTR Selectable PDF & Smart 3-Image Gallery',
    category: 'Typography & Layout',
    description: 'Verifies compact selectable vector Persian/mixed RTL-LTR PDF output (no flattened text images) and context-aware side-by-side layout for 3 consecutive images across PDF, HTML, and Markdown.',
    conversationTitle: 'راهنمای معماری React Native و چیدمان تصاویر (۲۰۲۶)',
    html: `
      <div data-conversation-title="راهنمای معماری React Native و چیدمان تصاویر (۲۰۲۶)">
        <article data-message-author-role="user" data-message-id="fa-1">
          <div data-message-content><p>یک راهنمای کوتاه درباره معماری <code>React Native</code> و نمایش سه تصویر متوالی بنویس.</p></div>
        </article>
        <article data-message-author-role="assistant" data-message-id="fa-2">
          <div class="markdown" dir="rtl">
            <h2>معماری مدرن و پردازش داده‌ها</h2>
            <p>سلام! در <strong>نسخه ۱۴۰۴</strong> فریم‌ورک <code>React Native</code> ارتباط بین لایه جاوااسکریپت و کد بومی سریع‌تر می‌شود و اطلاعات از طریق <a href="https://reactnative.dev">مستندات رسمی React Native</a> قابل بررسی است.</p>
            <h3>۳. Vosoughi, Roy و Aral (2018)</h3>
            <p>در پژوهش مهم <strong>Vosoughi, Roy</strong> و Aral (2018) بررسی شده است که اخبار نادرست در شبکه‌های اجتماعی سریع‌تر از خبرهای معتبر (بر پایه داده‌های ۲۰۱۸) منتشر می‌شوند.</p>
            <table>
              <thead><tr><th>بخش</th><th>فناوری</th><th>سال</th></tr></thead>
              <tbody>
                <tr><td>موتور اجرا</td><td><code>Hermes</code></td><td>۲۰۲۶</td></tr>
                <tr><td>واسط کاربری</td><td>Fabric Renderer</td><td>2026</td></tr>
              </tbody>
            </table>
            <h2>نمونه تصاویر متوالی</h2>
            <p>سه تصویر زیر به صورت متوالی در پاسخ قرار دارند و باید هوشمندانه کنار هم چیده شوند:</p>
            <figure>
              <img src="${UPLOADED_ARCHITECTURE_PNG.dataUri}" alt="نمای اول معماری" width="220" height="120" />
              <figcaption>نمای اول</figcaption>
            </figure>
            <figure>
              <img src="${GENERATED_ILLUSTRATION_PNG.dataUri}" alt="نمای دوم معماری" width="220" height="120" />
              <figcaption>نمای دوم</figcaption>
            </figure>
            <figure>
              <img src="${UPLOADED_ARCHITECTURE_PNG.dataUri}" alt="نمای سوم معماری" width="220" height="120" />
              <figcaption>نمای سوم</figcaption>
            </figure>
          </div>
        </article>
      </div>
    `,
  },
];
