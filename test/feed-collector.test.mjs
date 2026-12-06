import assert from "node:assert/strict";
import test from "node:test";
import { scanEventPages, scanIsDue } from "../tools/feed-event-pages.mjs";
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
        assert.equal(search, "?per_page=100");
        const id = Number(pathname.match(/repository-(\d+)\/events$/)[1]);
        const page = eventPage(id, options.headers["If-None-Match"], calls);
        if (page.status !== 304) core -= 1;
        return new Response(page.body, {
          status: page.status,
          headers: { "x-ratelimit-remaining": String(core), ...page.headers },
        });
      },
    }),
  };
}

function eventPage(id, etag) {
  const expected = '"page-' + id + '"';
  if (etag === expected) return { status: 304 };
  const at = new Date(checkedAt - minute).toISOString();
  return {
    status: 200,
    headers: { etag: expected, ...(id === 744 ? { link: '<https://api.github.com/next>; rel="next"' } : {}) },
    body: JSON.stringify([{ id: String(id), repo: repositories[id - 1].name, at, created_at: at }]),
  };
}

test("the collector scans 744 cold pages and revalidates all 744 under a smaller warm budget", async () => {
  const cold = fakeGitHub({ remaining: 1000, eventPage });
  const first = await cold.client;
  const bootstrap = await scanEventPages(repositories, new Map(), first.github, (event) => event, checkedAt);
  assert.equal(bootstrap.scanned, 744);
  assert.equal(bootstrap.events.size, 744);
  assert.equal(bootstrap.revalidated, 0);
  assert.equal(cold.calls, 744);
  assert.equal(first.coreRemaining(), 256);
  assert.deepEqual(bootstrap.sampledRepositoryNames, ["owner/repository-744"]);
  assert.ok(cold.starts.every((start, index, starts) => index === 0 || start - starts[index - 1] >= 200));

  const warm = fakeGitHub({ remaining: 256, eventPage });
  const second = await warm.client;
  const repeated = await scanEventPages(repositories, bootstrap.pages, second.github, () => assert.fail(), checkedAt + 30 * minute);
  assert.equal(repeated.scanned, 744);
  assert.equal(repeated.revalidated, 744);
  assert.equal(warm.calls, 744);
  assert.equal(second.coreSpent(), 0);
  assert.deepEqual(repeated.events, bootstrap.events);
  assert.deepEqual(repeated.sampledRepositoryNames, bootstrap.sampledRepositoryNames);

  const expired = await scanEventPages(repositories, repeated.pages, second.github, () => assert.fail(), checkedAt + 30 * 1440 * minute);
  assert.equal(expired.events.size, 0);
  assert.equal(expired.sampledRepositoryNames.length, 0);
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
