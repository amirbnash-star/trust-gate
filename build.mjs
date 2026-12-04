// Bundles the hook with the vendored Trust Ledger scoring core and PubMed client into one file the plugin
// runs with plain `node`, so the installed plugin needs no node_modules.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/main.ts'],
  outfile: 'plugin/dist/trust-gate.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  alias: { '@': './src/vendor/trust-ledger' },
  // The SDK and some deps use require(); give the ESM bundle a require.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  legalComments: 'none',
  logLevel: 'info',
});
