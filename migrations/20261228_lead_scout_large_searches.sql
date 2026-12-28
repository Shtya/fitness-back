-- Lead Scout: whole-country searches, a stop button, and following a large search in small steps.
ALTER TABLE fitness_leads_jobs ADD COLUMN IF NOT EXISTS all_cities boolean NOT NULL DEFAULT false;
ALTER TABLE fitness_leads_jobs ADD COLUMN IF NOT EXISTS google_requests integer NOT NULL DEFAULT 0;
ALTER TABLE fitness_leads_jobs ADD COLUMN IF NOT EXISTS stopped_by_user boolean NOT NULL DEFAULT false;
ALTER TABLE fitness_leads ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
