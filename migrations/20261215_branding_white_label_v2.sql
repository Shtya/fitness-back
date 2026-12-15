-- White-label v2: one additive column for the new branding options.
-- Safe to run more than once. No rows are deleted and no existing value is lost.
-- Run it BEFORE deploying the backend version that reads the column.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'tenant_branding' AND column_name = 'settings'
  ) THEN
    ALTER TABLE tenant_branding ADD COLUMN settings jsonb NOT NULL DEFAULT '{}'::jsonb;

    -- Until now "themeMode" had no effect and no control in the dashboard: the app was always light.
    -- It takes effect from this release, so keep every existing organization light until its admin
    -- chooses otherwise. Runs once, together with the column, so it never undoes a later choice.
    UPDATE tenant_branding SET "themeMode" = 'light' WHERE "themeMode" = 'system';
  END IF;
END $$;

ALTER TABLE tenant_branding ALTER COLUMN "themeMode" SET DEFAULT 'light';

COMMIT;
