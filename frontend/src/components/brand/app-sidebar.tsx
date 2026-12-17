'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useRouter } from 'next/navigation';
import * as React from 'react';
import {
  LayoutDashboard, FolderOpen, Boxes, Workflow, BookOpen, Compass, Flag, Bot, Gauge,
  GitBranch, Target, Activity, CalendarClock, FlaskConical, Beaker,
  ShieldCheck, ScrollText, Users, KeyRound, Webhook, Cog, Search, GitMerge, ListChecks, GitPullRequest, FileSearch,
  ChevronDown, ChevronRight, ChevronUp, Inbox, Lightbulb, LogOut, Monitor, Moon, Sun,
  Power, ShieldAlert, Bell, BellRing, Layers,
} from 'lucide-react';
import { Logo } from '@/brand/logo';
import { ThemedSelect } from '@/components/brand/themed-select';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { chooseWorkspace, useActiveWorkspace } from '@/lib/active-workspace';
import { clearSession } from '@/lib/session';
import { authApi } from '@/lib/api';
import { ACTIVE_ALERTS_HREF, unacknowledgedAlerts } from '@/lib/alerts';
import { useSession } from '@/hooks/use-session';
import { useActiveAlerts } from '@/hooks/use-active-alerts';
import { useTheme } from '@/components/theme/theme-provider';
import { cn } from '@/lib/utils';

interface NavItem {
  href: string;
  label: string;
  icon: React.ElementType;
}

interface NavGroup {
  label: string;
  items: NavItem[];
}

const groups: NavGroup[] = [
  {
    label: 'Overview',
    items: [
      { href: '/app', label: 'Control plane', icon: LayoutDashboard },
      // Projects hold the capabilities a person works on daily, so they sit at the top, not under Settings.
      { href: '/app/workspaces', label: 'Workspaces', icon: FolderOpen },
      { href: '/app/projects', label: 'Projects', icon: Layers },
      { href: ACTIVE_ALERTS_HREF, label: 'Alerts', icon: BellRing },
    ],
  },
  {
    label: 'Repositories',
    items: [
      { href: '/app/repos', label: 'Repositories', icon: GitBranch },
      { href: '/app/merge-requests', label: 'Merge requests', icon: GitMerge },
      { href: '/app/search', label: 'Search', icon: Search },
    ],
  },
  {
    label: 'Build',
    items: [
      { href: '/app/intents', label: 'Intents', icon: Lightbulb },
      { href: '/app/agents', label: 'Agents', icon: Bot },
      { href: '/app/capabilities', label: 'Registry', icon: Boxes },
      { href: '/app/editor', label: 'DAG editor', icon: Workflow },
      { href: '/app/knowledge', label: 'Knowledge', icon: BookOpen },
      { href: '/app/compiler', label: 'Compiler', icon: Compass },
      { href: '/app/feature-flags', label: 'Feature flags', icon: Flag },
    ],
  },
  {
    label: 'Release',
    items: [
      { href: '/app/releases', label: 'Releases', icon: GitBranch },
      { href: '/app/goals', label: 'Goals', icon: Target },
      { href: '/app/inbox', label: 'Inbox', icon: Inbox },
      { href: '/app/red-team', label: 'Red team', icon: ShieldAlert },
      { href: '/app/autonomy', label: 'Autonomy', icon: Power },
      { href: '/app/operations', label: 'Operations', icon: Activity },
      { href: '/app/schedules', label: 'Schedules', icon: CalendarClock },
    ],
  },
  {
    label: 'Observability',
    items: [
      { href: '/app/traces', label: 'Traces', icon: Activity },
      { href: '/app/alerts/rules', label: 'Alert rules', icon: Bell },
      { href: '/app/evidence', label: 'Evidence', icon: FileSearch },
      { href: '/app/playground', label: 'Playground', icon: Beaker },
      { href: '/app/audit', label: 'Audit log', icon: ScrollText },
      { href: '/app/audit/reports', label: 'Audit reports', icon: ScrollText },
    ],
  },
  {
    label: 'Quality',
    items: [
      { href: '/app/eval', label: 'Eval runs', icon: FlaskConical },
      { href: '/app/eval/suites', label: 'Suites', icon: ListChecks },
      { href: '/app/approvals', label: 'Approvals', icon: ShieldCheck },
      { href: '/app/permissions', label: 'Permissions', icon: KeyRound },
      { href: '/app/mutation-proposals', label: 'Mutation proposals', icon: GitPullRequest },
    ],
  },
  {
    label: 'Settings',
    items: [
      { href: '/app/admin/cost', label: 'Cost & analytics', icon: Activity },
      { href: '/app/admin/budgets', label: 'Spend budgets', icon: Gauge },
      { href: '/app/admin/analytics', label: 'Per-user analytics', icon: Users },
      { href: '/app/admin/quotas', label: 'User quotas', icon: Gauge },
      { href: '/app/admin/teams', label: 'Teams + SSO', icon: Users },
      { href: '/app/admin/security', label: 'Prompt security', icon: Users },
      { href: '/app/vault', label: 'Vault', icon: KeyRound },
      { href: '/app/settings/signing-keys', label: 'Signing keys', icon: ShieldCheck },
      { href: '/app/settings/retention', label: 'Data retention', icon: Gauge },
      { href: '/app/users', label: 'Users', icon: Users },
      { href: '/app/api-keys', label: 'API keys', icon: KeyRound },
      { href: '/app/webhooks', label: 'Webhooks', icon: Webhook },
      { href: '/app/settings', label: 'Settings', icon: Cog },
    ],
  },
];

