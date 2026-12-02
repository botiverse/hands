-- Hands' default feedback rules (DEFAULT_FEEDBACK_RULES in
-- lib/feedback_rules.ts) apply to every app of their platform. This table holds
-- an app's own setting for one of them: switched off (enabled = 0), and how
-- often it matched. No row: the rule is on and has not matched yet.
CREATE TABLE IF NOT EXISTS feedback_default_rule_settings (
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  rule_key TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  hits INTEGER NOT NULL DEFAULT 0,
  last_hit_at INTEGER,
  updated_by TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, rule_key)
);
