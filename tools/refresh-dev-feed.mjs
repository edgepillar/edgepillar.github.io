import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  COMMIT_HASH, L2_PROJECT_ACCOUNTS, MAX_EVENTS, MAX_REPOSITORIES, REPOSITORY_CATEGORIES, REPOSITORY_NAME, WINDOW_DAYS,
  parseFeed, parseRepositoryRelease, repositoryCategory, safeHeadline,
} from "../dev/feed-model.mjs";

const API = "https://api.github.com";
const LIVE_FEED = "https://edgepillar.com/dev/feed.json";
const ECOSYSTEM_ACCOUNTS = [...L2_PROJECT_ACCOUNTS, "zenon-network", "sol-znn", "ZenonOrg", "zenonhub-io", "hypercore-one", "zenon-tools", "Cano-Wallet", "zenon-red"];
const L2_PROJECT_OWNERS = new Set(L2_PROJECT_ACCOUNTS.map((login) => login.toLowerCase()));
const COMMUNITY_ACCOUNTS = ["edgepillar", "0x3639", "TminusZ", "digitalSloth"];
const COMMUNITY_PROJECTS = new Set([
  "zats", "metronom", "nomcast", "nomctl", "nom-webwallet", "bitcoin-payments-zenon",
  "syrius", "syrius-extension", "ferry-web", "orchestrator", "bridge",
]);
const SEARCHES = [
  "topic:zenon-network", "topic:zenon", '"Network of Momentum" in:description,readme',
  '"Zenon Network" in:description,readme', "go-zenon in:name", "znn in:name",
  "syrius in:name", "zenon in:name",
];
const SCAN_LIMIT = 450;
const MAX_API_BYTES = 8 * 1024 * 1024;
const checkedAt = Date.now();
const since = checkedAt - WINDOW_DAYS * 86400000;
const output = resolve(process.argv[2] || "dev/feed.json");
const headers = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "edgepillar-zenon-activity",
  ...(process.env.GH_TOKEN ? { Authorization: "Bearer " + process.env.GH_TOKEN } : {}),
};

class ApiError extends Error {
  constructor(status, rateLimited = false) {
    super("GitHub API returned HTTP " + status + ".");
    this.rateLimited = rateLimited;
  }
}

async function boundedJson(response, limit) {
  if (!response.body || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error("Response exceeds the feed reader limit.");
  }
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("Response exceeds the feed reader limit.");
      chunks.push(decoder.decode(value, { stream: true }));
    }
    return JSON.parse(chunks.join("") + decoder.decode());
  } finally {
    await reader.cancel();
  }
}

let rateLimited = false;
async function github(path, query) {
  if (rateLimited) throw new ApiError(429, true);
  const options = { headers, redirect: "error", signal: AbortSignal.timeout(12000) };
  if (query) {
    options.method = "POST";
    options.headers = { ...headers, "Content-Type": "application/json" };
    options.body = JSON.stringify({ query });
  }
  const response = await fetch(API + path, options);
  if (!response.ok) {
    rateLimited ||= response.status === 429 || Boolean(response.headers.get("retry-after"))
      || response.headers.get("x-ratelimit-remaining") === "0";
    await response.body?.cancel();
    throw new ApiError(response.status, rateLimited);
  }
  return { data: await boundedJson(response, MAX_API_BYTES), next: /rel="next"/.test(response.headers.get("link") || "") };
}

function hasMetadataMatch(item, fromCommunity) {
  const name = item.full_name.split("/")[1].toLowerCase();
  const description = item.description || "";
  const context = /\b(?:network of momentum|zenon network|zenon ecosystem|zenon alphanet|zenon\.network|go-zenon)\b/i;
  const knownName = /^(?:go[-_]zenon(?:[-_].*)?|zenon[-_](?:spv|btc|node|network|sdk|x402|light|developer|wallet|roadmap)[-_\w]*|znn[-_](?:sdk|wallet|controller|node|cli|types|ledger|swap|php|address|pow)[-_\w]*|awesome[-_]?zenon(?:network)?|zenonhub)$/i;
  return (Array.isArray(item.topics) && item.topics.includes("zenon-network"))
    || context.test(description) || context.test(item.homepage || "")
    || knownName.test(name) || (fromCommunity && COMMUNITY_PROJECTS.has(name));
}

