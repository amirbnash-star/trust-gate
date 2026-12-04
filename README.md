# Trust Gate

A Claude Code plugin that scores AI answers which cite sources, using Trust Ledger's Bayesian method, and sends weak ones back for revision.

When Claude finishes an answer, the Stop hook checks it for scholarly citations: DOIs, PMIDs, author–year citations, or numbered markers with a reference list. Answers without any are left alone. For an answer with citations it:

1. Pulls out the references and the factual claims, using the prompts from Trust Ledger's prototype.
2. Checks each reference on PubMed, using Trust Ledger's matching code.
3. Has 3 independent reviewer runs judge each claim, and whether its source backs it, using the PubMed abstracts.
4. Scores each claim with `scoreDocument` (method `doc-v1`): a Beta posterior with a 90% band, a tier, and a citation verdict.
5. Ranks the cited sources by credibility (Trust Ledger's weight by source type × the PubMed check result).
6. If any claim is thin, contested, miscited, not found or broken, blocks the answer. Claude gets the scores, the reasons, and stronger PubMed sources (systematic reviews and meta-analyses first), and rewrites the answer. This happens at most `maxRevisions` times per prompt; after that the answer goes through with a warning.
7. Appends the decision to a local hash chain (`~/.local/share/trust-gate/ledger.jsonl`, or the plugin's data directory). The log holds scores and a SHA-256 fingerprint of the answer, never the answer text.

Any failure lets the answer through with a note.

## Reviewer calls

`backend: "auto"` uses `ANTHROPIC_API_KEY` if one is found in the environment or in `envFile` (default `~/Downloads/trust-ledger/.env`). Otherwise it runs `claude -p` on your Claude Code login, with no plugins, tools or settings loaded. Each cited answer costs about 5 model calls: references, claims and 3 reviews.

## Settings

All optional, in `~/.config/trust-gate/config.json`, or as `TRUST_GATE_<NAME>` environment variables:

| key | default | |
|---|---|---|
| enabled | true | `TRUST_GATE_ENABLED=0` switches it off for one session |
| runs | 3 | reviewer runs (1–7) |
| maxRevisions | 2 | times an answer can be sent back |
| model | claude-sonnet-5-5 | reviewer model |
| effort | low | API backend only |
| maxClaims | 12 | claims scored per answer |
| suggestions | 3 | stronger sources suggested per weak claim |
| backend | auto | auto / api / cli |
| envFile | ~/Downloads/trust-ledger/.env | where to find ANTHROPIC_API_KEY and NCBI_EMAIL / NCBI_API_KEY |

`/trust-gate:trust-report [n]` shows recent decisions and checks the hash chain.

## Development

Trust Ledger's `src/core` and `src/server/pubmed` are bundled in at build time from `TRUST_LEDGER_DIR` (default `~/Downloads/trust-ledger`), so scoring stays identical to the app.

    npm install
    npm test
    npm run build      # writes plugin/dist/trust-gate.mjs; commit it, since the installed plugin runs it directly
