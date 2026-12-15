-- Supplements of a whole day belong to no meal, so their log has no meal number.
-- Safe to run more than once; changes no existing rows.
ALTER TABLE meal_logs ALTER COLUMN "mealIndex" DROP NOT NULL;
