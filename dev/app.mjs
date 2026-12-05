import {
  EVENT_LABELS, MAX_EVENTS, REPOSITORY_CATEGORIES, SCAN_MINUTES, eventUrl, parseFeed, repositoryCategory,
} from "./feed-model.mjs?v=1f3e363035dd";
import { selectRepositories } from "../repository-order.mjs?v=0a2cd21f5140";

const byId = (id) => document.getElementById(id);
const activitySection = byId("activity");
const events = byId("events");
const search = byId("search");
const categorySelect = byId("activity-category");
const typeSelect = byId("activity-type");
const clearActivityFilters = byId("clear-activity-filters");
const copyActivityLink = byId("copy-activity-link");
const more = byId("more");
const refresh = byId("refresh");
const newEvents = byId("new-events");
const catalog = byId("catalog");
const catalogList = byId("catalog-list");
const catalogSearch = byId("catalog-search");
const catalogCategory = byId("catalog-category");
const catalogSort = byId("catalog-sort");
const clearCatalogFilters = byId("clear-catalog-filters");
const copyCatalogLink = byId("copy-catalog-link");
const catalogStatus = byId("catalog-status");
const catalogMore = byId("catalog-more");
const status = byId("feed-status");
const filterSections = {
  activity: {
    key: "momentum-falls.activity-filters",
    controls: { search, category: categorySelect, type: typeSelect },
    sharedActions: byId("activity-shared-filter-actions"),
    helpButton: byId("activity-shared-filters-trigger"),
    helpText: byId("activity-shared-filters-help"),
    saveButton: byId("save-activity-filters"),
    saveStatus: byId("activity-filter-save-status"),
  },
  catalog: {
    key: "momentum-falls.catalog-filters",
    controls: { search: catalogSearch, category: catalogCategory, sort: catalogSort },
    sharedActions: byId("catalog-shared-filter-actions"),
    helpButton: byId("catalog-shared-filters-trigger"),
    helpText: byId("catalog-shared-filters-help"),
    saveButton: byId("save-catalog-filters"),
    saveStatus: byId("catalog-filter-save-status"),
  },
};
const sectionLinks = [...document.querySelectorAll('a[href^="#"]')].map((link) => ({ link, section: link.hash.slice(1) }));
const typeButtons = [...document.querySelectorAll("[data-filter]")];
const categoryButtons = new Map();
const kinds = { push: "Push", pull: "Pull request", issue: "Issue", release: "Release" };
const sources = { ecosystem: "Ecosystem account", metadata: "Repository metadata", search: "GitHub search match" };
const utc = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
const calendar = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const count = new Intl.NumberFormat("en");
const pageSize = 8;
const catalogPageSize = 16;
const poll = 60000;
const bucket = 6 * 3600000;
let current;
let queued;
let repositories = new Map();
let filter = "all";
let category = "all";
let matches = [];
let catalogMatches = [];
let loading = false;
let lastError = false;
let sharedFilterSections = new Set();
const moreObserver = observeMore(more, appendEvents);
const catalogMoreObserver = observeMore(catalogMore, appendCatalog);

function readSavedFilterValues(key, { migrate = false } = {}) {
  let saved;
  try {
    const stored = localStorage.getItem(key);
    const previousSession = stored === null ? sessionStorage.getItem(key) : null;
    saved = JSON.parse(stored ?? previousSession);
    if (migrate) {
      if (previousSession !== null) localStorage.setItem(key, previousSession);
      sessionStorage.removeItem(key);
    }
  } catch {
    // A readable preference can still be applied if migration fails.
  }
  return saved;
}

function restoreFilterControls(key, controls) {
  return setFilterValues(controls, readSavedFilterValues(key, { migrate: true }));
}

function defaultFilterValue(control) {
  return control.type === "search" ? control.defaultValue : control.options[0].value;
}

function validatedFilterValue(control, saved) {
  if (control.type === "search" && typeof saved === "string") {
    return saved.slice(0, control.maxLength).replace(/[\r\n]/g, "");
  }
  if (control.type !== "search" && [...control.options].some((option) => option.value === saved)) return saved;
  return defaultFilterValue(control);
}

function setFilterValues(controls, values) {
  let changed = false;
  for (const [field, control] of Object.entries(controls)) {
    const value = validatedFilterValue(control, values?.[field]);
    if (control.value === value) continue;
    control.value = value;
    changed = true;
  }
  return changed;
}

