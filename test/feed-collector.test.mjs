import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MAX_EVENT_PAGES, readEventPages, saveEventPages, scanEventPages, scanIsDue } from "../tools/feed-event-pages.mjs";
import { ApiError, createGitHubClient } from "../tools/feed-github.mjs";

const minute = 60000;
const checkedAt = Date.parse("2026-12-05T18:30:00.000Z");
const repositories = Array.from({ length: 744 }, (_, index) => ({
  id: index + 1,
  name: "owner/repository-" + (index + 1),
}));

function fakeGitHub({ remaining, eventPage }) {
  let now = checkedAt;
  let core = remaining;
  let calls = 0;
  const starts = [];
  return {
    get calls() { return calls; },
    get starts() { return starts; },
    client: createGitHubClient("fixture-token", {
      now: () => now,
      wait: async (ms) => { now += ms; },
      request: async (url, options) => {
        const reset = (checkedAt + 60 * minute) / 1000;
        if (url.endsWith("/rate_limit")) {
          return Response.json({ resources: {
            core: { remaining: core, reset },
            search: { remaining: 30, reset },
            graphql: { remaining: 5000, reset },
          } });
        }
        assert.equal(options.headers.Authorization, "Bearer fixture-token");
        calls += 1;
        starts.push(now);
        const { pathname, search } = new URL(url);
        assert.match(search, /^\?per_page=100(?:&page=[23])?$/);
        const id = Number(pathname.match(/repository-(\d+)\/events$/)[1]);
        const number = Number(new URLSearchParams(search).get("page") || 1);
        const page = eventPage(id, options.headers["If-None-Match"], number);
        if (page.status !== 304) core -= 1;
        return new Response(page.body, {
          status: page.status,
          headers: { "x-ratelimit-remaining": String(core), ...page.headers },
        });
      },
    }),
  };
}

const nextLink = { link: '<https://api.github.com/next>; rel="next"' };

// A full page of events for one repository, each `age` milliseconds before the scan.
function fullPage(id, number, age, headers = {}) {
  const at = new Date(checkedAt - age).toISOString();
  const body = Array.from({ length: 100 }, (_, index) => ({
    id: id + "-" + number + "-" + index, repo: repositories[id - 1].name, at, created_at: at,
  }));
  return { status: 200, headers, body: JSON.stringify(body) };
}

// Repository 744 is busy: GitHub returns its 300-event maximum, all inside the volume window.
function eventPage(id, etag, number = 1) {
  const expected = '"page-' + id + '"';
  if (number === 1 && etag === expected) return { status: 304 };
  if (id === 744) return fullPage(id, number, number * minute, number === 1 ? { etag: expected, ...nextLink } : number < 3 ? nextLink : {});
  const at = new Date(checkedAt - minute).toISOString();
  return {
    status: 200,
    headers: { etag: expected },
    body: JSON.stringify([{ id: String(id), repo: repositories[id - 1].name, at, created_at: at }]),
  };
}

test("the collector scans 744 cold pages and revalidates all 744 under a smaller warm budget", async () => {
  const cold = fakeGitHub({ remaining: 1000, eventPage });
  const first = await cold.client;
  const bootstrap = await scanEventPages(repositories, new Map(), first.github, (event) => event, checkedAt);
  assert.equal(bootstrap.scanned, 744);
  assert.equal(bootstrap.events.size, 743 + 100 * MAX_EVENT_PAGES);
  assert.equal(bootstrap.revalidated, 0);
  assert.equal(bootstrap.extraPages, MAX_EVENT_PAGES - 1);
  assert.equal(cold.calls, 744 + MAX_EVENT_PAGES - 1);
  assert.equal(first.coreRemaining(), 256 - (MAX_EVENT_PAGES - 1));
  assert.deepEqual(bootstrap.sampledRepositoryNames, ["owner/repository-744"]);
  assert.ok(cold.starts.every((start, index, starts) => index === 0 || start - starts[index - 1] >= 200));

  const warm = fakeGitHub({ remaining: 256, eventPage });
  const second = await warm.client;
  const repeated = await scanEventPages(repositories, bootstrap.pages, second.github, () => assert.fail(), checkedAt + 30 * minute);
  assert.equal(repeated.scanned, 744);
  assert.equal(repeated.revalidated, 744);
  assert.equal(repeated.extraPages, 0);
  assert.equal(warm.calls, 744);
  assert.equal(second.coreSpent(), 0);
  assert.deepEqual(repeated.events, bootstrap.events);
  assert.deepEqual(repeated.sampledRepositoryNames, bootstrap.sampledRepositoryNames);

  const expired = await scanEventPages(repositories, repeated.pages, second.github, () => assert.fail(), checkedAt + 30 * 1440 * minute);
  assert.equal(expired.events.size, 0);
  assert.equal(expired.sampledRepositoryNames.length, 0);
});

