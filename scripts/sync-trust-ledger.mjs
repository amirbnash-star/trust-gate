// Refreshes src/vendor/trust-ledger from a Trust Ledger checkout, so scoring stays identical to the app.
// Usage: TRUST_LEDGER_DIR=/path/to/trust-ledger npm run sync:trust-ledger
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const src = process.env.TRUST_LEDGER_DIR;
if (!src) {
  console.error('Set TRUST_LEDGER_DIR to a Trust Ledger checkout.');
  process.exit(1);
}
const files = [
  ...['beta', 'hash', 'normalise', 'pubmed-match', 'score-constants', 'score-document', 'score-question', 'split-document', 'types'].map((f) => `core/${f}.ts`),
  'server/pubmed/check.ts', 'server/pubmed/eutils.ts', 'server/pubmed/parse-xml.ts', 'server/util/limit.ts',
];
for (const f of files) {
  mkdirSync(join('src/vendor/trust-ledger', f, '..'), { recursive: true });
  copyFileSync(join(src, 'src', f), join('src/vendor/trust-ledger', f));
  console.log('synced', f);
}
