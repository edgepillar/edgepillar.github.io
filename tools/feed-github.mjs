import { setTimeout as sleep } from "node:timers/promises";

const API = "https://api.github.com";
const RESERVE = { core: 30, search: 1, graphql: 20 };
const REQUEST_INTERVAL = 200;
const SEARCH_INTERVAL = 2300;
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

export async function createGitHubClient(token, { request = fetch, now = Date.now, wait = sleep } = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "edgepillar-zenon-activity",
    Authorization: "Bearer " + token,
  };
  const deadline = now() + 8 * 60000;
  let nextRequest = 0;
  let nextSearch = 0;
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
    for (const bucket of Object.keys(RESERVE)) {
      const { remaining, reset } = resources?.[bucket] ?? {};
      if (!Number.isSafeInteger(remaining) || remaining < 0 || !Number.isSafeInteger(reset)) {
        throw new Error("GitHub did not report the " + bucket + " API budget.");
      }
      budgets[bucket] = { remaining, reset: reset * 1000 };
    }
    return budgets;
  }

  const budgets = await readBudgets();
  const initialCoreBudget = budgets.core.remaining;
  let searchBudgetRefreshes = 0;

  async function launch(path, query, etag, bucket) {
    const delay = Math.max(nextRequest, bucket === "search" ? nextSearch : 0) - now();
    if (delay > 0) await wait(delay);
    if (throttled || stopped.has(bucket) || now() >= deadline) throw new ApiError(undefined, true);

    // Discovery uses Search serially. Recheck its separate minute budget only after a reset.
    if (bucket === "search" && budgets.search.remaining <= RESERVE.search && searchBudgetRefreshes < 2) {
      const resetDelay = budgets.search.reset - now() + 1000;
      if (resetDelay <= 61000 && now() + Math.max(0, resetDelay) < deadline) {
        if (resetDelay > 0) await wait(resetDelay);
        searchBudgetRefreshes += 1;
        budgets.search = (await readBudgets()).search;
      }
    }

    const budget = budgets[bucket];
    if (budget.remaining <= RESERVE[bucket]) throw new ApiError(undefined, true);
    // Reserve before sending, including requests that might return a free 304.
    budget.remaining -= 1;
    nextRequest = now() + REQUEST_INTERVAL;
    if (bucket === "search") nextSearch = now() + SEARCH_INTERVAL;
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
    const bucket = query ? "graphql" : path.startsWith("/search/") ? "search" : "core";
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
      if (limited && bucket !== "search") stopped.add(bucket);
      throw new ApiError(response.status, limited, response.status >= 500);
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
