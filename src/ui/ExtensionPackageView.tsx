import JSZip from 'jszip';
import { Download } from 'lucide-react';
import { useState } from 'react';

const MANIFEST_JSON = `{
  "manifest_version": 3,
  "name": "Exportino",
  "version": "1.1.0",
  "description": "Collect selected messages across ChatGPT conversations in a persistent side panel and export them locally as standalone structured documents.",
  "icons": {
    "16": "icons/icon-16.png",
    "32": "icons/icon-32.png",
    "48": "icons/icon-48.png",
    "128": "icons/icon-128.png"
  },
  "permissions": [
    "activeTab",
    "scripting",
    "downloads",
    "storage",
    "sidePanel",
    "tabs"
  ],
  "host_permissions": [
    "https://chatgpt.com/*",
    "https://chat.openai.com/*",
    "https://files.oaiusercontent.com/*",
    "https://*.oaiusercontent.com/*",
    "https://*/*",
    "http://*/*"
  ],
  "action": {
    "default_title": "Open Exportino Side Panel",
    "default_icon": {
      "16": "icons/icon-16.png",
      "32": "icons/icon-32.png",
      "48": "icons/icon-48.png",
      "128": "icons/icon-128.png"
    }
  },
  "side_panel": {
    "default_path": "sidepanel.html"
  },
  "background": {
    "service_worker": "background.js",
    "type": "module"
  },
  "content_scripts": [
    {
      "matches": [
        "https://chatgpt.com/*",
        "https://chat.openai.com/*"
      ],
      "js": [
        "content.js"
      ],
      "run_at": "document_idle"
    }
  ]
}`;

export function ExtensionPackageView() {
  const [downloading, setDownloading] = useState(false);

  const handleDownloadManifestBundle = async () => {
    setDownloading(true);
    try {
      const zip = new JSZip();
      zip.file('manifest.json', MANIFEST_JSON);
      zip.file(
        'README.txt',
        [
          'Exportino — Chrome Manifest V3 Extension (Side Panel + Popup)',
          '=============================================================',
          '',
          'Source Entry Points Included in Repository:',
          '  - public/manifest.json          (Manifest V3 configuration with sidePanel)',
          '  - sidepanel.html                (Persistent Side Panel HTML shell)',
          '  - src/extension/sidepanel.tsx   (Persistent multi-conversation Side Panel app)',
          '  - popup.html                    (Quick single-conversation Popup HTML shell)',
          '  - src/extension/popup.tsx       (Single-conversation Popup React mount)',
          '  - src/extension/content.ts      (ChatGPT DOM scanner & extraction engine)',
          '  - src/extension/background.ts   (MV3 service worker: Side Panel scoping + image fetch)',
          '  - src/core/collection/**        (IndexedDB CollectionStore + MultiSourceMerger)',
          '  - src/core/**                   (Format-independent model, extractors, organizer, renderers, ZIP)',
          '',
          'To load in Google Chrome:',
          '  1. Build the extension entry points with Vite (`npm run build`).',
          '  2. Open chrome://extensions in Google Chrome.',
          '  3. Enable Developer Mode (top right).',
          '  4. Click "Load unpacked" and select the built `dist` directory.',
          '  5. Click the Exportino extension icon in Chrome’s toolbar to open the persistent Side Panel alongside ChatGPT.',
        ].join('\n')
      );

      const blob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'exportino-mv3-manifest.zip';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="max-w-5xl mx-auto px-6 py-8 space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4 pb-5 border-b border-slate-200">
        <div>
          <h1 className="text-xl font-bold text-slate-950 tracking-tight">
            Exportino Chrome Extension (Manifest V3)
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Includes both the persistent Chrome Side Panel for multi-conversation collection and the quick Popup for single-conversation exports.
          </p>
        </div>

        <button
          type="button"
          onClick={handleDownloadManifestBundle}
          disabled={downloading}
          className="px-4 py-2 rounded-md bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white text-sm font-medium flex items-center gap-2 transition-colors whitespace-nowrap shrink-0"
        >
          <Download className="w-4 h-4" />
          <span>{downloading ? 'Preparing...' : 'Download MV3 Manifest Bundle'}</span>
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs">
            <span className="font-mono font-medium text-slate-800">public/manifest.json</span>
            <span className="text-slate-500">Manifest V3 · v1.1.0</span>
          </div>
          <pre className="p-4 bg-slate-950 text-slate-100 font-mono text-xs leading-relaxed overflow-x-auto">
            {MANIFEST_JSON}
          </pre>
        </div>

        <div className="space-y-6">
          <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-3">
            <h2 className="text-base font-semibold text-slate-900">Extension Module Map</h2>
            <dl className="divide-y divide-slate-100 text-xs">
              <div className="py-2.5 flex justify-between gap-4">
                <dt className="font-mono text-teal-800 shrink-0">sidepanel.html / sidepanel.tsx</dt>
                <dd className="text-slate-600 text-right">
                  Persistent Chrome Side Panel tracking tab switches and managing multi-conversation collections in IndexedDB.
                </dd>
              </div>
              <div className="py-2.5 flex justify-between gap-4">
                <dt className="font-mono text-teal-800 shrink-0">popup.html / popup.tsx</dt>
                <dd className="text-slate-600 text-right">
                  Preserved single-conversation quick export popup UI.
                </dd>
              </div>
              <div className="py-2.5 flex justify-between gap-4">
                <dt className="font-mono text-teal-800 shrink-0">src/extension/content.ts</dt>
                <dd className="text-slate-600 text-right">
                  Injected on chatgpt.com to scan conversation IDs/messages and extract AST + binary assets locally.
                </dd>
              </div>
              <div className="py-2.5 flex justify-between gap-4">
                <dt className="font-mono text-teal-800 shrink-0">src/extension/background.ts</dt>
                <dd className="text-slate-600 text-right">
                  MV3 service worker enabling sidePanel on ChatGPT tabs and fetching CORS-restricted CDN bytes locally.
                </dd>
              </div>
            </dl>
          </div>

          <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-3">
            <h2 className="text-base font-semibold text-slate-900">Loading in Google Chrome</h2>
            <ol className="space-y-2 text-xs text-slate-600 list-decimal pl-4 leading-relaxed">
              <li>
                Run <code className="font-mono text-slate-800">npm run build</code> to emit <code className="font-mono text-slate-800">manifest.json</code>, <code className="font-mono text-slate-800">sidepanel.html</code>, <code className="font-mono text-slate-800">popup.html</code>, <code className="font-mono text-slate-800">content.js</code>, and <code className="font-mono text-slate-800">background.js</code>.
              </li>
              <li>
                Open <code className="font-mono text-slate-800">chrome://extensions</code> and enable <strong className="text-slate-800">Developer mode</strong>.
              </li>
              <li>
                Click <strong className="text-slate-800">Load unpacked</strong> and select the built <code className="font-mono text-slate-800">dist</code> folder.
              </li>
              <li>
                Click the <strong className="text-slate-800">Exportino</strong> icon in Chrome’s toolbar to open the persistent side panel alongside ChatGPT, collect messages across conversations, preview the standalone document, and click <strong className="text-slate-800">Merge &amp; Export ZIP</strong>.
              </li>
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}
