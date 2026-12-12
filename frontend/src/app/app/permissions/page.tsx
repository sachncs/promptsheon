'use client';

import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { permissionApi, type Reach, type SimulatedToolDecision } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { StatusPill } from '@/components/brand/status-pill';
import { QueryError } from '@/components/brand/query-error';
import { ThemedSelect } from '@/components/brand/themed-select';
import { AccessRequests } from '@/components/permissions/access-requests';

/** Each reach, least to most, with what each level lets an agent touch. */
const REACH_LEVELS = {
  network: [['none', 'No network'], ['restricted', 'Allowlisted hosts'], ['unrestricted', 'Any host']],
  filesystem: [['none', 'No files'], ['restricted', 'Named paths'], ['workspace', 'The whole workspace']],
  secrets: [['none', 'No secrets'], ['declared', 'Secrets the specification names']],
} as const satisfies Record<keyof Reach, ReadonlyArray<readonly [string, string]>>;

const REACH_LABEL: Record<keyof Reach, string> = { network: 'Network', filesystem: 'Filesystem', secrets: 'Secrets' };

/** Plain words for each rule of the tool policy a decision can name. */
const POLICY_LABEL: Record<string, string> = {
  'agent-calls-declared-tool': 'allowed: the agent declares this tool',
  'tool-network-beyond-agent': 'refused: reaches further on the network than the agent may',
  'tool-filesystem-beyond-agent': 'refused: reaches further into files than the agent may',
  'tool-secrets-beyond-agent': 'refused: reads secrets the agent may not',
};

/**
 * Permissions: the organization's access requests (what each intent build
 * may do, what waits for a decision, who decided), then the simulator: pick the tools an agent declares and how far it
 * may reach, and see what the production tool policy would decide on a call
 * to each registered tool, and which rule decides it.
 */
export default function PermissionsPage() {
  const session = useRequireSession();
  const [reach, setReach] = React.useState<Reach>({ network: 'none', filesystem: 'none', secrets: 'none' });
  const [tools, setTools] = React.useState<string[]>([]);
  const simulation = useQuery({
    queryKey: ['permissions', 'simulate', reach, tools],
    queryFn: () => permissionApi.simulate({ ...reach, tools }),
    enabled: Boolean(session),
    placeholderData: (previous) => previous,
  });

  if (simulation.isError) return <QueryError message={simulation.error} onRetry={() => void simulation.refetch()} />;
  const decisions = simulation.data ?? [];
  const toggle = (tool: string, declared: boolean) => setTools((current) => (declared ? [...current, tool] : current.filter((name) => name !== tool)));

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Governance"
        title="Permissions"
        subtitle="What agents may do, what waits for a person's decision, and who decided. Every tool call an agent makes is decided by the same policy before it runs, and the decision is recorded."
      />
      <AccessRequests />
      <Surface>
        <SurfaceHeader title="Simulate: the agent's reach" description="What would these permissions allow? Pick the tools an agent declares and how far it may reach." />
        <div className="grid gap-4 sm:grid-cols-3">
          {(Object.keys(REACH_LEVELS) as Array<keyof Reach>).map((dimension) => (
            <div key={dimension} className="space-y-1">
              <span className="block text-xs text-text-muted">{REACH_LABEL[dimension]}</span>
              <ThemedSelect
                ariaLabel={REACH_LABEL[dimension]}
                value={reach[dimension]}
                onValueChange={(value) => setReach((current) => ({ ...current, [dimension]: value }))}
                options={REACH_LEVELS[dimension].map(([value, label]) => ({ value, label }))}
              />
            </div>
          ))}
        </div>
      </Surface>
      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title={`${decisions.filter((decision) => decision.allowed).length} of ${decisions.length} tools allowed`} />
        <ul className="divide-y divide-border-subtle" aria-label="Tool decisions">
          {decisions.map((decision) => (
            <DecisionRow key={decision.tool} decision={decision} declared={tools.includes(decision.tool)} onDeclare={(declared) => toggle(decision.tool, declared)} />
          ))}
        </ul>
      </Surface>
    </div>
  );
}

function DecisionRow({ decision, declared, onDeclare }: { decision: SimulatedToolDecision; declared: boolean; onDeclare: (declared: boolean) => void }) {
  const reasons = decision.policies.length > 0
    ? decision.policies.map((policy) => POLICY_LABEL[policy] ?? policy)
    : [declared ? 'refused: no rule allows it' : 'refused: the agent does not declare this tool'];
  return (
    <li className="flex flex-wrap items-start gap-3 px-5 py-3">
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={declared} onChange={(event) => onDeclare(event.target.checked)} aria-label={`Declare ${decision.tool}`} />
        <span className="font-mono text-sm">{decision.tool}</span>
      </label>
      <StatusPill kind={decision.allowed ? 'active' : 'rejected'} label={decision.allowed ? 'Allowed' : 'Refused'} />
      <div className="min-w-0 flex-1 space-y-0.5 text-sm">
        <p className="text-text-muted">{decision.description}</p>
        <p>{reasons.join('; ')}</p>
        <p className="text-xs text-text-muted">
          Needs network {decision.reach.network}, filesystem {decision.reach.filesystem}, secrets {decision.reach.secrets}
          {decision.declaresReach ? '' : ' (assumed: the tool does not say what it reaches)'}
        </p>
      </div>
    </li>
  );
}
