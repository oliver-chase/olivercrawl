#!/usr/bin/env node
import { realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { configFromEnv, createCrawler, crawlSite, isLocalRenderAvailable, mapSite, searchAndCrawl, type UsageEvent } from './index.js';
import { screenshotViaLocalChromium, type BrowserAction } from './fetch/local-render.js';
import { assertTargetEligible } from './fetch/host-policy.js';
import { selectFields, type FieldSelector } from './extract/selected-fields.js';

const LOCAL_BROWSER_HINT = 'install one with: npm install playwright && npx playwright install chromium';

const USAGE = `Usage: olivercrawl <command> [options]

  scrape <url> [--action STEP] [--field NAME=SELECTOR]  print one page as Markdown. STEP is click:SELECTOR or fill:SELECTOR=VALUE, run in order in local Chromium (repeat for more). With --field, print the text of each named selector as JSON instead (repeat for more)
  crawl <url> [--max-pages N]   print the pages of a site as Markdown
  map <url> [--max-urls N]      list the URLs of a site
  search <query> [--read]  search the web (DuckDuckGo with no setup; set OLIVERCRAWL_SEARXNG_URL, or a Serper or Tavily key, to try those first). With --read, print each result's page as Markdown and list the pages it could not read on stderr
  screenshot <url> <file>  save a full-page PNG (needs local Chromium: npm install playwright && npx playwright install chromium)`;

type Io = { out: (text: string) => void; err: (text: string) => void; env?: Record<string, string | undefined> };

/** One --action value: `click:SELECTOR`, or `fill:SELECTOR=VALUE` where the value follows the last `=`. */
function parseStep(text: string): BrowserAction | null {
  const click = /^click:(.+)$/.exec(text);
  if (click) return { type: 'click', selector: click[1]! };
  const fill = /^fill:(.+)=([^=]*)$/.exec(text);
  return fill ? { type: 'fill', selector: fill[1]!, value: fill[2]! } : null;
}

/** One --field value: `NAME=SELECTOR`, split at the first `=` so the selector may carry one. */
function parseField(text: string): FieldSelector | null {
  const field = /^([^=]+)=(.+)$/.exec(text);
  return field ? { name: field[1]!, selector: field[2]! } : null;
}

/** Run one command and return the exit status: 0 for a result, 1 for a failure, 2 for a bad command line. */
export async function main(argv: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'max-pages': { type: 'string' },
        'max-urls': { type: 'string' },
        action: { type: 'string', multiple: true },
        field: { type: 'string', multiple: true },
        read: { type: 'boolean' },
      },
    });
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  const [command, ...rest] = parsed.positionals;
  const isShot = command === 'screenshot';
  const arg = isShot ? (rest[0] ?? '') : rest.join(' ');
  if (!arg || !['scrape', 'crawl', 'map', 'search', 'screenshot'].includes(command ?? '') || (isShot && rest.length !== 2)) {
    io.err(USAGE);
    return 2;
  }
  // Order matters (fill, then click), so the steps are read in the order the flags were given.
  const steps = (parsed.values.action ?? []).map(parseStep);
  if (steps.includes(null) || (steps.length > 0 && command !== 'scrape')) {
    io.err(`--action takes click:SELECTOR or fill:SELECTOR=VALUE, and only scrape reads it\n${USAGE}`);
    return 2;
  }
  const actions = steps as BrowserAction[];
  // Each NAME is one key of the JSON, so a repeated name would overwrite the first and is refused.
  const fields = (parsed.values.field ?? []).map(parseField);
  const names = fields.map((field) => field?.name);
  if (fields.includes(null) || new Set(names).size !== names.length || (fields.length > 0 && command !== 'scrape')) {
    io.err(`--field takes NAME=SELECTOR with each NAME once, and only scrape reads it\n${USAGE}`);
    return 2;
  }
  const selectors = fields as FieldSelector[];
  if (parsed.values.read && command !== 'search') {
    io.err(`--read is only for search\n${USAGE}`);
    return 2;
  }

  // autoRobots reads the site's own robots.txt, so the user sets nothing. Steps need the local browser, so they turn that rung on,
  // and a refused step arrives as a local-render usage event.
  const refusals: string[] = [];
  const onUsage = (event: UsageEvent) => {
    if (event.rung === 'local-render' && !event.ok && event.error) refusals.push(event.error);
  };
  const crawler = createCrawler(
    configFromEnv(io.env, { autoRobots: true, ...(actions.length > 0 ? { localRender: true, browserActions: actions, onUsage } : {}) }),
  );
  const fail = (reason: string, detail: string) => (io.err(`${reason}: ${detail}`), 1);

  if (command === 'search') {
    if (parsed.values.read) {
      // Reads each result through the same guards as a crawl, so a result that is refused is listed with its reason instead.
      const found = await searchAndCrawl(crawler, arg);
      if (!found.ok) return fail(found.reason, found.detail);
      for (const skip of found.skipped) io.err(`${skip.url}: ${skip.reason}: ${skip.detail}`);
      io.out(found.pages.map((p) => `# ${p.url}\n\n${p.markdown}`).join('\n\n'));
      return found.pages.length > 0 ? 0 : 1;
    }
    const outcome = await crawler.search(arg);
    if (!outcome.ok) return fail(outcome.reason, outcome.detail);
    io.out(outcome.results.map((r) => `${r.title}\n${r.url}\n${r.snippet}`).join('\n\n'));
    return 0;
  }

  let target;
  try {
    target = { baseUrl: new URL(arg).origin, robotsPolicy: 'unknown' as const };
  } catch {
    return fail('invalid_url', arg);
  }

  if (command === 'screenshot') {
    // The same policy gate a crawl runs (robots posture, eligibility), then a render through the guarded local browser.
    try {
      assertTargetEligible(await crawler.resolveTarget(target));
    } catch (error) {
      return fail('blocked', error instanceof Error ? error.message : String(error));
    }
    if (!(await isLocalRenderAvailable())) return fail('no_local_browser', LOCAL_BROWSER_HINT);
    let blocked: string | null = null;
    const png = await screenshotViaLocalChromium(arg, undefined, (reason) => (blocked = reason));
    if (!png) return blocked ? fail('blocked', blocked) : fail('render_failed', `the local browser did not load ${arg}`);
    try {
      writeFileSync(rest[1]!, png);
    } catch (error) {
      return fail('write_failed', error instanceof Error ? error.message : String(error));
    }
    io.out(`saved ${rest[1]}`);
    return 0;
  }

  if (command === 'scrape') {
    // Steps run only in the local browser, and a crawl would skip them silently without it.
    if (actions.length > 0 && !(await isLocalRenderAvailable())) return fail('no_local_browser', LOCAL_BROWSER_HINT);
    // Fields are read from the page's HTML, which a crawl returns only when asked.
    const result = await crawler.crawl(target, arg, { includeHtml: selectors.length > 0 });
    for (const refusal of refusals) io.err(`local-render: ${refusal}`);
    if (!result.ok) return fail(result.reason, result.detail);
    const page = result.pages[0];
    if (selectors.length === 0) {
      io.out(page?.markdown ?? '');
      return 0;
    }
    // A text-only rung returns no HTML, and every field would then read as not found, so the command refuses instead.
    if (page?.html === undefined) return fail('no_html', `the page came without its HTML, so no field can be read from ${arg}`);
    try {
      io.out(JSON.stringify(selectFields(page.html, selectors), null, 2));
    } catch (error) {
      return fail('invalid_selector', error instanceof Error ? error.message : String(error));
    }
    return 0;
  }

  if (command === 'map') {
    const map = await mapSite(crawler, target, parsed.values['max-urls'] ? { maxUrls: Number(parsed.values['max-urls']) } : {});
    io.out(map.urls.join('\n'));
    return 0;
  }

  const maxPages = parsed.values['max-pages'] ? Number(parsed.values['max-pages']) : 50;
  const run = await crawlSite(crawler, target, { seeds: [arg], followLinks: true, useSitemap: true, maxPages });
  for (const failure of run.failures) io.err(`${failure.url}: ${failure.reason}: ${failure.detail}`);
  io.out(run.pages.map((p) => `# ${p.url}\n\n${p.markdown}`).join('\n\n'));
  return run.pages.length > 0 ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), {
    out: (text) => console.log(text),
    err: (text) => console.error(text),
  });
}
