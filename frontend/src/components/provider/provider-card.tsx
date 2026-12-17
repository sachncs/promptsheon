'use client';

import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Loader2, PlugZap } from 'lucide-react';
import { QueryError } from '@/components/brand/query-error';
import { StatusPill } from '@/components/brand/status-pill';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { providerApi } from '@/lib/bootstrap';
import { getErrorMessage } from '@/lib/errors';
import { connectionSummaryOf, providerName, type ConnectionTestResult } from '@/lib/provider-status';
import { ProviderConnectForm } from './provider-connect-form';

const PROVIDER_STATUS_KEY = ['provider', 'status'] as const;

/**
 * The settings page's model provider card: which provider and model the
 * install calls, whether its key is stored (never the key or where it is
 * kept), how the newest model call went, a connection test that makes one
 * minimal billed call, and replacing the key through the onboarding form.
 */
export function ProviderCard() {
  const qc = useQueryClient();
  const status = useQuery({ queryKey: PROVIDER_STATUS_KEY, queryFn: providerApi.status });
  const [lastTest, setLastTest] = React.useState<ConnectionTestResult | null>(null);
  const [replacing, setReplacing] = React.useState(false);

  const test = useMutation({
    mutationFn: providerApi.test,
    onSuccess: (result) => {
      setLastTest(result);
      void qc.invalidateQueries({ queryKey: PROVIDER_STATUS_KEY });
    },
  });

  if (status.isError) {
    return <QueryError message={getErrorMessage(status.error, 'The model provider could not be loaded.')} onRetry={() => void status.refetch()} />;
  }
  if (!status.data) return null;

  const provider = status.data;
  // Ages are read against when the status was fetched, which a test refreshes.
  const summary = connectionSummaryOf(provider, lastTest, status.dataUpdatedAt);

  return (
    <Surface>
      <SurfaceHeader
        title="Model provider"
        description="The service every agent's model calls go to, for every organisation on this install."
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => test.mutate()} disabled={test.isPending}>
              {test.isPending ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : <PlugZap className="mr-1.5 size-3.5" />}
              Test connection
            </Button>
            <Button variant="outline" size="sm" onClick={() => setReplacing(true)}>
              <KeyRound className="mr-1.5 size-3.5" />
              Replace key
            </Button>
          </div>
        }
      />

      <dl className="grid grid-cols-1 gap-4 text-sm sm:grid-cols-4">
        <div>
          <dt className="text-xs uppercase tracking-wider text-text-subtle">Provider</dt>
          <dd className="mt-1 text-text-strong">{providerName(provider.provider)}</dd>
        </div>
        <div>
          <dt className="text-xs uppercase tracking-wider text-text-subtle">Model</dt>
          <dd className="mt-1 font-mono text-text-strong">{provider.model ?? '—'}</dd>
        </div>
        <div>
          <dt className="text-xs uppercase tracking-wider text-text-subtle">Key</dt>
          <dd className="mt-1 text-text-strong">{provider.keyStored ? 'Stored encrypted' : 'Not stored'}</dd>
        </div>
        <div>
          <dt className="text-xs uppercase tracking-wider text-text-subtle">Status</dt>
          <dd className="mt-1"><StatusPill kind={summary.kind} label={summary.label} /></dd>
        </div>
        {provider.customBaseUrl && (
          <div className="sm:col-span-4">
            <dt className="text-xs uppercase tracking-wider text-text-subtle">Endpoint</dt>
            <dd className="mt-1 font-mono text-text-strong">{provider.customBaseUrl}</dd>
          </div>
        )}
      </dl>

      <div role="status" aria-live="polite" className="mt-4 space-y-1 text-sm">
        <p className="text-text-muted">{summary.detail}</p>
        {lastTest?.outcome === 'succeeded' && (
          <p className="text-success">Connection test succeeded · {lastTest.latencyMs} ms · {lastTest.model}</p>
        )}
        {test.isError && <p className="text-destructive">{getErrorMessage(test.error, 'The connection could not be tested.')}</p>}
      </div>
      <p className="mt-2 text-xs text-text-subtle">
        A test makes one short model call, billed like any other and counted against your cost caps (a fraction of a cent on a priced model).
      </p>

      <Dialog open={replacing} onOpenChange={setReplacing}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Replace the provider key</DialogTitle>
            <DialogDescription>
              Test the new key, then save it. It is stored encrypted and replaces the current key for every organisation; it is never shown again.
            </DialogDescription>
          </DialogHeader>
          <ProviderConnectForm
            initialProvider={provider.provider}
            initialModel={provider.model}
            onSaved={() => {
              setReplacing(false);
              setLastTest(null);
              void qc.invalidateQueries({ queryKey: PROVIDER_STATUS_KEY });
              void qc.invalidateQueries({ queryKey: ['settings'] });
            }}
            actions={({ canSave, saving, save }) => (
              <DialogFooter className="mt-6">
                <Button variant="ghost" onClick={() => setReplacing(false)}>Cancel</Button>
                <Button onClick={save} disabled={!canSave}>
                  {saving && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                  Save key
                </Button>
              </DialogFooter>
            )}
          />
        </DialogContent>
      </Dialog>
    </Surface>
  );
}
