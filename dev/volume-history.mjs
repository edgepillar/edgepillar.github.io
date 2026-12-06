import { EVENT_LABELS, MAX_REPOSITORIES, REPOSITORY_NAME, repositoryFilter } from "./feed-model.mjs?v=2d50accacd94";

export const HISTORY_DAY_MS = 86400000;
export const HISTORY_RANGES = Object.freeze({ 90: 3, 365: 14 });
export const HISTORY_DAYS = 365;
export const MAX_HISTORY_EVENTS = 150000;
export const HISTORY_KINDS = Object.keys(EVENT_LABELS);

export function parseHistoricalVolume(value) {
  if (value?.version !== 2 || !Number.isSafeInteger(value.through) || value.through < 0
    || !Array.isArray(value.repositories) || value.repositories.length > MAX_REPOSITORIES
    || !value.repositories.every((name) => typeof name === "string" && REPOSITORY_NAME.test(name))
    || !Array.isArray(value.windows) || !Array.isArray(value.rows) || value.rows.length > MAX_HISTORY_EVENTS) {
    throw new Error("Invalid GitHub activity history.");
  }
  const { through, repositories, windows, rows } = value;
  if (new Set(repositories.map((name) => name.toLowerCase())).size !== repositories.length) {
    throw new Error("Duplicate history repository.");
  }
  const earliest = through - HISTORY_DAYS * HISTORY_DAY_MS;
  let previousEnd = earliest - 1;
  for (const window of windows) {
    if (!Array.isArray(window) || window.length !== 2 || !window.every(Number.isSafeInteger)
      || window[0] <= previousEnd || window[1] < window[0] || window[1] > through) {
      throw new Error("Invalid GitHub history window.");
    }
    previousEnd = window[1];
  }
  const ids = new Set();
  let windowIndex = 0;
  let previousAt = earliest;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 4) throw new Error("Invalid GitHub history event.");
    const [repo, id, at, kind] = row;
    if (!Number.isSafeInteger(repo) || repo < 0 || repo >= repositories.length
      || typeof id !== "string" || !/^\d{1,24}$/.test(id) || ids.has(id)
      || !Number.isSafeInteger(at) || at < previousAt || !Number.isSafeInteger(kind) || kind < 0 || kind >= HISTORY_KINDS.length) {
      throw new Error("Invalid GitHub history event.");
    }
    while (windowIndex < windows.length && windows[windowIndex][1] < at) windowIndex += 1;
    if (!windows[windowIndex] || windows[windowIndex][0] > at) throw new Error("Event outside GitHub history coverage.");
    ids.add(id);
    previousAt = at;
  }
  return { version: 2, through, repositories, windows, rows };
}

export function historicalVolume(history, repositories, filters, days, end) {
  const bucketMs = HISTORY_RANGES[days] * HISTORY_DAY_MS;
  const start = end - days * HISTORY_DAY_MS;
  const matches = repositoryFilter(repositories, filters);
  const included = history.repositories.map((name) => {
    const key = name.toLowerCase();
    return repositories.has(key) && matches(key);
  });
  const series = Array.from({ length: Math.ceil((end - start) / bucketMs) }, (_, index) => {
    const from = start + index * bucketMs;
    const to = Math.min(from + bucketMs, end);
    const sampledMs = history.windows.reduce((sum, [since, until]) => sum + Math.max(0, Math.min(until, to) - Math.max(since, from)), 0);
    return { start: from, end: to, sampledMs, total: 0, kinds: { push: 0, pull: 0, issue: 0, release: 0 } };
  });
  for (const [repo, , at, kindIndex] of history.rows) {
    const kind = HISTORY_KINDS[kindIndex];
    if (at < start || at > end || !included[repo] || (filters.type !== "all" && filters.type !== kind)) continue;
    const bucket = series[Math.min(series.length - 1, Math.floor((at - start) / bucketMs))];
    bucket.kinds[kind] += 1;
    bucket.total += 1;
  }
  return series;
}
