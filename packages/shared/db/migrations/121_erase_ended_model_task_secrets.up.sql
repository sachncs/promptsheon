-- 121_erase_ended_model_task_secrets.up.sql
-- A playground job keeps the caller's endpoint key sealed in its input
-- (target.sealedApiKey) only while it may still run, and now also its whole
-- endpoint URL when that carries a query or fragment (target.sealedBaseUrl),
-- keeping only the URL's origin and path in plain text (target.baseUrl).
-- Jobs that ended before the key was erased at the end of a run still hold
-- it, and jobs stored before URLs were sealed hold their query, which may
-- carry a key (?api-key=...), in plain text. This erases both from every
-- ended model-task job, as ExecutionJobRepo.eraseEndedModelTaskKey does when
-- a job ends. A queued, running or paused job keeps its input, so it can
-- still run. Running it again changes nothing.

UPDATE execution_jobs
SET input_json = CASE WHEN json_type(input_json, '$.target.baseUrl') = 'text'
    THEN json_set(
      json_remove(input_json, '$.target.sealedApiKey', '$.target.sealedBaseUrl'),
      '$.target.baseUrl',
      substr(json_extract(input_json, '$.target.baseUrl'), 1,
        instr(replace(json_extract(input_json, '$.target.baseUrl'), '#', '?') || '?', '?') - 1))
    ELSE json_remove(input_json, '$.target.sealedApiKey', '$.target.sealedBaseUrl')
  END
WHERE kind = 'model-task' AND state NOT IN ('queued', 'running', 'paused')
  AND (json_type(input_json, '$.target.sealedApiKey') IS NOT NULL
    OR json_type(input_json, '$.target.sealedBaseUrl') IS NOT NULL
    OR (json_type(input_json, '$.target.baseUrl') = 'text' AND json_extract(input_json, '$.target.baseUrl') GLOB '*[?#]*'));

-- The persistent LLM response cache kept each entry's endpoint URL whole,
-- query included; it now keeps only its origin and path (the full URL is
-- already part of the entry's hash). Cut the query or fragment from entries
-- stored before.
UPDATE llm_response_cache
SET base_url = substr(base_url, 1, instr(replace(base_url, '#', '?') || '?', '?') - 1)
WHERE base_url GLOB '*[?#]*';
