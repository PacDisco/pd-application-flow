-- Email open/click tracking (netlify/functions/_lib/email-tracking.mjs).
-- pd-apply also creates these on first use (CREATE ... IF NOT EXISTS), so
-- running this by hand is optional.
CREATE TABLE IF NOT EXISTS email_sends (
  id uuid PRIMARY KEY,
  application_id uuid,
  kind text NOT NULL,          -- startReminder1-4, feeReminder1-4, feeConfirmation, accepted, declined, enrolled, …
  stage int,
  subject text,
  recipients int,
  sent_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_sends_kind_idx ON email_sends (kind, sent_at);
CREATE INDEX IF NOT EXISTS email_sends_app_idx ON email_sends (application_id);

CREATE TABLE IF NOT EXISTS email_events (
  id bigserial PRIMARY KEY,
  send_id uuid NOT NULL,
  type text NOT NULL,          -- open | click
  url text,                    -- clicks: the destination, personal tokens removed
  at timestamptz NOT NULL DEFAULT now(),
  ua text,
  bot boolean NOT NULL DEFAULT false   -- within 20 s of sending: a scanner/preloader, left out of metrics
);
CREATE INDEX IF NOT EXISTS email_events_send_idx ON email_events (send_id, type);
