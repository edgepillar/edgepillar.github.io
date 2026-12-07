import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  COMMIT_HASH, MAX_EVENTS, WINDOW_DAYS, VOLUME_DAYS, buildVolumeHistory, eventActor, parseFeed, parseRepositoryRelease, safeHeadline,
} from "../dev/feed-model.mjs";
import { ApiError, boundedJson, createGitHubClient } from "./feed-github.mjs";
import { readEventPages, saveEventPages, scanEventPages, scanIsDue } from "./feed-event-pages.mjs";
import { readVolumeHistory, retainVolumeHistory } from "./refresh-volume-history.mjs";
import { discover, loadCuration } from "./repository-discovery.mjs";

const LIVE_FEED = "https://edgepillar.com/dev/feed.json";
const output = resolve(process.argv[2] || "dev/feed.json");
const historyOutput = process.argv[3] ? resolve(process.argv[3]) : undefined;
const cachePath = process.env.ZENON_EVENT_CACHE;

function normalizeEvent(item, repo, since) {
  const at = Date.parse(item?.created_at);
  if (item?.public !== true || item.repo?.id !== repo.id || !/^\d{1,24}$/.test(item.id)
    || !Number.isFinite(at) || at < since) return;
  const event = { id: String(item.id), repo: repo.name, at: new Date(at).toISOString() };
  // The account that triggered the event. Commit author names and emails in the payload are not read.
  const actor = eventActor(item.actor?.login);
  if (actor) event.actor = actor;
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

async function enrichHeadlines(events, saved, { github, throttled }) {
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
  for (let start = 0; start < todo.length && Date.now() < deadline && !throttled(); start += batchSize) {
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
    if (throttled() || Date.now() >= deadline) break;
    const path = event.sha ? "/commits/" + event.sha
      : (event.kind === "pull" ? "/pulls/" : "/issues/") + event.number;
    try {
      const { data } = await github("/repos/" + event.repo + path);
      if (event.sha ? data.sha !== event.sha : data.number !== event.number) continue;
      headlines.set(headlineKey(event), safeHeadline(event.sha ? data.commit?.message : data.title));
    } catch (error) {
      // Keep the event and its GitHub link when no headline can be read.
      if (error.rateLimited) break;
    }
  }
  return events.map((event) => {
    const key = headlineKey(event);
    const earlier = savedEvents.get(event.id);
    const fallback = earlier && headlineKey(earlier) === key ? earlier.headline : undefined;
    return { ...event, headline: headlines.has(key) ? headlines.get(key) : fallback };
  });
}

async function loadLatestReleases(repositories, saved, { github, throttled }) {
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
  for (let start = 0; start < repositories.length && Date.now() < deadline && !throttled(); start += batchSize) {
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
    } catch (error) {
      // Keep the last known release for a batch whose lookup could not finish.
      if (error.rateLimited) break;
    }
  }
  console.log("Checked release metadata for " + checked + " of " + repositories.length + " indexed repositories.");
  return releases;
}

async function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, name + "=" + value + "\n");
}

async function collect(saved, curation, checkedAt) {
  const client = await createGitHubClient(process.env.GH_TOKEN);
  const { repositories, limitedSourceNames } = await discover(curation, client.github);
  const cached = await readEventPages(cachePath);
  const since = checkedAt - VOLUME_DAYS * 86400000;
  const { pages, events, sampledRepositoryNames, scanned, revalidated, extraPages, refreshed, interrupted } = await scanEventPages(
    repositories, cached, client.github, (item, repo) => normalizeEvent(item, repo, since), checkedAt,
  );
  if (await saveEventPages(cachePath, pages)) await setOutput("cache_updated", "true");
  console.log("Event coverage: " + scanned + "/" + repositories.length + ", including " + revalidated + " ETag revalidations, "
    + extraPages + " older event pages for busy repositories and " + refreshed + " cache entries without a page count read again in full.");
  console.log("REST core budget used or reserved: " + client.coreSpent() + "; available: " + client.coreRemaining() + ".");
  if (interrupted || scanned < Math.ceil(repositories.length * 0.98)) {
    throw new Error("GitHub activity scan was interrupted.");
  }
  const records = [...events.values()];
  const recent = records.filter(({ at }) => Date.parse(at) >= checkedAt - WINDOW_DAYS * 86400000)
    .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id)).slice(0, MAX_EVENTS);
  const headlines = await enrichHeadlines(recent, saved, client);
  const releases = await loadLatestReleases(repositories, saved, client);
  const index = repositories.map(({ name, source, category, fork, archived, description, language, stars, pushedAt }) => ({
    name, source, category, fork, archived, description, language, stars, pushedAt, release: releases.get(name),
  })).sort((a, b) => a.name.localeCompare(b.name, "en"));
  const feed = parseFeed({
    version: 1,
    scannedAt: new Date(checkedAt).toISOString(),
    coverage: {
      attempted: repositories.length,
      scanned,
      limitedSources: limitedSourceNames.length,
      sampledRepositories: sampledRepositoryNames.length,
      limitedSourceNames,
      sampledRepositoryNames: sampledRepositoryNames.sort((a, b) => a.localeCompare(b, "en")),
    },
    repositories: index,
    events: headlines,
    volume: buildVolumeHistory(records, index, checkedAt),
  });
  return { feed, records };
}

