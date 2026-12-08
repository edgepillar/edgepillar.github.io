import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  activityAutoLoadLimit, buildVolumeHistory, createAutoPagination, eventActor, eventUrl, eventVolume, filterActivity, orderCatalog, parseFeed,
  repositoryEventCounts, safeHeadline,
} from "../dev/feed-model.mjs";
import { historicalVolume, HISTORY_DAY_MS, parseHistoricalVolume } from "../dev/volume-history.mjs";
import { retainVolumeHistory } from "../tools/refresh-volume-history.mjs";

const at = "2026-12-05T18:00:00.000Z";
const scope = "owner/wallet";
const file = (path) => readFileSync(new URL("../" + path, import.meta.url));

function snapshot() {
  return {
    version: 1,
    scannedAt: at,
    coverage: { scanned: 1, attempted: 1, limitedSources: 1, sampledRepositories: 1 },
    repositories: [{ name: scope, source: "ecosystem", category: "wallets", fork: false, archived: false }],
    events: [{ id: "42", repo: scope, at, kind: "pull", action: "opened", number: 7, headline: "Fix fee display — 🚀" }],
  };
}

test("headlines retain Unicode and strip control characters before redaction", () => {
  assert.equal(safeHeadline("  Today’s release — Zürich, \u0130stanbul 🚀\tfix\u202e!\nFollow-up"),
    "Today’s release — Zürich, \u0130stanbul 🚀 fix!");
  assert.equal(safeHeadline("Use api-\u200bkey: demo-value"), undefined);
  assert.equal(safeHeadline("Use api-\uFEFFkey: demo-value"), undefined);
  assert.equal(safeHeadline("Use api–key: demo-value"), undefined);
  assert.equal(safeHeadline("Contact sample＠example.test"), undefined);
  assert.equal(safeHeadline("Review /tmp/private/file"), undefined);
  assert.equal(safeHeadline("Contact sample@example.test"), undefined);
  assert.equal(safeHeadline("See https://example.test"), undefined);
  assert.equal(safeHeadline("x".repeat(176) + "🚀 extra"), "x".repeat(176) + "...");
  assert.equal(safeHeadline("é".repeat(180)), "é".repeat(180));
  assert.equal(safeHeadline("é".repeat(190) + " @account"), undefined);
});

test("the current seed and a legacy snapshot remain valid", () => {
  assert.ok(parseFeed(JSON.parse(file("dev/feed.json"))).repositories.length > 0);
  const legacy = snapshot();
  assert.deepEqual(parseFeed(legacy).coverage, legacy.coverage);
  assert.equal(parseFeed(legacy).events[0].headline, legacy.events[0].headline);
  assert.equal(eventUrl(parseFeed(legacy).events[0]), "https://github.com/owner/wallet/pull/7");
  assert.equal(Object.hasOwn(parseFeed(legacy).events[0], "actor"), false);
});

test("events keep only a valid GitHub login for the account that triggered them", () => {
  assert.equal(eventActor("Zenon-Dev42"), "Zenon-Dev42");
  assert.equal(eventActor("dependabot[bot]"), "dependabot[bot]");
  assert.equal(eventActor("a".repeat(39)), "a".repeat(39));
  for (const value of ["a".repeat(40), "-leading", "Name Surname", "someone@example.test", "bot]", "", null, { login: "x" }]) {
    assert.equal(eventActor(value), undefined, String(value));
  }
  const input = snapshot();
  input.events[0].actor = "Zenon-Dev42";
  input.events.push({ id: "43", repo: scope, at, kind: "push", action: "pushed", actor: "someone@example.test" });
  const actors = new Map(parseFeed(input).events.map((event) => [event.id, event]));
  assert.equal(actors.get("42").actor, "Zenon-Dev42");
  // An invalid login is dropped, while the event itself remains.
  assert.equal(Object.hasOwn(actors.get("43"), "actor"), false);
});

test("the dashboard accepts 1,500 activity entries", () => {
  const input = snapshot();
  const [entry] = input.events;
  input.events = Array.from({ length: 1500 }, (_, index) => ({ ...entry, id: String(index + 1) }));
  assert.equal(parseFeed(input).events.length, 1500);
  input.events.push({ ...entry, id: "1501" });
  assert.throws(() => parseFeed(input), /Invalid activity snapshot/);
});

