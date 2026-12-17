import { randomUUID } from 'node:crypto';
import { ManifestSchema, manifestFromIntentPlan, type IntentCase, type IntentSettingValues } from '@promptsheon/shared';
import type { CapabilityRepo } from '../repos/capability.js';
import type { DatasetRepo } from '../repos/dataset.js';
import type { GrantDecision, IntentBuild, IntentRepo } from '../repos/intent.js';
import type { ManifestRepo } from '../repos/manifest.js';
import type { ProjectRepo } from '../repos/project.js';
import type { PromptScanRepo } from '../repos/prompt-scan.js';
import type { VersionRepo } from '../repos/version.js';
import { authoredText } from '../security/authored-text.js';
import { scan } from '../security/prompt-scanner.js';
import type { CapabilitySettingsService, VersionSettingView } from './capability-settings.js';
import { DATA_CLASSES, type DataClass } from './execution-ports.js';
import { IntentNotConfirmedError, IntentNotFoundError } from './intent-service.js';

/** What the prompt scanner found in a manifest. */
type ScanFindings = ReturnType<typeof scan>['findings'];

/**
 * Where to build: a project in the intent's workspace, and an existing
 * capability or a name for a new one; with the values of the settings the
 * plan declares, by key. A setting left out has no value, and runs of the
 * built version are refused until a new version sets it.
 */
export type BuildTarget =
  | { seq: number; projectId: string; capabilityId: string; settings?: IntentSettingValues }
  | { seq: number; projectId: string; capabilityName: string; settings?: IntentSettingValues };

/** A build with whether it is of the version confirmed now, and the settings it was built with. */
export interface IntentBuildView extends IntentBuild {
  /** False once a later version is confirmed: the build must be made again from that version's plan. */
  current: boolean;
  /** The settings its capability version was built with, in declared order, secrets withheld. */
  settings: VersionSettingView[];
}

/** The confirmed version has no plan yet, or the plan was made for another version. */
export class IntentNotPlannedError extends Error {
  constructor(readonly seq: number) {
    super(`version ${seq} of the intent has no plan; plan it before building`);
    this.name = 'IntentNotPlannedError';
  }
}

/** How long a grant lasts when the person granting it does not say. */
export const DEFAULT_GRANT_DAYS = 30;
/** The longest a grant may last before someone must grant it again. */
export const MAX_GRANT_DAYS = 365;
/** How many calls a grant allows when the person granting it does not say. */
export const DEFAULT_GRANT_CALLS = 1_000;
/** The most calls one grant may allow before someone must grant it again. */
export const MAX_GRANT_CALLS = 1_000_000;
/** The most sensitive data a granted tool may touch when the person granting it does not say. */
export const DEFAULT_GRANT_DATA_CEILING: DataClass = 'internal';
const DAY_MS = 86_400_000;

/** What a person grants: for how long, for how many calls, and up to what data class. */
export interface GrantTerms {
  days?: number;
  maxCalls?: number;
  dataCeiling?: DataClass;
}

/** The plan's prompts carry findings the prompt scanner blocks, so nothing was built. */
export class BuildBlockedError extends Error {
  constructor(readonly findings: ScanFindings) {
    super('the planned prompts contain blocked security findings');
    this.name = 'BuildBlockedError';
  }
}

/** The person deciding an access request made the build that asked for it (maker-checker). */
export class GrantSelfDecisionError extends Error {
  constructor() {
    super('the person who made a build cannot decide its access requests (maker-checker)');
    this.name = 'GrantSelfDecisionError';
  }
}

/** Dependencies of {@link IntentBuildService}. */
export interface IntentBuildServiceDeps {
  intents: IntentRepo;
  projects: ProjectRepo;
  capabilities: CapabilityRepo;
  versions: VersionRepo;
  manifests: ManifestRepo;
  datasets: DatasetRepo;
  promptScans?: PromptScanRepo;
  /** Where the settings each version is built with are kept; needed to build a plan that declares settings. */
  settings?: Pick<CapabilitySettingsService, 'record' | 'view'>;
  /** Runs `work` in one database transaction, so a build lands whole or not at all. */
  atomically<T>(work: () => T): T;
  now?: () => Date;
}

