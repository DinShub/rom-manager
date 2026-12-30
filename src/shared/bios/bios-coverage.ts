import { biosRequirementsForSystem, biosSystemsWithRequirements } from './bios-table';
import type { BiosRequirement } from './bios-table';
import { identifyInventory } from './bios-inventory';
import type { BiosInventory, IdentifiedBiosFile } from './bios-inventory';
import { directoryOf, samePath } from '../library/paths';

/**
 * BIOS coverage (§10.5–§10.6, task 12.5).
 *
 * Pure and derived from the inventory plus the table — never stored — this turns
 * "which files are present" into "which systems can actually boot": the region
 * sets and multi-file pairs of §10.4 both fall out of one rule. A **group** is
 * satisfied by any one present member (the five Sega CD variants; the four
 * PlayStation regions), while ungrouped required entries are each needed on
 * their own (the Dreamcast pair — `dc_boot.bin` *and* `dc_flash.bin`), so a
 * folder with only `dc_boot.bin` reports Dreamcast partially satisfied rather
 * than done or absent. Optional entries (GB/GBC/GBA) are tracked but never block
 * a system from counting as satisfied.
 */

/** How one requirement stands against what is on disk. */
export type BiosEntryStatus = 'present' | 'misnamed' | 'bad' | 'missing';

export interface BiosCoverageEntry {
  readonly requirement: BiosRequirement;
  readonly status: BiosEntryStatus;
  /** The actual on-disk name, when the image is present under the wrong one. */
  readonly presentAs?: string;
  /** The on-disk path of the present/misnamed/bad file, for actions in the view. */
  readonly path?: string;
}

export interface BiosCoverage {
  readonly system: string;
  readonly entries: readonly BiosCoverageEntry[];
  /** Every required group has a present member, and every ungrouped required
   * entry is present — optional entries never affect this (§10.5). */
  readonly satisfied: boolean;
  /** Required entries still needed — for the "needs dc_flash.bin" warning and,
   * later, the launch-time BIOS gate (§11.4). One representative per unmet group. */
  readonly missingRequired: readonly BiosRequirement[];
}

/**
 * Coverage for every system the table knows a BIOS for (§10.6). Independent of
 * the §4.1 system-list filter: `psx`/`ps2` show even with no ROM folder, because
 * their BIOS still belong to the collection (§10.4).
 */
export function deriveBiosCoverage(inventory: BiosInventory | undefined): BiosCoverage[] {
  const identified = identifyInventory(inventory);
  return biosSystemsWithRequirements()
    .map((system) => coverageForSystem(system, identified))
    .filter((coverage) => coverage.entries.length > 0);
}

/** How many systems have an unsatisfied *required* BIOS — the header badge (§10.6). */
export function unsatisfiedBiosSystemCount(coverages: readonly BiosCoverage[]): number {
  return coverages.filter((coverage) => !coverage.satisfied).length;
}

/** Coverage for one system, or a request for it (used by export scoping, §10.7). */
export function coverageForSystem(
  system: string,
  identified: readonly IdentifiedBiosFile[],
): BiosCoverage {
  const requirements = biosRequirementsForSystem(system);
  const entries = requirements.map((requirement) => resolveEntry(requirement, identified));
  const missingRequired = unmetRequirements(entries, isMet);

  return {
    system,
    entries,
    satisfied: missingRequired.length === 0,
    missingRequired,
  };
}

/** A present or misnamed entry has its bytes on disk — that is what satisfies it. */
function isMet(entry: BiosCoverageEntry): boolean {
  return entry.status === 'present' || entry.status === 'misnamed';
}

/**
 * The required requirements `isMet` leaves unmet: each ungrouped required entry
 * on its own, and each required group once — any one met member satisfies it
 * (§10.4), and an unmet group is named by its first member.
 */
function unmetRequirements(
  entries: readonly BiosCoverageEntry[],
  met: (entry: BiosCoverageEntry) => boolean,
): BiosRequirement[] {
  const missing: BiosRequirement[] = [];
  for (const entry of entries) {
    if (entry.requirement.group === undefined && !entry.requirement.optional && !met(entry)) {
      missing.push(entry.requirement);
    }
  }
  for (const group of groupsOf(entries)) {
    const required = group.some((entry) => !entry.requirement.optional);
    if (required && !group.some(met)) {
      missing.push(group[0]!.requirement);
    }
  }
  return missing;
}

/** The grouped entries, one array per group, in table order. */
function groupsOf(entries: readonly BiosCoverageEntry[]): BiosCoverageEntry[][] {
  const byGroup = new Map<string, BiosCoverageEntry[]>();
  for (const entry of entries) {
    const group = entry.requirement.group;
    if (group !== undefined) {
      const list = byGroup.get(group) ?? [];
      list.push(entry);
      byGroup.set(group, list);
    }
  }
  return [...byGroup.values()];
}

