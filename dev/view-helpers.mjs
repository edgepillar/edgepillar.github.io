export function appendFormattedRepoName(parent, repoName) {
  const document = parent.ownerDocument;
  for (const part of repoName.match(/[^/.]*[/.]|[^/.]+/g) ?? []) {
    parent.append(document.createTextNode(part));
    if (part.endsWith("/") || part.endsWith(".")) parent.append(document.createElement("wbr"));
  }
}

const scanDate = { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" };
const scanDates = {
  utc: new Intl.DateTimeFormat("en-GB", { ...scanDate, timeZone: "UTC" }),
  local: new Intl.DateTimeFormat("en-GB", scanDate),
};

export function formatScanTime(at, zone) {
  return scanDates[zone].format(Date.parse(at));
}

// Recent times read best as a short count. From this many days on, a date with its year is clearer than "1475d ago".
export const RELATIVE_DAYS = 30;
const calendarDate = { day: "numeric", month: "short", year: "numeric" };
const calendarDates = {
  utc: new Intl.DateTimeFormat("en-GB", { ...calendarDate, timeZone: "UTC" }),
  local: new Intl.DateTimeFormat("en-GB", calendarDate),
};

export function formatRelativeTime(at, now, zone) {
  const minutes = Math.floor(Math.max(0, now - Date.parse(at)) / 60000);
  if (!minutes) return "Just now";
  if (minutes < 60) return minutes + "m ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h ago";
  const days = Math.floor(minutes / 1440);
  return days < RELATIVE_DAYS ? days + "d ago" : calendarDates[zone].format(Date.parse(at));
}

// GitHub starts scheduled scans irregularly, so a snapshot is only flagged once a full day passes without one.
export const SNAPSHOT_DELAYED_HOURS = 24;

export function isSnapshotDelayed(scannedAt, now, lastError = false) {
  if (lastError) return true;
  return now - Date.parse(scannedAt) > SNAPSHOT_DELAYED_HOURS * 3600000;
}

export function fetchSnapshot({ etag, lastModified }, manual, request = fetch) {
  const headers = {};
  if (!manual && etag) headers["If-None-Match"] = etag;
  else if (!manual && lastModified) headers["If-Modified-Since"] = lastModified;
  return request("./feed.json", { headers, cache: "no-store", signal: AbortSignal.timeout(12000) });
}
