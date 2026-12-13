import { createHash } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { REPOSITORY_NAME, repositoryCategory } from "../dev/feed-model.mjs";
import { ApiError, boundedJson, createGitHubClient } from "./feed-github.mjs";
import { createApi } from "./keep-workflows-active.mjs";
import { discover, isTrustedOwner, loadCuration, lookalikeReasons, validateCuration } from "./repository-discovery.mjs";

const LIVE_FEED = "https://edgepillar.com/dev/feed.json";
const CURATION_URL = new URL("./zenon-repository-curation.json", import.meta.url);
const CURATION_PATH = "tools/zenon-repository-curation.json";
export const CANDIDATE_BRANCH = "automation/repository-candidates";
export const BOT_LOGIN = "github-actions[bot]";
const PULL_TITLE = "Review repository index candidates";
const DAY_MS = 86400000;
export const MAX_ADDED = 50;
const NEW_OWNER_DAYS = 90;
const SUPPRESS_DAYS = 30;
const FORK_PAGE = 20;
const FORK_EXTRA_PAGES = 5;
const DATA_FILE = /\.(?:json|csv|tsv|txt|md|html?|xml|log|sql)$/i;
// Zenon-specific strings: token standards, embedded contract addresses, SDK dependencies and RPC methods.
export const CODE_MARKERS = [
  "zts1znnxxxxxxxxxxxxx9z4ulx",
  "zts1qsrxxxxxxxxxxxxxmrhjll",
  "z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp",
  "z1qxemdeddedxpyllarxxxxxxxxxxxxxxxsy3fmg",
  "z1qxemdeddedxsentynelxxxxxxxxxxxxxwy0r2r",
  "z1qxemdeddedxstakexxxxxxxxxxxxxxxxjv8v62",
  "z1qxemdeddedxaccelerat0rxxxxxxxxxxp4tk22",
  "z1qxemdeddedxt0kenxxxxxxxxxxxxxxxxh9amk0",
  "z1qxemdeddedxswapxxxxxxxxxxxxxxxxxxl4yww",
  "z1qxemdeddedxhtlcxxxxxxxxxxxxxxxxxygecvw",
  "z1qxemdeddedxlyquydytyxxxxxxxxxxxxflaaae",
  '"github.com/zenon-network/go-zenon" filename:go.mod',
  "znn_sdk_dart filename:pubspec.yaml",
  "znn-typescript-sdk filename:package.json",
  "znn-ts-sdk filename:package.json",
  "embedded.pillar.getAll",
  "ledger.getFrontierAccountBlock",
];

export function candidateSetHash(names) {
  const sorted = [...new Set(names.map((name) => name.toLowerCase()))].sort();
  return createHash("sha256").update(sorted.join("\n")).digest("hex").slice(0, 16);
}

export function parseCandidateBlock(body) {
  const match = /<!-- candidates: ([^>]*?) -->/.exec(body || "");
  if (!match) return [];
  return match[1].split(",").map((name) => name.trim()).filter((name) => REPOSITORY_NAME.test(name));
}

// Candidates from a candidate pull request closed without merging in the last 30 days are not proposed again.
export function suppressedCandidates(closedPulls, now) {
  const suppressed = new Set();
  for (const pull of closedPulls) {
    const closedAt = Date.parse(pull?.closed_at);
    if (pull?.merged_at || !Number.isFinite(closedAt) || now - closedAt > SUPPRESS_DAYS * DAY_MS) continue;
    for (const name of parseCandidateBlock(pull.body)) suppressed.add(name.toLowerCase());
  }
  return suppressed;
}

export function riskFlags(meta, evidence, { officialNames, now }) {
  const trusted = isTrustedOwner(meta.nameWithOwner.split("/")[0]);
  const flags = trusted ? [] : [...lookalikeReasons({ full_name: meta.nameWithOwner, fork: meta.isFork }, officialNames)];
  const ownerCreated = Date.parse(meta.owner?.createdAt);
  if (Number.isFinite(ownerCreated) && now - ownerCreated < NEW_OWNER_DAYS * DAY_MS) {
    flags.push("owner account created " + Math.max(0, Math.floor((now - ownerCreated) / DAY_MS)) + " days ago");
  }
  if (meta.releases?.nodes?.some((release) => release?.releaseAssets?.totalCount > 0)) flags.push("publishes release files");
  const onlyCode = evidence.sources.size === 1 && evidence.sources.has("code");
  if (onlyCode && evidence.paths.size && [...evidence.paths].every((path) => DATA_FILE.test(path))) {
    flags.push("code matches only in data files");
  }
  return flags;
}