test("coverage names are optional and constrained to valid names and reported counts", () => {
  const input = snapshot();
  input.coverage.limitedSourceNames = ["GitHub search: topic:zenon"];
  input.coverage.sampledRepositoryNames = [scope];
  assert.deepEqual(parseFeed(input).coverage, input.coverage);
  input.coverage.sampledRepositoryNames = ["other/repository"];
  assert.throws(() => parseFeed(input), /Invalid coverage details/);
  input.coverage.sampledRepositoryNames = [];
  input.coverage.limitedSourceNames = ["private@example.test"];
  assert.throws(() => parseFeed(input), /Invalid coverage details/);
  input.coverage.limitedSourceNames = ["GitHub source A", "GitHub source B"];
  assert.throws(() => parseFeed(input), /Invalid coverage details/);
});

test("malformed repository paths and event fields are rejected", () => {
  const input = snapshot();
  input.events[0].kind = ["pull"];
  assert.throws(() => parseFeed(input), /Invalid event/);
  input.repositories[0].name = "owner/wallet\n";
  assert.throws(() => parseFeed(input), /Invalid repository/);
});

test("volume counts keep the activity filters and support 7, 14, and 30 days", () => {
  const repositories = new Map([[scope, { category: "wallets" }], ["owner/wallet-cli", { category: "wallets" }], ["owner/node", { category: "core" }]]);
  const records = [
    { repo: scope, at, kind: "release" },
    { repo: scope, at: "2026-12-05T12:00:00.000Z", kind: "release" },
    { repo: scope, at: "2026-11-28T18:00:00.000Z", kind: "release" },
    { repo: scope, at: "2026-11-28T17:59:59.999Z", kind: "release" },
    { repo: scope, at: "2026-11-06T18:00:00.000Z", kind: "release" },
    { repo: scope, at: "2026-11-05T17:59:59.999Z", kind: "release" },
    { repo: scope, at, kind: "push" },
    { repo: "owner/wallet-cli", at, kind: "release" },
    { repo: "owner/node", at, kind: "release" },
  ];
  const controls = { category: "wallets", type: "release", query: "  OWNER/Wallet " };
  const matches = filterActivity(records, repositories, controls);
  assert.equal(matches.length, 6);
  const index = [...repositories.keys()].map((name) => ({ name }));
  const history = buildVolumeHistory(records, index, Date.parse(at));
  const feed = { scannedAt: at, events: [], repositories: index, volume: history };
  const volumes = eventVolume(feed, repositories, controls);
  assert.equal(volumes.length, 28);
  assert.equal(volumes[0].total, 1);
  assert.deepEqual(volumes.at(-1).kinds, { push: 0, pull: 0, issue: 0, release: 2 });
  const total = (series) => series.reduce((sum, entry) => sum + entry.total, 0);
  const twoWeeks = eventVolume(feed, repositories, controls, 14);
  const month = eventVolume(feed, repositories, controls, 30);
  assert.equal(twoWeeks.length, 14);
  assert.equal(month.length, 30);
  assert.equal(total(volumes), 3);
  assert.equal(total(twoWeeks), 4);
  assert.equal(total(month), 5);
  assert.equal(total(eventVolume(feed, repositories, { ...controls, query: "missing" })), 0);
  assert.deepEqual(eventVolume({ ...feed, volume: undefined, events: records }, repositories, controls), volumes);
});

test("the repository index orders by push, stars, recent events, releases, or name", () => {
  const index = [
    { name: "owner/quiet", pushedAt: "2026-12-04T00:00:00.000Z" },
    { name: "Owner/Busy", stars: 2, pushedAt: "2026-11-01T00:00:00.000Z" },
    { name: "owner/starred", stars: 9, pushedAt: "2026-11-01T00:00:00.000Z", release: { tag: "v1", publishedAt: "2026-10-01T00:00:00.000Z", prerelease: false } },
    { name: "owner/shipped", stars: 0, release: { tag: "v2", publishedAt: "2026-11-20T00:00:00.000Z", prerelease: true } },
  ];
  const records = [
    { repo: "Owner/Busy", at, kind: "push" },
    { repo: "Owner/Busy", at: "2026-11-22T00:00:00.000Z", kind: "issue" },
    // Older than 14 days: counted in the 30-day volume, not in the index order.
    { repo: "owner/quiet", at: "2026-11-20T00:00:00.000Z", kind: "push" },
    { repo: "owner/quiet", at: "2026-11-20T00:00:00.000Z", kind: "push" },
    { repo: "owner/quiet", at: "2026-11-20T00:00:00.000Z", kind: "push" },
    { repo: "owner/starred", at, kind: "release" },
  ];
  const feed = { scannedAt: at, repositories: index, events: [], volume: buildVolumeHistory(records, index, Date.parse(at)) };
  const events = repositoryEventCounts(feed);
  assert.deepEqual([...events].sort(), [["owner/busy", 2], ["owner/starred", 1]]);
  assert.equal(repositoryEventCounts(feed, 30).get("owner/quiet"), 3);
  assert.deepEqual(repositoryEventCounts({ ...feed, volume: undefined, events: records }), events);

  const names = (order) => orderCatalog(index, order, events).map(({ name }) => name);
  assert.deepEqual(names("recent"), ["owner/quiet", "owner/starred", "Owner/Busy", "owner/shipped"]);
  // Missing stars rank below zero stars.
  assert.deepEqual(names("popular"), ["owner/starred", "Owner/Busy", "owner/shipped", "owner/quiet"]);
  assert.deepEqual(names("active"), ["Owner/Busy", "owner/starred", "owner/quiet", "owner/shipped"]);
  assert.deepEqual(names("release"), ["owner/shipped", "owner/starred", "owner/quiet", "Owner/Busy"]);
  assert.deepEqual(names("name"), ["Owner/Busy", "owner/quiet", "owner/shipped", "owner/starred"]);
  // A saved or shared link with an unknown order falls back to the default, and the input stays unchanged.
  assert.deepEqual(names("__proto__"), names("recent"));
  assert.equal(index[0].name, "owner/quiet");
});