function persistFilterControls(section, isDefault = false) {
  const { key, controls } = filterSections[section];
  let saved = false;
  try {
    if (isDefault) {
      localStorage.removeItem(key);
    } else {
      const values = Object.fromEntries(Object.entries(controls).map(([field, control]) => [field, control.value]));
      localStorage.setItem(key, JSON.stringify(values));
    }
    saved = true;
    sessionStorage.removeItem(key);
  } catch {
    // Filtering remains available when browser storage is blocked.
  }
  return saved;
}

function readFilterLink() {
  const [section, query] = location.hash.slice(1).split("?", 2);
  const params = new URLSearchParams(query);
  // Format 1 carries both sections. Format 2 carries the section named in the anchor.
  const format = params.get("filters");
  const scope = format === "2" && Object.hasOwn(filterSections, section) ? section : undefined;
  return { section, params, scope, allSections: format === "1" };
}

function hasLinkedFilters(link, section) {
  return link.allSections || link.scope === section;
}

function restoreLinkedFilters(section, controls, params) {
  const values = Object.fromEntries(Object.keys(controls).map((field) => [field, params.get(section + "-" + field)]));
  return setFilterValues(controls, values);
}

function syncSaveFilterButton(section) {
  const { key, controls, saveButton } = filterSections[section];
  if (!sharedFilterSections.has(section)) {
    saveButton.disabled = true;
    return;
  }
  const saved = readSavedFilterValues(key);
  saveButton.disabled = Object.entries(controls).every(([field, control]) =>
    control.value === validatedFilterValue(control, saved?.[field]));
}

function syncSharedFilterActions() {
  for (const [section, { sharedActions, saveStatus }] of Object.entries(filterSections)) {
    sharedActions.hidden = !sharedFilterSections.has(section);
    setSharedFiltersHelp(section, "closed");
    syncSaveFilterButton(section);
    saveStatus.textContent = "";
  }
}

function setSharedFiltersHelp(section, mode) {
  const { helpButton, helpText } = filterSections[section];
  const open = mode !== "closed";
  helpButton.setAttribute("aria-expanded", String(open));
  helpButton.toggleAttribute("data-help-pinned", mode === "pinned");
  helpText.hidden = !open;
}

function enableSharedFiltersHelp(section) {
  const { sharedActions, helpButton, helpText } = filterSections[section];
  const isPinned = () => helpButton.hasAttribute("data-help-pinned");
  helpButton.addEventListener("pointerenter", (event) => {
    if (event.pointerType === "mouse" && helpText.hidden) setSharedFiltersHelp(section, "preview");
  });
  sharedActions.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse" && !isPinned() && !helpButton.matches(":focus-visible")) {
      setSharedFiltersHelp(section, "closed");
    }
  });
  helpButton.addEventListener("focus", () => {
    if (helpButton.matches(":focus-visible") && helpText.hidden) setSharedFiltersHelp(section, "preview");
  });
  helpButton.addEventListener("blur", () => setSharedFiltersHelp(section, "closed"));
  helpButton.addEventListener("click", () => {
    setSharedFiltersHelp(section, isPinned() ? "closed" : "pinned");
  });
  document.addEventListener("pointerdown", (event) => {
    if (!helpButton.contains(event.target) && !helpText.contains(event.target)) setSharedFiltersHelp(section, "closed");
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") setSharedFiltersHelp(section, "closed");
  });
}

function restorePageFilters(link, initial = false) {
  const entrySections = history.state?.sharedFilterSections;
  if (Array.isArray(entrySections)) {
    sharedFilterSections = new Set(entrySections);
  } else if (link.scope) {
    sharedFilterSections.add(link.scope);
  } else {
    sharedFilterSections = new Set(link.allSections ? Object.keys(filterSections) : []);
  }

  const changedSections = new Set();
  for (const [section, { key, controls }] of Object.entries(filterSections)) {
    if (hasLinkedFilters(link, section)) {
      if (restoreLinkedFilters(section, controls, link.params)) changedSections.add(section);
    } else if (initial || !link.scope) {
      sharedFilterSections.delete(section);
      if (restoreFilterControls(key, controls)) changedSections.add(section);
    }
  }
  syncSharedFilterActions();
  return changedSections;
}

