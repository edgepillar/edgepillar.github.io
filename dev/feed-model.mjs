export const SCAN_MINUTES = 30;
export const WINDOW_DAYS = 14;
export const MAX_REPOSITORIES = 1000;
export const MAX_EVENTS = 1500;
// GitHub serves at most 300 public events per repository, and all of them can fall inside the volume window.
export const MAX_REPOSITORY_EVENTS = 300;
export const EVENT_LABELS = Object.freeze({
  push: { pushed: "Changes pushed" },
  pull: { opened: "Pull request opened", reopened: "Pull request reopened", merged: "Pull request merged", closed: "Pull request closed" },
  issue: { opened: "Issue opened", reopened: "Issue reopened", closed: "Issue closed" },
  release: { published: "Release published" },
});
const DAY_MS = 86400000;
const VOLUME_BUCKET_MS = DAY_MS / 4;
export const VOLUME_DAYS = 30;
const VOLUME_KINDS = Object.keys(EVENT_LABELS);
export const VOLUME_RANGES = Object.freeze({
  7: { bucketMs: VOLUME_BUCKET_MS, interval: "six-hour" },
  14: { bucketMs: DAY_MS, interval: "daily" },
  30: { bucketMs: DAY_MS, interval: "daily" },
});

export const REPOSITORY_CATEGORIES = Object.freeze({
  core: "Nodes & Infrastructure",
  wallets: "Wallets",
  tools: "SDKs & Dev Tools",
  data: "Explorers & Data",
  bridges: "Bridges & Swaps",
  l2: "L2 & Extension Chains",
  research: "Research & Specs",
  ecosystem: "Community & Apps",
});
export const L2_PROJECT_ACCOUNTS = Object.freeze(["Zeno-L2", "Zenoglyphs-VM"]);
const PROJECT_DESCRIPTIONS = new Map([
  ["argon2_ffi", "Argon2 password hashing bindings used by Syrius."],
  ["bridge.mainnet.zenon.community", "Web interface for the Zenon mainnet bridge."],
  ["go-zenon", "Go implementation of the Zenon Network of Momentum node."],
  ["go-zenon-v1", "Experimental Go implementation of the Zenon node."],
  ["nomctl", "Command-line tools for deploying and operating a Zenon node."],
  ["orchestrator", "Orchestration software for the Zenon bridge."],
  ["ptlc-console", "Web console for the Zenon PTLC lab."],
  ["syrius", "Desktop wallet for the Zenon Network of Momentum."],
  ["syrius-extension", "Browser wallet extension for the Zenon Network."],
  ["zenon-developer-commons", "Community research and technical documentation for Zenon."],
  ["zenon-post-quantum", "Research on post-quantum design for Zenon."],
  ["zenon-rs", "Experimental Rust implementation of the Zenon node."],
  ["zenon-spv", "Research on resource-bounded verification for Zenon."],
  ["zenon.network", "Source for the Zenon Network website."],
  ["znn-pow-links-cpp", "C++ library for Zenon proof-of-work links."],
]);

const OWNER_CATEGORY = Object.freeze({ "zeno-l2": "l2", "zenoglyphs-vm": "l2", "zenon-red": "ecosystem" });
const CATEGORY_RULES = Object.freeze([
  ["wallets", /^syrius|syrius-(extension|mobile|launcher|wallet)|nom-webwallet|\bnomx\b/],
  ["bridges", /bridge|orchestrator|htlc|watchtower|\bswaps?\b|-swap|zwap|wznn|wqsr|ferry|\btss\b|tss-lib|atomic/],
  ["l2", /supernova|hyperqube|\bqube|qubestr|qubepad|hypersignal|\bzvm\b|zenoglyph|extension[- ]chain|\bzeno\b|zeno-|off-chain execution/],
  ["tools", /\bsdk\b|-sdk|sdk-|\bcli\b|-cli\b|cli-|librar|\bffi\b|wallet[- ]?api|walletapi|\bmcp\b|-mcp|mcp-|vanity|address-generator|pow-links|argon2|\bzdk\b|-zdk|dleq|signing|verify-|nom-ui|component|znn-ts|znn-js|pyznn|znn-php|\bphp sdk|transaction-sender|airdrop|integration guide/],
  ["wallets", /syrius|wallet|\bcano\b|cano-|ledger-app|walletconnect|wallet-connect|\bnomx\b/],
  ["research", /\bspv\b|-spv|\bbtc\b|-btc|bitcoin|ptlc|post-quantum|consensus|-spec\b|specification|research|vault|frost|\bzips?\b|improvement proposal|unikernel|proof[- ]of[- ]concept|\bpocs?\b|experiment|resilience|dynamic-plasma|simulat/],
  ["data", /explorer|indexer|-scan\b|nom-scan|parser|refiner|snapshot|tracker|dashboard|analytics|\bstats\b|coingecko|calculator|metronom|visuali|zenon-tools|tools-zenon|zenon\.tools|zenonhub|balances|rewards/],
  ["core", /go-zenon|zennon|zenon-rs|\bnode\b|-node|\bnodes\b|pillar|sentinel|sentry|sentrify|deploy|nomctl|controller|testnet|devnet|docker|exporter|health|ansible|-ops\b|releases|governance|fuzz|speedtest|nginx|troubleshoot|\bvps\b|znnd|faucet|light client|light-client|load ?test|reverse proxy|genesis/],
]);
export function repositoryCategory(fullName, description = "") {
  const [owner, name] = fullName.toLowerCase().split("/");
  if (Object.hasOwn(OWNER_CATEGORY, owner)) return OWNER_CATEGORY[owner];
  const text = name.replace(/[_.]+/g, "-") + " " + String(description || "").toLowerCase();
  for (const [category, pattern] of CATEGORY_RULES) if (pattern.test(text)) return category;
  return "ecosystem";
}

