'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Plus } from 'lucide-react';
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
import { Field } from '@/components/brand/field';
import { ThemedSelect } from '@/components/brand/themed-select';
import { QueryError } from '@/components/brand/query-error';
import { useOrganizationCapabilities } from '@/hooks/use-organization-capabilities';
import { capabilitySectionHref } from '@/lib/capability-sections';

/**
 * Starts an eval run by asking which capability to evaluate, then opening that capability's
 * Evaluations page, where its release and dataset are picked. An eval run always belongs to
 * a capability's release, so there is no capability-free form to send a person to.
 */
export function NewEvalRunDialog({ triggerLabel = 'New eval run', variant = 'default' }: { triggerLabel?: string; variant?: 'default' | 'outline' }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [capabilityId, setCapabilityId] = useState('');
  const capabilities = useOrganizationCapabilities(open);
  const options = (capabilities.data ?? []).map((capability) => ({ value: capability.id, label: capability.name }));

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant={variant}>
          <Plus className="mr-1.5 h-3.5 w-3.5" />
          {triggerLabel}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>New eval run</DialogTitle>
          <DialogDescription>
            Pick the capability to evaluate. Its Evaluations page then asks for the release and the dataset.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!capabilityId) return;
            setOpen(false);
            // The capability's Evaluations page picks the release and dataset.
            router.push(capabilitySectionHref(capabilityId, 'eval'));
          }}
        >
          {capabilities.isError ? (
            <QueryError message={capabilities.error} onRetry={() => void capabilities.refetch()} />
          ) : (
            <Field label="Capability" htmlFor="eval-run-capability" required>
              <ThemedSelect
                id="eval-run-capability"
                value={capabilityId}
                onValueChange={setCapabilityId}
                options={options}
                disabled={capabilities.isPending || options.length === 0}
                placeholder={capabilities.isPending ? 'Loading capabilities…' : options.length === 0 ? 'No capabilities yet' : 'Select capability'}
              />
            </Field>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" disabled={!capabilityId}>Continue</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
