import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cedar from '@cedar-policy/cedar-wasm';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_POLICY_PATH = resolve(HERE, '..', '..', 'policies', 'promptsheon.cedar');

/** Principal, action, resource and context of a Cedar authorization query. */
export interface CedarRequest {
  /**
   * Principal entity UID in our namespace, e.g.
   * `{ __entity: { type: 'User', id: 'u-1' } }`.
   */
  principal: cedar.EntityUidJson;
  /** Action entity UID, e.g. `{ __entity: { type: 'Action', id: 'Agent::Publish' } }`. */
  action: cedar.EntityUidJson;
  /** Resource entity UID, e.g. `{ __entity: { type: 'Agent', id: 'a-1' } }`. */
  resource: cedar.EntityUidJson;
  /** Optional context. Cedar evaluates `when`/`unless` clauses
   * against this record; pass it through as JSON. */
  context?: Record<string, unknown>;
  /**
   * Entities with attributes or parents, such as a user whose parent is
   * their role. A principal, action or resource not listed here is
   * evaluated as a bare entity.
   */
  entities?: cedar.EntityJson[];
}

/** Cedar decision: whether the request is allowed and the policies that determined it. */
export interface CedarResult {
  /**
   * The decision the policy made. Default-deny makes `allow: false`
   * the safe fallback on any engine error.
   */
  allow: boolean;
  /** Diagnostics from the engine — empty on a clean allow/deny. */
  reasons: string[];
  /**
   * Ids (from each policy's `@id` annotation) of the policies that decided
   * the request: the permits that allowed it, or the forbids that denied
   * it, sorted. Empty when nothing matched and the default deny applied.
   */
  policies: string[];
}

interface LoadedPolicy {
  policySet: cedar.PolicySet;
  schema: cedar.Schema;
}

/**
 * Wraps `@cedar-policy/cedar-wasm` so callers don't need to know
 * the JSON shapes the engine expects. Loads the policy file once
 * per process (cached) and reuses the parsed source + Schema
 * across every `authorize()` call.
 *
 * `reasons` always includes the engine's diagnostics, which is what
 * `policy:eval` uses for the regression matrix.
 */
export class CedarAuthorizer {
  private cached: LoadedPolicy | null = null;
  private readonly policyPath: string;

  constructor(opts: { policyPath?: string } = {}) {
    this.policyPath = opts.policyPath ?? DEFAULT_POLICY_PATH;
  }

  /**
   * Load + parse the policy file. Idempotent; subsequent calls
   * return the cached source + Schema. Throws on a parse failure
   * — fail fast so a bad policy file doesn't silently fall open.
   */
  load(): void {
    if (this.cached) return;
    const source = readFileSync(this.policyPath, 'utf-8');
    const policySet: cedar.PolicySet = { staticPolicies: namedPolicies(source, this.policyPath) };
    const probe = cedar.checkParsePolicySet(policySet);
    if (probe.type !== 'success') {
      throw new Error(
        `failed to parse Cedar policy at ${this.policyPath}: ${JSON.stringify(probe.errors)}`,
      );
    }
    // Validate the policy against the schema so any
    // `Type::"id"` reference that doesn't exist in the schema
    // fails at boot rather than at evaluation time.
    const validationResult = cedar.validate({
      schema: PROMPTSHEON_SCHEMA,
      policies: policySet,
    });
    if (validationResult.type === 'failure') {
      throw new Error(
        `Cedar policy validation failed: ${JSON.stringify(validationResult.errors)}`,
      );
    }
    this.cached = { policySet, schema: PROMPTSHEON_SCHEMA };
  }

  /**
   * Evaluate one request. Returns `{ allow: false, reasons: [...] }`
   * on any engine failure — the safe default.
   *
   * Caller must call `load()` at least once before the first
   * `authorize()` call. Subsequent calls reuse the cache.
   */
  authorize(request: CedarRequest): CedarResult {
    if (!this.cached) {
      throw new Error('CedarAuthorizer.load() must run before authorize()');
    }
    const call: cedar.AuthorizationCall = {
      principal: request.principal,
      action: request.action,
      resource: request.resource,
      context: contextToJson(request.context ?? {}),
      policies: this.cached.policySet,
      entities: entitiesOf(request),
      schema: this.cached.schema as cedar.Schema,
    };
    const result = cedar.isAuthorized(call);
    if (result.type !== 'success') {
      return { allow: false, reasons: result.errors.map(diagnosticString), policies: [] };
    }
    return {
      allow: result.response.decision === 'allow',
      reasons: result.response.diagnostics.errors.map(
        (e) => `${e.error.message}${e.policyId ? ` (policy ${e.policyId})` : ''}`,
      ),
      // The engine reports them in no fixed order; sorted, the same decision always reads the same.
      policies: [...result.response.diagnostics.reason].sort(),
    };
  }

  /**
   * For tests + the policy:eval CLI: bypass the JSON wrapping and
   * evaluate against the loaded policy with caller-supplied
   * entity JSON. Returns the raw engine answer for assertion.
   */
  rawEvaluate(call: cedar.AuthorizationCall): cedar.AuthorizationAnswer {
    if (!this.cached) {
      throw new Error('CedarAuthorizer.load() must run before rawEvaluate()');
    }
    return cedar.isAuthorized(call);
  }
}

/**
 * Splits a policy file into its policies keyed by their `@id` annotation,
 * so a decision names the policies that made it. Every policy must carry a
 * unique `@id`: a decision that cannot say why is not auditable.
 */