export function suggestCategory(meta, categoryOf, feedCategories) {
  const parent = meta.parent?.nameWithOwner?.toLowerCase();
  if (meta.isFork && parent) {
    const inherited = categoryOf.get(parent) ?? feedCategories.get(parent);
    if (inherited) return inherited;
  }
  return repositoryCategory(meta.nameWithOwner, meta.description);
}

// Match the curation file's existing order: lowercase names compared by code unit, so "-" sorts before "_".
export function byName(a, b) {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return left < right ? -1 : left > right ? 1 : 0;
}

export function applyCandidates(data, added) {
  const next = structuredClone(data);
  for (const { name, category } of added) {
    next.include.push(name);
    (next.categories[category] ??= []).push(name);
  }
  next.include.sort(byName);
  for (const category of Object.keys(next.categories)) next.categories[category].sort(byName);
  validateCuration(next);
  return next;
}

// Decide how to treat an existing candidate pull request without overwriting anyone's edits.
export function planPullRequestUpdate({ openPull, commitAuthors = [], comments = [], hash }) {
  const marker = "<!-- candidate-set: " + hash + " -->";
  if (!openPull) return "create";
  if ((openPull.body || "").includes(marker)) return "unchanged";
  if (commitAuthors.some((login) => login !== BOT_LOGIN)) {
    return comments.some((comment) => (comment?.body || "").includes(marker)) ? "unchanged" : "comment";
  }
  return "update";
}

