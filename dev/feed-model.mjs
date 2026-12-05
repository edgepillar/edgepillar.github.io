export const SCAN_MINUTES = 30;
export const WINDOW_DAYS = 14;
export const MAX_REPOSITORIES = 1000;
export const MAX_EVENTS = 720;
export const EVENT_LABELS = Object.freeze({
  push: { pushed: "Changes pushed" },
  pull: { opened: "Pull request opened", reopened: "Pull request reopened", merged: "Pull request merged", closed: "Pull request closed" },
  issue: { opened: "Issue opened", reopened: "Issue reopened", closed: "Issue closed" },
  release: { published: "Release published" },
});

export const REPOSITORY_NAME = /^[a-z\d][a-z\d-]{0,38}\/(?!(?:\.|\.\.)$)[a-z\d_.-]{1,100}$/i;
export const COMMIT_HASH = /^[a-f0-9]{40}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PRIVATE_TEXT = /@|(?:https?|file):\/\/|(?:^|[ (])(?:~\/|\/(?:Users|home|Volumes|private|tmp|var)\/|[a-z]:\\)|\b(?:gh[pousr]_|github_pat_|xox[baprs]-|sk-[a-z\d_-]{12,}|(?:bc1|tb1|z1)[a-z\d]{24,}|0x[a-f\d]{40}\b)|(?:api[-_ ]?key|password|secret|token|mnemonic|seed phrase)\s*[:=]\s*\S|\b(?:bearer\s+[a-z\d_.-]{12,}|BEGIN [A-Z ]*PRIVATE KEY)\b/i;

export function safeHeadline(value) {
  if (typeof value !== "string") return;
  const line = value.split(/[\r\n\u2028\u2029]/, 1)[0].trim().replace(/\s+/g, " ")
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, "-").replace(/\u2026/g, "...");
  if (!line || !/^[\x20-\x7e]+$/.test(line) || PRIVATE_TEXT.test(line)) return;
  return line.length > 180 ? line.slice(0, 177).trimEnd() + "..." : line;
}

function isDate(value) {
  return typeof value === "string" && ISO_DATE.test(value) && Number.isFinite(Date.parse(value));
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function parseFeed(feed) {
  if (feed?.version !== 1 || !isDate(feed.scannedAt)
    || !Array.isArray(feed.repositories) || feed.repositories.length > MAX_REPOSITORIES
    || !Array.isArray(feed.events) || feed.events.length > MAX_EVENTS
    || !isCount(feed.coverage?.scanned) || !isCount(feed.coverage?.attempted)
    || feed.coverage.scanned > feed.coverage.attempted || feed.coverage.attempted > feed.repositories.length
    || !isCount(feed.coverage?.limitedSources) || !isCount(feed.coverage?.sampledRepositories)) {
    throw new Error("Invalid activity snapshot.");
  }
  const names = new Set();
  const repositories = feed.repositories.map((repo) => {
    if (typeof repo?.name !== "string" || !REPOSITORY_NAME.test(repo.name)
      || names.has(repo.name.toLowerCase()) || !["ecosystem", "metadata", "search"].includes(repo.source)
      || typeof repo.fork !== "boolean" || typeof repo.archived !== "boolean") {
      throw new Error("Invalid repository in snapshot.");
    }
    names.add(repo.name.toLowerCase());
    return { name: repo.name, source: repo.source, fork: repo.fork, archived: repo.archived };
  });

  const ids = new Set();
  const events = feed.events.map((event) => {
    if (typeof event?.id !== "string" || !/^\d{1,24}$/.test(event.id) || ids.has(event.id)
      || typeof event.repo !== "string" || !names.has(event.repo.toLowerCase())
      || !Object.hasOwn(EVENT_LABELS, event.kind) || !Object.hasOwn(EVENT_LABELS[event.kind], event.action)
      || !isDate(event.at) || Date.parse(event.at) > Date.parse(feed.scannedAt)
      || Date.parse(event.at) < Date.parse(feed.scannedAt) - WINDOW_DAYS * 86400000) {
      throw new Error("Invalid event in snapshot.");
    }
    ids.add(event.id);
    const clean = { id: event.id, repo: event.repo, kind: event.kind, action: event.action, at: event.at };
    if (event.kind === "pull" || event.kind === "issue") {
      if (!Number.isSafeInteger(event.number) || event.number <= 0) throw new Error("Invalid event number.");
      clean.number = event.number;
    }
    if (event.kind === "push" && typeof event.sha === "string" && COMMIT_HASH.test(event.sha)) {
      clean.sha = event.sha;
    }
    const headline = safeHeadline(event.headline);
    if (headline && (event.kind === "pull" || event.kind === "issue" || clean.sha)) clean.headline = headline;
    return clean;
  });
  events.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
  const { scanned, attempted, limitedSources, sampledRepositories } = feed.coverage;
  return { version: 1, scannedAt: feed.scannedAt, coverage: { scanned, attempted, limitedSources, sampledRepositories }, repositories, events };
}

export function eventUrl(event) {
  const url = "https://github.com/" + event.repo;
  if (event.kind === "pull") return url + "/pull/" + event.number;
  if (event.kind === "issue") return url + "/issues/" + event.number;
  if (event.kind === "release") return url + "/releases";
  return event.sha ? url + "/commit/" + event.sha : url + "/activity";
}
