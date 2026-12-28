-- Content studio (/dashboard/content-studio). Only adds new tables with the prefix cs_; no existing table or row is touched.
-- The server runs the same statements by itself on first start, so running this by hand is optional and safe to repeat.
BEGIN;

CREATE TABLE IF NOT EXISTS cs_settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS cs_prompt_versions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), key text NOT NULL, body text NOT NULL, created_by text);

CREATE TABLE IF NOT EXISTS cs_series (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), title text NOT NULL, description text, category text NOT NULL, template text, planned_count int NOT NULL DEFAULT 5 CHECK (planned_count BETWEEN 1 AND 365), kind text NOT NULL DEFAULT 'normal', start_on date, archived_at timestamptz);

CREATE TABLE IF NOT EXISTS cs_ideas (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), title text NOT NULL, description text, category text NOT NULL DEFAULT 'deen' CHECK (category IN ('deen','olive_quran','olive_oil')),
		series_id uuid REFERENCES cs_series(id) ON DELETE SET NULL, episode_no int, priority int NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3), tags jsonb NOT NULL DEFAULT '[]',
		occasion text, notes text, source_hint text, planned_on date, stage text NOT NULL DEFAULT 'idea', wants_source boolean NOT NULL DEFAULT false, version_id uuid, failure jsonb, archived_at timestamptz,
		parent_id uuid REFERENCES cs_ideas(id) ON DELETE SET NULL, relation text, origin text NOT NULL DEFAULT 'manual', ref_code text NOT NULL, created_by text);

CREATE UNIQUE INDEX IF NOT EXISTS cs_ideas_ref ON cs_ideas (ref_code);

CREATE INDEX IF NOT EXISTS cs_ideas_stage ON cs_ideas (stage);

CREATE UNIQUE INDEX IF NOT EXISTS cs_ideas_episode ON cs_ideas (series_id, episode_no) WHERE series_id IS NOT NULL AND episode_no IS NOT NULL AND archived_at IS NULL;

CREATE TABLE IF NOT EXISTS cs_sources (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), kind text NOT NULL CHECK (kind IN ('ayah','hadith','book','link')), title text NOT NULL, body text, surah int, ayah_from int, ayah_to int,
		narrator text, reference text, grade text, url text, notes text, status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','reviewed')), reviewed_by text, reviewed_at timestamptz, origin text);

CREATE TABLE IF NOT EXISTS cs_idea_sources (idea_id uuid NOT NULL REFERENCES cs_ideas(id) ON DELETE CASCADE, source_id uuid NOT NULL REFERENCES cs_sources(id) ON DELETE RESTRICT, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (idea_id, source_id));

CREATE TABLE IF NOT EXISTS cs_script_versions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), idea_id uuid NOT NULL REFERENCES cs_ideas(id) ON DELETE CASCADE, no int NOT NULL, content jsonb NOT NULL, spoken_hash text NOT NULL, content_hash text NOT NULL,
		origin text NOT NULL, action text, model text, review jsonb, demo boolean NOT NULL DEFAULT false, created_by text, UNIQUE (idea_id, no));

CREATE TABLE IF NOT EXISTS cs_approvals (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), idea_id uuid NOT NULL REFERENCES cs_ideas(id) ON DELETE CASCADE, kind text NOT NULL CHECK (kind IN ('script','video')), version_id uuid, video_id uuid,
		content_hash text NOT NULL, status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')), revoke_reason text, revoked_at timestamptz, created_by text);

CREATE UNIQUE INDEX IF NOT EXISTS cs_approvals_one ON cs_approvals (idea_id, kind) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS cs_media (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), provider text NOT NULL, external_id text, kind text NOT NULL CHECK (kind IN ('video','image','audio')), title text, file text, thumb text, width int, height int, duration_ms int,
		size_bytes bigint, author text, page_url text, license text, tags jsonb NOT NULL DEFAULT '[]', demo boolean NOT NULL DEFAULT false, archived_at timestamptz);