function cell(text) {
  return String(text ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function evidenceText(candidate) {
  const parts = [];
  if (candidate.parent) parts.push("fork of `" + candidate.parent + "`");
  if (candidate.markers.size) {
    const paths = [...candidate.paths].slice(0, 2).map((path) => "`" + path + "`").join(", ");
    parts.push(candidate.markers.size + " code marker" + (candidate.markers.size === 1 ? "" : "s") + (paths ? " in " + paths : ""));
  }
  if (candidate.heldReasons?.length) parts.push("held by the lookalike guard");
  return parts.join("; ");
}

// Code search is the only source that finds repositories by their code, so a run without it is reported as a warning.
export function codeSearchNotice(codeSearch) {
  if (codeSearch === false) {
    return "Code search was unavailable to this token, so its candidates are missing from this run."
      + " A ZENON_DISCOVERY_TOKEN secret with read-only access to public repositories enables it.";
  }
  if (codeSearch === "partial") return "Code search stopped early at its rate limit, so some of its candidates may be missing.";
}

export function renderReport({ added, review, overflow, counts, codeSearch, privateFiltered, suppressed }) {
  const lines = ["## Repository index candidates", ""];
  lines.push("Sources: " + counts.forks + " from forks of indexed repositories, " + counts.code + " from code search, "
    + counts.held + " held by the lookalike guard.");
  const notice = codeSearchNotice(codeSearch);
  if (notice) lines.push(notice);
  if (privateFiltered) lines.push(privateFiltered + " non-public repositor" + (privateFiltered === 1 ? "y was" : "ies were") + " filtered out.");
  if (suppressed) lines.push(suppressed + " candidate" + (suppressed === 1 ? " was" : "s were") + " suppressed by a recently closed pull request.");
  lines.push("");
  if (!added.length && !review.length) {
    lines.push("No new candidates.");
    return lines.join("\n") + "\n";
  }
  if (added.length) {
    lines.push("### Added to the curation file (" + added.length + ")", "",
      "| Repository | Category | Evidence | Created | Last push | Stars |", "|---|---|---|---|---|---|");
    for (const candidate of added) {
      lines.push("| [" + candidate.name + "](https://github.com/" + candidate.name + ") | " + candidate.category + " | "
        + cell(evidenceText(candidate)) + " | " + candidate.createdAt.slice(0, 10) + " | " + (candidate.pushedAt || "").slice(0, 10)
        + " | " + candidate.stars + " |");
    }
    lines.push("");
  }
  if (review.length) {
    lines.push("### Needs review, not added (" + review.length + ")", "",
      "| Repository | Suggested category | Reasons | Evidence |", "|---|---|---|---|");
    for (const candidate of review) {
      lines.push("| [" + candidate.name + "](https://github.com/" + candidate.name + ") | " + candidate.category + " | "
        + cell(candidate.flags.join("; ")) + " | " + cell(evidenceText(candidate)) + " |");
    }
    lines.push("");
  }
  if (overflow.length) {
    lines.push("Not added in this run because of the " + MAX_ADDED + "-repository limit: " + overflow.map((candidate) => candidate.name).join(", ") + ".", "");
  }
  lines.push("### How to review", "",
    "- To reject a candidate permanently, move it to `exclude` with a reason. A candidate that is only deleted is proposed again by the next run.",
    "- Closing this pull request without merging suppresses its candidates for " + SUPPRESS_DAYS + " days.",
    "- To accept a candidate from the review table, add it to `include` and to a category.",
    "");
  const names = [...added, ...review].map((candidate) => candidate.name);
  lines.push("<!-- candidates: " + names.join(", ") + " -->", "<!-- candidate-set: " + candidateSetHash(names) + " -->");
  return lines.join("\n") + "\n";
}

async function readFeed() {
  try {
    const response = await fetch(LIVE_FEED + "?candidates=" + Date.now(), { redirect: "error", signal: AbortSignal.timeout(10000) });
    if (response.ok) return await boundedJson(response);
    await response.body?.cancel();
  } catch {
    // The checked-out snapshot is the fallback.
  }
  return JSON.parse(await readFile(new URL("../dev/feed.json", import.meta.url), "utf8"));
}

function repositoryFields(name) {
  const [owner, repository] = name.split("/").map((part) => JSON.stringify(part));
  return "repository(owner:" + owner + ",name:" + repository + ")";
}

async function collectForks(github, indexedNames, known, candidate) {
  async function forkPage(name, after) {
    const query = "query{r:" + repositoryFields(name) + "{forks(first:" + FORK_PAGE + (after ? ",after:" + JSON.stringify(after) : "")
      + ",orderBy:{field:CREATED_AT,direction:DESC}){nodes{nameWithOwner} pageInfo{hasNextPage endCursor}}}}";
    return (await github("/graphql", query)).data?.data?.r?.forks;
  }
  function record(parent, forks) {
    const nodes = forks?.nodes ?? [];
    let unknown = 0;
    for (const node of nodes) {
      const name = node?.nameWithOwner;
      if (typeof name !== "string" || known.has(name.toLowerCase())) continue;
      unknown += 1;
      const entry = candidate(name);
      entry.sources.add("fork");
      entry.parent ??= parent;
    }
    return nodes.length > 0 && unknown === nodes.length && forks?.pageInfo?.hasNextPage ? forks.pageInfo.endCursor : undefined;
  }
  const batchSize = 25;
  for (let start = 0; start < indexedNames.length; start += batchSize) {
    const batch = indexedNames.slice(start, start + batchSize);
    const fields = batch.map((name, index) => "r" + index + ":" + repositoryFields(name)
      + "{forks(first:" + FORK_PAGE + ",orderBy:{field:CREATED_AT,direction:DESC}){nodes{nameWithOwner} pageInfo{hasNextPage endCursor}}}");
    const { data } = await github("/graphql", "query{" + fields.join(" ") + "}");
    for (const [index, name] of batch.entries()) {
      let cursor = record(name, data?.data?.["r" + index]?.forks);
      for (let page = 0; cursor && page < FORK_EXTRA_PAGES; page += 1) cursor = record(name, await forkPage(name, cursor));
    }
  }
}

async function collectCode(github, known, candidate) {
  const privateNames = new Set();
  let answered = 0;
  for (const marker of CODE_MARKERS) {
    for (let page = 1; page <= 10; page += 1) {
      let result;
      try {
        result = await github("/search/code?" + new URLSearchParams({ q: marker, per_page: 100, page }));
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        // Code search is a supplementary source on its own client: a refusal or rate limit ends only this source.
        console.warn("Code search stopped after " + answered + " requests: " + error.message
          + (error.detail ? " GitHub said: " + error.detail : ""));
        return { available: answered ? "partial" : false, privateNames };
      }
      answered += 1;
      const items = Array.isArray(result.data?.items) ? result.data.items : [];
      for (const item of items) {
        const name = item?.repository?.full_name;
        if (typeof name !== "string" || !REPOSITORY_NAME.test(name)) continue;
        if (item.repository.private !== false) {
          privateNames.add(name.toLowerCase());
          continue;
        }
        if (known.has(name.toLowerCase())) continue;
        const entry = candidate(name);
        entry.sources.add("code");
        entry.markers.add(marker);
        if (typeof item.path === "string") entry.paths.add(item.path);
      }
      if (!result.next || !items.length) break;
    }
  }
  return { available: true, privateNames };
}

async function loadMetadata(github, names) {
  const metadata = new Map();
  const batchSize = 25;
  for (let start = 0; start < names.length; start += batchSize) {
    const batch = names.slice(start, start + batchSize);
    const fields = batch.map((name, index) => "r" + index + ":" + repositoryFields(name)
      + "{nameWithOwner visibility isDisabled isFork isArchived description createdAt pushedAt stargazerCount parent{nameWithOwner} "
      + "owner{login ... on User{createdAt} ... on Organization{createdAt}} releases(first:10){nodes{releaseAssets{totalCount}}}}");
    const { data } = await github("/graphql", "query{" + fields.join(" ") + "}");
    for (const [index, name] of batch.entries()) metadata.set(name.toLowerCase(), data?.data?.["r" + index] ?? null);
  }
  return metadata;
}

async function phase(name, run) {
  try {
    return await run();
  } catch (error) {
    throw new Error(name + " failed: " + (error.message || "unknown error"), { cause: error });
  }
}

export async function findCandidates({ github, codeGithub = github, curation, feed, closedPulls = [], now = Date.now() }) {
  const feedCategories = new Map((feed?.repositories ?? []).map((repo) => [String(repo.name).toLowerCase(), repo.category]));
  const indexedNames = (feed?.repositories ?? []).map((repo) => repo.name).filter((name) => REPOSITORY_NAME.test(name));
  const known = new Set([...feedCategories.keys(), ...curation.reviewed, ...curation.excluded]);
  const found = new Map();
  function candidate(name) {
    const key = name.toLowerCase();
    if (!found.has(key)) found.set(key, { name, sources: new Set(), paths: new Set(), markers: new Set() });
    return found.get(key);
  }

  const discovery = await phase("Discovery", () => discover(curation, github));
  for (const { name, reasons } of discovery.held) {
    const entry = candidate(name);
    entry.sources.add("held");
    entry.heldReasons = reasons;
  }
  await phase("Fork walk", () => collectForks(github, indexedNames, known, candidate));
  const code = await phase("Code search", () => collectCode(codeGithub, known, candidate));

  const counts = { forks: 0, code: 0, held: 0 };
  for (const entry of found.values()) {
    if (entry.sources.has("fork")) counts.forks += 1;
    if (entry.sources.has("code")) counts.code += 1;
    if (entry.sources.has("held")) counts.held += 1;
  }
  const suppressedNames = suppressedCandidates(closedPulls, now);
  const names = [...found.values()].map((entry) => entry.name).filter((name) => !suppressedNames.has(name.toLowerCase()));
  const metadata = await phase("Candidate metadata", () => loadMetadata(github, names));

  const privateNames = new Set(code.privateNames);
  const accepted = [];
  const review = [];
  for (const name of names.sort(byName)) {
    const meta = metadata.get(name.toLowerCase());
    if (!meta) continue;
    if (meta.visibility !== "PUBLIC") {
      privateNames.add(name.toLowerCase());
      continue;
    }
    if (meta.isDisabled || known.has(meta.nameWithOwner.toLowerCase())) continue;
    const entry = found.get(name.toLowerCase());
    const flags = riskFlags(meta, entry, { officialNames: discovery.officialNames, now });
    const result = {
      ...entry,
      name: meta.nameWithOwner,
      category: suggestCategory(meta, curation.categoryOf, feedCategories),
      createdAt: meta.createdAt,
      pushedAt: meta.pushedAt,
      stars: meta.stargazerCount,
      flags,
    };
    (flags.length ? review : accepted).push(result);
  }
  return {
    added: accepted.slice(0, MAX_ADDED),
    overflow: accepted.slice(MAX_ADDED),
    review,
    counts,
    codeSearch: code.available,
    privateFiltered: privateNames.size,
    suppressed: [...found.keys()].filter((key) => suppressedNames.has(key)).length,
  };
}

async function readClosedPulls(github, repository) {
  const owner = repository.split("/")[0];
  const { data } = await github("/repos/" + repository + "/pulls?" + new URLSearchParams({
    state: "closed", head: owner + ":" + CANDIDATE_BRANCH, per_page: 30,
  }));
  return Array.isArray(data) ? data : [];
}

function expectStatus(result, statuses, action) {
  if (!statuses.includes(result.status)) throw new Error(action + " failed with HTTP " + result.status + ".");
  return result.data;
}

async function writeBranch(api, repository, content, message) {
  const repo = expectStatus(await api("GET", "/repos/" + repository), [200], "Reading the repository");
  const base = repo.default_branch;
  const head = expectStatus(await api("GET", "/repos/" + repository + "/git/ref/heads/" + encodeURI(base)), [200], "Reading the default branch");
  const baseCommit = expectStatus(await api("GET", "/repos/" + repository + "/git/commits/" + head.object.sha), [200], "Reading the base commit");
  const blob = expectStatus(await api("POST", "/repos/" + repository + "/git/blobs", { content, encoding: "utf-8" }), [201], "Creating the curation blob");
  const tree = expectStatus(await api("POST", "/repos/" + repository + "/git/trees", {
    base_tree: baseCommit.tree.sha,
    tree: [{ path: CURATION_PATH, mode: "100644", type: "blob", sha: blob.sha }],
  }), [201], "Creating the tree");
  const commit = expectStatus(await api("POST", "/repos/" + repository + "/git/commits", {
    message, tree: tree.sha, parents: [head.object.sha],
  }), [201], "Creating the candidate commit");
  const existing = await api("GET", "/repos/" + repository + "/git/ref/heads/" + CANDIDATE_BRANCH);
  if (existing.status === 200) {
    expectStatus(await api("PATCH", "/repos/" + repository + "/git/refs/heads/" + CANDIDATE_BRANCH, { sha: commit.sha, force: true }), [200], "Updating the candidate branch");
  } else {
    expectStatus(existing, [404], "Reading the candidate branch");
    expectStatus(await api("POST", "/repos/" + repository + "/git/refs", { ref: "refs/heads/" + CANDIDATE_BRANCH, sha: commit.sha }), [201], "Creating the candidate branch");
  }
  return base;
}

export async function publishCandidates(api, repository, { content, report, hash, added }) {
  const owner = repository.split("/")[0];
  const pulls = expectStatus(await api("GET", "/repos/" + repository + "/pulls?" + new URLSearchParams({
    state: "open", head: owner + ":" + CANDIDATE_BRANCH,
  })), [200], "Listing candidate pull requests");
  const openPull = Array.isArray(pulls) ? pulls[0] : undefined;
  let commitAuthors = [];
  let comments = [];
  if (openPull) {
    const commits = expectStatus(await api("GET", "/repos/" + repository + "/pulls/" + openPull.number + "/commits?per_page=100"), [200], "Reading pull request commits");
    commitAuthors = commits.map((commit) => commit?.author?.login ?? commit?.commit?.author?.name ?? "");
    comments = expectStatus(await api("GET", "/repos/" + repository + "/issues/" + openPull.number + "/comments?per_page=100"), [200], "Reading pull request comments");
  }
  const action = planPullRequestUpdate({ openPull, commitAuthors, comments, hash });
  if (action === "unchanged") return { action, url: openPull.html_url };
  if (action === "comment") {
    expectStatus(await api("POST", "/repos/" + repository + "/issues/" + openPull.number + "/comments", {
      body: "New candidates were found, but this branch has manual edits, so it was left unchanged.\n\n" + report,
    }), [201], "Commenting on the candidate pull request");
    return { action, url: openPull.html_url };
  }
  const message = added.length
    ? "Add " + added.length + " repository index candidate" + (added.length === 1 ? "" : "s") + " for review"
    : "List repository index candidates that need review";
  const base = await writeBranch(api, repository, content, message);
  if (action === "update") {
    expectStatus(await api("PATCH", "/repos/" + repository + "/pulls/" + openPull.number, { title: PULL_TITLE, body: report }), [200], "Updating the candidate pull request");
    return { action, url: openPull.html_url };
  }
  const created = await api("POST", "/repos/" + repository + "/pulls", { title: PULL_TITLE, head: CANDIDATE_BRANCH, base, body: report });
  if (created.status === 201) return { action, url: created.data.html_url };
  // Repositories can forbid GitHub Actions from opening pull requests; the branch is still ready for review.
  if (created.status === 403 || created.status === 422) {
    return { action: "branch-only", url: "https://github.com/" + repository + "/compare/" + base + "..." + CANDIDATE_BRANCH + "?expand=1" };
  }
  expectStatus(created, [201], "Opening the candidate pull request");
}

async function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: "string" },
      report: { type: "string" },
      write: { type: "boolean", default: false },
      publish: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const token = process.env.GH_TOKEN;
  if (!token) throw new Error("Set GH_TOKEN to search for repository candidates.");
  const repository = values.repo || process.env.GITHUB_REPOSITORY;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository || "")) throw new Error("Pass --repo owner/name or set GITHUB_REPOSITORY.");
  const dryRun = values["dry-run"];

  const client = await createGitHubClient(token, { deadlineMs: 20 * 60000 });
  const curation = await loadCuration(CURATION_URL);
  const data = JSON.parse(await readFile(CURATION_URL, "utf8"));
  const feed = await readFeed();
  // Code search gets its own client, so its rate limits cannot stop the other sources.
  const codeClient = await createGitHubClient(token, { deadlineMs: 20 * 60000 });
  const closedPulls = await phase("Reading closed candidate pull requests", () => readClosedPulls(client.github, repository));
  const result = await findCandidates({ github: client.github, codeGithub: codeClient.github, curation, feed, closedPulls });
  const report = renderReport(result);
  const names = [...result.added, ...result.review].map((candidate) => candidate.name);
  const hash = candidateSetHash(names);
  const content = JSON.stringify(applyCandidates(data, result.added), null, 2) + "\n";

  console.log(report.trim());
  // A workflow annotation shows the gap on the run page, which otherwise looks like a clean run.
  const notice = codeSearchNotice(result.codeSearch);
  if (notice && process.env.GITHUB_ACTIONS === "true") console.log("::warning::" + notice);
  if (values.report) await writeFile(values.report, report);
  if (values.write && !dryRun && result.added.length) await writeFile(CURATION_URL, content);

  let outcome = "Dry run or local run: nothing was published.";
  if (values.publish && !dryRun) {
    if (!names.length) outcome = "No candidates to publish.";
    else {
      const writeToken = process.env.GH_WRITE_TOKEN;
      if (!writeToken) throw new Error("Set GH_WRITE_TOKEN to publish candidates.");
      const published = await publishCandidates(createApi(writeToken, fetch, "edgepillar-repository-candidates"), repository, {
        content, report, hash, added: result.added,
      });
      outcome = {
        create: "Opened the candidate pull request: ",
        update: "Updated the candidate pull request: ",
        comment: "Commented on the candidate pull request, which has manual edits: ",
        unchanged: "The open candidate pull request already lists these candidates: ",
        "branch-only": "GitHub Actions may not open pull requests here. Open the prepared branch: ",
      }[published.action] + published.url;
      if (published.action === "branch-only") console.log("::warning::" + outcome);
    }
  }
  console.log(outcome);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, report + "\n" + outcome + "\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  await main().catch((error) => {
    console.error(error.message || "Candidate discovery failed.");
    process.exitCode = 1;
  });
}
