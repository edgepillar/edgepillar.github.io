import assert from "node:assert/strict";
import test from "node:test";
import {
  KEEPALIVE_MESSAGE, createApi, keepDefaultBranchActive, needsKeepaliveCommit, reenableWorkflows, summarize, workflowsToEnable,
} from "../tools/keep-workflows-active.mjs";

const DAY = 86400000;
const repository = "example/site";
const lastCommit = "2026-12-05T23:39:00Z";

function fakeApi(routes) {
  const calls = [];
  async function api(method, path, body) {
    calls.push({ method, path, body });
    const route = routes[method + " " + path];
    if (!route) throw new Error("Unexpected request: " + method + " " + path);
    return typeof route === "function" ? route(body) : route;
  }
  return { api, calls };
}

function branchRoutes(extra = {}) {
  return {
    ["GET /repos/" + repository]: { status: 200, data: { default_branch: "main" } },
    ["GET /repos/" + repository + "/commits/main"]: {
      status: 200,
      data: { sha: "head-sha", commit: { tree: { sha: "tree-sha" }, committer: { date: lastCommit } } },
    },
    ...extra,
  };
}

test("only workflows disabled for inactivity are re-enabled", () => {
  const workflows = [
    { id: 1, path: "a.yml", state: "active" },
    { id: 2, path: "b.yml", state: "disabled_inactivity" },
    { id: 3, path: "c.yml", state: "disabled_manually" },
    { id: 4, path: "d.yml", state: "disabled_fork" },
  ];
  assert.deepEqual(workflowsToEnable(workflows).map((workflow) => workflow.id), [2]);
});

test("a keepalive commit is needed from the threshold day onwards", () => {
  const last = Date.parse(lastCommit);
  assert.equal(needsKeepaliveCommit(lastCommit, last + 44 * DAY), false);
  assert.equal(needsKeepaliveCommit(lastCommit, last + 45 * DAY), true);
  assert.equal(needsKeepaliveCommit(lastCommit, last + 46 * DAY), true);
  assert.equal(needsKeepaliveCommit(lastCommit, last - DAY), false);
  assert.equal(needsKeepaliveCommit("not a date", last), false);
  assert.equal(needsKeepaliveCommit(lastCommit, last + 10 * DAY, 0), true);
});

test("re-enabling skips manually disabled workflows and writes nothing in a dry run", async () => {
  const workflows = [
    { id: 7, path: ".github/workflows/pages.yml", state: "disabled_inactivity" },
    { id: 8, path: ".github/workflows/other.yml", state: "disabled_manually" },
  ];
  const routes = {
    ["GET /repos/" + repository + "/actions/workflows?per_page=100"]: { status: 200, data: { workflows } },
    ["PUT /repos/" + repository + "/actions/workflows/7/enable"]: { status: 204, data: null },
  };
  const live = fakeApi(routes);
  assert.deepEqual(await reenableWorkflows(live.api, repository), {
    enabled: [".github/workflows/pages.yml"], manuallyDisabled: [".github/workflows/other.yml"],
  });
  assert.deepEqual(live.calls.map(({ method, path }) => method + " " + path), [
    "GET /repos/" + repository + "/actions/workflows?per_page=100",
    "PUT /repos/" + repository + "/actions/workflows/7/enable",
  ]);
  const dry = fakeApi(routes);
  await reenableWorkflows(dry.api, repository, { dryRun: true });
  assert.ok(dry.calls.every(({ method }) => method === "GET"));
});

test("a recent default branch needs no keepalive commit", async () => {
  const { api, calls } = fakeApi(branchRoutes());
  const result = await keepDefaultBranchActive(api, repository, { now: Date.parse(lastCommit) + 3 * DAY });
  assert.equal(result.needed, false);
  assert.equal(result.committed, false);
  assert.equal(result.ageDays, 3);
  assert.ok(calls.every(({ method }) => method === "GET"));
});

test("a quiet default branch gets an empty fast-forward commit", async () => {
  const { api, calls } = fakeApi(branchRoutes({
    ["POST /repos/" + repository + "/git/commits"]: { status: 201, data: { sha: "keepalive-sha" } },
    ["PATCH /repos/" + repository + "/git/refs/heads/main"]: { status: 200, data: {} },
  }));
  const result = await keepDefaultBranchActive(api, repository, { now: Date.parse(lastCommit) + 46 * DAY });
  assert.equal(result.committed, true);
  assert.equal(result.sha, "keepalive-sha");
  assert.deepEqual(calls.map(({ method, path }) => method + " " + path), [
    "GET /repos/" + repository,
    "GET /repos/" + repository + "/commits/main",
    "POST /repos/" + repository + "/git/commits",
    "PATCH /repos/" + repository + "/git/refs/heads/main",
  ]);
  assert.deepEqual(calls[2].body, { message: KEEPALIVE_MESSAGE, tree: "tree-sha", parents: ["head-sha"] });
  assert.deepEqual(calls[3].body, { sha: "keepalive-sha", force: false });
});

test("a branch that moved during the keepalive counts as active", async () => {
  const { api } = fakeApi(branchRoutes({
    ["POST /repos/" + repository + "/git/commits"]: { status: 201, data: { sha: "keepalive-sha" } },
    ["PATCH /repos/" + repository + "/git/refs/heads/main"]: { status: 422, data: { message: "Update is not a fast forward" } },
  }));
  const result = await keepDefaultBranchActive(api, repository, { now: Date.parse(lastCommit) + 50 * DAY });
  assert.equal(result.committed, false);
  assert.equal(result.branchMoved, true);
});

test("a dry run on a quiet branch reports the commit without writing", async () => {
  const { api, calls } = fakeApi(branchRoutes());
  const result = await keepDefaultBranchActive(api, repository, { dryRun: true, now: Date.parse(lastCommit) + 50 * DAY });
  assert.equal(result.needed, true);
  assert.equal(result.committed, false);
  assert.ok(calls.every(({ method }) => method === "GET"));
  assert.match(summarize({ keepalive: result, dryRun: true }), /Would create a keepalive commit/);
});

test("unexpected API responses stop the run", async () => {
  const { api } = fakeApi({ ["GET /repos/" + repository]: { status: 500, data: null } });
  await assert.rejects(keepDefaultBranchActive(api, repository), /HTTP 500/);
});

test("the API client sends authenticated JSON requests without following redirects", async () => {
  let seen;
  const api = createApi("token-value", async (url, options) => {
    seen = { url, options };
    return { status: 201, text: async () => JSON.stringify({ sha: "x" }) };
  });
  assert.deepEqual(await api("POST", "/repos/example/site/git/commits", { tree: "t" }), { status: 201, data: { sha: "x" } });
  assert.equal(seen.url, "https://api.github.com/repos/example/site/git/commits");
  assert.equal(seen.options.method, "POST");
  assert.equal(seen.options.redirect, "error");
  assert.equal(seen.options.headers.Authorization, "Bearer token-value");
  assert.equal(seen.options.headers["Content-Type"], "application/json");
  assert.equal(seen.options.body, JSON.stringify({ tree: "t" }));
});
