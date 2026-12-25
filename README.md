# olivercrawl

`olivercrawl` is a TypeScript library for crawling websites repeatedly, safely and cheaply. It returns the useful page content as Markdown, refuses unsafe destinations, and detects unchanged pages before they trigger expensive downstream processing.

Downloading HTML is easy. The problems start when a crawl runs every hour.

**Safety.** A crawler requests whatever URL it is given, and that URL may come from a user submission, a search result or a redirect. If someone points it at `169.254.169.254`, the address that serves instance metadata on most cloud providers, the crawler could retrieve credentials and return them as page content. `olivercrawl` resolves every hostname and checks the addresses against private ranges before every request it sends and again after every redirect it follows.

**Cost.** In a pipeline that sends crawled content to a language model, fetching the page is cheap and processing it is not. A site checked hourly but changed weekly triggers roughly 160 unnecessary extractions for each one it needs. `olivercrawl` checks whether a page changed before expensive processing happens, using the cheapest signal available, sometimes with no page request at all.

## Install

```bash
npm install github:oliver-chase/olivercrawl#v0.20.0
```

Pin a tag and leave off the `^`. The package needs Node 20 or later, loads with `import` or `require`, and builds on install. Serverless Node runtimes work, without local browser rendering. A runtime without Node built-ins, such as a bare edge worker, cannot load the main entry, because the connection pool needs `undici` and `node:dns`. Import `@oliver/crawl-core/checks` there instead: it holds the robots, sitemap, pagination, guard and safe-fetch helpers, loads no pool, and uses the `fetchImpl` you pass.

With install scripts off (`npm install --ignore-scripts`), npm 11 skips the build that a git install needs, so `dist/` is missing and the import fails. Install the package file that each release carries instead, which is already built:

```bash
npm install --ignore-scripts https://github.com/oliver-chase/olivercrawl/releases/download/v0.21.0/oliver-crawl-core-0.21.0.tgz
```

## First crawl

```typescript
import { createCrawler } from '@oliver/crawl-core';

const crawler = createCrawler({
  userAgent: 'MyBot/1.0 (+https://mysite.example/bot)',
});

const result = await crawler.crawl(
  { baseUrl: 'https://example.com', robotsPolicy: 'allow' },  // 'allow' is your decision; see autoRobots below
  'https://example.com/',
);

if (result.ok && !result.notModified) {
  console.log(result.pages[0].markdown);
}
```

Four details in that snippet matter:

- `userAgent` should carry a contact URL. A site operator who sees unexplained traffic blocks it, and the library warns once if the string has no contact
- `robotsPolicy` is your decision about the target. Leave it out or set `'unknown'` and the crawl refuses to run, which is the safe default. Set `autoRobots: true` on the crawler to have it fetch and evaluate robots.txt itself, cached per host
- `result.notModified` is true when you passed a stored `etag` and the server answered 304
- A key on the options or the target that the crawler does not read, such as validators passed as `options.validators`, is ignored and logs a warning once that names it. The crawl still runs

No API key, account or configuration file is needed. Pages are fetched from your own machine, so the default path costs bandwidth only.

## Command line

No code is needed. After `npm install -g github:oliver-chase/olivercrawl#v0.20.0`, or `npx` from a checkout after `npm run build`:

```bash
olivercrawl scrape https://example.com/            # one page as Markdown
olivercrawl crawl https://example.com/ --max-pages 20
olivercrawl map https://example.com/ --max-urls 100
olivercrawl search "riverside concerts"            # needs OLIVERCRAWL_SEARXNG_URL or a paid key
olivercrawl search "riverside concerts" --read     # the Markdown of each result's page
olivercrawl screenshot https://example.com/ page.png   # full-page PNG, needs local Chromium
olivercrawl scrape https://example.com/ --action 'fill:input[name=q]=riverside concerts' --action 'click:button[type=submit]'
olivercrawl scrape https://example.com/ --field 'title=h1' --field 'price=.ticket-price'
```

The command reads each site's robots.txt, as `autoRobots` does, and takes its other settings from the same environment variables as `configFromEnv`. `search --read` runs the search and reads each result as `crawl` does, printing each page's Markdown under its URL. A result it cannot read, such as one that robots.txt refuses, goes to stderr as `url: reason: detail`, and the command exits 1 only when no page is read. `screenshot` renders the page in local Chromium (`npm install playwright && npx playwright install chromium`) through the same address and redirect checks as `localRender`, and writes the PNG only when it succeeds. A page it cannot read prints its reason to stderr and exits 1, and a bad command line exits 2.

