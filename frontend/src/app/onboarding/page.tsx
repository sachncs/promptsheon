'use client';

import { useRouter } from 'next/navigation';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, Bot, CheckCircle2, KeyRound, Loader2, ShieldAlert, User } from 'lucide-react';
import * as React from 'react';
import { LogoMark } from '@/brand/logo-mark';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { StepIndicator } from '@/components/brand/step-indicator';
import { LabeledField, ProviderConnectForm } from '@/components/provider/provider-connect-form';
import { bootstrapApi, toSession } from '@/lib/bootstrap';
import { resolveCallerSession, type CallerIdentitySource } from '@/lib/caller-session';
import { clearSession, getSessionStorageState, setSession } from '@/lib/session';
import { authApi, orgApi, userApi } from '@/lib/api';
import { cn } from '@/lib/utils';
import { QueryError } from '@/components/brand/query-error';
import { getErrorMessage } from '@/lib/errors';

const steps = [
  { id: 'welcome', label: 'Welcome', icon: Bot },
  { id: 'admin', label: 'Identity', icon: User },
  { id: 'llm', label: 'Provider', icon: KeyRound },
  { id: 'finish', label: 'Finish', icon: CheckCircle2 },
];

/** Reads who the browser's credential belongs to from authenticated endpoints only. */
const callerIdentity: CallerIdentitySource = {
  currentUser: async () => (await userApi.me()).data,
  organizations: orgApi.list,
  organization: orgApi.find,
};

const API_KEY_REQUIRED_MESSAGE = 'This installation requires an API key. Enter an existing administrator API key to verify and restore this browser session.';

