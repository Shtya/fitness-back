-- One person's version of a shared meal plan: a coach edits a plan for one assigned person only.
-- The first save copies the shared plan for that person; "back to original" drops the copy.
--   ownerUserId  — set only on such a copy (the person it belongs to); plan lists skip these rows
--   sourcePlanId — the shared plan the copy was made from
-- Additive only. The backend also applies these statements at startup
-- (PERSONAL_MEAL_PLAN_SCHEMA_STATEMENTS in src/nutrition/nutrition.service.ts), so running this
-- file by hand is optional.
ALTER TABLE meal_plans ADD COLUMN IF NOT EXISTS "ownerUserId" uuid NULL;
ALTER TABLE meal_plans ADD COLUMN IF NOT EXISTS "sourcePlanId" uuid NULL;
CREATE INDEX IF NOT EXISTS "IDX_meal_plans_owner_user" ON meal_plans ("ownerUserId");