`scrape --action` runs steps in local Chromium before the page is read, in the order the flags are given: `click:SELECTOR` and `fill:SELECTOR=VALUE`. The value follows the last `=`, so a value cannot contain one. A password field is never typed into: the page still prints, and the refusal goes to stderr as `local-render:`. A step needs the local browser, so the command exits 1 without it rather than skipping the step.

`scrape --field NAME=SELECTOR` prints JSON instead of Markdown: each name with the text of the first element its CSS selector matches. Repeat the flag for more fields. A field whose selector matches nothing is `""` and is listed under `notFound`, so an empty value is never a silent answer. A field whose text carries a prompt-injection payload is redacted and listed under `flagged`. A page that comes back without its HTML exits 1, and a malformed selector exits 1 with its error. Fields are named by CSS selector only: a request in plain words needs an AI model, which this command does not use.

## How a page is fetched

Most pages answer a normal request, so the crawler starts there and moves to more capable methods only when needed:

1. **Request the page.** A plain HTTP GET works for most of the web
2. **Render it in a browser.** Some sites return a shell whose content appears after JavaScript runs. With `localRender: true` the page renders in local Chromium. Install it once with `npm install playwright` and `npx playwright install chromium`
3. **Retry through your own proxy.** Set `proxyFetch` to a `fetch` that routes through a proxy you run, and a blocked page is retried there before any third party sees it. A target that carries credentials never uses it
4. **Retry through Jina Reader.** Jina requests the page from its own servers and returns text, which gets past sites that reject automated clients. It is a third-party service, and it never sees a target that carries credentials
5. **Read the archived copy.** The Internet Archive may hold a copy when every free method fails. The copy is dated by `page.capturedAt`, and a page the site answers 404 or 410 for is never read from it
6. **Call a paid API.** Firecrawl and Apify handle sites that defeat the earlier methods

Steps 1 to 3 run on your machine or your own proxy. Step 4 uses a free public service. The archive step is off unless you set `useArchiveFallback: true`, and it runs only for a target whose robots posture is explicitly `allow`. Paid APIs are opt-in with `lanes: ['own', 'vendor']`, and an API key alone never triggers a paid request.

The cheaper methods go first because a `5xx` or a block page often means a wall that a local browser clears without an external cost. A `401`, `403`, `429` or `451` is a refusal: no other method is tried, and the host is left alone for 15 minutes, or longer when `Retry-After` asks. The crawler also remembers for 30 minutes which method worked for each host, so the next request starts there. [LANES](docs/LANES.md) lists every rung in order.

## What comes back

A crawl returns structured page objects:

- `markdown` is the main content with its structure preserved. Give models this field
- `text` is every visible word, including navigation and cookie banners
- `contentKind` is `html`, `calendar`, `csv`, `json`, `feed`, `text` or `pdf`
- `jsonLd` and `structuredData` hold the structured data the page publishes, and `structuredData.events` lists each schema.org event with its name, start, venue and price when published
- `links` holds same-site links for pagination and detail pages
- `contentSimhash` is a fingerprint of the text, and `crawlSite` uses it to report the same content under two URLs in `run.duplicates`
- `httpEtag` is the validator to send on the next run
- `extractorVersion` is the version of the extraction logic that produced the page

`markdown` is empty when a text-only method such as Jina or a vendor API served the page, because those return prose without HTML. Use `text` in that case. Store `extractorVersion` with each page and reprocess stored pages when it falls behind the exported `EXTRACTOR_VERSION`.

A pricing table flattened into text reads `Starter 5 seats $29 Pro 25 seats $99`, and the reader has to guess which numbers belong together. Markdown keeps the table, headings and lists that say how the pieces relate.

## When a page cannot be read

A failed page returns a result and does not throw, so one failure in a batch of 50 leaves the other 49 intact.

```typescript
if (!result.ok) {
  result.reason;        // blocked, unreachable, empty, quarantined or no_lane_available
  result.failureClass;  // transient or structural
  result.status;        // the HTTP status when the origin answered, e.g. 404
  result.detail;
  result.bodyReceived;  // true when the origin answered with a body that held no content
  result.retryAfterMs;  // set when the origin sent Retry-After
}
```

`transient` failures (timeouts, resolver errors, 5xx responses, bot walls) are worth retrying later. `structural` failures (404s, robots exclusions, disabled targets, names with no DNS answer) repeat until something changes, so consecutive structural failures identify a source to retire.