function useSavedFilters(section) {
  if (!sharedFilterSections.has(section)) return;
  const { key, controls } = filterSections[section];
  restoreFilterControls(key, controls);
  if (section === "activity") {
    syncActivityFilterButtons();
    renderEvents();
  } else {
    renderCatalog();
  }
  leaveSharedFilterView(section);
}

function leaveSharedFilterView(section) {
  sharedFilterSections.delete(section);
  syncSharedFilterActions();
  updateFilterLinks(section);
  filterSections[section].controls.search.focus({ preventScroll: true });
}

function enableSaveSharedFilters(section) {
  const { saveButton, saveStatus } = filterSections[section];
  let feedbackTimer;
  saveButton.addEventListener("click", () => {
    syncSaveFilterButton(section);
    if (saveButton.disabled) return;
    window.clearTimeout(feedbackTimer);
    if (!persistFilterControls(section)) {
      saveStatus.textContent = "Could not save filters.";
      return;
    }
    leaveSharedFilterView(section);
    saveStatus.textContent = "Filters saved.";
    feedbackTimer = window.setTimeout(() => { saveStatus.textContent = ""; }, 2500);
  });
}

function filterLinkSuffix(scope) {
  const params = new URLSearchParams({ filters: scope ? "2" : "1" });
  for (const [name, { controls }] of Object.entries(filterSections)) {
    if (scope && name !== scope) continue;
    for (const [field, control] of Object.entries(controls)) {
      if (control.value !== defaultFilterValue(control)) params.set(name + "-" + field, control.value);
    }
  }
  return "?" + params.toString();
}

function filterHistoryState() {
  // The history entry keeps track of which sections came from a shared link on reload.
  return { ...history.state, sharedFilterSections: [...sharedFilterSections] };
}

function updateFilterLinks(section, scoped = sharedFilterSections.size === 1 && sharedFilterSections.has(section)) {
  const suffix = filterLinkSuffix();
  for (const item of sectionLinks) item.link.hash = item.section + suffix;
  const hash = "#" + section + (scoped ? filterLinkSuffix(section) : suffix);
  const state = filterHistoryState();
  if (location.hash !== hash || history.state?.sharedFilterSections?.join() !== state.sharedFilterSections.join()) {
    try {
      history.replaceState(state, "", hash);
    } catch {
      // The section links still carry the current filters if history updates are restricted.
    }
  }
}

function enableCopyLink(button) {
  const label = button.textContent;
  const copyStatus = byId("copy-link-status");
  let feedbackTimer;
  let copying = false;
  button.addEventListener("click", async () => {
    if (copying) return;
    copying = true;
    window.clearTimeout(feedbackTimer);
    copyStatus.textContent = "";
    const address = new URL(location.pathname, location.origin);
    const section = button.dataset.copySection;
    address.hash = section + filterLinkSuffix(section);
    try {
      await navigator.clipboard.writeText(address.href);
      button.textContent = "Copied";
      copyStatus.textContent = "Link copied.";
    } catch {
      button.textContent = "Copy failed";
      copyStatus.textContent = "Could not copy the link.";
    }
    copying = false;
    feedbackTimer = window.setTimeout(() => { button.textContent = label; }, 2000);
  });
}

function showSection(section) {
  const target = byId(section);
  if (!target) return;
  if (target === catalog) catalog.open = true;
  target.scrollIntoView({ block: "start" });
  target.focus({ preventScroll: true });
}

function followFilterLink() {
  const link = readFilterLink();
  const changedSections = restorePageFilters(link);
  if (changedSections.has("activity")) {
    syncActivityFilterButtons();
    renderEvents();
  }
  if (changedSections.has("catalog")) renderCatalog();
  updateFilterLinks(link.section, Boolean(link.scope));
  showSection(link.section);
}

