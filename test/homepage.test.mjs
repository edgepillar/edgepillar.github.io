import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DESCRIPTION_LIMIT, cleanDescription, describeRepository, repositoryMetadata, selectFeaturedRepositories, selectRepositories,
} from "../repository-order.mjs";

const file = (path) => readFileSync(new URL("../" + path, import.meta.url));

function repository(name, extra = {}) {
  return { name, url: "https://github.com/edgepillar/" + name, fork: false, stars: 0, pushedAt: "2026-12-01T00:00:00.000Z", language: null, ...extra };
}

test("repository cards use curated text, then the GitHub description, then a generic line", () => {
  assert.deepEqual(describeRepository(repository("zats", { description: "Something else" })), {
    tag: "PROOF OF CONCEPT", description: "A Zenon proof of concept for hiding zats in a PNG.",
  });
  assert.deepEqual(describeRepository(repository("zenon-btc-vault", { description: "A regtest prototype." })), {
    tag: "PROTOTYPE", description: "A regtest prototype.",
  });
  assert.deepEqual(describeRepository(repository("unknown", { fork: true, description: "  " })), {
    tag: "FORK", description: "Public fork on GitHub.",
  });
  assert.equal(describeRepository(repository("unknown")).description, "Public repository on GitHub.");
});

test("GitHub descriptions are reduced to one bounded line of plain text", () => {
  assert.equal(cleanDescription("Settlement  rail\nfor‮ agents\u0007."), "Settlement rail for agents .");
  assert.equal(cleanDescription(null), null);
  assert.equal(cleanDescription(42), null);
  const long = cleanDescription("word ".repeat(80));
  assert.ok(long.length <= DESCRIPTION_LIMIT);
  assert.ok(long.endsWith("word…"));
});

test("selected work leaves out forks that are not curated, while the catalog order keeps every repository", () => {
  const repositories = [
    repository("mirror", { fork: true, pushedAt: "2026-12-06T00:00:00.000Z" }),
    repository("zenon-spv", { fork: true, stars: 1, pushedAt: "2026-12-03T00:00:00.000Z" }),
    repository("original", { pushedAt: "2026-12-05T00:00:00.000Z" }),
    repository("older", { stars: 5, pushedAt: "2026-11-01T00:00:00.000Z" }),
  ];
  assert.deepEqual(selectFeaturedRepositories(repositories).map(({ name }) => name), ["original", "zenon-spv", "older"]);
  assert.deepEqual(selectFeaturedRepositories(repositories, "popular", 2).map(({ name }) => name), ["older", "zenon-spv"]);
  assert.deepEqual(selectRepositories(repositories).map(({ name }) => name), ["mirror", "original", "zenon-spv"]);
});

test("repository metadata leaves out an unknown language", () => {
  assert.equal(repositoryMetadata(repository("a", { stars: 1 })), "1 star / Pushed 1 Dec 2026");
  assert.equal(repositoryMetadata(repository("a", { language: "Rust", stars: 2 })), "Rust / 2 stars / Pushed 1 Dec 2026");
});

test("the homepage and the 404 page reference the current stylesheet and their own assets", () => {
  const version = createHash("sha256").update(file("styles.css")).digest("hex").slice(0, 12);
  const home = file("index.html").toString();
  const missing = file("404.html").toString();
  assert.ok(home.includes('href="./styles.css?v=' + version + '"'));
  assert.ok(missing.includes('href="/styles.css?v=' + version + '"'));
  // GitHub Pages serves 404.html at any depth, so relative references would break below the root.
  const references = [...missing.matchAll(/\b(?:href|src)="([^"]*)"/g)].map((match) => match[1]);
  assert.ok(references.length > 5);
  assert.deepEqual(references.filter((value) => !/^(?:\/|https:\/\/|#)/.test(value)), []);
  assert.match(missing, /<meta name="robots" content="noindex">/);
  for (const path of ["404.html", "favicon.ico", "assets/edgepillar-card.png"]) {
    assert.ok(file(".github/workflows/pages.yml").toString().includes(path), path);
    assert.ok(file("serve.mjs").toString().includes('"/' + path + '"'), path);
  }
});

test("the homepage share card and favicon are valid images", () => {
  const home = file("index.html").toString();
  assert.match(home, /<meta property="og:image" content="https:\/\/edgepillar\.com\/assets\/edgepillar-card\.png">/);
  assert.match(home, /<meta name="twitter:card" content="summary_large_image">/);
  const card = file("assets/edgepillar-card.png");
  assert.equal(card.toString("ascii", 1, 4), "PNG");
  assert.deepEqual([card.readUInt32BE(16), card.readUInt32BE(20)], [1200, 630]);

  const icon = file("favicon.ico");
  assert.deepEqual([icon.readUInt16LE(0), icon.readUInt16LE(2)], [0, 1]);
  const sizes = Array.from({ length: icon.readUInt16LE(4) }, (_, index) => {
    const entry = 6 + index * 16;
    const image = icon.subarray(icon.readUInt32LE(entry + 12), icon.readUInt32LE(entry + 12) + icon.readUInt32LE(entry + 8));
    assert.equal(image.toString("ascii", 1, 4), "PNG");
    assert.equal(image.readUInt32BE(16), icon.readUInt8(entry));
    return icon.readUInt8(entry);
  });
  assert.deepEqual(sizes, [16, 32, 48]);
});
