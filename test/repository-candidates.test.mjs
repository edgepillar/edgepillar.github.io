import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  BOT_LOGIN, CANDIDATE_BRANCH, applyCandidates, byName, candidateSetHash, codeSearchNotice, findCandidates, parseCandidateBlock, planPullRequestUpdate,
  publishCandidates, renderReport, riskFlags, suggestCategory, suppressedCandidates,
} from "../tools/discover-repository-candidates.mjs";
import { validateCuration } from "../tools/repository-discovery.mjs";
import { ApiError } from "../tools/feed-github.mjs";

const DAY = 86400000;
const NOW = Date.parse("2026-12-06T12:00:00Z");
const CATEGORY_KEYS = ["core", "wallets", "tools", "data", "bridges", "l2", "research", "ecosystem"];

function curationData(categories = {}, include = [], exclude = []) {
  return { exclude, include, categories: Object.fromEntries(CATEGORY_KEYS.map((key) => [key, categories[key] ?? []])) };
}

function evidence(sources, paths = []) {
  return { sources: new Set(sources), paths: new Set(paths), markers: new Set(paths.length ? ["marker"] : []) };
}

function meta(nameWithOwner, extra = {}) {
  return {
    nameWithOwner, visibility: "PUBLIC", isDisabled: false, isFork: false, isArchived: false, description: null,
    createdAt: "2024-01-01T00:00:00Z", pushedAt: "2026-12-01T00:00:00Z", stargazerCount: 0, parent: null,
    owner: { login: nameWithOwner.split("/")[0], createdAt: "2020-01-01T00:00:00Z" }, releases: { nodes: [] }, ...extra,
  };
}

test("candidate sets hash the same regardless of order and case", () => {
  assert.equal(candidateSetHash(["b/two", "A/One"]), candidateSetHash(["a/one", "B/TWO"]));
  assert.notEqual(candidateSetHash(["a/one"]), candidateSetHash(["a/one", "b/two"]));
});

test("closed candidate pull requests suppress their candidates for 30 days", () => {
  const body = "Report\n<!-- candidates: a/one, b/two -->\n<!-- candidate-set: x -->";
  assert.deepEqual(parseCandidateBlock(body), ["a/one", "b/two"]);
  const closed = (days, merged) => ({ body, closed_at: new Date(NOW - days * DAY).toISOString(), merged_at: merged ? "2026-12-01T00:00:00Z" : null });
  assert.deepEqual([...suppressedCandidates([closed(10, false)], NOW)], ["a/one", "b/two"]);
  assert.equal(suppressedCandidates([closed(10, true)], NOW).size, 0);
  assert.equal(suppressedCandidates([closed(31, false)], NOW).size, 0);
});

test("risk flags mark lookalikes, new owners, release files and data-only matches", () => {
  const official = new Set(["syrius"]);
  const context = { officialNames: official, now: NOW };
  assert.deepEqual(riskFlags(meta("someone/zenon-tool"), evidence(["fork"]), context), []);
  assert.deepEqual(riskFlags(meta("zennonnetwork/syrius"), evidence(["held"]), context), [
    "non-fork copy of an official repository name", "owner name resembles zenon-network",
  ]);
  const fresh = meta("someone/zenon-tool", { owner: { login: "someone", createdAt: new Date(NOW - 10 * DAY).toISOString() } });
  assert.deepEqual(riskFlags(fresh, evidence(["fork"]), context), ["owner account created 10 days ago"]);
  const binaries = meta("someone/zenon-tool", { releases: { nodes: [{ releaseAssets: { totalCount: 3 } }] } });
  assert.deepEqual(riskFlags(binaries, evidence(["fork"]), context), ["publishes release files"]);
  assert.deepEqual(riskFlags(meta("someone/list"), evidence(["code"], ["tokens.json", "README.md"]), context), ["code matches only in data files"]);
  assert.deepEqual(riskFlags(meta("someone/app"), evidence(["code"], ["tokens.json", "src/app.ts"]), context), []);
  assert.deepEqual(riskFlags(meta("edgepillar/syrius"), evidence(["code"], ["src/app.ts"]), context), []);
});

test("forks inherit their parent's category and others use the name rules", () => {
  const { categoryOf } = validateCuration(curationData({ bridges: ["HyperCore-Team/go-tss"] }));
  const fork = meta("someone/go-tss", { isFork: true, parent: { nameWithOwner: "HyperCore-Team/go-tss" } });
  assert.equal(suggestCategory(fork, categoryOf, new Map()), "bridges");
  assert.equal(suggestCategory(meta("someone/zenon-explorer"), categoryOf, new Map()), "data");
});