test("busy repositories stop reading older pages once the volume window is covered", async () => {
  const day = 1440 * minute;
  const pages = {
    1: fullPage(1, 1, minute, { etag: '"page-1"', ...nextLink }),
    2: fullPage(1, 2, 40 * day, nextLink),
  };
  const api = fakeGitHub({ remaining: 100, eventPage: (id, etag, number) => pages[number] });
  const client = await api.client;
  const result = await scanEventPages(repositories.slice(0, 1), new Map(), client.github, (event) => event, checkedAt);
  assert.equal(api.calls, 2);
  assert.equal(result.extraPages, 1);
  assert.equal(result.events.size, 100);
  assert.deepEqual(result.sampledRepositoryNames, []);
  assert.equal(result.pages.get("owner/repository-1").events.length, 200);
});

test("a busy repository whose older page fails keeps its first page and is fetched again next time", async () => {
  const api = fakeGitHub({
    remaining: 100,
    eventPage: (id, etag, number) => number === 1 ? fullPage(1, 1, minute, { etag: '"page-1"', ...nextLink }) : { status: 502 },
  });
  const client = await api.client;
  const result = await scanEventPages(repositories.slice(0, 1), new Map(), client.github, (event) => event, checkedAt);
  assert.equal(result.scanned, 1);
  assert.equal(result.interrupted, false);
  assert.equal(result.events.size, 100);
  assert.deepEqual(result.sampledRepositoryNames, ["owner/repository-1"]);
  assert.equal(result.pages.has("owner/repository-1"), false);
});

test("cache entries without a page count that stop inside the window are read again in full once", async () => {
  const day = 1440 * minute;
  const sent = [];
  const eventPage = (id, etag, number) => {
    sent.push([id, number, etag]);
    if (number === 1 && etag === '"page-' + id + '"') return { status: 304 };
    if (id === 2) return { status: 200, headers: { etag: '"page-2"' }, body: "[]" };
    return number === 1 ? fullPage(1, 1, minute, { etag: '"page-1"', ...nextLink }) : fullPage(1, 2, 40 * day, nextLink);
  };
  const event = (id) => ({ id, repo: "owner/repository-1", at: new Date(checkedAt - minute).toISOString() });
  // Saved before older pages were read: no page count. The first stopped inside the window, the second did not.
  const saved = new Map([
    ["owner/repository-1", { repoId: 1, etag: '"page-1"', events: [event("old")], sampledThrough: checkedAt - minute }],
    ["owner/repository-2", { repoId: 2, etag: '"page-2"', events: [], sampledThrough: null }],
  ]);
  const first = await (fakeGitHub({ remaining: 100, eventPage })).client;
  const upgraded = await scanEventPages(repositories.slice(0, 2), saved, first.github, (item) => item, checkedAt);
  assert.deepEqual(sent.splice(0).sort(), [[1, 1, undefined], [1, 2, undefined], [2, 1, '"page-2"']]);
  assert.equal(upgraded.refreshed, 1);
  assert.equal(upgraded.revalidated, 1);
  assert.equal(upgraded.pages.get("owner/repository-1").pageCount, 2);
  assert.equal(upgraded.events.size, 100);
  assert.deepEqual(upgraded.sampledRepositoryNames, []);

  const second = await (fakeGitHub({ remaining: 100, eventPage })).client;
  const repeated = await scanEventPages(repositories.slice(0, 2), upgraded.pages, second.github, (item) => item, checkedAt + minute);
  assert.deepEqual(sent.sort(), [[1, 1, '"page-1"'], [2, 1, '"page-2"']]);
  assert.equal(repeated.refreshed, 0);
  assert.equal(repeated.revalidated, 2);
});

test("the collector stops before spending its reserve and retains completed pages", async () => {
  const api = fakeGitHub({ remaining: 40, eventPage });
  const client = await api.client;
  const result = await scanEventPages(repositories, new Map(), client.github, (event) => event, checkedAt);
  assert.equal(result.interrupted, true);
  assert.equal(result.scanned, 10);
  assert.equal(result.pages.size, 10);
  assert.equal(api.calls, 10);
  assert.equal(client.coreRemaining(), 30);
});

test("the client honors GitHub secondary throttling without sending the next request", async () => {
  const api = fakeGitHub({ remaining: 1000, eventPage: () => ({
    status: 403,
    body: JSON.stringify({ message: "You have exceeded a secondary rate limit." }),
    headers: { "retry-after": "60" },
  }) });
  const client = await api.client;
  const path = "/repos/owner/repository-1/events?per_page=100";
  await assert.rejects(client.github(path), (error) => error instanceof ApiError && error.rateLimited);
  await assert.rejects(client.github(path), (error) => error instanceof ApiError && error.rateLimited);
  assert.equal(api.calls, 1);
});