function namedPolicies(source: string, policyPath: string): Record<string, string> {
  const parts = cedar.policySetTextToParts(source);
  if (parts.type !== 'success') {
    throw new Error(`failed to parse Cedar policy at ${policyPath}: ${JSON.stringify(parts.errors)}`);
  }
  const named: Record<string, string> = {};
  for (const policy of parts.policies) {
    const json = cedar.policyToJson(policy);
    const id = json.type === 'success' ? json.json.annotations?.['id'] : undefined;
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error(`every policy in ${policyPath} needs an @id annotation: ${policy.slice(0, 80)}`);
    }
    if (id in named) throw new Error(`duplicate policy @id "${id}" in ${policyPath}`);
    named[id] = policy;
  }
  return named;
}

/** The request's entities: those it supplies, then a bare entity for each of its UIDs not among them. */
function entitiesOf(request: CedarRequest): cedar.EntityJson[] {
  const supplied = request.entities ?? [];
  const key = (uid: cedar.EntityUidJson): string => JSON.stringify(wrapAsEntity(uid).uid);
  const known = new Set(supplied.map((entity) => key(entity.uid)));
  const bare = [request.principal, request.action, request.resource]
    .filter((uid) => !known.has(key(uid)))
    .map(wrapAsEntity);
  return [...supplied, ...bare];
}

function diagnosticString(d: cedar.DetailedError): string {
  return d.message;
}

/**
 * Convert a Cedar `Context` into the JSON shape the WASM API
 * accepts. Contexts are open key-value bags; we just round-trip
 * through JSON so the caller can pass arbitrary JSON-serializable
 * values.
 */
function contextToJson(context: Record<string, unknown>): cedar.Context {
  return JSON.parse(JSON.stringify(context)) as cedar.Context;
}

/**
 * Wrap a principal/action/resource UID into an EntityJson the
 * WASM API expects. `__entity` is the canonical wire form.
 */
function wrapAsEntity(uid: cedar.EntityUidJson): cedar.EntityJson {
  if (
    typeof uid === 'object' &&
    uid !== null &&
    '__entity' in uid
  ) {
    return {
      uid: uid as { __entity: cedar.TypeAndId },
      attrs: {},
      parents: [],
    };
  }
  return {
    uid: { __entity: uid as cedar.TypeAndId },
    attrs: {},
    parents: [],
  };
}

/**
 * The Cedar schema for promptsheon. Mirrors the action +
 * resource vocabulary in `promptsheon.cedar`. Keep these in
 * sync — drift here silently disables a capability.
 *
 * Cedar's WASM API requires every entity type referenced in the
 * policy to have a shape declaration. Empty shapes still need
 * the `{}` body so the parser registers the type. We also
 * declare Action + Resource in their own `entityTypes` block so
 * the policy's `Action::"X"` and `Resource::"Y"` literals parse
 * cleanly.
 */
const PROMPTSHEON_SCHEMA = `
namespace promptsheon {
  // Principal types. An Agent is one agent's run: the organization it
  // runs in, the tools it declared, and how far it may reach the network,
  // the filesystem and secrets (ranked: 0 is none). See
  // src/policy/tool-authorizer.ts for the ranks.
  entity Role;
  entity User in [Role];
  entity Agent = {
    org: String,
    tools: Set<String>,
    network: Long,
    filesystem: Long,
    secrets: Long,
    delegation: Bool,
    // The most sensitive data class the called tool may touch (see DATA_CLASSES).
    data: Long,
  };
  entity System;

  // Org / team entities
  entity Org;
  entity Team;

  // Resource types
  entity Memory;
  entity Budget;
  entity Audit;
  entity Trace;
  // A tool, with the reach its code needs, ranked like an Agent's.
  entity Tool = {
    name: String,
    network: Long,
    filesystem: Long,
    secrets: Long,
    data: Long,
  };
  entity Resource;

  type RunContext = { organizationId: String, tainted: Bool };

  action "Agent::Read" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Agent, Resource] };
  action "Agent::Write" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Agent, Resource] };
  action "Agent::Publish" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Agent, Resource] };
  action "Agent::Invoke" appliesTo { principal: [Agent], resource: [Agent], context: RunContext };
  action "Agent::Resume" appliesTo { principal: [Agent, System, Role], resource: [Org, Agent, Resource] };
  action "Tool::Read" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Tool, Resource] };
  action "Tool::Call" appliesTo { principal: [Agent], resource: [Tool], context: RunContext };
  action "Tool::Register" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Tool, Resource] };
  action "Memory::Read" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Agent, Memory, Resource] };
  action "Memory::Write" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Agent, Memory, Resource] };
  action "Audit::Read" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Audit, Resource] };
  action "Observability::Read" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Trace, Resource] };
  action "Observability::Export" appliesTo { principal: [Agent, System, Role], resource: [Org, Trace, Resource] };
  action "Budget::Create" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Budget, Resource] };
  action "Budget::Read" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Budget, Resource] };
  action "Budget::Update" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Budget, Resource] };
  action "Budget::Delete" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Budget, Resource] };
  action "Armor::Configure" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Resource] };
  action "Registry::Sign" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Agent, Resource] };
  action "Org::Manage" appliesTo { principal: [User, System, Role], resource: [Org, Resource] };
  action "Identity::Mint" appliesTo { principal: [User, System, Role], resource: [Org, Resource] };
  action "Identity::Revoke" appliesTo { principal: [User, System, Role], resource: [Org, Resource] };
  action "Gateway::Invoke" appliesTo { principal: [User, Agent, System, Role], resource: [Org, Resource] };
}
`;