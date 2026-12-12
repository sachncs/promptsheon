'use client';

import { useMemo, useState } from 'react';
import { z } from 'zod';
import { useForm, useWatch } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { Loader2, GitMerge } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Field, FieldGroup } from '@/components/brand/field';
import { ThemedSelect } from '@/components/brand/themed-select';
import { Input } from '@/components/ui/input';
import { releaseApi, versionApi, workspaceApi, projectApi, capabilityApi, parseList } from '@/lib/api';

const CreateReleaseSchema = z.object({
  capabilityId: z.string().uuid({ message: 'pick a capability' }),
  capabilityVersion: z.coerce.number().int().positive({ message: 'pick a version' }),
  environment: z.enum(['dev', 'staging', 'prod']),
  canaryPercent: z.coerce.number().int().min(0).max(100).optional().default(0),
});

interface CapabilitySummary {
  id: string;
  name: string;
}

interface VersionSummary {
  id: string;
  version: number;
  manifest: string;
}

const CapabilitySummarySchema = z.object({ id: z.string(), name: z.string() });
const VersionSummarySchema = z.object({ id: z.string(), version: z.number(), manifest: z.string() });

export interface NewReleaseDialogProps {
  /** Optional pre-selected capability id (deep link from a capability page). */
  capabilityId?: string;
  /** Optional pre-selected capability version number, with `capabilityId`. */
  capabilityVersion?: number;
  /** Label of the button that opens the dialog; "New release" by default. */
  triggerLabel?: string;
  /** Called after a release is created, for callers that show releases from other queries. */
  onCreated?: () => void;
}

/** A dialog that drafts a release of a capability version for an environment. */
export function NewReleaseDialog({ capabilityId, capabilityVersion, triggerLabel = 'New release', onCreated }: NewReleaseDialogProps) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  type FormValues = z.input<typeof CreateReleaseSchema>;
  const form = useForm<FormValues>({
    resolver: zodResolver(CreateReleaseSchema),
    defaultValues: {
      capabilityId: capabilityId ?? '',
      capabilityVersion: capabilityVersion ?? 1,
      environment: 'dev',
      canaryPercent: 0,
    },
  });
  const capabilityIdValue = useWatch({ control: form.control, name: 'capabilityId' });
  const capabilityVersionValue = useWatch({ control: form.control, name: 'capabilityVersion' });
  const environmentValue = useWatch({ control: form.control, name: 'environment' });

  const capabilities = useQuery<CapabilitySummary[]>({
    queryKey: ['capabilities', 'new-release'],
    queryFn: async () => {
      const workspaces = await workspaceApi.list(1, 100);
      const projects = (await Promise.all(workspaces.data.map((workspace) => projectApi.list(workspace.id))))
        .flatMap((response) => response.data);
      const capabilityLists = await Promise.all(projects.map((project) => capabilityApi.list(project.id)));
      return capabilityLists.flatMap((response) => parseList(response.data, CapabilitySummarySchema));
    },
    enabled: open,
  });
  const versions = useQuery<VersionSummary[]>({
    queryKey: ['versions', 'by-cap', capabilityIdValue],
    queryFn: async () => {
      if (!capabilityIdValue) return [];
      const r = await versionApi.list(capabilityIdValue);
      const list = parseList(r.data, VersionSummarySchema);
      return list;
    },
    enabled: Boolean(capabilityIdValue),
  });
  const selectedVersion = useMemo(() => {
    const list = versions.data ?? [];
    return list.find((version) => version.version === capabilityVersionValue) ?? list[0];
  }, [versions.data, capabilityVersionValue]);

  const onSubmit = form.handleSubmit(async (data) => {
    await releaseApi.create({
      capabilityId: data.capabilityId,
      capabilityVersion: data.capabilityVersion,
      capabilityVersionId: selectedVersion?.id ?? null,
      manifest: selectedVersion?.manifest ?? '',
      environment: data.environment,
      canaryPercent: data.canaryPercent,
    } as Parameters<typeof releaseApi.create>[0]);
    await qc.invalidateQueries({ queryKey: ['releases'] });
    onCreated?.();
    setOpen(false);
    form.reset();
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button>
          <GitMerge className="mr-1.5 h-3.5 w-3.5" />
          {triggerLabel}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Create a release</DialogTitle>
          <DialogDescription>
            Draft a new release for a capability version. The activation gate requires 2 distinct, non-creator approvers.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} className="space-y-5">
          <FieldGroup>
            <Field label="Capability" htmlFor="rel-cap" error={form.formState.errors.capabilityId?.message} required>
              <ThemedSelect id="rel-cap"
                value={capabilityIdValue ?? ''}
                onValueChange={(v) => {
                  form.setValue('capabilityId', v, { shouldValidate: true });
                  form.setValue('capabilityVersion', 1, { shouldValidate: true });
                }}
                options={(capabilities.data ?? []).map((c) => ({ value: c.id, label: c.name }))}
                placeholder="Select capability"
              />
            </Field>
            <Field label="Version" htmlFor="rel-ver" error={form.formState.errors.capabilityVersion?.message} required>
              <ThemedSelect id="rel-ver"
                value={String(capabilityVersionValue ?? '1')}
                onValueChange={(v) => form.setValue('capabilityVersion', Number(v), { shouldValidate: true })}
                options={(versions.data ?? []).map((v) => ({ value: String(v.version), label: `v${v.version}` }))}
                placeholder="Select version"
              />
            </Field>
            <Field label="Environment" htmlFor="rel-env" error={form.formState.errors.environment?.message} required>
              <ThemedSelect id="rel-env"
                value={environmentValue ?? 'dev'}
                onValueChange={(v) =>
                  form.setValue('environment', v as 'dev' | 'staging' | 'prod', { shouldValidate: true })
                }
                options={[
                  { value: 'dev', label: 'Dev' },
                  { value: 'staging', label: 'Staging' },
                  { value: 'prod', label: 'Production' },
                ]}
              />
            </Field>
            <Field
              label="Manifest JSON"
              htmlFor="rel-manifest"
              hint="Loaded from the selected immutable capability version."
              required
            >
              <textarea
                id="rel-manifest"
                rows={6}
                readOnly
                className="w-full rounded-md border border-border-subtle bg-surface-2 p-2 font-mono text-xs text-text-muted"
                value={selectedVersion?.manifest ?? ''}
                aria-label="Selected version manifest"
              />
            </Field>
            <Field
              label="Canary percent"
              htmlFor="rel-canary"
              hint="0 = full rollout on activate"
              error={form.formState.errors.canaryPercent?.message}
            >
              <Input
                id="rel-canary"
                type="number"
                min={0}
                max={100}
                {...form.register('canaryPercent', { valueAsNumber: true })}
              />
            </Field>
          </FieldGroup>
          {form.formState.errors.root && (
            <p className="text-xs text-destructive" role="alert">
              {form.formState.errors.root.message}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={form.formState.isSubmitting || !selectedVersion}>
              {form.formState.isSubmitting ? (
                <>
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  Creating…
                </>
              ) : (
                'Create release'
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
