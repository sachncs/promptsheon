'use client';

import { useMemo, useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { z } from 'zod';
import { GitBranchPlus } from 'lucide-react';
import { repoApi, getErrorMessage } from '@/lib/api';
import { newBranchFormSchema } from '@/lib/repo-workflow';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Field } from '@/components/brand/field';
import { ThemedSelect } from '@/components/brand/themed-select';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

type NewBranchValues = z.infer<ReturnType<typeof newBranchFormSchema>>;

/** Props of {@link NewBranchDialog}. */
export interface NewBranchDialogProps {
  repositoryId: string;
  branchNames: readonly string[];
  /** The branch the new one starts from unless the person picks another. */
  defaultFrom: string;
  /** Called with the created branch's name, e.g. to select it. */
  onCreated: (name: string) => void;
}

/** Creates a branch starting at an existing branch's head. */
export function NewBranchDialog({ repositoryId, branchNames, defaultFrom, onCreated }: NewBranchDialogProps) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const schema = useMemo(() => newBranchFormSchema(new Set(branchNames)), [branchNames]);
  const form = useForm<NewBranchValues>({
    resolver: zodResolver(schema),
    defaultValues: { name: '', fromBranch: defaultFrom },
  });
  const fromBranch = useWatch({ control: form.control, name: 'fromBranch' });

  const create = useMutation({
    mutationFn: (values: NewBranchValues) =>
      repoApi.createBranch(repositoryId, { name: values.name, fromBranch: values.fromBranch }),
    onSuccess: async (branch) => {
      await qc.invalidateQueries({ queryKey: ['branches', repositoryId] });
      setOpen(false);
      onCreated(branch.name);
    },
  });

  const onSubmit = form.handleSubmit(async (values) => {
    // The mutation keeps the error for the alert below; nothing else needs the rejection.
    await create.mutateAsync(values).catch(() => undefined);
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          form.reset({ name: '', fromBranch: defaultFrom });
          create.reset();
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <GitBranchPlus className="mr-1 h-3 w-3" />
          New branch
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Create a branch</DialogTitle>
          <DialogDescription>The new branch starts at the head commit of the branch you pick.</DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} noValidate className="space-y-4">
          <Field label="Branch name" htmlFor="new-branch-name" hint="letters, digits, . _ - /" error={form.formState.errors.name?.message} required>
            <Input id="new-branch-name" className="font-mono text-xs" autoComplete="off" {...form.register('name')} />
          </Field>
          <Field label="Start from" htmlFor="new-branch-from" error={form.formState.errors.fromBranch?.message}>
            <ThemedSelect
              id="new-branch-from"
              value={fromBranch}
              onValueChange={(value) => form.setValue('fromBranch', value, { shouldValidate: true })}
              options={branchNames.map((name) => ({ value: name, label: name }))}
              ariaLabel="Start from"
            />
          </Field>
          {create.isError ? (
            <p role="alert" className="text-xs text-destructive">
              {getErrorMessage(create.error, 'The branch could not be created.')}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={create.isPending}>
              Create branch
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