## Design decisions

**Every hostname is checked before fetching.** A domain can point anywhere, including `127.0.0.1` or a cloud metadata address. The crawler resolves the hostname, checks every address DNS returns, and repeats the check after each redirect. Resolution uses DNS-over-HTTPS by default, and the `dnsLookup` option swaps in your own resolver, which a name only your network resolves requires. The exported `isSafeHttpUrl` applies the same rules to URLs you hand to another component. Direct fetches use a keep-alive connection pool for each resolver, and its idle sockets close after 30 seconds, so repeat requests to a host skip the handshake. Robots, sitemap, pagination and change-probe fetches share that pool, and each new connection goes only to an address the crawler approved as public.

**Every page is checked for prompt injection.** Web pages can carry instructions aimed at the model that reads them. Every page is filtered before it is returned, including pages from paid APIs and data files such as calendar feeds. A page that trips the filter returns `reason: 'quarantined'` with `result.quarantine`, which holds the signals, the title and the sanitized text, so your system can open a review task.

**The library says when a model is unnecessary.** Many pages publish structured data that is free, exact and needs no model:

```typescript
if (page.structuredData.hasContentData) {
  useJsonLd(page.jsonLd);
} else {
  await extractWithModel(page.markdown);
}
```

A site may publish `WebSite`, `Organization` and `BreadcrumbList` on every page, so checking that `jsonLd` exists is not enough. `hasContentData` looks for content types such as `Product`, `Article`, `Recipe`, `Event` and `JobPosting`.

**Unchanged pages are detected before expensive processing.** Three signals run from cheapest to dearest. The sitemap `lastmod` skips a page without requesting it. HTTP validators let the server answer `304 Not Modified`. A content comparison skips downstream work for a page that downloaded but did not change. Give `crawlSite` a `store` and it keeps these signals, the recrawl schedule and the unfinished queue between runs:

```typescript
const run = await crawlSite(crawler, target, { useSitemap: true, store });
// run.skippedByLastmod, run.notModified, run.unchanged, run.contentDrops, run.notDue, run.missing
```