test("early wake-ups skip a recent full-scope feed and old scoped feeds bootstrap immediately", () => {
  const previous = {
    scannedAt: new Date(checkedAt).toISOString(),
    repositories,
    coverage: { attempted: 744 },
    volume: [],
  };
  assert.equal(scanIsDue(previous, checkedAt + 10 * minute), false);
  assert.equal(scanIsDue(previous, checkedAt + 20 * minute), false);
  assert.equal(scanIsDue(previous, checkedAt + 30 * minute), true);
  assert.equal(scanIsDue(previous, checkedAt + 40 * minute), true);
  assert.equal(scanIsDue({ ...previous, coverage: { attempted: 450 } }, checkedAt), true);
  assert.equal(scanIsDue({ ...previous, volume: undefined }, checkedAt), true);
  assert.equal(scanIsDue(undefined, checkedAt), true);
});

function searchClient({ codeSearch, deadlineMs }) {
  let now = checkedAt;
  const starts = [];
  const client = createGitHubClient("fixture-token", {
    deadlineMs,
    now: () => now,
    wait: async (ms) => { now += ms; },
    request: async (url) => {
      const reset = (checkedAt + minute) / 1000;
      if (url.endsWith("/rate_limit")) {
        return Response.json({ resources: {
          core: { remaining: 5000, reset }, search: { remaining: 30, reset }, graphql: { remaining: 5000, reset },
          ...(codeSearch ? { code_search: { remaining: 10, reset } } : {}),
        } });
      }
      starts.push({ path: new URL(url).pathname, at: now });
      return Response.json({ items: [] });
    },
  });
  return { client, starts };
}

test("code search uses its own optional budget and spacing", async () => {
  const { client: pending, starts } = searchClient({ codeSearch: true });
  const client = await pending;
  await client.github("/search/code?q=a");
  await client.github("/search/code?q=b");
  await client.github("/search/repositories?q=c");
  const [first, second, repositories] = starts;
  assert.ok(second.at - first.at >= 6500);
  assert.ok(repositories.at - second.at < 6500);

  const { client: missing } = searchClient({ codeSearch: false });
  const withoutCode = await missing;
  await assert.rejects(withoutCode.github("/search/code?q=a"), (error) => error instanceof ApiError && error.rateLimited);
  await withoutCode.github("/search/repositories?q=c");
});

test("a longer deadline lets slow jobs keep requesting", async () => {
  async function run(deadlineMs) {
    const client = await searchClient({ codeSearch: true, deadlineMs }).client;
    for (let index = 0; index < 80; index += 1) await client.github("/search/code?q=" + index);
  }
  // Eighty code searches at 6.5-second spacing take about 8.7 minutes.
  await assert.rejects(run(undefined), (error) => error instanceof ApiError && error.rateLimited);
  await run(20 * minute);
});

test("a budget that still shows the old window at its reset is read again", async () => {
  let now = checkedAt;
  let remaining = 10;
  let windowEnd = checkedAt + minute;
  let budgetReads = 0;
  const client = await createGitHubClient("fixture-token", {
    deadlineMs: 20 * minute,
    now: () => now,
    wait: async (ms) => { now += ms; },
    request: async (url) => {
      if (url.endsWith("/rate_limit")) {
        budgetReads += 1;
        // The first read after the reset still reports the old window, as GitHub does during the reset second.
        if (budgetReads > 2 && now >= windowEnd) {
          remaining = 10;
          windowEnd = now + minute;
        }
        const reset = Math.floor(windowEnd / 1000);
        return Response.json({ resources: {
          core: { remaining: 5000, reset }, search: { remaining: 30, reset }, graphql: { remaining: 5000, reset },
          code_search: { remaining, reset },
        } });
      }
      remaining -= 1;
      return Response.json({ items: [] }, { headers: { "x-ratelimit-remaining": String(remaining), "x-ratelimit-reset": String(Math.floor(windowEnd / 1000)) } });
    },
  });
  for (let index = 0; index < 12; index += 1) await client.github("/search/code?q=" + index);
  assert.ok(budgetReads >= 3);
});

test("event pages saved before actors were recorded are read again instead of reused", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "event-pages-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "pages.json");
  const page = {
    repoId: 1, etag: '"abc"', sampledThrough: null, pageCount: 1,
    events: [{ id: "1", repo: "owner/repository-1", at: "2026-12-05T18:00:00.000Z", kind: "release", action: "published", actor: "someone" }],
  };
  assert.equal(await saveEventPages(path, new Map([["owner/repository-1", page]])), true);
  assert.deepEqual([...await readEventPages(path)], [["owner/repository-1", page]]);
  const { actor, ...older } = page.events[0];
  await writeFile(path, JSON.stringify({ version: 2, pages: [["owner/repository-1", { ...page, events: [older] }]] }));
  const warn = context.mock.method(console, "warn", () => {});
  assert.equal((await readEventPages(path)).size, 0);
  assert.equal(warn.mock.callCount(), 1);
});