export const REPOSITORY_NAME = /^[a-z\d][a-z\d-]{0,38}\/(?!(?:\.|\.\.)$)[a-z\d_.-]{1,100}$/i;
export const COMMIT_HASH = /^[a-f0-9]{40}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PRIVATE_TEXT = /@|(?:https?|file):\/\/|(?:^|[ (])(?:~\/|\/(?:Users|home|Volumes|private|tmp|var)\/|[a-z]:\\)|\b(?:gh[pousr]_|github_pat_|xox[baprs]-|sk-[a-z\d_-]{12,}|(?:bc1|tb1|z1)[a-z\d]{24,}|0x[a-f\d]{40}\b)|(?:api[-_ ]?key|password|secret|token|mnemonic|seed phrase)\s*[:=]\s*\S|\b(?:bearer\s+[a-z\d_.-]{12,}|BEGIN [A-Z ]*PRIVATE KEY)\b/i;

export function safeHeadline(value) {
  if (typeof value !== "string") return;
  const line = value.split(/[\r\n\v\f\u0085\u2028\u2029]/, 1)[0]
    .replace(/\t/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ").trim();
  if (!line || PRIVATE_TEXT.test(line.normalize("NFKC").replace(/[\u2013\u2014]/g, "-"))) return;
  return line.length > 180 ? line.slice(0, 177).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "..." : line;
}

// A GitHub account login, including app accounts such as dependabot[bot]. Only the public login is kept, never profile details.
const ACCOUNT_LOGIN = /^[a-z\d][a-z\d-]{0,38}(?:\[bot\])?$/i;

export function eventActor(value) {
  return typeof value === "string" && ACCOUNT_LOGIN.test(value) ? value : undefined;
}

function isDate(value) {
  return typeof value === "string" && ISO_DATE.test(value) && Number.isFinite(Date.parse(value));
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function coverageNames(value, count, isName) {
  if (!Array.isArray(value) || value.length > count || !value.every(isName)
    || new Set(value.map((name) => name.toLowerCase())).size !== value.length) {
    throw new Error("Invalid coverage details in snapshot.");
  }
  return value;
}

export function parseRepositoryRelease(value) {
  if (typeof value?.tag !== "string" || !/^[a-z\d][a-z\d._+/\-]{0,79}$/i.test(value.tag)
    || value.tag.split("/").some((part) => !part || part === "." || part === "..")
    || safeHeadline(value.tag) !== value.tag || !isDate(value.publishedAt)
    || typeof value.prerelease !== "boolean") return;
  return { tag: value.tag, publishedAt: value.publishedAt, prerelease: value.prerelease };
}

export function parseFeed(feed) {
  if (feed?.version !== 1 || !isDate(feed.scannedAt)
    || !Array.isArray(feed.repositories) || feed.repositories.length > MAX_REPOSITORIES
    || !Array.isArray(feed.events) || feed.events.length > MAX_EVENTS
    || !isCount(feed.coverage?.scanned) || !isCount(feed.coverage?.attempted)
    || feed.coverage.scanned > feed.coverage.attempted || feed.coverage.attempted > feed.repositories.length
    || !isCount(feed.coverage?.limitedSources) || !isCount(feed.coverage?.sampledRepositories)) {
    throw new Error("Invalid activity snapshot.");
  }
  const names = new Set();
  const repositories = feed.repositories.map((repo) => {
    if (typeof repo?.name !== "string" || !REPOSITORY_NAME.test(repo.name)
      || names.has(repo.name.toLowerCase()) || !["ecosystem", "metadata", "curated", "search"].includes(repo.source)
      || typeof repo.fork !== "boolean" || typeof repo.archived !== "boolean") {
      throw new Error("Invalid repository in snapshot.");
    }
    names.add(repo.name.toLowerCase());
    const clean = { name: repo.name, source: repo.source, fork: repo.fork, archived: repo.archived };
    const description = safeHeadline(repo.description) || PROJECT_DESCRIPTIONS.get(repo.name.split("/")[1].toLowerCase());
    clean.category = typeof repo.category === "string" && Object.hasOwn(REPOSITORY_CATEGORIES, repo.category)
      ? repo.category : repositoryCategory(repo.name, description);
    if (description) clean.description = description;
    if (typeof repo.language === "string" && /^[a-z\d][a-z\d .+#_\-]{0,39}$/i.test(repo.language)) {
      clean.language = repo.language;
    }
    if (isCount(repo.stars)) clean.stars = repo.stars;
    if (isDate(repo.pushedAt)) clean.pushedAt = repo.pushedAt;
    const release = parseRepositoryRelease(repo.release);
    if (release) clean.release = release;
    return clean;
  });

  const ids = new Set();
  const events = feed.events.map((event) => {
    if (typeof event?.id !== "string" || !/^\d{1,24}$/.test(event.id) || ids.has(event.id)
      || typeof event.repo !== "string" || !names.has(event.repo.toLowerCase())
      || typeof event.kind !== "string" || typeof event.action !== "string"
      || !Object.hasOwn(EVENT_LABELS, event.kind) || !Object.hasOwn(EVENT_LABELS[event.kind], event.action)
      || !isDate(event.at) || Date.parse(event.at) > Date.parse(feed.scannedAt)
      || Date.parse(event.at) < Date.parse(feed.scannedAt) - WINDOW_DAYS * 86400000) {
      throw new Error("Invalid event in snapshot.");
    }
    ids.add(event.id);
    const clean = { id: event.id, repo: event.repo, kind: event.kind, action: event.action, at: event.at };
    if (event.kind === "pull" || event.kind === "issue") {
      if (!Number.isSafeInteger(event.number) || event.number <= 0) throw new Error("Invalid event number.");
      clean.number = event.number;
    }
    if (event.kind === "push" && typeof event.sha === "string" && COMMIT_HASH.test(event.sha)) {
      clean.sha = event.sha;
    }
    const headline = safeHeadline(event.headline);
    if (headline && (event.kind === "pull" || event.kind === "issue" || clean.sha)) clean.headline = headline;
    // Snapshots saved before actors were recorded have none, so the field stays optional.
    const actor = eventActor(event.actor);
    if (actor) clean.actor = actor;
    return clean;
  });
  events.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
  const { scanned, attempted, limitedSources, sampledRepositories } = feed.coverage;
  const coverage = { scanned, attempted, limitedSources, sampledRepositories };
  if (feed.coverage.limitedSourceNames !== undefined) {
    coverage.limitedSourceNames = coverageNames(feed.coverage.limitedSourceNames, limitedSources,
      (name) => typeof name === "string" && safeHeadline(name) === name);
  }
  if (feed.coverage.sampledRepositoryNames !== undefined) {
    coverage.sampledRepositoryNames = coverageNames(feed.coverage.sampledRepositoryNames, sampledRepositories,
      (name) => typeof name === "string" && names.has(name.toLowerCase()));
  }
  const snapshot = { version: 1, scannedAt: feed.scannedAt, coverage, repositories, events };
  if (feed.volume !== undefined) {
    if (!Array.isArray(feed.volume) || feed.volume.length > repositories.length * 100) {
      throw new Error("Invalid event volume in snapshot.");
    }
    const slots = new Set();
    const totals = new Array(repositories.length).fill(0);
    for (const row of feed.volume) {
      if (!Array.isArray(row) || row.length !== 6 || !row.every(isCount)
        || row[0] >= repositories.length || row[1] >= VOLUME_DAYS * 4) {
        throw new Error("Invalid event volume bucket.");
      }
      const [repo, slot, ...counts] = row;
      const key = repo * VOLUME_DAYS * 4 + slot;
      const total = counts.reduce((sum, value) => sum + value, 0);
      totals[repo] += total;
      if (!total || totals[repo] > MAX_REPOSITORY_EVENTS || slots.has(key)) throw new Error("Invalid event volume bucket.");
      slots.add(key);
    }
    snapshot.volume = feed.volume;
  }
  return snapshot;
}

export function repositoryFilter(repositories, { category, query }) {
  const search = query.trim().toLowerCase();
  const exact = repositories.has(search);
  return (name) => (category === "all" || repositories.get(name)?.category === category)
    && (exact ? name === search : name.includes(search));
}

export function filterActivity(events, repositories, filters) {
  const includes = repositoryFilter(repositories, filters);
  return events.filter((event) => includes(event.repo.toLowerCase()) && (filters.type === "all" || event.kind === filters.type));
}

export function buildVolumeHistory(events, repositories, end) {
  const start = end - VOLUME_DAYS * DAY_MS;
  const buckets = new Map();
  const indexes = new Map(repositories.map(({ name }, index) => [name.toLowerCase(), index]));
  for (const event of events) {
    const at = Date.parse(event.at);
    if (at < start || at > end) continue;
    const repo = indexes.get(event.repo.toLowerCase());
    const slot = Math.min(VOLUME_DAYS * 4 - 1, Math.floor((at - start) / VOLUME_BUCKET_MS));
    const key = repo * VOLUME_DAYS * 4 + slot;
    const row = buckets.get(key) ?? [repo, slot, 0, 0, 0, 0];
    row[2 + VOLUME_KINDS.indexOf(event.kind)] += 1;
    buckets.set(key, row);
  }
  return [...buckets.entries()].sort(([a], [b]) => a - b).map(([, row]) => row);
}

export function eventVolume(feed, repositories, filters, days = 7) {
  const { bucketMs } = VOLUME_RANGES[days];
  const end = Date.parse(feed.scannedAt);
  const start = end - days * DAY_MS;
  const series = Array.from({ length: days * DAY_MS / bucketMs }, (_, index) => ({
    start: start + index * bucketMs, total: 0, kinds: { push: 0, pull: 0, issue: 0, release: 0 },
  }));
  const includes = repositoryFilter(repositories, filters);
  const firstSlot = (VOLUME_DAYS - days) * 4;
  const history = feed.volume ?? buildVolumeHistory(feed.events, feed.repositories, end);
  for (const [repo, slot, ...counts] of history) {
    if (slot < firstSlot || !includes(feed.repositories[repo].name.toLowerCase())) continue;
    const bucket = series[Math.floor((slot - firstSlot) * VOLUME_BUCKET_MS / bucketMs)];
    for (const [index, kind] of VOLUME_KINDS.entries()) {
      if (filters.type !== "all" && kind !== filters.type) continue;
      bucket.kinds[kind] += counts[index];
      bucket.total += counts[index];
    }
  }
  return series;
}

// Events per repository in the last days of the volume history, keyed by lower-case name.
// The volume history counts every collected event, including those left out of the event list.
export function repositoryEventCounts(feed, days = WINDOW_DAYS) {
  const firstSlot = (VOLUME_DAYS - days) * 4;
  const counts = new Map();
  for (const [repo, slot, ...kinds] of feed.volume ?? buildVolumeHistory(feed.events, feed.repositories, Date.parse(feed.scannedAt))) {
    if (slot < firstSlot) continue;
    const key = feed.repositories[repo].name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + kinds.reduce((sum, value) => sum + value, 0));
  }
  return counts;
}

// Each order compares these values from highest to lowest, then falls back to the repository name.
// Missing stars rank below zero stars, and missing dates rank last.
const pushed = (repo) => Date.parse(repo.pushedAt) || 0;
const stars = (repo) => repo.stars ?? -1;
const released = (repo) => Date.parse(repo.release?.publishedAt) || 0;
export const CATALOG_ORDERS = Object.freeze({
  recent: [pushed, stars],
  popular: [stars, pushed],
  active: [(repo, events) => events.get(repo.name.toLowerCase()) ?? 0, pushed, stars],
  release: [released, pushed, stars],
  name: [],
});

export function orderCatalog(repositories, order, events = new Map()) {
  const keys = CATALOG_ORDERS[Object.hasOwn(CATALOG_ORDERS, order) ? order : "recent"];
  return [...repositories].sort((a, b) => {
    for (const key of keys) {
      const difference = key(b, events) - key(a, events);
      if (difference) return difference;
    }
    return a.name.localeCompare(b.name, "en");
  });
}

export function activityAutoLoadLimit(compact) {
  return compact ? 0 : 2;
}

export function createAutoPagination(limit = 2) {
  let waves = 0;
  let filters;
  return {
    get available() { return waves < limit; },
    setLimit(next) { limit = next; },
    take() {
      if (waves >= limit) return false;
      waves += 1;
      return true;
    },
    setFilters(next) {
      if (next === filters) return false;
      filters = next;
      waves = 0;
      return true;
    },
  };
}

export function eventUrl(event) {
  const url = "https://github.com/" + event.repo;
  if (event.kind === "pull") return url + "/pull/" + event.number;
  if (event.kind === "issue") return url + "/issues/" + event.number;
  if (event.kind === "release") return url + "/releases";
  return event.sha ? url + "/commit/" + event.sha : url + "/activity";
}
