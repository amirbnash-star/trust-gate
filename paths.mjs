import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** Trust Ledger checkout whose src/core and src/server/pubmed are bundled in. */
export const tlDir = resolve(process.env.TRUST_LEDGER_DIR || join(homedir(), 'Downloads/trust-ledger'));
export const tlSrc = join(tlDir, 'src');
