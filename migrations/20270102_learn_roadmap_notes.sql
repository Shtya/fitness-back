-- Learn → Roadmaps: topics left out, and the learner's note on each topic.
-- Additive and safe to run more than once; the backend also applies it at boot
-- (src/learn-library/learn-library.schema.ts).
ALTER TABLE learn_roadmaps ADD COLUMN IF NOT EXISTS skipped jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE learn_roadmaps ADD COLUMN IF NOT EXISTS notes jsonb NOT NULL DEFAULT '{}'::jsonb;
