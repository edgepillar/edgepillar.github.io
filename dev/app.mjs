import {
  EVENT_LABELS, MAX_EVENTS, REPOSITORY_CATEGORIES, VOLUME_RANGES,
  activityAutoLoadLimit, createAutoPagination, eventUrl, eventVolume, filterActivity, orderCatalog, parseFeed, repositoryEventCounts,
} from "./feed-model.mjs?v=182fd7a8886c";
import {
  SNAPSHOT_DELAYED_HOURS, appendFormattedRepoName, fetchSnapshot, formatScanTime, isSnapshotDelayed,
} from "./view-helpers.mjs?v=f5342bb9062c";
import { historicalVolume, HISTORY_DAY_MS, HISTORY_RANGES, parseHistoricalVolume } from "./volume-history.mjs?v=21b6ebac2cf0";

const byId = (id) => document.getElementById(id);
const activitySection = byId("activity");
const categoryFilters = byId("category-filters");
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
const activeMore = byId("active-more");
const chart = byId("chart");
const chartWindow = byId("chart-window");
const chartSource = byId("chart-source");
const timeZone = byId("time-zone");
const toggleRefresh = byId("toggle-refresh");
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
const primaryLinks = sectionLinks.filter(({ link }) => link.closest(".primary-nav"));
const typeButtons = [...document.querySelectorAll("[data-filter]")];
const categoryButtons = new Map();
const kinds = { push: "Push", pull: "Pull request", issue: "Issue", release: "Release" };
const sources = { ecosystem: "Ecosystem account", metadata: "Repository metadata", curated: "Curated list", search: "GitHub search match" };
const dateOptions = { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short" };
const dates = {
  utc: new Intl.DateTimeFormat("en-GB", { ...dateOptions, timeZone: "UTC" }),
  local: new Intl.DateTimeFormat("en-GB", dateOptions),
};
const calendars = {
  utc: new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }),
  local: new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }),
};
const historyDates = {
  utc: new Intl.DateTimeFormat("en-GB", { ...dateOptions, year: "numeric", timeZone: "UTC" }),
  local: new Intl.DateTimeFormat("en-GB", { ...dateOptions, year: "numeric" }),
};
const historyCalendars = {
  utc: new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }),
  local: new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }),
};
const count = new Intl.NumberFormat("en");
const pageSize = 16;
const catalogPageSize = 16;
const poll = 60000;
const activePageSize = 4;
const compactActivity = window.matchMedia("(max-width: 960px)");
const activityPagination = createAutoPagination(activityAutoLoadLimit(compactActivity.matches));
const catalogPagination = createAutoPagination();
let current;
let queued;
let historicalArchive;
let archiveRequest;
let archiveForScan;
let archiveFailed = false;
let feedValidators = {};
let repositories = new Map();
let filter = "all";
let category = "all";
let matches = [];
let catalogMatches = [];
let catalogEvents = new Map();
let loading = false;
let lastError = false;
let autoRefresh = true;
let expandedActive = false;
let suppressAutoLoad = false;
let navigationTimer;
let sharedFilterSections = new Set();
const moreObserver = observeMore(more, activityPagination, appendEvents);
const catalogMoreObserver = observeMore(catalogMore, catalogPagination, appendCatalog);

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
  const scrolledPastHeading = byId(section).getBoundingClientRect().top < 0;
  const { key, controls } = filterSections[section];
  restoreFilterControls(key, controls);
  if (section === "activity") {
    syncActivityFilterButtons();
    renderEvents();
  } else {
    renderCatalog();
  }
  leaveSharedFilterView(section, scrolledPastHeading);
}

