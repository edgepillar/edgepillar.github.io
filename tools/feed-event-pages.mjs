import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { MAX_REPOSITORIES, MAX_REPOSITORY_EVENTS, REPOSITORY_NAME, SCAN_MINUTES, VOLUME_DAYS } from "../dev/feed-model.mjs";
import { ApiError } from "./feed-github.mjs";

const PAGE_SIZE = 100;
export const MAX_EVENT_PAGES = MAX_REPOSITORY_EVENTS / PAGE_SIZE;
const WORKERS = 5;
const MAX_CACHE_BYTES = 48 * 1024 * 1024;
// Version 3 records the account that triggered each event, so older cached pages are read again once.
const CACHE_VERSION = 3;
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
      && Array.isArray(page.events) && page.events.length <= PAGE_SIZE * MAX_EVENT_PAGES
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

function oldestEvent(items) {
  return items.length ? Math.min(...items.map((item) => Date.parse(item?.created_at))) : null;
}

function eventItems(response) {
  if (!Array.isArray(response.data) || response.data.length > PAGE_SIZE) throw new Error("Invalid GitHub event page.");
  return response.data;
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
  let extraPages = 0;
  let refreshed = 0;
  let interrupted = false;

  async function request(path, etag) {
    try {
      return await github(path, undefined, etag);
    } catch (error) {
      if (!error.retryable || error.rateLimited) throw error;
      return github(path, undefined, etag);
    }
  }

  async function worker() {
    while (!interrupted && cursor < repositories.length) {
      const repo = repositories[cursor++];
      const key = repo.name.toLowerCase();
      const cached = pages.get(key);
      const path = "/repos/" + repo.name + "/events?per_page=" + PAGE_SIZE;
      // Entries saved before page counts were recorded may hold only the first page. One that stops inside the
      // volume window is read again in full once, instead of being revalidated until the repository changes.
      const outdated = cached && !Number.isSafeInteger(cached.pageCount) && cached.sampledThrough >= since;
      let page;
      try {
        const response = await request(path, outdated ? undefined : cached?.etag);
        if (outdated) refreshed += 1;
        if (response.unchanged) {
          // An unchanged first page means no newer events, so the saved older pages still apply.
          page = cached;
          revalidated += 1;
        } else {
          const items = [...eventItems(response)];
          let last = { next: response.next, items };
          let pageCount = 1;
          let complete = true;
          // Busy repositories fill the first page before the volume window starts, so older pages are read too.
          for (let number = 2; last.next && number <= MAX_EVENT_PAGES && oldestEvent(last.items) >= since; number += 1) {
            try {
              const older = await request(path + "&page=" + number);
              last = { next: older.next, items: eventItems(older) };
              items.push(...last.items);
              pageCount += 1;
              extraPages += 1;
            } catch (error) {
              if (error.rateLimited) interrupted = true;
              complete = false;
              break;
            }
          }
          // The window is only partly covered if GitHub had more events, or if its 300-event limit was reached.
          const truncated = last.next || (items.length >= PAGE_SIZE * MAX_EVENT_PAGES);
          page = {
            repoId: repo.id,
            // Without its ETag, a page whose older pages could not be read is fetched again next time.
            etag: complete ? response.etag : null,
            events: items.map((item) => normalizeEvent(item, repo)).filter(Boolean),
            sampledThrough: truncated ? oldestEvent(items) : null,
            pageCount,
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
  return { pages, events, sampledRepositoryNames, scanned, revalidated, extraPages, refreshed, interrupted };
}