async function loadCuration() {
  const data = JSON.parse(await readFile(new URL("./zenon-repository-curation.json", import.meta.url), "utf8"));
  if (!Array.isArray(data?.exclude) || !Array.isArray(data.include)
    || !data.categories || typeof data.categories !== "object" || Array.isArray(data.categories)) {
    throw new Error("Invalid repository curation file.");
  }

  function repositoryKey(name) {
    if (typeof name !== "string" || !REPOSITORY_NAME.test(name)) throw new Error("Invalid curated repository name.");
    return name.toLowerCase();
  }

  const excluded = new Set(data.exclude.map((entry) => repositoryKey(entry?.name)));
  const curatedKeys = new Set(data.include.map(repositoryKey));
  if (excluded.size !== data.exclude.length || curatedKeys.size !== data.include.length
    || [...curatedKeys].some((key) => excluded.has(key))) throw new Error("Duplicate or conflicting curated repositories.");

  const categoryOf = new Map();
  for (const [category, names] of Object.entries(data.categories)) {
    if (!Object.hasOwn(REPOSITORY_CATEGORIES, category) || !Array.isArray(names)) throw new Error("Invalid curated category.");
    for (const name of names) {
      const key = repositoryKey(name);
      if (excluded.has(key) || categoryOf.has(key)) throw new Error("Duplicate or excluded repository in curated categories.");
      categoryOf.set(key, category);
    }
  }
  return { excluded, curated: data.include, categoryOf };
}

async function addCuratedRepositories(curated, candidates, add) {
  const pending = [];
  for (const name of curated) {
    const candidate = candidates.get(name.toLowerCase());
    if (candidate) candidate.curated = true;
    else pending.push(name);
  }

  const batchSize = 40;
  const unavailable = [];
  const limitedSourceNames = [];
  console.log("Curated discovery: " + pending.length + " repository lookups in " + Math.ceil(pending.length / batchSize) + " GraphQL batches.");
  for (let start = 0; start < pending.length; start += batchSize) {
    const batch = pending.slice(start, start + batchSize);
    const fields = batch.map((name, index) => {
      const [owner, repository] = name.split("/").map((part) => JSON.stringify(part));
      return "r" + index + ":repository(owner:" + owner + ",name:" + repository + "){databaseId nameWithOwner visibility "
        + "isPrivate isFork isArchived isDisabled description homepageUrl primaryLanguage{name} stargazerCount "
        + "pushedAt updatedAt repositoryTopics(first:20){nodes{topic{name}}}}";
    });
    try {
      const { data } = await github("/graphql", "query{" + fields.join(" ") + "}");
      if (data?.errors?.some((error) => error.type === "RATE_LIMITED" || /rate limit/i.test(error.message))) {
        rateLimited = true;
        throw new ApiError(429, true);
      }
      if (!data?.data || typeof data.data !== "object") throw new Error("Invalid curated repository response.");
      for (const [index, name] of batch.entries()) {
        const repo = data.data["r" + index];
        if (repo?.visibility !== "PUBLIC" || repo.isPrivate || repo.isDisabled) {
          unavailable.push(name);
          continue;
        }
        add({
          id: repo.databaseId,
          full_name: repo.nameWithOwner,
          private: repo.isPrivate,
          disabled: repo.isDisabled,
          fork: repo.isFork,
          archived: repo.isArchived,
          description: repo.description,
          homepage: repo.homepageUrl,
          language: repo.primaryLanguage?.name ?? null,
          stargazers_count: repo.stargazerCount,
          pushed_at: repo.pushedAt,
          updated_at: repo.updatedAt,
          topics: repo.repositoryTopics?.nodes?.map((node) => node?.topic?.name),
        }, false, false, undefined, true);
      }
    } catch (error) {
      if (error.rateLimited) throw error;
      limitedSourceNames.push("Curated repository lookup batch " + (start / batchSize + 1));
    }
  }
  if (unavailable.length) console.warn("Unavailable curated repositories (" + unavailable.length + "): " + unavailable.join(", ") + ".");
  return limitedSourceNames;
}

