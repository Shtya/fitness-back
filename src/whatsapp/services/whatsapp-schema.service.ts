import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { foldSearchSql } from '../utils/whatsapp-inbox-visibility';

// Safety net for already-deployed databases. New WhatsApp schema belongs in
// `backend/migrations/` (see 20260817_whatsapp_account_sync_watermarks.sql).
const OPTIONAL_TABLES = [
	`CREATE TABLE IF NOT EXISTS whatsapp_conversation_preferences (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		conversation_id uuid REFERENCES whatsapp_conversations(id) ON DELETE SET NULL,
		account_id uuid REFERENCES whatsapp_accounts(id) ON DELETE CASCADE,
		provider_chat_id varchar(160),
		user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		is_favorite boolean NOT NULL DEFAULT false,
		is_pinned boolean NOT NULL DEFAULT false,
		is_archived boolean NOT NULL DEFAULT false,
		is_muted boolean NOT NULL DEFAULT false
	)`,
	`ALTER TABLE whatsapp_conversation_preferences ADD COLUMN IF NOT EXISTS account_id uuid`,
	`ALTER TABLE whatsapp_conversation_preferences ADD COLUMN IF NOT EXISTS provider_chat_id varchar(160)`,
	`ALTER TABLE whatsapp_conversation_preferences ADD COLUMN IF NOT EXISTS is_pinned boolean NOT NULL DEFAULT false`,
	`ALTER TABLE whatsapp_conversation_preferences ADD COLUMN IF NOT EXISTS pinned_at timestamptz`,
	`UPDATE whatsapp_conversation_preferences SET pinned_at = COALESCE(updated_at, created_at, now()) WHERE is_pinned = true AND pinned_at IS NULL`,
	`ALTER TABLE whatsapp_conversation_preferences ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false`,
	`ALTER TABLE whatsapp_conversation_preferences ADD COLUMN IF NOT EXISTS is_muted boolean NOT NULL DEFAULT false`,
	`ALTER TABLE whatsapp_conversation_preferences ADD COLUMN IF NOT EXISTS muted_until timestamptz`,
	`ALTER TABLE whatsapp_conversation_preferences ADD COLUMN IF NOT EXISTS keep_in_touch_days int`,
	`ALTER TABLE whatsapp_conversation_preferences ADD COLUMN IF NOT EXISTS keep_in_touch_group varchar(16)`,
	`CREATE TABLE IF NOT EXISTS whatsapp_media_library_folders (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		name varchar(120) NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS whatsapp_media_library_items (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		folder_id uuid REFERENCES whatsapp_media_library_folders(id) ON DELETE SET NULL,
		title varchar(200) NOT NULL,
		media_type varchar(20) NOT NULL,
		mime_type varchar(160) NOT NULL,
		file_name varchar(300),
		storage_path varchar(1024) NOT NULL,
		file_size_bytes bigint,
		duration_seconds int,
		source varchar(20) NOT NULL DEFAULT 'attachment',
		source_attachment_id uuid,
		source_conversation_id uuid,
		last_sent_at timestamptz
	)`,
	`CREATE TABLE IF NOT EXISTS whatsapp_social_downloads (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		message_id uuid NOT NULL REFERENCES whatsapp_messages(id) ON DELETE CASCADE,
		user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		source_url varchar(1024) NOT NULL,
		platform varchar(20) NOT NULL,
		status varchar(20) NOT NULL DEFAULT 'pending',
		title varchar(200),
		storage_path varchar(1024),
		mime_type varchar(160),
		file_size_bytes bigint,
		duration_seconds int,
		error_message text,
		completed_at timestamptz
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS uq_whatsapp_social_download_target
		ON whatsapp_social_downloads (message_id, user_id, source_url)`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_social_downloads_message
		ON whatsapp_social_downloads (message_id)`,
	`CREATE TABLE IF NOT EXISTS whatsapp_story_drafts (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		account_id uuid NOT NULL,
		source_attachment_id uuid,
		source_label varchar(200),
		status varchar(20) NOT NULL DEFAULT 'draft',
		total_duration_seconds double precision NOT NULL DEFAULT 0,
		caption text,
		parts jsonb NOT NULL DEFAULT '[]'::jsonb,
		error_message text,
		published_at timestamptz
	)`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_story_drafts_user
		ON whatsapp_story_drafts (user_id)`,
	`ALTER TABLE whatsapp_account_access ADD COLUMN IF NOT EXISTS notifications_enabled boolean NOT NULL DEFAULT true`,
	`ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS edited_at timestamptz`,
	`ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS edit_history jsonb`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_conversation_preferences_identity
		ON whatsapp_conversation_preferences (account_id, provider_chat_id)`,
	`CREATE TABLE IF NOT EXISTS whatsapp_voice_changer_credentials (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		provider varchar(32) NOT NULL,
		encrypted_api_key text NOT NULL,
		key_last_four varchar(8) NOT NULL,
		CONSTRAINT uq_wa_voice_changer_user_provider UNIQUE (user_id, provider)
	)`,
	`CREATE TABLE IF NOT EXISTS whatsapp_saved_stickers (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		account_id uuid NOT NULL REFERENCES whatsapp_accounts(id) ON DELETE CASCADE,
		user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		file_hash varchar(64) NOT NULL,
		mime_type varchar(160) NOT NULL,
		file_name varchar(300),
		storage_path varchar(1024) NOT NULL,
		source varchar(20) NOT NULL DEFAULT 'upload',
		is_animated boolean NOT NULL DEFAULT false,
		CONSTRAINT uq_whatsapp_saved_sticker_hash UNIQUE (account_id, file_hash)
	)`,
	`CREATE TABLE IF NOT EXISTS whatsapp_voice_changer_settings (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		configured boolean NOT NULL DEFAULT false,
		enabled boolean NOT NULL DEFAULT false,
		provider varchar(32) NOT NULL DEFAULT 'off',
		preset varchar(40) NOT NULL DEFAULT 'deeper',
		pitch_semitones int NOT NULL DEFAULT -5,
		voice_id varchar(120),
		CONSTRAINT uq_whatsapp_voice_changer_settings_user UNIQUE (user_id)
	)`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_saved_stickers_account ON whatsapp_saved_stickers(account_id)`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_saved_stickers_user ON whatsapp_saved_stickers(user_id)`,
	`ALTER TABLE whatsapp_accounts ADD COLUMN IF NOT EXISTS initial_hydrated_at timestamptz`,
	`ALTER TABLE whatsapp_accounts ADD COLUMN IF NOT EXISTS last_history_sync_at timestamptz`,
	`CREATE TABLE IF NOT EXISTS whatsapp_chat_message_groups (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		conversation_id uuid NOT NULL REFERENCES whatsapp_conversations(id) ON DELETE CASCADE,
		user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		name varchar(120) NOT NULL
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS uq_whatsapp_chat_message_groups_name
		ON whatsapp_chat_message_groups (conversation_id, user_id, lower(name))
		WHERE deleted_at IS NULL`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_chat_message_groups_conversation
		ON whatsapp_chat_message_groups(conversation_id)`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_chat_message_groups_user
		ON whatsapp_chat_message_groups(user_id)`,
	`CREATE TABLE IF NOT EXISTS whatsapp_chat_message_group_items (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		group_id uuid NOT NULL REFERENCES whatsapp_chat_message_groups(id) ON DELETE CASCADE,
		conversation_id uuid NOT NULL REFERENCES whatsapp_conversations(id) ON DELETE CASCADE,
		message_id uuid NOT NULL REFERENCES whatsapp_messages(id) ON DELETE CASCADE,
		user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS uq_whatsapp_chat_message_group_item_message
		ON whatsapp_chat_message_group_items (message_id, user_id)
		WHERE deleted_at IS NULL`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_chat_message_group_items_group
		ON whatsapp_chat_message_group_items(group_id)`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_chat_message_group_items_conversation
		ON whatsapp_chat_message_group_items(conversation_id)`,
	`ALTER TABLE whatsapp_board_cards ADD COLUMN IF NOT EXISTS priority varchar(16) NOT NULL DEFAULT 'medium'`,
	`ALTER TABLE whatsapp_board_cards ADD COLUMN IF NOT EXISTS is_completed boolean NOT NULL DEFAULT false`,
	`CREATE TABLE IF NOT EXISTS whatsapp_message_reactions (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		message_id uuid NOT NULL REFERENCES whatsapp_messages(id) ON DELETE CASCADE,
		actor_key varchar(200) NOT NULL,
		emoji varchar(32) NOT NULL,
		reacted_at timestamptz,
		CONSTRAINT uq_whatsapp_message_reaction_actor UNIQUE (message_id, actor_key)
	)`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_message_reactions_message_id
		ON whatsapp_message_reactions(message_id)`,
	`CREATE TABLE IF NOT EXISTS whatsapp_message_receipts (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		message_id uuid NOT NULL REFERENCES whatsapp_messages(id) ON DELETE CASCADE,
		participant_key varchar(200) NOT NULL,
		delivered_at timestamptz,
		read_at timestamptz,
		played_at timestamptz,
		CONSTRAINT uq_whatsapp_message_receipt_participant UNIQUE (message_id, participant_key)
	)`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_message_receipts_message_id
		ON whatsapp_message_receipts(message_id)`,
	`CREATE TABLE IF NOT EXISTS whatsapp_status_viewers (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		account_id uuid NOT NULL REFERENCES whatsapp_accounts(id) ON DELETE CASCADE,
		status_message_id varchar(200) NOT NULL,
		viewer_key varchar(200) NOT NULL,
		viewed_at timestamptz,
		CONSTRAINT uq_whatsapp_status_viewer UNIQUE (account_id, status_message_id, viewer_key)
	)`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_status_viewers_status
		ON whatsapp_status_viewers(account_id, status_message_id)`,
	`CREATE TABLE IF NOT EXISTS whatsapp_status_reactions (
		id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		updated_at timestamptz NOT NULL DEFAULT now(),
		deleted_at timestamptz,
		account_id uuid NOT NULL REFERENCES whatsapp_accounts(id) ON DELETE CASCADE,
		status_message_id varchar(200) NOT NULL,
		actor_key varchar(200) NOT NULL,
		emoji varchar(32) NOT NULL,
		message_id uuid REFERENCES whatsapp_messages(id) ON DELETE SET NULL,
		reacted_at timestamptz,
		CONSTRAINT uq_whatsapp_status_reaction_actor UNIQUE (account_id, status_message_id, actor_key)
	)`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_status_reactions_status
		ON whatsapp_status_reactions(account_id, status_message_id)`,
	// Stories their poster deleted stay in the history, marked, instead of vanishing.
	`ALTER TABLE whatsapp_status_history ADD COLUMN IF NOT EXISTS revoked_at timestamptz`,
	// The assignee's own unread, separate from the account's (see whatsapp-assignee-unread.ts).
	`CREATE TABLE IF NOT EXISTS whatsapp_assignee_unread (
		conversation_id uuid NOT NULL REFERENCES whatsapp_conversations(id) ON DELETE CASCADE,
		user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		unread_count int NOT NULL DEFAULT 0,
		updated_at timestamptz NOT NULL DEFAULT now(),
		PRIMARY KEY (conversation_id, user_id)
	)`,
	// When the assignee's group was told about this unread (see whatsapp-assignment-alerts.service.ts).
	`ALTER TABLE whatsapp_assignee_unread ADD COLUMN IF NOT EXISTS alerted_at timestamptz`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_assignee_unread_user
		ON whatsapp_assignee_unread(user_id) WHERE unread_count > 0`,
	// Chats assigned before this table existed start with their current unread (once: a row,
	// even at 0 after the assignee reads, is never overwritten).
	`INSERT INTO whatsapp_assignee_unread (conversation_id, user_id, unread_count)
		SELECT c.id, c.assigned_user_id, c.unread_count
		  FROM whatsapp_conversations c
		 WHERE c.assigned_user_id IS NOT NULL AND c.unread_count > 0 AND c.deleted_at IS NULL
		ON CONFLICT (conversation_id, user_id) DO NOTHING`,
	// Story comments: replies are found by the story id they quote. CONCURRENTLY so a large
	// messages table keeps taking writes while it builds (each statement runs on its own).
	// Reports read messages and audit rows of one account in a time window.
	`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_whatsapp_messages_account_ts
		ON whatsapp_messages(account_id, provider_timestamp)`,
	`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_whatsapp_audit_account_actor_time
		ON whatsapp_audit_logs(account_id, actor_user_id, created_at)`,
	`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_whatsapp_messages_quoted
		ON whatsapp_messages(account_id, quoted_provider_message_id)
		WHERE quoted_provider_message_id IS NOT NULL`,
	`ALTER TABLE whatsapp_message_schedules ADD COLUMN IF NOT EXISTS file_name varchar(255)`,
	`ALTER TABLE whatsapp_contacts
		ADD COLUMN IF NOT EXISTS local_name varchar(200),
		ADD COLUMN IF NOT EXISTS notes text,
		ADD COLUMN IF NOT EXISTS is_saved boolean NOT NULL DEFAULT false,
		ADD COLUMN IF NOT EXISTS source varchar(20) NOT NULL DEFAULT 'whatsapp',
		ADD COLUMN IF NOT EXISTS saved_by_user_id uuid,
		ADD COLUMN IF NOT EXISTS wa_registration varchar(20),
		ADD COLUMN IF NOT EXISTS wa_checked_at timestamptz,
		ADD COLUMN IF NOT EXISTS wa_sync_status varchar(20) NOT NULL DEFAULT 'not_requested',
		ADD COLUMN IF NOT EXISTS wa_sync_op varchar(10),
		ADD COLUMN IF NOT EXISTS wa_sync_error varchar(300),
		ADD COLUMN IF NOT EXISTS wa_sync_attempts int NOT NULL DEFAULT 0,
		ADD COLUMN IF NOT EXISTS wa_sync_next_at timestamptz,
		ADD COLUMN IF NOT EXISTS wa_synced_at timestamptz`,
	`ALTER TABLE whatsapp_contacts ADD COLUMN IF NOT EXISTS phonebook_name varchar(200)`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_contacts_saved
		ON whatsapp_contacts(account_id) WHERE is_saved = true`,
	`CREATE INDEX IF NOT EXISTS idx_whatsapp_contacts_sync_due
		ON whatsapp_contacts(wa_sync_next_at) WHERE wa_sync_status IN ('pending', 'failed', 'syncing')`,
];

/**
 * Search indexes. Chat and contact search compare Arabic-folded names with LIKE '%…%', which
 * a plain btree cannot serve, so every search scanned all contacts. Trigram GIN indexes on the
 * exact folded expressions (foldSearchSql) let Postgres use an index for those LIKEs.
 * Needs the pg_trgm extension; when the database user may not create it, search keeps working
 * without the indexes.
 */
const TRGM_COLUMNS = ['name', 'phonebook_name', 'local_name'];
const SEARCH_INDEXES = [
	...TRGM_COLUMNS.map(
		(column) =>
			`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_whatsapp_contacts_${column}_fold_trgm
		ON whatsapp_contacts USING gin ((${foldSearchSql(column)}) gin_trgm_ops)`,
	),
	`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_whatsapp_contacts_phone_trgm
		ON whatsapp_contacts USING gin (phone_number gin_trgm_ops)`,
	`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_whatsapp_messages_text_trgm
		ON whatsapp_messages USING gin (text gin_trgm_ops)`,
];

@Injectable()
export class WhatsAppSchemaService implements OnModuleInit {
	private readonly logger = new Logger(WhatsAppSchemaService.name);

	constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

	async onModuleInit() {
		for (const statement of OPTIONAL_TABLES) {
			try {
				await this.dataSource.query(statement);
			} catch (error) {
				this.logger.error(
					`Could not ensure WhatsApp table: ${error instanceof Error ? error.message : error}`,
				);
			}
		}
		// Trigram indexes on a large messages table take a while; build them without holding up boot.
		void this.ensureSearchIndexes();
	}

	private async ensureSearchIndexes() {
		try {
			await this.dataSource.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
		} catch (error) {
			this.logger.warn(
				`pg_trgm is not available, search runs without trigram indexes (run "CREATE EXTENSION pg_trgm;" as a superuser to enable): ${
					error instanceof Error ? error.message : error
				}`,
			);
			return;
		}
		for (const statement of SEARCH_INDEXES) {
			try {
				// A CONCURRENTLY build that was interrupted (restart mid-build) leaves an INVALID
				// index; IF NOT EXISTS would then skip it forever. Drop such a leftover first.
				const name = /IF NOT EXISTS\s+(\w+)/i.exec(statement)?.[1];
				if (name) {
					const invalid = await this.dataSource.query(
						`SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = $1 AND NOT i.indisvalid`,
						[name],
					);
					if (invalid?.length) await this.dataSource.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
				}
				await this.dataSource.query(statement);
			} catch (error) {
				this.logger.warn(`Could not build search index: ${error instanceof Error ? error.message : error}`);
			}
		}
	}
}