function observeMore(button, append) {
  if (typeof IntersectionObserver !== "function") return;
  return new IntersectionObserver((entries) => {
    if (!button.hidden && document.activeElement !== button && entries.some((entry) => entry.isIntersecting)) append();
  }, { rootMargin: "0px 0px 260px 0px" });
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function link(label, href, className) {
  const anchor = node("a", label, className);
  anchor.href = href;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  return anchor;
}

function time(at) {
  const result = node("time", utc.format(new Date(at)));
  result.dateTime = at;
  result.title = at + " (UTC)";
  return result;
}

function makeEvent(event) {
  const item = node("li", undefined, "event");
  const card = node("article", undefined, "card");
  card.dataset.kind = event.kind;
  const meta = node("div", undefined, "event-meta");
  const repo = link(event.repo, "https://github.com/" + event.repo, "repo-link");
  let label = kinds[event.kind];
  if (event.kind === "push" && event.sha) label = "Commit";
  if (event.kind === "pull") label = event.action === "merged" ? "Merged PR" : "PR " + event.action;
  if (event.kind === "issue") label = "Issue " + event.action;
  meta.append(node("span", label, "event-type"), repo, time(event.at));
  const title = node("h3");
  const fallback = EVENT_LABELS[event.kind][event.action] + (event.number ? " #" + event.number : "");
  const headline = link(event.headline || fallback, eventUrl(event));
  headline.append(node("span", " (opens in a new tab)", "sr-only"));
  title.append(headline);
  const detail = node("div", undefined, "event-detail");
  detail.append(title);
  if (event.sha) detail.append(node("code", event.sha.slice(0, 8), "hash"));
  if (event.headline && event.number) detail.append(node("span", "#" + event.number, "hash"));
  if (repositories.get(event.repo.toLowerCase())?.fork) detail.append(node("span", "Fork", "fork"));
  card.append(meta, detail);
  item.append(card);
  return item;
}

function makeRepositoryCard(repo, recentActivity) {
  const item = node("li", undefined, "repo-card");
  const url = "https://github.com/" + repo.name;
  const heading = node("div", undefined, "repo-card-heading");
  heading.append(link(repo.name, url, "repo-link"));
  if (repo.release) {
    const { tag, prerelease } = repo.release;
    const tagPath = tag.split("/").map(encodeURIComponent).join("/");
    const release = link((prerelease ? "Pre · " : "") + tag, url + "/releases/tag/" + tagPath, "release-tag");
    release.dataset.prerelease = String(prerelease);
    release.title = prerelease ? "GitHub pre-release" : "GitHub release";
    heading.append(release);
  }
  item.append(heading);
  if (repo.description) item.append(node("p", repo.description, "repo-description"));

  const facts = node("div", undefined, "repo-meta");
  if (repo.language) facts.append(node("span", repo.language, "repo-language"));
  if (repo.stars !== undefined) {
    const stars = node("span", undefined, "repo-stars");
    const icon = node("span", "★ ");
    icon.setAttribute("aria-hidden", "true");
    stars.append(icon, node("span", count.format(repo.stars)), node("span", " GitHub stars", "sr-only"));
    facts.append(stars);
  }
  if (recentActivity) facts.append(recentActivity);
  if (facts.childElementCount) item.append(facts);
  return item;
}

function renderActiveRepos(matches) {
  const activity = new Map();
  for (const { repo, at } of matches) {
    const key = repo.toLowerCase();
    if (!activity.has(key)) activity.set(key, { key, at, total: 0 });
    activity.get(key).total += 1;
  }
  const latest = [...activity.values()].slice(0, 4);
  byId("active-status").textContent = latest.length + " of " + count.format(activity.size);
  byId("active-repos").replaceChildren(...latest.map(({ key, at, total }) => {
    const recentActivity = node("span", undefined, "active-recency");
    recentActivity.append(node("span", count.format(total) + (total === 1 ? " event" : " events") + " · "), time(at));
    return makeRepositoryCard(repositories.get(key), recentActivity);
  }));
}

function renderEvents() {
  clearActivityFilters.disabled = search.value === "" && category === "all" && filter === "all";
  copyActivityLink.disabled = clearActivityFilters.disabled;
  if (!current) return;
  const query = search.value.trim().toLowerCase();
  matches = current.events.filter((event) => {
    const repo = event.repo.toLowerCase();
    return (category === "all" || repositories.get(repo)?.category === category)
      && (filter === "all" || event.kind === filter) && repo.includes(query);
  });
  events.replaceChildren(...matches.slice(0, pageSize).map(makeEvent));
  renderActiveRepos(matches);
  syncEventCount();
}

function applyActivityFilters() {
  const scrolledPastHeading = activitySection.getBoundingClientRect().top < 0;
  renderEvents();
  if (!sharedFilterSections.has("activity")) persistFilterControls("activity", clearActivityFilters.disabled);
  syncSaveFilterButton("activity");
  updateFilterLinks("activity");
  if (scrolledPastHeading) activitySection.scrollIntoView({ block: "start" });
}

function syncActivityFilterButtons() {
  category = categorySelect.value;
  filter = typeSelect.value;
  for (const [id, { button }] of categoryButtons) button.setAttribute("aria-pressed", String(id === category));
  for (const button of typeButtons) button.setAttribute("aria-pressed", String(button.dataset.filter === filter));
}

function selectActivityFilters(nextCategory, nextType) {
  categorySelect.value = nextCategory;
  typeSelect.value = nextType;
  syncActivityFilterButtons();
  applyActivityFilters();
}

function syncEventCount() {
  const shown = events.childElementCount;
  more.hidden = shown >= matches.length;
  moreObserver?.unobserve(more);
  if (!more.hidden) moreObserver?.observe(more);
  if (shown) status.textContent = "Showing " + count.format(shown) + " of " + count.format(matches.length) + " events · UTC";
  else status.textContent = search.value.trim() || filter !== "all" || category !== "all"
    ? "No events match these filters." : "No matching public events in this snapshot.";
}

function appendEvents(moveFocus = false) {
  const offset = events.childElementCount;
  const next = matches.slice(offset, offset + pageSize);
  if (!next.length) return;
  events.append(...next.map(makeEvent));
  syncEventCount();
  if (moveFocus) events.children[offset]?.querySelector("h3 a")?.focus();
}

function renderChart() {
  const chart = byId("chart");
  const end = Date.parse(current.scannedAt);
  const start = end - 28 * bucket;
  const series = Array.from({ length: 28 }, () => ({ push: 0, pull: 0, issue: 0, release: 0 }));
  for (const event of current.events) {
    const index = Math.min(series.length - 1, Math.floor((Date.parse(event.at) - start) / bucket));
    if (index >= 0) series[index][event.kind] += 1;
  }
  const totals = series.map((slot) => Object.values(slot).reduce((total, value) => total + value, 0));
  const peak = Math.max(...totals, 1);
  chart.replaceChildren(...series.map((slot, index) => {
    const bar = node("div", undefined, "bar");
    bar.title = utc.format(start + index * bucket) + " UTC · " + totals[index] + " events";
    for (const [kind, volume] of Object.entries(slot)) {
      if (!volume) continue;
      const segment = node("span");
      segment.dataset.kind = kind;
      segment.style.setProperty("--height", (volume / peak * 100) + "%");
      bar.append(segment);
    }
    return bar;
  }));
  const total = totals.reduce((sum, value) => sum + value, 0);
  byId("chart-summary").textContent = total + " events in the last seven days. Highest six-hour period: " + Math.max(...totals) + " events.";
  byId("chart-dates").replaceChildren(node("span", calendar.format(start)), node("span", calendar.format(end)));
}

function renderCatalog() {
  clearCatalogFilters.disabled = catalogSearch.value === "" && catalogCategory.value === "all" && catalogSort.value === "recent";
  copyCatalogLink.disabled = clearCatalogFilters.disabled;
  if (!current || !catalog.open) return;
  const query = catalogSearch.value.trim().toLowerCase();
  const group = catalogCategory.value;
  const found = [...repositories.values()].filter((repo) =>
    (group === "all" || repo.category === group) && repo.name.toLowerCase().includes(query));
  catalogMatches = selectRepositories(found, catalogSort.value, found.length);
  catalogList.replaceChildren();
  appendCatalog();
}

function applyCatalogFilters() {
  const scrolledPastHeading = catalog.getBoundingClientRect().top < 0;
  renderCatalog();
  if (!sharedFilterSections.has("catalog")) persistFilterControls("catalog", clearCatalogFilters.disabled);
  syncSaveFilterButton("catalog");
  updateFilterLinks("catalog");
  if (scrolledPastHeading) catalog.scrollIntoView({ block: "start" });
}

function appendCatalog(moveFocus = false) {
  if (!catalog.open) return;
  const offset = catalogList.childElementCount;
  const next = catalogMatches.slice(offset, offset + catalogPageSize);
  catalogList.append(...next.map((repo) => {
    const item = makeRepositoryCard(repo);
    const details = [REPOSITORY_CATEGORIES[repo.category], sources[repo.source], repo.fork && "Fork", repo.archived && "Archived"].filter(Boolean);
    item.append(node("small", details.join(" · "), "catalog-context"));
    return item;
  }));

  const shown = catalogList.childElementCount;
  const total = catalogMatches.length;
  catalogMore.hidden = shown >= total;
  catalogMoreObserver?.unobserve(catalogMore);
  catalogMoreObserver?.takeRecords();
  if (!catalogMore.hidden) catalogMoreObserver?.observe(catalogMore);
  if (!total) catalogStatus.textContent = "No repositories match these filters.";
  else if (shown === total) catalogStatus.textContent = count.format(total) + (total === 1 ? " indexed repository." : " indexed repositories.");
  else catalogStatus.textContent = "Showing " + count.format(shown) + " of " + count.format(total) + " repositories.";
  if (moveFocus) catalogList.children[offset]?.querySelector(".repo-link")?.focus();
}

function renderFreshness() {
  if (!current) return;
  const age = Date.now() - Date.parse(current.scannedAt);
  const delayed = age > SCAN_MINUTES * 2 * 60000 || lastError;
  byId("signal").dataset.state = delayed ? "delayed" : "fresh";
  byId("scan-state").textContent = lastError ? "Update check failed · showing saved snapshot"
    : delayed ? "Next GitHub scan delayed" : "Auto-refresh on · GitHub snapshot";
}

function applySnapshot(feed) {
  const firstSnapshot = !current;
  current = feed;
  queued = undefined;
  newEvents.hidden = true;
  repositories = new Map(feed.repositories.map((repo) => [
    repo.name.toLowerCase(), { ...repo, category: repositoryCategory(repo.name) },
  ]));
  const activeRepos = new Set(feed.events.map((event) => event.repo.toLowerCase()));
  const categoryCounts = { all: activeRepos.size };
  for (const repo of activeRepos) {
    const group = repositories.get(repo).category;
    categoryCounts[group] = (categoryCounts[group] || 0) + 1;
  }
  for (const [key, { badge }] of categoryButtons) badge.textContent = count.format(categoryCounts[key] || 0);
  byId("repo-count").textContent = count.format(feed.repositories.length);
  byId("active-count").textContent = count.format(activeRepos.size);
  byId("event-count").textContent = count.format(feed.events.length);
  byId("scan-time").replaceWith(Object.assign(time(feed.scannedAt), { id: "scan-time" }));
  byId("coverage-status").textContent = [
    count.format(feed.coverage.scanned) + " of " + count.format(feed.repositories.length) + " indexed repositories scanned for events.",
    feed.coverage.limitedSources ? feed.coverage.limitedSources + " discovery sources were partial." : "",
    feed.coverage.sampledRepositories ? feed.coverage.sampledRepositories + " repositories reached the event sampling limit." : "",
    feed.events.length === MAX_EVENTS ? "The feed reached its " + MAX_EVENTS + "-event display limit." : "",
  ].filter(Boolean).join(" ");
  renderFreshness();
  renderChart();
  renderEvents();
  renderCatalog();
  if (firstSnapshot && catalog.open && readFilterLink().section === "catalog") catalog.scrollIntoView({ block: "start" });
}

async function loadFeed(manual = false) {
  if (loading) return;
  loading = true;
  refresh.disabled = true;
  try {
    const response = await fetch("./feed.json?v=" + Math.floor(Date.now() / poll), {
      cache: "no-store", signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error("Snapshot request failed.");
    const feed = parseFeed(await response.json());
    lastError = false;
    if (!current) applySnapshot(feed);
    else if (feed.scannedAt > current.scannedAt && (!queued || feed.scannedAt >= queued.scannedAt)) {
      if (manual || (events.getBoundingClientRect().top >= 0 && !events.contains(document.activeElement))) applySnapshot(feed);
      else {
        const known = new Set(current.events.map((event) => event.id));
        const added = feed.events.filter((event) => !known.has(event.id)).length;
        queued = feed;
        newEvents.textContent = added ? "Show " + count.format(added) + " newly received events" : "Show latest snapshot";
        newEvents.hidden = false;
      }
    } else if (manual && queued) applySnapshot(queued);
    if (manual && current) {
      syncEventCount();
      status.textContent += " · Snapshot checked";
    }
  } catch {
    lastError = true;
    if (!current) {
      byId("scan-state").textContent = "GitHub snapshot unavailable";
      status.textContent = "The feed could not load. Try refreshing.";
    } else if (manual) {
      status.textContent = "Could not check for an update. Showing the last loaded snapshot.";
    }
  } finally {
    renderFreshness();
    refresh.disabled = false;
    loading = false;
  }
}

for (const [key, label] of Object.entries({ all: "All repos", ...REPOSITORY_CATEGORIES })) {
  const button = node("button");
  const badge = node("span", "—", "category-count");
  badge.setAttribute("aria-hidden", "true");
  badge.title = "Repositories with events in this snapshot";
  button.type = "button";
  button.setAttribute("aria-pressed", String(key === category));
  button.setAttribute("aria-controls", "events active-repos");
  button.append(node("span", label), badge);
  button.addEventListener("click", () => selectActivityFilters(key, filter));
  categoryButtons.set(key, { button, badge });
  byId("category-filters").append(button);
  categorySelect.append(new Option(label, key));
}

for (const button of typeButtons) {
  const key = button.dataset.filter;
  button.addEventListener("click", () => selectActivityFilters(category, key));
  typeSelect.append(new Option(button.textContent, key));
}
categorySelect.addEventListener("change", () => selectActivityFilters(categorySelect.value, filter));
typeSelect.addEventListener("change", () => selectActivityFilters(category, typeSelect.value));
search.addEventListener("input", applyActivityFilters);
clearActivityFilters.addEventListener("click", (event) => {
  search.value = "";
  selectActivityFilters("all", "all");
  if (event.detail === 0) search.focus({ preventScroll: true });
});
more.addEventListener("click", () => appendEvents(true));
newEvents.addEventListener("click", () => {
  if (queued) applySnapshot(queued);
  refresh.focus();
});
catalog.addEventListener("toggle", () => {
  if (catalog.open) {
    renderCatalog();
    if (readFilterLink().section === "catalog") catalog.scrollIntoView({ block: "start" });
  } else {
    catalogMoreObserver?.unobserve(catalogMore);
  }
});
for (const [key, label] of Object.entries(REPOSITORY_CATEGORIES)) {
  catalogCategory.append(new Option(label, key));
}
byId("catalog-controls").addEventListener("input", applyCatalogFilters);
clearCatalogFilters.addEventListener("click", (event) => {
  catalogSearch.value = "";
  catalogCategory.value = "all";
  catalogSort.value = "recent";
  applyCatalogFilters();
  if (event.detail === 0) catalogSearch.focus({ preventScroll: true });
});
catalogMore.addEventListener("click", () => appendCatalog(true));
for (const { link, section } of sectionLinks) {
  link.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (link.hash === location.hash) {
      showSection(section);
      return;
    }
    try {
      history.pushState(filterHistoryState(), "", link.hash);
    } catch {
      return;
    }
    event.preventDefault();
    followFilterLink();
  });
}
const initialFilterLink = readFilterLink();
restorePageFilters(initialFilterLink, true);
syncActivityFilterButtons();
renderEvents();
renderCatalog();
updateFilterLinks(initialFilterLink.section, Boolean(initialFilterLink.scope));
if (initialFilterLink.section) showSection(initialFilterLink.section);
enableCopyLink(copyActivityLink);
enableCopyLink(copyCatalogLink);
for (const section of Object.keys(filterSections)) {
  enableSharedFiltersHelp(section);
  byId("use-saved-" + section + "-filters").addEventListener("click", () => useSavedFilters(section));
  enableSaveSharedFilters(section);
}
window.addEventListener("hashchange", followFilterLink);
window.addEventListener("storage", ({ key }) => {
  for (const section of sharedFilterSections) {
    if (key === null || filterSections[section].key === key) syncSaveFilterButton(section);
  }
});
refresh.addEventListener("click", () => loadFeed(true));
document.addEventListener("visibilitychange", () => { if (!document.hidden) loadFeed(); });
window.setInterval(() => { if (!document.hidden) loadFeed(); }, poll);
loadFeed();
