import { AlertTriangle, CheckCircle2, Play, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { runMultiConversationTests } from '../testing/collectionTests';
import { CONVERSATION_FIXTURES } from '../testing/fixtures';
import { runAllFixtureTests, type FixtureTestResult } from '../testing/testRunner';

interface TestSuiteViewProps {
  onOpenFixtureInWorkbench: (fixtureId: string) => void;
}

export function TestSuiteView({ onOpenFixtureInWorkbench }: TestSuiteViewProps) {
  const [results, setResults] = useState<FixtureTestResult[]>([]);
  const [running, setRunning] = useState(false);

  const executeSuite = async () => {
    setRunning(true);
    try {
      const multiResults = await runMultiConversationTests();
      const singleResults = await runAllFixtureTests();
      setResults([...multiResults, ...singleResults]);
    } finally {
      setRunning(false);
    }
  };

  useEffect(() => {
    void executeSuite();
  }, []);

  const passedCount = results.filter((r) => r.passed).length;
  const totalAssertions = results.reduce((sum, r) => sum + r.assertions.length, 0);
  const passedAssertions = results.reduce(
    (sum, r) => sum + r.assertions.filter((a) => a.passed).length,
    0
  );
  const totalDuration = results.reduce((sum, r) => sum + r.durationMs, 0);
  const totalSuites = CONVERSATION_FIXTURES.length + 4;

  return (
    <div className="max-w-6xl mx-auto px-6 py-8 space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 pb-5 border-b border-slate-200">
        <div>
          <h1 className="text-xl font-bold text-slate-950 tracking-tight">
            Automated Verification Suite
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Verifies persistent multi-conversation collection, IndexedDB close/reopen survival, merging, and all {CONVERSATION_FIXTURES.length} single-conversation regression fixtures.
          </p>
        </div>

        <button
          type="button"
          onClick={executeSuite}
          disabled={running}
          className="px-4 py-2 rounded-md bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white text-sm font-medium flex items-center gap-2 transition-colors whitespace-nowrap shrink-0"
        >
          <Play className="w-4 h-4" />
          <span>{running ? 'Running Suite...' : `Run All ${totalSuites} Suites`}</span>
        </button>
      </div>

      {/* Summary Strip */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div className="p-4 bg-white border border-slate-200 rounded-lg">
          <p className="text-xs text-slate-500">Fixtures Passing</p>
          <p className="mt-1 text-2xl font-bold text-slate-950 tabular-nums">
            {results.length > 0 ? `${passedCount} / ${results.length}` : '—'}
          </p>
        </div>
        <div className="p-4 bg-white border border-slate-200 rounded-lg">
          <p className="text-xs text-slate-500">Assertions Verified</p>
          <p className="mt-1 text-2xl font-bold text-slate-950 tabular-nums">
            {results.length > 0 ? `${passedAssertions} / ${totalAssertions}` : '—'}
          </p>
        </div>
        <div className="p-4 bg-white border border-slate-200 rounded-lg">
          <p className="text-xs text-slate-500">Assets Hash-Checked</p>
          <p className="mt-1 text-2xl font-bold text-slate-950 tabular-nums">
            {results.reduce((s, r) => s + r.assetCount, 0)}
          </p>
        </div>
        <div className="p-4 bg-white border border-slate-200 rounded-lg">
          <p className="text-xs text-slate-500">Total Suite Runtime</p>
          <p className="mt-1 text-2xl font-bold text-slate-950 tabular-nums">
            {results.length > 0 ? `${totalDuration} ms` : '—'}
          </p>
        </div>
      </div>

      {/* Fixture Verification Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-left text-xs text-slate-600">
                <th className="px-4 py-3 font-semibold">Fixture</th>
                <th className="px-4 py-3 font-semibold">Status</th>
                <th className="px-4 py-3 font-semibold">Checks Verified</th>
                <th className="px-4 py-3 font-semibold text-right">Assets</th>
                <th className="px-4 py-3 font-semibold text-right">ZIP Size</th>
                <th className="px-4 py-3 font-semibold text-right">Duration</th>
                <th className="px-4 py-3 font-semibold text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {results.map((r) => (
                <tr key={r.fixtureId} className="hover:bg-slate-50/70 transition-colors align-top">
                  <td className="px-4 py-3.5">
                    <p className="font-medium text-slate-900">{r.fixtureName}</p>
                    <p className="text-xs text-slate-500 mt-0.5">{r.category}</p>
                    <ul className="mt-2 space-y-1">
                      {r.assertions.map((a, idx) => (
                        <li key={idx} className="text-xs flex items-start gap-1.5 text-slate-600">
                          {a.passed ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                          ) : (
                            <XCircle className="w-3.5 h-3.5 text-red-600 shrink-0 mt-0.5" />
                          )}
                          <span>
                            <span className="font-medium text-slate-800">{a.name}:</span> {a.detail}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td className="px-4 py-3.5 whitespace-nowrap">
                    {r.passed ? (
                      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
                        <CheckCircle2 className="w-4 h-4" />
                        Passed
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700">
                        <XCircle className="w-4 h-4" />
                        Failed
                      </span>
                    )}
                    {r.warningCount > 0 && (
                      <p className="mt-1 inline-flex items-center gap-1 text-[11px] text-amber-700">
                        <AlertTriangle className="w-3 h-3" />
                        {r.warningCount} expected warning{r.warningCount === 1 ? '' : 's'}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-3.5 font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                    {r.assertions.filter((a) => a.passed).length} / {r.assertions.length}
                  </td>
                  <td className="px-4 py-3.5 font-mono text-xs text-slate-700 text-right tabular-nums whitespace-nowrap">
                    {r.assetCount}
                  </td>
                  <td className="px-4 py-3.5 font-mono text-xs text-slate-700 text-right tabular-nums whitespace-nowrap">
                    {r.zipSizeBytes.toLocaleString()} B
                  </td>
                  <td className="px-4 py-3.5 font-mono text-xs text-slate-500 text-right tabular-nums whitespace-nowrap">
                    {r.durationMs} ms
                  </td>
                  <td className="px-4 py-3.5 text-right whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => onOpenFixtureInWorkbench(r.fixtureId)}
                      className="text-xs font-medium text-teal-700 hover:text-teal-800 underline underline-offset-2"
                    >
                      Inspect in Workbench
                    </button>
                  </td>
                </tr>
              ))}
              {results.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-sm text-slate-500">
                    {running ? 'Running automated fixtures...' : 'Click "Run All 13 Fixtures" to verify.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
