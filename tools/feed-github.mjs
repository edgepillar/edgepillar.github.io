import { setTimeout as sleep } from "node:timers/promises";

const API = "https://api.github.com";
const RESERVE = { core: 30, search: 1, graphql: 20 };
// Code search has its own budget of 10 requests a minute. It is optional so the feed scan never depends on it.
const OPTIONAL_RESERVE = { code_search: 1 };
const REQUEST_INTERVAL = 200;
const SEARCH_INTERVAL = { search: 2300, code_search: 6500 };
const BUDGET_REFRESHES = { search: 4, code_search: 16 };
const MAX_API_BYTES = 8 * 1024 * 1024;

export class ApiError extends Error {
  constructor(status, rateLimited = false, retryable = false) {
    super(status ? "GitHub API returned HTTP " + status + "." : "The GitHub request budget is unavailable.");
    this.status = status;
    this.rateLimited = rateLimited;
    this.retryable = retryable;
  }
}

export async function boundedJson(response, limit = MAX_API_BYTES) {
  if (!response.body || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error("Response exceeds the feed reader limit.");
  }
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("Response exceeds the feed reader limit.");
      chunks.push(decoder.decode(value, { stream: true }));
    }
    return JSON.parse(chunks.join("") + decoder.decode());
  } finally {
    await reader.cancel();
  }
}

export async function createGitHubClient(token, { request = fetch, now = Date.now, wait = sleep, deadlineMs = 8 * 60000 } = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "edgepillar-zenon-activity",
    Authorization: "Bearer " + token,
  };
  const deadline = now() + deadlineMs;
  let nextRequest = 0;
  const nextSearch = { search: 0, code_search: 0 };
  let launchQueue = Promise.resolve();
  let throttled = false;
  const stopped = new Set();

  async function send(path, options = {}) {
    try {
      return await request(API + path, { ...options, redirect: "error", signal: AbortSignal.timeout(12000) });
    } catch {
      throw new ApiError(undefined, false, true);
    }
  }

  async function readBudgets() {
    const response = await send("/rate_limit", { headers: { ...headers, "Cache-Control": "no-cache" } });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ApiError(response.status, true);
    }
    const { resources } = await boundedJson(response);
    const budgets = {};
    for (const bucket of [...Object.keys(RESERVE), ...Object.keys(OPTIONAL_RESERVE)]) {
      const { remaining, reset } = resources?.[bucket] ?? {};
      if (!Number.isSafeInteger(remaining) || remaining < 0 || !Number.isSafeInteger(reset)) {
        if (Object.hasOwn(OPTIONAL_RESERVE, bucket)) {
          budgets[bucket] = { remaining: 0, reset: 0 };
          continue;
        }
        throw new Error("GitHub did not report the " + bucket + " API budget.");
      }
      budgets[bucket] = { remaining, reset: reset * 1000 };
    }
    return budgets;
  }

  const budgets = await readBudgets();
  const initialCoreBudget = budgets.core.remaining;
  const budgetRefreshes = { search: 0, code_search: 0 };

  async function launch(path, query, etag, bucket) {
    const delay = Math.max(nextRequest, nextSearch[bucket] ?? 0) - now();
    if (delay > 0) await wait(delay);
    if (throttled || stopped.has(bucket) || now() >= deadline) throw new ApiError(undefined, true);

    // Discovery uses each Search bucket serially. Recheck its separate minute budget only after a reset.
    // GitHub can still report the old window during the reset second, so wait past it and read again if needed.
    const reserve = RESERVE[bucket] ?? OPTIONAL_RESERVE[bucket];
    while (Object.hasOwn(BUDGET_REFRESHES, bucket) && budgets[bucket].reset && budgets[bucket].remaining <= reserve
      && budgetRefreshes[bucket] < BUDGET_REFRESHES[bucket]) {
      const resetDelay = budgets[bucket].reset - now() + 2000;
      if (resetDelay > 62000 || now() + Math.max(0, resetDelay) >= deadline) break;
      if (resetDelay > 0) await wait(resetDelay);
      budgetRefreshes[bucket] += 1;
      budgets[bucket] = (await readBudgets())[bucket];
    }

    const budget = budgets[bucket];
    if (budget.remaining <= reserve) throw new ApiError(undefined, true);
    // Reserve before sending, including requests that might return a free 304.
    budget.remaining -= 1;
    nextRequest = now() + REQUEST_INTERVAL;
    if (Object.hasOwn(SEARCH_INTERVAL, bucket)) nextSearch[bucket] = now() + SEARCH_INTERVAL[bucket];
    const requestHeaders = { ...headers };
    if (etag) requestHeaders["If-None-Match"] = etag;
    if (query) requestHeaders["Content-Type"] = "application/json";
    const pending = send(path, {
      headers: requestHeaders,
      method: query ? "POST" : "GET",
      body: query ? JSON.stringify({ query }) : undefined,
    });
    return { pending, budget };
  }

  async function github(path, query, etag) {
    const bucket = query ? "graphql" : path.startsWith("/search/code") ? "code_search" : path.startsWith("/search/") ? "search" : "core";
    const ready = launchQueue.then(() => launch(path, query, etag, bucket));
    // Space actual request starts while allowing earlier requests to finish in parallel.
    launchQueue = ready.then(() => {}, () => {});
    const { pending, budget } = await ready;
    const response = await pending;
    if (response.status === 304 && etag) budget.remaining += 1;
    const remaining = response.headers.get("x-ratelimit-remaining");
    if (remaining !== null && /^\d+$/.test(remaining)) budget.remaining = Math.min(budget.remaining, Number(remaining));
    const reset = response.headers.get("x-ratelimit-reset");
    if (reset !== null && /^\d+$/.test(reset)) budget.reset = Number(reset) * 1000;

    if (response.status === 304 && etag) return { unchanged: true };
    if (!response.ok) {
      const retryAfter = response.headers.has("retry-after");
      let rateError = "";
      if (response.status === 403 || response.status === 429) {
        rateError = await boundedJson(response, 64 * 1024).then((body) => body?.message, () => "");
      } else {
        await response.body?.cancel();
      }
      throttled ||= retryAfter || /secondary rate limit|abuse detection/i.test(rateError)
        || (response.status === 429 && remaining !== "0");
      if (remaining === "0") stopped.add(bucket);
      const limited = throttled || stopped.has(bucket) || /rate limit/i.test(rateError);
      if (limited && !Object.hasOwn(SEARCH_INTERVAL, bucket)) stopped.add(bucket);
      const error = new ApiError(response.status, limited, response.status >= 500);
      // GitHub's own explanation of a refusal, shortened to one line for logs.
      if (typeof rateError === "string") error.detail = rateError.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, 200);
      throw error;
    }
    const data = await boundedJson(response);
    if (query && data?.errors?.some((error) => error.type === "RATE_LIMITED" || /rate limit/i.test(error.message))) {
      stopped.add(bucket);
      throw new ApiError(undefined, true);
    }
    return { data, etag: response.headers.get("etag"), next: /rel="next"/.test(response.headers.get("link") || "") };
  }

  return {
    github,
    throttled: () => throttled,
    coreSpent: () => initialCoreBudget - budgets.core.remaining,
    coreRemaining: () => budgets.core.remaining,
  };
}
