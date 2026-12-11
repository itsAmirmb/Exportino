import JSZip from 'jszip';
import { Download } from 'lucide-react';
import { useState } from 'react';

const MANIFEST_JSON = `{
  "manifest_version": 3,
  "name": "ChatGPT Exporter",
  "version": "1.0.0",
  "description": "Extract selected ChatGPT messages locally and transform them into standalone, structured documents with original assets.",
  "permissions": [
    "activeTab",
    "scripting",
    "downloads",
    "storage"
  ],
  "host_permissions": [
    "https://chatgpt.com/*",
    "https://chat.openai.com/*",
    "https://files.oaiusercontent.com/*",
    "https://*.oaiusercontent.com/*"
  ],
  "action": {
    "default_popup": "popup.html",
    "default_title": "ChatGPT Exporter"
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
          'ChatGPT Exporter — Chrome Manifest V3 Extension',
          '===============================================',
          '',
          'Source Entry Points Included in Repository:',
          '  - public/manifest.json       (Manifest V3 configuration)',
          '  - popup.html                 (Extension Popup HTML shell)',
          '  - src/extension/popup.tsx    (Popup React mount & chrome.tabs/downloads transport)',
          '  - src/extension/content.ts   (ChatGPT DOM scanner & extraction engine)',
          '  - src/extension/background.ts (MV3 service worker for CORS-safe image byte fetching)',
          '  - src/core/**                (Format-independent model, extractors, organizer, renderers, ZIP packager)',
          '',
          'To load in Google Chrome:',
          '  1. Build the extension entry points with Vite (`npm run build`).',
          '  2. Open chrome://extensions in Google Chrome.',
          '  3. Enable Developer Mode (top right).',
          '  4. Click "Load unpacked" and select the built extension output directory.',
          '  5. Open any conversation on https://chatgpt.com and click the ChatGPT Exporter toolbar icon.',
        ].join('\n')
      );

      const blob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'chatgpt-exporter-mv3-manifest.zip';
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
            Chrome Extension (Manifest V3)
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            All Manifest V3 runtime entry points share the exact same core extraction, organization, and ZIP packaging engine tested in the Workbench.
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
            <span className="text-slate-500">Manifest V3</span>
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
                <dt className="font-mono text-teal-800 shrink-0">popup.html / popup.tsx</dt>
                <dd className="text-slate-600 text-right">
                  Compact Popup UI for message selection, preview, progress, and ZIP download.
                </dd>
              </div>
              <div className="py-2.5 flex justify-between gap-4">
                <dt className="font-mono text-teal-800 shrink-0">src/extension/content.ts</dt>
                <dd className="text-slate-600 text-right">
                  Injected on chatgpt.com to scan DOM nodes and run local extraction.
                </dd>
              </div>
              <div className="py-2.5 flex justify-between gap-4">
                <dt className="font-mono text-teal-800 shrink-0">src/extension/background.ts</dt>
                <dd className="text-slate-600 text-right">
                  MV3 service worker retrieving original image bytes across oaiusercontent CORS boundaries.
                </dd>
              </div>
              <div className="py-2.5 flex justify-between gap-4">
                <dt className="font-mono text-teal-800 shrink-0">src/extension/protocol.ts</dt>
                <dd className="text-slate-600 text-right">
                  Strictly typed message contracts and Base64 binary payload serialization.
                </dd>
              </div>
            </dl>
          </div>

          <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-3">
            <h2 className="text-base font-semibold text-slate-900">Loading in Google Chrome</h2>
            <ol className="space-y-2 text-xs text-slate-600 list-decimal pl-4 leading-relaxed">
              <li>
                Run <code className="font-mono text-slate-800">npm run build</code> to compile the extension bundle.
              </li>
              <li>
                Open <code className="font-mono text-slate-800">chrome://extensions</code> and enable <strong className="text-slate-800">Developer mode</strong>.
              </li>
              <li>
                Click <strong className="text-slate-800">Load unpacked</strong> and select the compiled extension directory containing <code className="font-mono text-slate-800">manifest.json</code>.
              </li>
              <li>
                Open any ChatGPT conversation, click <strong className="text-slate-800">ChatGPT Exporter</strong>, choose the messages you want, and download <code className="font-mono text-slate-800">chatgpt-export.zip</code>.
              </li>
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}
