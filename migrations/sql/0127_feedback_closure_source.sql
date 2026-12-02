-- Who closed a feedback ticket, so a triage client can tell a ticket a noise
-- rule closed at intake from one a person closed:
--   'rule'     closed at intake by a noise rule (metadata hands_rule names it)
--   'system'   closed at intake as a background system kill
--   'reporter' closed by the person who reported it
--   'manual'   status or closure reason last changed by staff
--   NULL       open, or closed before this column existed and not backfilled
-- The API derives the rule's id, source and version from hands_rule only while
-- closure_source = 'rule'.
ALTER TABLE feedback_tickets ADD COLUMN closure_source TEXT
  CHECK (closure_source IS NULL OR closure_source IN ('rule', 'system', 'reporter', 'manual'));

-- Backfill tickets a rule matched at intake with action close. A ticket whose
-- status or closure reason staff changed since is 'manual'; one still closed
-- as not_planned with no such change is 'rule'; anything else stays NULL.
UPDATE feedback_tickets
SET closure_source = CASE
  WHEN EXISTS (
    SELECT 1 FROM audit_logs a
    WHERE a.app_id = feedback_tickets.app_id AND a.action = 'feedback.update'
      AND json_extract(a.payload, '$.ticket_id') = feedback_tickets.id
      AND (json_extract(a.payload, '$.previous_status') IS NOT json_extract(a.payload, '$.status')
        OR json_extract(a.payload, '$.previous_closure_reason') IS NOT json_extract(a.payload, '$.closure_reason'))
  ) THEN 'manual'
  WHEN status = 'closed' AND closure_reason = 'not_planned' THEN 'rule'
  ELSE NULL
END
WHERE kind IN ('crash', 'error')
  AND json_valid(metadata_json)
  AND json_extract(metadata_json, '$.hands_rule.action') = 'close';
