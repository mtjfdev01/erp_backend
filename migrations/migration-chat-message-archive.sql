ALTER TABLE chat_messages
  ADD COLUMN IF NOT EXISTS deleted_for jsonb,
  ADD COLUMN IF NOT EXISTS deleted_for_everyone boolean,
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_by varchar(60);

UPDATE chat_messages
SET deleted_for = '[]'::jsonb
WHERE deleted_for IS NULL;

UPDATE chat_messages
SET deleted_for_everyone = false
WHERE deleted_for_everyone IS NULL;

ALTER TABLE chat_messages
  ALTER COLUMN deleted_for SET DEFAULT '[]'::jsonb,
  ALTER COLUMN deleted_for SET NOT NULL,
  ALTER COLUMN deleted_for_everyone SET DEFAULT false,
  ALTER COLUMN deleted_for_everyone SET NOT NULL;
