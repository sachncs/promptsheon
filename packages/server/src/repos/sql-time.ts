/**
 * SQL expression evaluating to the current UTC time as an ISO-8601 string
 * with millisecond precision and a trailing `Z` (for example
 * `2026-12-09T21:15:04.123Z`).
 *
 * Every timestamp column stores this one format, so values written from SQL
 * and values bound from `new Date().toISOString()` sort and compare
 * identically as text, and browsers parse them as UTC. SQLite's own
 * `CURRENT_TIMESTAMP` yields `YYYY-MM-DD HH:MM:SS` with no zone, which
 * browsers read as local time and which sorts before every `T` form on the
 * same day, so it must not be used for writes or comparisons.
 */
export const SQL_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