function leaveSharedFilterView(section, focusHeading = false) {
  sharedFilterSections.delete(section);
  syncSharedFilterActions();
  updateFilterLinks(section);
  if (focusHeading) showSection(section);
  else filterSections[section].controls.search.focus({ preventScroll: true });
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

function setCurrentSection(section) {
  byId("coverage").toggleAttribute("data-navigation-target", section === "coverage");
  for (const { link, section: linkedSection } of primaryLinks) {
    if (linkedSection === section) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
}

function resumeAutoLoad() {
  window.clearTimeout(navigationTimer);
  document.removeEventListener("scrollend", resumeAutoLoad);
  suppressAutoLoad = false;
  syncObserver(moreObserver, more, activityPagination);
  syncObserver(catalogMoreObserver, catalogMore, catalogPagination);
}

function suspendAutoLoad() {
  window.clearTimeout(navigationTimer);
  suppressAutoLoad = true;
  syncObserver(moreObserver, more, activityPagination);
  syncObserver(catalogMoreObserver, catalogMore, catalogPagination);
  document.addEventListener("scrollend", resumeAutoLoad, { once: true });
  navigationTimer = window.setTimeout(resumeAutoLoad, 350);
}

function showSection(section, focus = true) {
  const target = byId(section);
  if (!target) return;
  suspendAutoLoad();
  if (target === catalog && !catalog.open) {
    catalog.open = true;
    renderCatalog();
  }
  setCurrentSection(section);
  target.scrollIntoView({ block: "start", behavior: "instant" });
  if (focus) byId(section + "-heading")?.focus({ preventScroll: true });
}

function followFilterLink() {
  const link = readFilterLink();
  if (link.section) suspendAutoLoad();
  const changedSections = restorePageFilters(link);
  if (changedSections.has("activity")) {
    syncActivityFilterButtons();
    renderEvents();
  }
  if (changedSections.has("catalog")) renderCatalog();
  updateFilterLinks(link.section, Boolean(link.scope));
  showSection(link.section);
}

function observeMore(button, pagination, append) {
  if (typeof IntersectionObserver !== "function") return;
  return new IntersectionObserver((entries) => {
    if (!suppressAutoLoad && !button.hidden && document.activeElement !== button
      && entries.some((entry) => entry.isIntersecting) && pagination.take()) append();
  }, { rootMargin: "0px 0px 260px 0px" });
}

function syncObserver(observer, button, pagination) {
  observer?.unobserve(button);
  observer?.takeRecords();
  if (!suppressAutoLoad && pagination.available && !button.hidden && (button !== catalogMore || catalog.open)) {
    observer?.observe(button);
  }
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function link(label, href, className) {
  const anchor = node("a", undefined, className);
  if (className === "repo-link") appendFormattedRepoName(anchor, label);
  else anchor.textContent = label;
  anchor.href = href;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  anchor.append(node("span", " (opens in a new tab)", "sr-only"));
  return anchor;
}

function relativeTime(at) {
  const minutes = Math.floor(Math.max(0, Date.now() - Date.parse(at)) / 60000);
  if (!minutes) return "Just now";
  if (minutes < 60) return minutes + "m ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h ago";
  return Math.floor(minutes / 1440) + "d ago";
}

function updateTime(element) {
  const formatted = dates[timeZone.value].format(Date.parse(element.dateTime));
  element.title = formatted + " · " + element.dateTime;
  if (element.hasAttribute("data-relative")) {
    element.replaceChildren(document.createTextNode(relativeTime(element.dateTime)), node("span", ", " + formatted, "sr-only"));
  } else element.textContent = element.id === "scan-time" ? formatScanTime(element.dateTime, timeZone.value) : formatted;
}

function time(at, { relative = false, id } = {}) {
  const result = node("time");
  if (id) result.id = id;
  result.dateTime = at;
  result.toggleAttribute("data-relative", relative);
  updateTime(result);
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
  if (event.number) label += "\u00a0#" + event.number;
  meta.append(node("span", label, "event-type"), repo, time(event.at, { relative: true }));
  const title = node("h3");
  const fallback = EVENT_LABELS[event.kind][event.action];
  const headline = link(event.headline || fallback, eventUrl(event));
  title.append(headline);
  const detail = node("div", undefined, "event-detail");
  detail.append(title);
  if (event.sha) detail.append(node("code", event.sha.slice(0, 8), "hash"));
  if (repositories.get(event.repo.toLowerCase())?.fork) detail.append(node("span", "Fork", "fork"));
  // The GitHub account that triggered the event sits at the edge of the card, below the time.
  if (event.actor) {
    const actor = node("span", "by ", "event-actor");
    actor.append(node("span", event.actor, "event-actor-name"));
    detail.append(actor);
  }
  card.append(meta, detail);
  item.append(card);
  return item;
}

function makeRepositoryCard(repo, fact, filterable = false) {
  const item = node("li", undefined, "repo-card");
  const url = "https://github.com/" + repo.name;
  const heading = node("div", undefined, "repo-card-heading");
  if (filterable) {
    const selected = search.value.trim().toLowerCase() === repo.name.toLowerCase();
    const filterRepo = node("button", undefined, "repo-link repo-filter");
    appendFormattedRepoName(filterRepo, repo.name);
    filterRepo.type = "button";
    filterRepo.setAttribute("aria-pressed", String(selected));
    filterRepo.setAttribute("aria-controls", "events");
    filterRepo.addEventListener("click", () => {
      search.value = selected ? "" : repo.name;
      if (!applyActivityFilters()) search.focus({ preventScroll: true });
    });
    const external = link("↗", url, "repo-external");
    external.setAttribute("aria-label", "Open " + repo.name + " on GitHub (opens in a new tab)");
    heading.append(filterRepo, external);
  } else {
    heading.append(link(repo.name, url, "repo-link"));
  }
  if (repo.release) {
    const { tag, prerelease } = repo.release;
    const tagPath = tag.split("/").map(encodeURIComponent).join("/");
    const release = link((prerelease ? "Pre · " : "") + tag, url + "/releases/tag/" + tagPath, "release-tag");
    release.dataset.prerelease = String(prerelease);
    release.title = prerelease ? "GitHub pre-release" : "GitHub release";
    heading.append(release);
  }
  item.append(heading);
  if (repo.description) {
    const description = node("p", repo.description, "repo-description");
    if (filterable) description.title = repo.description;
    item.append(description);
  }

  const facts = node("div", undefined, "repo-meta");
  if (repo.language) facts.append(node("span", repo.language, "repo-language"));
  if (repo.stars !== undefined) {
    const stars = node("span", undefined, "repo-stars");
    const icon = node("span", "★ ");
    icon.setAttribute("aria-hidden", "true");
    stars.append(icon, node("span", count.format(repo.stars)), node("span", " GitHub stars", "sr-only"));
    facts.append(stars);
  }
  if (fact) facts.append(fact);
  if (facts.childElementCount) item.append(facts);
  return item;
}

function renderActiveRepos() {
  const activity = new Map();
  for (const { repo, at } of matches) {
    const key = repo.toLowerCase();
    if (!activity.has(key)) activity.set(key, { key, at, total: 0 });
    activity.get(key).total += 1;
  }
  const latest = [...activity.values()].slice(0, expandedActive ? activity.size : activePageSize);
  byId("active-status").textContent = latest.length + " of " + count.format(activity.size);
  activeMore.hidden = activity.size <= activePageSize;
  activeMore.setAttribute("aria-expanded", String(expandedActive && !activeMore.hidden));
  activeMore.textContent = expandedActive ? "Show fewer" : "Show all active (" + count.format(activity.size) + ")";
  byId("active-repos").replaceChildren(...latest.map(({ key, at, total }) => {
    const recentActivity = node("span", undefined, "active-recency");
    recentActivity.append(node("span", count.format(total) + (total === 1 ? " event" : " events") + " · "), time(at, { relative: true }));
    return makeRepositoryCard(repositories.get(key), recentActivity, true);
  }));
}

function renderEvents() {
  clearActivityFilters.disabled = search.value === "" && category === "all" && filter === "all";
  copyActivityLink.disabled = clearActivityFilters.disabled;
  if (!current) return;
  const changed = activityPagination.setFilters(JSON.stringify([search.value, category, filter]));
  const limit = changed ? pageSize : Math.max(pageSize, events.childElementCount);
  matches = filterActivity(current.events, repositories, { category, type: filter, query: search.value });
  events.replaceChildren(...matches.slice(0, limit).map(makeEvent));
  renderActiveRepos();
  renderChart();
  syncEventCount();
}

function applyActivityFilters(focusHeading = true) {
  const scrolledPastHeading = activitySection.getBoundingClientRect().top < 0;
  setCurrentSection("activity");
  renderEvents();
  if (!sharedFilterSections.has("activity")) persistFilterControls("activity", clearActivityFilters.disabled);
  syncSaveFilterButton("activity");
  updateFilterLinks("activity");
  if (scrolledPastHeading) showSection("activity", focusHeading);
  return scrolledPastHeading;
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
  return applyActivityFilters();
}

function syncEventCount() {
  const shown = events.childElementCount;
  more.hidden = shown >= matches.length;
  syncObserver(moreObserver, more, activityPagination);
  if (shown) status.textContent = "Showing " + count.format(shown) + " of " + count.format(matches.length) + " events";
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

function loadVolumeArchive() {
  if (archiveRequest || archiveForScan === current.scannedAt) return;
  archiveForScan = current.scannedAt;
  archiveFailed = false;
  archiveRequest = fetch("./volume-history.json", {
    cache: "no-cache", redirect: "error", signal: AbortSignal.timeout(10000),
  })
    .then((response) => {
      if (!response.ok) throw new Error("Historical volume unavailable.");
      return response.json();
    })
    .then((data) => { historicalArchive = parseHistoricalVolume(data); })
    .catch(() => { archiveFailed = true; })
    .finally(() => {
      archiveRequest = undefined;
      if (HISTORY_RANGES[chartWindow.value]) renderChart();
    });
}

function renderChart() {
  const detail = byId("chart-detail");
  const historyOption = chartWindow.options[2];
  historyOption.disabled = !current.volume;
  if (historyOption.disabled && chartWindow.value === historyOption.value) chartWindow.value = "14";
  const days = Number(chartWindow.value);
  const archived = Object.hasOwn(HISTORY_RANGES, days);
  const range = VOLUME_RANGES[days];
  chartSource.hidden = !archived;
  if (archived) loadVolumeArchive();
  if (archived && !historicalArchive) {
    chart.hidden = true;
    byId("chart-dates").hidden = true;
    chartSource.textContent = "Source: GitHub public events";
    const message = archiveFailed ? "Historical activity is temporarily unavailable." : "Loading historical activity…";
    byId("chart-summary").textContent = message;
    detail.textContent = message;
    return;
  }
  const end = archived ? Date.now() : Date.parse(current.scannedAt);
  const controls = { query: search.value, category, type: filter };
  const series = archived ? historicalVolume(historicalArchive, repositories, controls, days, end)
    : eventVolume(current, repositories, controls, days);
  const total = series.reduce((sum, slot) => sum + slot.total, 0);
  const peak = Math.max(...series.map((slot) => slot.total));
  const filtered = Boolean(search.value.trim()) || category !== "all" || filter !== "all";
  const eventCount = (value) => count.format(value) + (value === 1 ? " event" : " events");
  const windowLabel = " in the last " + days + " days" + (filtered ? " with the current filters" : "");
  const intervalLabel = archived ? HISTORY_RANGES[days] + "-day" : range.interval;
  const totalLabel = count.format(total) + (archived ? " observed" : "") + (total === 1 ? " event" : " events");
  const date = archived ? historyDates[timeZone.value] : dates[timeZone.value];
  if (archived) {
    const sampled = series.reduce((sum, slot) => sum + slot.sampledMs, 0) / HISTORY_DAY_MS;
    const measured = sampled > 0 && sampled < 1 ? "Less than 1 day" : count.format(Math.round(sampled)) + " of " + days + " days";
    const lastSample = historicalArchive.windows.at(-1)?.[1];
    chartSource.textContent = measured + " sampled from GitHub public events."
      + (lastSample === undefined ? "" : " Latest sample: " + date.format(lastSample) + ".")
      + (sampled < days ? " Striped intervals have missing data." : "");
  }
  byId("chart-summary").textContent = totalLabel + windowLabel + ". Peak " + intervalLabel + " interval: " + eventCount(peak) + "."
    + (archived ? " " + chartSource.textContent : "");
  chart.hidden = !archived && !total;
  byId("chart-dates").hidden = chart.hidden;
  if (chart.hidden) {
    chart.replaceChildren();
    detail.textContent = eventCount(0) + windowLabel + ".";
    return;
  }

  const svg = "http://www.w3.org/2000/svg";
  detail.textContent = totalLabel + windowLabel + ".";
  chart.replaceChildren(...series.map((slot) => {
    const bar = node("button", undefined, "bar");
    bar.type = "button";
    const missing = archived && !slot.sampledMs && !slot.total;
    const partial = archived && !missing && slot.sampledMs < slot.end - slot.start;
    if (missing || partial) bar.dataset.coverage = missing ? "missing" : "partial";
    const availability = missing ? "No GitHub data" : eventCount(slot.total) + (partial ? " observed · partial coverage" : "");
    bar.setAttribute("aria-label", date.format(slot.start) + ": " + availability);
    bar.setAttribute("aria-pressed", "false");
    const graphic = document.createElementNS(svg, "svg");
    graphic.setAttribute("viewBox", "0 0 10 100");
    graphic.setAttribute("preserveAspectRatio", "none");
    graphic.setAttribute("aria-hidden", "true");
    let y = 100;
    const segments = missing ? [] : slot.total ? Object.entries(slot.kinds) : [["empty", 0]];
    for (const [kind, volume] of segments) {
      if (!volume && kind !== "empty") continue;
      const height = volume ? volume * 100 / peak : 2;
      y -= height;
      const segment = document.createElementNS(svg, "rect");
      segment.setAttribute("data-kind", kind);
      segment.setAttribute("y", y.toFixed(3));
      segment.setAttribute("width", "10");
      segment.setAttribute("height", height.toFixed(3));
      graphic.append(segment);
    }
    bar.append(graphic);
    const interval = date.format(slot.start) + " – " + date.format(archived ? slot.end : slot.start + range.bucketMs);
    const breakdown = Object.entries(slot.kinds).map(([kind, value]) => kinds[kind] + " " + count.format(value)).join(" · ");
    const show = () => {
      const message = interval + ": " + availability + (missing ? "" : " · " + breakdown);
      if (detail.textContent !== message) detail.textContent = message;
    };
    bar.addEventListener("pointerenter", (event) => { if (event.pointerType === "mouse") show(); });
    bar.addEventListener("focus", show);
    bar.addEventListener("click", () => {
      chart.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
      bar.setAttribute("aria-pressed", "true");
      show();
    });
    return bar;
  }));
  const calendar = archived ? historyCalendars[timeZone.value] : calendars[timeZone.value];
  byId("chart-dates").replaceChildren(node("span", calendar.format(series[0].start)),
    node("span", calendar.format(end)));
}

function enableChartScrubbing() {
  let pointerId;
  function selectAt(clientX) {
    const { left, width } = chart.getBoundingClientRect();
    const size = chart.childElementCount;
    if (!width || !size) return;
    const index = Math.max(0, Math.min(size - 1, Math.floor((clientX - left) / width * size)));
    const bar = chart.children[index];
    if (bar.getAttribute("aria-pressed") !== "true") bar.click();
  }
  chart.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !event.isPrimary) return;
    pointerId = event.pointerId;
    if (event.pointerType !== "mouse") {
      chart.setPointerCapture(pointerId);
      selectAt(event.clientX);
    }
  });
  chart.addEventListener("pointermove", (event) => {
    if (event.pointerId === pointerId) selectAt(event.clientX);
  });
  function end(event) {
    if (event.pointerId === pointerId) pointerId = undefined;
  }
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  chart.addEventListener("lostpointercapture", end);
}

function renderCatalog() {
  clearCatalogFilters.disabled = catalogSearch.value === "" && catalogCategory.value === "all" && catalogSort.value === "recent";
  copyCatalogLink.disabled = clearCatalogFilters.disabled;
  if (!current || !catalog.open) return;
  const changed = catalogPagination.setFilters(JSON.stringify([catalogSearch.value, catalogCategory.value, catalogSort.value]));
  const limit = changed ? catalogPageSize : Math.max(catalogPageSize, catalogList.childElementCount);
  const query = catalogSearch.value.trim().toLowerCase();
  const group = catalogCategory.value;
  const found = [...repositories.values()].filter((repo) =>
    (group === "all" || repo.category === group) && repo.name.toLowerCase().includes(query));
  catalogMatches = orderCatalog(found, catalogSort.value, catalogEvents);
  catalogList.replaceChildren();
  appendCatalog(false, limit);
}

function applyCatalogFilters(focusHeading = true) {
  const scrolledPastHeading = catalog.getBoundingClientRect().top < 0;
  setCurrentSection("catalog");
  renderCatalog();
  if (!sharedFilterSections.has("catalog")) persistFilterControls("catalog", clearCatalogFilters.disabled);
  syncSaveFilterButton("catalog");
  updateFilterLinks("catalog");
  if (scrolledPastHeading) showSection("catalog", focusHeading);
  return scrolledPastHeading;
}

// The value the index is ordered by. Stars are always shown, and the name needs no extra fact.
function catalogFact(repo) {
  const timed = (label, at) => {
    const fact = node("span", label, "active-recency");
    fact.append(time(at, { relative: true }));
    return fact;
  };
  if (catalogSort.value === "recent" && repo.pushedAt) return timed("Pushed ", repo.pushedAt);
  if (catalogSort.value === "release" && repo.release) return timed("Released ", repo.release.publishedAt);
  const total = catalogEvents.get(repo.name.toLowerCase());
  if (catalogSort.value === "active" && total) {
    return node("span", count.format(total) + (total === 1 ? " event" : " events") + " in 14 days", "active-recency");
  }
}

function appendCatalog(moveFocus = false, limit = catalogPageSize) {
  if (!catalog.open) return;
  const offset = catalogList.childElementCount;
  const next = catalogMatches.slice(offset, offset + limit);
  catalogList.append(...next.map((repo) => {
    const item = makeRepositoryCard(repo, catalogFact(repo));
    const details = [REPOSITORY_CATEGORIES[repo.category], sources[repo.source], repo.fork && "Fork", repo.archived && "Archived"].filter(Boolean);
    item.append(node("small", details.join(" · "), "catalog-context"));
    return item;
  }));

  const shown = catalogList.childElementCount;
  const total = catalogMatches.length;
  catalogMore.hidden = shown >= total;
  syncObserver(catalogMoreObserver, catalogMore, catalogPagination);
  if (!total) catalogStatus.textContent = "No repositories match these filters.";
  else if (shown === total) catalogStatus.textContent = count.format(total) + (total === 1 ? " indexed repository." : " indexed repositories.");
  else catalogStatus.textContent = "Showing " + count.format(shown) + " of " + count.format(total) + " repositories.";
  if (moveFocus) catalogList.children[offset]?.querySelector(".repo-link")?.focus();
}

function renderFreshness() {
  if (!current) return;
  const delayed = isSnapshotDelayed(current.scannedAt, Date.now(), lastError);
  byId("signal").dataset.state = delayed ? "delayed" : "fresh";
  const state = byId("scan-state");
  const message = lastError ? "Update check failed · showing saved snapshot"
    : delayed ? "No GitHub scan in over " + SNAPSHOT_DELAYED_HOURS + " hours" : "GitHub snapshot";
  if (state.textContent !== message) state.textContent = message;
}

function renderCoverage(coverage) {
  const details = byId("coverage-details");
  const target = byId("coverage-limits");
  const groups = [
    ["Partial discovery sources", coverage.limitedSourceNames, coverage.limitedSources],
    ["Repositories at the event sampling limit", coverage.sampledRepositoryNames, coverage.sampledRepositories],
  ];
  target.replaceChildren();
  for (const [label, names, total] of groups) {
    if (!total) continue;
    target.append(node("h3", label));
    if (names?.length) {
      const list = node("ul");
      list.append(...names.map((name) => node("li", name)));
      target.append(list);
    }
    if ((names?.length ?? 0) < total) {
      target.append(node("p", "Details are unavailable for " + count.format(total - (names?.length ?? 0)) + "."));
    }
  }
  details.hidden = !target.childElementCount;
}

function applySnapshot(feed) {
  const firstSnapshot = !current;
  current = feed;
  queued = undefined;
  newEvents.hidden = true;
  repositories = new Map(feed.repositories.map((repo) => [repo.name.toLowerCase(), repo]));
  catalogEvents = repositoryEventCounts(feed);
  const activeRepos = new Set(feed.events.map((event) => event.repo.toLowerCase()));
  const categoryCounts = { all: activeRepos.size };
  for (const repo of activeRepos) {
    const group = repositories.get(repo).category;
    categoryCounts[group] = (categoryCounts[group] || 0) + 1;
  }
  for (const [key, { badge }] of categoryButtons) badge.textContent = count.format(categoryCounts[key] || 0);
  syncControlsOffset();
  byId("repo-count").textContent = count.format(feed.repositories.length);
  byId("active-count").textContent = count.format(activeRepos.size);
  byId("event-count").textContent = count.format(feed.events.length);
  byId("scan-time").replaceWith(time(feed.scannedAt, { id: "scan-time" }));
  byId("coverage-status").textContent = [
    count.format(feed.coverage.scanned) + " of " + count.format(feed.repositories.length) + " indexed repositories scanned for events.",
    feed.coverage.limitedSources ? feed.coverage.limitedSources + " discovery sources were partial." : "",
    feed.coverage.sampledRepositories ? feed.coverage.sampledRepositories + " repositories reached the event sampling limit." : "",
    feed.events.length === MAX_EVENTS ? "The feed reached its " + MAX_EVENTS + "-event display limit." : "",
  ].filter(Boolean).join(" ");
  renderCoverage(feed.coverage);
  renderFreshness();
  const initialSection = firstSnapshot && readFilterLink().section;
  if (initialSection === "catalog" || initialSection === "coverage") suspendAutoLoad();
  renderEvents();
  renderCatalog();
  if (initialSection === "catalog" || initialSection === "coverage") showSection(initialSection, false);
}

async function loadFeed(manual = false) {
  if (loading) return;
  loading = true;
  refresh.disabled = true;
  try {
    const response = await fetchSnapshot(feedValidators, manual);
    if (response.status === 304 && current) {
      lastError = false;
      return;
    }
    if (!response.ok) throw new Error("Snapshot request failed.");
    const feed = parseFeed(await response.json());
    feedValidators = { etag: response.headers.get("ETag"), lastModified: response.headers.get("Last-Modified") };
    lastError = false;
    if (!current) applySnapshot(feed);
    else if (feed.scannedAt > current.scannedAt && (!queued || feed.scannedAt >= queued.scannedAt)) {
      if (manual || (events.getBoundingClientRect().top >= 0 && !activitySection.contains(document.activeElement)
        && !catalog.contains(document.activeElement))) applySnapshot(feed);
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
  categoryFilters.append(button);
  categorySelect.append(new Option(label, key));
}

for (const button of typeButtons) {
  const key = button.dataset.filter;
  button.addEventListener("click", () => selectActivityFilters(category, key));
  typeSelect.append(new Option(button.textContent, key));
}
categorySelect.addEventListener("change", () => selectActivityFilters(categorySelect.value, filter));
typeSelect.addEventListener("change", () => selectActivityFilters(category, typeSelect.value));
chartWindow.addEventListener("change", () => {
  if (archiveFailed) archiveForScan = undefined;
  if (current) renderChart();
});
search.addEventListener("input", () => applyActivityFilters(false));
activeMore.addEventListener("click", () => {
  expandedActive = !expandedActive;
  renderActiveRepos();
});
clearActivityFilters.addEventListener("click", (event) => {
  search.value = "";
  if (!selectActivityFilters("all", "all") && event.detail === 0) search.focus({ preventScroll: true });
});
more.addEventListener("click", () => appendEvents(true));
newEvents.addEventListener("click", () => {
  if (queued) applySnapshot(queued);
  refresh.focus();
});
catalog.addEventListener("toggle", () => {
  if (catalog.open) {
    renderCatalog();
    if (catalog.contains(document.activeElement)) setCurrentSection("catalog");
  } else {
    syncObserver(catalogMoreObserver, catalogMore, catalogPagination);
    if (primaryLinks.some(({ link, section }) => section === "catalog" && link.hasAttribute("aria-current"))) {
      setCurrentSection("coverage");
    }
  }
});
for (const [key, label] of Object.entries(REPOSITORY_CATEGORIES)) {
  catalogCategory.append(new Option(label, key));
}
byId("catalog-controls").addEventListener("input", (event) => applyCatalogFilters(event.target !== catalogSearch));
clearCatalogFilters.addEventListener("click", (event) => {
  catalogSearch.value = "";
  catalogCategory.value = "all";
  catalogSort.value = "recent";
  if (!applyCatalogFilters() && event.detail === 0) catalogSearch.focus({ preventScroll: true });
});
catalogMore.addEventListener("click", () => appendCatalog(true));
for (const { link, section } of sectionLinks) {
  link.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (link.hash === location.hash) {
      event.preventDefault();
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
// Category chips wrap at medium widths, so the sticky filter bar has no fixed height.
// Content below it is offset by the bar's measured height while the bar is sticky.
const activityFilters = byId("activity-filters");
function syncControlsOffset() {
  const sticky = getComputedStyle(activityFilters).position === "sticky";
  const offset = sticky ? Math.ceil(activityFilters.getBoundingClientRect().height) + 8 + "px" : "";
  if (activitySection.style.getPropertyValue("--controls-offset") !== offset) {
    activitySection.style.setProperty("--controls-offset", offset);
  }
}
if (typeof ResizeObserver === "function") new ResizeObserver(syncControlsOffset).observe(activityFilters);
syncControlsOffset();
compactActivity.addEventListener("change", ({ matches: compact }) => {
  activityPagination.setLimit(activityAutoLoadLimit(compact));
  syncObserver(moreObserver, more, activityPagination);
});
enableChartScrubbing();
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
toggleRefresh.addEventListener("click", () => {
  autoRefresh = !autoRefresh;
  toggleRefresh.setAttribute("aria-pressed", String(autoRefresh));
  toggleRefresh.textContent = autoRefresh ? "Auto-refresh on" : "Auto-refresh paused";
  if (autoRefresh) loadFeed();
});
const zoneKey = "momentum-falls.time-zone";
try {
  if (localStorage.getItem(zoneKey) === "local") timeZone.value = "local";
} catch {
  // Time zone selection remains available without browser storage.
}
function updateTimeZoneLabel() {
  byId("scan-time-label").textContent = "Last GitHub scan · " + (timeZone.value === "utc" ? "UTC" : "local time");
}
timeZone.addEventListener("change", () => {
  try {
    localStorage.setItem(zoneKey, timeZone.value);
  } catch {
    // The selected zone still applies for this visit.
  }
  updateTimeZoneLabel();
  document.querySelectorAll("time[datetime]").forEach(updateTime);
  if (current) renderChart();
});
updateTimeZoneLabel();
function checkForUpdates() {
  if (document.hidden) return;
  document.querySelectorAll("time[data-relative]").forEach(updateTime);
  if (autoRefresh) loadFeed();
}
document.addEventListener("visibilitychange", checkForUpdates);
window.setInterval(checkForUpdates, poll);
loadFeed();
