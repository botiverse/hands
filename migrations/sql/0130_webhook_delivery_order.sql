-- Deliveries to one webhook are sent one at a time, oldest first
-- (worker/src/routes/webhooks.ts, drainWebhookInOrder). claimed_until marks the
-- delivery a worker is sending right now, so another worker waits for it
-- instead of sending a newer delivery to the same webhook first.
ALTER TABLE webhook_deliveries ADD COLUMN claimed_until INTEGER;

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_pending_order
  ON webhook_deliveries(webhook_id, created_at, id) WHERE status = 'pending';
