# edgepillar / personal index

A personal website inspired by the terminal aesthetic of [0x3639.com](https://0x3639.com/). The layout, wordmark, copy, and implementation are original. No code or media from the reference site is included.

The site uses plain HTML, CSS, JavaScript modules, and local SVG assets. It needs no package installation or bundler. It sends no analytics or third-party asset requests and does not store cookies or browser preferences.

## Preview

With Node.js installed, run this command from the project directory:

```sh
node serve.mjs
```

Open the printed local URL. The server binds only to the loopback interface and serves an explicit list of public files. Set `PORT` if the default port is occupied.

## Content

- Edit the slogan and contact labels in `index.html`; the revealed email address is assembled in `script.js`.
- Edit colors and layout in `styles.css`.
- `alien-backdrop.mjs` draws original alien faces behind the page, revealed only within a mouse spotlight. Pointer positions stay in memory and are never persisted or transmitted. The effect paints on demand, clears when the pointer leaves or the window loses focus, and follows the glow toggle. It stays off for coarse pointers and reduced-motion preferences.
- `script.js` adds the optional visual-effects toggle, clipboard actions, and email reveal. GitHub, X, project links, and navigation work without JavaScript.
- The `[ show email ]` button reveals the email address, its copy button, and the owner-supplied OpenPGP key search link. Email and OpenPGP links are created after that interaction. This is lightweight obfuscation that deters simple address harvesters; client-side code and public repository history do not keep the address secret or guarantee spam prevention.
- The OpenPGP link opens a keyserver search; no key or fingerprint is embedded or independently verified. No other person's contact information has been copied from the reference.
- The support panel offers BTC on Bitcoin and ZNN on Zenon. Configure only owner-supplied public donation addresses in `donation-addresses.mjs`. Choosing a currency updates the network label; revealing its address also enables copying when an address is configured. An unset address is shown as pending and cannot be copied.
- Selected Work shows three public repositories, with `recent` (last push) and `popular` (repository stars) sorting. Ties use the other metric, then repository name. Archived or disabled repositories and this website's repository are excluded. Forks appear only when `repository-order.mjs` describes them, and they are labelled. Project labels and descriptions curated in `repository-order.mjs` take precedence. Otherwise an original repository shows its own GitHub description, reduced to one line of plain text of at most 160 characters; fork descriptions are written upstream and are not stored.
- `404.html` is the page GitHub Pages serves for a missing path. It can appear at any depth, so its links and assets are root-relative. `favicon.ico` answers browsers that request it without reading the page. `assets/edgepillar-card.png` is the homepage share image, and `assets/momentum-falls.png` is the dashboard's.
- GitHub Actions refreshes the public snapshot during deployment. The browser sorts the locally hosted `repositories-data.mjs` snapshot without calling GitHub's API. If a refresh fails, the saved snapshot and its original update date remain visible. The generated recent list also works without JavaScript.
- To refresh locally with Node.js 18 or newer, run `node tools/refresh-repositories.mjs`. This uses only the public repository endpoint; `GH_TOKEN` is optional. It updates the snapshot and the recent-list fallback in `index.html`.
- The x402 project is an experiment; the Bitcoin and PTLC documents are research drafts. These labels do not imply production readiness.

## Deployment

Deployment target: [edgepillar.com](https://edgepillar.com/).

GitHub Pages publishes updates to `main` through `.github/workflows/pages.yml`. Pull requests run dashboard tests and stage the static site. Publication runs also refresh both snapshots in the staged output. The workflow stages an allowlist of public files, including the `dev/` dashboard. Development files, documentation, preview images, and Git metadata are excluded from the deployed artifact. The official GitHub Actions are pinned to commit SHAs. Scheduled runs refresh the published data without creating commits.

GitHub disables scheduled workflows in a public repository after 60 days without repository activity. `.github/workflows/keep-workflows-active.yml` runs daily and adds an empty commit to `main` once the branch has been quiet for 45 days; commits made with the workflow token do not trigger other workflows. `.github/workflows/restore-workflows.yml` has no schedule, so it is never disabled for inactivity; on every push to `main` it re-enables workflows that GitHub disabled for inactivity. Workflows disabled by hand stay disabled. To check either step without changing anything, run `GH_TOKEN="$(gh auth token)" node tools/keep-workflows-active.mjs --repo edgepillar/edgepillar.github.io --dry-run`.

## Zenon development feed

[Momentum Falls](https://edgepillar.com/dev/) displays public GitHub push, pull request, issue, and release events. The collector discovers repositories from public ecosystem accounts and GitHub searches using project names, topics, and Zenon Network phrases. The public repositories of Zeno-L2 and Zenoglyphs-VM are indexed directly and scanned first. Each scan targets every indexed repository and reads its newest 100 public events. When those do not reach back 30 days, older pages are read too, up to GitHub's limit of 300 events per repository. The feed retains the newest 1,500 matching events within 14 days. The page shows index and scan counts, sampling, and source limitations.

Scheduled runs are requested every 10 minutes, and a run scans only when the published snapshot is at least 30 minutes old. GitHub starts scheduled runs irregularly and skips many of them; in early December 2026 the snapshot refreshed about every nine hours, plus after pushes to `main`. The dashboard shows the time of the last scan and marks the snapshot as delayed after 24 hours without one. Public GitHub events can also arrive late. While the page is visible and auto-refresh is on, the browser checks the same-origin snapshot every minute. Activity and repository lists each load up to two automatic batches per filter selection and offer a button for further batches.

Event volume offers 7-, 14-, and 30-day views. It counts sampled public events across the index before the 1,500-event activity list limit and follows the activity filters. The 30-day view becomes available once a snapshot includes the aggregated counts.

The 90-day and one-year views retain sampled public GitHub Events API records from successful scans for up to one year. Records are deduplicated by event ID before counting and the chart follows the selected time zone. Striped intervals represent missing history. The collector builds this history from the same requests as the activity feed. For a local scan that also refreshes history, pass both output paths to the collector: `node tools/refresh-dev-feed.mjs dev/feed.json dev/volume-history.json`.

The collector uses the workflow token by default. It paces requests, reads the REST, Search, and GraphQL budgets, and keeps a reserve in each bucket. The Actions cache stores screened public event pages and their ETags. Authenticated HTTP 304 responses reuse the cached page without consuming primary REST quota. If a cold cache or unusually busy period leaves too little quota, the last good snapshot stays live and the next due run retries with the pages already collected. An optional `ZENON_FEED_TOKEN` Actions secret can supply a dedicated read-only GitHub token with a larger quota.

The repository index combines owner or repository search with the same eight categories as the activity feed. It sorts by the last GitHub push by default and also offers sorting by total GitHub stars, by events in the last 14 days, by the latest GitHub release, or by name. Event counts come from the snapshot's volume history, so they include events beyond those listed in the feed. Ties use the last push and stars, then the repository name. Cards show the push time, event count, or release date that the selected order uses. Matching repositories load in batches as visitors scroll through the index.

The index includes public repositories from the curated list and from ecosystem accounts including `zenon-red`. Edit [`tools/zenon-repository-curation.json`](tools/zenon-repository-curation.json) to include or exclude a repository or change its category. The `exclude` list takes precedence across every discovery source. Reviewed repositories are categorized by content, and reviewed forks follow their upstream projects. New repositories are placed provisionally using their names and descriptions.

Every repository named in the curation file is looked up directly on each scan, so search ranking never drops a reviewed repository from the index. Repository searches read up to 1,000 results, newest updates first, so new repositories are not hidden behind older matches. Name matching requires each known `znn-` keyword to end at a separator, so names such as `Znn-Clicker` no longer match `znn-cli`. Repositories owned by the trusted community accounts in `tools/repository-discovery.mjs` need only one Zenon signal: `zenon` or `znn` as a separate word in the name, description, or a topic, or the phrase "Network of Momentum" in the description or README. Other accounts keep the stricter rules, because Zenon is also a common name.

Discovery holds back an unreviewed repository from an account outside the ecosystem and community lists when it copies the name of an official repository without being a fork, or when its owner name is one or two edits away from one of those accounts. Held repositories are logged and are not indexed until they are added to `include` with a category.

`.github/workflows/repository-candidates.yml` runs daily and looks for repositories the scan cannot identify on its own: new forks of indexed repositories, public code that uses Zenon token standards, embedded contract addresses, SDK dependencies or RPC methods, and repositories held by the lookalike guard. Candidates without risk signals are added to the curation file on the `automation/repository-candidates` branch and proposed in one pull request for review. Candidates from new accounts, with release files, with code matches only in data files, or held by the guard are listed for review without being added. The job leaves a pull request with manual commits unchanged and comments once instead, does not repeat a candidate set it has already proposed, and does not propose candidates from a candidate pull request closed without merging in the last 30 days. To reject a candidate permanently, move it to `exclude` with a reason. Non-public repositories are never named in its output. Opening the pull request requires the repository setting *Allow GitHub Actions to create and approve pull requests*; without it, the run summary links to the prepared branch. Code search may be unavailable to the workflow token; an optional `ZENON_DISCOVERY_TOKEN` secret can supply a fine-grained token with read-only access to public repositories. When code search is unavailable or stops early, the run shows a warning annotation and logs GitHub's reason, because repositories that mention Zenon only in their code are found by no other source. To preview candidates locally without changing anything, run `GH_TOKEN="$(gh auth token)" node tools/discover-repository-candidates.mjs --repo edgepillar/edgepillar.github.io`; it prints the report and writes nothing unless `--write` or `--publish` is given.

The snapshot includes repository handles, timestamps, event types, public references, short headlines when available, and the public GitHub login of the account that triggered each event, shown as plain text at the edge of its card. Push headlines describe the head commit. Active repository cards and the repository index use short public descriptions, primary languages, star counts, and the newest published release tags available in the scan, including labeled pre-releases. Release lookups cover the full index, including repositories with no recent events. A failed release lookup can reuse a tag from the last good snapshot. Known projects can use a short curated summary when GitHub has no suitable description. Headlines and descriptions are screened for private-looking details and rendered as plain text. If a headline cannot be used, its event still appears with an action label. Credentials, author profiles, commit author names and emails, message bodies, and raw event payloads stay out of the site.

The saved `dev/feed.json` also powers the local preview at `/dev/`. To refresh it locally, run `GH_TOKEN="$(gh auth token)" node tools/refresh-dev-feed.mjs` with an authorized GitHub CLI session. Set `ZENON_EVENT_CACHE` to a private file path to reuse cached event pages between local runs.

Run `node --test` to check snapshot parsing, activity filters, chart buckets, pagination, and the dashboard's asset versions.

The activity page self-hosts the Latin variable WOFF2 fonts from [Space Grotesk](https://fontsource.org/fonts/space-grotesk) and [JetBrains Mono](https://fontsource.org/fonts/jetbrains-mono). They come from Fontsource's variable packages at version 5.3.0. The original OFL notices are in `dev/fonts/`.

This site uses GitHub Pages directly. Its document policy uses a CSP meta tag. `frame-ancestors 'none'` requires an HTTP response header, and custom response headers such as `X-Content-Type-Options: nosniff` would need a configurable hosting layer. The local preview sends `X-Content-Type-Options: nosniff`.

## Public sources

- [Public profile](https://github.com/edgepillar)
- [zenon-spv](https://github.com/edgepillar/zenon-spv)
- [zenon-x402-poc](https://github.com/edgepillar/zenon-x402-poc)
- [bitcoin-payments-zenon](https://github.com/edgepillar/bitcoin-payments-zenon)
