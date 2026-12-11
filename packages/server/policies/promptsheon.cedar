// promptsheon Cedar policy — single source of truth for every
// authorization decision in the platform. Authored once,
// evaluated by every route + every tool invocation + every
// SVID issuance.
//
// Default deny. A user is a User entity whose parent is the Role it
// holds in the organization the request is scoped to, so role permits
// match with `principal in Role::"..."`.
//
// Cedar 4.x does not support `Action::"..."` wildcards for the
// implicit Action type. `action` (unbound) matches any action;
// enumerated lists are used when the role's reach is limited.

@id("admin-all")
permit (
    principal in promptsheon::Role::"admin",
    action,
    resource
);

// Org-scoped read for human users in the same org.
@id("viewer-read")
permit (
    principal in promptsheon::Role::"viewer",
    action in [
        promptsheon::Action::"Agent::Read",
        promptsheon::Action::"Tool::Read",
        promptsheon::Action::"Memory::Read",
        promptsheon::Action::"Audit::Read",
        promptsheon::Action::"Observability::Read"
    ],
    resource
);

// Editor + admin can mutate manifests + agent registry.
@id("editor-write")
permit (
    principal in promptsheon::Role::"editor",
    action in [
        promptsheon::Action::"Agent::Read",
        promptsheon::Action::"Agent::Write",
        promptsheon::Action::"Tool::Read",
        promptsheon::Action::"Tool::Register",
        promptsheon::Action::"Memory::Read",
        promptsheon::Action::"Memory::Write",
        promptsheon::Action::"Audit::Read",
        promptsheon::Action::"Observability::Read",
        promptsheon::Action::"Gateway::Invoke",
        promptsheon::Action::"Armor::Configure"
    ],
    resource
);

// Approver + admin can publish agents + manage budgets.
@id("approver-publish")
permit (
    principal in promptsheon::Role::"approver",
    action in [
        promptsheon::Action::"Agent::Read",
        promptsheon::Action::"Agent::Write",
        promptsheon::Action::"Agent::Publish",
        promptsheon::Action::"Tool::Read",
        promptsheon::Action::"Tool::Register",
        promptsheon::Action::"Memory::Read",
        promptsheon::Action::"Memory::Write",
        promptsheon::Action::"Audit::Read",
        promptsheon::Action::"Observability::Read",
        promptsheon::Action::"Budget::Create",
        promptsheon::Action::"Budget::Read",
        promptsheon::Action::"Budget::Update",
        promptsheon::Action::"Budget::Delete",
        promptsheon::Action::"Armor::Configure",
        promptsheon::Action::"Registry::Sign"
    ],
    resource
);

// An agent's run calls a tool only if it declared that tool and runs in
// the organization the call is made for; nothing else an agent does is
// permitted. The forbids below then cap what a declared tool may reach.
@id("agent-calls-declared-tool")
permit (
    principal is promptsheon::Agent,
    action == promptsheon::Action::"Tool::Call",
    resource is promptsheon::Tool
)
when {
    principal.org == context.organizationId &&
    principal.tools.contains(resource.name)
};

@id("tool-network-beyond-agent")
forbid (
    principal is promptsheon::Agent,
    action == promptsheon::Action::"Tool::Call",
    resource is promptsheon::Tool
)
when { resource.network > principal.network };

// Once untrusted content (a tool result the firewall flagged) is in the
// agent's context, it must not choose a call that reaches outside the run:
// only tools that touch no network, files or secrets stay callable.
@id("tool-reach-after-untrusted-content")
forbid (
    principal is promptsheon::Agent,
    action == promptsheon::Action::"Tool::Call",
    resource is promptsheon::Tool
)
when {
    context.tainted &&
    (resource.network > 0 || resource.filesystem > 0 || resource.secrets > 0)
};

@id("tool-filesystem-beyond-agent")
forbid (
    principal is promptsheon::Agent,
    action == promptsheon::Action::"Tool::Call",
    resource is promptsheon::Tool
)
when { resource.filesystem > principal.filesystem };

@id("tool-secrets-beyond-agent")
forbid (
    principal is promptsheon::Agent,
    action == promptsheon::Action::"Tool::Call",
    resource is promptsheon::Tool
)
when { resource.secrets > principal.secrets };

// A granted tool touches data no more sensitive than its grant allows.
@id("tool-data-beyond-grant")
forbid (
    principal is promptsheon::Agent,
    action == promptsheon::Action::"Tool::Call",
    resource is promptsheon::Tool
)
when { resource.data > principal.data };

// An agent invokes another agent only when its specification allows
// delegation, and only within its own organization.
@id("agent-delegates")
permit (
    principal is promptsheon::Agent,
    action == promptsheon::Action::"Agent::Invoke",
    resource is promptsheon::Agent
)
when {
    principal.delegation &&
    principal.org == context.organizationId &&
    resource.org == principal.org
};

// System principal: full reach, used for bootstrap + replication.
// Disabled unless PROMPTSHEON_ALLOW_SYSTEM_ACTOR=true.
@id("system-all")
permit (
    principal is promptsheon::System,
    action,
    resource
);