async function discover({ excluded, curated, categoryOf }) {
  const candidates = new Map();
  const limitedSourceNames = [];
  function add(item, ecosystem, community, search, fromCuration = false) {
    if (item?.private !== false || item.disabled || typeof item.full_name !== "string"
      || !REPOSITORY_NAME.test(item.full_name) || !Number.isSafeInteger(item.id)) return;
    const key = item.full_name.toLowerCase();
    if (excluded.has(key)) return;
    const candidate = candidates.get(key) || { item, ecosystem: false, metadata: false, curated: false, searches: new Set() };
    candidate.ecosystem ||= ecosystem;
    candidate.metadata ||= hasMetadataMatch(item, community);
    candidate.curated ||= fromCuration;
    if (search) candidate.searches.add(search);
    candidates.set(key, candidate);
  }

  for (const login of [...ECOSYSTEM_ACCOUNTS, ...COMMUNITY_ACCOUNTS]) {
    const priority = L2_PROJECT_OWNERS.has(login.toLowerCase());
    const endpoint = priority ? "/orgs/" + login + "/repos?type=public" : "/users/" + login + "/repos?type=owner";
    const maxPages = priority ? 10 : 2;
    try {
      for (let page = 1; page <= maxPages; page += 1) {
        const { data, next } = await github(endpoint + "&sort=pushed&per_page=100&page=" + page);
        if (!Array.isArray(data)) throw new Error("Invalid GitHub repository list.");
        data.forEach((item) => add(item, ECOSYSTEM_ACCOUNTS.includes(login), COMMUNITY_ACCOUNTS.includes(login)));
        if (!next) break;
        if (page === maxPages) {
          if (priority) throw new Error("The L2 organization listing did not finish.");
          limitedSourceNames.push("GitHub account: " + login);
        }
      }
    } catch (error) {
      if (priority || error.rateLimited) throw error;
      limitedSourceNames.push("GitHub account: " + login);
      console.warn("An ecosystem account could not be fully scanned.");
    }
  }

  for (const search of SEARCHES) {
    try {
      let limited = false;
      for (let page = 1; page <= 4; page += 1) {
        const query = new URLSearchParams({ q: search + " is:public fork:true", per_page: 100, page });
        const { data, next } = await github("/search/repositories?" + query);
        if (!Array.isArray(data?.items)) throw new Error("Invalid GitHub search page.");
        data.items.forEach((item) => add(item, false, false, search));
        limited ||= data.incomplete_results === true || (page === 4 && next);
        if (!next) break;
      }
      if (limited) limitedSourceNames.push("GitHub search: " + search);
    } catch (error) {
      if (error.rateLimited) throw error;
      limitedSourceNames.push("GitHub search: " + search);
      console.warn("Repository search could not finish: " + search + ".");
    }
  }

  limitedSourceNames.push(...await addCuratedRepositories(curated, candidates, add));

  const repositories = [];
  for (const [key, { item, ecosystem, metadata, curated: listed, searches }] of candidates) {
    const matchesPhrases = searches.has(SEARCHES[2]) && searches.has(SEARCHES[3]);
    if (!(ecosystem || metadata || matchesPhrases || listed)) continue;
    const pushedAt = Date.parse(item.pushed_at);
    repositories.push({
      name: item.full_name,
      id: item.id,
      activeAt: Math.max(pushedAt || 0, Date.parse(item.updated_at) || 0),
      pushedAt: Number.isFinite(pushedAt) ? new Date(pushedAt).toISOString() : undefined,
      priority: L2_PROJECT_OWNERS.has(item.full_name.split("/")[0].toLowerCase()),
      source: ecosystem ? "ecosystem" : metadata ? "metadata" : listed ? "curated" : "search",
      category: categoryOf.get(key) ?? repositoryCategory(item.full_name, item.description),
      fork: item.fork === true,
      archived: item.archived === true,
      description: item.description,
      language: item.language,
      stars: item.stargazers_count,
    });
  }
  repositories.sort((a, b) => Number(b.priority) - Number(a.priority) || b.activeAt - a.activeAt || a.name.localeCompare(b.name, "en"));
  if (repositories.length < 20) throw new Error("Too few public repositories were discovered.");
  if (repositories.length > MAX_REPOSITORIES) limitedSourceNames.push("Repository index size limit");
  const indexed = repositories.slice(0, MAX_REPOSITORIES);
  const indexedKeys = new Set(indexed.map((repo) => repo.name.toLowerCase()));
  console.log("Reviewed repositories outside the index: " + [...categoryOf.keys()].filter((key) => !indexedKeys.has(key)).length + ".");
  return { repositories: indexed, limitedSourceNames };
}

