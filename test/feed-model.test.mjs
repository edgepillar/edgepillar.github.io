import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import test from "node:test";
import { activityAutoLoadLimit, buildVolumeHistory, createAutoPagination, eventUrl, eventVolume, filterActivity, parseFeed, safeHeadline } from "../dev/feed-model.mjs";
import { historicalVolume, parseHistoricalVolume } from "../dev/volume-history.mjs";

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

test("volume buckets validate repository indexes, time slots, and sample counts", () => {
  const feed = snapshot();
  const row = [0, 119, 0, 1, 0, 0];
  feed.volume = [row];
  assert.deepEqual(parseFeed(feed).volume, [row]);
  for (const invalid of [[row, row], [[1, 119, 0, 1, 0, 0]], [[0, 120, 0, 1, 0, 0]], [[0, 119, 0, 101, 0, 0]]]) {
    assert.throws(() => parseFeed({ ...feed, volume: invalid }), /Invalid event volume/);
  }
});

test("historical ranges use archived public records and preserve the activity filters", () => {
  const history = parseHistoricalVolume({
    version: 1,
    start: 20200,
    end: 20500,
    repositories: [scope, "owner/node", "former/removed"],
    rows: [[0, 20200, 0, 3, 0, 0], [0, 20480, 1, 0, 1, 0],
      [1, 20480, 10, 0, 0, 0], [2, 20480, 100, 0, 0, 0]],
  });
  const repos = new Map([[scope, { category: "wallets" }], ["owner/node", { category: "core" }]]);
  const filters = { query: "owner", category: "wallets", type: "all" };
  const total = (buckets) => buckets.reduce((sum, { total }) => sum + total, 0);
  assert.equal(total(historicalVolume(history, repos, filters, 90)), 2);
  const long = historicalVolume(history, repos, filters, 365);
  assert.equal(total(long), 5);
  assert.equal(long[0].available, false);
  assert.equal(long.at(-1).available, true);
  assert.equal(total(historicalVolume(history, repos, { ...filters, category: "all", type: "push" }, 90)), 11);
  assert.equal(total(historicalVolume(history, repos, { ...filters, query: "owner/node" }, 365)), 0);
  assert.throws(() => parseHistoricalVolume({ ...history, rows: [...history.rows, history.rows[0]] }), /Invalid archive event row/);
});

test("the archive seed includes observed events more than 90 days old", () => {
  const feed = parseFeed(JSON.parse(file("dev/feed.json")));
  const archive = parseHistoricalVolume(JSON.parse(file("dev/volume-history.json")));
  const indexed = new Set(feed.repositories.map(({ name }) => name.toLowerCase()));
  assert.equal(archive.end - archive.start, 365);
  assert.ok(archive.rows.some(([repo, day]) => day < archive.end - 90 && indexed.has(archive.repositories[repo].toLowerCase())));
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
  assert.ok(app.includes("../" + versioned("repository-order.mjs")));
  for (const [path, width, height] of [["assets/apple-touch-icon.png", 180, 180], ["assets/momentum-falls.png", 1200, 630]]) {
    const image = file(path);
    assert.equal(image.toString("ascii", 1, 4), "PNG");
    assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [width, height]);
  }
});
