const details = {
  "zenon-spv": { description: "Resource-bounded verification for the Zenon Network of Momentum." },
  "zenon-x402-poc": { tag: "EXPERIMENT", description: "Exploring Zenon as a settlement rail for HTTP-native payments." },
  "bitcoin-payments-zenon": { tag: "RESEARCH DRAFT", description: "Independent research on Bitcoin payments and Zenon resource services." },
  "ptlc-research": { tag: "RESEARCH DRAFT", description: "Offline Bitcoin-to-Zenon PTLC research and synthetic recovery tests." },
  zats: { tag: "PROOF OF CONCEPT", description: "A Zenon proof of concept for hiding zats in a PNG." },
  "zenon-btc-vault": { tag: "PROTOTYPE" },
  "zenon-btc-vault-research": { tag: "RESEARCH BRIEF" },
  "ptlc-swap-engine": { tag: "RESEARCH" },
  "ptlc-crypto-core": { tag: "EXPERIMENT" },
  "zenon-ptlc-spec": { tag: "DRAFT SPEC" },
  "zeno-phase2-experiments": { tag: "EXPERIMENT" },
};

export const DESCRIPTION_LIMIT = 160;

// GitHub descriptions are plain text, but they can carry control or bidirectional characters and stray spacing.
export function cleanDescription(value) {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, " ")
    .replace(/\s+/g, " ").trim();
  if (!text) return null;
  if (text.length <= DESCRIPTION_LIMIT) return text;
  const cut = text.slice(0, DESCRIPTION_LIMIT - 1);
  const space = cut.lastIndexOf(" ");
  return (space > DESCRIPTION_LIMIT / 2 ? cut.slice(0, space) : cut).replace(/[\s.,;:-]+$/, "") + "…";
}

export function describeRepository(repository) {
  return {
    tag: repository.fork ? "FORK" : "PUBLIC REPOSITORY",
    description: cleanDescription(repository.description)
      ?? (repository.fork ? "Public fork on GitHub." : "Public repository on GitHub."),
    ...details[repository.name],
  };
}

export function selectRepositories(repositories, mode = "recent", limit = 3) {
  return [...repositories].sort((a, b) => {
    const recent = (Date.parse(b.pushedAt) || 0) - (Date.parse(a.pushedAt) || 0);
    const stars = (b.stars ?? -1) - (a.stars ?? -1);
    return (mode === "popular" ? stars || recent : recent || stars)
      || a.name.localeCompare(b.name, "en");
  }).slice(0, limit);
}

// Selected work shows original repositories and the forks described above. Other forks mostly mirror upstream projects.
export function isFeatured(repository) {
  return !repository.fork || Object.hasOwn(details, repository.name);
}

export function selectFeaturedRepositories(repositories, mode = "recent", limit = 3) {
  return selectRepositories(repositories.filter(isFeatured), mode, limit);
}

export function formatRepositoryDate(value) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
  }).format(new Date(value));
}

export function repositoryMetadata(repository) {
  const stars = `${repository.stars} ${repository.stars === 1 ? "star" : "stars"}`;
  return [repository.language, stars, `Pushed ${formatRepositoryDate(repository.pushedAt)}`].filter(Boolean).join(" / ");
}