function normalizeEvent(item, repo) {
  const at = Date.parse(item?.created_at);
  if (item?.public !== true || item.repo?.id !== repo.id || !/^\d{1,24}$/.test(item.id)
    || !Number.isFinite(at) || at < since || at > checkedAt) return;
  const event = { id: String(item.id), repo: repo.name, at: new Date(at).toISOString() };
  const payload = item.payload || {};
  if (item.type === "PushEvent" && /^refs\/heads\//.test(payload.ref)) {
    const sha = COMMIT_HASH.test(payload.head) && payload.head !== "0".repeat(40) ? payload.head : undefined;
    return { ...event, kind: "push", action: "pushed", sha };
  }
  if (item.type === "PullRequestEvent" && ["opened", "reopened", "closed"].includes(payload.action)) {
    const number = payload.number ?? payload.pull_request?.number;
    if (!Number.isSafeInteger(number) || number <= 0) return;
    const action = payload.action === "closed" && payload.pull_request?.merged === true ? "merged" : payload.action;
    return { ...event, kind: "pull", action, number, headline: safeHeadline(payload.pull_request?.title) };
  }
  if (item.type === "IssuesEvent" && ["opened", "reopened", "closed"].includes(payload.action)) {
    const number = payload.issue?.number;
    if (!Number.isSafeInteger(number) || number <= 0) return;
    return { ...event, kind: "issue", action: payload.action, number, headline: safeHeadline(payload.issue?.title) };
  }
  if (item.type === "ReleaseEvent" && ["published", "released"].includes(payload.action) && payload.release?.draft === false) {
    return { ...event, kind: "release", action: "published" };
  }
}

function headlineKey(event) {
  return [event.repo.toLowerCase(), event.kind, event.sha || event.number].join(":");
}

