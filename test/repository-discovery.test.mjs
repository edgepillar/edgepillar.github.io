import assert from "node:assert/strict";
import test from "node:test";
import {
  KNOWN_NAME, discover, editDistance, hasMetadataMatch, lookalikeReasons, resemblingOwner, validateCuration,
} from "../tools/repository-discovery.mjs";

const CATEGORY_KEYS = ["core", "wallets", "tools", "data", "bridges", "l2", "research", "ecosystem"];

function curation(categories = {}, include = [], exclude = []) {
  return validateCuration({
    exclude,
    include,
    categories: Object.fromEntries(CATEGORY_KEYS.map((key) => [key, categories[key] ?? []])),
  });
}

let nextId = 1000;
function repo(fullName, extra = {}) {
  nextId += 1;
  return {
    id: nextId, full_name: fullName, private: false, disabled: false, fork: false, archived: false,
    description: null, homepage: null, topics: [], stargazers_count: 0,
    pushed_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z", ...extra,
  };
}

// A fake GitHub client that answers account listings, repository searches and reviewed-repository lookups.
function fakeGitHub({ accounts = {}, searches = {}, lookups = {} }) {
  const calls = [];
  async function github(path, query) {
    calls.push({ path, query });
    if (query) {
      const data = {};
      for (const [, alias, owner, name] of query.matchAll(/(r\d+):repository\(owner:"([^"]+)",name:"([^"]+)"\)/g)) {
        const found = lookups[(owner + "/" + name).toLowerCase()];
        data[alias] = found ? {
          databaseId: found.id, nameWithOwner: found.full_name, visibility: "PUBLIC", isPrivate: false, isFork: found.fork,
          isArchived: false, isDisabled: false, description: found.description, homepageUrl: null, primaryLanguage: null,
          stargazerCount: 0, pushedAt: found.pushed_at, updatedAt: found.updated_at, repositoryTopics: { nodes: [] },
        } : null;
      }
      return { data: { data } };
    }
    const account = /^\/(?:users|orgs)\/([^/]+)\/repos/.exec(path);
    if (account) return { data: accounts[account[1]] ?? [], next: false };
    if (path.startsWith("/search/repositories?")) {
      const params = new URLSearchParams(path.split("?")[1]);
      const search = params.get("q").replace(" is:public fork:true", "");
      const page = Number(params.get("page"));
      const answer = searches[search] ?? { items: [] };
      const total = answer.total ?? answer.items.length;
      return {
        data: { total_count: total, incomplete_results: false, items: page === 1 ? answer.items : [] },
        next: page * 100 < Math.min(total, 1000),
      };
    }
    throw new Error("Unexpected request " + path);
  }
  return { github, calls };
}

const ecosystemRepos = [
  ...Array.from({ length: 20 }, (_, index) => repo("zenon-network/project-" + index)),
  repo("zenon-network/syrius"),
  repo("zenon-network/znn_sdk_dart"),
  repo("zenonhub-io/zenonhub"),
];

test("known names end each znn- keyword at a separator", () => {
  for (const name of ["znn-cli", "znn_cli_dart", "znn-typescript-sdk", "znn_walletapi_csharp", "znn-pow-links.js", "znn_sdk_dart", "go-zenon-btc-bridge", "zenon-node-ops"]) {
    assert.ok(KNOWN_NAME.test(name), name);
  }
  for (const name of ["Znn-Clicker", "znnsdk"]) assert.ok(!KNOWN_NAME.test(name), name);
  assert.equal(hasMetadataMatch(repo("DevPieter/Znn-Clicker", { description: "A double clicker" }), false), false);
});

test("community accounts need only a separate Zenon mention in a name, description, or topic", () => {
  const engine = repo("edgepillar/ptlc-swap-engine", { description: "Offline recovery research for Zenon PTLC swaps." });
  assert.equal(hasMetadataMatch(engine, true), true);
  assert.equal(hasMetadataMatch(engine, false), false);
  assert.equal(hasMetadataMatch(repo("0x3639/zenon-monitoring", { fork: true }), true), true);
  assert.equal(hasMetadataMatch(repo("TminusZ/tools", { topics: ["zenon"] }), true), true);
  assert.equal(hasMetadataMatch(repo("TminusZ/my_znn_notes"), true), true);
  for (const unrelated of [repo("edgepillar/709632", { description: "A Taproot puzzle" }), repo("edgepillar/zenonic"), repo("edgepillar/eznn")]) {
    assert.equal(hasMetadataMatch(unrelated, true), false, unrelated.full_name);
  }
});

test("owner names one or two edits from a protected account resemble it", () => {
  assert.equal(editDistance("zennonnetwork", "zenonnetwork"), 1);
  assert.equal(editDistance("ab", "ba"), 1);
  assert.equal(resemblingOwner("zennonnetwork"), "zenon-network");
  assert.equal(resemblingOwner("zenonnetwork"), "zenon-network");
  assert.equal(resemblingOwner("hypercore0ne"), "hypercore-one");
  assert.equal(resemblingOwner("zenon-network"), undefined);
  assert.equal(resemblingOwner("ZenonOrg"), undefined);
  assert.equal(resemblingOwner("Zenon-Network-ZIPs"), undefined);
  assert.equal(resemblingOwner("lvilar"), undefined);
});

