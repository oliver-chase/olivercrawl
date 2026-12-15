#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { configFromEnv, createCrawler, crawlSite, mapSite } from './index.js';

const USAGE = `Usage: olivercrawl <command> [options]

  scrape <url>             print one page as Markdown
  crawl <url> [--max-pages N]   print the pages of a site as Markdown
  map <url> [--max-urls N]      list the URLs of a site
  search <query>           search the web (set OLIVERCRAWL_SEARXNG_URL, or a Serper or Tavily key)`;

type Io = { out: (text: string) => void; err: (text: string) => void; env?: Record<string, string | undefined> };

/** Run one command and return the exit status: 0 for a result, 1 for a failure, 2 for a bad command line. */
export async function main(argv: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { 'max-pages': { type: 'string' }, 'max-urls': { type: 'string' } } });
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  const [command, ...rest] = parsed.positionals;
  const arg = rest.join(' ');
  if (!arg || !['scrape', 'crawl', 'map', 'search'].includes(command ?? '')) {
    io.err(USAGE);
    return 2;
  }

  // autoRobots reads the site's own robots.txt, so the user sets nothing.
  const crawler = createCrawler(configFromEnv(io.env, { autoRobots: true }));
  const fail = (reason: string, detail: string) => (io.err(`${reason}: ${detail}`), 1);

  if (command === 'search') {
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

  if (command === 'scrape') {
    const result = await crawler.crawl(target, arg);
    if (!result.ok) return fail(result.reason, result.detail);
    io.out(result.pages[0]?.markdown ?? '');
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