async function save(path, snapshot) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = path + ".tmp-" + process.pid;
  await writeFile(temporary, JSON.stringify(snapshot) + "\n", { flag: "wx" });
  await rename(temporary, path);
}

async function main() {
  if (!process.env.GH_TOKEN) throw new Error("Set GH_TOKEN for the public GitHub scan.");
  const checkedAt = Date.now();
  const onActions = process.env.GITHUB_ACTIONS === "true";
  const scheduled = process.env.GITHUB_EVENT_NAME === "schedule";
  const curation = await loadCuration();
  let previous;
  let staged;
  try {
    staged = parseFeed(JSON.parse(await readFile(output, "utf8")));
  } catch {
    // A local refresh can bootstrap an empty checkout.
  }
  if (onActions) {
    try {
      const response = await fetch(LIVE_FEED + "?previous=" + checkedAt, { redirect: "error", signal: AbortSignal.timeout(8000) });
      if (response.ok) previous = parseFeed(await boundedJson(response));
      else await response.body?.cancel();
    } catch {
      // The staged seed remains available if no previous publication can be read.
    }
  }
  const [fallback] = [previous, staged].filter((snapshot) => snapshot?.repositories.every((repo) => {
    const key = repo.name.toLowerCase();
    return !curation.excluded.has(key) && (curation.categoryOf.get(key) ?? repo.category) === repo.category;
  })).sort((a, b) => b.scannedAt.localeCompare(a.scannedAt));
  let feed = fallback;
  let records;
  if (!onActions || previous !== fallback || scanIsDue(previous, checkedAt)
    || process.env.GITHUB_EVENT_NAME === "workflow_dispatch") {
    try {
      ({ feed, records } = await collect([staged, previous], curation, checkedAt));
    } catch (error) {
      if (!onActions || !fallback) throw error;
      // Name the cause so a rejected snapshot is not mistaken for a GitHub outage. Only short messages without paths are shown.
      const reason = error instanceof Error && /^[\w ,.:'-]{1,120}$/.test(error.message) ? error.message : "unexpected error";
      console.warn("::warning::GitHub scan could not finish (" + reason + "). Keeping the latest snapshot compatible with repository curation.");
      if (scheduled) return;
    }
  } else {
    console.log("The published feed is still within its refresh interval.");
    if (scheduled) return;
  }
  if (historyOutput) {
    const histories = await readVolumeHistory(historyOutput, onActions);
    const history = retainVolumeHistory(feed, records, histories);
    await save(historyOutput, history);
  }
  await save(output, feed);
  await setOutput("publish", "true");
  console.log("Scanned " + feed.coverage.scanned + " of " + feed.repositories.length + " public repositories. Snapshot contains " + feed.events.length + " events.");
  console.log("Available public headlines: " + feed.events.filter((event) => event.headline).length + ".");
  console.log("Available release tags for indexed repositories: " + feed.repositories.filter((repo) => repo.release).length + ".");
}

await main().catch((error) => {
  console.error(error instanceof ApiError ? error.message : "Zenon activity refresh failed. No snapshot was replaced.");
  process.exitCode = 1;
});