async function enrichHeadlines(events, saved) {
  const headlines = new Map();
  const savedEvents = new Map();
  for (const snapshot of saved) {
    for (const event of snapshot?.events ?? []) {
      if (!event.headline) continue;
      if (event.kind === "push" && event.sha) headlines.set(headlineKey(event), event.headline);
      else savedEvents.set(event.id, event);
    }
  }
  const candidates = events.filter((event) => event.kind === "pull" || event.kind === "issue" || event.sha);
  for (const event of candidates) {
    if (event.headline) headlines.set(headlineKey(event), event.headline);
  }
  const pending = new Map();
  for (const event of candidates) {
    const key = headlineKey(event);
    if (!headlines.has(key) && !pending.has(key)) pending.set(key, event);
  }
  const todo = [...pending.values()];
  const deadline = Date.now() + 65000;
  const batchSize = 32;
  for (let start = 0; start < todo.length && Date.now() < deadline && !rateLimited; start += batchSize) {
    const group = new Map();
    for (const [index, event] of todo.slice(start, start + batchSize).entries()) {
      if (!group.has(event.repo)) group.set(event.repo, []);
      group.get(event.repo).push({ field: "e" + index, event });
    }
    const repos = [...group].map(([repo, refs], index) => ({ repo, refs, field: "r" + index }));
    const selection = repos.map(({ repo, refs, field }) => {
      const [owner, name] = repo.split("/").map((part) => JSON.stringify(part));
      const objects = refs.map(({ field: key, event }) => {
        if (event.sha) return key + ":object(expression:" + JSON.stringify(event.sha) + "){... on Commit{oid messageHeadline}}";
        const type = event.kind === "pull" ? "pullRequest" : "issue";
        return key + ":" + type + "(number:" + event.number + "){number title}";
      });
      return field + ":repository(owner:" + owner + ",name:" + name + "){nameWithOwner visibility " + objects.join(" ") + "}";
    }).join(" ");
    try {
      const { data } = await github("/graphql", "query{" + selection + "}");
      if (!data?.data) break;
      for (const { repo, refs, field } of repos) {
        const result = data.data[field];
        if (result?.visibility !== "PUBLIC" || result.nameWithOwner?.toLowerCase() !== repo.toLowerCase()) continue;
        for (const { field: key, event } of refs) {
          const record = result[key];
          if (!record || (event.sha ? record.oid !== event.sha : record.number !== event.number)) continue;
          // A screened-out headline must not be retried through a different endpoint.
          headlines.set(headlineKey(event), safeHeadline(record.messageHeadline ?? record.title));
        }
      }
    } catch {
      break;
    }
  }

  // Preserve the scheduled REST budget if a public GraphQL object is unavailable.
  for (const event of todo.filter((item) => !headlines.has(headlineKey(item))).slice(0, 16)) {
    if (rateLimited || Date.now() >= deadline) break;
    const path = event.sha ? "/commits/" + event.sha
      : (event.kind === "pull" ? "/pulls/" : "/issues/") + event.number;
    try {
      const response = await fetch(API + "/repos/" + event.repo + path, {
        headers: { Accept: headers.Accept, "X-GitHub-Api-Version": headers["X-GitHub-Api-Version"] },
        redirect: "error",
        signal: AbortSignal.timeout(6000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 403 || response.status === 429) break;
        continue;
      }
      const data = await boundedJson(response, MAX_API_BYTES);
      if (event.sha ? data.sha !== event.sha : data.number !== event.number) continue;
      headlines.set(headlineKey(event), safeHeadline(event.sha ? data.commit?.message : data.title));
    } catch {
      // Keep the event and its GitHub link when no headline can be read.
    }
  }
  return events.map((event) => {
    const key = headlineKey(event);
    const earlier = savedEvents.get(event.id);
    const fallback = earlier && headlineKey(earlier) === key ? earlier.headline : undefined;
    return { ...event, headline: headlines.has(key) ? headlines.get(key) : fallback };
  });
}

async function loadLatestReleases(repositories, saved) {
  const [previous] = saved.filter(Boolean).sort((a, b) => b.scannedAt.localeCompare(a.scannedAt));
  const cached = new Map(previous?.repositories.map((repo) => [repo.name.toLowerCase(), repo.release]));
  const releases = new Map();
  for (const { name } of repositories) {
    const release = cached.get(name.toLowerCase());
    if (release) releases.set(name, release);
  }
  let checked = 0;
  const batchSize = 24;
  const deadline = Date.now() + 90000;
  for (let start = 0; start < repositories.length && Date.now() < deadline && !rateLimited; start += batchSize) {
    const batch = repositories.slice(start, start + batchSize);
    const fields = batch.map(({ name }, index) => {
      const [owner, repository] = name.split("/").map((part) => JSON.stringify(part));
      return "r" + index + ":repository(owner:" + owner + ",name:" + repository + "){nameWithOwner visibility "
        + "releases(first:8,orderBy:{field:CREATED_AT,direction:DESC}){nodes{tagName isDraft isPrerelease publishedAt}}}";
    });
    try {
      const { data } = await github("/graphql", "query{" + fields.join(" ") + "}");
      if (!data?.data) continue;
      for (const [index, { name }] of batch.entries()) {
        const result = data.data["r" + index];
        if (result === undefined) continue;
        if (result?.visibility !== "PUBLIC" || result.nameWithOwner?.toLowerCase() !== name.toLowerCase()) {
          releases.delete(name);
          continue;
        }
        if (!Array.isArray(result.releases?.nodes)) continue;
        checked += 1;
        releases.delete(name);
        const latest = result.releases.nodes
          .filter((entry) => entry?.isDraft === false && Number.isFinite(Date.parse(entry.publishedAt)))
          .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))[0];
        if (!latest) continue;
        const safe = parseRepositoryRelease({
          tag: latest.tagName,
          prerelease: latest.isPrerelease,
          publishedAt: new Date(latest.publishedAt).toISOString(),
        });
        if (safe) releases.set(name, safe);
      }
    } catch {
      // Keep the last known release for a batch whose lookup could not finish.
    }
  }
  console.log("Checked release metadata for " + checked + " of " + repositories.length + " indexed repositories.");
  return releases;
}