A site that changes weekly and is checked hourly settles at about one real fetch and one extraction per week. [ADOPTING](docs/ADOPTING.md#the-re-crawl-loop) shows the store and [LANES](docs/LANES.md#making-re-crawls-cheap) explains the mechanisms.

## Crawling a site

`crawlSite` handles several pages and you decide how far it goes.

```typescript
import { crawlSite } from '@oliver/crawl-core';

const run = await crawlSite(
  crawler,
  { baseUrl: 'https://example.com', robotsPolicy: 'allow' },
  { followLinks: true, maxDepth: 2, maxPages: 50 },
);
```

| Option | What it reaches |
| --- | --- |
| `followLinks` | Same-site pages reachable through links, up to `maxDepth`; deeper links set `run.incomplete` |
| `useSitemap` | URLs listed in `/sitemap.xml` |
| `followPagination` | Pages reached through "next page" links |
| `wholeListing` | Every next page of a listing (next links, month arrows until three months add no events, page numbers, load-more links; a script-only load-more is reported as a failure) and the pages its main content links to, not menu links; `maxPages` 200 |

With none enabled, one URL produces one page.

Crawling is polite. Requests go out one at a time per host, `Crawl-delay` and `Retry-After` are honored, and URLs that redirect to one destination or differ only by a trailing slash or tracking parameter count as one page, so a site whose navigation links every page to every other page still ends. Tune pacing with `minHostIntervalMs`, `adaptiveThrottleMultiplier` (which only slows the crawler for a slow host) and `cacheTtlMs`. For long crawls set `maxDurationMs` as well as `maxPages`, since fifty pages at 30 seconds each is a 25-minute run.

`onProgress` emits a serializable snapshot after each page, and passing it back as `resumeFrom` continues an interrupted crawl.

`mapSite` finds a site's URLs from its sitemap, feeds the homepage links to and its homepage links with one read of each. `searchSite` submits a query to the site's own search form, which is free and can find pages that no link or sitemap exposes.

## Beyond HTML

The crawler fetches feeds, calendars, CSV and JSON, and `contentKind` says which arrived. These files come back in `text` exactly as the server sent them, decoded and otherwise unmodified, because the right schema belongs to your application. A site's own data source is often more accurate and stable than the page that displays it.

Images, video and other binaries are refused. PDFs are read when the optional `unpdf` package is installed (`npm install unpdf`), and without it the crawl fails with a message that names the package. When the useful content is inside an image, such as a scanned menu or poster, `page.candidateContentImages` ranks the images worth examining, and reading them takes a vision model that your application runs. A page whose only content is such an image, or a calendar frame, is returned rather than reported empty, and `page.embeddedFrames` lists the frame addresses (`<iframe src>`) on any page.

## Search

Fetching a known URL needs no provider. Finding URLs needs one. The free choice is a [SearXNG](https://github.com/searxng/searxng) server you run: set `OLIVERCRAWL_SEARXNG_URL` and `crawler.search()` tries it first, with no key and no budget check. Paid providers (Serper, then Tavily) are tried after it when their keys are set. DuckDuckGo needs no key or server and is tried last, so `crawler.search()` answers with no setup at all; a challenge page from it is reported as an error with its reason. `crawler.search()` returns `no_provider_configured` only when `OLIVERCRAWL_SEARCH_ORDER` names no usable provider.

To run a SearXNG server with Docker:

```bash
docker run -d --name searxng -p 8080:8080 -v "$PWD/searxng:/etc/searxng" searxng/searxng
```

Start it once so it writes `searxng/settings.yml`, then add `json` to `search.formats` in that file:

```yaml
search:
  formats:
    - html
    - json
```

Run `docker restart searxng`, then set `OLIVERCRAWL_SEARXNG_URL=http://localhost:8080`. A server with JSON output off answers 403, and the search result's `detail` says so. Public search engines may rate-limit or block a server that sends many queries, so a free search can come back empty or fail; a paid key is the fallback.

`searchAndCrawl(crawler, query)` searches and crawls the results. Results pass through the same hostname checks as every other URL, since a provider can return sites you have not vetted, and each result is skipped as `blocked` unless the crawler has `autoRobots: true`. [API](docs/API.md#search) shows the result shape and how results are filtered. `olivercrawl search "<query>" --read` does the same from the command line.

## Configuration

Set `userAgent` to a string that names your deployment and carries a contact URL. The default names this library, and a `userAgent` with no contact URL logs a warning once. `configFromEnv()` reads the options below from environment variables:

The environment variables are listed in [`.env.example`](.env.example) and [API](docs/API.md#from-env--envlocal).

```typescript
import { createCrawler, configFromEnv } from '@oliver/crawl-core';

const crawler = createCrawler(
  configFromEnv(process.env, {
    onUsage: (event) => myMetrics.record(event),   // every external call and its cost
    checkBudget: () => spentToday < myCap,         // consulted before every paid call
    renderWhenTextBelow: 600,
    limits: { maxBodyBytes: 5_000_000 },
  }),
);
```

- `autoRobots` is off by default, so applications that already track robots posture stay the source of truth and no unexpected request goes out per unknown target
- `headers` on a target carries credentials you already hold. They go only to that target's own host, and a redirect cannot carry a token to another origin. The library never acquires, stores or refreshes credentials
- The library ships no database. Your application owns persistence through a `CrawlStore`, plus scheduling and the conversion of pages into your own objects

[API](docs/API.md) lists every option and return field, and [REFERENCE](docs/REFERENCE.md) shows each feature in use.

## Documentation

| Document | Purpose |
| --- | --- |
| [ADOPTING](docs/ADOPTING.md) | Starting a new project, replacing a crawler you run, and troubleshooting |
| [REFERENCE](docs/REFERENCE.md) | How each feature behaves past the basics |
| [API](docs/API.md) | Every export, option and return field |
| [CATALOG](docs/CATALOG.md) | The scripts and config files, each with its job, generated from their own descriptions |
| [LANES](docs/LANES.md) | The retrieval ladder, rung by rung |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | Request flow and design boundaries |
| [DECISIONS](docs/DECISIONS.md) | Why the code works the way it does |

Open work lives in the `olivercrawl` GitHub Project named in `docs/backlog-config.json`.

## Development

```bash
git config core.hooksPath .githooks   # once per clone: runs the commit gates
npm run check   # type check, unit tests (extraction accuracy included), decision-record gate, comment-budget gate
npm run accuracy # scores extraction on the fixed corpus in tests/accuracy
npm run bench    # crawls and recrawls six local hosts, prints pages per second, and fails check if requests or bytes grow
npm run live    # exercises the library against real websites
```

The package is strict TypeScript and builds to `dist/`. CI packs the package and installs it into an empty project, with install scripts off, on every push to main and every pull request.

## License

MIT

Sharing: portable. The repo is public under the MIT license and holds no owner data or secrets.