/**
 * Coverage as the **launch gate** reads it (§11.4, review 2026-12 M26) —
 * deliberately stricter than the collection view above, and deliberately not
 * stricter than the app can prove.
 *
 * The collection view asks "does the user *own* this BIOS?", so a misnamed copy
 * counts — the bytes are there, and the view nudges a rename. The gate asks
 * "will the core *load* it?", and the rule is:
 *
 * - **Misnamed never satisfies the gate.** Cores look a BIOS up by file name
 *   (the table's whole reason for carrying names), so a correct image under a
 *   name no core asks for is invisible to it. The launch is blocked and the
 *   file is listed in {@link LaunchBiosCoverage.misnamed}, whose remedy is the
 *   BIOS panel's existing *Fix name* (§10.6) — not an import.
 * - **A subfolder copy satisfies the gate, with a warning.** `--appendconfig`
 *   points `system_directory` at the BIOS folder itself (§11.4), and most cores
 *   read there — but some read a subfolder of it (Flycast's `dc/`), and the
 *   table does not record which core reads where. Blocking a copy the core may
 *   well find would be a false gap, which is worse than a missed one; so it
 *   counts, and is listed in {@link LaunchBiosCoverage.unverifiedLocation} for
 *   the UI to mention. When the table learns each core's location, this is the
 *   one place that tightens.
 * - `bad` and `missing` never satisfy anything, exactly as in the view.
 */
export interface LaunchBiosCoverage extends BiosCoverage {
  /** Required BIOS whose only copy is under a name no core looks for. Blocking. */
  readonly misnamed: readonly BiosCoverageEntry[];
  /** Required BIOS met only by a copy in a `BIOS/<folder>/` subfolder. Never blocking. */
  readonly unverifiedLocation: readonly BiosCoverageEntry[];
}

export function launchCoverageForSystem(
  system: string,
  inventory: BiosInventory | undefined,
): LaunchBiosCoverage {
  const identified = identifyInventory(inventory);
  const biosPath = inventory?.biosPath;
  const located = biosRequirementsForSystem(system).map((requirement) =>
    resolveLaunchEntry(requirement, identified, biosPath),
  );
  const entries = located.map((item) => item.entry);
  const loadable = (entry: BiosCoverageEntry): boolean => entry.status === 'present';
  const missingRequired = unmetRequirements(entries, loadable);
  const unmet = new Set(missingRequired);

  const misnamed: BiosCoverageEntry[] = [];
  const unverifiedLocation: BiosCoverageEntry[] = [];
  for (const { entry, inSubfolder } of located) {
    if (entry.requirement.optional === true) {
      continue;
    }
    const group = entry.requirement.group;
    const groupMembers =
      group === undefined ? [entry] : entries.filter((e) => e.requirement.group === group);
    const groupUnmet = groupMembers.some((member) => unmet.has(member.requirement));
    if (entry.status === 'misnamed' && groupUnmet) {
      misnamed.push(entry);
    }
    // Flagged only when the subfolder copy is what carries the requirement: a
    // group with any member at the top of the folder needs no note.
    const metAtRoot = located.some(
      (other) =>
        groupMembers.includes(other.entry) &&
        other.entry.status === 'present' &&
        !other.inSubfolder,
    );
    if (entry.status === 'present' && inSubfolder && !metAtRoot) {
      unverifiedLocation.push(entry);
    }
  }

  return {
    system,
    entries,
    satisfied: missingRequired.length === 0,
    missingRequired,
    misnamed,
    unverifiedLocation,
  };
}

/**
 * The launch view of one requirement: a correctly named copy at the top of the
 * BIOS folder beats one in a subfolder beats a misnamed one beats a bad one.
 */
function resolveLaunchEntry(
  requirement: BiosRequirement,
  identified: readonly IdentifiedBiosFile[],
  biosPath: string | undefined,
): { entry: BiosCoverageEntry; inSubfolder: boolean } {
  const atRoot = (file: IdentifiedBiosFile): boolean =>
    biosPath === undefined || samePath(directoryOf(file.file.path), biosPath);
  const named = identified.filter(
    (file) => file.requirement?.md5 === requirement.md5 && file.state === 'present',
  );
  const best = named.find(atRoot) ?? named[0];
  if (best !== undefined) {
    return {
      entry: { requirement, status: 'present', path: best.file.path },
      inSubfolder: !atRoot(best),
    };
  }
  return { entry: resolveEntry(requirement, identified), inSubfolder: false };
}

/**
 * The best status for one requirement across every file on disk: a correctly
 * named copy beats a misnamed one beats a corrupt one beats nothing.
 */
function resolveEntry(
  requirement: BiosRequirement,
  identified: readonly IdentifiedBiosFile[],
): BiosCoverageEntry {
  const mine = identified.filter((file) => file.requirement?.md5 === requirement.md5);

  const present = mine.find((file) => file.state === 'present');
  if (present !== undefined) {
    return { requirement, status: 'present', path: present.file.path };
  }
  const misnamed = mine.find((file) => file.state === 'misnamed');
  if (misnamed !== undefined) {
    return {
      requirement,
      status: 'misnamed',
      presentAs: misnamed.name,
      path: misnamed.file.path,
    };
  }
  const bad = mine.find((file) => file.state === 'bad');
  if (bad !== undefined) {
    return { requirement, status: 'bad', presentAs: bad.name, path: bad.file.path };
  }
  return { requirement, status: 'missing' };
}
