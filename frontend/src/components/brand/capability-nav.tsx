'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { capabilityApi } from '@/lib/api';
import { useSession } from '@/hooks/use-session';
import { Breadcrumb } from '@/components/brand/breadcrumb';
import { activeCapabilitySection, CAPABILITY_SECTIONS, capabilityHref, capabilitySectionHref } from '@/lib/capability-sections';
import { cn } from '@/lib/utils';

/**
 * The way around one capability: a breadcrumb back to the registry, and a link to each of its
 * pages (runs, datasets, evaluations, releases, preconditions, self-evolve) with the one shown
 * marked current. Shared by every page under `/app/capabilities/:id`, so none of them is
 * reachable only by typing its URL.
 */
export function CapabilityNav({ capabilityId }: { capabilityId: string }) {
  const session = useSession();
  const pathname = usePathname();
  // The same query as the overview's, so the name is read once for both.
  const capability = useQuery({
    queryKey: ['capability', capabilityId],
    queryFn: () => capabilityApi.get(capabilityId).then((r) => r.data),
    enabled: Boolean(capabilityId) && Boolean(session),
  });
  const active = activeCapabilitySection(pathname, capabilityId);
  const name = capability.data?.name ?? 'Capability';

  return (
    <div className="space-y-3">
      <Breadcrumb
        className="-ml-1.5"
        items={[
          { label: 'Registry', href: '/app/capabilities' },
          { label: name, href: capabilityHref(capabilityId) },
          ...(active && active.segment ? [{ label: active.label }] : []),
        ]}
      />
      <nav aria-label={`${name} sections`} className="overflow-x-auto border-b border-border-subtle">
        <ul className="flex min-w-max items-center gap-1">
          {CAPABILITY_SECTIONS.map((section) => {
            const current = active?.segment === section.segment;
            return (
              <li key={section.segment || 'overview'}>
                <Link
                  href={capabilitySectionHref(capabilityId, section.segment)}
                  aria-current={current ? 'page' : undefined}
                  className={cn(
                    '-mb-px inline-flex min-h-9 items-center border-b-2 px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                    current
                      ? 'border-brand text-text-strong'
                      : 'border-transparent text-text-muted hover:text-text-default',
                  )}
                >
                  {section.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </div>
  );
}