CREATE UNIQUE INDEX IF NOT EXISTS cs_media_external ON cs_media (provider, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS cs_pronunciations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), word text NOT NULL UNIQUE, spoken text NOT NULL, note text);

CREATE TABLE IF NOT EXISTS cs_voice_cache (hash text PRIMARY KEY, file text NOT NULL, duration_ms int NOT NULL, chars int NOT NULL, alignment jsonb, demo boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS cs_audio (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), idea_id uuid NOT NULL REFERENCES cs_ideas(id) ON DELETE CASCADE, spoken_hash text NOT NULL, mode text NOT NULL CHECK (mode IN ('ai','upload','none')), voice jsonb, segments jsonb NOT NULL DEFAULT '[]',
		file text, duration_ms int, status text NOT NULL DEFAULT 'pending', demo boolean NOT NULL DEFAULT false, created_by text);

CREATE TABLE IF NOT EXISTS cs_videos (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), idea_id uuid NOT NULL REFERENCES cs_ideas(id) ON DELETE CASCADE, audio_id uuid NOT NULL REFERENCES cs_audio(id) ON DELETE CASCADE, visual_hash text NOT NULL, template text NOT NULL, variant int NOT NULL DEFAULT 0,
		scenes jsonb NOT NULL DEFAULT '[]', cover_ms int NOT NULL DEFAULT 500, status text NOT NULL DEFAULT 'draft', file text, file_hash text, cover text, preview text, duration_ms int, size_bytes bigint, demo boolean NOT NULL DEFAULT false, created_by text);

CREATE TABLE IF NOT EXISTS cs_posts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), idea_id uuid NOT NULL REFERENCES cs_ideas(id) ON DELETE CASCADE, video_id uuid NOT NULL REFERENCES cs_videos(id) ON DELETE CASCADE, platform text NOT NULL CHECK (platform IN ('tiktok','facebook','instagram')),
		caption text NOT NULL, scheduled_at timestamptz NOT NULL, mode text NOT NULL DEFAULT 'buffer' CHECK (mode IN ('buffer','manual')), status text NOT NULL DEFAULT 'planned', ai_label boolean NOT NULL DEFAULT false, checklist jsonb,
		remote_id text, remote_asset text, url text, published_at timestamptz, error text, attempts int NOT NULL DEFAULT 0, demo boolean NOT NULL DEFAULT false, reminded_at timestamptz, created_by text);

CREATE UNIQUE INDEX IF NOT EXISTS cs_posts_once ON cs_posts (idea_id, platform) WHERE status <> 'cancelled';

CREATE INDEX IF NOT EXISTS cs_posts_when ON cs_posts (scheduled_at);

CREATE TABLE IF NOT EXISTS cs_post_metrics (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), post_id uuid NOT NULL REFERENCES cs_posts(id) ON DELETE CASCADE, day date NOT NULL, views bigint, completion numeric, saves bigint, shares bigint, comments bigint, followers bigint, likes bigint, avg_watch_s numeric, origin text NOT NULL, UNIQUE (post_id, day));

CREATE TABLE IF NOT EXISTS cs_jobs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), kind text NOT NULL, idea_id uuid REFERENCES cs_ideas(id) ON DELETE CASCADE, ref_id uuid, payload jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'queued', progress int NOT NULL DEFAULT 0, message text, error text,
		attempts int NOT NULL DEFAULT 0, max_attempts int NOT NULL DEFAULT 3, run_after timestamptz NOT NULL DEFAULT now(), heartbeat_at timestamptz, created_by text);

CREATE INDEX IF NOT EXISTS cs_jobs_next ON cs_jobs (status, run_after);

CREATE UNIQUE INDEX IF NOT EXISTS cs_jobs_one ON cs_jobs (kind, ref_id) WHERE status IN ('queued','running') AND ref_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS cs_costs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), service text NOT NULL, action text NOT NULL, usd numeric NOT NULL DEFAULT 0, units jsonb, demo boolean NOT NULL DEFAULT false, state text NOT NULL DEFAULT 'final', idea_id uuid);

