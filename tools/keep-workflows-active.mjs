import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// GitHub disables scheduled workflows in public repositories after 60 days without repository activity.
// An empty commit on the default branch after 45 quiet days leaves a margin for late or skipped schedules.
export const DEFAULT_THRESHOLD_DAYS = 45;
export const KEEPALIVE_MESSAGE = "Keep scheduled workflows active";
const DAY_MS = 86400000;
const API = "https://api.github.com";
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function workflowsToEnable(workflows) {
  return workflows.filter((workflow) => workflow?.state === "disabled_inactivity");
}

export function needsKeepaliveCommit(lastCommitDate, now, thresholdDays = DEFAULT_THRESHOLD_DAYS) {
  const age = now - Date.parse(lastCommitDate);
  return Number.isFinite(age) && age >= thresholdDays * DAY_MS;
}

export function createApi(token, request = fetch, userAgent = "edgepillar-workflow-keepalive") {
  return async function api(method, path, body) {
    const response = await request(API + path, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": userAgent,
        Authorization: "Bearer " + token,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // Non-JSON bodies are only expected on errors, which callers report by status.
    }
    return { status: response.status, data };
  };
}

function expect(result, statuses, action) {
  if (!statuses.includes(result.status)) throw new Error(action + " failed with HTTP " + result.status + ".");
  return result.data;
}

export async function reenableWorkflows(api, repository, { dryRun = false } = {}) {
  const data = expect(await api("GET", "/repos/" + repository + "/actions/workflows?per_page=100"), [200], "Listing workflows");
  const workflows = Array.isArray(data?.workflows) ? data.workflows : [];
  const disabled = workflowsToEnable(workflows);
  for (const workflow of disabled) {
    if (!dryRun) {
      expect(await api("PUT", "/repos/" + repository + "/actions/workflows/" + workflow.id + "/enable"), [204], "Enabling " + workflow.path);
    }
  }
  return {
    enabled: disabled.map((workflow) => workflow.path),
    manuallyDisabled: workflows.filter((workflow) => workflow?.state === "disabled_manually").map((workflow) => workflow.path),
  };
}

export async function keepDefaultBranchActive(api, repository, { dryRun = false, thresholdDays = DEFAULT_THRESHOLD_DAYS, now = Date.now() } = {}) {
  const repo = expect(await api("GET", "/repos/" + repository), [200], "Reading the repository");
  const branch = repo?.default_branch;
  if (typeof branch !== "string" || !branch) throw new Error("The repository did not report a default branch.");
  const head = expect(await api("GET", "/repos/" + repository + "/commits/" + encodeURIComponent(branch)), [200], "Reading the default branch");
  const sha = head?.sha;
  const tree = head?.commit?.tree?.sha;
  const date = head?.commit?.committer?.date;
  if (!sha || !tree || !date) throw new Error("The default branch head is incomplete.");
  const ageDays = Math.max(0, Math.floor((now - Date.parse(date)) / DAY_MS));
  const result = { branch, ageDays, thresholdDays, needed: needsKeepaliveCommit(date, now, thresholdDays), committed: false, branchMoved: false };
  if (!result.needed || dryRun) return result;

  const commit = expect(await api("POST", "/repos/" + repository + "/git/commits", {
    message: KEEPALIVE_MESSAGE,
    tree,
    parents: [sha],
  }), [201], "Creating the keepalive commit");
  const update = await api("PATCH", "/repos/" + repository + "/git/refs/heads/" + encodeURI(branch), { sha: commit?.sha, force: false });
  // A rejected fast-forward means the branch moved after it was read, which is activity in itself.
  if (update.status === 422) return { ...result, branchMoved: true };
  expect(update, [200], "Advancing the default branch");
  return { ...result, committed: true, sha: commit.sha };
}

export function summarize({ reenable, keepalive, dryRun }) {
  const lines = ["## Scheduled workflow keepalive", ""];
  if (dryRun) lines.push("Dry run: nothing was changed.", "");
  if (reenable) {
    lines.push(reenable.enabled.length
      ? (dryRun ? "Would re-enable: " : "Re-enabled: ") + reenable.enabled.join(", ")
      : "No workflow was disabled for inactivity.");
    if (reenable.manuallyDisabled.length) lines.push("Left disabled by choice: " + reenable.manuallyDisabled.join(", "));
  }
  if (keepalive) {
    lines.push("Last commit on `" + keepalive.branch + "`: " + keepalive.ageDays + " days ago (threshold " + keepalive.thresholdDays + " days).");
    if (!keepalive.needed) lines.push("No keepalive commit needed.");
    else if (dryRun) lines.push("Would create a keepalive commit.");
    else if (keepalive.branchMoved) lines.push("The branch moved while the commit was prepared; no keepalive commit was needed.");
    else lines.push("Created keepalive commit " + keepalive.sha + ".");
  }
  return lines.join("\n") + "\n";
}

async function main() {
  const { values } = parseArgs({
    options: {
      reenable: { type: "boolean", default: false },
      keepalive: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "threshold-days": { type: "string" },
      repo: { type: "string" },
    },
  });
  const token = process.env.GH_TOKEN;
  if (!token) throw new Error("Set GH_TOKEN to run the workflow keepalive.");
  const repository = values.repo || process.env.GITHUB_REPOSITORY;
  if (!REPOSITORY.test(repository || "")) throw new Error("Pass --repo owner/name or set GITHUB_REPOSITORY.");
  const thresholdDays = values["threshold-days"] === undefined ? DEFAULT_THRESHOLD_DAYS : Number(values["threshold-days"]);
  if (!Number.isInteger(thresholdDays) || thresholdDays < 0 || thresholdDays > 59) throw new Error("Use a whole threshold from 0 to 59 days.");
  const both = !values.reenable && !values.keepalive;
  const dryRun = values["dry-run"];
  const api = createApi(token);

  const reenable = values.reenable || both ? await reenableWorkflows(api, repository, { dryRun }) : undefined;
  const keepalive = values.keepalive || both ? await keepDefaultBranchActive(api, repository, { dryRun, thresholdDays }) : undefined;
  const summary = summarize({ reenable, keepalive, dryRun });
  console.log(summary.trim());
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
