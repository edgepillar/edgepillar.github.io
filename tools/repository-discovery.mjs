import { readFile } from "node:fs/promises";
import { L2_PROJECT_ACCOUNTS, MAX_REPOSITORIES, REPOSITORY_CATEGORIES, REPOSITORY_NAME, repositoryCategory } from "../dev/feed-model.mjs";

export const ECOSYSTEM_ACCOUNTS = [...L2_PROJECT_ACCOUNTS, "zenon-network", "sol-znn", "ZenonOrg", "zenonhub-io", "hypercore-one", "zenon-tools", "Cano-Wallet", "zenon-red"];
const L2_PROJECT_OWNERS = new Set(L2_PROJECT_ACCOUNTS.map((login) => login.toLowerCase()));
export const COMMUNITY_ACCOUNTS = ["edgepillar", "0x3639", "TminusZ", "digitalSloth"];
export const COMMUNITY_PROJECTS = new Set([
  "zats", "metronom", "nomcast", "nomctl", "nom-webwallet", "bitcoin-payments-zenon",
  "syrius", "syrius-extension", "ferry-web", "orchestrator", "bridge",
]);
export const SEARCHES = [
  "topic:zenon-network", "topic:zenon", '"Network of Momentum" in:description,readme',
  '"Zenon Network" in:description,readme', "go-zenon in:name", "znn in:name",
  "syrius in:name", "zenon in:name",
];
// GitHub returns at most 1,000 search results. Newest updates come first so new repositories are always seen.
const SEARCH_PAGES = 10;
const TRUSTED_OWNERS = new Set([...ECOSYSTEM_ACCOUNTS, ...COMMUNITY_ACCOUNTS].map((login) => login.toLowerCase()));
const COMMUNITY_OWNERS = new Set(COMMUNITY_ACCOUNTS.map((login) => login.toLowerCase()));

export function isTrustedOwner(login) {
  return TRUSTED_OWNERS.has(String(login).toLowerCase());
}
const CONTEXT = /\b(?:network of momentum|zenon network|zenon ecosystem|zenon alphanet|zenon\.network|go-zenon)\b/i;
// Each znn- keyword must end at a separator, so names such as "Znn-Clicker" do not match "znn-cli".
export const KNOWN_NAME = /^(?:go[-_]zenon(?:[-_].*)?|zenon[-_](?:spv|btc|node|network|sdk|x402|light|developer|wallet|roadmap)[-_\w]*|znn[-_](?:sdk|wallet|walletapi|controller|node|cli|types|typescript|ledger|swap|php|address|pow)(?:[-_.][-\w.]*)?|awesome[-_]?zenon(?:network)?|zenonhub)$/i;

// Community accounts are trusted, so "zenon" or "znn" as a separate word in a name, description or topic is enough.
// Other accounts need the stricter rules above, because Zenon is also a common name.
const COMMUNITY_MENTION = /(?<![a-z\d])(?:zenon|znn)(?![a-z\d])/i;

export function isCommunityOwner(login) {
  return COMMUNITY_OWNERS.has(String(login).toLowerCase());
}

export function hasMetadataMatch(item, fromCommunity) {
  const name = item.full_name.split("/")[1].toLowerCase();
  const topics = Array.isArray(item.topics) ? item.topics.filter((topic) => typeof topic === "string") : [];
  return topics.includes("zenon-network")
    || CONTEXT.test(item.description || "") || CONTEXT.test(item.homepage || "")
    || KNOWN_NAME.test(name)
    || (fromCommunity && (COMMUNITY_PROJECTS.has(name)
      || [name, item.description || "", ...topics].some((text) => COMMUNITY_MENTION.test(text))));
}

export function validateCuration(data) {
  if (!Array.isArray(data?.exclude) || !Array.isArray(data.include)
    || !data.categories || typeof data.categories !== "object" || Array.isArray(data.categories)) {
    throw new Error("Invalid repository curation file.");
  }

  function repositoryKey(name) {
    if (typeof name !== "string" || !REPOSITORY_NAME.test(name)) throw new Error("Invalid curated repository name.");
    return name.toLowerCase();
  }

  const excluded = new Set(data.exclude.map((entry) => repositoryKey(entry?.name)));
  const curatedKeys = new Set(data.include.map(repositoryKey));
  if (excluded.size !== data.exclude.length || curatedKeys.size !== data.include.length
    || [...curatedKeys].some((key) => excluded.has(key))) throw new Error("Duplicate or conflicting curated repositories.");

  const categoryOf = new Map();
  const reviewedNames = [...data.include];
  for (const [category, names] of Object.entries(data.categories)) {
    if (!Object.hasOwn(REPOSITORY_CATEGORIES, category) || !Array.isArray(names)) throw new Error("Invalid curated category.");
    for (const name of names) {
      const key = repositoryKey(name);
      if (excluded.has(key) || categoryOf.has(key)) throw new Error("Duplicate or excluded repository in curated categories.");
      categoryOf.set(key, category);
      if (!curatedKeys.has(key)) reviewedNames.push(name);
    }
  }
  // Every reviewed repository is looked up directly, so search ranking never removes one from the index.
  const reviewed = new Set(reviewedNames.map((name) => name.toLowerCase()));
  return { excluded, curated: data.include, categoryOf, reviewed, reviewedNames };
}

