#!/usr/bin/env bash
# Packs this package, installs the tarball into an empty project with install scripts off and imports it, so a
# build or packaging fault shows up here, and so does a missing build for an app that installs with scripts off.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Pack's build prints to stdout, so the tarball is located by listing the folder it packs into.
(cd "$ROOT" && npm pack --silent --pack-destination "$WORK" >/dev/null)
TARBALL="$(ls "$WORK"/*.tgz)"
cd "$WORK"
npm init -y >/dev/null
npm install --ignore-scripts --silent "$TARBALL"
node --input-type=module -e "
import { createCrawler } from '@oliver/crawl-core';
const crawler = createCrawler({ userAgent: 'InstallCheck/1.0 (+https://example.com/bot)' });
if (typeof crawler.crawl !== 'function') throw new Error('crawl is missing');
console.log('install check passed');
"
# A CommonJS application gets the same package through the require condition.
node -e "
const { createCrawler } = require('@oliver/crawl-core');
if (typeof createCrawler({ userAgent: 'RequireCheck/1.0 (+https://example.com/bot)' }).crawl !== 'function') throw new Error('crawl is missing from require');
console.log('require check passed');
"