export default function OnboardingPage() {
  const router = useRouter();
  const status = useQuery({ queryKey: ['bootstrap', 'status'], queryFn: () => bootstrapApi.status() });
  const [index, setIndex] = React.useState(0);
  const [restoreError, setRestoreError] = React.useState<string | null>(null);
  const [restoreRequired, setRestoreRequired] = React.useState(false);
  const [restoreApiKey, setRestoreApiKey] = React.useState('');
  const [restorePending, setRestorePending] = React.useState(false);
  const restoreAttempted = React.useRef(false);
  const resumedSetup = React.useRef(false);

  // The session identity always comes from the credential the server
  // authenticated, never from the installation's first administrator, so a
  // member of another organization is never stored as that administrator.
  // The status is re-read with the credential because the server withholds
  // the configured provider from anonymous callers.
  const restoreFromCredential = React.useCallback(async (): Promise<void> => {
    const current = await bootstrapApi.status();
    const session = await resolveCallerSession(callerIdentity, current.provider);
    setSession(session);
    resumedSetup.current = true;
    if (!current.needsLlm) {
      router.replace('/app');
    } else {
      setIndex(2);
    }
  }, [router]);

  const requireApiKey = React.useCallback((message: string): void => {
    setRestoreRequired(true);
    setRestoreError(message);
  }, []);

  /**
   * Signs this browser back in to an installation that already has an
   * administrator, or asks for an API key when no credential is available.
   */
  const restoreBrowserSession = React.useCallback(async (authEnabled: boolean): Promise<void> => {
    if (!authEnabled) {
      // Without authentication the server acts as its local administrator.
      try {
        await restoreFromCredential();
      } catch (error: unknown) {
        setRestoreError(getErrorMessage(error, 'We could not restore the local administrator session.'));
      }
      return;
    }
    const storageState = getSessionStorageState();
    if (storageState !== 'missing') {
      // A saved session, even a malformed one, is only a hint: the session
      // cookie is the credential, so verify it and rebuild the identity from it.
      try {
        await restoreFromCredential();
      } catch {
        clearSession();
        requireApiKey(storageState === 'invalid'
          ? 'The saved browser session is invalid. Enter an existing administrator API key to restore this browser session.'
          : 'The saved browser session could not be verified. This installation requires an API key; enter an existing administrator API key to restore it.');
      }
      return;
    }
    // Only the dedicated E2E harness issues a session key here; a production
    // installation omits the key (or refuses the request), which correctly
    // falls back to explicit administrator recovery.
    const issuedKey = await bootstrapApi.admin().then((data) => data.apiKey, () => undefined);
    if (!issuedKey) {
      requireApiKey(API_KEY_REQUIRED_MESSAGE);
      return;
    }
    try {
      await authApi.establish(issuedKey);
      await restoreFromCredential();
    } catch {
      clearSession();
      requireApiKey('The recovered browser session could not be verified. This installation requires an API key; enter an existing administrator API key to restore it.');
    }
  }, [requireApiKey, restoreFromCredential]);

  React.useEffect(() => {
    if (!status.data) return;
    // The admin and provider are independent bootstrap steps. When the admin
    // already exists but the provider is still missing, resume at provider
    // setup instead of submitting the admin form a second time (which returns
    // ADMIN_EXISTS and leaves the user stranded on onboarding).
    if (status.data.needsAdmin || resumedSetup.current || restoreAttempted.current) return;
    restoreAttempted.current = true;
    void restoreBrowserSession(status.data.authEnabled);
  }, [restoreBrowserSession, status.data]);

  async function restoreWithApiKey(): Promise<void> {
    if (!restoreApiKey.trim()) {
      setRestoreError('Enter an existing Promptsheon API key to restore this browser session.');
      return;
    }
    setRestorePending(true);
    setRestoreError(null);
    try {
      await authApi.establish(restoreApiKey.trim());
      await restoreFromCredential();
      setRestoreApiKey('');
      setRestoreRequired(false);
    } catch (error: unknown) {
      setRestoreError(getErrorMessage(error, 'That API key could not be verified.'));
    } finally {
      setRestorePending(false);
    }
  }

  if (status.isLoading) {
    return (
      <div className="flex h-64 items-center justify-center text-text-muted text-sm">
        <Loader2 className="h-4 w-4 animate-spin mr-2" />
        Loading environment state…
      </div>
    );
  }
  if (status.isError) {
    return <QueryError message={status.error} onRetry={() => void status.refetch()} />;
  }

  return (
    <div className="relative">
      {restoreError ? (
        <div role="alert" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          {restoreError}
        </div>
      ) : null}
      {restoreRequired ? (
        <div className="mb-4 rounded-xl border border-border-subtle bg-surface-1 p-4">
          <h1 className="text-sm font-semibold text-text-strong">Restore your browser session</h1>
          <p className="mt-1 text-xs leading-relaxed text-text-muted">
            Authentication is enabled, so the server cannot issue a new credential here. Use an existing administrator API key; it is verified once and kept only in this browser session.
          </p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <Input
              aria-label="Promptsheon API key"
              type="password"
              autoComplete="off"
              value={restoreApiKey}
              onChange={(event) => setRestoreApiKey(event.target.value)}
              placeholder="pk_…"
              mono
            />
            <Button type="button" onClick={() => void restoreWithApiKey()} disabled={restorePending || !restoreApiKey.trim()}>
              {restorePending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
              Verify key
            </Button>
          </div>
        </div>
      ) : null}
      {/* An installation that already has an admin is signed into, not set
          up again: while a key is required, the first-run steps stay hidden. */}
      {restoreRequired ? null : (
        <>
          <div className="ps-aurora-bg pointer-events-none absolute -inset-x-12 -top-12 -bottom-12 -z-10 rounded-[3rem]" aria-hidden />
          <div className="rounded-2xl border border-border-subtle bg-surface-1 p-8 shadow-2 sm:p-10">
            <StepIndicator steps={steps} currentIndex={index} />
            <div className="mt-8">
              {index === 0 && <Welcome onNext={() => setIndex(status.data?.needsAdmin ? 1 : 2)} />}
              {index === 1 && (
                <AdminStep
                  onBack={() => setIndex(0)}
                  onNext={() => setIndex(2)}
                />
              )}
              {index === 2 && (
                <LlmStep
                  presetProvider={status.data?.provider ?? undefined}
                  onBack={() => setIndex(1)}
                  onNext={() => setIndex(3)}
                />
              )}
              {index === 3 && <Finish onDone={() => router.push('/app')} />}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function Welcome({ onNext }: { onNext: () => void }) {
  return (
    <section className="text-center">
      <LogoMark size={56} className="mx-auto" />
      <h1 className="mt-5 text-3xl font-semibold tracking-tight text-text-strong">
        Set up Promptsheon.
      </h1>
      <p className="mt-3 text-text-muted max-w-md mx-auto">
        Create your organisation, connect a model provider, then make your first
        workspace in the control plane. About sixty seconds.
      </p>
      <ul className="mt-7 mx-auto max-w-md space-y-2 text-left text-sm text-text-muted">
        {[
          'Create the first admin and organisation.',
          'Connect any OpenAI- or Anthropic-compatible provider, or AWS Bedrock.',
          'Open the control plane, where you create your first workspace and project.',
        ].map((line) => (
          <li key={line} className="flex items-start gap-2">
            <CheckCircle2 className="mt-0.5 h-4 w-4 text-success" />
            <span>{line}</span>
          </li>
        ))}
      </ul>
      <Button size="lg" onClick={onNext} className="mt-8">
        Begin setup
        <ArrowRight className="ml-1.5 h-4 w-4" />
      </Button>
    </section>
  );
}

function AdminStep({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  const [adminName, setAdminName] = React.useState('');
  const [adminEmail, setAdminEmail] = React.useState('');
  const [orgName, setOrgName] = React.useState('');
  const [orgSlug, setOrgSlug] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);

  const submit = useMutation({
    mutationFn: async () => {
      const data = await bootstrapApi.createAdmin({
        adminName: adminName.trim(),
        adminEmail: adminEmail.trim(),
        orgName: orgName.trim(),
        orgSlug: orgSlug.trim() || undefined,
      });
      if (data.apiKey) await authApi.establish(data.apiKey);
      return data;
    },
    onSuccess: (data) => {
      setError(null);
      onNext();
      // Store a partial session; finalised at finish step.
      setSession(toSession(data, null));
    },
    onError: (err: Error) => setError(err.message),
  });

  return (
    <section>
      <Header title="Your organisation" subtitle="Create the first administrator and the organisation they belong to. Both names are editable later." />
      <div className="grid gap-4 sm:grid-cols-2">
        <LabeledField label="Admin name" htmlFor="admin-name">
          <Input id="admin-name" autoFocus value={adminName} onChange={(e) => setAdminName(e.target.value)} placeholder="Ada Lovelace" />
        </LabeledField>
        <LabeledField label="Admin email" htmlFor="admin-email">
          <Input id="admin-email" type="email" value={adminEmail} onChange={(e) => setAdminEmail(e.target.value)} placeholder="ada@example.com" />
        </LabeledField>
        <LabeledField label="Organisation name" htmlFor="org-name">
          <Input id="org-name" value={orgName} onChange={(e) => setOrgName(e.target.value)} placeholder="Acme AI" />
        </LabeledField>
        <LabeledField
          label="Organisation slug"
          htmlFor="org-slug"
          hint="Used in URLs. Leave blank to auto-generate."
        >
          <Input id="org-slug" value={orgSlug} onChange={(e) => setOrgSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} placeholder="acme-ai" />
        </LabeledField>
      </div>
      {error && <Banner tone="error" message={error} />}
      <Footer
        back={{ onClick: onBack, label: 'Back' }}
        next={{
          disabled: !adminName.trim() || !adminEmail.includes('@') || !orgName.trim(),
          loading: submit.isPending,
          label: 'Continue',
          onClick: () => submit.mutate(),
        }}
      />
    </section>
  );
}

function LlmStep({
  presetProvider,
  onBack,
  onNext,
}: {
  presetProvider?: string | undefined;
  onBack: () => void;
  onNext: () => void;
}) {
  return (
    <section>
      <Header title="Choose a model provider" subtitle="Promptsheon runs on Claude: paste an Anthropic API key to connect. OpenAI, AWS Bedrock and compatible endpoints are also supported." />
      <ProviderConnectForm
        initialProvider={presetProvider}
        onSaved={onNext}
        actions={({ canSave, saving, save }) => (
          <Footer back={{ onClick: onBack, label: 'Back' }} next={{ disabled: !canSave, loading: saving, label: 'Continue', onClick: save }} />
        )}
      />
    </section>
  );
}

function Finish({ onDone }: { onDone: () => void }) {
  return (
    <section className="text-center">
      <div className="mx-auto grid h-12 w-12 place-items-center rounded-full bg-success/15 text-success">
        <CheckCircle2 className="h-6 w-6" />
      </div>
      <h2 className="mt-5 text-2xl font-semibold tracking-tight text-text-strong">
        Organisation ready.
      </h2>
      <p className="mt-2 text-text-muted max-w-md mx-auto">
        Your organisation and model provider are configured. Next, create a workspace
        and a project in the control plane to hold your agents.
      </p>
      <Button size="lg" onClick={onDone} className="mt-7">
        Open the control plane
        <ArrowRight className="ml-1.5 h-4 w-4" />
      </Button>
    </section>
  );
}

function Header({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="mb-5">
      <h2 className="text-xl font-semibold tracking-tight text-text-strong">{title}</h2>
      <p className="mt-1 text-sm text-text-muted">{subtitle}</p>
    </div>
  );
}

function Banner({ tone, message }: { tone: 'error' | 'warn'; message: string }) {
  return (
    <div
      className={cn(
        'mt-4 flex items-start gap-2 rounded-md border px-3 py-2 text-sm',
        tone === 'error' && 'border-destructive/40 bg-destructive/10 text-destructive',
        tone === 'warn' && 'border-warning/40 bg-warning/10 text-warning',
      )}
    >
      <ShieldAlert className="mt-0.5 h-4 w-4" />
      <span>{message}</span>
    </div>
  );
}

function Footer({
  back,
  next,
}: {
  back?: { onClick: () => void; label: string } | undefined;
  next: { onClick: () => void; label: string; loading?: boolean | undefined; disabled?: boolean | undefined };
}) {
  return (
    <div className="mt-8 flex items-center justify-between">
      {back ? (
        <Button variant="ghost" onClick={back.onClick}>
          <ArrowLeft className="mr-1.5 h-3.5 w-3.5" /> {back.label}
        </Button>
      ) : (
        <span />
      )}
      <Button onClick={next.onClick} disabled={next.disabled}>
        {next.loading && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />}
        {next.label}
        <ArrowRight className="ml-1.5 h-3.5 w-3.5" />
      </Button>
    </div>
  );
}