export async function loadCuration(url = new URL("./zenon-repository-curation.json", import.meta.url)) {
  return validateCuration(JSON.parse(await readFile(url, "utf8")));
}

export function normalizeRepositoryName(name) {
  return name.toLowerCase().replace(/[_.]+/g, "-");
}

export function normalizeOwner(login) {
  return login.toLowerCase().replace(/[-_.]/g, "");
}

// Optimal string alignment distance: insertions, deletions, substitutions and adjacent swaps.
export function editDistance(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j += 1) rows[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
    }
  }
  return rows[a.length][b.length];
}

export function resemblingOwner(login, protectedOwners = [...ECOSYSTEM_ACCOUNTS, ...COMMUNITY_ACCOUNTS]) {
  if (protectedOwners.some((owner) => owner.toLowerCase() === login.toLowerCase())) return undefined;
  const normalized = normalizeOwner(login);
  return protectedOwners.find((owner) => {
    const target = normalizeOwner(owner);
    return target.length >= 6 && editDistance(normalized, target) <= 2;
  });
}

// Reasons to hold an unreviewed repository from an untrusted owner instead of indexing it automatically.
export function lookalikeReasons(item, officialNames, protectedOwners) {
  const [owner, name] = item.full_name.split("/");
  const reasons = [];
  if (item.fork !== true && officialNames.has(normalizeRepositoryName(name))) reasons.push("non-fork copy of an official repository name");
  const resembled = resemblingOwner(owner, protectedOwners);
  if (resembled) reasons.push("owner name resembles " + resembled);
  return reasons;
}

async function addCuratedRepositories(reviewedNames, candidates, add, github) {
  const pending = [];
  for (const name of reviewedNames) {
    const candidate = candidates.get(name.toLowerCase());
    if (candidate) candidate.curated = true;
    else pending.push(name);
  }

  const batchSize = 40;
  const unavailable = [];
  const limitedSourceNames = [];
  console.log("Curated discovery: " + pending.length + " repository lookups in " + Math.ceil(pending.length / batchSize) + " GraphQL batches.");
  for (let start = 0; start < pending.length; start += batchSize) {
    const batch = pending.slice(start, start + batchSize);
    const fields = batch.map((name, index) => {
      const [owner, repository] = name.split("/").map((part) => JSON.stringify(part));
      return "r" + index + ":repository(owner:" + owner + ",name:" + repository + "){databaseId nameWithOwner visibility "
        + "isPrivate isFork isArchived isDisabled description homepageUrl primaryLanguage{name} stargazerCount "
        + "pushedAt updatedAt repositoryTopics(first:20){nodes{topic{name}}}}";
    });
    try {
      const { data } = await github("/graphql", "query{" + fields.join(" ") + "}");
      if (!data?.data || typeof data.data !== "object") throw new Error("Invalid curated repository response.");
      for (const [index, name] of batch.entries()) {
        const repo = data.data["r" + index];
        if (repo?.visibility !== "PUBLIC" || repo.isPrivate || repo.isDisabled) {
          unavailable.push(name);
          continue;
        }
        add({
          id: repo.databaseId,
          full_name: repo.nameWithOwner,
          private: repo.isPrivate,
          disabled: repo.isDisabled,
          fork: repo.isFork,
          archived: repo.isArchived,
          description: repo.description,
          homepage: repo.homepageUrl,
          language: repo.primaryLanguage?.name ?? null,
          stargazers_count: repo.stargazerCount,
          pushed_at: repo.pushedAt,
          updated_at: repo.updatedAt,
          topics: repo.repositoryTopics?.nodes?.map((node) => node?.topic?.name),
        }, false, undefined, true);
      }
    } catch (error) {
      if (error.rateLimited) throw error;
      limitedSourceNames.push("Curated repository lookup batch " + (start / batchSize + 1));
    }
  }
  if (unavailable.length) console.warn("Unavailable curated repositories (" + unavailable.length + "): " + unavailable.join(", ") + ".");
  return limitedSourceNames;
}

