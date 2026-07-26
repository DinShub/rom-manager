import {
  biosRequirementsForSystem,
  biosSystemsWithRequirements,
} from './bios-table';
import type { BiosRequirement } from './bios-table';
import { identifyInventory } from './bios-inventory';
import type { BiosInventory, IdentifiedBiosFile } from './bios-inventory';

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

  const byGroup = new Map<string, BiosCoverageEntry[]>();
  const singles: BiosCoverageEntry[] = [];
  for (const entry of entries) {
    const group = entry.requirement.group;
    if (group === undefined) {
      singles.push(entry);
    } else {
      const list = byGroup.get(group) ?? [];
      list.push(entry);
      byGroup.set(group, list);
    }
  }

  const missingRequired: BiosRequirement[] = [];
  for (const entry of singles) {
    if (!entry.requirement.optional && !isMet(entry)) {
      missingRequired.push(entry.requirement);
    }
  }
  for (const group of byGroup.values()) {
    const required = group.some((entry) => !entry.requirement.optional);
    if (required && !group.some(isMet)) {
      // A group needs one of its members; name the first as the representative.
      missingRequired.push(group[0]!.requirement);
    }
  }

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