test("added candidates are sorted into the curation file and validated", () => {
  const data = curationData({ data: ["b/explorer"] }, ["b/explorer"]);
  const next = applyCandidates(data, [{ name: "C/zenon-scan", category: "data" }, { name: "a/tool", category: "tools" }]);
  assert.deepEqual(next.include, ["a/tool", "b/explorer", "C/zenon-scan"]);
  assert.deepEqual(next.categories.data, ["b/explorer", "C/zenon-scan"]);
  assert.deepEqual(data.include, ["b/explorer"]);
  assert.throws(() => applyCandidates(data, [{ name: "b/explorer", category: "tools" }]), /Duplicate|conflicting/);
});

test("adding a candidate to the real curation file changes only the added lines", () => {
  const text = readFileSync(new URL("../tools/zenon-repository-curation.json", import.meta.url), "utf8");
  const name = "example-owner/zenon-candidate";
  const next = JSON.stringify(applyCandidates(JSON.parse(text), [{ name, category: "ecosystem" }]), null, 2) + "\n";
  const lines = (value) => value.split("\n").map((line) => line.replace(/,$/, ""));
  const after = lines(next);
  assert.equal(after.filter((line) => line.includes(name)).length, 2);
  assert.deepEqual(after.filter((line) => !line.includes(name)), lines(text));
  assert.deepEqual(["a/zenon_archive", "a/zenon-x", "A/b"].sort(byName), ["A/b", "a/zenon-x", "a/zenon_archive"]);
});

test("an open candidate pull request is never overwritten when it has manual edits", () => {
  const hash = "abc";
  const marker = "<!-- candidate-set: abc -->";
  assert.equal(planPullRequestUpdate({ hash }), "create");
  assert.equal(planPullRequestUpdate({ openPull: { body: "x " + marker }, hash }), "unchanged");
  assert.equal(planPullRequestUpdate({ openPull: { body: "old" }, commitAuthors: [BOT_LOGIN], hash }), "update");
  assert.equal(planPullRequestUpdate({ openPull: { body: "old" }, commitAuthors: [BOT_LOGIN, "edgepillar"], hash }), "comment");
  assert.equal(planPullRequestUpdate({ openPull: { body: "old" }, commitAuthors: ["edgepillar"], comments: [{ body: marker }], hash }), "unchanged");
});

test("reports list candidates with machine-readable markers and only count private repositories", () => {
  const candidate = {
    name: "someone/zenon-tool", category: "tools", createdAt: "2024-01-01T00:00:00Z", pushedAt: "2026-12-01T00:00:00Z", stars: 2,
    parent: "zenon-network/znn_sdk_dart", markers: new Set(), paths: new Set(), flags: [],
  };
  const report = renderReport({
    added: [candidate], review: [], overflow: [], counts: { forks: 1, code: 0, held: 0 }, codeSearch: true, privateFiltered: 1, suppressed: 0,
  });
  assert.match(report, /\| \[someone\/zenon-tool\]\(https:\/\/github.com\/someone\/zenon-tool\) \| tools \| fork of `zenon-network\/znn_sdk_dart`/);
  assert.match(report, /1 non-public repository was filtered out\./);
  assert.match(report, /<!-- candidates: someone\/zenon-tool -->/);
  assert.match(report, new RegExp("<!-- candidate-set: " + candidateSetHash(["someone/zenon-tool"]) + " -->"));
  const empty = renderReport({ added: [], review: [], overflow: [], counts: { forks: 0, code: 0, held: 0 }, codeSearch: false, privateFiltered: 0, suppressed: 0 });
  assert.match(empty, /No new candidates\./);
  assert.match(empty, /Code search was unavailable/);
  assert.match(codeSearchNotice(false), /ZENON_DISCOVERY_TOKEN/);
  assert.match(codeSearchNotice("partial"), /stopped early/);
  assert.equal(codeSearchNotice(true), undefined);
});

function fakeApi(routes) {
  const calls = [];
  async function api(method, path, body) {
    calls.push({ method, path, body });
    for (const [pattern, answer] of routes) if (pattern === method + " " + path) return typeof answer === "function" ? answer(body) : answer;
    throw new Error("Unexpected request: " + method + " " + path);
  }
  return { api, calls };
}

const repository = "example/site";
const openPullsPath = "/repos/example/site/pulls?state=open&head=example%3Aautomation%2Frepository-candidates";
function branchRoutes(candidateRef) {
  return [
    ["GET /repos/example/site", { status: 200, data: { default_branch: "main" } }],
    ["GET /repos/example/site/git/ref/heads/main", { status: 200, data: { object: { sha: "main-sha" } } }],
    ["GET /repos/example/site/git/commits/main-sha", { status: 200, data: { tree: { sha: "main-tree" } } }],
    ["POST /repos/example/site/git/blobs", { status: 201, data: { sha: "blob-sha" } }],
    ["POST /repos/example/site/git/trees", { status: 201, data: { sha: "tree-sha" } }],
    ["POST /repos/example/site/git/commits", { status: 201, data: { sha: "commit-sha" } }],
    ["GET /repos/example/site/git/ref/heads/" + CANDIDATE_BRANCH, candidateRef],
    ["POST /repos/example/site/git/refs", { status: 201, data: {} }],
    ["PATCH /repos/example/site/git/refs/heads/" + CANDIDATE_BRANCH, { status: 200, data: {} }],
  ];
}

