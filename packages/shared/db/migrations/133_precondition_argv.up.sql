-- 134_precondition_argv.up.sql
-- Preconditions become enforced: each enabled one runs before an invocation
-- of its capability, and a failing one refuses the invocation. They run
-- without a shell, so what they run is stored as an argument vector.
--
-- argv: a JSON array of strings, the program and its arguments. NULL marks a
-- row written before this migration, whose command line has not been split
-- yet: SQL cannot tokenize it, so the server does it at startup
-- (PreconditionRepo.convertLegacyCommands). A command that splits gets its
-- argv; one that does not (it relied on a shell: pipes, $VARIABLES, ...)
-- gets '[]' and is disabled, with the reason as its last check, until an
-- admin gives it an argv. command is kept, as typed, for display.
--
-- last_*: the newest check, written each time the precondition runs, so the
-- console can show why an invocation was refused.

ALTER TABLE preconditions ADD COLUMN argv TEXT;
ALTER TABLE preconditions ADD COLUMN last_outcome TEXT
    CHECK (last_outcome IS NULL OR last_outcome IN ('passed', 'failed', 'timed_out', 'output_exceeded', 'error', 'refused'));
ALTER TABLE preconditions ADD COLUMN last_checked_at TEXT;
ALTER TABLE preconditions ADD COLUMN last_detail TEXT;
ALTER TABLE preconditions ADD COLUMN last_exit_code INTEGER;
ALTER TABLE preconditions ADD COLUMN last_duration_ms INTEGER;