test("lookalike reasons cover copied official names and resembling owners", () => {
  const official = new Set(["syrius", "zenonhub", "znn-sdk-dart"]);
  assert.deepEqual(lookalikeReasons({ full_name: "zennonnetwork/syrius", fork: false }, official), [
    "non-fork copy of an official repository name", "owner name resembles zenon-network",
  ]);
  assert.deepEqual(lookalikeReasons({ full_name: "NosiDev/ZenonHub", fork: false }, official), ["non-fork copy of an official repository name"]);
  assert.deepEqual(lookalikeReasons({ full_name: "Syrius-Wallet/syrius", fork: true }, official), []);
  assert.deepEqual(lookalikeReasons({ full_name: "someone/syrius-tools", fork: false }, official), []);
});

test("discovery holds unreviewed lookalikes and keeps reviewed and trusted repositories", async () => {
  const copied = repo("zennonnetwork/syrius");
  const reviewedCopy = repo("lvilar/znn_sdk_dart", { description: "Zenon Network SDK" });
  const communityFork = repo("edgepillar/syrius", { fork: true });
  const { github } = fakeGitHub({
    accounts: { "zenon-network": ecosystemRepos.slice(0, 22), "zenonhub-io": [ecosystemRepos[22]], edgepillar: [communityFork] },
    searches: {
      '"Network of Momentum" in:description,readme': { items: [copied] },
      '"Zenon Network" in:description,readme': { items: [copied, reviewedCopy] },
    },
  });
  const { repositories, held, officialNames } = await discover(curation({ tools: ["lvilar/znn_sdk_dart"] }), github);
  const names = repositories.map((repository) => repository.name);
  assert.ok(officialNames.has("syrius") && officialNames.has("znn-sdk-dart"));
  assert.deepEqual(held, [{ name: "zennonnetwork/syrius", reasons: ["non-fork copy of an official repository name", "owner name resembles zenon-network"] }]);
  assert.ok(!names.includes("zennonnetwork/syrius"));
  assert.ok(names.includes("lvilar/znn_sdk_dart"));
  assert.ok(names.includes("edgepillar/syrius"));
});

test("community repositories enter with one Zenon signal, while other accounts keep the stricter rules", async () => {
  const engine = repo("edgepillar/ptlc-swap-engine", { description: "Offline recovery research for Zenon PTLC swaps." });
  const puzzle = repo("edgepillar/709632", { description: "A Taproot puzzle" });
  const readmeOnly = repo("edgepillar/notes");
  const outsiderReadme = repo("someone/notes");
  const profile = repo("0x3639/0x3639");
  // Found only by a search, beyond the account listing.
  const olderCommunity = repo("TminusZ/old-tool", { topics: ["zenon"] });
  const outsiderTopic = repo("someone/old-tool", { topics: ["zenon"] });
  const { github } = fakeGitHub({
    accounts: { "zenon-network": ecosystemRepos.slice(0, 22), edgepillar: [engine, puzzle, readmeOnly] },
    searches: {
      "topic:zenon": { items: [olderCommunity, outsiderTopic] },
      '"Network of Momentum" in:description,readme': { items: [readmeOnly, outsiderReadme] },
      '"Zenon Network" in:description,readme': { items: [profile] },
    },
  });
  const { repositories } = await discover(curation(), github);
  const names = new Set(repositories.map((repository) => repository.name));
  for (const name of ["edgepillar/ptlc-swap-engine", "edgepillar/notes", "TminusZ/old-tool"]) assert.ok(names.has(name), name);
  for (const name of ["edgepillar/709632", "someone/notes", "0x3639/0x3639", "someone/old-tool"]) assert.ok(!names.has(name), name);
  assert.equal(repositories.find((repository) => repository.name === "edgepillar/notes").source, "search");
});

test("reviewed repositories are looked up directly when searches miss them", async () => {
  const missed = repo("someone/zenon-tool-without-keywords");
  const { github, calls } = fakeGitHub({
    accounts: { "zenon-network": ecosystemRepos.slice(0, 22) },
    lookups: { "someone/zenon-tool-without-keywords": missed },
  });
  const { repositories } = await discover(curation({ data: ["someone/zenon-tool-without-keywords"] }), github);
  const found = repositories.find((repository) => repository.name === missed.full_name);
  assert.equal(found?.source, "curated");
  assert.equal(found?.category, "data");
  assert.ok(calls.some(({ query }) => query?.includes('repository(owner:"someone",name:"zenon-tool-without-keywords")')));
});

test("searches read up to ten pages newest first and flag only truncated results", async () => {
  const { github, calls } = fakeGitHub({
    accounts: { "zenon-network": ecosystemRepos.slice(0, 22) },
    searches: { "znn in:name": { items: [], total: 961 }, "zenon in:name": { items: [], total: 2765 } },
  });
  const { limitedSourceNames } = await discover(curation(), github);
  const searchCalls = calls.filter(({ path }) => path.startsWith("/search/repositories?")).map(({ path }) => new URLSearchParams(path.split("?")[1]));
  assert.ok(searchCalls.every((params) => params.get("sort") === "updated" && params.get("order") === "desc" && params.get("per_page") === "100"));
  const pages = (search) => searchCalls.filter((params) => params.get("q").startsWith(search)).length;
  assert.equal(pages("znn in:name"), 10);
  assert.equal(pages("zenon in:name"), 10);
  assert.equal(pages("syrius in:name"), 1);
  assert.deepEqual(limitedSourceNames, ["GitHub search: zenon in:name"]);
});
