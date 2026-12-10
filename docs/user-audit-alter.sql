-- Additive only. Does NOT alter users / user_managers.
CREATE TABLE IF NOT EXISTS user_audit_logs (
  id SERIAL PRIMARY KEY,
  user_id int NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  action varchar(40) NOT NULL,
  source varchar(40) NOT NULL DEFAULT 'staff_ui',
  changes jsonb NOT NULL DEFAULT '[]',
  performed_by_id int NULL REFERENCES "user"(id) ON DELETE SET NULL,
  metadata jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_user_audit_logs_user_id ON user_audit_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_user_audit_logs_created_at ON user_audit_logs(created_at);
