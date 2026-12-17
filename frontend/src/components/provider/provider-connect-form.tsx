'use client';

import { useMutation } from '@tanstack/react-query';
import { CheckCircle2, Loader2, PlugZap, ShieldAlert } from 'lucide-react';
import * as React from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { bootstrapApi } from '@/lib/bootstrap';
import { getErrorMessage } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { DEFAULT_LLM_MODEL, DEFAULT_LLM_PROVIDER, LLM_PROVIDERS, isLlmProvider, type LlmProvider } from '@promptsheon/shared/config';

const providerDefaults: Record<LlmProvider, { model: string; placeholder: string; baseUrl: string }> = {
  openai: { model: 'gpt-4o-mini', placeholder: 'sk-…', baseUrl: 'https://api.openai.com' },
  anthropic: { model: DEFAULT_LLM_MODEL, placeholder: 'sk-ant-…', baseUrl: 'https://api.anthropic.com' },
  bedrock: { model: `anthropic.${DEFAULT_LLM_MODEL}`, placeholder: '', baseUrl: '' },
  custom: { model: '', placeholder: 'paste your model id', baseUrl: 'https://api.minimax.io/anthropic' },
};

const providerLabels: Record<LlmProvider, { title: string; hint: string }> = {
  openai: { title: 'OpenAI', hint: 'gpt-4o, gpt-4o-mini, gpt-4.1' },
  anthropic: { title: 'Anthropic', hint: 'claude-haiku-5-5 (priced; recommended)' },
  bedrock: { title: 'AWS Bedrock', hint: 'Claude on AWS' },
  custom: { title: 'Custom endpoint', hint: 'Any OpenAI- or Anthropic-compatible URL' },
};

/** Where the browser keeps the signed-in session; its `provider` follows a saved provider. */
const SESSION_STORAGE_KEY = 'promptsheon:session:v1';

/** What the caller's buttons need to save the form. */
export interface ProviderConnectActions {
  /** Whether the connection was tested with what is entered now, which saving requires. */
  canSave: boolean;
  saving: boolean;
  save: () => void;
}

/**
 * Connects a model provider: choose one, enter its model and key, test the
 * connection (the server probes the provider with what was entered, storing
 * nothing) and save, which keeps the key in the server's vault. Onboarding
 * connects the first provider with it; the settings page replaces the key.
 * The key never comes back from the server. `actions` renders the buttons
 * that save, so each page places them its own way.
 */
