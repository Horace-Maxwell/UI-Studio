// The worker thread that runs scan_ui_source (scan.mjs): one source in, its hits out.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parentPort } from 'node:worker_threads';
import { lint, RULE_META } from '../../skills/ui-evaluator/scripts/lib/lint/index.mjs';
import { loadProjectContext } from '../../skills/ui-evaluator/scripts/lib/lint/files.mjs';

// An empty folder is the project, so a snippet is judged on its own, with no DESIGN.md or PRODUCT.md.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-studio-mcp-'));
const project = await loadProjectContext(root, { fast: false });
fs.rmdirSync(root);

parentPort.on('message', ({ source, ext, version }) => {
  try {
    const rel = `snippet.${ext}`;
    const res = lint({ root, files: [{ abs: path.join(root, rel), rel, text: source, nonShipped: false }], fonts: [], project, version });
    const hits = res.hits.map((h, i) => {
      const raw = res.raws[i];
      const meta = RULE_META[raw.id] || {};
      return {
        rule: raw.id, level: h.level, title: h.title, line: raw.line ?? null, snippet: String(raw.snippet || '').slice(0, 200), fix: String(h.recommendation || ''),
        wcag: [...new Set([...(meta.wcag || []), ...(meta.criterion?.kind === 'wcag' ? [meta.criterion.id] : [])])],
      };
    });
    parentPort.postMessage({ hits });
  } catch {
    parentPort.postMessage({ failed: true });
  }
});
