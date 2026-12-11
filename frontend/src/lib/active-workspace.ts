'use client';

import * as React from 'react';
import { usePathname } from 'next/navigation';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { workspaceApi, type WorkspaceRow } from '@/lib/api';

/** Where the workspace the user last chose is kept between visits. */
const STORAGE_KEY = 'promptsheon.activeWorkspace';
/** Fired in this tab when the choice changes; `storage` covers other tabs. */
const CHANGE_EVENT = 'promptsheon:active-workspace';
const WORKSPACE_ROUTE = /^\/app\/workspaces\/([^/]+)/;

/** The workspace a `/app/workspaces/:id/...` route is showing, if any. */
export function workspaceIdFromPath(pathname: string): string | undefined {
  return WORKSPACE_ROUTE.exec(pathname)?.[1];
}

function readChoice(): string | null {
  return window.localStorage.getItem(STORAGE_KEY);
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('storage', onChange);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener('storage', onChange);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

/** Records the workspace the user chose, for every page that shows workspace data. */
export function chooseWorkspace(id: string): void {
  window.localStorage.setItem(STORAGE_KEY, id);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/** The organization's workspaces and the one pages should show. */
export interface ActiveWorkspace {
  /** The workspaces query, for loading and error states. */
  workspaces: UseQueryResult<WorkspaceRow[]>;
  /** The workspace pages show, or undefined while loading or when there is none. */
  workspace: WorkspaceRow | undefined;
}

/**
 * The workspace every workspace-scoped page shows: the one in the URL on a
 * workspace route (which also becomes the remembered choice), else the one the
 * user last chose, else the first. A choice that no longer exists (deleted, or
 * another organization's) is ignored.
 */
export function useActiveWorkspace(options: { enabled?: boolean } = {}): ActiveWorkspace {
  const pathname = usePathname();
  const workspaces = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => workspaceApi.list().then((r) => r.data),
    enabled: options.enabled ?? true,
  });
  const chosen = React.useSyncExternalStore(subscribe, readChoice, () => null);
  const list = workspaces.data ?? [];
  const routeId = workspaceIdFromPath(pathname);
  const routeIsKnown = list.some((w) => w.id === routeId);
  const preferred = [routeIsKnown ? routeId : undefined, chosen].find((id) => id && list.some((w) => w.id === id));
  const workspace = list.find((w) => w.id === preferred) ?? list[0];

  // Opening a workspace by URL makes it the one the other pages show afterwards.
  React.useEffect(() => {
    if (routeId && routeIsKnown && routeId !== chosen) chooseWorkspace(routeId);
  }, [routeId, routeIsKnown, chosen]);

  return { workspaces, workspace };
}