function matchesNavHref(pathname: string, href: string): boolean {
  if (href === '/app') return pathname === href;
  return pathname === href || pathname.startsWith(`${href}/`);
}

const allNavHrefs = groups.flatMap((group) => group.items.map((item) => item.href));

/**
 * An item is active when it is the most specific nav entry matching the
 * path, so /app/settings does not light up beside /app/settings/retention.
 */
function isNavItemActive(pathname: string, href: string): boolean {
  if (!matchesNavHref(pathname, href)) return false;
  return !allNavHrefs.some((other) => other.length > href.length && matchesNavHref(pathname, other));
}

/**
 * A count beside a nav entry, such as the alerts still firing unacknowledged. The number is
 * shown; the words are for screen readers, which would otherwise read a bare number.
 */
function NavCount({ count, noun }: { count: number; noun: string }) {
  return (
    // Destructive text on its own tint: solid white-on-destructive falls short of 4.5:1 in the dark theme.
    <span className="ml-auto inline-flex min-w-5 items-center justify-center rounded-full bg-destructive/15 px-1.5 text-[11px] font-semibold leading-5 text-destructive ring-1 ring-inset ring-destructive/30">
      {count}
      <span className="sr-only"> {noun}</span>
    </span>
  );
}

function NavGroupSection({
  group,
  pathname,
  hasActive,
  last,
  onNavigate,
  counts,
}: {
  group: NavGroup;
  pathname: string;
  hasActive: boolean;
  last?: boolean;
  onNavigate?: (() => void) | undefined;
  /** Counts to show beside entries, by href; zero is not shown. */
  counts: ReadonlyMap<string, { count: number; noun: string }>;
}) {
  const [open, setOpen] = React.useState(hasActive);
  const groupId = `navigation-${group.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  // A collapsed group still shows its entries' counts, so a firing alert is seen from any page.
  const groupCount = group.items.reduce((sum, item) => sum + (counts.get(item.href)?.count ?? 0), 0);

  return (
    <div className={cn('py-2', !last && 'border-b border-border-subtle')}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-controls={groupId}
        className="flex w-full items-center justify-between px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-text-subtle hover:text-text-muted"
      >
        <span>{group.label}</span>
        <span className="flex items-center gap-2">
          {!open && groupCount > 0 && <NavCount count={groupCount} noun={groupCount === 1 ? 'alert firing' : 'alerts firing'} />}
          {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        </span>
      </button>
      {open && (
        <nav id={groupId} aria-label={`${group.label} navigation`} className="space-y-0.5 px-2">
          {group.items.map((item) => {
            const Icon = item.icon;
            const isActive = isNavItemActive(pathname, item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                {...(onNavigate ? { onClick: onNavigate } : {})}
                aria-current={isActive ? 'page' : undefined}
                className={cn(
                  'flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-[13px] font-medium transition-colors',
                  isActive
                    ? 'bg-brand-50 text-brand-700 ring-1 ring-brand-200 dark:bg-surface-2 dark:text-text-strong dark:ring-border-subtle'
                    : 'text-text-muted hover:bg-surface-2/60 hover:text-text-default',
                )}
              >
                <Icon className="h-4 w-4 opacity-70" />
                {item.label}
                {(counts.get(item.href)?.count ?? 0) > 0 && (
                  <NavCount count={counts.get(item.href)?.count ?? 0} noun={counts.get(item.href)?.noun ?? ''} />
                )}
              </Link>
            );
          })}
        </nav>
      )}
    </div>
  );
}

export function AppSidebar({
  mobileOpen = false,
  onMobileClose,
}: {
  mobileOpen?: boolean;
  onMobileClose?: (() => void) | undefined;
}) {
  const pathname = usePathname();
  const session = useSession();
  const router = useRouter();
  const [userOpen, setUserOpen] = React.useState(false);
  const { theme, setTheme } = useTheme();
  const userMenuRef = React.useRef<HTMLDivElement | null>(null);

  const { workspaces, workspace: currentWs } = useActiveWorkspace({ enabled: Boolean(session) });
  const activeAlerts = useActiveAlerts();
  const firing = unacknowledgedAlerts(activeAlerts.data ?? []).length;
  const counts = new Map([[ACTIVE_ALERTS_HREF, { count: firing, noun: firing === 1 ? 'alert firing' : 'alerts firing' }]]);
  const workspaceList = workspaces.data ?? [];
  const currentWsId = currentWs?.id;

  React.useEffect(() => {
    function onClick(e: MouseEvent) {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setUserOpen(false);
      }
    }
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, []);

  React.useEffect(() => {
    if (!mobileOpen) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') onMobileClose?.();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [mobileOpen, onMobileClose]);

  return (
    <>
      {mobileOpen && (
        <button
          type="button"
          className="fixed inset-0 z-40 bg-black/40 backdrop-blur-[1px] md:hidden"
          onClick={onMobileClose}
          aria-label="Close navigation"
        />
      )}
      <aside
        id="app-mobile-navigation"
        aria-label="Application navigation"
        className={cn(
          'w-64 shrink-0 flex-col border-r border-border-subtle bg-surface-1',
          mobileOpen ? 'fixed inset-y-0 left-0 z-50 flex shadow-3 md:static md:z-auto md:shadow-none' : 'hidden md:flex',
        )}
      >
        <div className="flex h-14 items-center border-b border-border-subtle px-4">
          <Link href="/app" aria-label="Promptsheon home">
            <Logo size="sm" />
          </Link>
        </div>

      {workspaces.isError ? (
        <div className="border-b border-border-subtle p-3">
          <div className="text-xs text-destructive">Unable to load workspaces.</div>
          <button
            type="button"
            className="mt-2 text-xs font-medium text-brand-highlight hover:underline"
            onClick={() => void workspaces.refetch()}
          >
            Try again
          </button>
        </div>
      ) : workspaceList.length > 0 && (
        <div className="border-b border-border-subtle p-3">
          <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-text-subtle">Workspace</div>
          <div className="mt-2">
            <ThemedSelect
              value={currentWsId}
              onValueChange={(id) => {
                chooseWorkspace(id);
                router.push(`/app/workspaces/${id}`);
              }}
              options={workspaceList.map((w) => ({ value: w.id, label: w.name ?? w.id.slice(0, 8) }))}
              ariaLabel="Active workspace"
              triggerClassName="w-full text-sm"
            />
          </div>
          {currentWs?.name && (
            <div className="mt-2 flex items-center justify-between text-xs text-text-subtle">
              <span className="truncate">{workspaceList.length} workspace(s)</span>
              <Badge>Self-hosted</Badge>
            </div>
          )}
        </div>
      )}

      <div className="flex-1 overflow-y-auto">
        {groups.map((group, i) => {
          const hasActive = group.items.some((item) => isNavItemActive(pathname, item.href));
          return (
            <NavGroupSection
              key={`${group.label}-${hasActive}`}
              group={group}
              pathname={pathname}
              hasActive={hasActive}
              last={i === groups.length - 1}
              onNavigate={onMobileClose}
              counts={counts}
            />
          );
        })}
      </div>

      <Separator />
      <div className="relative px-4 py-3" ref={userMenuRef}>
        {session ? (
          <button
            type="button"
            onClick={() => setUserOpen((v) => !v)}
            aria-expanded={userOpen}
            className="flex w-full items-center gap-3 rounded-md px-1 py-1 text-left hover:bg-surface-2"
          >
            <Avatar className="h-8 w-8 text-xs">
              <AvatarFallback className="bg-brand text-brand-foreground">
                {session.userName?.slice(0, 2).toUpperCase() ?? 'U'}
              </AvatarFallback>
            </Avatar>
            <div className="flex-1 min-w-0">
              <div className="truncate text-[13px] font-medium text-text-strong">{session.userName}</div>
              <div className="truncate text-xs text-text-subtle">{session.orgName}</div>
            </div>
            {userOpen ? <ChevronDown className="h-3 w-3 text-text-subtle" /> : <ChevronUp className="h-3 w-3 text-text-subtle" />}
          </button>
        ) : (
          <Link href="/onboarding" className="text-xs text-brand-highlight hover:underline">
            Set up workspace
          </Link>
        )}
        {session && userOpen && (
          <div className="absolute bottom-full left-3 right-3 mb-2 rounded-xl border border-border-subtle bg-surface-1 p-2 shadow-3">
            <div className="px-2 py-1 text-xs text-text-subtle">Theme</div>
            <div className="mt-1 grid grid-cols-3 gap-1">
              <button
                type="button"
                onClick={() => setTheme('light')}
                aria-pressed={theme === 'light'}
                className={cn(
                  'flex flex-col items-center gap-1 rounded-md py-2 text-xs transition-colors',
                  theme === 'light' ? 'bg-brand-50 text-brand-700 dark:bg-surface-2 dark:text-text-strong' : 'text-text-muted hover:bg-surface-2',
                )}
              >
                <Sun className="size-3.5" /> Light
              </button>
              <button
                type="button"
                onClick={() => setTheme('dark')}
                aria-pressed={theme === 'dark'}
                className={cn(
                  'flex flex-col items-center gap-1 rounded-md py-2 text-xs transition-colors',
                  theme === 'dark' ? 'bg-brand-50 text-brand-700 dark:bg-surface-2 dark:text-text-strong' : 'text-text-muted hover:bg-surface-2',
                )}
              >
                <Moon className="size-3.5" /> Dark
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
                  setTheme(next);
                }}
                className="flex flex-col items-center gap-1 rounded-md py-2 text-xs text-text-muted hover:bg-surface-2"
              >
                <Monitor className="size-3.5" /> System
              </button>
            </div>
            <div className="my-2 border-t border-border-subtle" />
            <button
              type="button"
              onClick={() => {
                void authApi.logout().catch(() => undefined);
                clearSession();
                router.push('/');
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs text-text-muted hover:bg-surface-2 hover:text-text-strong"
            >
              <LogOut className="size-3.5" /> Sign out
            </button>
          </div>
        )}
      </div>
      </aside>
    </>
  );
}