async function collect(saved, curation) {
  const { repositories, limitedSourceNames } = await discover(curation);
  const pending = repositories.slice(0, SCAN_LIMIT);
  const events = new Map();
  let cursor = 0;
  let scanned = 0;
  const sampledRepositoryNames = [];
  async function worker() {
    while (cursor < pending.length && !rateLimited) {
      const repo = pending[cursor++];
      try {
        const { data, next } = await github("/repos/" + repo.name + "/events?per_page=100");
        if (!Array.isArray(data)) throw new Error("Invalid GitHub event page.");
        for (const item of data) {
          const event = normalizeEvent(item, repo);
          if (event) events.set(event.id, event);
        }
        if (next && data.every((item) => Date.parse(item.created_at) >= since)) sampledRepositoryNames.push(repo.name);
        scanned += 1;
      } catch (error) {
        if (error.rateLimited) break;
      }
    }
  }
  await Promise.all(Array.from({ length: 5 }, worker));
  if (rateLimited || scanned < pending.length * 0.8) throw new Error("GitHub activity scan was interrupted.");
  const recent = [...events.values()]
    .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id)).slice(0, MAX_EVENTS);
  const headlines = await enrichHeadlines(recent, saved);
  const releases = await loadLatestReleases(repositories, saved);
  return parseFeed({
    version: 1,
    scannedAt: new Date(checkedAt).toISOString(),
    coverage: {
      attempted: pending.length,
      scanned,
      limitedSources: limitedSourceNames.length,
      sampledRepositories: sampledRepositoryNames.length,
      limitedSourceNames,
      sampledRepositoryNames: sampledRepositoryNames.sort((a, b) => a.localeCompare(b, "en")),
    },
    repositories: repositories.map(({ name, source, category, fork, archived, description, language, stars, pushedAt }) => ({
      name, source, category, fork, archived, description, language, stars, pushedAt, release: releases.get(name),
    }))
      .sort((a, b) => a.name.localeCompare(b.name, "en")),
    events: headlines,
  });
}

async function save(feed) {
  await mkdir(dirname(output), { recursive: true });
  const temporary = output + ".tmp-" + process.pid;
  await writeFile(temporary, JSON.stringify(feed) + "\n", { flag: "wx" });
  await rename(temporary, output);
}

async function main() {
  if (!process.env.GH_TOKEN) throw new Error("Set GH_TOKEN for the public GitHub scan.");
  const curation = await loadCuration();
  let previous;
  let staged;
  try {
    staged = parseFeed(JSON.parse(await readFile(output, "utf8")));
  } catch {
    // A local refresh can bootstrap an empty checkout.
  }
  if (process.env.GITHUB_ACTIONS === "true") {
    try {
      const response = await fetch(LIVE_FEED + "?previous=" + checkedAt, { redirect: "error", signal: AbortSignal.timeout(8000) });
      if (response.ok) previous = parseFeed(await boundedJson(response, 2 * 1024 * 1024));
      else await response.body?.cancel();
    } catch {
      // The staged seed remains available if no previous publication can be read.
    }
  }
  let feed;
  try {
    feed = await collect([staged, previous], curation);
  } catch (error) {
    if (process.env.GITHUB_ACTIONS !== "true") throw error;
    // The previously published index can predate the curation policy in this checkout.
    [feed] = [previous, staged].filter((snapshot) => snapshot?.repositories.every((repo) => {
      const key = repo.name.toLowerCase();
      return !curation.excluded.has(key) && (curation.categoryOf.get(key) ?? repo.category) === repo.category;
    })).sort((a, b) => b.scannedAt.localeCompare(a.scannedAt));
    if (!feed) throw error;
    console.warn("::warning::GitHub scan could not finish. Keeping the latest snapshot compatible with repository curation.");
  }
  await save(feed);
  console.log("Scanned " + feed.coverage.scanned + " of " + feed.repositories.length + " public repositories. Snapshot contains " + feed.events.length + " events.");
  console.log("Available public headlines: " + feed.events.filter((event) => event.headline).length + ".");
  console.log("Available release tags for indexed repositories: " + feed.repositories.filter((repo) => repo.release).length + ".");
}

main().catch((error) => {
  console.error(error instanceof ApiError ? error.message : "Zenon activity refresh failed. No snapshot was replaced.");
  process.exitCode = 1;
});
