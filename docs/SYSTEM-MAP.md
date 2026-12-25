# olivercrawl system map

## Purpose

A TypeScript library that crawls sites repeatedly, safely and cheaply and returns page content as Markdown.

## Journeys

- Crawl a site or page and get Markdown: `src/crawl-site.ts`, `src/index.ts`
- Refuse unsafe destinations: `src/fetch/host-policy.ts`, `src/guard/`
- Detect unchanged pages: `src/fetch/cheap-change-probe.ts`
- Fall back through render, proxy and reader: `src/lanes/`
- Check a change before commit: `scripts/validate.sh`, `tests/`

## History

Version 0.18.0 arrived in one commit, followed by safety fixes, shared test fixtures and a cut back to crawling only. `docs/DECISIONS.md`, the README and `src/crawl-site.ts` changed most.

## Jobs

| Job | What it does | Places | Guarded by |
|---|---|---|---|
| Policy | Refuse unsafe destinations and respect robots | `src/fetch/host-policy.ts`, `src/fetch/safe-fetch.ts`, `src/fetch/robots-check.ts`, `src/core/url-safety.ts`, `src/core/net-address.ts` | `tests/fetch/` |
| Fetch ladder | Fetch directly, then render, proxy, reader or archive | `src/fetch/`, `src/lanes/own/` | `tests/fetch/`, `tests/lanes/` |
| Archive copies | Read an archived copy of an allowed page, dated by its capture, and never for a page the origin says is gone | `src/lanes/own/fallback-rungs.ts`, `src/fetch/wayback-fetch.ts` | `tests/fetch/archive-rung.test.ts` |
| Paid lane and search | Use a vendor or search provider when asked | `src/lanes/vendor/`, `src/search/`, `src/search-site.ts`, `src/search-and-crawl.ts` | `tests/search/`, `tests/lanes/` |
| Site crawl | Crawl a site and resume it later | `src/crawl-site.ts`, `src/crawl-session.ts`, `src/crawl-store.ts`, `src/crawl-page.ts` | `tests/lanes/` |
| Bounded reads | Read a response body up to its byte cap, marking it cut when it passes, and follow redirects one validated hop at a time | `src/fetch/http-mechanics.ts` | `tests/fetch/bounded-reads.test.ts` |
| Discovery | Find the URLs and the RSS, Atom and ICS feeds of a site | `src/map-site.ts`, `src/crawl-seeds.ts`, `src/fetch/sitemap-discovery.ts`, `src/fetch/feed-discovery.ts` | `tests/lanes/map-site.test.ts`, `tests/fetch/` |
| Extraction and guard | Turn pages into Markdown and screen injected instructions | `src/extract/`, `src/guard/` | `tests/extract/`, `tests/guard/`, `tests/accuracy/` |
| Page loading | Parse a page once for every reader, refusing one nested past 512 tags | `src/extract/load-page.ts` | `tests/extract/region-and-links.test.ts`, `tests/lanes/own-lane.test.ts` |
| Command line | Run scrape, crawl, map, search and screenshot from a terminal | `src/cli.ts` | `tests/cli.test.ts` |
| Documents | Say what the library promises | `README.md`, `docs/`, `.gitignore` | `scripts/check-decisions.mjs`, `tests/readme-snippet.test.ts` |
| Repo gates | Validate and gate commits and releases. A weekly run of `scripts/check-release-due.mjs` fails when unreleased work on main is older than 14 days; each release files a pin story in every application that pins a tag. A pushed `v*` tag attaches the packed package to its GitHub release | `.githooks/`, `scripts/`, `.github/workflows/check.yml`, `.github/workflows/release.yml` | `tests/repo/`, `tests/import-check.test.ts` |

## Architecture

**Sound.** Every fetch passes one policy gate, the lanes are separate from the crawl, and behavior is covered by tests per area.

**Wrong.** A crawl that resumes from a store can fetch nothing and loses stored validators, which defeats repeat crawling. Several documents promise behavior the code does not have. The commit hooks are behind the framework's current safety checks, and copied tooling that nothing runs adds several hundred lines of upkeep.

**Missing.** A two-run test of a stored crawl that hit its page limit, and one where a page fails on the second run.

**Redesign.** Keep the layout. Resume and validator storage stay in the session and crawl files, each with its test in `tests/lanes/`. Unused scripts go.
