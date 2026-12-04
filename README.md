# Trust Gate

**Claude Code checks its own citations against PubMed, and rewrites answers that cite papers that don't exist.**

[![CI](https://github.com/amirbnash-star/trust-gate/actions/workflows/ci.yml/badge.svg)](https://github.com/amirbnash-star/trust-gate/actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

<p align="center"><img src="docs/demo.svg" alt="Trust Gate flags a fake NEJM citation (score 19, reference not found), sends the answer back, and passes the rewritten answer at 81/100" width="900"></p>

The demo replays a real run. Claude was made to cite a paper that doesn't exist. Trust Gate couldn't find it on PubMed, and independent reviewers contradicted the claim, so it scored 19/100 and the answer was sent back with a real meta-analysis to use instead. The rewrite scored 81/100 and went through.

## Why

Language models cite convincingly, even when the paper doesn't exist or says something else. Trust Gate is a Claude Code plugin that scores any answer carrying scholarly citations before you see it. If the evidence doesn't hold up, it makes Claude fix the answer.

- **It verifies sources.** Each cited reference is looked up on PubMed by DOI, author, year and title.
- **It scores each claim with Bayesian statistics, not a vibe.** Each claim gets a Beta posterior with a 90% band, built from independent reviewer runs and source quality. You can recompute every score by hand (see [How the score works](#how-the-score-works)).
- **It prefers stronger evidence.** Cited sources are ranked by credibility. For weak claims it finds systematic reviews and meta-analyses on PubMed.
- **It overrides weak answers.** An answer with a contested, miscited or not-found claim is blocked, and Claude rewrites it. This happens at most twice per prompt, then the answer goes through with a warning, so it never loops.
- **It keeps an audit trail.** Every decision goes into a local, tamper-evident hash chain. The chain holds scores and a SHA-256 fingerprint of the answer, never the answer itself.
- **It stays quiet otherwise.** It only runs when an answer has scholarly citations: DOIs, PMIDs, "Smith et al., 2019" or a numbered reference list. Coding replies are untouched, and so are lists of web links.

## Install

Requires Claude Code and Node.js 20 or later.

```bash
claude plugin marketplace add amirbnash-star/trust-gate
claude plugin install trust-gate@trust-gate
```

Restart Claude Code. That's it: no API key is needed. Reviews run on your existing Claude Code login, through a stripped-down `claude -p` with no plugins, tools or settings loaded. If `ANTHROPIC_API_KEY` is set, Trust Gate uses the API instead.

Try it: ask Claude a medical or life-science question and tell it to cite sources with DOIs.

## What it costs

For an answer with citations: about 5 model calls (references, claims, and 3 reviews) plus a few PubMed lookups. That's roughly 15–20 seconds before the answer is final, and about 5 more calls for each revision. Answers without citations cost nothing. The plugin adds about 40 tokens to your session context.

## How it works

```
Claude finishes an answer
  └─ Stop hook: any DOIs, PMIDs, author–year citations or a reference list?  no → done, silently
       ├─ extract the references and the factual claims
       ├─ check each reference on PubMed (NCBI E-utilities)
       ├─ 3 independent reviewer runs: is each claim accurate? does its source back it? (using PubMed abstracts)
       ├─ score each claim: a Beta posterior → mean, 90% band, tier, citation verdict
       ├─ any claim thin / contested / miscited / not found / broken?
       │     yes → block, and tell Claude what failed and which stronger sources to use (max 2 times)
       │     no  → pass, and show a score card
       └─ append the decision to the hash-chain log
```

### How the score works

Trust Gate uses the document method (`doc-v1`) from **Trust Ledger**, an app for scoring trust in AI-researched claims. Its scoring code is vendored unchanged in [`src/vendor/trust-ledger`](src/vendor/trust-ledger).

For each claim, start from a uniform prior, Beta(1, 1). Each reviewer run adds its verdict:

| verdict | α += | β += |
|---|---|---|
| supported | 1 | 0 |
| partly | 0.5 | 0.5 |
| contradicted | 0 | 1 |
| unsure | 0.25 | 0.25 |

Then the cited evidence adds to that. Let *w* be the weight of the best cited source and *s* the share of reviewers who said that source backs the claim (yes = 1, partly = 0.5, no = 0). Then α += *w*·*s*, and β += *w*·(1 − *s*)·0.5. A reference that PubMed can't find adds a 0.25 penalty to β, and so does a citation marker that matches nothing in the reference list.

*w* is the source-type weight times the PubMed check result:

| source type | weight | | PubMed check | multiplier |
|---|---|---|---|---|
| systematic review | 0.95 | | exact match | ×1 |
| peer-reviewed | 0.85 | | close match | ×0.8 |
| government | 0.80 | | not checked | ×0.5 |
| book | 0.65 | | not found | ×0 |
| preprint | 0.55 | | | |
| news | 0.40 | | | |
| blog | 0.25 | | | |

The score is the posterior mean α/(α+β), shown out of 100, with the 5th–95th percentile as the band. The tier comes from the band's lower end: **strong** if it is at least 0.60, **moderate** if at least 0.35, otherwise **thin**. A claim any reviewer contradicted, with a mean under 0.60, is **contested**.

With 3 runs, even a perfectly supported claim has a lower bound of about 0.55, so the best tier is **moderate**. Set `runs` to 5 if you want **strong** to be reachable.

## Settings

All settings are optional. Put them in `~/.config/trust-gate/config.json`, or set them as `TRUST_GATE_<NAME>` environment variables (for example `TRUST_GATE_ENABLED=0` for one session).

| key | default | |
|---|---|---|
| `enabled` | `true` | turn the gate on or off |
| `runs` | `3` | independent reviewer runs (1–7) |
| `maxRevisions` | `2` | how many times one answer can be sent back |
| `model` | `claude-sonnet-5-5` | reviewer model |
| `effort` | `low` | thinking effort (API backend) |
| `maxClaims` | `12` | claims scored per answer |
| `suggestions` | `3` | stronger sources suggested per weak claim |
| `backend` | `auto` | `auto`: the API if a key is found, otherwise the `claude` CLI; or force `api` / `cli` |
| `envFile` | none | a `.env` file to read `ANTHROPIC_API_KEY`, `NCBI_EMAIL` and `NCBI_API_KEY` from |

Run `/trust-gate:trust-report` in Claude Code to see recent decisions and check that the hash chain is intact.

## Limits

- **PubMed only.** Sources are verified when PubMed indexes them, which covers biomedical and life-science journals. Other sources, such as physics papers, books or government reports, are still scored, but count as unchecked (×0.5).
- **Reviewers are models.** The verdicts come from independent Claude runs reading PubMed abstracts, not full texts. The score measures how well an answer's evidence holds up, not ground truth.
- **What leaves your machine.** Claims and references go to Claude (through your login or API key) and reference searches go to NCBI PubMed. Nothing goes anywhere else.
- **Latency.** Cited answers take about 15–20 seconds longer to finish.

## Development

```bash
npm install
npm test             # offline tests with fake Claude and PubMed
npm run typecheck
npm run build        # writes plugin/dist/trust-gate.mjs; commit it, since the plugin runs it directly
```

CI checks that the committed bundle matches the source. The Trust Ledger scoring code is vendored; to refresh it from a Trust Ledger checkout, run `TRUST_LEDGER_DIR=… npm run sync:trust-ledger`.

## License

MIT. Bundled third-party packages are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
