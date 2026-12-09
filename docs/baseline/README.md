# Baseline evidence

This directory records measured evidence about the repository. It is
versioned so later changes can be compared against a known baseline.

- [Capability matrix](capability-matrix.md)
- [Repository inventory](inventory.json)
- [Reliability and throughput baseline](reliability.md)
- [Flaky-test register](flaky-tests.md)

Refresh this evidence when a supported surface, runtime, deployment contract,
or quality gate changes.

Regenerate the inventory with:

```bash
pnpm inventory:generate
```
