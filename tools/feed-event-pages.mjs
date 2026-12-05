import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { MAX_REPOSITORIES, REPOSITORY_NAME, SCAN_MINUTES, VOLUME_DAYS } from "../dev/feed-model.mjs";
import { ApiError } from "./feed-github.mjs";

const PAGE_SIZE = 100;
const WORKERS = 5;
const MAX_CACHE_BYTES = 48 * 1024 * 1024;
const CACHE_VERSION = 2;
const ETAG = /^(?:W\/)?"[\x21\x23-\x7e]{1,256}"$/;

export function scanIsDue(previous, now) {
  if (!previous?.volume || previous.coverage.attempted !== previous.repositories.length) return true;
  const age = now - Date.parse(previous.scannedAt);
  return age < 0 || age >= (SCAN_MINUTES - 1) * 60000;
}

export async function readEventPages(path) {
  if (!path) return new Map();
  try {
    if ((await stat(path)).size > MAX_CACHE_BYTES) throw new Error("Event cache is too large.");
    const { version, pages } = JSON.parse(await readFile(path, "utf8"));
    if (version !== CACHE_VERSION || !Array.isArray(pages) || pages.length > MAX_REPOSITORIES) throw new Error("Invalid event cache.");
    return new Map(pages.filter(([name, page]) =>
      REPOSITORY_NAME.test(name) && Number.isSafeInteger(page?.repoId) && ETAG.test(page.etag)
      && Array.isArray(page.events) && page.events.length <= PAGE_SIZE
      && page.events.every((event) => event && event.repo?.toLowerCase() === name)));
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("The public event-page cache could not be read.");
    return new Map();
  }
}

export async function saveEventPages(path, pages) {
  if (!path || !pages.size) return false;
  const output = JSON.stringify({ version: CACHE_VERSION, pages: [...pages] });
  if (Buffer.byteLength(output) > MAX_CACHE_BYTES) throw new Error("Event cache is too large.");
  await mkdir(dirname(path), { recursive: true });
  const temporary = path + ".tmp-" + process.pid;
  await writeFile(temporary, output, { flag: "wx", mode: 0o600 });
  await rename(temporary, path);
  return true;
}

export async function scanEventPages(repositories, previousPages, github, normalizeEvent, checkedAt) {
  const since = checkedAt - VOLUME_DAYS * 86400000;
  const pages = new Map();
  for (const repo of repositories) {
    const key = repo.name.toLowerCase();
    const saved = previousPages.get(key);
    if (saved?.repoId === repo.id) pages.set(key, saved);
  }
  const events = new Map();
  const sampledRepositoryNames = [];
  let cursor = 0;
  let scanned = 0;
  let revalidated = 0;
  let interrupted = false;

  async function worker() {
    while (!interrupted && cursor < repositories.length) {
      const repo = repositories[cursor++];
      const key = repo.name.toLowerCase();
      const cached = pages.get(key);
      const path = "/repos/" + repo.name + "/events?per_page=" + PAGE_SIZE;
      let page;
      try {
        let response;
        try {
          response = await github(path, undefined, cached?.etag);
        } catch (error) {
          if (!error.retryable || error.rateLimited) throw error;
          response = await github(path, undefined, cached?.etag);
        }
        if (response.unchanged) {
          page = cached;
          revalidated += 1;
        } else {
          if (!Array.isArray(response.data) || response.data.length > PAGE_SIZE) throw new Error("Invalid GitHub event page.");
          const sampledThrough = response.next && response.data.length
            ? Math.min(...response.data.map((item) => Date.parse(item?.created_at))) : null;
          page = {
            repoId: repo.id,
            etag: response.etag,
            events: response.data.map((item) => normalizeEvent(item, repo)).filter(Boolean),
            sampledThrough,
          };
          if (ETAG.test(page.etag)) pages.set(key, page);
          else pages.delete(key);
        }
        scanned += 1;
      } catch (error) {
        if (error.rateLimited) interrupted = true;
        if (error instanceof ApiError && [401, 403, 404, 410, 451].includes(error.status) && !error.rateLimited) {
          pages.delete(key);
        }
        continue;
      }
      // A page can contain events created after this scan started. Keep them for the next scan.
      for (const event of page.events) {
        const at = Date.parse(event.at);
        if (at >= since && at <= checkedAt) events.set(event.id, event);
      }
      if (page.sampledThrough >= since) sampledRepositoryNames.push(repo.name);
    }
  }

  await Promise.all(Array.from({ length: WORKERS }, worker));
  return { pages, events, sampledRepositoryNames, scanned, revalidated, interrupted };
}
