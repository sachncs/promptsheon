import { z } from 'zod';
import { ApiError, client } from './api';
import {
  CapabilityRepoBindingSchema,
  CapabilitySyncPreviewSchema,
  RepositoryPathBindingSchema,
  type BindFormValues,
  type CapabilityRepoBinding,
  type CapabilitySyncPreview,
  type RepositoryPathBinding,
} from './capability-binding';

const BindingEnvelopeSchema = z.object({ binding: CapabilityRepoBindingSchema.nullable() });
const BindingCreatedSchema = z.object({
  binding: CapabilityRepoBindingSchema,
  version: z.object({ id: z.string(), version: z.number().int() }).passthrough().nullable(),
});

function invalid(what: string): ApiError {
  return new ApiError(`The server returned invalid ${what}.`, { code: 'INVALID_RESPONSE' });
}

/** Clients of the capability repository binding routes. */
export const capabilityBindingApi = {
  /** The capability's binding, or null when it is unbound. */
  get: async (capabilityId: string): Promise<CapabilityRepoBinding | null> => {
    const r = await client.get<unknown>(`/capabilities/${encodeURIComponent(capabilityId)}/repo-binding`);
    const parsed = BindingEnvelopeSchema.safeParse(r.data);
    if (!parsed.success) throw invalid('capability binding data');
    return parsed.data.binding;
  },
  /** Binds the capability to a repository file; the server makes a version from the file when it is new. */
  bind: async (capabilityId: string, values: BindFormValues): Promise<z.infer<typeof BindingCreatedSchema>> => {
    const r = await client.put<unknown>(`/capabilities/${encodeURIComponent(capabilityId)}/repo-binding`, values);
    const parsed = BindingCreatedSchema.safeParse(r.data);
    if (!parsed.success) throw invalid('capability binding data');
    return parsed.data;
  },
  /** Unbinds the capability; its versions keep their source. */
  unbind: async (capabilityId: string): Promise<void> => {
    await client.delete(`/capabilities/${encodeURIComponent(capabilityId)}/repo-binding`);
  },
  /** The repository's paths that drive a capability, on every branch. */
  listForRepository: async (repositoryId: string): Promise<RepositoryPathBinding[]> => {
    const r = await client.get<unknown>(`/repos/${encodeURIComponent(repositoryId)}/capability-bindings`);
    const parsed = z.array(RepositoryPathBindingSchema).safeParse(r.data);
    if (!parsed.success) throw invalid('repository binding data');
    return parsed.data;
  },
  /** What merging the merge request would do to the capabilities bound to its target's files. */
  previewMerge: async (mergeRequestId: string): Promise<CapabilitySyncPreview> => {
    const r = await client.get<unknown>(`/merge-requests/${encodeURIComponent(mergeRequestId)}/capability-sync`);
    const parsed = CapabilitySyncPreviewSchema.safeParse(r.data);
    if (!parsed.success) throw invalid('merge preview data');
    return parsed.data;
  },
};