test("publishing creates the branch and pull request through the API", async () => {
  const { api, calls } = fakeApi([
    ["GET " + openPullsPath, { status: 200, data: [] }],
    ...branchRoutes({ status: 404, data: null }),
    ["POST /repos/example/site/pulls", { status: 201, data: { html_url: "https://github.com/example/site/pull/1" } }],
  ]);
  const result = await publishCandidates(api, repository, { content: "{}\n", report: "report", hash: "h", added: [{ name: "a/b" }] });
  assert.deepEqual(result, { action: "create", url: "https://github.com/example/site/pull/1" });
  const tree = calls.find(({ method, path }) => method === "POST" && path.endsWith("/git/trees")).body;
  assert.deepEqual(tree, { base_tree: "main-tree", tree: [{ path: "tools/zenon-repository-curation.json", mode: "100644", type: "blob", sha: "blob-sha" }] });
  assert.deepEqual(calls.find(({ path }) => path.endsWith("/git/refs")).body, { ref: "refs/heads/" + CANDIDATE_BRANCH, sha: "commit-sha" });
  assert.deepEqual(calls.find(({ method, path }) => method === "POST" && path.endsWith("/git/commits")).body, {
    message: "Add 1 repository index candidate for review", tree: "tree-sha", parents: ["main-sha"],
  });
});

test("a refused pull request leaves a ready branch and a compare link", async () => {
  const { api } = fakeApi([
    ["GET " + openPullsPath, { status: 200, data: [] }],
    ...branchRoutes({ status: 200, data: {} }),
    ["POST /repos/example/site/pulls", { status: 403, data: { message: "GitHub Actions is not permitted to create or approve pull requests." } }],
  ]);
  const result = await publishCandidates(api, repository, { content: "{}\n", report: "r", hash: "h", added: [] });
  assert.equal(result.action, "branch-only");
  assert.equal(result.url, "https://github.com/example/site/compare/main..." + CANDIDATE_BRANCH + "?expand=1");
});

test("an open pull request with manual edits gets one comment instead of a force push", async () => {
  const { api, calls } = fakeApi([
    ["GET " + openPullsPath, { status: 200, data: [{ number: 4, body: "old", html_url: "https://github.com/example/site/pull/4" }] }],
    ["GET /repos/example/site/pulls/4/commits?per_page=100", { status: 200, data: [{ author: { login: BOT_LOGIN } }, { author: { login: "edgepillar" } }] }],
    ["GET /repos/example/site/issues/4/comments?per_page=100", { status: 200, data: [] }],
    ["POST /repos/example/site/issues/4/comments", { status: 201, data: {} }],
  ]);
  const result = await publishCandidates(api, repository, { content: "{}\n", report: "<!-- candidate-set: h -->", hash: "h", added: [] });
  assert.equal(result.action, "comment");
  assert.ok(!calls.some(({ path }) => path.includes("/git/")));
});

