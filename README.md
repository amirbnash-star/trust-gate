# Trust Gate

**Claude Code checks its own citations against PubMed, Crossref and DataCite, and rewrites answers that cite papers that don't exist.**

[![CI](https://github.com/amirbnash-star/trust-gate/actions/workflows/ci.yml/badge.svg)](https://github.com/amirbnash-star/trust-gate/actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

<p align="center"><img src="docs/demo.svg" alt="Trust Gate flags a fake NEJM citation (score 19, reference not found), sends the answer back, and passes the rewritten answer at 81/100" width="900"></p>

The demo replays a real run. Claude was made to cite a paper that doesn't exist. Trust Gate couldn't find it on PubMed, and independent reviewers contradicted the claim, so it scored 19/100 and the answer was sent back with a real meta-analysis to use instead. The rewrite scored 81/100 and went through.

## Why

Language models cite convincingly, even when the paper doesn't exist or says something else. Trust Gate is a Claude Code plugin that scores any answer carrying scholarly citations before you see it. If the evidence doesn't hold up, it makes Claude fix the answer.

- **It verifies sources.** Each cited reference is looked up by DOI, author, year and title: on PubMed first, then in Crossref and DataCite, which cover journals, conferences, books and arXiv in every field.
- **It scores each claim with Bayesian statistics, not a vibe.** Each claim gets a Beta posterior with a 90% band, built from independent reviewer runs and source quality. You can recompute every score by hand (see [How the score works](#how-the-score-works)).
- **It prefers stronger evidence.** Cited sources are ranked by credibility. For weak claims it finds systematic reviews and meta-analyses on PubMed.
- **It overrides weak answers.** An answer with a contested, miscited or not-found claim is blocked, and Claude rewrites it. This happens at most twice per prompt, then the answer goes through with a warning, so it never loops.
- **It keeps an audit trail.** Every decision goes into a local, tamper-evident hash chain. The chain holds the scores, the text of each scored claim and a SHA-256 fingerprint of the answer, but not the full answer.
- **It stays quiet otherwise.** It only runs when an answer has scholarly citations: DOIs, PMIDs, "Smith et al., 2019" or a numbered reference list. Coding replies are untouched, and so are lists of web links.
- **It checks whole drafts too.** `/trust-gate:check paper.md` looks up every reference in a draft (Markdown, text or LaTeX) or `.bib` file, flags any that were retracted, and saves a report next to it (see [Check a paper or a bibliography](#check-a-paper-or-a-bibliography)).

## Install

Requires Claude Code and Node.js 20 or later.

```bash
claude plugin marketplace add amirbnash-star/trust-gate
claude plugin install trust-gate@trust-gate
```

Restart Claude Code. That's it: no API key is needed. Reviews run on your existing Claude Code login, through a stripped-down `claude -p` with no plugins, tools or settings loaded. If `ANTHROPIC_API_KEY` is set, Trust Gate uses the API instead.

Try it: ask Claude a research question in your field and tell it to cite sources with DOIs.

## Check a paper or a bibliography

Check a draft before you submit it:

```
/trust-gate:check paper.md
```

Every reference is looked up, and the main claims (30 by default) are reviewed against the sources they cite. You get a report next to your file, `paper.md.citation-report.md`, which starts with what to look at first: references that weren't found, references whose record has a different title, retracted references, and claims their source doesn't back.

Retractions, withdrawals and expressions of concern come from Crossref, which includes the [Retraction Watch](https://retractionwatch.com/) database. Every found reference with a DOI is checked, which adds up to about 35 seconds for 150 references. Run it again after your fixes and the report is replaced. Your draft is never changed.

**See one first:** [a sample report](docs/sample/references.bib.citation-report.md) for a [7-entry bibliography](docs/sample/references.bib). It catches a retracted paper, an invented one, and a made-up title on a real paper's DOI. The other four are real papers and are found. To run it yourself after installing, download the file, then check it in Claude Code:

```bash
curl -O https://raw.githubusercontent.com/amirbnash-star/trust-gate/main/docs/sample/references.bib
```

```
/trust-gate:check references.bib
```

The sample's lookups are real. A small script split the file into entries, a step Claude does in your runs. A bibliography has no claims to review, so the sample doesn't show that part of the report.

| you have | do this |
|---|---|
| `.md` or `.txt` | check it directly |
| `.bib` | check it directly: every reference, no claims |
| LaTeX `.tex` | check it directly. The `.bib` files named by `\bibliography` or `\addbibresource` are read from next to it, as is an inline `thebibliography`. Files pulled in with `\input` or `\include` are not followed: check the file that holds the text, or the `.bib` alone |
| Word | `pandoc paper.docx -t plain -o paper.txt` |
| PDF | `pdftotext paper.pdf paper.txt` |

A long paper can take several minutes and about 15 model calls. Up to 150 references are checked per file. The draft's text goes to Claude and its references to the registries, as listed under [Limits](#limits); nothing from it is added to the decision log.

## What it costs

For an answer with citations: about 5 model calls (references, claims, and 3 reviews) plus a few reference lookups. That's roughly 15–20 seconds before the answer is final, and about 5 more calls for each revision. Answers without citations cost nothing. The plugin adds about 40 tokens to your session context.

## How it works

```
Claude finishes an answer
  └─ Stop hook: any DOIs, PMIDs, author–year citations or a reference list?  no → done, silently
       ├─ extract the references and the factual claims
       ├─ check each reference on PubMed (NCBI E-utilities)
       ├─ not there? look in Crossref and DataCite before calling it "not found"
       ├─ 3 independent reviewer runs: is each claim accurate? does its source back it? (using abstracts where available)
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

Then the cited evidence adds to that. Let *w* be the weight of the best cited source and *s* the share of reviewers who said that source backs the claim (yes = 1, partly = 0.5, no = 0). Then α += *w*·*s*, and β += *w*·(1 − *s*)·0.5. A reference that neither PubMed nor the DOI registries can find adds a 0.25 penalty to β, and so does a citation marker that matches nothing in the reference list.

*w* is the source-type weight times the reference check result:

| source type | weight | | reference check | multiplier |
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

- **Scholarly sources only.** References are verified when PubMed, Crossref or DataCite holds them. Web pages, news and most government reports are still scored, but count as unchecked (×0.5). So does an author–year citation with no title or DOI, and any reference a registry was too slow or unavailable to check.
- **"Not found" is a prompt to check, not proof of invention.** Some real papers are in none of the three.
- **Stronger-source suggestions come from PubMed**, so they are useful mainly for health and life-science claims.
- **Reviewers are models.** The verdicts come from independent Claude runs reading abstracts where there are any, not full texts. The score measures how well an answer's evidence holds up, not ground truth.
- **What leaves your machine.** The answer or file being checked goes to Claude (through your login or API key) and reference searches go to NCBI PubMed. References PubMed doesn't have (title, author, year and DOI) are also looked up at Crossref, DataCite and doi.org. When you check a file, the DOI of every found reference also goes to Crossref, to look for retractions. Nothing goes anywhere else.
- **Latency.** Cited answers take about 15–20 seconds longer to finish. References outside PubMed add about a second each, and 45 seconds plus one lookup at most.

## Feedback

Every report ends with a link to two short forms: one for a wrong result (a real paper called fake, a fake one missed), one for telling us how a check went. Neither asks for text from your paper. Each wrong result becomes a test case.

## Development

```bash
npm install
npm test             # offline tests with fake Claude, PubMed and registries
npm run typecheck
npm run build        # writes plugin/dist/trust-gate.mjs; commit it, since the plugin runs it directly
```

CI checks that the committed bundle matches the source. The Trust Ledger scoring code is vendored; to refresh it from a Trust Ledger checkout, run `TRUST_LEDGER_DIR=… npm run sync:trust-ledger`.

## License

MIT. Bundled third-party packages are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
