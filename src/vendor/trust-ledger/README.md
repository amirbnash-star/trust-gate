# Vendored from Trust Ledger

These files are copied unchanged from Trust Ledger, the author's app for scoring trust in AI-researched claims, so Trust Gate scores answers exactly the way the app does:

- `core/`: the Beta-distribution scoring (`scoreDocument`, method `doc-v1`), source weights, PubMed matching, the document splitter, and hashing.
- `server/pubmed/`: the NCBI E-utilities client and citation checker.

Don't edit them here. Change Trust Ledger, then run `npm run sync:trust-ledger`.
