import { REPOSITORY_NAME, repositoryFilter } from "./feed-model.mjs?v=62631ac6f0b7";

export const HISTORY_DAY_MS = 86400000;
export const HISTORY_RANGES = Object.freeze({ 90: 3, 365: 14 });
export const HISTORY_DAYS = 365;
export const MAX_HISTORY_BYTES = 8 * 1024 * 1024;
const KINDS = ["push", "pull", "issue", "release"];
const MAX_HISTORY_ROWS = 180000;

export function parseHistoricalVolume(value) {
  if (value?.version !== 1 || !Number.isSafeInteger(value.start) || !Number.isSafeInteger(value.end)
    || value.start < 0 || value.end <= value.start || value.end - value.start > HISTORY_DAYS
    || !Array.isArray(value.repositories) || value.repositories.length > 1000
    || !value.repositories.every((name) => typeof name === "string" && REPOSITORY_NAME.test(name))
    || !Array.isArray(value.rows) || value.rows.length > MAX_HISTORY_ROWS) {
    throw new Error("Invalid Event Volume archive.");
  }
  const names = value.repositories.map((name) => name.toLowerCase());
  if (new Set(names).size !== names.length) throw new Error("Duplicate archive repository.");
  const keys = new Set();
  for (const row of value.rows) {
    if (!Array.isArray(row) || row.length !== 6
      || !row.every((count) => Number.isSafeInteger(count) && count >= 0)) {
      throw new Error("Invalid archive event row.");
    }
    const [repo, day, ...counts] = row;
    const key = repo * HISTORY_DAYS + day - value.start;
    if (repo >= names.length || day < value.start || day >= value.end || keys.has(key) || !counts.some(Boolean)) {
      throw new Error("Invalid archive event row.");
    }
    keys.add(key);
  }
  return { version: 1, start: value.start, end: value.end, repositories: value.repositories, rows: value.rows };
}

export function historicalVolume(archive, repositories, filters, days) {
  const bucketDays = HISTORY_RANGES[days];
  const start = archive.end - days;
  const matches = repositoryFilter(repositories, filters);
  const included = archive.repositories.map((name) => {
    const key = name.toLowerCase();
    return repositories.has(key) && matches(key);
  });
  const series = Array.from({ length: Math.ceil(days / bucketDays) }, (_, index) => {
    const day = start + index * bucketDays;
    const end = Math.min(day + bucketDays, archive.end);
    return {
      start: day * HISTORY_DAY_MS,
      end: end * HISTORY_DAY_MS,
      available: end > archive.start,
      total: 0,
      kinds: { push: 0, pull: 0, issue: 0, release: 0 },
    };
  });
  for (const [repo, day, ...counts] of archive.rows) {
    if (day < start || !included[repo]) continue;
    const bucket = series[Math.floor((day - start) / bucketDays)];
    for (const [index, kind] of KINDS.entries()) {
      if (filters.type !== "all" && kind !== filters.type) continue;
      bucket.kinds[kind] += counts[index];
      bucket.total += counts[index];
    }
  }
  return series;
}
