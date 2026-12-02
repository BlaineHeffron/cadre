---
description: Write a review of prior work with a registry-checked bibliography, claim ledger, search log and citation-edge file, split between author and checker.
---

# Literature Review

Produce a review of prior work that a stranger can audit: every citation resolves in a registry, every claim points at the part of the source it came from, every search can be rerun, and the citation graph among the sources lives in the repo as plain data. The room has an **author**, who writes everything below, and a **checker**, who verifies it independently (see "Checker").

## Files

Default layout in the target repo; keep a layout the repo already has.

| Path | Tracked | Holds |
|---|---|---|
| `review/prior-work.md` | yes | The review, ending in the gap statement and "What this review does not cover" |
| `references/references.bib` | yes | One entry per cited work, copied from its registry record |
| `evidence/claim-ledger.csv` | yes | One row per claim |
| `evidence/search-log.md` | yes | Every search, lookup and chase, rerunnable |
| `evidence/citation-coverage.csv` | yes | One row per bibliography entry: how complete its lists are |
| `evidence/citation-edges.csv` | yes | One row per citation between two bibliography entries |
| `papers/` | no | Local full texts; add `/papers/*` and `!/papers/index.csv` to `.gitignore` |
| `papers/index.csv` | yes | One row per bibliography entry: retrieved or why not |

## Access rules

