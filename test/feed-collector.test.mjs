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
