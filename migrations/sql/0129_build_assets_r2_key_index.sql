-- The public downloads sweep (worker/src/lib/public_downloads.ts) looks build assets up by
-- object key every few minutes. Without an index each lookup scans the whole table.
CREATE INDEX IF NOT EXISTS idx_build_assets_r2_key ON build_assets(r2_key);
