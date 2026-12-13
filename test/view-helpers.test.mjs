import assert from "node:assert/strict";
import test from "node:test";
import {
  RELATIVE_DAYS, SNAPSHOT_DELAYED_HOURS, appendFormattedRepoName, fetchSnapshot, formatRelativeTime, formatScanTime, isSnapshotDelayed,
} from "../dev/view-helpers.mjs";

test("repository labels insert word breaks after slashes and dots", () => {
  const children = [];
  const parent = {
    ownerDocument: {
      createTextNode: (text) => ({ text }),
      createElement: (tag) => ({ tag }),
    },
    append: (child) => children.push(child),
  };
  appendFormattedRepoName(parent, "edgepillar/edgepillar.github.io");
  assert.deepEqual(children, [
    { text: "edgepillar/" }, { tag: "wbr" }, { text: "edgepillar." }, { tag: "wbr" },
    { text: "github." }, { tag: "wbr" }, { text: "io" },
  ]);
});

test("scan cards omit the time zone shown separately in their label", () => {
  const time = "2026-12-05T18:10:18.014Z";
  const options = { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" };
  assert.match(formatScanTime(time, "utc"), /^5 Dec,? 18:10$/);
  assert.equal(formatScanTime(time, "local"), new Intl.DateTimeFormat("en-GB", options).format(new Date(time)));
  assert.doesNotMatch(formatScanTime(time, "local"), /UTC|GMT/);
});

test("relative times count up to a month and then show the date with its year", () => {
  const now = Date.parse("2026-12-13T04:00:00.000Z");
  const ago = (ms) => new Date(now - ms).toISOString();
  assert.equal(formatRelativeTime(ago(30000), now, "utc"), "Just now");
  assert.equal(formatRelativeTime(ago(59 * 60000), now, "utc"), "59m ago");
  assert.equal(formatRelativeTime(ago(23 * 3600000), now, "utc"), "23h ago");
  assert.equal(formatRelativeTime(ago((RELATIVE_DAYS - 1) * 86400000), now, "utc"), RELATIVE_DAYS - 1 + "d ago");
  assert.equal(formatRelativeTime(ago(RELATIVE_DAYS * 86400000), now, "utc"), "13 Nov 2026");
  assert.equal(formatRelativeTime("2022-11-28T10:48:51.000Z", now, "utc"), "28 Nov 2022");
  // A clock that runs behind the snapshot never shows a negative age.
  assert.equal(formatRelativeTime(ago(-60000), now, "utc"), "Just now");
  assert.equal(formatRelativeTime("2022-11-28T23:30:00.000Z", now, "local"),
    new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }).format(new Date("2022-11-28T23:30:00.000Z")));
});

test("automatic polling uses a stable path and a single conditional validator", async () => {
  const validators = { etag: '"current"', lastModified: "Sat, 05 Dec 2026 18:10:18 GMT" };
  const calls = [];
  const request = async (path, { headers, cache }) => {
    calls.push({ path, headers, cache });
    return { status: 304 };
  };
  assert.equal((await fetchSnapshot(validators, false, request)).status, 304);
  await fetchSnapshot({ lastModified: validators.lastModified }, false, request);
  await fetchSnapshot(validators, true, request);
  assert.deepEqual(calls, [
    { path: "./feed.json", headers: { "If-None-Match": validators.etag }, cache: "no-store" },
    { path: "./feed.json", headers: { "If-Modified-Since": validators.lastModified }, cache: "no-store" },
    { path: "./feed.json", headers: {}, cache: "no-store" },
  ]);
});

test("the snapshot is flagged as delayed only after a full day without a scan", () => {
  const scannedAt = "2026-12-06T11:54:08.000Z";
  const hour = 3600000;
  const now = Date.parse(scannedAt);
  assert.equal(SNAPSHOT_DELAYED_HOURS, 24);
  assert.equal(isSnapshotDelayed(scannedAt, now + 9 * hour), false);
  assert.equal(isSnapshotDelayed(scannedAt, now + 23 * hour), false);
  assert.equal(isSnapshotDelayed(scannedAt, now + 25 * hour), true);
  assert.equal(isSnapshotDelayed(scannedAt, now - hour), false);
  assert.equal(isSnapshotDelayed(scannedAt, now + hour, true), true);
});
