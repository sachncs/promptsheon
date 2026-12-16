'use client';

import { useQuery } from '@tanstack/react-query';
import { userApi } from '@/lib/api';

/**
 * The display name of the organization member `userId`, read once per member and cached. Until
 * it is read, and for an id that names no member (such as `api` or a removed user), it is the id
 * itself, so a page always has something to show.
 */
export function useMemberName(userId: string | null | undefined): string {
  const user = useQuery({
    queryKey: ['user', userId],
    queryFn: () => userApi.get(userId!).then((r) => r.data),
    enabled: Boolean(userId),
    retry: false,
    staleTime: Infinity,
  });
  return user.data?.name ?? userId ?? 'unknown';
}
