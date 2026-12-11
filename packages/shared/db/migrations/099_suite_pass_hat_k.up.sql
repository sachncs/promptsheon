-- pass^k: the chance that k trials drawn from a suite run all pass.
ALTER TABLE eval_suite_runs ADD COLUMN pass_hat_k REAL NOT NULL DEFAULT 0 CHECK (pass_hat_k >= 0 AND pass_hat_k <= 1);
