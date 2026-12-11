-- Where an eval run's outputs came from: 'release' when the product executed
-- the release's own manifest, 'external' when a caller supplied them. Only
-- 'release' runs can promote or keep a release; rows of unknown origin are
-- treated as external.
ALTER TABLE eval_runs ADD COLUMN source TEXT NOT NULL DEFAULT 'external' CHECK (source IN ('release', 'external'));
