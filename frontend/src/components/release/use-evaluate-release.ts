'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { releaseApi } from '@/lib/api';
import { getErrorMessage } from '@/lib/errors';
import { useToast } from '@/components/brand/toast';
import { promotionChecksKey } from '@/components/release/promotion-checks';

/** TanStack Query key root of every eval run list; a started evaluation adds runs to them. */
const EVAL_RUNS_QUERY_ROOT = ['eval-runs'] as const;

/**
 * Starts the product's own evaluation of a release (`POST /api/releases/:id/evaluate`): it runs
 * the release on every dataset of its capability, one eval run per dataset, and only it can meet
 * the "passing evaluation" promotion check. Toasts the outcome; `whereRunsShow` finishes the
 * success toast by saying where the runs appear on the calling page.
 */
export function useEvaluateRelease(whereRunsShow: string) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: (releaseId: string) => releaseApi.evaluate(releaseId),
    onSuccess: (started) => {
      void queryClient.invalidateQueries({ queryKey: EVAL_RUNS_QUERY_ROOT });
      void queryClient.invalidateQueries({ queryKey: promotionChecksKey(started.releaseId) });
      toast({
        title: 'Release evaluation started',
        // An interrupted evaluation that could not be continued starts afresh, executing (and charging) every case again: say why.
        description: started.freshStartReason
          ? `Started afresh, since the interrupted evaluation could not be continued: ${started.freshStartReason}.`
          : whereRunsShow,
        variant: 'success',
      });
    },
    onError: (err) => toast({ title: 'Could not evaluate the release', description: getErrorMessage(err), variant: 'destructive' }),
  });
}
