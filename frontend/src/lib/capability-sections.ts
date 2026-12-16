/**
 * The pages of one capability, in the order its section navigation lists them. Each lives
 * under `/app/capabilities/:id`; the overview is the capability's own page.
 */

/** Path below the capability's page of each of its pages; empty for the overview. */
export type CapabilitySegment = '' | 'executions' | 'datasets' | 'eval' | 'releases' | 'preconditions' | 'self-evolve';

/** One page of a capability. */
export interface CapabilitySection {
  /** Path below the capability's page; empty for the overview. */
  readonly segment: CapabilitySegment;
  /** Link text in the capability's section navigation. */
  readonly label: string;
}

/** Every page of a capability, overview first. */
export const CAPABILITY_SECTIONS: readonly CapabilitySection[] = [
  { segment: '', label: 'Overview' },
  { segment: 'executions', label: 'Runs' },
  { segment: 'datasets', label: 'Datasets' },
  { segment: 'eval', label: 'Evaluations' },
  { segment: 'releases', label: 'Releases' },
  { segment: 'preconditions', label: 'Preconditions' },
  { segment: 'self-evolve', label: 'Self-evolve' },
];

/** The capability's own page. */
export function capabilityHref(capabilityId: string): string {
  return `/app/capabilities/${encodeURIComponent(capabilityId)}`;
}

/** Where the capability's page at `segment` lives. */
export function capabilitySectionHref(capabilityId: string, segment: CapabilitySegment): string {
  const base = capabilityHref(capabilityId);
  return segment ? `${base}/${segment}` : base;
}

/**
 * The section `pathname` shows, or null when it is not one of the capability's pages. A
 * deeper path (a section's own sub-page) still belongs to its section.
 */
export function activeCapabilitySection(pathname: string, capabilityId: string): CapabilitySection | null {
  const base = capabilityHref(capabilityId);
  if (pathname === base || pathname === `${base}/`) return CAPABILITY_SECTIONS[0] ?? null;
  if (!pathname.startsWith(`${base}/`)) return null;
  const segment = pathname.slice(base.length + 1).split('/')[0];
  return CAPABILITY_SECTIONS.find((section) => section.segment !== '' && section.segment === segment) ?? null;
}