test("volume buckets validate repository indexes, time slots, and sample counts", () => {
  const feed = snapshot();
  const row = [0, 119, 0, 1, 0, 0];
  feed.volume = [row];
  assert.deepEqual(parseFeed(feed).volume, [row]);
  for (const invalid of [[row, row], [[1, 119, 0, 1, 0, 0]], [[0, 120, 0, 1, 0, 0]], [[0, 119, 0, 301, 0, 0]],
    [[0, 118, 0, 150, 0, 0], [0, 119, 151, 0, 0, 0]]]) {
    assert.throws(() => parseFeed({ ...feed, volume: invalid }), /Invalid event volume/);
  }
});

test("a busy repository's 300 sampled events build a valid snapshot", () => {
  const feed = snapshot();
  // GitHub serves up to 300 events per repository, all of which can fall inside the 30-day volume window.
  const events = Array.from({ length: 300 }, (_, index) => ({
    id: String(1000 + index), repo: scope, kind: "push", action: "pushed",
    at: new Date(Date.parse(at) - index * 3600000).toISOString(),
  }));
  feed.volume = buildVolumeHistory(events, feed.repositories, Date.parse(at));
  assert.equal(feed.volume.reduce((sum, [, , ...counts]) => sum + counts.reduce((a, b) => a + b, 0), 0), 300);
  assert.equal(parseFeed(feed).volume.length, feed.volume.length);
});

test("historical ranges end at the current time and mark unavailable coverage", () => {
  const through = Date.parse("2026-12-05T23:15:00.000Z");
  const now = Date.parse("2026-12-06T00:15:00.000Z");
  const early = through - 200 * HISTORY_DAY_MS;
  const recent = through - 20 * HISTORY_DAY_MS;
  const history = parseHistoricalVolume({
    version: 2,
    through,
    windows: [[early, early + HISTORY_DAY_MS], [through - 30 * HISTORY_DAY_MS, through]],
    repositories: [scope, "owner/node", "former/removed"],
    rows: [[0, "1", early, 1], [0, "2", recent, 0], [0, "3", recent, 2],
      [1, "4", recent, 0], [2, "5", recent, 0]],
  });
  const repos = new Map([[scope, { category: "wallets" }], ["owner/node", { category: "core" }]]);
  const filters = { query: "owner", category: "wallets", type: "all" };
  const total = (buckets) => buckets.reduce((sum, { total }) => sum + total, 0);
  const short = historicalVolume(history, repos, filters, 90, now);
  const long = historicalVolume(history, repos, filters, 365, now);
  assert.equal(total(short), 2);
  assert.equal(total(long), 3);
  for (const [days, series] of [[90, short], [365, long]]) {
    assert.equal(series[0].start, now - days * HISTORY_DAY_MS);
    assert.equal(series[0].sampledMs, 0);
    assert.equal(series.at(-1).end, now);
    assert.ok(series.at(-1).sampledMs < series.at(-1).end - series.at(-1).start);
  }
  assert.equal(short.reduce((sum, slot) => sum + slot.sampledMs, 0), 30 * HISTORY_DAY_MS);
  assert.equal(long.reduce((sum, slot) => sum + slot.sampledMs, 0), 31 * HISTORY_DAY_MS);
  assert.equal(total(historicalVolume(history, repos, { ...filters, category: "all", type: "push" }, 90, now)), 2);
  assert.equal(total(historicalVolume(history, repos, { ...filters, query: "owner/node" }, 365, now)), 0);
  assert.throws(() => parseHistoricalVolume({ ...history, version: 1 }), /Invalid GitHub activity history/);
  assert.throws(() => parseHistoricalVolume({ ...history, rows: [history.rows[0], ...history.rows] }), /Invalid GitHub history event/);
});