/**
 * Turns a confirmed intent's plan into a capability version, keeping the link
 * to the intent version: the manifest records it, the build row names it, and
 * the plan's dev cases and sealed cases become separate datasets, the sealed
 * one unreadable by the goal evolver and never listed by the manifest. The
 * intent's permissions become access requests a person decides. The settings
 * the plan declares are recorded with the version, with the values given for
 * them, and fixed: changing one means building a new version.
 */
export class IntentBuildService {
  private readonly now: () => Date;

  constructor(private readonly deps: IntentBuildServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Build the plan of confirmed version `target.seq`.
   *
   * @throws IntentNotFoundError when the intent, project, capability or version is not the organization's.
   * @throws IntentNotConfirmedError when `target.seq` is not the confirmed version.
   * @throws IntentNotPlannedError when that version has no plan.
   * @throws BuildBlockedError when the prompt scanner blocks the planned prompts.
   * @throws UnknownSettingError when `target.settings` names a setting the plan does not declare.
   */
  build(organizationId: string, intentId: string, userId: string, target: BuildTarget): IntentBuildView {
    const { intents } = this.deps;
    const intent = intents.findByIdInOrg(intentId, organizationId);
    if (!intent) throw new IntentNotFoundError('intent');
    if (intent.confirmedSeq !== target.seq) throw new IntentNotConfirmedError(intent.confirmedSeq);
    const stored = intents.latestPlanInOrg(intentId, organizationId);
    if (!stored || stored.plan.intentSeq !== target.seq) throw new IntentNotPlannedError(target.seq);
    const version = intents.versionsInOrg(intentId, organizationId).find((candidate) => candidate.seq === target.seq);
    if (!version) throw new IntentNotFoundError('intent version');
    const project = this.deps.projects.findByIdInOrg(target.projectId, organizationId);
    if (!project || project.workspaceId !== intent.workspaceId) throw new IntentNotFoundError('project');
    const { plan } = stored;
    const declared = plan.settings ?? [];
    const settings = this.deps.settings;
    if (declared.length > 0 && !settings) throw new Error('the plan declares settings, and this build service has nowhere to keep them');
    const createdAt = this.now().toISOString();
    const buildId = randomUUID();

    const built = this.deps.atomically(() => {
      const capability = 'capabilityId' in target
        ? this.deps.capabilities.findByIdInOrg(target.capabilityId, organizationId)
        : this.deps.capabilities.createInOrg({ projectId: project.id, name: target.capabilityName, description: version.spec.goal }, organizationId);
      if (!capability || capability.projectId !== project.id) throw new IntentNotFoundError('capability');
      const nextVersion = this.deps.versions.findByCapabilityIdInOrg(capability.id, organizationId)
        .reduce((highest, existing) => Math.max(highest, existing.version), 0) + 1;
      const devDatasetId = this.dataset(organizationId, capability.id, `Intent v${target.seq} examples`, plan.devCases, false);
      const sealedDatasetId = this.dataset(organizationId, capability.id, `Intent v${target.seq} sealed test cases`, plan.sealedCases, true);
      const manifest = ManifestSchema.parse(manifestFromIntentPlan(plan, version.spec, {
        capabilityId: capability.id,
        id: `${capability.id}-v${nextVersion}`,
        devDatasetId,
        now: createdAt,
      }));
      const security = scan({ text: authoredText(manifest) });
      if (security.verdict === 'block') throw new BuildBlockedError(security.findings);
      const manifestJson = JSON.stringify(manifest);
      const manifestHash = this.deps.manifests.computeManifestHash(manifestJson);
      if (this.deps.manifests.create(manifest, organizationId, { goal: version.spec.goal, createdBy: userId }) !== manifestHash) {
        throw new Error('the stored manifest hash differs from the computed one');
      }
      const capabilityVersion = this.deps.versions.createInOrg({ capabilityId: capability.id, version: nextVersion, manifest: manifestJson, manifestHash, createdBy: userId }, organizationId);
      if (!capabilityVersion) throw new IntentNotFoundError('capability');
      settings?.record(organizationId, capabilityVersion.id, declared, target.settings ?? {}, userId);
      intents.recordBuild({
        id: buildId,
        intentId,
        seq: target.seq,
        capabilityVersionId: capabilityVersion.id,
        devDatasetId,
        sealedDatasetId,
        createdBy: userId,
        createdAt,
        grants: plan.grantRequests,
      });
      this.deps.promptScans?.record({ organizationId, actorId: userId, resourceKind: 'manifest', resourceId: manifestHash, verdict: security.verdict, findings: security.findings });
      return intents.buildsInOrg(intentId, organizationId).find((build) => build.id === buildId);
    });
    if (!built) throw new Error(`build ${buildId} vanished inside its own write`);
    return { ...built, current: true, settings: this.settingsOf(organizationId, built.capabilityVersionId) };
  }

  /** Every build of the organization's intent, newest first, each marked current or out of date. */
  builds(organizationId: string, intentId: string): IntentBuildView[] {
    const intent = this.deps.intents.findByIdInOrg(intentId, organizationId);
    if (!intent) throw new IntentNotFoundError('intent');
    return this.deps.intents.buildsInOrg(intentId, organizationId).map((build) => ({
      ...build,
      current: build.seq === intent.confirmedSeq,
      settings: this.settingsOf(organizationId, build.capabilityVersionId),
    }));
  }

  /**
   * The newest build of the organization's intent made from its confirmed
   * version, or null when that version is not built yet.
   *
   * @throws IntentNotFoundError when the organization has no such intent.
   */
  currentBuild(organizationId: string, intentId: string): IntentBuildView | null {
    return this.builds(organizationId, intentId).find((build) => build.current) ?? null;
  }

  /**
   * Grant, for `days` days, or deny one pending access request.
   *
   * @throws IntentNotFoundError when the organization's intent has no such pending request.
   * @throws GrantSelfDecisionError when `userId` made the build that asked for it.
   */
  decideGrant(organizationId: string, intentId: string, grantId: string, userId: string, decision: 'granted' | 'denied', terms: GrantTerms = {}): IntentBuildView[] {
    const { days = DEFAULT_GRANT_DAYS, maxCalls = DEFAULT_GRANT_CALLS, dataCeiling = DEFAULT_GRANT_DATA_CEILING } = terms;
    if (!Number.isInteger(days) || days < 1 || days > MAX_GRANT_DAYS) throw new RangeError(`a grant lasts 1 to ${MAX_GRANT_DAYS} days`);
    if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > MAX_GRANT_CALLS) throw new RangeError(`a grant allows 1 to ${MAX_GRANT_CALLS} calls`);
    if (!DATA_CLASSES.includes(dataCeiling)) throw new RangeError(`a grant's data ceiling is one of ${DATA_CLASSES.join(', ')}`);
    const build = this.builds(organizationId, intentId).find((candidate) => candidate.grants.some((grant) => grant.id === grantId));
    if (build?.createdBy === userId) throw new GrantSelfDecisionError();
    const now = this.now();
    const ruling: GrantDecision = decision === 'granted'
      ? { status: 'granted', expiresAt: new Date(now.getTime() + days * DAY_MS).toISOString(), maxCalls, dataCeiling }
      : { status: 'denied' };
    if (!this.deps.intents.decideGrant(intentId, organizationId, grantId, ruling, userId, now.toISOString())) {
      throw new IntentNotFoundError('pending access request');
    }
    return this.builds(organizationId, intentId);
  }

  private settingsOf(organizationId: string, capabilityVersionId: string): VersionSettingView[] {
    return this.deps.settings?.view(organizationId, capabilityVersionId) ?? [];
  }

  /** A dataset of `cases`, or null when there are none. */
  private dataset(organizationId: string, capabilityId: string, name: string, cases: readonly IntentCase[], sealed: boolean): string | null {
    if (cases.length === 0) return null;
    const dataset = this.deps.datasets.createInOrg({
      capabilityId,
      name,
      description: sealed ? 'Held back to test the build; never shown while building.' : 'Confirmed examples to build against.',
      sealed,
    }, organizationId);
    if (!dataset) throw new IntentNotFoundError('capability');
    for (const testCase of cases) {
      this.deps.datasets.addCaseInOrg(dataset.id, organizationId, {
        inputs: JSON.stringify({ input: testCase.input }),
        expected: JSON.stringify(testCase.expected),
        description: `${testCase.kind} example ${testCase.exampleId}`,
      });
    }
    return dataset.id;
  }
}
