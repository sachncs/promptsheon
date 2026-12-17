'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Cog, Save } from 'lucide-react';
import { settingsApi, type SettingItem } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { QueryError } from '@/components/brand/query-error';
import { getErrorMessage } from '@/lib/errors';
import { settingLabel } from '@/lib/setting-label';
import { ProviderCard } from '@/components/provider/provider-card';

const KNOWN_KEYS: Array<{ key: string; label: string; description: string; placeholder: string }> = [
  { key: 'llm.provider', label: 'LLM provider', description: 'Which service runs your agents: anthropic, openai, bedrock or custom.', placeholder: 'anthropic' },
  { key: 'llm.model', label: 'LLM model', description: 'The model your agents call, as the provider names it.', placeholder: 'claude-haiku-5-5' },
  { key: 'llm.customBaseUrl', label: 'Custom provider base URL', description: 'Endpoint of the custom provider only: any OpenAI- or Anthropic-compatible API. The custom key is sent to it, so it must pass the outbound URL policy. The Anthropic and OpenAI providers never use it.', placeholder: 'https://llm.example.com/v1' },
  { key: 'audit.retentionDays', label: 'Audit retention (days)', description: 'How long audit entries are kept. The tamper-evident chain itself is never deleted.', placeholder: '365' },
  { key: 'release.canaryDefaultPercent', label: 'Canary default (%)', description: 'Share of traffic a new canary release starts with.', placeholder: '5' },
  { key: 'release.canaryMaxPercent', label: 'Canary cap (%)', description: 'Most traffic a canary may take before it must be activated.', placeholder: '50' },
  { key: 'eval.defaultThreshold', label: 'Evaluation pass mark', description: 'A release scoring below this cannot be promoted.', placeholder: '0.85' },
  { key: 'observability.otelEndpoint', label: 'Telemetry export endpoint', description: 'Where traces are sent (an OpenTelemetry collector). Leave blank to keep them in Promptsheon only.', placeholder: 'http://otel:4317' },
];

export default function SettingsPage() {
  const session = useRequireSession();
  const qc = useQueryClient();

  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => settingsApi.list().then((r) => r.data),
  });

  const list: SettingItem[] = settings.data ?? [];
  const known = KNOWN_KEYS.map((k) => {
    const found = list.find((s) => s.key === k.key);
    return { ...k, current: found?.value };
  });
  const extras = list.filter((s) => !KNOWN_KEYS.some((k) => k.key === s.key));

  const [draft, setDraft] = useState<Record<string, string>>({});

  const save = useMutation({
    mutationFn: ({ key, value }: { key: string; value: unknown }) => settingsApi.set(key, value),
    onSuccess: (_data, variables) => {
      setDraft((previous) => {
        const next = { ...previous };
        delete next[variables.key];
        return next;
      });
      void qc.invalidateQueries({ queryKey: ['settings'] });
    },
  });

  if (!session) return null;
  if (settings.isError) {
    return <QueryError message={settings.error instanceof Error ? settings.error : 'You do not have permission to view settings.'} onRetry={() => void settings.refetch()} />;
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Admin"
        title="Settings"
        subtitle="Settings for your whole organisation. Each starts from the server's default; a value saved here replaces it."
      />

      <ProviderCard />

      <Surface padded={false}>
        <SurfaceHeader
          className="px-5 pt-5"
          title="Configuration"
          description="Changes take effect on the next request, including the model provider, model and base URL."
        />
        <div className="divide-y divide-border-subtle">
          {known.map((k) => {
            const serverValue = k.current !== undefined && k.current !== null ? String(k.current) : '';
            const value = draft[k.key] ?? serverValue;
            const dirty = draft[k.key] !== undefined && value !== serverValue;
            return (
              <div key={k.key} className="grid grid-cols-1 items-start gap-3 px-5 py-4 md:grid-cols-12 md:items-center md:gap-4">
                <div className="md:col-span-4">
                  <div className="text-sm font-medium text-text-strong">{k.label}</div>
                  <code className="font-mono text-xs text-text-subtle">{k.key}</code>
                </div>
                <div className="md:col-span-5">
                  <Input
                    value={value}
                    onChange={(e) => {
                      const nextValue = e.target.value;
                      setDraft((previous) => {
                        if (nextValue === serverValue) {
                          const next = { ...previous };
                          delete next[k.key];
                          return next;
                        }
                        return { ...previous, [k.key]: nextValue };
                      });
                    }}
                    placeholder={k.placeholder}
                    aria-label={k.label}
                    className="font-mono text-sm"
                  />
                  <p className="mt-1 text-xs text-text-muted">{k.description}</p>
                </div>
                <div className="text-xs text-text-subtle md:col-span-2">
                  —
                </div>
                <div className="flex justify-start md:col-span-1 md:justify-end">
                  <Button
                    size="sm"
                    variant={dirty ? 'default' : 'outline'}
                    disabled={!dirty || save.isPending}
                    aria-label={`Save ${k.label}`}
                    onClick={() => {
                      const raw = value;
                      let parsed: unknown = raw;
                      const num = Number(raw);
                      if (!Number.isNaN(num) && raw.trim() !== '' && /^-?\d+(\.\d+)?$/.test(raw.trim())) {
                        parsed = num;
                      }
                      save.mutate({ key: k.key, value: parsed });
                    }}
                  >
                    <Save className="size-3" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </Surface>

      {save.isError && (
        <Surface className="border-destructive/30 bg-destructive/5">
          <p className="text-sm text-destructive">
            {getErrorMessage(save.error, 'The setting could not be saved. Try again.')}
          </p>
        </Surface>
      )}

      {extras.length > 0 && (
        <Surface padded={false}>
          <SurfaceHeader className="px-5 pt-5" title="Other settings" description={`${extras.length} saved through the API or the CLI; they cannot be edited on this page.`} />
          <DataTable
            className="rounded-none border-0 border-t border-border-subtle"
            rows={extras}
            rowKey={(r) => r.key}
            columns={[
              {
                key: 'key',
                header: 'Setting',
                // The plain name leads; the key stays visible for anyone setting it through the API.
                render: (r) => (
                  <div>
                    <div className="text-sm text-text-strong">{settingLabel(r.key)}</div>
                    <code className="font-mono text-xs text-text-subtle">{r.key}</code>
                  </div>
                ),
              },
              { key: 'value', header: 'Value', render: (r) => <code className="font-mono text-xs">{JSON.stringify(r.value)}</code> },
              { key: 'when', header: 'Updated', render: () => '—' },
            ]}
          />
        </Surface>
      )}

      <Surface>
        <div className="flex items-start gap-3 text-xs text-text-subtle">
          <Cog className="mt-0.5 size-3.5 shrink-0" />
          <div>
            Settings are kept for each organisation. A value that does not fit a setting is refused with
            a message saying why, and nothing is saved.
          </div>
        </div>
      </Surface>
    </div>
  );
}
