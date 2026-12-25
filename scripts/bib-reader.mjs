#!/usr/bin/env node
/* Stands in for the `claude` CLI when the sample report in docs/sample is rebuilt, so that needs no login.
 * It reads the BibTeX entries out of the prompt and returns them as Trust Gate's reference JSON. It judges
 * nothing: every result in the report comes from PubMed, Crossref and DataCite. Handles simple BibTeX only
 * (one `name = {value}` per line). To rebuild the sample:
 *   TRUST_GATE_BACKEND=cli TRUST_GATE_CLAUDE_BIN="$PWD/scripts/bib-reader.mjs" \
 *     node plugin/dist/trust-gate.mjs --check docs/sample/references.bib */
import { readFileSync } from 'node:fs';

const TYPES = { misc: 'preprint', book: 'book' };
const prompt = readFileSync(0, 'utf8');
const references = [...prompt.matchAll(/^@(\w+)\{([^,\s]+),\n([\s\S]*?)^\}/gm)].map(([, kind, key, body]) => {
  const f = Object.fromEntries([...body.matchAll(/^\s*(\w+) = \{(.*)\},?$/gm)].map((m) => [m[1], m[2]]));
  return {
    marker: key, title: f.title ?? '', firstAuthor: (f.author ?? '').split(',')[0], year: f.year ?? '',
    venue: f.journal ?? f.booktitle ?? '', doi: f.doi ?? '', type: TYPES[kind] ?? 'peer-reviewed',
  };
});
process.stdout.write(JSON.stringify({ structured_output: { references } }));
