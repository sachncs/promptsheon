'use client';

import type { IntentPlanView } from '@/lib/api';

const ACCESS_LABEL = { read: 'Read', write: 'Write', execute: 'Run' } as const;

/**
 * The agents planned for a confirmed intent: what each one does and why any
 * beyond the first is separate, the cases it will be built and tested
 * against, the settings it needs on every run, and the access it will ask
 * for.
 */
export function IntentPlan({ view }: { view: IntentPlanView }) {
  const { plan } = view;
  return (
    <div className="space-y-4 text-sm">
      {view.current ? null : (
        <p role="status" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-warning">
          This plan was made for version {plan.intentSeq}. A later version is confirmed now, so plan again before building.
        </p>
      )}
      <p className="text-text-muted">
        {plan.nodes.length === 1 ? 'One agent' : `${plan.nodes.length} agents`} for version {plan.intentSeq}.
        {' '}{plan.devCases.length} example{plan.devCases.length === 1 ? '' : 's'} to build against, {plan.sealedCases.length} held back to test the result.
      </p>
      <ol className="space-y-3">
        {plan.nodes.map((node) => (
          <li key={node.id} aria-label={`Agent ${node.name}`} className="space-y-2 rounded-lg border border-border-subtle p-4">
            <p className="font-medium text-text-strong">{node.name}</p>
            <p>{node.goal}</p>
            {plan.splitReasons[node.id] ? <p className="text-text-muted">Separate because {plan.splitReasons[node.id]}</p> : null}
            <details>
              <summary className="cursor-pointer text-xs text-text-muted">Its instructions</summary>
              <p className="mt-2 whitespace-pre-wrap font-mono text-xs">{node.suggestedPrompt}</p>
            </details>
          </li>
        ))}
      </ol>
      {plan.edges.length > 0 ? (
        <ul className="list-disc space-y-1 pl-5">
          {plan.edges.map((edge) => <li key={`${edge.from}->${edge.to}`}>{edge.from} feeds {edge.to}</li>)}
        </ul>
      ) : null}
      {plan.settings && plan.settings.length > 0 ? (
        <div>
          <h3 className="font-medium text-text-strong">Settings it needs on every run</h3>
          <p className="text-text-muted">Asked for once, when it is built; changing one means building a new version.</p>
          <ul className="mt-1 space-y-1">
            {plan.settings.map((setting) => (
              <li key={setting.key}>{setting.name}{setting.secret ? ' (kept secret)' : ''}: <span className="text-text-muted">{setting.description}</span></li>
            ))}
          </ul>
        </div>
      ) : null}
      {plan.grantRequests.length > 0 ? (
        <div>
          <h3 className="font-medium text-text-strong">Access to grant</h3>
          <ul className="mt-1 space-y-1">
            {plan.grantRequests.map((grant) => (
              <li key={`${grant.resource}:${grant.access}`}>{ACCESS_LABEL[grant.access]} {grant.resource}: <span className="text-text-muted">{grant.reason}</span></li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