CREATE INDEX IF NOT EXISTS cs_costs_when ON cs_costs (created_at);

CREATE TABLE IF NOT EXISTS cs_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), kind text NOT NULL, body text NOT NULL, idea_id uuid, dedupe text UNIQUE, status text NOT NULL DEFAULT 'new', error text);

CREATE TABLE IF NOT EXISTS cs_occasions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), title text NOT NULL, starts_on date NOT NULL, ends_on date NOT NULL);

CREATE TABLE IF NOT EXISTS cs_hooks (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), body text NOT NULL, category text, origin text NOT NULL DEFAULT 'manual', idea_id uuid REFERENCES cs_ideas(id) ON DELETE SET NULL, archived_at timestamptz);

CREATE TABLE IF NOT EXISTS cs_questions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), body text NOT NULL, platform text, asked_by text, status text NOT NULL DEFAULT 'new', idea_id uuid REFERENCES cs_ideas(id) ON DELETE SET NULL);

CREATE TABLE IF NOT EXISTS cs_suppliers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), name text NOT NULL, contact text, place text, notes text, archived_at timestamptz);

CREATE TABLE IF NOT EXISTS cs_samples (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), supplier_id uuid NOT NULL REFERENCES cs_suppliers(id) ON DELETE CASCADE, title text NOT NULL, price numeric, unit text, pressed_on date, acidity numeric, peroxide numeric, lab_notes text, taste int CHECK (taste BETWEEN 1 AND 10), taste_notes text, files jsonb NOT NULL DEFAULT '[]');

CREATE TABLE IF NOT EXISTS cs_launch_tasks (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), area text NOT NULL, title text NOT NULL, notes text, due_on date, done_at timestamptz, position int NOT NULL DEFAULT 0);

CREATE TABLE IF NOT EXISTS cs_waitlist (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), name text NOT NULL, contact text NOT NULL UNIQUE, contact_kind text NOT NULL, consent_text text NOT NULL, consent_at timestamptz NOT NULL, ref_code text, platform text, delete_hash text NOT NULL, ip_hash text, delete_requested_at timestamptz);

CREATE TABLE IF NOT EXISTS cs_waitlist_visits (day date NOT NULL, ref_code text NOT NULL DEFAULT '', platform text NOT NULL DEFAULT '', visits int NOT NULL DEFAULT 0, PRIMARY KEY (day, ref_code, platform));

CREATE TABLE IF NOT EXISTS cs_reports (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), week_start date NOT NULL UNIQUE, body jsonb NOT NULL);

CREATE TABLE IF NOT EXISTS cs_audit_log (id bigserial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), actor text NOT NULL, role text, action text NOT NULL, target text, details jsonb);

ALTER TABLE cs_ideas ADD COLUMN IF NOT EXISTS auto boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS cs_agent_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), idea_id uuid NOT NULL REFERENCES cs_ideas(id) ON DELETE CASCADE, agent text NOT NULL, way text NOT NULL CHECK (way IN ('sent','got','failed')), service text, body text NOT NULL);

CREATE INDEX IF NOT EXISTS cs_agent_log_idea ON cs_agent_log (idea_id, created_at);

CREATE TABLE IF NOT EXISTS cs_keys (name text PRIMARY KEY, sealed text NOT NULL, saved_by text, updated_at timestamptz NOT NULL DEFAULT now());

ALTER TABLE cs_ideas ADD COLUMN IF NOT EXISTS own text;

ALTER TABLE cs_posts ADD COLUMN IF NOT EXISTS via text NOT NULL DEFAULT 'buffer';

ALTER TABLE cs_posts ADD COLUMN IF NOT EXISTS queued boolean NOT NULL DEFAULT false;

COMMIT;