Retrieve only what is openly available to an anonymous scripted request: open-access copies, repository and preprint copies, Europe PMC full-text XML. Record a paywalled source as `not retrieved: paywalled` and work from its abstract. Leave institutional logins, library proxies (including paper-search's institutional-session tools) and shadow libraries unused. When a free-to-read source blocks scripts (HTTP 403, a CAPTCHA), record the status and the URL, leave the block in place, and list the source under "What this review does not cover" as one a person can fetch in a browser.

Send registries a generic client string, with no personal details.

## 1. Search

Log each search in `search-log.md` as it runs: ID, date (UTC), tool and source, exact query, records returned, and what was taken forward by citation key or dropped with a reason. Say when "returned" is a capped count rather than the total. Log Crossref lookups of known titles, citation chasing, and sources added from knowledge (verified, but not from a query) in their own sections.

Missed work hides behind vocabulary. Search each concept under every name it has: the phenomenon and the method, the current term and older or regional terms, the measurement and the model. A search that returns mostly off-target records is weak evidence of absence; say so in the log.

## 2. Bibliography

Check every entry against a registry and copy its fields from the record: Crossref for journal articles, PubMed or Europe PMC for biomedical work without a usable Crossref record, DataCite for datasets and software (Zenodo, Figshare, Dryad, Mendeley Data DOIs are DataCite, so a Crossref 404 on them is expected). A DOI that resolves in neither Crossref nor DataCite is wrong until fixed. State in the `.bib` header which registry each class of entry came from and the retrieval date.

## 3. Read and record

For each source, write one row in `papers/index.csv`: `citation_key,doi,file_name,licence,fetched_from,fetched_date,status_or_reason`. Status is `retrieved` or `not retrieved: <reason>` (paywalled; HTTP status; CAPTCHA; scanned images only). `index_paper` each DOI so `search_local` covers the set.

For each claim the review makes, write one row in `claim-ledger.csv`: `claim_id,review_section,claim,label,source_keys,source_location,read_extent,notes`, and tag the sentence with its claim ID.

- **label**: established (confirmed in the source's own text), supported (one study, or the authors' inference), contested (sources disagree; cite both sides), speculative, or unsupported.
- **source_location**: the section, table, figure or page the claim came from. When the source only reports someone else's result, write "citing its ref. N" and do not label it established.
- **read_extent**: `full text`, `named sections: ...`, or `abstract only`. A claim resting on an abstract says "(abstract only)" in the review sentence too.

## 4. Citation edges

Build the graph among bibliography entries from the fullest lists the sources give, recording how complete each is, then run the two checks it enables. A call that returns `total: null`, or a lookup that errors, did not answer: retry it one call at a time, and never record it as zero.

1. For each entry with a Crossref record, call `get_references` with `source: "openalex"` and `limit: 10000`; it pages the source and returns `{source, total, results}`. Skip DataCite DOIs here and in step 2: datasets and software have no lists, and a source can answer with the companion article's. Give the list a `refs_status`:
   - **complete**: `results.length === total`, `total > 0`, and `total` within 10% or 2 of Crossref's `reference-count` (`https://api.crossref.org/works/{doi}`).
   - **unchecked**: as complete, but Crossref's `reference-count` is 0 (the publisher deposited none), so there is nothing to check against.
   - Otherwise call again with `source: "semantic_scholar"`, which can report a `total` and withhold the list, and keep that list if it is complete. Failing both, keep the longer list as **partial**: its edges are a lower bound.
   - **none**: no list from either source.

   Judge completeness first, then drop any item whose `year` is after the citing work's, from any source.
2. For each entry, call `get_citations` with `source: "openalex"` and `limit: 10000`. Set `cites_status` complete when `results.length === total`; zero citations is complete. The citing side comes from the same index inverted, so it does not repair a partial reference list.
3. Write `citation-coverage.csv`: `citation_key,doi,crossref_refs,refs_source,refs_total,refs_returned,refs_status,cites_source,cites_total,cites_returned,cites_status,retrieved,note`. Datasets and software get `none` with a note.
4. Match list items to bibliography entries by DOI, case-folded and without the `https://doi.org/` prefix. Write `citation-edges.csv`: `citing_key,cited_key,found_in,source,retrieved`, one row per pair, where `found_in` is `references`, `citations` or `both`, and `source` names each source that gave the edge, joined by `+`.
5. **Missing but often cited**: across all reference lists, count each cited work not in the bibliography, keyed by DOI, else by the source's record id. Each one cited by two or more entries, most-cited first and at most 30, gets a line in the search log with its count and title: added to the bibliography, a version of an entry (preprint, translation, erratum), or why not.
6. **Bridging**, once the gap statement (§5) names the closest prior work: for each pair of those works, call `get_citations` with `id` one and `also_cites` the other (OpenAlex only; add `query` to narrow). Screen every result that is not in the bibliography or a version of an entry, and log it like a search.

Report in the search log: edge count, entries per `refs_status` and `cites_status`, the entries whose edges are a lower bound, and the date.

## 5. Gap statement

The gap statement is a claim and gets a ledger row. Write it as:

- **Claim**: "No published work was found that does all of: (i) ... (ii) ... (iii) ...". Each condition is concrete enough that one paper could be checked against it. Scope it to what was searched.
- **Closest prior work**: each one cited, with the condition it fails.
- **What would show it wrong**: the kinds of paper that would falsify it.
- **Searches that would find it and were not possible**: databases without access, languages, theses, proceedings, closed full texts, chases not run.
- **Weaker searches that were run**, pointing at the log IDs.

End the review with "What this review does not cover": sources read from abstracts only and why, sources a person could fetch by hand, and topics left out.

## Checker

The checker reads the files, not the author's account of them, and reports findings to the author with file and line. The author fixes, records the change in the ledger's `notes`, and the checker rechecks. The checker must:

- **Run its own searches**: first blind, designed from the review's question alone; then compare with the author's log and add searches until at least two vocabularies are ones the log does not use. Every relevant result missing from the bibliography is a finding; the author reruns a version of the checker's query and logs it.
- Rerun the bridging queries and the missing-but-often-cited count from the edge file.
- Resolve a sample of at least ten DOIs, plus every dataset and software DOI, in the right registry.
- Open the cited location for every established or contested claim and every number in the review; a claim found in another section, or only in a cited reference, is a finding.
- Check each "(abstract only)" sentence against `read_extent`, and each `not retrieved` against the access rules.
- Try to break the gap statement: find a paper meeting all its conditions, or a condition too vague to check.

The review is done when the checker has no open findings and every file above exists and agrees with the others.

<!-- fleet-native: prior-work review with registry-checked citations and a citation-edge file (no single upstream) -->
