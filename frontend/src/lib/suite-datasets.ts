// How an eval suite's page offers its datasets and says whether, and on what, it can run them.
// Kept apart from the page so `node --test src/lib/` covers it.

/** A dataset of the suite's capability, as the dataset list gives it. */
export interface CapabilityDataset {
  id: string;
  name: string;
  sealed: boolean;
}

/** The release a suite's dataset run executes. */
export interface RunRelease {
  capabilityVersion: number;
  environment: string;
  status: string;
}

/** One dataset as the suite page's picker shows it. */
export interface DatasetChoice {
  id: string;
  name: string;
  sealed: boolean;
  picked: boolean;
  /** A sealed dataset is added to or removed from a suite by admins only. */
  locked: boolean;
}

/**
 * The capability's datasets as picker choices: the suite's own first, in its order (a picked
 * dataset no longer listed is kept, so saving does not drop it silently), then the rest.
 */
export function datasetChoices(
  available: readonly CapabilityDataset[],
  picked: readonly CapabilityDataset[],
  isAdmin: boolean,
): DatasetChoice[] {
  const pickedIds = new Set(picked.map((dataset) => dataset.id));
  const choice = (dataset: CapabilityDataset, isPicked: boolean): DatasetChoice => ({
    id: dataset.id,
    name: dataset.name,
    sealed: dataset.sealed,
    picked: isPicked,
    locked: dataset.sealed && !isAdmin,
  });
  return [
    ...picked.map((dataset) => choice(dataset, true)),
    ...available.filter((dataset) => !pickedIds.has(dataset.id)).map((dataset) => choice(dataset, false)),
  ];
}

/** `picked` with `id` added at the end, or removed when it was there. */
export function togglePicked(picked: readonly string[], id: string): string[] {
  return picked.includes(id) ? picked.filter((each) => each !== id) : [...picked, id];
}

/** Whether `next` differs from the datasets the suite runs now, order included. */
export function pickedChanged(saved: readonly string[], next: readonly string[]): boolean {
  return saved.length !== next.length || saved.some((id, index) => next[index] !== id);
}

/**
 * Why the suite cannot run its datasets now, or null when it can: it picks none, the capability
 * has no release to run, or (for a member who is not an admin) it runs a sealed dataset.
 */
export function suiteRunBlocker(input: {
  datasets: readonly CapabilityDataset[];
  release: RunRelease | null;
  isAdmin: boolean;
}): string | null {
  if (input.datasets.length === 0) return 'Pick at least one dataset for the suite to run.';
  if (!input.release) return 'The capability has no release to run yet. Create a release of it first.';
  const sealed = input.datasets.find((dataset) => dataset.sealed);
  if (sealed && !input.isAdmin) return `${sealed.name} is sealed: only an admin can run this suite.`;
  return null;
}

/** The release a dataset run executes, as the page names it: `v2 · staging (draft)`. */
export function runReleaseLabel(release: RunRelease): string {
  return `v${release.capabilityVersion} · ${release.environment} (${release.status.replaceAll('_', ' ')})`;
}
