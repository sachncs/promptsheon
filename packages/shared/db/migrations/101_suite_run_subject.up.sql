-- What a suite run graded. A run whose trials the product produced by
-- executing a manifest records that manifest's hash and the dataset whose
-- cases it ran; a run graded from caller-supplied trials leaves both null.
-- Only runs with a subject can stand as evidence for a mutation proposal.
ALTER TABLE eval_suite_runs ADD COLUMN subject_hash TEXT DEFAULT NULL;
ALTER TABLE eval_suite_runs ADD COLUMN dataset_id TEXT DEFAULT NULL;

-- The suite run of the proposal's source that its candidate was measured
-- against; the baseline score is that run's, never a figure a caller typed.
ALTER TABLE mutation_proposals ADD COLUMN baseline_run_id TEXT DEFAULT NULL;
