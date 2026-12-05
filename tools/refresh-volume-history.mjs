import { readFile } from "node:fs/promises";
import { VOLUME_DAYS } from "../dev/feed-model.mjs";
import { HISTORY_DAY_MS, HISTORY_DAYS, HISTORY_KINDS, MAX_HISTORY_EVENTS, parseHistoricalVolume } from "../dev/volume-history.mjs";
import { boundedJson } from "./feed-github.mjs";

const LIVE_HISTORY = "https://edgepillar.com/dev/volume-history.json";

export async function readVolumeHistory(path, onActions) {
  const histories = [];
  try {
    histories.push(parseHistoricalVolume(JSON.parse(await readFile(path, "utf8"))));
  } catch {
    // The former third-party archive is not used to seed GitHub history.
  }
  if (onActions) {
    try {
      const response = await fetch(LIVE_HISTORY, { redirect: "error", signal: AbortSignal.timeout(8000) });
      if (response.ok) histories.push(parseHistoricalVolume(await boundedJson(response)));
      else await response.body?.cancel();
    } catch {
      // The staged GitHub sample remains available when Pages is unreachable.
    }
  }
  return histories;
}

export function retainVolumeHistory(feed, records, histories) {
  const through = Date.parse(feed.scannedAt);
  const from = through - HISTORY_DAYS * HISTORY_DAY_MS;
  const repositories = feed.repositories.map(({ name }) => name);
  const indexes = new Map(repositories.map((name, index) => [name.toLowerCase(), index]));
  const events = new Map();
  const windows = [];
  for (const history of histories) {
    windows.push(...history.windows);
    for (const [repo, id, at, kind] of history.rows) {
      const index = indexes.get(history.repositories[repo].toLowerCase());
      if (index !== undefined && at >= from && at <= through) events.set(id, [index, id, at, kind]);
    }
  }
  if (records) {
    windows.push([through - VOLUME_DAYS * HISTORY_DAY_MS, through]);
    for (const { repo, id, at, kind } of records) {
      events.set(id, [indexes.get(repo.toLowerCase()), id, Date.parse(at), HISTORY_KINDS.indexOf(kind)]);
    }
  }

  const sorted = [...events.values()].sort((a, b) => a[2] - b[2] || a[1].localeCompare(b[1], "en"));
  const discarded = sorted.length - MAX_HISTORY_EVENTS;
  // When the size cap is reached, keep whole timestamps and mark the discarded span as unavailable.
  const retainedFrom = discarded > 0 ? Math.max(from, sorted[discarded - 1][2] + 1) : from;
  const rows = sorted.filter((row) => row[2] >= retainedFrom);
  const retainedWindows = [];
  for (const [a, b] of windows.sort((first, second) => first[0] - second[0])) {
    const start = Math.max(a, retainedFrom);
    const end = Math.min(b, through);
    if (end < start) continue;
    const last = retainedWindows.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else retainedWindows.push([start, end]);
  }
  return parseHistoricalVolume({ version: 2, through, repositories, windows: retainedWindows, rows });
}