export function ProviderConnectForm({
  initialProvider,
  initialModel,
  onSaved,
  actions,
}: {
  initialProvider?: string | null | undefined;
  /** The model to start from; the provider's suggested one when absent. */
  initialModel?: string | null | undefined;
  onSaved: () => void;
  actions: (form: ProviderConnectActions) => React.ReactNode;
}) {
  const startProvider: LlmProvider = isLlmProvider(initialProvider) ? initialProvider : DEFAULT_LLM_PROVIDER;
  const [provider, setProvider] = React.useState<LlmProvider>(startProvider);
  const [model, setModel] = React.useState(initialModel || providerDefaults[startProvider].model);
  const [apiKey, setApiKey] = React.useState('');
  const [bedrockRegion, setBedrockRegion] = React.useState('us-east-1');
  const [bedrockAccess, setBedrockAccess] = React.useState('');
  const [bedrockSecret, setBedrockSecret] = React.useState('');
  const [baseUrl, setBaseUrl] = React.useState(providerDefaults[startProvider].baseUrl);
  const [formError, setFormError] = React.useState<string | null>(null);

  const [probeState, setProbeState] = React.useState<
    | { kind: 'idle' }
    | { kind: 'probing' }
    | { kind: 'ok'; latencyMs: number; model: string }
    | { kind: 'error'; message: string }
  >({ kind: 'idle' });

  /** A change to what was tested means it must be tested again before it is saved. */
  function edited<T>(set: (value: T) => void): (value: T) => void {
    return (value) => {
      set(value);
      setProbeState({ kind: 'idle' });
    };
  }

  function selectProvider(next: LlmProvider): void {
    setProvider(next);
    setModel(providerDefaults[next].model);
    setBaseUrl(providerDefaults[next].baseUrl);
    setProbeState({ kind: 'idle' });
    setFormError(null);
  }

  /** The request the server probes and saves: the key fields of the chosen provider only. */
  function request(): Parameters<typeof bootstrapApi.saveLlm>[0] {
    const req: Parameters<typeof bootstrapApi.saveLlm>[0] = { provider, model: model.trim() };
    if (provider === 'bedrock') {
      req.bedrock = { region: bedrockRegion, accessKeyId: bedrockAccess.trim(), secretAccessKey: bedrockSecret.trim() };
    } else {
      req.apiKey = apiKey.trim();
      if (provider === 'custom' && baseUrl.trim()) req.baseUrl = baseUrl.trim();
    }
    return req;
  }

  async function probe(): Promise<void> {
    setFormError(null);
    if (!model.trim()) {
      setFormError('Please add a model name before testing the connection.');
      return;
    }
    if (provider === 'bedrock') {
      if (!bedrockAccess.trim() || !bedrockSecret.trim()) {
        setFormError('Enter the AWS access key id and secret before testing.');
        return;
      }
    } else {
      if (!apiKey.trim()) {
        setFormError('Enter the API key before testing the connection.');
        return;
      }
      if (provider === 'custom' && !baseUrl.trim()) {
        setFormError('Enter the base URL for the custom provider.');
        return;
      }
    }
    setProbeState({ kind: 'probing' });
    try {
      const res = await bootstrapApi.validateLlm(request());
      setProbeState({ kind: 'ok', latencyMs: res.latencyMs, model: res.model });
    } catch (err) {
      setProbeState({ kind: 'error', message: getErrorMessage(err, 'The connection test failed.') });
    }
  }

  const save = useMutation({
    mutationFn: async () => {
      if (!model.trim()) throw new Error('Please add a model name before saving.');
      await bootstrapApi.saveLlm(request());
      const existing: unknown = JSON.parse(window.localStorage.getItem(SESSION_STORAGE_KEY) ?? 'null');
      if (existing !== null && typeof existing === 'object') {
        window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ ...existing, provider }));
      }
    },
    onSuccess: () => {
      // The key is in the vault now; the form keeps no copy of it.
      setApiKey('');
      setBedrockSecret('');
      onSaved();
    },
    onError: (err: Error) => setProbeState({ kind: 'error', message: getErrorMessage(err, 'The provider could not be saved.') }),
  });

  return (
    <div>
      <div className="grid gap-2 sm:grid-cols-4">
        {LLM_PROVIDERS.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => selectProvider(p)}
            aria-pressed={provider === p}
            className={cn(
              'rounded-xl border px-3 py-3 text-left transition-colors',
              provider === p
                ? 'border-brand bg-brand/10 text-text-strong'
                : 'border-border-subtle bg-surface-2 text-text-muted hover:border-border-strong hover:text-text-default',
            )}
          >
            <div className="text-sm font-semibold">{providerLabels[p].title}</div>
            <div className="mt-0.5 text-xs text-text-muted">{providerLabels[p].hint}</div>
          </button>
        ))}
      </div>

      <div className="mt-5 grid gap-4">
        {provider === 'custom' && (
          <LabeledField label="Base URL" htmlFor="base-url" hint="Endpoint of any OpenAI- or Anthropic-compatible API (for example: https://api.minimax.io/anthropic).">
            <Input id="base-url" value={baseUrl} onChange={(e) => edited(setBaseUrl)(e.target.value)} placeholder="https://api.minimax.io/anthropic" mono />
          </LabeledField>
        )}
        <LabeledField
          label="Model name"
          htmlFor="model-id"
          hint={provider === 'custom' ? 'The exact model id your endpoint expects.' : 'Cost caps need a model with a known price, such as claude-haiku-5-5; other models are refused unless the server allows unpriced models.'}
        >
          <Input
            id="model-id"
            value={model}
            onChange={(e) => edited(setModel)(e.target.value)}
            placeholder={providerDefaults[provider].model || 'e.g. MiniMax-M2.7-highspeed'}
            mono
          />
        </LabeledField>
        {provider === 'bedrock' ? (
          <div className="grid gap-4 sm:grid-cols-3">
            <LabeledField label="Region" htmlFor="region">
              <Input id="region" value={bedrockRegion} onChange={(e) => edited(setBedrockRegion)(e.target.value)} />
            </LabeledField>
            <LabeledField label="Access key id" htmlFor="aws-id">
              <Input id="aws-id" value={bedrockAccess} onChange={(e) => edited(setBedrockAccess)(e.target.value)} />
            </LabeledField>
            <LabeledField label="Secret access key" htmlFor="aws-secret">
              <Input id="aws-secret" type="password" autoComplete="off" value={bedrockSecret} onChange={(e) => edited(setBedrockSecret)(e.target.value)} />
            </LabeledField>
          </div>
        ) : (
          <LabeledField
            label="API key"
            htmlFor="api-key"
            hint={provider === 'custom' ? 'Sent as x-api-key (Anthropic) or Authorization: Bearer (OpenAI) depending on the URL.' : 'Stored encrypted at rest; never returned through the API.'}
          >
            <Input
              id="api-key"
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(e) => edited(setApiKey)(e.target.value)}
              placeholder={providerDefaults[provider].placeholder}
              mono
            />
          </LabeledField>
        )}
      </div>

      {formError && (
        <div className="mt-4 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-foreground">
          <ShieldAlert className="mt-0.5 h-4 w-4" />
          <span>{formError}</span>
        </div>
      )}

      <div className="mt-5 flex items-center gap-3">
        <Button variant="outline" onClick={() => void probe()} disabled={probeState.kind === 'probing'}>
          {probeState.kind === 'probing' ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <PlugZap className="mr-1.5 h-3.5 w-3.5" />}
          Test connection
        </Button>
        <div role="status" aria-live="polite">
          {probeState.kind === 'ok' && (
            <span className="flex items-center gap-1.5 text-xs text-success">
              <CheckCircle2 className="h-3.5 w-3.5" />
              Connected · {probeState.latencyMs}ms · {probeState.model}
            </span>
          )}
          {probeState.kind === 'error' && <span className="text-xs text-destructive">{probeState.message}</span>}
        </div>
      </div>

      {actions({ canSave: probeState.kind === 'ok' && !save.isPending, saving: save.isPending, save: () => save.mutate() })}
    </div>
  );
}

/** A label above its input, with an optional hint beneath. */
export function LabeledField({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: string;
  htmlFor: string;
  hint?: string | undefined;
  children: React.ReactNode;
}) {
  return (
    <div>
      <Label htmlFor={htmlFor} className="text-xs uppercase tracking-wider text-text-subtle">{label}</Label>
      <div className="mt-2">{children}</div>
      {hint && <div className="mt-1.5 text-xs text-text-subtle">{hint}</div>}
    </div>
  );
}
