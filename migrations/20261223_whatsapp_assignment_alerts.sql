-- Tell a WhatsApp group when someone writes to a chat assigned to a staff member.
CREATE TABLE IF NOT EXISTS whatsapp_assignment_alert_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  account_id uuid NOT NULL REFERENCES whatsapp_accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_conversation_id uuid NOT NULL REFERENCES whatsapp_conversations(id) ON DELETE CASCADE,
  created_by_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_active boolean NOT NULL DEFAULT true,
  sent_count integer NOT NULL DEFAULT 0,
  last_sent_at timestamptz,
  last_error text,
  CONSTRAINT uq_whatsapp_assignment_alert_rule_user UNIQUE (account_id, user_id)
);

ALTER TABLE whatsapp_assignee_unread ADD COLUMN IF NOT EXISTS alerted_at timestamptz;