export async function discover({ excluded, reviewedNames, categoryOf }, github) {
  const candidates = new Map();
  const limitedSourceNames = [];
  function add(item, ecosystem, search, fromCuration = false) {
    if (item?.private !== false || item.disabled || typeof item.full_name !== "string"
      || !REPOSITORY_NAME.test(item.full_name) || !Number.isSafeInteger(item.id)) return;
    const key = item.full_name.toLowerCase();
    if (excluded.has(key)) return;
    const candidate = candidates.get(key) || { item, ecosystem: false, metadata: false, curated: false, searches: new Set() };
    candidate.ecosystem ||= ecosystem;
    // Community status follows the owner, so a community repository found only by a search gets the same rules.
    candidate.metadata ||= hasMetadataMatch(item, isCommunityOwner(key.split("/")[0]));
    candidate.curated ||= fromCuration;
    if (search) candidate.searches.add(search);
    candidates.set(key, candidate);
  }

  for (const login of [...ECOSYSTEM_ACCOUNTS, ...COMMUNITY_ACCOUNTS]) {
    const priority = L2_PROJECT_OWNERS.has(login.toLowerCase());
    const endpoint = priority ? "/orgs/" + login + "/repos?type=public" : "/users/" + login + "/repos?type=owner";
    const maxPages = priority ? 10 : 2;
    try {
      for (let page = 1; page <= maxPages; page += 1) {
        const { data, next } = await github(endpoint + "&sort=pushed&per_page=100&page=" + page);
        if (!Array.isArray(data)) throw new Error("Invalid GitHub repository list.");
        data.forEach((item) => add(item, ECOSYSTEM_ACCOUNTS.includes(login)));
        if (!next) break;
        if (page === maxPages) {
          if (priority) throw new Error("The L2 organization listing did not finish.");
          limitedSourceNames.push("GitHub account: " + login);
        }
      }
    } catch (error) {
      if (priority || error.rateLimited) throw error;
      limitedSourceNames.push("GitHub account: " + login);
      console.warn("An ecosystem account could not be fully scanned.");
    }
  }

  for (const search of SEARCHES) {
    try {
      let limited = false;
      for (let page = 1; page <= SEARCH_PAGES; page += 1) {
        const query = new URLSearchParams({ q: search + " is:public fork:true", sort: "updated", order: "desc", per_page: 100, page });
        const { data, next } = await github("/search/repositories?" + query);
        if (!Array.isArray(data?.items)) throw new Error("Invalid GitHub search page.");
        data.items.forEach((item) => add(item, false, search));
        limited ||= data.incomplete_results === true || data.total_count > SEARCH_PAGES * 100;
        if (!next) break;
      }
      if (limited) limitedSourceNames.push("GitHub search: " + search);
    } catch (error) {
      if (error.rateLimited) throw error;
      limitedSourceNames.push("GitHub search: " + search);
      console.warn("Repository search could not finish: " + search + ".");
    }
  }

  limitedSourceNames.push(...await addCuratedRepositories(reviewedNames, candidates, add, github));

  const officialNames = new Set();
  for (const { item, ecosystem } of candidates.values()) {
    if (ecosystem && item.fork !== true) officialNames.add(normalizeRepositoryName(item.full_name.split("/")[1]));
  }
  const repositories = [];
  const held = [];
  for (const [key, { item, ecosystem, metadata, curated: listed, searches }] of candidates) {
    // "Network of Momentum" is the network's full name. A community account needs only that phrase in a description
    // or README; other accounts need both phrases. "Zenon Network" alone also matches profile pages and passing mentions.
    const matchesPhrases = searches.has(SEARCHES[2]) && (searches.has(SEARCHES[3]) || isCommunityOwner(key.split("/")[0]));
    if (!(ecosystem || metadata || matchesPhrases || listed)) continue;
    if (!listed && !isTrustedOwner(key.split("/")[0])) {
      const reasons = lookalikeReasons(item, officialNames);
      if (reasons.length) {
        held.push({ name: item.full_name, reasons });
        continue;
      }
    }
    const pushedAt = Date.parse(item.pushed_at);
    repositories.push({
      name: item.full_name,
      id: item.id,
      activeAt: Math.max(pushedAt || 0, Date.parse(item.updated_at) || 0),
      pushedAt: Number.isFinite(pushedAt) ? new Date(pushedAt).toISOString() : undefined,
      priority: L2_PROJECT_OWNERS.has(item.full_name.split("/")[0].toLowerCase()),
      source: ecosystem ? "ecosystem" : metadata ? "metadata" : listed ? "curated" : "search",
      category: categoryOf.get(key) ?? repositoryCategory(item.full_name, item.description),
      fork: item.fork === true,
      archived: item.archived === true,
      description: item.description,
      language: item.language,
      stars: item.stargazers_count,
    });
  }
  held.sort((a, b) => a.name.localeCompare(b.name, "en"));
  if (held.length) console.warn("Held for review: " + held.length + " (" + held.map(({ name, reasons }) => name + ": " + reasons.join("; ")).join(", ") + ").");
  else console.log("Held for review: 0.");
  repositories.sort((a, b) => Number(b.priority) - Number(a.priority) || b.activeAt - a.activeAt || a.name.localeCompare(b.name, "en"));
  if (repositories.length < 20) throw new Error("Too few public repositories were discovered.");
  if (repositories.length > MAX_REPOSITORIES) limitedSourceNames.push("Repository index size limit");
  const indexed = repositories.slice(0, MAX_REPOSITORIES);
  const indexedKeys = new Set(indexed.map((repo) => repo.name.toLowerCase()));
  console.log("Reviewed repositories outside the index: " + [...categoryOf.keys()].filter((key) => !indexedKeys.has(key)).length + ".");
  return { repositories: indexed, held, limitedSourceNames, officialNames };
}
