import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseFeed } from "../dev/feed-model.mjs";
import { HISTORY_DAY_MS, HISTORY_DAYS, MAX_HISTORY_BYTES, parseHistoricalVolume } from "../dev/volume-history.mjs";
import { boundedJson } from "./feed-github.mjs";

const archiveUrl = "https://play.clickhouse.com/";
const liveArchive = "https://edgepillar.com/dev/volume-history.json";
const feedPath = resolve(process.argv[2] || "dev/feed.json");
const output = resolve(process.argv[3] || "dev/volume-history.json");

async function query(statement) {
  const url = new URL(archiveUrl);
  url.searchParams.set("user", "play");
  url.searchParams.set("query", statement + " FORMAT JSONCompact");
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(22000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("GH Archive query failed with HTTP " + response.status + ".");
  }
  const result = await boundedJson(response, MAX_HISTORY_BYTES);
  if (!Array.isArray(result.data) || result.rows !== result.data.length) throw new Error("Incomplete GH Archive response.");
  return result.data;
}

async function previousHistory() {
  let previous;
  try {
    previous = parseHistoricalVolume(JSON.parse(await readFile(output, "utf8")));
  } catch {
    // A local run can initialize the archive.
  }
  if (process.env.GITHUB_ACTIONS === "true") {
    try {
      const response = await fetch(liveArchive + "?check=" + Date.now(), {
        redirect: "error", signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) await response.body?.cancel();
      else {
        const published = parseHistoricalVolume(await boundedJson(response, MAX_HISTORY_BYTES));
        if (!previous || published.end > previous.end) previous = published;
      }
    } catch {
      // The staged archive remains available when the site is unreachable.
    }
  }
  return previous;
}

async function saveHistory(history) {
  const content = JSON.stringify(parseHistoricalVolume(history)) + "\n";
  if (Buffer.byteLength(content) > MAX_HISTORY_BYTES) throw new Error("GH Archive exceeded the size limit.");
  await writeFile(output, content);
}

async function main() {
  const feed = parseFeed(JSON.parse(await readFile(feedPath, "utf8")));
  const repos = feed.repositories.map(({ name }) => name);
  const repoIndexes = new Map(repos.map((name, index) => [name, index]));
  const previous = await previousHistory();
  const today = Math.floor(Date.parse(feed.scannedAt) / HISTORY_DAY_MS);
  // Allow two UTC days for GH Archive to ingest the end of the requested period.
  const end = today - 2;
  const start = end - HISTORY_DAYS;
  if (previous) {
    const retained = previous.repositories.filter((name) => repoIndexes.has(name));
    const retainedIndexes = new Map(retained.map((name, index) => [name, index]));
    const retainedRows = [];
    for (const [id, day, ...counts] of previous.rows) {
      const retainedIndex = retainedIndexes.get(previous.repositories[id]);
      if (retainedIndex !== undefined) retainedRows.push([retainedIndex, day, ...counts]);
    }
    // Stage the freshest compatible copy before fetching new archive rows.
    await saveHistory({ ...previous, repositories: retained, rows: retainedRows });
    if (previous.end >= end && retained.length === repos.length) return;
  }

  const first = new Map(repos.map((name) => [name, start]));
  if (previous) {
    for (const name of previous.repositories) {
      if (repoIndexes.has(name)) first.set(name, Math.min(end, Math.max(start, previous.end - 2)));
    }
  }
  const rows = [];
  if (previous) {
    for (const [id, day, ...counts] of previous.rows) {
      const name = previous.repositories[id];
      if (first.has(name) && day >= start && day < first.get(name)) rows.push([repoIndexes.get(name), day, ...counts]);
    }
  }

  const byStart = new Map();
  for (const [repo, day] of first) {
    if (!byStart.has(day)) byStart.set(day, []);
    byStart.get(day).push(repo);
  }
  for (const [since, group] of byStart) {
    for (let index = 0; index < group.length; index += 100) {
      const names = group.slice(index, index + 100).map((name) => "'" + name + "'").join(", ");
      const result = await query(`
        SELECT repo_name, toUInt32(toUnixTimestamp(toStartOfDay(created_at, 'UTC')) / 86400) AS day,
          countIf(event_type = 'PushEvent' AND startsWith(ref, 'refs/heads/')) AS pushes,
          countIf(event_type = 'PullRequestEvent' AND action IN ('opened', 'reopened', 'closed', 'merged')) AS pulls,
          countIf(event_type = 'IssuesEvent' AND action IN ('opened', 'reopened', 'closed')) AS issues,
          countIf(event_type = 'ReleaseEvent' AND action = 'published') AS releases
        FROM default.github_events
        WHERE repo_name IN (${names})
          AND event_type IN ('PushEvent', 'PullRequestEvent', 'IssuesEvent', 'ReleaseEvent')
          AND created_at >= toDateTime(${since * 86400}, 'UTC')
          AND created_at < toDateTime(${end * 86400}, 'UTC')
        GROUP BY repo_name, day
        HAVING pushes + pulls + issues + releases > 0`);
      for (const [repo, day, ...counts] of result) {
        rows.push([repoIndexes.get(repo), Number(day), ...counts.map(Number)]);
      }
    }
  }
  rows.sort(([repoA, dayA], [repoB, dayB]) => repoA - repoB || dayA - dayB);
  await saveHistory({ version: 1, start, end, repositories: repos, rows });
  console.log("Saved " + rows.length + " public repository-day totals from GH Archive.");
}

await main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
