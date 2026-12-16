'use client';

import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { capabilityApi, parseList, projectApi, workspaceApi } from '@/lib/api';

/** A capability as a picker lists it. */
export interface CapabilitySummary {
  id: string;
  name: string;
}

const CapabilitySummarySchema = z.object({ id: z.string(), name: z.string() });

/**
 * Every capability of the caller's organization, across its workspaces and projects, for the
 * dialogs that ask which capability to act on. Read only while `enabled` (a dialog is open).
 */
export function useOrganizationCapabilities(enabled: boolean) {
  return useQuery<CapabilitySummary[]>({
    queryKey: ['capabilities', 'organization'],
    queryFn: async () => {
      const workspaces = await workspaceApi.list(1, 100);
      const projects = (await Promise.all(workspaces.data.map((workspace) => projectApi.list(workspace.id))))
        .flatMap((response) => response.data);
      const capabilityLists = await Promise.all(projects.map((project) => capabilityApi.list(project.id)));
      return capabilityLists.flatMap((response) => parseList(response.data, CapabilitySummarySchema));
    },
    enabled,
  });
}