test("historical samples retain verified events once and remove unindexed repositories", () => {
  const feed = snapshot();
  const checkedAt = Date.parse(feed.scannedAt);
  const oldAt = checkedAt - 40 * HISTORY_DAY_MS;
  const previous = parseHistoricalVolume({
    version: 2,
    through: checkedAt - 10,
    repositories: ["former/removed", scope],
    windows: [[oldAt, oldAt + 20], [checkedAt - 100, checkedAt - 10]],
    rows: [[1, "2", oldAt, 0], [0, "1", checkedAt - 50, 2], [1, "42", checkedAt - 20, 1]],
  });
  const history = retainVolumeHistory(feed, feed.events, [previous]);
  assert.deepEqual(history.repositories, [scope]);
  assert.deepEqual(history.rows, [[0, "2", oldAt, 0], [0, "42", checkedAt, 1]]);
  assert.deepEqual(history.windows, [[oldAt, oldAt + 20], [checkedAt - 30 * HISTORY_DAY_MS, checkedAt]]);
  const fallback = retainVolumeHistory(feed, undefined, [previous]);
  assert.deepEqual(fallback.windows, previous.windows);
});

test("the archive seed contains deduplicated observations from a GitHub scan", () => {
  const feed = parseFeed(JSON.parse(file("dev/feed.json")));
  const archive = parseHistoricalVolume(JSON.parse(file("dev/volume-history.json")));
  const indexed = new Set(feed.repositories.map(({ name }) => name.toLowerCase()));
  assert.equal(archive.windows.at(-1)[1], archive.through);
  assert.ok(archive.rows.some(([repo, , at]) => at < archive.through - 14 * HISTORY_DAY_MS
    && indexed.has(archive.repositories[repo].toLowerCase())));
});

test("automatic pagination is independent per list and resets only on changed filters", () => {
  const activity = createAutoPagination();
  const catalog = createAutoPagination();
  assert.equal(activity.setFilters("all"), true);
  assert.equal(activity.take(), true);
  assert.equal(activity.take(), true);
  assert.equal(activity.available, false);
  assert.equal(activity.take(), false);
  assert.equal(activity.setFilters("all"), false);
  assert.equal(activity.take(), false);
  assert.equal(catalog.take(), true);
  assert.equal(activity.setFilters("wallets"), true);
  assert.equal(activity.available, true);
});

test("activity auto-load is disabled at compact widths and preserves its budget on resize", () => {
  const activity = createAutoPagination(activityAutoLoadLimit(true));
  assert.equal(activity.available, false);
  assert.equal(activity.take(), false);
  activity.setLimit(activityAutoLoadLimit(false));
  assert.equal(activity.take(), true);
  activity.setLimit(activityAutoLoadLimit(true));
  assert.equal(activity.take(), false);
  activity.setLimit(activityAutoLoadLimit(false));
  assert.equal(activity.take(), true);
  assert.equal(activity.take(), false);
});

test("Momentum Falls references the current asset contents", () => {
  function versioned(path) {
    return path + "?v=" + createHash("sha256").update(file(path)).digest("hex").slice(0, 12);
  }
  const html = file("dev/index.html").toString();
  const app = file("dev/app.mjs").toString();
  for (const path of ["dev/app.mjs", "dev/styles.css"]) assert.ok(html.includes("./" + versioned(path).slice(4)));
  assert.ok(app.includes("./" + versioned("dev/feed-model.mjs").slice(4)));
  assert.ok(app.includes("./" + versioned("dev/view-helpers.mjs").slice(4)));
  assert.ok(app.includes("./" + versioned("dev/volume-history.mjs").slice(4)));
  assert.ok(file("dev/volume-history.mjs").toString().includes("./" + versioned("dev/feed-model.mjs").slice(4)));
  for (const [path, width, height] of [["assets/apple-touch-icon.png", 180, 180], ["assets/momentum-falls.png", 1200, 630]]) {
    const image = file(path);
    assert.equal(image.toString("ascii", 1, 4), "PNG");
    assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [width, height]);
  }
});
