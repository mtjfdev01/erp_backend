-- Additive only. Does NOT alter users table.
-- Use when synchronize is off. Safe to re-run with IF NOT EXISTS where supported.

CREATE TABLE IF NOT EXISTS software_apps (
  id SERIAL PRIMARY KEY,
  app_key varchar(64) NOT NULL UNIQUE,
  display_name varchar(128) NOT NULL,
  icon_url varchar(512) NULL,
  icon_key varchar(64) NULL,
  launch_url varchar(1024) NULL,
  status varchar(32) NOT NULL DEFAULT 'unavailable',
  oidc_client_id varchar(128) NULL,
  oidc_callback_url varchar(1024) NULL,
  sort_order int NOT NULL DEFAULT 100,
  notes text NULL,
  created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_software_assignments (
  id SERIAL PRIMARY KEY,
  user_id int NOT NULL REFERENCES "user"(id) RESTRICT,
  software_app_id int NOT NULL REFERENCES software_apps(id) RESTRICT,
  is_active boolean NOT NULL DEFAULT true,
  link_status varchar(32) NOT NULL DEFAULT 'pending_setup',
  local_user_ref varchar(128) NULL,
  link_notes text NULL,
  assigned_by int NULL,
  assigned_at timestamp NULL,
  deactivated_by int NULL,
  deactivated_at timestamp NULL,
  created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (user_id, software_app_id)
);

CREATE TABLE IF NOT EXISTS software_assignment_audits (
  id SERIAL PRIMARY KEY,
  user_id int NOT NULL,
  software_app_id int NOT NULL,
  action varchar(64) NOT NULL,
  previous_state jsonb NULL,
  new_state jsonb NULL,
  changed_by int NULL,
  note text NULL,
  created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS central_identity_links (
  id SERIAL PRIMARY KEY,
  user_id int NOT NULL REFERENCES "user"(id) RESTRICT,
  issuer varchar(512) NOT NULL,
  subject varchar(256) NOT NULL,
  email_at_link varchar(256) NULL,
  is_verified boolean NOT NULL DEFAULT true,
  created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (issuer, subject)
);

CREATE INDEX IF NOT EXISTS idx_usa_user_id ON user_software_assignments(user_id);
CREATE INDEX IF NOT EXISTS idx_usa_app_id ON user_software_assignments(software_app_id);
CREATE INDEX IF NOT EXISTS idx_saa_user_id ON software_assignment_audits(user_id);
CREATE INDEX IF NOT EXISTS idx_cil_user_id ON central_identity_links(user_id);
