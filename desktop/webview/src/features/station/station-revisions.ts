import type { DesktopStationSummary } from "../../../../../src/desktop/contract";

function revisionTime(station: DesktopStationSummary): number {
  const promotedAt = station.promotion?.promotedAt;
  return promotedAt ? Date.parse(promotedAt) || 0 : 0;
}

function revisionFamily(station: DesktopStationSummary): string {
  if (station.origin !== "import" && !station.promotion) {
    return `station:${station.stationId}`;
  }
  return `${station.stationType}:${station.profileHash}`;
}

function newestFirst(left: DesktopStationSummary, right: DesktopStationSummary): number {
  return revisionTime(right) - revisionTime(left) || right.stationId.localeCompare(left.stationId);
}

/**
 * A Station promotion is a new immutable revision of the imported profile,
 * not another physical Station. Always prefer the newest revision; readiness
 * must never make an older revision look current.
 */
export function partitionStationRevisions(stations: DesktopStationSummary[]): {
  current: DesktopStationSummary[];
  previous: DesktopStationSummary[];
} {
  const families = new Map<string, DesktopStationSummary[]>();
  for (const station of stations.filter((candidate) => !candidate.archivedAt && !candidate.deletedAt)) {
    const key = revisionFamily(station);
    const family = families.get(key) ?? [];
    family.push(station);
    families.set(key, family);
  }

  const current: DesktopStationSummary[] = [];
  const previous: DesktopStationSummary[] = [];
  for (const family of families.values()) {
    family.sort(newestFirst);
    current.push(family[0]!);
    previous.push(...family.slice(1));
  }
  return { current, previous: previous.sort(newestFirst) };
}

export function supersededStationImportIds(stations: DesktopStationSummary[]): Set<string> {
  const promotions = stations.filter((station) => station.origin === "promotion" || Boolean(station.promotion));
  const promotedNames = new Set(promotions.map((station) => station.name.trim().toLowerCase()));
  const promotedProfiles = new Set(promotions.map((station) => station.profileHash));
  return new Set(stations
    .filter((station) => station.origin === "import" && (
      promotedProfiles.has(station.profileHash) || promotedNames.has(station.name.trim().toLowerCase())
    ))
    .map((station) => station.stationId));
}

export function stationRevisionTime(station: DesktopStationSummary): number {
  return revisionTime(station);
}