test("candidate discovery combines forks, code search and the guard while hiding private repositories", async () => {
  const ecosystem = Array.from({ length: 21 }, (_, index) => ({
    id: 5000 + index, full_name: "zenon-network/project-" + index, private: false, fork: false, topics: [],
    pushed_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z",
  }));
  ecosystem.push({ id: 6000, full_name: "zenon-network/syrius", private: false, fork: false, topics: [], pushed_at: "2026-12-01T00:00:00Z" });
  const copied = { id: 7000, full_name: "zennonnetwork/syrius", private: false, fork: false, topics: [], pushed_at: "2026-12-01T00:00:00Z" };
  const metadata = {
    "someone/syrius": meta("someone/syrius", { isFork: true, parent: { nameWithOwner: "zenon-network/syrius" } }),
    "dev/zenon-bot": meta("dev/zenon-bot"),
    "dev/token-list": meta("dev/token-list"),
    "zennonnetwork/syrius": meta("zennonnetwork/syrius", { releases: { nodes: [{ releaseAssets: { totalCount: 4 } }] } }),
    "dev/hidden": meta("dev/hidden", { visibility: "PRIVATE" }),
    "old/closed": meta("old/closed"),
  };
  async function github(path, query) {
    if (query) {
      const data = {};
      for (const [, alias, owner, name] of query.matchAll(/(r\d+):repository\(owner:"([^"]+)",name:"([^"]+)"\)/g)) {
        const key = (owner + "/" + name).toLowerCase();
        if (query.includes("forks(")) {
          data[alias] = { forks: { nodes: key === "zenon-network/syrius" ? [{ nameWithOwner: "someone/syrius" }] : [], pageInfo: { hasNextPage: false } } };
        } else data[alias] = metadata[key] ?? null;
      }
      return { data: { data } };
    }
    const account = /^\/(?:users|orgs)\/([^/]+)\/repos/.exec(path);
    if (account) return { data: account[1] === "zenon-network" ? ecosystem : [], next: false };
    if (path.startsWith("/search/repositories?")) {
      const search = new URLSearchParams(path.split("?")[1]).get("q");
      const items = search.includes('"Network of Momentum"') || search.includes('"Zenon Network"') ? [copied] : [];
      return { data: { total_count: items.length, incomplete_results: false, items }, next: false };
    }
    if (path.startsWith("/search/code?")) {
      const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
      const items = page === 1 ? [
        { repository: { full_name: "dev/zenon-bot", private: false }, path: "src/bot.ts" },
        { repository: { full_name: "dev/token-list", private: false }, path: "tokens.json" },
        { repository: { full_name: "dev/secret-tool", private: true }, path: "src/main.go" },
        { repository: { full_name: "old/closed", private: false }, path: "src/main.go" },
      ] : [];
      return { data: { items }, next: false };
    }
    throw new Error("Unexpected request " + path);
  }
  const feed = { repositories: [...ecosystem.map((repo) => ({ name: repo.full_name, category: "core" })), { name: "zenon-network/syrius", category: "wallets" }] };
  const closedPulls = [{ body: "<!-- candidates: old/closed -->", closed_at: new Date(NOW - DAY).toISOString(), merged_at: null }];
  const result = await findCandidates({ github, curation: validateCuration(curationData()), feed, closedPulls, now: NOW });
  assert.deepEqual(result.added.map(({ name, category }) => [name, category]), [["dev/zenon-bot", "ecosystem"], ["someone/syrius", "wallets"]]);
  assert.deepEqual(result.review.map(({ name, flags }) => [name, flags]), [
    ["dev/token-list", ["code matches only in data files"]],
    ["zennonnetwork/syrius", ["non-fork copy of an official repository name", "owner name resembles zenon-network", "publishes release files"]],
  ]);
  assert.equal(result.privateFiltered, 1);
  assert.equal(result.suppressed, 1);
  assert.equal(result.codeSearch, true);
  const report = renderReport(result);
  assert.ok(!report.includes("secret-tool"));
  assert.ok(!report.includes("old/closed"));
});

test("a rate-limited code search ends only that source", async () => {
  const ecosystem = Array.from({ length: 22 }, (_, index) => ({
    id: 8000 + index, full_name: "zenon-network/project-" + index, private: false, fork: false, topics: [],
    pushed_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z",
  }));
  async function github(path, query) {
    if (query) {
      const data = {};
      for (const [, alias, owner, name] of query.matchAll(/(r\d+):repository\(owner:"([^"]+)",name:"([^"]+)"\)/g)) {
        const key = (owner + "/" + name).toLowerCase();
        if (query.includes("forks(")) {
          data[alias] = { forks: { nodes: key === "zenon-network/project-0" ? [{ nameWithOwner: "someone/project-0" }] : [], pageInfo: { hasNextPage: false } } };
        } else data[alias] = key === "someone/project-0" ? meta("someone/project-0", { isFork: true, parent: { nameWithOwner: "zenon-network/project-0" } }) : null;
      }
      return { data: { data } };
    }
    const account = /^\/(?:users|orgs)\/([^/]+)\/repos/.exec(path);
    if (account) return { data: account[1] === "zenon-network" ? ecosystem : [], next: false };
    if (path.startsWith("/search/repositories?")) return { data: { total_count: 0, incomplete_results: false, items: [] }, next: false };
    throw new Error("The main client must not run code search: " + path);
  }
  let codeRequests = 0;
  async function codeGithub() {
    codeRequests += 1;
    if (codeRequests > 1) throw new ApiError(429, true);
    return { data: { items: [] }, next: false };
  }
  const feed = { repositories: ecosystem.map((repo) => ({ name: repo.full_name, category: "core" })) };
  const result = await findCandidates({ github, codeGithub, curation: validateCuration(curationData()), feed, now: NOW });
  assert.equal(result.codeSearch, "partial");
  assert.equal(codeRequests, 2);
  assert.deepEqual(result.added.map(({ name, category }) => [name, category]), [["someone/project-0", "core"]]);
  assert.match(renderReport(result), /Code search stopped early/);
});
