-- App Store Connect Detailed reports (downloads, discovery and engagement,
-- installation and deletion) with their breakdown columns, at every granularity
-- Apple publishes (DAILY, WEEKLY, MONTHLY). Apple drops small rows from the
-- Detailed DAILY instances, so the coarser ones keep rows (for example one App
-- Store campaign) that the daily ones lose.
--
-- One row per (instance, period start date, event, detail, breakdown values),
-- summed over the columns Hands drops (app version, platform version, page
-- title, ...). Readers pick one instance per (report, granularity, date), as for
-- the daily tables. Breakdown values are '' when Apple left them empty.
CREATE TABLE IF NOT EXISTS asc_analytics_breakdown (
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  report_name TEXT NOT NULL,
  granularity TEXT NOT NULL CHECK (granularity IN ('DAILY', 'WEEKLY', 'MONTHLY')),
  processing_date TEXT NOT NULL,
  -- First day of the period (the day, week or month) as Apple reports it.
  date TEXT NOT NULL,
  -- Lower-cased Download Type or Event, e.g. 'first-time download', 'page view'.
  event TEXT NOT NULL,
  -- Lower-cased Engagement Type or Download Type where the report has one.
  detail TEXT NOT NULL DEFAULT '',
  campaign TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL DEFAULT '',
  source_info TEXT NOT NULL DEFAULT '',
  page_type TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT '',
  territory TEXT NOT NULL DEFAULT '',
  counts INTEGER NOT NULL,
  -- Sum of Apple's per-row Unique Counts / Unique Devices: not distinct across rows.
  unique_counts INTEGER,
  PRIMARY KEY (app_id, instance_id, date, event, detail, campaign, source_type, source_info, page_type, device, territory)
);
-- Covers the per-(report, granularity, date) winner selection.
CREATE INDEX IF NOT EXISTS idx_asc_analytics_breakdown_winner
  ON asc_analytics_breakdown(app_id, report_name, granularity, date, processing_date, instance_id);

-- App Downloads Detailed used to be read (DAILY only, campaign only) into the
-- daily tables. Drop those rows and forget the instances, so the ingest reads
-- them again into asc_analytics_breakdown.
DELETE FROM asc_analytics_daily WHERE report_name = 'App Downloads Detailed';
DELETE FROM asc_analytics_daily_totals WHERE report_name = 'App Downloads Detailed';
DELETE FROM asc_analytics_instances WHERE report_name = 'App Downloads Detailed';
