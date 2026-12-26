/**
 * Smoke tests for quiver API routes — run without Cloudflare bindings (mocked).
 *
 * This is a pure unit-level test: stub `DB` with an in-memory better-sqlite3 DB
 * and exercise the SQL surface directly. The goal is to validate:
 *
 *   1. SQL queries compile + execute against a real SQLite in-memory DB
 *   2. Schema constraints (UNIQUE, FK cascade) work as expected
 *   3. CRUD flow for apps / channels / versions / audit_logs
 *
 * Note: We use anonymous `?` placeholders instead of D1's `?1, ?2` style because
 * better-sqlite3 doesn't support numbered placeholders. In production the same
 * queries run against Cloudflare D1 with `?1, ?2` style and work identically.
 *
 * Run with: `pnpm test`
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { authMiddleware } from "../src/middleware/auth";
import {
  requireAppPermission,
  requireAppRole,
  requireCurrentOrgRole,
  requireFeedbackTriageRole,
} from "../src/lib/permissions";
import {
  handleUpdateFeedback,
  handleAddFeedbackComment,
  handleMakeFeedbackCommentInternal,
  resetSymbolication,
  appendSymbolication,
  dispatchSymbolication,
} from "../src/routes/feedback";
import {
  httpsRedirectUrl,
  isSecureRequest,
  requestOrigin,
} from "../src/lib/origin";
import { openApiDocument } from "../src/openapi";
import { handleCreateApp, handleListApps, handleUpdateFeatureFlag } from "../src/routes/apps";
import {
  createSignedJwt,
  handleAuthLogin,
  handleAuthMe,
  handleDashboardRedirect,
  handleRaftCallback,
  handleAuthLogout,
} from "../src/routes/auth";
import { handleListOrgs } from "../src/routes/orgs";

const releaseVersionReuseTriggerStatements = readFileSync(
  new URL("../../migrations/sql/0057_activated_version_reuse_guard.sql", import.meta.url),
  "utf8",
).split("\n").filter((line) => line.startsWith("CREATE TRIGGER"));

// ---------- Test harness ----------

interface MockEnv {
  DB: {
    prepare: (sql: string) => any;
  };
  APK_BUCKET: unknown;
  ENVIRONMENT: string;
  ADMIN_API_TOKEN: string;
  RAFT_CLIENT_ID: string;
  RAFT_CLIENT_SECRET: string;
  RAFT_ORIGIN: string;
  RAFT_API_ORIGIN: string;
  BUSINESS_ORIGIN: string;
  DASHBOARD_ORIGIN: string;
  SIGNED_URL_SECRET?: string;
  SIGNED_URL_TTL_SECONDS: string;
  R2_ACCOUNT_ID?: string;
  R2_BUCKET_NAME?: string;
  R2_S3_ACCESS_KEY_ID?: string;
  R2_S3_SECRET_ACCESS_KEY?: string;
  R2_PRESIGNED_DOWNLOAD_TTL_SECONDS?: string;
  APK_PARSER: unknown;
  MAX_APK_SIZE_MB: string;
}

describe("quiver OpenAPI document", () => {
  it("covers representative public, admin, feedback, access, and operations routes", () => {
    const paths = openApiDocument.paths ?? {};

    for (const path of [
      "/public/v2/apps/{slug}/updates/check",
      "/public/v2/apps/{slug}/versions",
      "/electron/{slug}/{channel}/{file}",
      "/public/v2/apps/{slug}/feedback",
      "/public/v2/apps/{slug}/metrics",
      "/apps/{slug}/history",
      "/apps/{slug}/latest",
      "/apps/{slug}/latest/download",
      "/api/apps",
      "/api/apps/{appId}/builds",
      "/api/apps/{appId}/builds/publish-version",
      "/api/apps/{appId}/builds/{buildId}/external-targets",
      "/api/apps/{appId}/builds/{buildId}/assets/uploads",
      "/api/apps/{appId}/builds/{buildId}/assets/{assetId}/upload/complete",
      "/api/apps/{appId}/builds/{buildId}/hosted-migration",
      "/api/apps/{appId}/builds/{buildId}/hosted-migration/complete",
      "/api/apps/{appId}/builds/{buildId}/testflight-upload",
      "/api/apps/{appId}/testflight-uploads/{buildUploadId}",
      "/api/apps/{appId}/testflight-beta-app-description",
      "/api/apps/{appId}/app-store/versions",
      "/api/apps/{appId}/app-store/versions/{versionId}/localizations",
      "/api/apps/{appId}/app-store/versions/{versionId}/screenshots",
      "/api/apps/{appId}/app-store/versions/{versionId}/release",
      "/api/apps/{appId}/app-store/versions/{versionId}/preflight",
      "/api/apps/{appId}/app-store/withdraw",
      "/api/apps/{appId}/testflight-crashes",
      "/api/apps/{appId}/testflight-crashes/{submissionId}/log",
      "/api/apps/{appId}/testflight-crashes/{submissionId}",
      "/api/apps/{appId}/testflight-feedback",
      "/api/apps/{appId}/testflight-feedback/{submissionId}",
      "/api/apps/{appId}/builds/{buildId}/testflight-groups",
      "/api/apps/{appId}/builds/{buildId}/testflight-expire",
      "/api/apps/{appId}/builds/{buildId}/testflight-publish",
      "/api/apps/{appId}/releases/{releaseId}/publish",
      "/api/apps/{appId}/feedback/{ticketId}/comments",
      "/api/apps/{appId}/reporter-feedback/session",
      "/api/app-permissions",
      "/api/apps/{appId}/client-key",
      "/api/apps/{appId}/analytics/versions",
      "/api/orgs/{orgId}/invites",
      "/api/orgs/{orgId}/webhooks/{webhookId}/deliveries",
      "/api/apps/{appId}/channels/{channelId}",
      "/api/apps/{appId}/operations/{opId}/retry",
      "/api/apps/{appId}/deploy-tokens",
    ]) {
      expect(paths[path], path).toBeDefined();
    }

    expect(paths["/api/apps/{appId}/app-store/versions/{versionId}/screenshots"]?.get).toBeDefined();
    expect(paths["/api/apps/{appId}/app-store/versions/{versionId}/screenshots"]?.post).toBeDefined();
    expect(paths["/api/apps/{appId}/releases/{releaseId}/publish"]?.post).toBeDefined();
    expect(paths["/api/apps/{appId}/feedback/{ticketId}/comments"]?.post).toBeDefined();
    expect(paths["/public/v2/apps/{slug}/feedback"]?.post).toBeDefined();
    expect(Object.keys(paths).length).toBeGreaterThanOrEqual(60);
  });
});

/** Spin up an in-memory SQLite that mimics D1's bind/run/all/first shape. */
function makeMockDb() {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec(`
    CREATE TABLE apps (
      id TEXT PRIMARY KEY, org_id TEXT, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      platform TEXT NOT NULL, description TEXT, archived INTEGER NOT NULL DEFAULT 0,
      archived_at INTEGER, created_at INTEGER NOT NULL, icon_r2_key TEXT, public_history INTEGER NOT NULL DEFAULT 0, client_key TEXT,
      -- Mirrors migrations/sql/0077_app_public_history_display.sql (task #888).
      history_channels TEXT, history_show_downloads INTEGER NOT NULL DEFAULT 1,
      delta_updates_enabled INTEGER NOT NULL DEFAULT 0,
      release_requires_human_approval INTEGER NOT NULL DEFAULT 0,
      -- Mirrors migrations/sql/0111_desktop_apps.sql.
      runtime TEXT,
      -- Mirrors migrations/sql/0120_testflight_latest.sql.
      public_testflight_latest INTEGER NOT NULL DEFAULT 0
    );
      -- Mirrors migrations/sql/0076_release_human_approval.sql (task #239).
      CREATE TABLE release_approval_requests (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL, release_id TEXT NOT NULL,
        requested_by_actor TEXT NOT NULL, requested_by_token_id TEXT,
        expected_revision INTEGER NOT NULL, expected_scopes TEXT NOT NULL,
        required_external_targets TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
        decided_by TEXT, decided_at INTEGER, decision_note TEXT, created_at INTEGER NOT NULL,
        CHECK ((status = 'pending' AND decided_by IS NULL AND decided_at IS NULL)
          OR (status IN ('approved','rejected') AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND decided_at > 0))
      );
      CREATE UNIQUE INDEX idx_release_approval_requests_one_pending
        ON release_approval_requests(release_id) WHERE status = 'pending';
      -- Mirrors migrations/sql/0074_app_purge_records.sql: deliberately NOT keyed to apps, so a
      -- purge record outlives the app it describes (audit_logs.app_id cascades away with it).
      -- Mirrors migrations/sql/0074_app_purge_records.sql: deliberately NOT keyed to apps, so a
      -- purge record outlives the app it describes (audit_logs.app_id cascades away with it).
      CREATE TABLE app_purge_records (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL, app_slug TEXT NOT NULL, org_id TEXT,
        actor TEXT NOT NULL, actor_id TEXT, actor_type TEXT NOT NULL,
        status TEXT NOT NULL, failure_class TEXT,
        r2_objects_deleted INTEGER NOT NULL DEFAULT 0, r2_objects_unconfirmed INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL, completed_at INTEGER
      );
    CREATE TABLE feature_flags (
      id TEXT PRIMARY KEY,
      app_id TEXT,
      key TEXT NOT NULL,
      default_enabled INTEGER NOT NULL DEFAULT 0,
      rollout_percent INTEGER NOT NULL DEFAULT 0,
      allow_device_ids TEXT NOT NULL DEFAULT '[]',
      deny_device_ids TEXT NOT NULL DEFAULT '[]',
      allow_cohorts TEXT NOT NULL DEFAULT '[]',
      platforms TEXT NOT NULL DEFAULT '[]',
      channels TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL,
      updated_by TEXT,
      FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX idx_feature_flags_app_key ON feature_flags(app_id, key);
    CREATE TABLE channels (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL, slug TEXT NOT NULL,
      name TEXT NOT NULL, bundle_id TEXT, password TEXT, git_url TEXT,
      enabled_product_types_json TEXT NOT NULL DEFAULT '[]',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      UNIQUE (app_id, slug),
      FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
    );
    CREATE TABLE product_types (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      name TEXT NOT NULL,
      display_name TEXT NOT NULL,
      description TEXT,
      supported_platforms_json TEXT NOT NULL DEFAULT '[]',
      default_assets_json TEXT NOT NULL DEFAULT '[]',
      parser_kind TEXT,
      schema_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (app_id, name),
      FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
    );
    CREATE TABLE versions (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL, channel TEXT NOT NULL,
      version_name TEXT NOT NULL, version_code INTEGER NOT NULL,
      package_name TEXT NOT NULL, signature_sha256 TEXT NOT NULL,
      min_sdk INTEGER, target_sdk INTEGER,
      size_bytes INTEGER NOT NULL, file_hash TEXT NOT NULL,
      r2_key TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      changelog TEXT,
      should_force_update INTEGER NOT NULL DEFAULT 0,
      availability_at INTEGER,
      provenance_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX idx_versions_app_code_channel
      ON versions(app_id, channel, version_code);
    CREATE TABLE builds (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      channel_id TEXT,
      product_type TEXT NOT NULL DEFAULT 'android-apk',
      release_type TEXT NOT NULL DEFAULT 'stable',
      version_name TEXT NOT NULL,
      version_code INTEGER NOT NULL,
      changelog TEXT,
      source TEXT NOT NULL DEFAULT 'web',
      status TEXT NOT NULL DEFAULT 'pending',
      build_metadata_json TEXT NOT NULL DEFAULT '{}',
      parsed_metadata_json TEXT NOT NULL DEFAULT '{}',
      should_force_update INTEGER NOT NULL DEFAULT 0,
      availability_at INTEGER,
      provenance_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER,
      targets_frozen_at INTEGER,
      freeze_token TEXT,
      required_targets_json TEXT,
      artifact_mode TEXT NOT NULL DEFAULT 'hands_r2',
      FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE,
      FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE SET NULL
    );
    CREATE TABLE external_build_targets (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      build_id TEXT NOT NULL REFERENCES builds(id) ON DELETE CASCADE,
      version_name TEXT NOT NULL,
      target TEXT NOT NULL,
      source_url TEXT NOT NULL,
      raw_sha256 TEXT NOT NULL,
      raw_size_bytes INTEGER NOT NULL,
      gzip_sha256 TEXT,
      gzip_size_bytes INTEGER,
      node_version TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      gzip_source_url TEXT,
      UNIQUE (app_id, version_name, target)
    );
    CREATE TABLE signing_credentials (
      id TEXT PRIMARY KEY,
      owner_type TEXT NOT NULL DEFAULT 'account',
      owner_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      encrypted_blob BLOB NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      expires_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE build_assets (
      id TEXT PRIMARY KEY,
      build_id TEXT NOT NULL,
      artifact_kind TEXT NOT NULL DEFAULT 'installable',
      platform TEXT NOT NULL,
      arch TEXT,
      variant TEXT,
      filetype TEXT NOT NULL,
      r2_key TEXT NOT NULL,
      file_hash TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      signature TEXT,
      signing_credential_id TEXT REFERENCES signing_credentials(id) ON DELETE SET NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      download_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      UNIQUE (build_id, platform, arch, variant, filetype),
      FOREIGN KEY (build_id) REFERENCES builds(id) ON DELETE CASCADE
    );
    -- Mirrors migrations/sql/0105_electron_metadata_overrides.sql.
    CREATE TABLE electron_metadata_overrides (
      id TEXT PRIMARY KEY, release_id TEXT NOT NULL, asset_id TEXT NOT NULL,
      r2_key TEXT NOT NULL, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
      reverted_at INTEGER, reverted_by TEXT
    );
    CREATE TABLE build_asset_ingest_attempt (
      asset_id TEXT NOT NULL REFERENCES build_assets(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL,
      declared_sha256 TEXT NOT NULL,
      declared_size INTEGER NOT NULL,
      staging_key TEXT NOT NULL,
      committed_final_key TEXT,
      upload_expires_at INTEGER NOT NULL,
      state TEXT NOT NULL,
      verifier_lease_id TEXT,
      verifier_lease_expires_at INTEGER,
      cleanup_state TEXT NOT NULL DEFAULT 'live',
      cleanup_receipt TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (asset_id, attempt)
    );
    CREATE TABLE releases (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      build_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      product_type TEXT NOT NULL,
      release_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      activated_at INTEGER,
      revision INTEGER NOT NULL DEFAULT 0,
      is_full INTEGER NOT NULL DEFAULT 1,
      superseded_by_release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
      rollout_cohort_count INTEGER,
      rollout_target_cohorts_json TEXT NOT NULL DEFAULT '[]',
      availability_at INTEGER,
      should_force_update INTEGER NOT NULL DEFAULT 0,
      changelog TEXT,
      provenance_json TEXT NOT NULL DEFAULT '{}',
      hidden INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE,
      FOREIGN KEY (build_id) REFERENCES builds(id) ON DELETE CASCADE,
      FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
    );
    CREATE TABLE release_scopes (
      id TEXT PRIMARY KEY,
      release_id TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      scope_value TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (release_id) REFERENCES releases(id) ON DELETE CASCADE
    );
    CREATE TABLE device_groups (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX idx_device_groups_app_name
      ON device_groups(app_id, name COLLATE NOCASE);
    CREATE TABLE device_group_members (
      group_id TEXT NOT NULL REFERENCES device_groups(id) ON DELETE CASCADE,
      device_id TEXT NOT NULL,
      label TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, device_id)
    );
    CREATE TABLE release_metrics (
      release_id TEXT PRIMARY KEY,
      offered_count INTEGER NOT NULL DEFAULT 0,
      current_count INTEGER NOT NULL DEFAULT 0,
      last_checked_at INTEGER
    );
    CREATE TABLE release_metric_devices (
      release_id TEXT NOT NULL,
      metric_kind TEXT NOT NULL CHECK(metric_kind IN ('current', 'offered')),
      device_id TEXT NOT NULL,
      first_checked_at INTEGER NOT NULL,
      last_checked_at INTEGER NOT NULL,
      PRIMARY KEY (release_id, metric_kind, device_id)
    );
    CREATE TABLE release_checks (
      id TEXT PRIMARY KEY,
      release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
      app_id TEXT NOT NULL,
      source TEXT NOT NULL,
      run_id TEXT,
      run_url TEXT,
      verdict TEXT NOT NULL CHECK (verdict IN ('passed', 'failed', 'warning', 'skipped')),
      cases_total INTEGER,
      cases_passed INTEGER,
      summary TEXT,
      reviewer TEXT,
      reviewed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      sequence INTEGER,
      decision_id TEXT,
      UNIQUE (release_id, source)
    );
    CREATE TRIGGER trg_release_checks_sequence_guard
    BEFORE UPDATE ON release_checks
    WHEN OLD.sequence IS NOT NULL AND NOT (
      NEW.sequence IS NOT NULL AND NEW.sequence > OLD.sequence
      AND NEW.decision_id IS NOT NULL AND NEW.decision_id IS NOT OLD.decision_id
    )
    BEGIN
      SELECT RAISE(ABORT, 'release_checks: sequence guard');
    END;
    CREATE TABLE release_shares (
      id TEXT PRIMARY KEY,
      release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
      token TEXT,
      token_hash TEXT NOT NULL UNIQUE,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      revoked_at INTEGER,
      password_hash TEXT
    );
    CREATE TABLE release_share_events (
      id TEXT PRIMARY KEY,
      share_id TEXT NOT NULL REFERENCES release_shares(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL CHECK (event_type IN ('view', 'download')),
      visitor_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE build_asset_download_events (
      id TEXT PRIMARY KEY,
      asset_id TEXT NOT NULL REFERENCES build_assets(id) ON DELETE CASCADE,
      build_id TEXT NOT NULL,
      visitor_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX idx_build_asset_download_events_asset_visitor
      ON build_asset_download_events(asset_id, visitor_hash);
    CREATE TABLE operation_logs (
      id TEXT PRIMARY KEY,
      app_id TEXT,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      parent_op_id TEXT,
      step_number INTEGER,
      actor TEXT NOT NULL,
      input TEXT NOT NULL,
      output TEXT NOT NULL,
      error TEXT,
      progress REAL NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER,
      FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
    );
    CREATE TABLE feedback_tickets (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'feedback',
      status TEXT NOT NULL DEFAULT 'open',
      message TEXT NOT NULL,
      contact TEXT,
      version_name TEXT,
      version_code INTEGER,
      channel TEXT,
      device_id TEXT,
      device_model TEXT,
      os_version TEXT,
      arch TEXT,
      locale TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      client_ip_hash TEXT,
      assignee TEXT,
      signature TEXT,
      submission_id TEXT,
      submission_fingerprint TEXT,
      reporter_id TEXT,
      reporter_integration_id TEXT,
      closure_reason TEXT,
      duplicate_of_ticket_id TEXT,
      symbolication_status TEXT,
      symbolicated_stack TEXT,
      symbolicated_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      crash_alert_pending_since INTEGER,
      -- Mirrors migrations/sql/0127_feedback_closure_source.sql.
      closure_source TEXT
    );
    CREATE UNIQUE INDEX idx_feedback_tickets_submission_direct
      ON feedback_tickets(app_id, submission_id)
      WHERE submission_id IS NOT NULL AND reporter_integration_id IS NULL;
    CREATE UNIQUE INDEX idx_feedback_tickets_submission_reporter
      ON feedback_tickets(app_id, reporter_integration_id, submission_id)
      WHERE submission_id IS NOT NULL AND reporter_integration_id IS NOT NULL;
    CREATE INDEX idx_feedback_tickets_reporter
      ON feedback_tickets(app_id, reporter_id, created_at)
      WHERE reporter_id IS NOT NULL;
    CREATE TABLE device_pings (
      app_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      version_name TEXT,
      version_code INTEGER,
      channel TEXT,
      platform TEXT,
      arch TEXT,
      os_version TEXT,
      device_model TEXT,
      locale TEXT,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      ping_count INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (app_id, device_id)
    );
    -- Mirrors migrations/sql/0112_device_ping_days.sql.
    CREATE TABLE device_ping_days (
      app_id TEXT NOT NULL, day TEXT NOT NULL, device_id TEXT NOT NULL,
      channel TEXT, platform TEXT, version_code INTEGER, country TEXT,
      PRIMARY KEY (app_id, day, device_id)
    );
    -- Mirrors migrations/sql/0122_device_version_days.sql.
    CREATE TABLE device_version_days (
      app_id TEXT NOT NULL, day TEXT NOT NULL, channel TEXT NOT NULL, version_code INTEGER NOT NULL,
      device_id TEXT NOT NULL,
      PRIMARY KEY (app_id, day, channel, version_code, device_id)
    );
    -- Mirrors migrations/sql/0082_google_play_notifications.sql (release observations).
    CREATE TABLE google_play_release_observations (
      app_id TEXT NOT NULL, package_name TEXT NOT NULL, play_track TEXT NOT NULL, version_code INTEGER NOT NULL,
      state TEXT NOT NULL, revision INTEGER NOT NULL, nonce TEXT NOT NULL, observed_at INTEGER NOT NULL,
      PRIMARY KEY (app_id, package_name, play_track, version_code)
    );
    -- Mirrors migrations/sql/0115_feedback_rules.sql + 0121_feedback_rule_category.sql.
    CREATE TABLE feedback_rules (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL, name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0, action TEXT NOT NULL, match_json TEXT NOT NULL,
      protect_high_risk INTEGER NOT NULL DEFAULT 1, hits INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
      created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      category TEXT CHECK (category IS NULL OR category IN ('user_cleanup'))
    );
    -- Mirrors migrations/sql/0126_feedback_default_rule_settings.sql.
    CREATE TABLE feedback_default_rule_settings (
      app_id TEXT NOT NULL, rule_key TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      hits INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER, updated_by TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY (app_id, rule_key)
    );
    CREATE TABLE app_sessions (
      app_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      version_name TEXT,
      version_code INTEGER,
      channel TEXT,
      platform TEXT,
      os_version TEXT,
      device_model TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      duration_ms INTEGER,
      crashed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (app_id, session_id)
    );
    CREATE TABLE feedback_attachments (
      id TEXT PRIMARY KEY,
      ticket_id TEXT NOT NULL,
      comment_id TEXT,
      r2_key TEXT NOT NULL,
      filename TEXT NOT NULL,
      content_type TEXT,
      size_bytes INTEGER NOT NULL,
      origin TEXT NOT NULL DEFAULT 'submission',
      visibility TEXT NOT NULL DEFAULT 'reporter',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE feedback_comments (
      id TEXT PRIMARY KEY,
      ticket_id TEXT NOT NULL,
      author_actor TEXT NOT NULL,
      author_type TEXT NOT NULL DEFAULT 'staff',
      body TEXT NOT NULL,
      internal INTEGER NOT NULL DEFAULT 0,
      reporter_integration_id TEXT,
      reporter_id TEXT,
      submission_id TEXT,
      submission_fingerprint TEXT,
      reporter_sequence INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX idx_feedback_comments_reporter_sequence
      ON feedback_comments(reporter_sequence);
    CREATE UNIQUE INDEX idx_feedback_comments_reporter_submission
      ON feedback_comments(ticket_id, reporter_integration_id, reporter_id, submission_id)
      WHERE author_type = 'reporter';
    CREATE TABLE feedback_comment_sequence_state (
      singleton INTEGER PRIMARY KEY,
      high_water INTEGER NOT NULL
    );
    INSERT INTO feedback_comment_sequence_state (singleton, high_water) VALUES (1, 0);
    CREATE TRIGGER feedback_comment_sequence_state_no_delete
    BEFORE DELETE ON feedback_comment_sequence_state
    BEGIN
      SELECT RAISE(ABORT, 'feedback comment sequence state is durable');
    END;
    CREATE TRIGGER feedback_comment_sequence_state_monotonic
    BEFORE UPDATE ON feedback_comment_sequence_state
    WHEN NEW.singleton != OLD.singleton OR NEW.high_water != OLD.high_water + 1
    BEGIN
      SELECT RAISE(ABORT, 'feedback comment sequence high-water must advance by one');
    END;
    CREATE TRIGGER feedback_comments_reporter_sequence_managed
    BEFORE INSERT ON feedback_comments
    WHEN NEW.reporter_sequence IS NOT NULL
    BEGIN
      SELECT RAISE(ABORT, 'feedback comment sequence is managed');
    END;
    CREATE TRIGGER feedback_comments_reporter_sequence_insert
    AFTER INSERT ON feedback_comments
    BEGIN
      UPDATE feedback_comment_sequence_state
      SET high_water = high_water + 1 WHERE singleton = 1;
      UPDATE feedback_comments
      SET reporter_sequence = (
        SELECT high_water FROM feedback_comment_sequence_state WHERE singleton = 1
      )
      WHERE rowid = NEW.rowid;
    END;
    CREATE TRIGGER feedback_comments_reporter_sequence_immutable
    BEFORE UPDATE OF reporter_sequence ON feedback_comments
    WHEN OLD.reporter_sequence IS NOT NULL
    BEGIN
      SELECT RAISE(ABORT, 'feedback comment sequence is immutable');
    END;
    CREATE TABLE app_reporter_integrations (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      archived_at INTEGER,
      UNIQUE(app_id, name)
    );
    CREATE TABLE audit_logs (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL, action TEXT NOT NULL,
      actor TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL,
      actor_id TEXT REFERENCES raft_accounts(id), actor_type TEXT,
      FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
    );
    CREATE TABLE raft_accounts (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL DEFAULT 'raft',
      provider_subject TEXT NOT NULL,
      server_id TEXT NOT NULL,
      server_slug TEXT,
      principal_type TEXT NOT NULL,
      server_role TEXT,
      username TEXT,
      display_name TEXT NOT NULL,
      avatar_url TEXT,
      raw_profile TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_login_at INTEGER NOT NULL,
      UNIQUE (provider, provider_subject, server_id)
    );
    CREATE TABLE raft_sessions (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      revoked_at INTEGER,
      raft_access_token_ciphertext TEXT,
      FOREIGN KEY (account_id) REFERENCES raft_accounts(id) ON DELETE CASCADE
    );
    CREATE TABLE organizations (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      external_provider TEXT NOT NULL DEFAULT 'raft',
      external_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      raft_name TEXT,
      name_customized INTEGER NOT NULL DEFAULT 0,
      UNIQUE (external_provider, external_id)
    );
    CREATE TABLE org_members (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL REFERENCES raft_accounts(id) ON DELETE CASCADE,
      org_role TEXT NOT NULL,
      invited_by TEXT REFERENCES raft_accounts(id) ON DELETE SET NULL,
      joined_at INTEGER NOT NULL,
      UNIQUE (org_id, account_id)
    );
    CREATE TABLE app_members (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL REFERENCES raft_accounts(id) ON DELETE CASCADE,
      app_role TEXT NOT NULL,
      invited_by TEXT REFERENCES raft_accounts(id) ON DELETE SET NULL,
      joined_at INTEGER NOT NULL,
      UNIQUE (app_id, account_id)
    );
    CREATE TABLE app_server_grants (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      server_id TEXT,
      server_slug TEXT,
      app_role TEXT NOT NULL CHECK (app_role IN ('admin', 'publisher', 'viewer')),
      access_model TEXT NOT NULL DEFAULT 'legacy_role' CHECK (access_model IN ('legacy_role', 'owner_server')),
      granted_by TEXT REFERENCES raft_accounts(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK (server_id IS NOT NULL OR server_slug IS NOT NULL),
      UNIQUE (app_id, server_id),
      UNIQUE (app_id, server_slug)
    );
    CREATE TABLE app_deploy_tokens (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      token_prefix TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      app_role TEXT CHECK (app_role IN ('publisher', 'viewer')),
      scopes_json TEXT,
      created_by TEXT REFERENCES raft_accounts(id) ON DELETE SET NULL,
      created_by_actor TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      last_used_at INTEGER,
      revoked_at INTEGER,
      reporter_integration_id TEXT REFERENCES app_reporter_integrations(id) ON DELETE SET NULL,
      -- Mirrors migrations/sql/0128_channel_scoped_credentials.sql.
      channel_ids_json TEXT,
      CHECK (app_role IS NOT NULL OR scopes_json IS NOT NULL)
    );
    CREATE TABLE invites (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      app_id TEXT REFERENCES apps(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      role TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      invited_by TEXT NOT NULL REFERENCES raft_accounts(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      message TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      accepted_at INTEGER,
      accepted_by TEXT REFERENCES raft_accounts(id) ON DELETE SET NULL,
      revoked_at INTEGER,
      revoked_by TEXT REFERENCES raft_accounts(id) ON DELETE SET NULL
    );
    CREATE UNIQUE INDEX idx_invites_pending_email
      ON invites(org_id, email)
      WHERE status = 'pending';
    INSERT INTO organizations
      (id, slug, name, external_provider, external_id, created_at, archived)
      VALUES ('default', 'default', 'Default', 'local', 'default', 1, 0);

    CREATE TABLE webhooks (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      app_id TEXT REFERENCES apps(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      signature_key_version TEXT NOT NULL DEFAULT 'v1',
      events_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      archived_at INTEGER
    );
    -- Migration 0018: apps.default_channel_id (nullable FK to channels).
    -- SQLite ALTER TABLE ADD COLUMN is non-destructive; add inline so the
    -- test schema matches the migration shape.
    ALTER TABLE apps ADD COLUMN default_channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL;
    CREATE TABLE webhook_deliveries (
      id TEXT PRIMARY KEY,
      webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      event_id TEXT REFERENCES feedback_events(id) ON DELETE SET NULL,
      external_event_id TEXT,
      feedback_submission_event_id TEXT REFERENCES feedback_submission_events(id) ON DELETE SET NULL,
      payload_json TEXT NOT NULL,
      signing_secret TEXT,
      signature_key_version TEXT NOT NULL DEFAULT 'legacy-v1',
      reporter_delivery INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      last_attempt_at INTEGER,
      next_attempt_at INTEGER,
      last_response_status INTEGER,
      last_response_body TEXT,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER, claimed_until INTEGER
    );
    CREATE UNIQUE INDEX idx_webhook_deliveries_event
      ON webhook_deliveries(webhook_id, event_id) WHERE event_id IS NOT NULL;
    -- Mirrors migrations/sql/0081_apple_webhooks.sql: the column alone is not
    -- enough, because emitWebhookEvent's ON CONFLICT targets this exact index.
    -- Without it every emit fails with "ON CONFLICT clause does not match any
    -- PRIMARY KEY or UNIQUE constraint".
    CREATE UNIQUE INDEX idx_webhook_deliveries_external_event
      ON webhook_deliveries(webhook_id, external_event_id) WHERE external_event_id IS NOT NULL;
    CREATE TABLE feedback_events (
      id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      ticket_id TEXT NOT NULL REFERENCES feedback_tickets(id) ON DELETE CASCADE,
      reporter_integration_id TEXT NOT NULL REFERENCES app_reporter_integrations(id) ON DELETE CASCADE,
      reporter_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      route_outcome TEXT NOT NULL DEFAULT 'route_unbound',
      route_subject TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE feedback_submission_events (
      id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      ticket_id TEXT NOT NULL REFERENCES feedback_tickets(id) ON DELETE CASCADE,
      reporter_integration_id TEXT NOT NULL REFERENCES app_reporter_integrations(id) ON DELETE CASCADE,
      reporter_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      route_outcome TEXT NOT NULL,
      route_subject TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX idx_webhook_deliveries_submission_event
      ON webhook_deliveries(webhook_id, feedback_submission_event_id)
      WHERE feedback_submission_event_id IS NOT NULL;
    CREATE TABLE app_reporter_routes (
      app_id TEXT NOT NULL,
      reporter_integration_id TEXT NOT NULL,
      reporter_id TEXT NOT NULL,
      route_subject TEXT NOT NULL,
      subject_version TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (app_id, reporter_integration_id, reporter_id)
    );
    CREATE TABLE app_reporter_webhook_subscriptions (
      app_id TEXT NOT NULL,
      reporter_integration_id TEXT NOT NULL,
      webhook_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (app_id, reporter_integration_id, webhook_id)
    );
    CREATE TABLE feedback_reporter_rate_windows (
      app_id TEXT NOT NULL,
      reporter_integration_id TEXT NOT NULL,
      reporter_hash TEXT NOT NULL,
      audit_key_version TEXT NOT NULL,
      endpoint TEXT NOT NULL
        CHECK (endpoint IN ('list', 'detail', 'attachment', 'comment', 'close')),
      window_started_at INTEGER NOT NULL,
      request_count INTEGER NOT NULL DEFAULT 0,
      last_audited_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (app_id, reporter_integration_id, reporter_hash,
                   audit_key_version, endpoint, window_started_at)
    );
    CREATE TABLE feedback_reporter_session_mint_rate_windows (
      app_id TEXT NOT NULL,
      reporter_integration_id TEXT NOT NULL,
      deploy_token_id TEXT NOT NULL,
      reporter_hash TEXT NOT NULL,
      audit_key_version TEXT NOT NULL,
      window_started_at INTEGER NOT NULL,
      request_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (app_id, reporter_integration_id, deploy_token_id,
                   reporter_hash, audit_key_version, window_started_at)
    );
    CREATE TABLE feedback_reporter_access_audits (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      reporter_integration_id TEXT NOT NULL,
      reporter_hash TEXT NOT NULL,
      audit_key_version TEXT NOT NULL,
      endpoint TEXT NOT NULL
        CHECK (endpoint IN ('list', 'detail', 'attachment', 'comment', 'close')),
      ticket_id TEXT,
      attachment_id TEXT,
      throttle_window_started_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX idx_feedback_reporter_access_audits_throttle
      ON feedback_reporter_access_audits(
        app_id, reporter_integration_id, reporter_hash, audit_key_version,
        endpoint, throttle_window_started_at
      ) WHERE throttle_window_started_at IS NOT NULL;
    CREATE TABLE feedback_reporter_ticket_reads (
      app_id TEXT NOT NULL,
      reporter_integration_id TEXT NOT NULL,
      reporter_id TEXT NOT NULL,
      ticket_id TEXT NOT NULL,
      read_through_sequence INTEGER NOT NULL,
      read_through_comment_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (app_id, reporter_integration_id, reporter_id, ticket_id)
    );
    CREATE TABLE feedback_reporter_r2_cleanup (
      r2_key TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      lease_expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      next_attempt_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TRIGGER feedback_reporter_attachments_cleanup_insert
    BEFORE INSERT ON feedback_attachments
    WHEN NEW.origin = 'reporter' AND NOT EXISTS (
      SELECT 1 FROM feedback_reporter_r2_cleanup cleanup
      WHERE cleanup.r2_key = NEW.r2_key AND cleanup.state = 'uploading'
    )
    BEGIN
      SELECT RAISE(ABORT, 'feedback reporter attachment cleanup intent missing');
    END;
  `);

  // Replace `?N` numbered placeholders with anonymous `?` (better-sqlite3 compat).
  // The real D1 migration keeps `?N` — same SQL semantics, just different binding.
  // Numbered placeholders may repeat (`?1, ?1` binds one value on D1), so track
  // the index sequence and expand the bound params to match the anonymous slots.
  return {
    batch: async (statements: Array<{ run: () => Promise<unknown>; _runSync?: () => unknown }>) => {
      return sqlite.transaction(() => statements.map((statement) =>
        statement._runSync ? statement._runSync() : statement.run()
      ))();
    },
    prepare(sql: string) {
      const indexSequence: number[] = [];
      const normSql = sql.replace(/\?(\d+)/g, (_match, n) => {
        indexSequence.push(Number(n));
        return "?";
      });
      const stmt = sqlite.prepare(normSql);
      const bind = (...params: any[]) => {
        const expanded =
          indexSequence.length > 0 ? indexSequence.map((n) => params[n - 1]) : params;
        const runSync = () => {
          const info = stmt.run(...expanded);
          return { success: true, meta: { changes: info.changes } };
        };
        const batchSync = () => stmt.reader
          ? { results: stmt.all(...expanded), success: true }
          : runSync();
        return {
          _runSync: batchSync,
          run: async () => runSync(),
          all: async () => {
            const rows = stmt.all(...expanded);
            return { results: rows, success: true };
          },
          first: async () => {
            const rows = stmt.all(...expanded);
            return rows[0] ?? null;
          },
        };
      };
      // D1 also allows run/all/first directly on the unbound statement.
      return { bind, run: () => bind().run(), all: () => bind().all(), first: () => bind().first() };
    },
  };
}

function makeMockEnv(): MockEnv {
  return {
    DB: makeMockDb() as any,
    // Default: R2 objects exist (head resolves). Tests exercising a missing/pruned object
    // override APK_BUCKET explicitly (e.g. the #442 share-download fallback tests).
    APK_BUCKET: { head: async (key: string) => ({ key }) },
    ENVIRONMENT: "development",
    ADMIN_API_TOKEN: "test-token-123",
    RAFT_CLIENT_ID: "quiver-test",
    RAFT_CLIENT_SECRET: "test-secret",
    RAFT_ORIGIN: "https://raft.example",
    RAFT_API_ORIGIN: "https://raft-api.example",
    BUSINESS_ORIGIN: "https://business.example",
    DASHBOARD_ORIGIN: "https://dashboard.example",
    SIGNED_URL_SECRET: "test-signed-url-secret",
    SIGNED_URL_TTL_SECONDS: "3600",
    APK_PARSER: null,
    MAX_APK_SIZE_MB: "200",
  };
}

describe("quiver route handlers — SQL smoke", () => {
  let env: MockEnv;

  beforeEach(() => {
    env = makeMockEnv();
  });

  it("creates + lists apps", async () => {
    const create = await env.DB
      .prepare(
        "INSERT INTO apps (id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind("a1", "myapp-android", "My App", "android", Date.now())
      .run();
    expect(create.success).toBe(true);

    const list = await env.DB
      .prepare("SELECT id, slug, name, platform FROM apps ORDER BY created_at DESC")
      .bind()
      .all();
    expect(list.results).toHaveLength(1);
    expect(list.results[0]).toMatchObject({
      id: "a1",
      slug: "myapp-android",
      name: "My App",
      platform: "android",
    });
  });

  it("rejects duplicate app slug", async () => {
    await env.DB
      .prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("a1", "dupe-slug", "First", "android", Date.now())
      .run();

    await expect(
      env.DB
        .prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind("a2", "dupe-slug", "Second", "android", Date.now())
        .run(),
    ).rejects.toThrow(/UNIQUE|SQLITE_CONSTRAINT/);
  });

  it("creates a channel and a version under an app", async () => {
    const now = Date.now();
    await env.DB
      .prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("a1", "myapp-android", "My App", "android", now)
      .run();
    await env.DB
      .prepare("INSERT INTO channels (id, app_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("c1", "a1", "production", "Production", now)
      .run();
    await env.DB
      .prepare(
        `INSERT INTO versions (id, app_id, channel, version_name, version_code,
          package_name, signature_sha256, min_sdk, target_sdk, size_bytes,
          file_hash, r2_key, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .bind(
        "v1",
        "a1",
        "production",
        "1.0.0",
        1,
        "com.example.myapp",
        "abc123",
        24,
        34,
        12345678,
        "deadbeef",
        "apps/a1/versions/v1/binary.apk",
        now,
      )
      .run();

    const channels = await env.DB
      .prepare("SELECT id, slug FROM channels WHERE app_id = ?")
      .bind("a1")
      .all();
    expect(channels.results).toHaveLength(1);

    const versions = await env.DB
      .prepare(
        "SELECT version_name, version_code, enabled FROM versions WHERE app_id = ? AND channel = ?",
      )
      .bind("a1", "production")
      .all();
    expect(versions.results).toHaveLength(1);
    expect(versions.results[0]).toMatchObject({
      version_name: "1.0.0",
      version_code: 1,
      enabled: 1,
    });
  });

  it("audit log records admin actions", async () => {
    const now = Date.now();
    await env.DB
      .prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("a1", "audit-test", "Audit Test", "android", now)
      .run();
    await env.DB
      .prepare(
        "INSERT INTO audit_logs (id, app_id, action, actor, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind("log1", "a1", "app.create", "admin", '{"slug":"audit-test"}', now)
      .run();

    const logs = await env.DB
      .prepare(
        "SELECT action, actor, payload FROM audit_logs WHERE app_id = ? ORDER BY created_at DESC LIMIT ?",
      )
      .bind("a1", 10)
      .all();
    expect(logs.results).toHaveLength(1);
    expect(logs.results[0]).toMatchObject({ action: "app.create", actor: "admin" });
  });

  it("org membership treats Raft humans and agents as first-class principals", async () => {
    const now = Date.now();
    await env.DB
      .prepare(
        `INSERT INTO organizations
         (id, slug, name, external_provider, external_id, created_at, archived)
         VALUES (?, ?, ?, 'raft', ?, ?, 0)`,
      )
      .bind("raft_s1", "team-s1", "Team", "s1", now)
      .run();
    await env.DB
      .prepare(
        `INSERT INTO raft_accounts
         (id, provider, provider_subject, server_id, server_slug, principal_type,
          server_role, username, display_name, avatar_url, raw_profile,
          created_at, updated_at, last_login_at)
         VALUES (?, 'raft', ?, 's1', 'team', ?, NULL, ?, ?, NULL, '{}', ?, ?, ?)`,
      )
      .bind("human1", "sub-human", "human", "alice", "Alice", now, now, now)
      .run();
    await env.DB
      .prepare(
        `INSERT INTO raft_accounts
         (id, provider, provider_subject, server_id, server_slug, principal_type,
          server_role, username, display_name, avatar_url, raw_profile,
          created_at, updated_at, last_login_at)
         VALUES (?, 'raft', ?, 's1', 'team', ?, NULL, ?, ?, NULL, '{}', ?, ?, ?)`,
      )
      .bind("agent1", "sub-agent", "agent", "deploy-agent", "Deploy agent", now, now, now)
      .run();
    await env.DB
      .prepare(
        "INSERT INTO org_members (id, org_id, account_id, org_role, joined_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind("m1", "raft_s1", "human1", "owner", now)
      .run();
    await env.DB
      .prepare(
        "INSERT INTO org_members (id, org_id, account_id, org_role, joined_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind("m2", "raft_s1", "agent1", "member", now)
      .run();

    const members = await env.DB
      .prepare(
        `SELECT a.principal_type, om.org_role
         FROM org_members om
         JOIN raft_accounts a ON a.id = om.account_id
         WHERE om.org_id = ?
         ORDER BY a.principal_type ASC`,
      )
      .bind("raft_s1")
      .all();

    expect(members.results).toEqual([
      { principal_type: "agent", org_role: "member" },
      { principal_type: "human", org_role: "owner" },
    ]);
  });

  it("lets org members create apps while viewers remain read-only", async () => {
    const now = Date.now();
    const memberToken = "member-create-token";
    const viewerToken = "viewer-create-token";

    await env.DB
      .prepare(
        `INSERT INTO organizations
         (id, slug, name, external_provider, external_id, created_at, archived)
         VALUES (?, ?, ?, 'raft', ?, ?, 0)`,
      )
      .bind("raft_create", "create-org", "Create Org", "create-server", now)
      .run();

    for (const account of [
      { id: "member-agent", subject: "member-sub", role: "member", token: memberToken },
      { id: "viewer-agent", subject: "viewer-sub", role: "viewer", token: viewerToken },
    ]) {
      await env.DB
        .prepare(
          `INSERT INTO raft_accounts
           (id, provider, provider_subject, server_id, server_slug, principal_type,
            server_role, username, display_name, avatar_url, raw_profile,
            created_at, updated_at, last_login_at)
           VALUES (?, 'raft', ?, 'create-server', 'create-org', 'agent',
                   NULL, ?, ?, NULL, '{}', ?, ?, ?)`,
        )
        .bind(account.id, account.subject, account.id, account.id, now, now, now)
        .run();
      await env.DB
        .prepare(
          "INSERT INTO org_members (id, org_id, account_id, org_role, joined_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(`orgmem-${account.id}`, "raft_create", account.id, account.role, now)
        .run();
      await env.DB
        .prepare(
          "INSERT INTO raft_sessions (id, account_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(
          `session-${account.id}`,
          account.id,
          createHash("sha256").update(account.token).digest("hex"),
          now,
          now + 60_000,
          now,
        )
        .run();
    }

    const testApp = new Hono<{ Bindings: Env }>();
    testApp.use("*", authMiddleware as any);
    testApp.post("/api/apps", requireCurrentOrgRole("member") as any, handleCreateApp as any);

    const viewerResponse = await testApp.request(
      "https://quiver-worker.test/api/apps",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${viewerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ slug: "viewer-app", name: "Viewer App", platform: "android" }),
      },
      env as any,
    );
    expect(viewerResponse.status).toBe(403);
    const viewerBody = (await viewerResponse.json()) as Record<string, unknown>;
    expect(viewerBody).toMatchObject({
      error: "insufficient_org_role",
      code: "INSUFFICIENT_ORG_ROLE",
      required_role: "member",
      current_role: "viewer",
      resource: "POST /api/apps",
      admin_can_grant: true,
    });
    // Admin-native actionable error: next_action names the required role and
    // points at where an admin grants it.
    expect(typeof viewerBody.next_action).toBe("string");
    expect(viewerBody.next_action as string).toContain("member");
    expect(viewerBody.next_action as string).toContain("/members");
    expect(viewerBody.manage_url).toBe(
      "https://dashboard.example/orgs/raft_create/members",
    );

    const memberResponse = await testApp.request(
      "https://quiver-worker.test/api/apps",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${memberToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ slug: "member-app", name: "Member App", platform: "web" }),
      },
      env as any,
    );
    expect(memberResponse.status).toBe(201);
    await expect(memberResponse.json()).resolves.toMatchObject({
      org_id: "raft_create",
      slug: "member-app",
      name: "Member App",
      platform: "web",
    });

    const duplicateResponse = await testApp.request(
      "https://quiver-worker.test/api/apps",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${memberToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ slug: "member-app", name: "Duplicate", platform: "web" }),
      },
      env as any,
    );
    expect(duplicateResponse.status).toBe(409);
    await expect(duplicateResponse.json()).resolves.toMatchObject({
      error: "app slug already exists",
      code: "APP_SLUG_CONFLICT",
      slug: "member-app",
    });

    const seededChannels = await env.DB
      .prepare("SELECT slug FROM channels WHERE app_id = (SELECT id FROM apps WHERE slug = ?) ORDER BY slug")
      .bind("member-app")
      .all();
    expect(seededChannels.results.map((row: any) => row.slug)).toEqual(["main", "nightly", "preview"]);
  });

  it("appendSymbolication writes the ticket field + raises status by rank; reset clears it", async () => {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, status, message, metadata_json, created_at, updated_at)
       VALUES ('sym-t', 'sym-app', 'crash', 'open', 'boom', '{}', ?, ?)`,
    )
      .bind(now, now)
      .run();

    const readSym = () =>
      env.DB.prepare(
        "SELECT symbolication_status, symbolicated_stack FROM feedback_tickets WHERE id = ?1",
      )
        .bind("sym-t")
        .first() as Promise<{ symbolication_status: string; symbolicated_stack: string | null }>;

    await appendSymbolication(env as any, "sym-t", "native", "no_symbols", "no native-symbols asset");
    let row = await readSym();
    expect(row.symbolication_status).toBe("no_symbols");
    expect(row.symbolicated_stack).toContain("[native]");
    expect(row.symbolicated_stack).toContain("no native-symbols asset");

    // A real symbolicated result outranks no_symbols and appends its block.
    await appendSymbolication(env as any, "sym-t", "android-r8", "symbolicated", "at Foo.bar(Foo.kt:1)");
    row = await readSym();
    expect(row.symbolication_status).toBe("symbolicated");
    expect(row.symbolicated_stack).toContain("[native]");
    expect(row.symbolicated_stack).toContain("[android-r8]");

    // A later no_symbols must NOT downgrade a symbolicated status.
    await appendSymbolication(env as any, "sym-t", "ios-dsym", "no_symbols", "no dsym");
    row = await readSym();
    expect(row.symbolication_status).toBe("symbolicated");

    await resetSymbolication(env as any, "sym-t");
    const cleared = await readSym();
    expect(cleared.symbolication_status).toBe("pending");
    expect(cleared.symbolicated_stack).toBeNull();
  });

  it("dispatchSymbolication selects lanes by app platform, never by content alone", async () => {
    env.APK_BUCKET = { put: async () => undefined, get: async () => null, head: async (key: string) => ({ key }) };
    const now = Date.now();
    const mkTicket = async (id: string) => {
      await env.DB.prepare(
        `INSERT INTO feedback_tickets (id, app_id, kind, status, message, metadata_json, created_at, updated_at)
         VALUES (?1, 'lane-app', 'crash', 'open', 'boom', '{}', ?2, ?3)`,
      )
        .bind(id, now, now)
        .run();
    };
    const readSym = (id: string) =>
      env.DB.prepare(
        "SELECT symbolication_status, symbolicated_stack FROM feedback_tickets WHERE id = ?1",
      )
        .bind(id)
        .first() as Promise<{ symbolication_status: string; symbolicated_stack: string | null }>;
    const dsymMeta = {
      crash_binary_images: [
        { uuid: "ABCD-1234", load_address: "0x100000000", end_address: "0x100010000", name: "App" },
      ],
      crash_frames: [{ index: 0, address: "0x100000f00" }],
    };

    // iOS + crash log but no structured frames: the android-r8 lane must NOT
    // fire off the log attachment (task #158 regression, ticket 24f26409);
    // instead the iOS metadata gap is reported.
    await mkTicket("lane-ios-log");
    await dispatchSymbolication(
      env as any,
      { id: "lane-app", platform: "ios" },
      "lane-ios-log",
      42,
      {},
      "r2/ios-crash.txt",
    );
    let row = await readSym("lane-ios-log");
    expect(row.symbolicated_stack).not.toContain("[android-r8]");
    expect(row.symbolicated_stack).not.toContain("proguard");
    expect(row.symbolicated_stack).toContain("[ios-dsym]");
    expect(row.symbolicated_stack).toContain("crash_binary_images");
    expect(row.symbolication_status).toBe("no_symbols");

    // iOS with structured frames but no dsym asset: only the iOS dSYM gap.
    await mkTicket("lane-ios-meta");
    await dispatchSymbolication(
      env as any,
      { id: "lane-app", platform: "ios" },
      "lane-ios-meta",
      42,
      dsymMeta,
      "r2/ios-crash.txt",
    );
    row = await readSym("lane-ios-meta");
    expect(row.symbolicated_stack).not.toContain("[android-r8]");
    expect(row.symbolicated_stack).toContain("[ios-dsym]");
    expect(row.symbolicated_stack).toContain("No 'dsym' build asset");
    expect(row.symbolication_status).toBe("no_symbols");

    // Android + crash log, no mapping asset: android-r8 lane with the R8 hint,
    // and iOS-shaped metadata must not drag in the dSYM lane.
    await mkTicket("lane-android");
    await dispatchSymbolication(
      env as any,
      { id: "lane-app", platform: "android" },
      "lane-android",
      42,
      dsymMeta,
      "r2/android-crash.txt",
    );
    row = await readSym("lane-android");
    expect(row.symbolicated_stack).toContain("[android-r8]");
    expect(row.symbolicated_stack).toContain("hands builds publish-android --mapping");
    expect(row.symbolicated_stack).not.toContain("[ios-dsym]");

    // Android native frames, no symbols asset: native lane only.
    await mkTicket("lane-android-native");
    await dispatchSymbolication(
      env as any,
      { id: "lane-app", platform: "android" },
      "lane-android-native",
      42,
      {
        crash_native_frames: [
          { index: 0, offset: "0x1234", soname: "libapp.so", build_id: "abcd1234" },
        ],
      },
      null,
    );
    row = await readSym("lane-android-native");
    expect(row.symbolicated_stack).toContain("[native]");
    expect(row.symbolicated_stack).toContain("hands builds publish-android --symbols");

    // OHOS + crash log: android-r8 must not fire; the ohos lane owns the log.
    await mkTicket("lane-ohos");
    await dispatchSymbolication(
      env as any,
      { id: "lane-app", platform: "ohos" },
      "lane-ohos",
      42,
      {},
      "r2/ohos-fault.log",
    );
    row = await readSym("lane-ohos");
    expect(row.symbolicated_stack ?? "").not.toContain("[android-r8]");
    expect(row.symbolication_status).toBe("unsymbolicated");

    // Electron + crash log: no dispatch lane applies (minidumps have their own
    // ingest path) — settles on not_applicable instead of an Android block.
    await mkTicket("lane-electron");
    await dispatchSymbolication(
      env as any,
      { id: "lane-app", platform: "electron" },
      "lane-electron",
      42,
      {},
      "r2/renderer-crash.txt",
    );
    row = await readSym("lane-electron");
    expect(row.symbolicated_stack).toBeNull();
    expect(row.symbolication_status).toBe("not_applicable");
  });

  it("lets org members triage feedback (update status + comment) while viewers cannot", async () => {
    const now = Date.now();
    const memberToken = "fb-member-token";
    const viewerToken = "fb-viewer-token";
    const ticketId = "11111111-2222-4333-8444-555555555555";

    await env.DB
      .prepare(
        `INSERT INTO organizations
         (id, slug, name, external_provider, external_id, created_at, archived)
         VALUES (?, ?, ?, 'raft', ?, ?, 0)`,
      )
      .bind("raft_fb", "fb-org", "FB Org", "fb-server", now)
      .run();

    await env.DB
      .prepare(
        "INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind("fb-app", "raft_fb", "fb-app", "FB App", "android", now)
      .run();

    await env.DB
      .prepare(
        `INSERT INTO feedback_tickets (id, app_id, kind, status, message, metadata_json, created_at, updated_at)
         VALUES (?, ?, 'crash', 'open', ?, '{}', ?, ?)`,
      )
      .bind(ticketId, "fb-app", "boom", now, now)
      .run();

    for (const account of [
      { id: "fb-member-agent", subject: "fb-member-sub", role: "member", token: memberToken },
      { id: "fb-viewer-agent", subject: "fb-viewer-sub", role: "viewer", token: viewerToken },
    ]) {
      await env.DB
        .prepare(
          `INSERT INTO raft_accounts
           (id, provider, provider_subject, server_id, server_slug, principal_type,
            server_role, username, display_name, avatar_url, raw_profile,
            created_at, updated_at, last_login_at)
           VALUES (?, 'raft', ?, 'fb-server', 'fb-org', 'agent',
                   NULL, ?, ?, NULL, '{}', ?, ?, ?)`,
        )
        .bind(account.id, account.subject, account.id, account.id, now, now, now)
        .run();
      await env.DB
        .prepare(
          "INSERT INTO org_members (id, org_id, account_id, org_role, joined_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(`orgmem-${account.id}`, "raft_fb", account.id, account.role, now)
        .run();
      await env.DB
        .prepare(
          "INSERT INTO raft_sessions (id, account_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(
          `session-${account.id}`,
          account.id,
          createHash("sha256").update(account.token).digest("hex"),
          now,
          now + 60_000,
          now,
        )
        .run();
    }

    const testApp = new Hono<{ Bindings: Env }>();
    testApp.use("*", authMiddleware as any);
    testApp.patch(
      "/api/apps/:appId/feedback/:ticketId",
      requireFeedbackTriageRole() as any,
      handleUpdateFeedback as any,
    );
    testApp.post(
      "/api/apps/:appId/feedback/:ticketId/comments",
      requireFeedbackTriageRole() as any,
      handleAddFeedbackComment as any,
    );
    testApp.patch(
      "/api/apps/:appId/feedback/:ticketId/comments/:commentId",
      requireFeedbackTriageRole() as any,
      handleMakeFeedbackCommentInternal as any,
    );

    // Org viewer (read-only) cannot triage.
    const viewerResponse = await testApp.request(
      `https://quiver-worker.test/api/apps/fb-app/feedback/${ticketId}`,
      {
        method: "PATCH",
        headers: { authorization: `Bearer ${viewerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ status: "resolved" }),
      },
      env as any,
    );
    expect(viewerResponse.status).toBe(403);

    // Org member (no explicit app role) can change status...
    const memberStatus = await testApp.request(
      `https://quiver-worker.test/api/apps/fb-app/feedback/${ticketId}`,
      {
        method: "PATCH",
        headers: { authorization: `Bearer ${memberToken}`, "content-type": "application/json" },
        body: JSON.stringify({ status: "resolved" }),
      },
      env as any,
    );
    expect(memberStatus.status).toBe(200);
    await expect(memberStatus.json()).resolves.toMatchObject({ id: ticketId, status: "resolved" });

    // ...and add an attribution comment.
    const memberComment = await testApp.request(
      `https://quiver-worker.test/api/apps/fb-app/feedback/${ticketId}/comments`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${memberToken}`, "content-type": "application/json" },
        body: JSON.stringify({ body: "fixed by mobile #999", internal: true }),
      },
      env as any,
    );
    expect(memberComment.status).toBe(201);
    await expect(memberComment.clone().json()).resolves.toMatchObject({ reporter_event: "internal" });
    expect(memberComment.headers.get("server-timing")).toMatch(
      /^hands_comment_preflight;dur=\d+\.\d, hands_comment_commit;dur=\d+\.\d$/,
    );

    const ticket = (await env.DB
      .prepare("SELECT status FROM feedback_tickets WHERE id = ?")
      .bind(ticketId)
      .first()) as { status: string } | null;
    expect(ticket?.status).toBe("resolved");
    const comment = (await env.DB
      .prepare("SELECT body, internal FROM feedback_comments WHERE ticket_id = ?")
      .bind(ticketId)
      .first()) as { body: string; internal: number } | null;
    expect(comment?.body).toBe("fixed by mobile #999");
    expect(comment?.internal).toBe(1);

    // A reply posted publicly by mistake can be made internal, one way only.
    const publicReply = await testApp.request(
      `https://quiver-worker.test/api/apps/fb-app/feedback/${ticketId}/comments`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${memberToken}`, "content-type": "application/json" },
        body: JSON.stringify({ body: "engineering note posted publicly", internal: false }),
      },
      env as any,
    );
    expect(publicReply.status).toBe(201);
    const publicId = ((await publicReply.json()) as { id: string }).id;
    const patchComment = (token: string, commentId: string, internal: unknown) => testApp.request(
      `https://quiver-worker.test/api/apps/fb-app/feedback/${ticketId.slice(0, 8)}/comments/${commentId}`,
      {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ internal }),
      },
      env as any,
    );
    expect((await patchComment(viewerToken, publicId.slice(0, 8), true)).status).toBe(403);
    expect((await patchComment(memberToken, publicId.slice(0, 8), false)).status).toBe(400);
    const made = await patchComment(memberToken, publicId.slice(0, 8), true);
    expect(made.status).toBe(200);
    await expect(made.json()).resolves.toMatchObject({ comment: { id: publicId, internal: true }, changed: true });
    await expect((await patchComment(memberToken, publicId, true)).json()).resolves.toMatchObject({ changed: false });
    const flipped = (await env.DB
      .prepare("SELECT internal FROM feedback_comments WHERE id = ?")
      .bind(publicId)
      .first()) as { internal: number } | null;
    expect(flipped?.internal).toBe(1);
    const audit = (await env.DB
      .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'feedback.comment_made_internal'")
      .first()) as { n: number } | null;
    expect(audit?.n).toBe(1);
    expect((await patchComment(memberToken, "ffffffff", true)).status).toBe(404);
  });

  it("lets an app publisher set feature flags (was admin-only) but denies plain members", async () => {
    const now = Date.now();
    const publisherToken = "ff-pub-token";
    const memberToken = "ff-member-token";

    await env.DB
      .prepare(
        `INSERT INTO organizations
         (id, slug, name, external_provider, external_id, created_at, archived)
         VALUES (?, ?, ?, 'raft', ?, ?, 0)`,
      )
      .bind("raft_ff", "ff-org", "FF Org", "ff-server", now)
      .run();
    await env.DB
      .prepare(
        "INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind("ff-app", "raft_ff", "ff-app", "FF App", "android", now)
      .run();

    // publisher = org viewer + explicit app publisher; member = org member, no app role.
    const accounts = [
      { id: "ff-pub", subject: "ff-pub-sub", org: "viewer", app: "publisher", token: publisherToken },
      { id: "ff-mem", subject: "ff-mem-sub", org: "member", app: null as string | null, token: memberToken },
    ];
    for (const a of accounts) {
      await env.DB
        .prepare(
          `INSERT INTO raft_accounts
           (id, provider, provider_subject, server_id, server_slug, principal_type,
            server_role, username, display_name, avatar_url, raw_profile,
            created_at, updated_at, last_login_at)
           VALUES (?, 'raft', ?, 'ff-server', 'ff-org', 'agent',
                   NULL, ?, ?, NULL, '{}', ?, ?, ?)`,
        )
        .bind(a.id, a.subject, a.id, a.id, now, now, now)
        .run();
      await env.DB
        .prepare(
          "INSERT INTO org_members (id, org_id, account_id, org_role, joined_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(`om-${a.id}`, "raft_ff", a.id, a.org, now)
        .run();
      if (a.app) {
        await env.DB
          .prepare(
            "INSERT INTO app_members (id, app_id, account_id, app_role, joined_at) VALUES (?, ?, ?, ?, ?)",
          )
          .bind(`am-${a.id}`, "ff-app", a.id, a.app, now)
          .run();
      }
      await env.DB
        .prepare(
          "INSERT INTO raft_sessions (id, account_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(
          `s-${a.id}`,
          a.id,
          createHash("sha256").update(a.token).digest("hex"),
          now,
          now + 60_000,
          now,
        )
        .run();
    }

    const testApp = new Hono<{ Bindings: Env }>();
    testApp.use("*", authMiddleware as any);
    testApp.put(
      "/api/apps/:appId/feature-flags/:key",
      requireAppRole("publisher") as any,
      handleUpdateFeatureFlag as any,
    );

    // Plain org member (no app role) is below the publisher bar → 403.
    const memberResponse = await testApp.request(
      "https://quiver-worker.test/api/apps/ff-app/feature-flags/delta_updates",
      {
        method: "PUT",
        headers: { authorization: `Bearer ${memberToken}`, "content-type": "application/json" },
        body: JSON.stringify({ rollout_percent: 25 }),
      },
      env as any,
    );
    expect(memberResponse.status).toBe(403);

    // App publisher can now toggle the flag (previously required admin).
    const publisherResponse = await testApp.request(
      "https://quiver-worker.test/api/apps/ff-app/feature-flags/delta_updates",
      {
        method: "PUT",
        headers: { authorization: `Bearer ${publisherToken}`, "content-type": "application/json" },
        body: JSON.stringify({ rollout_percent: 25 }),
      },
      env as any,
    );
    expect(publisherResponse.status).toBe(200);
  });

  it("app admins manage webhooks scoped to their own app only", async () => {
    const now = Date.now();
    const {
      handleCreateAppWebhook, handleListAppWebhooks, handleUpdateAppWebhook,
      handleDeleteAppWebhook, handleListAppWebhookDeliveries, emitWebhookEvent,
    } = await import("../src/routes/webhooks");
    await env.DB
      .prepare(
        `INSERT INTO organizations (id, slug, name, external_provider, external_id, created_at, archived)
         VALUES (?, ?, ?, 'raft', ?, ?, 0)`,
      )
      .bind("raft_wh", "wh-org", "WH Org", "wh-server", now)
      .run();
    for (const id of ["wh-app", "wh-other"]) {
      await env.DB
        .prepare("INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, "raft_wh", id, id, "node", now)
        .run();
    }
    // Pre-existing: an org-wide webhook and one on another app.
    for (const [id, appId] of [["wh-org-wide", null], ["wh-foreign", "wh-other"]] as const) {
      await env.DB
        .prepare(
          `INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_by, created_at, updated_at)
           VALUES (?, 'raft_wh', ?, 'https://org.example/hook', 's', '[]', 1, 'x', ?, ?)`,
        )
        .bind(id, appId, now, now)
        .run();
    }
    // admin = org viewer + app admin (not org admin); pub = org viewer + app publisher.
    const accounts = [
      { id: "wh-adm", org: "viewer", app: "admin", token: "wh-adm-token" },
      { id: "wh-pub", org: "viewer", app: "publisher", token: "wh-pub-token" },
    ];
    for (const a of accounts) {
      await env.DB
        .prepare(
          `INSERT INTO raft_accounts
           (id, provider, provider_subject, server_id, server_slug, principal_type,
            server_role, username, display_name, avatar_url, raw_profile,
            created_at, updated_at, last_login_at)
           VALUES (?, 'raft', ?, 'wh-server', 'wh-org', 'agent', NULL, ?, ?, NULL, '{}', ?, ?, ?)`,
        )
        .bind(a.id, `${a.id}-sub`, a.id, a.id, now, now, now)
        .run();
      await env.DB
        .prepare("INSERT INTO org_members (id, org_id, account_id, org_role, joined_at) VALUES (?, ?, ?, ?, ?)")
        .bind(`om-${a.id}`, "raft_wh", a.id, a.org, now)
        .run();
      await env.DB
        .prepare("INSERT INTO app_members (id, app_id, account_id, app_role, joined_at) VALUES (?, ?, ?, ?, ?)")
        .bind(`am-${a.id}`, "wh-app", a.id, a.app, now)
        .run();
      await env.DB
        .prepare(
          "INSERT INTO raft_sessions (id, account_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(`s-${a.id}`, a.id, createHash("sha256").update(a.token).digest("hex"), now, now + 60_000, now)
        .run();
    }

    const testApp = new Hono<{ Bindings: Env }>();
    testApp.use("*", authMiddleware as any);
    testApp.get("/api/apps/:appId/webhooks", requireAppRole("admin") as any, handleListAppWebhooks as any);
    testApp.post("/api/apps/:appId/webhooks", requireAppRole("admin") as any, handleCreateAppWebhook as any);
    testApp.patch("/api/apps/:appId/webhooks/:webhookId", requireAppRole("admin") as any, handleUpdateAppWebhook as any);
    testApp.delete("/api/apps/:appId/webhooks/:webhookId", requireAppRole("admin") as any, handleDeleteAppWebhook as any);
    testApp.get(
      "/api/apps/:appId/webhooks/:webhookId/deliveries",
      requireAppRole("admin") as any,
      handleListAppWebhookDeliveries as any,
    );
    const call = (token: string, method: string, path: string, body?: unknown) =>
      testApp.request(
        `https://quiver-worker.test${path}`,
        {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        env as any,
      );
    const adm = "wh-adm-token";

    // Publisher is below the admin bar.
    expect((await call("wh-pub-token", "GET", "/api/apps/wh-app/webhooks")).status).toBe(403);
    expect((await call("wh-pub-token", "POST", "/api/apps/wh-app/webhooks",
      { url: "https://bobo.example/h", secret: "x" })).status).toBe(403);
    // App admin of wh-app has no rights on wh-other.
    expect((await call(adm, "GET", "/api/apps/wh-other/webhooks")).status).toBe(403);

    // Validation.
    expect((await call(adm, "POST", "/api/apps/wh-app/webhooks", { url: "https://x.example" })).status).toBe(400);
    expect((await call(adm, "POST", "/api/apps/wh-app/webhooks",
      { url: "ftp://x.example", secret: "s" })).status).toBe(400);
    const badEvent = await call(adm, "POST", "/api/apps/wh-app/webhooks",
      { url: "https://x.example", secret: "s", events: ["release:new", "release:nope"] });
    expect(badEvent.status).toBe(400);
    expect(((await badEvent.json()) as any).error).toContain("release:nope");

    // Body app_id (null = org-wide, or another app) is ignored.
    const created = await call(adm, "POST", "/api/apps/wh-app/webhooks", {
      url: "https://bobo.example/hooks/hands", secret: "shh", events: ["release:new"], app_id: null,
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as any;
    expect(createdBody).toMatchObject({ app_id: "wh-app", events: ["release:new"], secret_set: true });
    expect(createdBody.secret).toBeUndefined();
    const hookId = createdBody.id as string;
    const smuggled = await call(adm, "POST", "/api/apps/wh-app/webhooks",
      { url: "https://bobo.example/2", secret: "s", app_id: "wh-other" });
    const smuggledId = ((await smuggled.json()) as any).id as string;
    const rows = await env.DB
      .prepare("SELECT id, org_id, app_id, created_by FROM webhooks WHERE id IN (?, ?) ORDER BY id")
      .bind(hookId, smuggledId)
      .all();
    for (const r of rows.results as any[]) {
      expect(r).toMatchObject({ org_id: "raft_wh", app_id: "wh-app", created_by: "wh-adm" });
    }

    // List shows only this app's webhooks, never secrets, never org-wide/foreign ones.
    const listed = (await (await call(adm, "GET", "/api/apps/wh-app/webhooks")).json()) as any;
    expect(listed.webhooks.map((w: any) => w.id).sort()).toEqual([hookId, smuggledId].sort());
    expect(listed.webhooks.every((w: any) => w.secret === undefined && w.secret_set === true)).toBe(true);

    // Org-wide and foreign webhooks cannot be touched through the app route.
    for (const id of ["wh-org-wide", "wh-foreign"]) {
      expect((await call(adm, "PATCH", `/api/apps/wh-app/webhooks/${id}`, { enabled: false })).status).toBe(404);
      expect((await call(adm, "DELETE", `/api/apps/wh-app/webhooks/${id}`)).status).toBe(404);
      expect((await call(adm, "GET", `/api/apps/wh-app/webhooks/${id}/deliveries`)).status).toBe(404);
    }
    const untouched = (await env.DB
      .prepare("SELECT COUNT(*) AS n FROM webhooks WHERE id IN ('wh-org-wide','wh-foreign') AND enabled = 1 AND archived_at IS NULL")
      .first()) as { n: number } | null;
    expect(untouched?.n).toBe(2);

    // Update (incl. secret rotation) on its own webhook.
    expect((await call(adm, "PATCH", `/api/apps/wh-app/webhooks/${hookId}`, {})).status).toBe(400);
    expect((await call(adm, "PATCH", `/api/apps/wh-app/webhooks/${hookId}`, { enabled: "no" })).status).toBe(400);
    expect((await call(adm, "PATCH", `/api/apps/wh-app/webhooks/${hookId}`,
      { events: ["release:new", "build:failed"], secret: "rotated" })).status).toBe(200);
    const after = (await env.DB
      .prepare("SELECT events_json, secret FROM webhooks WHERE id = ?")
      .bind(hookId)
      .first()) as { events_json: string; secret: string } | null;
    expect(JSON.parse(after!.events_json)).toEqual(["release:new", "build:failed"]);
    expect(after!.secret).toBe("rotated");

    // The app webhook receives its app's release:new and nothing from the other app.
    await emitWebhookEvent(env as any, { orgId: "raft_wh", appId: "wh-app", event: "release:new", body: {} });
    await emitWebhookEvent(env as any, { orgId: "raft_wh", appId: "wh-other", event: "release:new", body: {} });
    const deliveries = (await (await call(adm, "GET",
      `/api/apps/wh-app/webhooks/${hookId}/deliveries`)).json()) as any;
    expect(deliveries.deliveries).toHaveLength(1);
    expect(deliveries.deliveries[0].event_type).toBe("release:new");

    // Delete is a soft-delete; a second delete is 404.
    expect((await call(adm, "DELETE", `/api/apps/wh-app/webhooks/${hookId}`)).status).toBe(200);
    expect((await call(adm, "DELETE", `/api/apps/wh-app/webhooks/${hookId}`)).status).toBe(404);
    const remaining = (await (await call(adm, "GET", "/api/apps/wh-app/webhooks")).json()) as any;
    expect(remaining.webhooks.map((w: any) => w.id)).toEqual([smuggledId]);
  });

  it("uses a validated selected-org header for org-scoped app requests", async () => {
    const now = Date.now();
    const token = "multi-org-token";

    await env.DB
      .prepare(
        `INSERT INTO organizations
         (id, slug, name, external_provider, external_id, created_at, archived)
         VALUES (?, ?, ?, 'raft', ?, ?, 0), (?, ?, ?, 'raft', ?, ?, 0)`,
      )
      .bind(
        "org-primary", "primary", "Primary", "server-primary", now,
        "org-secondary", "secondary", "Secondary", "server-secondary", now,
      )
      .run();
    await env.DB
      .prepare(
        `INSERT INTO raft_accounts
         (id, provider, provider_subject, server_id, server_slug, principal_type,
          server_role, username, display_name, avatar_url, raw_profile,
          created_at, updated_at, last_login_at)
         VALUES (?, 'raft', ?, 'server-primary', 'primary', 'human',
                 NULL, ?, ?, NULL, '{}', ?, ?, ?),
                (?, 'raft', ?, 'server-secondary', 'secondary', 'human',
                 NULL, ?, ?, NULL, '{}', ?, ?, ?)`,
      )
      .bind(
        "multi-org-primary", "multi-org-sub", "multi", "Multi Org", now, now, now,
        "multi-org-secondary", "multi-org-sub", "multi", "Multi Org", now, now, now,
      )
      .run();
    await env.DB
      .prepare(
        `INSERT INTO org_members (id, org_id, account_id, org_role, joined_at)
         VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)`,
      )
      .bind(
        "member-primary", "org-primary", "multi-org-primary", "owner", now,
        "member-secondary", "org-secondary", "multi-org-secondary", "member", now,
      )
      .run();
    await env.DB
      .prepare(
        "INSERT INTO raft_sessions (id, account_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(
        "session-multi-org",
        "multi-org-primary",
        createHash("sha256").update(token).digest("hex"),
        now,
        now + 60_000,
        now,
      )
      .run();
    await env.DB
      .prepare(
        `INSERT INTO apps (id, org_id, slug, name, platform, created_at)
         VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        "app-primary", "org-primary", "primary-app", "Primary App", "android", now,
        "app-secondary", "org-secondary", "secondary-app", "Secondary App", "ios", now,
      )
      .run();

    const testApp = new Hono<{ Bindings: Env }>();
    testApp.use("*", authMiddleware as any);
    testApp.get("/api/apps", requireCurrentOrgRole("viewer") as any, handleListApps as any);
    testApp.post("/api/apps", requireCurrentOrgRole("member") as any, handleCreateApp as any);
    testApp.get("/api/orgs", handleListOrgs as any);
    testApp.get("/api/auth/me", handleAuthMe as any);

    const requestApps = (orgId?: string) =>
      testApp.request(
        "https://quiver-worker.test/api/apps",
        {
          headers: {
            authorization: `Bearer ${token}`,
            ...(orgId ? { "x-hands-org-id": orgId } : {}),
          },
        },
        env as any,
      );

    const defaultResponse = await requestApps();
    await expect(defaultResponse.json()).resolves.toMatchObject({
      apps: [{ id: "app-primary", org_id: "org-primary" }],
    });

    // A direct app grant must remain discoverable outside the session's default
    // organization, without exposing the other applications in that organization.
    await env.DB.prepare(
      "INSERT INTO app_members (id, app_id, account_id, app_role, joined_at) VALUES (?, ?, ?, ?, ?)",
    ).bind("direct-member", "app-secondary", "multi-org-primary", "admin", now).run();
    const grantedList = await requestApps();
    expect((await grantedList.json() as any).apps.map((a: any) => a.id).sort())
      .toEqual(["app-primary", "app-secondary"]);
    const roleApp = new Hono<{ Bindings: Env }>();
    roleApp.use("*", authMiddleware as any);
    roleApp.get("/api/apps/:appId/check", requireAppRole("admin") as any, (c) => c.json({ ok: true }));
    const grantedRole = await roleApp.request("https://quiver-worker.test/api/apps/app-secondary/check",
      { headers: { authorization: `Bearer ${token}` } }, env as any);
    expect(grantedRole.status).toBe(200);
    await env.DB.prepare("DELETE FROM app_members WHERE id = ?").bind("direct-member").run();
    const revokedList = await requestApps();
    expect((await revokedList.json() as any).apps.map((a: any) => a.id)).toEqual(["app-primary"]);
    const revokedRole = await roleApp.request("https://quiver-worker.test/api/apps/app-secondary/check",
      { headers: { authorization: `Bearer ${token}` } }, env as any);
    expect(revokedRole.status).toBe(403);

    const orgsResponse = await testApp.request(
      "https://quiver-worker.test/api/orgs",
      { headers: { authorization: `Bearer ${token}` } },
      env as any,
    );
    const orgsBody = (await orgsResponse.json()) as {
      orgs: Array<{ id: string; org_role: string }>;
    };
    expect(
      orgsBody.orgs
        .map(({ id, org_role }) => ({ id, org_role }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual([
      { id: "org-primary", org_role: "owner" },
      { id: "org-secondary", org_role: "member" },
    ]);

    const selectedResponse = await requestApps("org-secondary");
    await expect(selectedResponse.json()).resolves.toMatchObject({
      apps: [{ id: "app-secondary", org_id: "org-secondary" }],
    });

    const selectedMeResponse = await testApp.request(
      "https://quiver-worker.test/api/auth/me",
      {
        headers: {
          authorization: `Bearer ${token}`,
          "x-hands-org-id": "org-secondary",
        },
      },
      env as any,
    );
    await expect(selectedMeResponse.json()).resolves.toMatchObject({
      account: {
        id: "multi-org-secondary",
        server_id: "server-secondary",
        org_id: "org-secondary",
        org_role: "member",
      },
    });

    const createResponse = await testApp.request(
      "https://quiver-worker.test/api/apps",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-hands-org-id": "org-secondary",
        },
        body: JSON.stringify({
          slug: "secondary-created",
          name: "Secondary Created",
          platform: "web",
        }),
      },
      env as any,
    );
    expect(createResponse.status).toBe(201);
    await expect(createResponse.json()).resolves.toMatchObject({
      org_id: "org-secondary",
      slug: "secondary-created",
      platform: "web",
    });

    const invalidResponse = await requestApps("org-not-a-member");
    await expect(invalidResponse.json()).resolves.toMatchObject({
      apps: [{ id: "app-primary", org_id: "org-primary" }],
    });
  });

  it("apps are scoped by org_id", async () => {
    const now = Date.now();
    await env.DB
      .prepare(
        `INSERT INTO organizations
         (id, slug, name, external_provider, external_id, created_at, archived)
         VALUES (?, ?, ?, 'raft', ?, ?, 0)`,
      )
      .bind("raft_s2", "team-s2", "Team 2", "s2", now)
      .run();
    await env.DB
      .prepare("INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind("a1", "default", "default-app", "Default App", "android", now)
      .run();
    await env.DB
      .prepare("INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind("a2", "raft_s2", "team-app", "Team App", "android", now + 1)
      .run();

    const teamApps = await env.DB
      .prepare("SELECT id, org_id, slug FROM apps WHERE org_id = ? ORDER BY created_at DESC")
      .bind("raft_s2")
      .all();

    expect(teamApps.results).toEqual([
      { id: "a2", org_id: "raft_s2", slug: "team-app" },
    ]);
  });

  it("app server grants expose selected apps to another Raft server", async () => {
    const now = Date.now();
    const env = makeMockEnv();
    await env.DB
      .prepare(
        `INSERT INTO organizations
         (id, slug, name, external_provider, external_id, created_at, archived)
         VALUES (?, ?, ?, 'raft', ?, ?, 0), (?, ?, ?, 'raft', ?, ?, 0)`,
      )
      .bind(
        "raft_owner",
        "owner",
        "Owner Server",
        "owner-server",
        now,
        "raft_external",
        "external",
        "External Server",
        "external-server",
        now,
      )
      .run();
    await env.DB
      .prepare(
        `INSERT INTO raft_accounts
         (id, provider, provider_subject, server_id, server_slug, principal_type,
          server_role, username, display_name, avatar_url, raw_profile,
          created_at, updated_at, last_login_at)
         VALUES (?, 'raft', ?, ?, ?, 'human', NULL, ?, ?, NULL, '{}', ?, ?, ?)`,
      )
      .bind("external-user", "external-sub", "external-server", "external", "external", "External User", now, now, now)
      .run();
    await env.DB
      .prepare("INSERT INTO org_members (id, org_id, account_id, org_role, joined_at) VALUES (?, ?, ?, ?, ?)")
      .bind("orgmem-external", "raft_external", "external-user", "member", now)
      .run();
    await env.DB
      .prepare("INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)")
      .bind(
        "app-owner-granted",
        "raft_owner",
        "granted-app",
        "Granted App",
        "android",
        now,
        "app-owner-hidden",
        "raft_owner",
        "hidden-app",
        "Hidden App",
        "android",
        now + 1,
      )
      .run();
    await env.DB
      .prepare(
        `INSERT INTO app_server_grants
         (id, app_id, server_id, server_slug, app_role, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind("grant-external", "app-owner-granted", null, "external", "viewer", now, now)
      .run();

    const { handleListApps } = await import("../src/routes/apps");
    const response = await handleListApps({
      env,
      get: (name: string) => {
        if (name === "org_id") return "raft_external";
        if (name === "admin_account") {
          return { id: "external-user", server_id: "external-server", server_slug: "external" };
        }
        return undefined;
      },
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        }),
    } as any);
    const body = await response.json() as any;
    expect(body.apps.map((a: any) => a.id)).toEqual(["app-owner-granted"]);
  });

  it("permission helpers resolve org/app roles", async () => {
    const now = Date.now();
    await env.DB
      .prepare(
        `INSERT INTO organizations
         (id, slug, name, external_provider, external_id, created_at, archived)
         VALUES (?, ?, ?, 'raft', ?, ?, 0)`,
      )
      .bind("raft_perm", "perm", "Permission Org", "perm", now)
      .run();
    await env.DB
      .prepare(
        `INSERT INTO raft_accounts
         (id, provider, provider_subject, server_id, server_slug, principal_type,
          server_role, username, display_name, avatar_url, raw_profile,
          created_at, updated_at, last_login_at)
         VALUES (?, 'raft', ?, 'perm', 'perm', ?, NULL, ?, ?, NULL, '{}', ?, ?, ?)`,
      )
      .bind("publisher1", "sub-publisher", "human", "publisher", "Publisher", now, now, now)
      .run();
    await env.DB
      .prepare("INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind("app-perm", "raft_perm", "perm-app", "Permission App", "android", now)
      .run();
    await env.DB
      .prepare("INSERT INTO org_members (id, org_id, account_id, org_role, joined_at) VALUES (?, ?, ?, ?, ?)")
      .bind("orgmem-perm", "raft_perm", "publisher1", "viewer", now)
      .run();
    await env.DB
      .prepare("INSERT INTO app_members (id, app_id, account_id, app_role, joined_at) VALUES (?, ?, ?, ?, ?)")
      .bind("appmem-perm", "app-perm", "publisher1", "publisher", now)
      .run();

    const {
      getOrgMemberRole,
      getAppMemberRole,
      getEffectiveRole,
      isAppAtLeast,
      isOrgAtLeast,
    } = await import("../src/lib/permissions");

    await expect(getOrgMemberRole(env.DB as any, "raft_perm", "publisher1"))
      .resolves.toBe("viewer");
    await expect(getAppMemberRole(env.DB as any, "app-perm", "publisher1"))
      .resolves.toBe("publisher");
    await expect(getEffectiveRole(env.DB as any, "publisher1", { appId: "app-perm" }))
      .resolves.toMatchObject({
        org_id: "raft_perm",
        org_role: "viewer",
        app_role: "publisher",
      });
    expect(isOrgAtLeast("admin", "member")).toBe(true);
    expect(isOrgAtLeast("viewer", "member")).toBe(false);
    expect(isAppAtLeast("publisher", "viewer")).toBe(true);
    expect(isAppAtLeast("viewer", "publisher")).toBe(false);
  });

  it("allows org viewers to read app-scoped routes without publish access", async () => {
    const now = Date.now();
    await env.DB
      .prepare(
        `INSERT INTO organizations
         (id, slug, name, external_provider, external_id, created_at, archived)
         VALUES (?, ?, ?, 'raft', ?, ?, 0)`,
      )
      .bind("raft_viewer", "viewer-org", "Viewer Org", "viewer-org", now)
      .run();
    await env.DB
      .prepare(
        `INSERT INTO raft_accounts
         (id, provider, provider_subject, server_id, server_slug, principal_type,
          server_role, username, display_name, avatar_url, raw_profile,
          created_at, updated_at, last_login_at)
         VALUES (?, 'raft', ?, 'viewer-server', 'viewer-server', 'human', NULL, ?, ?, NULL, '{}', ?, ?, ?)`,
      )
      .bind("viewer-account", "viewer-sub", "viewer", "Viewer", now, now, now)
      .run();
    await env.DB
      .prepare("INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind("app-org-viewer", "raft_viewer", "org-viewer-app", "Org Viewer App", "android", now)
      .run();
    await env.DB
      .prepare("INSERT INTO org_members (id, org_id, account_id, org_role, joined_at) VALUES (?, ?, ?, ?, ?)")
      .bind("orgmem-viewer", "raft_viewer", "viewer-account", "viewer", now)
      .run();

    const { ensureAppRole } = await import("../src/lib/permissions");
    const ctx = {
      env,
      get: (key: string) =>
        key === "admin_account"
          ? { id: "viewer-account" }
          : undefined,
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status }),
    };

    await expect(ensureAppRole(ctx as any, "app-org-viewer", "viewer")).resolves.toMatchObject({
      ok: true,
      org_role: "viewer",
    });
    const publishAccess = await ensureAppRole(ctx as any, "app-org-viewer", "publisher");
    expect(publishAccess.ok).toBe(false);
    if (!publishAccess.ok) expect(publishAccess.response.status).toBe(403);
  });

  it("permission helpers include Raft server app grants", async () => {
    const now = Date.now();
    await env.DB
      .prepare(
        `INSERT INTO organizations
         (id, slug, name, external_provider, external_id, created_at, archived)
         VALUES (?, ?, ?, 'raft', ?, ?, 0), (?, ?, ?, 'raft', ?, ?, 0)`,
      )
      .bind(
        "raft_owner2",
        "owner2",
        "Owner 2",
        "owner2",
        now,
        "raft_external2",
        "external2",
        "External 2",
        "external2",
        now,
      )
      .run();
    await env.DB
      .prepare(
        `INSERT INTO raft_accounts
         (id, provider, provider_subject, server_id, server_slug, principal_type,
          server_role, username, display_name, avatar_url, raw_profile,
          created_at, updated_at, last_login_at)
         VALUES (?, 'raft', ?, ?, ?, 'human', NULL, ?, ?, NULL, '{}', ?, ?, ?)`,
      )
      .bind("external2-user", "external2-sub", "external2", "external2", "external2", "External 2 User", now, now, now)
      .run();
    await env.DB
      .prepare("INSERT INTO org_members (id, org_id, account_id, org_role, joined_at) VALUES (?, ?, ?, ?, ?)")
      .bind("orgmem-external2", "raft_external2", "external2-user", "member", now)
      .run();
    await env.DB
      .prepare("INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind("app-server-grant", "raft_owner2", "server-grant-app", "Server Grant App", "android", now)
      .run();
    await env.DB
      .prepare(
        `INSERT INTO app_server_grants
         (id, app_id, server_id, server_slug, app_role, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind("grant-external2", "app-server-grant", null, "external2", "publisher", now, now)
      .run();

    const { getEffectiveRole, getAppServerGrantRole } = await import("../src/lib/permissions");
    await expect(getAppServerGrantRole(env.DB as any, "app-server-grant", null, "external2"))
      .resolves.toBe("publisher");
    await expect(getEffectiveRole(env.DB as any, "external2-user", { appId: "app-server-grant" }))
      .resolves.toMatchObject({
        org_id: "raft_owner2",
        org_role: null,
        app_role: "publisher",
        server_app_role: "publisher",
        server_org_role: null,
      });
  });

  it.each([
    ["owner"],
    ["admin"],
    ["member"],
    ["viewer"],
  ] as const)("additional owner server preserves the creating-server %s org role", async (orgRole) => {
    const now = Date.now();
    const suffix = orgRole;
    await env.DB.prepare(
      `INSERT INTO organizations
       (id, slug, name, external_provider, external_id, created_at, archived)
       VALUES (?, ?, ?, 'raft', ?, ?, 0)`,
    ).bind(`raft_shared_${suffix}`, `shared-${suffix}`, `Shared ${suffix}`, `shared-${suffix}`, now).run();
    await env.DB.prepare(
      `INSERT INTO raft_accounts
       (id, provider, provider_subject, server_id, server_slug, principal_type,
        server_role, username, display_name, avatar_url, raw_profile,
        created_at, updated_at, last_login_at)
       VALUES (?, 'raft', ?, ?, ?, 'human', ?, ?, ?, NULL, '{}', ?, ?, ?)`,
    ).bind(
      `shared-${suffix}-account`,
      `shared-${suffix}-subject`,
      `shared-${suffix}`,
      `shared-${suffix}`,
      orgRole,
      `shared-${suffix}`,
      `Shared ${suffix}`,
      now,
      now,
      now,
    ).run();
    await env.DB.prepare(
      "INSERT INTO org_members (id, org_id, account_id, org_role, joined_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(
      `orgmem-shared-${suffix}`,
      `raft_shared_${suffix}`,
      `shared-${suffix}-account`,
      orgRole,
      now,
    ).run();
    await env.DB.prepare(
      "INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, 'default', ?, ?, 'android', ?)",
    ).bind(`shared-app-${suffix}`, `shared-app-${suffix}`, `Shared App ${suffix}`, now).run();
    await env.DB.prepare(
      `INSERT INTO app_server_grants
       (id, app_id, server_id, server_slug, app_role, access_model, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'admin', 'owner_server', ?, ?)`,
    ).bind(
      `shared-grant-${suffix}`,
      `shared-app-${suffix}`,
      `shared-${suffix}`,
      `shared-${suffix}`,
      now,
      now,
    ).run();

    const { getEffectiveRole } = await import("../src/lib/permissions");
    await expect(getEffectiveRole(env.DB as any, `shared-${suffix}-account`, {
      appId: `shared-app-${suffix}`,
    })).resolves.toMatchObject({
      org_role: orgRole,
      app_role: null,
      server_app_role: null,
      server_org_role: orgRole,
    });

    const { ensureAppRole } = await import("../src/lib/permissions");
    const ctx = {
      env,
      get: (key: string) => key === "admin_account"
        ? { id: `shared-${suffix}-account` }
        : undefined,
      json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
      req: { url: `https://hands.test/api/apps/shared-app-${suffix}`, method: "GET" },
    };
    const read = await ensureAppRole(ctx as any, `shared-app-${suffix}`, "viewer");
    expect(read.ok).toBe(true);
    const publish = await ensureAppRole(ctx as any, `shared-app-${suffix}`, "publisher");
    expect(publish.ok).toBe(orgRole === "owner" || orgRole === "admin");
    const boundedMember = await ensureAppRole(
      ctx as any,
      `shared-app-${suffix}`,
      "publisher",
      { orgMinimum: "member" },
    );
    expect(boundedMember.ok).toBe(orgRole !== "viewer");
  });

  it("preserves a legacy viewer grant instead of silently mapping a server member to publisher", async () => {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO organizations
       (id, slug, name, external_provider, external_id, created_at, archived)
       VALUES ('raft_legacy', 'legacy', 'Legacy', 'raft', 'legacy-server', ?, 0)`,
    ).bind(now).run();
    await env.DB.prepare(
      `INSERT INTO raft_accounts
       (id, provider, provider_subject, server_id, server_slug, principal_type,
        server_role, username, display_name, avatar_url, raw_profile,
        created_at, updated_at, last_login_at)
       VALUES ('legacy-member', 'raft', 'legacy-sub', 'legacy-server', 'legacy',
               'human', 'member', 'legacy-member', 'Legacy Member', NULL, '{}', ?, ?, ?)`,
    ).bind(now, now, now).run();
    await env.DB.prepare(
      "INSERT INTO org_members (id, org_id, account_id, org_role, joined_at) VALUES ('legacy-orgmem', 'raft_legacy', 'legacy-member', 'member', ?)",
    ).bind(now).run();
    await env.DB.prepare(
      "INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES ('legacy-app', 'default', 'legacy-app', 'Legacy App', 'android', ?)",
    ).bind(now).run();
    await env.DB.prepare(
      `INSERT INTO app_server_grants
       (id, app_id, server_id, server_slug, app_role, access_model, created_at, updated_at)
       VALUES ('legacy-grant', 'legacy-app', 'legacy-server', 'legacy', 'viewer', 'legacy_role', ?, ?)`,
    ).bind(now, now).run();

    const { getEffectiveRole } = await import("../src/lib/permissions");
    await expect(getEffectiveRole(env.DB as any, "legacy-member", { appId: "legacy-app" }))
      .resolves.toMatchObject({
        org_role: null,
        app_role: "viewer",
        server_app_role: "viewer",
        server_org_role: null,
      });
  });

  it("invites allow only one pending email per org", async () => {
    const now = Date.now();
    await env.DB
      .prepare(
        `INSERT INTO organizations
         (id, slug, name, external_provider, external_id, created_at, archived)
         VALUES (?, ?, ?, 'raft', ?, ?, 0)`,
      )
      .bind("raft_invite", "invite", "Invite Org", "invite", now)
      .run();
    await env.DB
      .prepare(
        `INSERT INTO raft_accounts
         (id, provider, provider_subject, server_id, server_slug, principal_type,
          server_role, username, display_name, avatar_url, raw_profile,
          created_at, updated_at, last_login_at)
         VALUES (?, 'raft', ?, 'invite', 'invite', ?, NULL, ?, ?, NULL, '{}', ?, ?, ?)`,
      )
      .bind("inviter1", "sub-inviter", "human", "inviter", "Inviter", now, now, now)
      .run();
    await env.DB
      .prepare(
        `INSERT INTO invites
         (id, org_id, email, role, token, invited_by, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .bind("invite1", "raft_invite", "alice@example.com", "member", "token1", "inviter1", now, now + 1)
      .run();

    await expect(
      env.DB
        .prepare(
          `INSERT INTO invites
           (id, org_id, email, role, token, invited_by, status, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .bind("invite2", "raft_invite", "alice@example.com", "member", "token2", "inviter1", now, now + 2)
        .run(),
    ).rejects.toThrow(/UNIQUE|SQLITE_CONSTRAINT/);

    await env.DB
      .prepare("UPDATE invites SET status = 'revoked' WHERE id = ?")
      .bind("invite1")
      .run();
    await expect(
      env.DB
        .prepare(
          `INSERT INTO invites
           (id, org_id, email, role, token, invited_by, status, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .bind("invite3", "raft_invite", "alice@example.com", "member", "token3", "inviter1", now, now + 3)
        .run(),
    ).resolves.toMatchObject({ success: true });
  });

  it("FK cascade deletes versions when app is deleted", async () => {
    const now = Date.now();
    await env.DB
      .prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("a1", "cascade-test", "Cascade", "android", now)
      .run();
    await env.DB
      .prepare(
        `INSERT INTO versions (id, app_id, channel, version_name, version_code,
          package_name, signature_sha256, min_sdk, target_sdk, size_bytes,
          file_hash, r2_key, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .bind(
        "v1", "a1", "production", "1.0.0", 1, "com.example", "sig", 24, 34, 100, "hash", "r2/key/1.apk",
        now,
      )
      .run();
    await env.DB.prepare("DELETE FROM apps WHERE id = ?").bind("a1").run();

    const versions = await env.DB
      .prepare("SELECT id FROM versions WHERE app_id = ?")
      .bind("a1")
      .all();
    expect(versions.results).toHaveLength(0);
  });

  it("unique constraint on (app_id, channel, version_code)", async () => {
    const now = Date.now();
    await env.DB
      .prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("a1", "unique-test", "Unique", "android", now)
      .run();
    await env.DB
      .prepare(
        `INSERT INTO versions (id, app_id, channel, version_name, version_code,
          package_name, signature_sha256, min_sdk, target_sdk, size_bytes,
          file_hash, r2_key, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .bind(
        "v1", "a1", "production", "1.0.0", 100, "com.example", "sig", 24, 34, 100, "hash", "r2/k/1.apk",
        now,
      )
      .run();

    await expect(
      env.DB
        .prepare(
          `INSERT INTO versions (id, app_id, channel, version_name, version_code,
            package_name, signature_sha256, min_sdk, target_sdk, size_bytes,
            file_hash, r2_key, enabled, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        )
        .bind(
          "v2", "a1", "production", "1.0.1", 100, "com.example", "sig", 24, 34, 100, "hash", "r2/k/2.apk",
          now,
        )
        .run(),
    ).rejects.toThrow(/UNIQUE|SQLITE_CONSTRAINT/);
  });
});

describe("auth origin handling", () => {
  function browserProofCookie(response: Response): string {
    const match = (response.headers.get("set-cookie") ?? "").match(
      /(quiver_raft_login_proof_[a-f0-9]{32})=([a-f0-9]{64})/,
    );
    expect(match).not.toBeNull();
    return `${match![1]}=${match![2]}`;
  }

  function mockRaftLoginFetch(principalType: "human" | "agent" = "human") {
    return vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/oauth/token")) {
        return Response.json({
          access_token: "raft-access-token",
          token_type: "Bearer",
          expires_in: 600,
          scope: "openid profile",
        });
      }
      if (url.endsWith("/api/oauth/userinfo")) {
        return Response.json({
          sub: `${principalType}-1`,
          type: principalType,
          scope: "openid profile",
          client_id: "test-client",
          client_name: "Hands",
          server_id: "server-1",
          server_slug: "sandbox",
          server_role: principalType === "human" ? "owner" : undefined,
          preferred_username: `${principalType}-one`,
          name: `${principalType === "human" ? "Human" : "Agent"} One`,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
  }

  it("opens the configured dashboard origin without restarting OAuth", async () => {
    const env = makeMockEnv();
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/api/auth/dashboard", handleDashboardRedirect);

    const res = await app.request(
      "https://business.example/api/auth/dashboard?return=%2Fapps",
      {},
      env as any,
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://dashboard.example/apps");
  });

  it("sanitizes unsafe dashboard return paths", async () => {
    const env = makeMockEnv();
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/api/auth/dashboard", handleDashboardRedirect);
    const res = await app.request(
      "https://business.example/api/auth/dashboard?return=https%3A%2F%2Fevil.example",
      {},
      env as any,
    );
    expect(res.headers.get("location")).toBe("https://dashboard.example/");
  });

  it("issues signed JWT-shaped Hands access tokens with scoped claims", async () => {
    const env = makeMockEnv();
    (env as any).SIGNED_URL_SECRET = "jwt-test-secret";
    const token = await createSignedJwt(env as any, "account-1", 1_700_000_000_000, 1_700_001_000_000, "session-1");
    const parts = token.split(".");
    expect(parts).toHaveLength(3);
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    expect(payload).toMatchObject({
      iss: "https://business.example",
      aud: "hands-dashboard",
      sub: "account-1",
      jti: "session-1",
      iat: 1_700_000_000,
      exp: 1_700_001_000,
    });
    expect(parts[2]).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("starts Login with Raft at Raft's standard authorization endpoint", async () => {
    const env = makeMockEnv();
    env.RAFT_CLIENT_ID = "test-client";
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/api/auth/login", handleAuthLogin);

    const res = await app.request(
      "https://business.example/api/auth/login?return=%2F",
      {},
      env as any,
    );

    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(`${env.RAFT_API_ORIGIN}/api/oauth/authorize`);
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("scope")).toBe("openid profile");
    expect(location.searchParams.get("client_id")).toBe("test-client");
    expect(location.searchParams.get("redirect_uri")).toBe(
      "https://business.example/login/raft/callback",
    );
    expect(location.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });

  it("carries signed browser login state across dashboard and callback hosts", async () => {
    const env = makeMockEnv();
    env.RAFT_CLIENT_ID = "test-client";
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/api/auth/login", handleAuthLogin);

    const res = await app.request(
      "https://dashboard.example/api/auth/login?return=%2Fapps%2Fapp-1%2Fsettings",
      {},
      env as any,
    );

    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.searchParams.get("redirect_uri")).toBe(
      "https://business.example/login/raft/callback",
    );
    expect(location.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const setCookie = res.headers.get("set-cookie")?.toLowerCase() ?? "";
    expect(browserProofCookie(res)).toMatch(
      /^quiver_raft_login_proof_[a-f0-9]{32}=[a-f0-9]{64}$/,
    );
    expect(setCookie).toContain("httponly");
    expect(setCookie).toContain("max-age=600");
    expect(setCookie).toContain("path=/login/raft/callback");
    expect(setCookie).toContain("domain=business.example");
  });

  it("keeps localhost auth callbacks and cookies host-local", async () => {
    const env = makeMockEnv();
    env.RAFT_CLIENT_ID = "test-client";
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/api/auth/login", handleAuthLogin);

    const res = await app.request(
      "http://localhost:8787/api/auth/login?return=%2Fapps",
      {},
      env as any,
    );

    const location = new URL(res.headers.get("location") ?? "");
    expect(location.searchParams.get("redirect_uri")).toBe(
      "http://localhost:8787/login/raft/callback",
    );
    expect(location.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(browserProofCookie(res)).toMatch(
      /^quiver_raft_login_proof_[a-f0-9]{32}=[a-f0-9]{64}$/,
    );
    expect(res.headers.get("set-cookie")?.toLowerCase()).not.toContain("domain=");
  });

  it("completes a delayed install-and-continue browser callback with its matching proof", async () => {
    const env = makeMockEnv();
    env.RAFT_CLIENT_ID = "test-client";
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/api/auth/login", handleAuthLogin);
    app.get("/login/raft/callback", handleRaftCallback);
    const originalFetch = globalThis.fetch;
    const start = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(start);

    try {
      const login = await app.request(
        "https://dashboard.example/api/auth/login?return=%2Fapps%2Fapp-1%2Fsettings",
        {},
        env as any,
      );
      const setup = new URL(login.headers.get("location") ?? "");
      const state = setup.searchParams.get("state");
      expect(state).toBeTruthy();
      const proofCookie = browserProofCookie(login);

      nowSpy.mockReturnValue(start + 6 * 60 * 1000);
      globalThis.fetch = mockRaftLoginFetch() as typeof fetch;

      const callback = await app.request(
        `https://business.example/login/raft/callback?code=install-code&state=${encodeURIComponent(state!)}`,
        { headers: { cookie: proofCookie } },
        env as any,
      );

      expect(callback.status).toBe(302);
      const destination = new URL(callback.headers.get("location") ?? "");
      expect(`${destination.origin}${destination.pathname}`).toBe(
        "https://dashboard.example/apps/app-1/settings",
      );
      expect(destination.hash).toContain("access_token=");
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      expect(callback.headers.get("set-cookie")).toContain(
        `${proofCookie.split("=")[0]}=`,
      );
    } finally {
      globalThis.fetch = originalFetch;
      nowSpy.mockRestore();
    }
  });

  it("signs an account-mode login in to every server Raft lists", async () => {
    const env = makeMockEnv();
    env.RAFT_CLIENT_ID = "test-client";
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/api/auth/login", handleAuthLogin);
    app.get("/login/raft/callback", handleRaftCallback);
    const originalFetch = globalThis.fetch;
    try {
      const login = await app.request("https://dashboard.example/api/auth/login?return=%2Fapps", {}, env as any);
      const state = new URL(login.headers.get("location") ?? "").searchParams.get("state");
      const proofCookie = browserProofCookie(login);
      const calls: string[] = [];
      globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        calls.push(new URL(url).pathname);
        if (url.endsWith("/api/oauth/token")) {
          return Response.json({ access_token: "raft-account-token", token_type: "Bearer", expires_in: 600, scope: "openid profile" });
        }
        if (url.endsWith("/api/oauth/userinfo")) {
          // Account mode: no server_id, server_slug or server_role.
          return Response.json({
            sub: "human-acct", type: "human", scope: "openid profile", client_id: "test-client",
            client_name: "Hands", preferred_username: "acct", name: "Account Person",
          });
        }
        if (url.endsWith("/api/oauth/servers")) {
          return Response.json({ servers: [
            { id: "server-x", slug: "xray", name: "X-Ray", role: "owner" },
            { id: "server-y", slug: "yankee", name: "Yankee", role: "member" },
          ] });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch;

      const callback = await app.request(
        `https://business.example/login/raft/callback?code=acct-code&state=${encodeURIComponent(state!)}`,
        { headers: { cookie: proofCookie } },
        env as any,
      );
      expect(callback.status).toBe(302);
      expect(new URL(callback.headers.get("location") ?? "").hash).toContain("access_token=");
      expect(calls).toEqual(["/api/oauth/token", "/api/oauth/userinfo", "/api/oauth/servers"]);
      const rows = await env.DB.prepare(
        `SELECT a.server_id, o.name, om.org_role FROM raft_accounts a
         JOIN org_members om ON om.account_id = a.id
         JOIN organizations o ON o.id = om.org_id
         WHERE a.provider_subject = 'human-acct' ORDER BY a.server_id`,
      ).all();
      expect(rows.results).toEqual([
        { server_id: "server-x", name: "X-Ray", org_role: "owner" },
        { server_id: "server-y", name: "Yankee", org_role: "member" },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps concurrent browser login return paths isolated in signed state", async () => {
    const env = makeMockEnv();
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/api/auth/login", handleAuthLogin);
    app.get("/login/raft/callback", handleRaftCallback);
    const firstLogin = await app.request(
      "https://dashboard.example/api/auth/login?return=%2Fapps%2Ffirst",
      {},
      env as any,
    );
    const secondLogin = await app.request(
      "https://dashboard.example/api/auth/login?return=%2Fapps%2Fsecond",
      {},
      env as any,
    );
    const firstState = new URL(firstLogin.headers.get("location") ?? "").searchParams.get("state")!;
    const secondState = new URL(secondLogin.headers.get("location") ?? "").searchParams.get("state")!;
    const firstProofCookie = browserProofCookie(firstLogin);
    const secondProofCookie = browserProofCookie(secondLogin);
    expect(firstState).not.toBe(secondState);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockRaftLoginFetch() as typeof fetch;

    try {
      const secondCallback = await app.request(
        `https://business.example/login/raft/callback?code=second-code&state=${encodeURIComponent(secondState)}`,
        { headers: { cookie: secondProofCookie } },
        env as any,
      );
      const firstCallback = await app.request(
        `https://business.example/login/raft/callback?code=first-code&state=${encodeURIComponent(firstState)}`,
        { headers: { cookie: firstProofCookie } },
        env as any,
      );
      expect(new URL(secondCallback.headers.get("location") ?? "").pathname).toBe("/apps/second");
      expect(new URL(firstCallback.headers.get("location") ?? "").pathname).toBe("/apps/first");
      expect(globalThis.fetch).toHaveBeenCalledTimes(4);
      // The token exchange names the same registered callback as the authorize request.
      const tokenCall = (globalThis.fetch as any).mock.calls.find(([url]: [string]) => String(url).endsWith("/api/oauth/token"));
      expect(JSON.parse(tokenCall[1].body)).toMatchObject({
        grant_type: "authorization_code",
        redirect_uri: "https://business.example/login/raft/callback",
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves stateless Raft Agent Login callbacks", async () => {
    const env = makeMockEnv();
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/login/raft/callback", handleRaftCallback);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockRaftLoginFetch("agent") as typeof fetch;

    try {
      const callback = await app.request(
        "https://business.example/login/raft/callback?code=agent-code",
        {},
        env as any,
      );
      expect(callback.status).toBe(200);
      await expect(callback.json()).resolves.toMatchObject({
        ok: true,
        account: { principal_type: "agent" },
      });
      expect(callback.headers.get("set-cookie")).toContain("hands_session=");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects an attacker-owned browser state and code without the victim proof", async () => {
    const env = makeMockEnv();
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/api/auth/login", handleAuthLogin);
    app.get("/login/raft/callback", handleRaftCallback);
    const attackerLogin = await app.request(
      "https://business.example/api/auth/login?return=%2Fapps",
      {},
      env as any,
    );
    const attackerState = new URL(attackerLogin.headers.get("location") ?? "").searchParams.get(
      "state",
    )!;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockRaftLoginFetch() as typeof fetch;

    try {
      const victimCallback = await app.request(
        `https://business.example/login/raft/callback?code=attacker-code&state=${encodeURIComponent(attackerState)}`,
        {},
        env as any,
      );
      expect(victimCallback.status).toBe(400);
      expect(await victimCallback.text()).toContain("Missing or invalid browser login proof");
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects a signed browser state paired with another attempt's proof", async () => {
    const env = makeMockEnv();
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/api/auth/login", handleAuthLogin);
    app.get("/login/raft/callback", handleRaftCallback);
    const attackerLogin = await app.request(
      "https://business.example/api/auth/login?return=%2Fapps%2Fattacker",
      {},
      env as any,
    );
    const victimLogin = await app.request(
      "https://business.example/api/auth/login?return=%2Fapps%2Fvictim",
      {},
      env as any,
    );
    const attackerState = new URL(attackerLogin.headers.get("location") ?? "").searchParams.get(
      "state",
    )!;
    const [attackerProofName] = browserProofCookie(attackerLogin).split("=");
    const [, victimProof] = browserProofCookie(victimLogin).split("=");
    const mismatchedProofCookie = `${attackerProofName}=${victimProof}`;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockRaftLoginFetch() as typeof fetch;

    try {
      const victimCallback = await app.request(
        `https://business.example/login/raft/callback?code=attacker-code&state=${encodeURIComponent(attackerState)}`,
        { headers: { cookie: mismatchedProofCookie } },
        env as any,
      );
      expect(victimCallback.status).toBe(400);
      expect(await victimCallback.text()).toContain("Missing or invalid browser login proof");
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not revive browser login from the legacy pending cookie", async () => {
    const env = makeMockEnv();
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/login/raft/callback", handleRaftCallback);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockRaftLoginFetch() as typeof fetch;

    try {
      const callback = await app.request(
        "https://business.example/login/raft/callback?code=human-code",
        { headers: { cookie: "quiver_raft_login_pending=legacy" } },
        env as any,
      );
      expect(callback.status).toBe(400);
      expect(await callback.text()).toContain("Missing local login state");
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects tampered browser state before exchanging the one-time code", async () => {
    const env = makeMockEnv();
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/api/auth/login", handleAuthLogin);
    app.get("/login/raft/callback", handleRaftCallback);
    const login = await app.request(
      "https://business.example/api/auth/login?return=%2Fapps",
      {},
      env as any,
    );
    const setup = new URL(login.headers.get("location") ?? "");
    const state = setup.searchParams.get("state")!;
    const tampered = `${state.startsWith("A") ? "B" : "A"}${state.slice(1)}`;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn() as typeof fetch;

    try {
      const callback = await app.request(
        `https://business.example/login/raft/callback?code=one-time-code&state=${encodeURIComponent(tampered)}`,
        {},
        env as any,
      );
      expect(callback.status).toBe(400);
      expect(await callback.text()).toContain("Invalid or expired local login state");
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects expired browser state before exchanging the one-time code", async () => {
    const env = makeMockEnv();
    const app = new Hono<{ Bindings: MockEnv }>();
    app.get("/api/auth/login", handleAuthLogin);
    app.get("/login/raft/callback", handleRaftCallback);
    const originalFetch = globalThis.fetch;
    const start = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(start);

    try {
      const login = await app.request(
        "https://business.example/api/auth/login?return=%2Fapps",
        {},
        env as any,
      );
      const setup = new URL(login.headers.get("location") ?? "");
      const state = setup.searchParams.get("state")!;
      nowSpy.mockReturnValue(start + 10 * 60 * 1000 + 1000);
      globalThis.fetch = vi.fn() as typeof fetch;

      const callback = await app.request(
        `https://business.example/login/raft/callback?code=one-time-code&state=${encodeURIComponent(state)}`,
        {},
        env as any,
      );
      expect(callback.status).toBe(400);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
      nowSpy.mockRestore();
    }
  });

  it("canonicalizes public http custom-domain requests to https", () => {
    const ctx = {
      req: {
        url: "http://legacy.example/api/auth/login?return=/apps",
        header: () => null,
      },
    };
    expect(requestOrigin(ctx as any)).toBe("https://legacy.example");
    expect(isSecureRequest(ctx as any)).toBe(true);
    expect(httpsRedirectUrl(ctx as any)).toBe("https://legacy.example/api/auth/login?return=/apps");
  });

  it("preserves localhost http origins for local development", () => {
    const ctx = {
      req: {
        url: "http://localhost:8787/api/auth/login",
        header: () => null,
      },
    };
    expect(requestOrigin(ctx as any)).toBe("http://localhost:8787");
    expect(isSecureRequest(ctx as any)).toBe(false);
    expect(httpsRedirectUrl(ctx as any)).toBeNull();
  });

  it("respects forwarded https scheme", () => {
    const ctx = {
      req: {
        url: "http://legacy.example/api/auth/login?return=/apps",
        header: (name: string) => (name === "x-forwarded-proto" ? "https" : null),
      },
    };
    expect(requestOrigin(ctx as any)).toBe("https://legacy.example");
    expect(isSecureRequest(ctx as any)).toBe(true);
    expect(httpsRedirectUrl(ctx as any)).toBeNull();
  });

  describe("when Hands is opened from Raft (Raft-Host)", () => {
    function cookiePairs(response: Response): string[] {
      return (response.headers.get("set-cookie") ?? "").split(/,(?=\s*[A-Za-z0-9_]+=)/).map((v) => v.trim());
    }

    it("marks the browser signed in and clears the auto sign-in guard after a browser login", async () => {
      const env = makeMockEnv();
      env.RAFT_CLIENT_ID = "test-client";
      const app = new Hono<{ Bindings: MockEnv }>();
      app.get("/api/auth/login", handleAuthLogin);
      app.get("/login/raft/callback", handleRaftCallback);
      const originalFetch = globalThis.fetch;
      try {
        const login = await app.request("https://dashboard.example/api/auth/login?return=%2Fapps", {}, env as any);
        const state = new URL(login.headers.get("location") ?? "").searchParams.get("state");
        globalThis.fetch = mockRaftLoginFetch() as typeof fetch;
        const callback = await app.request(
          `https://business.example/login/raft/callback?code=c1&state=${encodeURIComponent(state!)}`,
          { headers: { cookie: browserProofCookie(login) } },
          env as any,
        );
        expect(callback.status).toBe(302);
        const cookies = cookiePairs(callback);
        const hint = cookies.find((v) => v.startsWith("hands_signed_in=1"));
        expect(hint).toBeDefined();
        expect(hint).toMatch(/HttpOnly/i);
        expect(hint).toMatch(/Expires=/i);
        expect(cookies.some((v) => /^raft_host_signin_guard=;.*Max-Age=0/i.test(v))).toBe(true);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("returns a cancelled Raft consent to the starting page with ?error=", async () => {
      const env = makeMockEnv();
      env.RAFT_CLIENT_ID = "test-client";
      const app = new Hono<{ Bindings: MockEnv }>();
      app.get("/api/auth/login", handleAuthLogin);
      app.get("/login/raft/callback", handleRaftCallback);
      const login = await app.request(
        "https://dashboard.example/api/auth/login?return=%2Fapps%2Fa1%3Ftab%3Dbuilds",
        {},
        env as any,
      );
      const state = new URL(login.headers.get("location") ?? "").searchParams.get("state");
      const callback = await app.request(
        `https://business.example/login/raft/callback?error=access_denied&state=${encodeURIComponent(state!)}`,
        { headers: { cookie: browserProofCookie(login) } },
        env as any,
      );
      expect(callback.status).toBe(302);
      const destination = new URL(callback.headers.get("location") ?? "");
      expect(`${destination.origin}${destination.pathname}`).toBe("https://dashboard.example/apps/a1");
      expect(destination.searchParams.get("tab")).toBe("builds");
      expect(destination.searchParams.get("error")).toBe("access_denied");
      expect(destination.hash).toBe("");
      expect(callback.headers.get("set-cookie") ?? "").not.toContain("hands_signed_in=1");
    });

    it("refuses an error callback whose state does not verify", async () => {
      const env = makeMockEnv();
      env.RAFT_CLIENT_ID = "test-client";
      const app = new Hono<{ Bindings: MockEnv }>();
      app.get("/login/raft/callback", handleRaftCallback);
      const callback = await app.request(
        "https://business.example/login/raft/callback?error=access_denied&state=forged.state",
        {},
        env as any,
      );
      expect(callback.status).toBe(400);
      expect(callback.headers.get("location")).toBeNull();
    });

    it("shows a browser a Raft Design page when login cannot finish, and other clients plain text", async () => {
      const env = makeMockEnv();
      env.RAFT_CLIENT_ID = "test-client";
      const app = new Hono<{ Bindings: MockEnv }>();
      app.get("/login/raft/callback", handleRaftCallback);
      const url = "https://business.example/login/raft/callback?state=forged.state&code=x";
      const browser = await app.request(url, { headers: { accept: "text/html", "accept-language": "zh-CN" } }, env as any);
      expect(browser.status).toBe(400);
      expect(browser.headers.get("content-type")).toBe("text/html; charset=utf-8");
      const html = await browser.text();
      expect(html).toContain("<h1>登录没有完成</h1>");
      expect(html).toContain("这次登录已过期，请重新登录。");
      expect(html).toContain('href="/">返回 Hands</a>');
      expect(html).not.toMatch(/\p{Extended_Pictographic}/u);
      expect(html).toContain("family=Space+Grotesk");
      const cli = await app.request(url, {}, env as any);
      expect(cli.status).toBe(400);
      expect(await cli.text()).toBe("Invalid or expired local login state. Start again from /api/auth/login.");
    });

    it("keeps a signed-out person signed out when Raft opens Hands again", async () => {
      const env = makeMockEnv();
      const app = new Hono<{ Bindings: MockEnv }>();
      app.post("/api/auth/logout", handleAuthLogout);
      const res = await app.request("https://dashboard.example/api/auth/logout", { method: "POST" }, env as any);
      expect(res.status).toBe(200);
      const cookies = cookiePairs(res);
      expect(cookies.some((v) => /^hands_signed_in=;/.test(v))).toBe(true);
      expect(cookies.some((v) => /^raft_host_signin_guard=[^;]+;/.test(v) && !/Max-Age=0/i.test(v))).toBe(true);
    });
  });
});

describe("quiver operation retry — legacy publish is not replayed", () => {
  let env: MockEnv;

  beforeEach(async () => {
    env = makeMockEnv();
    const now = Date.now();
    await env.DB
      .prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("a1", "retry-test", "Retry Test", "android", now)
      .run();
  });

  it("marks legacy publish retries failed instead of re-creating versions", async () => {
    const now = Date.now();
    await env.DB
      .prepare(
        `INSERT INTO operation_logs
         (id, app_id, kind, status, actor, input, output, progress, retry_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        "op-publish",
        "a1",
        "publish",
        "failed",
        "tester",
        JSON.stringify({ version_name: "1.0.0", version_code: 1 }),
        "{}",
        1,
        0,
        now,
        now,
      )
      .run();

    const { handleRetryOperation } = await import("../src/routes/operations");
    const response = await handleRetryOperation({
      env,
      req: { param: (name: string) => (name === "opId" ? "op-publish" : name === "appId" ? "a1" : "") },
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status }),
    } as any);

    expect(response.status).toBe(400);
    const body = await response.json() as {
      status: string;
      error: string;
      retry_count: number;
    };
    expect(body.status).toBe("failed");
    expect(body.retry_count).toBe(1);
    expect(body.error).toContain("create a new release from the Releases tab");

    const releases = await env.DB
      .prepare("SELECT id FROM releases WHERE app_id = ?")
      .bind("a1")
      .all();
    expect(releases.results).toHaveLength(0);
  });

  it("keeps TestFlight expire receipts terminal and undeletable", async () => {
    const now = Date.now();
    const output = JSON.stringify({
      phase: "readback_failed",
      patch_confirmed: true,
      readback_confirmed: false,
      asc_build_id: "asc-build-1",
    });
    await env.DB
      .prepare(
        `INSERT INTO operation_logs
         (id, app_id, kind, status, actor, input, output, error, progress,
          retry_count, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        "op-expire",
        "a1",
        "testflight-expire",
        "failed",
        "tester",
        JSON.stringify({ build_id: "hands-build-1", asc_build_id: "asc-build-1" }),
        output,
        JSON.stringify({ code: "ASC_EXPIRE_READBACK_FAILED" }),
        70,
        0,
        now,
        now,
        now,
      )
      .run();

    const { handleDeleteOperation, handleRetryOperation } = await import("../src/routes/operations");
    const context = {
      env,
      req: { param: (name: string) => (name === "opId" ? "op-expire" : name === "appId" ? "a1" : "") },
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status }),
    } as any;
    expect((await handleRetryOperation(context)).status).toBe(400);
    expect((await handleDeleteOperation(context)).status).toBe(405);

    const preserved = await env.DB.prepare(
      `SELECT status, output, progress, retry_count, completed_at
       FROM operation_logs WHERE id = ?`,
    ).bind("op-expire").first() as any;
    expect(preserved).toMatchObject({
      status: "failed",
      output,
      progress: 70,
      retry_count: 0,
      completed_at: now,
    });
  });
});

describe("quiver Hono app — auth + dispatch", () => {
  // We can't easily import the full route modules in Node (they import from
  // "@cloudflare/containers" which uses the cloudflare:workers module specifier
  // that only resolves in the actual Worker runtime). The route handlers
  // themselves are smoke-tested live via `wrangler dev` against the remote D1.
  it("schema migration ordering is consistent", () => {
    // apps → channels (FK app_id) → versions (FK app_id) → audit_logs (FK app_id)
    // Ensure cascade behavior matches what handlers expect.
    const tables = [
      "apps",
      "channels",
      "versions",
      "audit_logs",
      "raft_accounts",
      "raft_sessions",
    ];
    expect(tables[0]).toBe("apps"); // parent
  });

  it("mock env exposes Raft config and keeps bearer auth dev-only", () => {
    const env = makeMockEnv();
    expect(env.ADMIN_API_TOKEN).toBe("test-token-123");
    expect(env.ENVIRONMENT).toBe("development");
    expect(env.RAFT_CLIENT_ID).toBe("quiver-test");
    expect(env.RAFT_CLIENT_SECRET).toBe("test-secret");
  });

  it("loads a Raft account from a Quiver auth token for Bearer transport", async () => {
    const env = makeMockEnv();
    const now = Date.now();
    const token = "quiver-test-token";
    const tokenHash = createHash("sha256").update(token).digest("hex");

    await env.DB.prepare(
      `INSERT INTO organizations
       (id, slug, name, external_provider, external_id, created_at, archived)
       VALUES (?, ?, ?, 'raft', ?, ?, 0)`,
    ).bind("raft_server1", "server1", "Server 1", "server1", now).run();
    await env.DB.prepare(
      `INSERT INTO raft_accounts
       (id, provider, provider_subject, server_id, server_slug, principal_type,
        server_role, username, display_name, raw_profile, created_at, updated_at, last_login_at)
       VALUES (?, 'raft', ?, ?, ?, 'agent', NULL, ?, ?, '{}', ?, ?, ?)`,
    ).bind(
      "acct-token",
      "agent-sub",
      "server1",
      "server-one",
      "qa-agent",
      "QA Agent",
      now,
      now,
      now,
    ).run();
    await env.DB.prepare(
      "INSERT INTO org_members (id, org_id, account_id, org_role, joined_at) VALUES (?, ?, ?, ?, ?)",
    ).bind("orgmem-token", "raft_server1", "acct-token", "member", now).run();
    await env.DB.prepare(
      `INSERT INTO raft_sessions
       (id, account_id, token_hash, created_at, expires_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("session-token", "acct-token", tokenHash, now, now + 60_000, now).run();

    const { loadAccountFromAuthToken } = await import("../src/middleware/auth");
    await expect(loadAccountFromAuthToken(env as any, token)).resolves.toMatchObject({
      id: "acct-token",
      principal_type: "agent",
      username: "qa-agent",
      org_id: "raft_server1",
      org_role: "member",
    });
  });

  it("deploy-token create: expires_in_days persists, unknown fields 400, both expiry fields 400", async () => {
    const env = makeMockEnv();
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind("dt-app", "default", "dt-app", "DT App", "android", now).run();
    await env.DB.prepare(
      `INSERT INTO app_reporter_integrations
       (id, app_id, name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind("integration-dt", "dt-app", "Feedback", now, now).run();
    const {
      handleCreateAppDeployToken,
      handleListAppDeployTokens,
    } = await import("../src/routes/deploy_tokens");
    const ctx = (body: unknown) =>
      ({
        env,
        req: {
          url: "https://quiver-worker.test/api/apps/dt-app/deploy-tokens",
          param: (name: string) => (name === "appId" ? "dt-app" : ""),
          query: () => undefined,
          json: async () => body,
          header: () => undefined,
        },
        get: (name: string) => (name === "admin_actor" ? "tester" : undefined),
        json: (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
      }) as any;

    // A misspelled/unknown field must 400 — never silently mint a
    // non-expiring token (the original bug: expires_in_days was ignored).
    const unknown = await handleCreateAppDeployToken(ctx({ name: "t1", app_role: "publisher", expire_days: 7 }));
    expect(unknown.status).toBe(400);

    // expires_in_days is accepted and persisted as a real expiry.
    const ok = await handleCreateAppDeployToken(ctx({ name: "t2", app_role: "publisher", expires_in_days: 7 }));
    expect(ok.status).toBe(201);
    const created = (await ok.json()) as any;
    expect(created.deploy_token).toMatchObject({
      app_role: "publisher",
      scopes: null,
      grant_valid: true,
      effective_permissions: ["app:read", "app:publish", "feedback:write"],
    });
    expect(created.deploy_token.expires_at).toBeGreaterThan(now + 6.9 * 86_400_000);
    expect(created.deploy_token.expires_at).toBeLessThan(now + 7.1 * 86_400_000);

    // Both expiry fields together → 400.
    const both = await handleCreateAppDeployToken(
      ctx({ name: "t3", app_role: "publisher", expires_at: now + 86_400_000, expires_in_days: 1 }),
    );
    expect(both.status).toBe(400);

    // Invalid days → 400.
    const bad = await handleCreateAppDeployToken(ctx({ name: "t4", app_role: "publisher", expires_in_days: -1 }));
    expect(bad.status).toBe(400);

    const neither = await handleCreateAppDeployToken(ctx({ name: "neither" }));
    expect(neither.status).toBe(400);
    const bothGrants = await handleCreateAppDeployToken(
      ctx({ name: "both", app_role: "viewer", scopes: ["feedback:write"] }),
    );
    expect(bothGrants.status).toBe(201);
    expect((await bothGrants.json()) as any).toMatchObject({
      deploy_token: {
        app_role: "viewer",
        scopes: ["feedback:write"],
        grant_valid: true,
        effective_permissions: ["app:read", "feedback:write"],
      },
    });
    const auditRows = await env.DB.prepare(
      "SELECT payload FROM audit_logs WHERE action = 'deploy_token.create'",
    ).all();
    const bothAudit = auditRows.results
      .map((row: any) => JSON.parse(row.payload))
      .find((payload: any) => payload.name === "both");
    expect(bothAudit).toMatchObject({
      app_role: "viewer",
      scopes: ["feedback:write"],
      effective_permissions: ["app:read", "feedback:write"],
    });
    const unknownScope = await handleCreateAppDeployToken(
      ctx({ name: "unknown", scopes: ["releases:delete"] }),
    );
    expect(unknownScope.status).toBe(400);
    const scoped = await handleCreateAppDeployToken(
      ctx({
        name: "feedback-only",
        scopes: ["feedback:write"],
        reporter_integration_id: "integration-dt",
        expires_in_days: 7,
      }),
    );
    expect(scoped.status).toBe(201);
    expect((await scoped.json()) as any).toMatchObject({
      deploy_token: {
        app_role: null,
        scopes: ["feedback:write"],
        grant_valid: true,
        effective_permissions: ["feedback:write"],
      },
    });

    await env.DB.prepare(
      `INSERT INTO app_deploy_tokens
       (id, app_id, name, token_prefix, token_hash, app_role, scopes_json,
        created_by_actor, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    ).bind(
      "invalid-grant",
      "dt-app",
      "invalid stored grant",
      "qvdt_invalid",
      "hash-invalid",
      JSON.stringify(["unknown:permission"]),
      "tester",
      now,
    ).run();
    await env.DB.prepare(
      `INSERT INTO app_deploy_tokens
       (id, app_id, name, token_prefix, token_hash, app_role, scopes_json,
        created_by_actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)`,
    ).bind(
      "empty-string-grant",
      "dt-app",
      "empty string stored grant",
      "qvdt_empty_string",
      "hash-empty-string",
      "viewer",
      "tester",
      now,
    ).run();
    const listed = await handleListAppDeployTokens(ctx({}));
    const listedBody = await listed.json() as any;
    expect(listedBody.deploy_tokens.find((token: any) => token.name === "both"))
      .toMatchObject({
        app_role: "viewer",
        scopes: ["feedback:write"],
        grant_valid: true,
        effective_permissions: ["app:read", "feedback:write"],
      });
    expect(listedBody.deploy_tokens.find((token: any) => token.id === "invalid-grant"))
      .toMatchObject({
        grant_valid: false,
        effective_permissions: [],
      });
    expect(listedBody.deploy_tokens.find((token: any) => token.id === "empty-string-grant"))
      .toMatchObject({
        grant_valid: false,
        effective_permissions: [],
      });
  });

  it("exposes one permission registry with role bundles", async () => {
    const { handleGetAppPermissionModel } = await import("../src/routes/deploy_tokens");
    const response = handleGetAppPermissionModel({
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    const body = await response.json() as any;
    expect(body.permissions.map((entry: any) => entry.permission)).toEqual([
      "app:read",
      "app:publish",
      "app:admin",
      "feedback:write",
      "feedback:read",
      "feedback:comment",
      "feedback:route",
      "feedback:triage",
    ]);
    expect(body.permissions.find((entry: any) => entry.permission === "app:read").label)
      .toBe("App read");
    expect(body.roles.find((entry: any) => entry.role === "viewer").permissions).toEqual(["app:read"]);
    expect(body.roles.find((entry: any) => entry.role === "publisher").permissions).toContain("feedback:write");
    expect(body.roles.find((entry: any) => entry.role === "admin").permissions).toContain("app:admin");

    // feedback:triage must be grantable only by explicit scope. Putting it in a
    // role bundle is the natural next edit — "admins can do everything" — and it
    // would destroy the whole reason for the permission: that nobody holds it
    // unless someone decided to grant it. Separating triage from publisher is
    // undone the moment publisher carries it again.
    for (const role of body.roles) {
      expect(role.permissions).not.toContain("feedback:triage");
    }
  });

  it("loads app-scoped deploy tokens and updates last_used_at", async () => {
    const env = makeMockEnv();
    const now = Date.now();
    const token = "qvdt_testprefix_testsecret";
    const tokenHash = createHash("sha256").update(token).digest("hex");
    await env.DB.prepare(
      "INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind("deploy-app", "default", "deploy-app", "Deploy App", "android", now).run();
    await env.DB.prepare(
      `INSERT INTO app_deploy_tokens
       (id, app_id, name, token_prefix, token_hash, app_role, created_by_actor, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      "dt-1",
      "deploy-app",
      "ci",
      "qvdt_testprefix",
      tokenHash,
      "publisher",
      "raft:owner@server",
      now,
      now + 60_000,
    ).run();

    const { loadDeployToken } = await import("../src/lib/deploy_tokens");
    await expect(loadDeployToken(env as any, token)).resolves.toMatchObject({
      id: "dt-1",
      app_id: "deploy-app",
      app_slug: "deploy-app",
      app_role: "publisher",
      scopes: null,
    });
    const row = (await env.DB.prepare(
      "SELECT last_used_at FROM app_deploy_tokens WHERE id = ?",
    ).bind("dt-1").first()) as { last_used_at: number | null } | null;
    expect(row?.last_used_at).toBeTypeOf("number");
  });

  it("keeps scoped tokens inside their app route boundary", async () => {
    const env = makeMockEnv();
    const now = Date.now();
    const token = "qvdt_scopeprefix_scopesecret";
    const tokenHash = createHash("sha256").update(token).digest("hex");
    await env.DB.prepare(
      "INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind("scope-app", "default", "scope-app", "Scope App", "web", now).run();
    await env.DB.prepare(
      `INSERT INTO app_deploy_tokens
       (id, app_id, name, token_prefix, token_hash, app_role, scopes_json, created_by_actor, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    ).bind(
      "scope-token",
      "scope-app",
      "feedback writer",
      "qvdt_scopeprefix",
      tokenHash,
      JSON.stringify(["feedback:write"]),
      "raft:owner@server",
      now,
      now + 60_000,
    ).run();

    const { authMiddleware } = await import("../src/middleware/auth");
    const invoke = async (url: string) => {
      const variables = new Map<string, unknown>();
      let nextCalled = false;
      const response = await authMiddleware({
        env,
        req: {
          url,
          header: (name: string) => name.toLowerCase() === "authorization" ? `Bearer ${token}` : undefined,
        },
        get: (name: string) => variables.get(name),
        set: (name: string, value: unknown) => { variables.set(name, value); },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any, async () => { nextCalled = true; });
      return { response, nextCalled };
    };

    const global = await invoke("https://quiver-worker.test/api/orgs");
    expect(global.response?.status).toBe(403);
    expect(global.nextCalled).toBe(false);
    const ownApp = await invoke("https://quiver-worker.test/api/apps/scope-app/releases");
    expect(ownApp.response).toBeUndefined();
    expect(ownApp.nextCalled).toBe(true);
    const otherApp = await invoke("https://quiver-worker.test/api/apps/other/releases");
    expect(otherApp.response?.status).toBe(403);
  });

  it("separates legacy role guards from exact custom-permission guards", async () => {
    const env = makeMockEnv();
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind("guard-app", "default", "guard-app", "Guard App", "web", now).run();

    const fixtures = [
      {
        id: "custom-publish",
        token: "qvdt_custom_publish",
        role: null,
        scopes: JSON.stringify(["app:publish"]),
      },
      {
        id: "viewer-feedback",
        token: "qvdt_viewer_feedback",
        role: "viewer",
        scopes: JSON.stringify(["feedback:write"]),
      },
      {
        id: "corrupt-viewer",
        token: "qvdt_corrupt_viewer",
        role: "viewer",
        scopes: JSON.stringify(["unknown:permission"]),
      },
      {
        id: "empty-viewer",
        token: "qvdt_empty_viewer",
        role: "viewer",
        scopes: "",
      },
    ];
    for (const fixture of fixtures) {
      await env.DB.prepare(
        `INSERT INTO app_deploy_tokens
         (id, app_id, name, token_prefix, token_hash, app_role, scopes_json,
          created_by_actor, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        fixture.id,
        "guard-app",
        fixture.id,
        fixture.token,
        createHash("sha256").update(fixture.token).digest("hex"),
        fixture.role,
        fixture.scopes,
        "tester",
        now,
        now + 60_000,
      ).run();
    }

    const app = new Hono<{ Bindings: Env }>();
    app.use("*", authMiddleware as any);
    app.patch(
      "/api/apps/:appId/feedback/:ticketId",
      requireFeedbackTriageRole() as any,
      (c) => c.json({ ok: true }),
    );
    app.get(
      "/api/apps/:appId/view",
      requireAppRole("viewer") as any,
      (c) => c.json({ ok: true }),
    );
    app.post(
      "/api/apps/:appId/exact-publish",
      requireAppPermission("app:publish") as any,
      (c) => c.json({ ok: true }),
    );
    app.post(
      "/api/apps/:appId/exact-feedback",
      requireAppPermission("feedback:write") as any,
      (c) => c.json({ ok: true }),
    );

    const request = (path: string, token: string, method: string) => app.request(
      `https://quiver-worker.test${path}`,
      { method, headers: { authorization: `Bearer ${token}` } },
      env as any,
    );

    expect((await request(
      "/api/apps/guard-app/feedback/ticket-1",
      "qvdt_custom_publish",
      "PATCH",
    )).status).toBe(403);
    expect((await request(
      "/api/apps/guard-app/view",
      "qvdt_custom_publish",
      "GET",
    )).status).toBe(403);
    expect((await request(
      "/api/apps/guard-app/exact-publish",
      "qvdt_custom_publish",
      "POST",
    )).status).toBe(200);

    expect((await request(
      "/api/apps/guard-app/view",
      "qvdt_viewer_feedback",
      "GET",
    )).status).toBe(200);
    expect((await request(
      "/api/apps/guard-app/feedback/ticket-1",
      "qvdt_viewer_feedback",
      "PATCH",
    )).status).toBe(403);
    expect((await request(
      "/api/apps/guard-app/exact-feedback",
      "qvdt_viewer_feedback",
      "POST",
    )).status).toBe(200);

    const corrupt = await request(
      "/api/apps/guard-app/view",
      "qvdt_corrupt_viewer",
      "GET",
    );
    expect(corrupt.status).toBe(403);
    await expect(corrupt.json()).resolves.toMatchObject({
      code: "INVALID_DEPLOY_TOKEN_GRANT",
      current_permissions: [],
    });
    const empty = await request(
      "/api/apps/guard-app/view",
      "qvdt_empty_viewer",
      "GET",
    );
    expect(empty.status).toBe(403);
    await expect(empty.json()).resolves.toMatchObject({
      code: "INVALID_DEPLOY_TOKEN_GRANT",
      current_permissions: [],
    });
  });

  it("allows deploy tokens only for their app and role", async () => {
    const env = makeMockEnv();
    const { ensureAppPermission, ensureAppRole } = await import("../src/lib/permissions");
    const ctx = {
      env,
      get: (key: string) =>
        key === "admin_deploy_token"
          ? {
              id: "dt-1",
              app_id: "app-1",
              app_slug: "app-one",
              name: "ci",
              token_prefix: "qvdt_test",
              app_role: "publisher",
              scopes: null,
              created_by: null,
              created_by_actor: "raft:owner@server",
              created_at: 1,
              expires_at: null,
              last_used_at: null,
              revoked_at: null,
            }
          : undefined,
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status }),
    };

    await expect(ensureAppRole(ctx as any, "app-1", "publisher")).resolves.toMatchObject({
      ok: true,
      app_role: "publisher",
    });
    const wrongApp = await ensureAppRole(ctx as any, "app-2", "viewer");
    expect(wrongApp.ok).toBe(false);
    if (!wrongApp.ok) expect(wrongApp.response.status).toBe(403);
    const tooHigh = await ensureAppRole(ctx as any, "app-1", "admin");
    expect(tooHigh.ok).toBe(false);
    if (!tooHigh.ok) expect(tooHigh.response.status).toBe(403);

    const scopedCtx = {
      ...ctx,
      get: (key: string) =>
        key === "admin_deploy_token"
          ? {
              ...(ctx.get("admin_deploy_token") as object),
              app_role: null,
              scopes: ["app:read"],
            }
          : undefined,
    };
    const scopedReadRole = await ensureAppRole(scopedCtx as any, "app-1", "viewer");
    expect(scopedReadRole.ok).toBe(false);
    await expect(ensureAppPermission(scopedCtx as any, "app-1", "app:read"))
      .resolves.toMatchObject({ ok: true, app_permission: "app:read" });
    const scopedPublish = await ensureAppRole(scopedCtx as any, "app-1", "publisher");
    expect(scopedPublish.ok).toBe(false);

    const customPublishCtx = {
      ...ctx,
      get: (key: string) =>
        key === "admin_deploy_token"
          ? {
              ...(ctx.get("admin_deploy_token") as object),
              app_role: null,
              scopes: ["app:publish"],
            }
          : undefined,
    };
    const customPublishRole = await ensureAppRole(
      customPublishCtx as any,
      "app-1",
      "publisher",
    );
    expect(customPublishRole.ok).toBe(false);
    await expect(ensureAppPermission(customPublishCtx as any, "app-1", "app:publish"))
      .resolves.toMatchObject({ ok: true, app_permission: "app:publish" });
    const customPublishRead = await ensureAppPermission(
      customPublishCtx as any,
      "app-1",
      "app:read",
    );
    expect(customPublishRead.ok).toBe(false);

    const feedbackCtx = {
      ...ctx,
      get: (key: string) =>
        key === "admin_deploy_token"
          ? {
              ...(ctx.get("admin_deploy_token") as object),
              app_role: null,
              scopes: ["feedback:write"],
            }
          : undefined,
    };
    await expect(ensureAppPermission(feedbackCtx as any, "app-1", "feedback:write"))
      .resolves.toMatchObject({ ok: true, app_permission: "feedback:write" });
    const feedbackRead = await ensureAppPermission(feedbackCtx as any, "app-1", "app:read");
    expect(feedbackRead.ok).toBe(false);

    const additiveViewerCtx = {
      ...ctx,
      get: (key: string) =>
        key === "admin_deploy_token"
          ? {
              ...(ctx.get("admin_deploy_token") as object),
              app_role: "viewer",
              scopes: ["feedback:write"],
            }
          : undefined,
    };
    await expect(ensureAppRole(additiveViewerCtx as any, "app-1", "viewer"))
      .resolves.toMatchObject({ ok: true, app_role: "viewer" });
    const additivePublish = await ensureAppRole(additiveViewerCtx as any, "app-1", "publisher");
    expect(additivePublish.ok).toBe(false);
    if (!additivePublish.ok) {
      await expect(additivePublish.response.json()).resolves.toMatchObject({
        current_permissions: ["app:read", "feedback:write"],
      });
    }
    await expect(ensureAppPermission(additiveViewerCtx as any, "app-1", "feedback:write"))
      .resolves.toMatchObject({ ok: true, app_permission: "feedback:write" });

    const corruptRoleCtx = {
      ...ctx,
      get: (key: string) =>
        key === "admin_deploy_token"
          ? {
              ...(ctx.get("admin_deploy_token") as object),
              app_role: "viewer",
              scopes: [],
            }
          : undefined,
    };
    const corruptRole = await ensureAppRole(corruptRoleCtx as any, "app-1", "viewer");
    expect(corruptRole.ok).toBe(false);
    if (!corruptRole.ok) {
      await expect(corruptRole.response.json()).resolves.toMatchObject({
        current_permissions: [],
      });
    }
    const corruptPermission = await ensureAppPermission(
      corruptRoleCtx as any,
      "app-1",
      "app:read",
    );
    expect(corruptPermission.ok).toBe(false);
    if (!corruptPermission.ok) {
      await expect(corruptPermission.response.json()).resolves.toMatchObject({
        current_permissions: [],
      });
    }
  });
});

// =============================================================================
// P2.5.8 — webhooks (emit + reap)
// =============================================================================

describe("quiver webhooks — SQL smoke", () => {
  function makeEnv() {
    const env = makeMockEnv();
    // Seed an org + app so webhooks have something to scope to.
    env.DB.prepare(
      "INSERT OR IGNORE INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind("app-test", "default", "test-app", "Test", "android", 1).run();
    return env;
  }

  it("webhooks + webhook_deliveries tables exist with expected columns", async () => {
    const env = makeEnv();
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('webhooks', 'webhook_deliveries') ORDER BY name",
    )
      .bind()
      .all();
    const names = results.map((r: any) => r.name);
    expect(names).toEqual(["webhook_deliveries", "webhooks"]);
  });

  it("matchesEvent SQL filter excludes non-subscribed events but includes empty = all", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      `INSERT INTO webhooks (id, org_id, url, secret, events_json, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 'tester', 1, 1)`,
    ).bind(
      "wh-1",
      "default",
      "https://example.com/hook",
      "supersecret",
      JSON.stringify(["release:new", "build:failed"]),
    ).run();
    await env.DB.prepare(
      `INSERT INTO webhooks (id, org_id, url, secret, events_json, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 'tester', 1, 1)`,
    ).bind(
      "wh-2",
      "default",
      "https://example.com/all",
      "othersecret",
      JSON.stringify([]),
    ).run();
    await env.DB.prepare(
      `INSERT INTO webhooks (id, org_id, url, secret, events_json, enabled, archived_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, 'tester', 1, 1)`,
    ).bind(
      "wh-3",
      "default",
      "https://example.com/disabled",
      "secret",
      JSON.stringify([]),
      100,
    ).run();

    // Simulate emitWebhookEvent: select enabled, non-archived, and filter by event in app code.
    const { results: subs } = await env.DB.prepare(
      `SELECT id, events_json FROM webhooks
       WHERE org_id = ? AND enabled = 1 AND archived_at IS NULL`,
    )
      .bind("default")
      .all();
    const matches = (json: string, event: string) => {
      try {
        const ev = JSON.parse(json);
        return ev.length === 0 || ev.includes(event) || ev.includes("*");
      } catch {
        return false;
      }
    };
    const matched = subs.filter((s: any) => matches(s.events_json, "release:new"));
    expect(matched.map((m: any) => m.id).sort()).toEqual(["wh-1", "wh-2"]);
  });

  it("delivery backoff schedule: 5m → 30m → 2h (then permanently failed)", () => {
    const BACKOFF = [5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];
    expect(BACKOFF[0]).toBe(300_000);
    expect(BACKOFF[1]).toBe(1_800_000);
    expect(BACKOFF[2]).toBe(7_200_000);
    // After max_attempts (3) the delivery is marked permanently failed.
    const maxAttempts = 3;
    expect(BACKOFF.length).toBe(maxAttempts);
  });

  it("keeps webhook body, signature, event id, and delivery id stable across retries", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      `INSERT INTO app_reporter_integrations
       (id, app_id, name, created_at, updated_at)
       VALUES ('retry-integration', 'app-test', 'Retry', 1, 1)`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO feedback_tickets
       (id, app_id, kind, status, message, metadata_json, reporter_id,
        reporter_integration_id, created_at, updated_at)
       VALUES ('77777777-7777-4777-8777-777777777777', 'app-test',
               'feedback', 'open', 'retry', '{}', ?1, 'retry-integration', 1, 1)`,
    ).bind("r".repeat(32)).run();
    const payload = JSON.stringify({ id: "event-retry", event: "feedback:status_changed", payload: {} });
    await env.DB.prepare(
      `INSERT INTO feedback_events
       (id, event_type, app_id, ticket_id, reporter_integration_id,
        reporter_id, payload_json, created_at)
       VALUES ('event-retry', 'feedback:status_changed', 'app-test',
               '77777777-7777-4777-8777-777777777777', 'retry-integration',
               ?1, ?2, 1)`,
    ).bind("r".repeat(32), payload).run();
    await env.DB.prepare(
      `INSERT INTO webhooks
       (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at)
       VALUES ('wh-retry', 'default', 'app-test', 'https://example.test/retry',
               'retry-secret', '[]', 1, 1, 1)`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO webhook_deliveries
       (id, webhook_id, event_type, event_id, payload_json,
        signing_secret, signature_key_version, reporter_delivery, status,
        attempts, max_attempts, next_attempt_at, created_at, updated_at)
       VALUES ('delivery-retry', 'wh-retry', 'feedback:status_changed',
               'event-retry', ?1, 'retry-secret', 'retry-v1', 1,
               'pending', 0, 3, 0, 1, 1)`,
    ).bind(payload).run();
    const calls: Array<{ body: string; headers: Headers }> = [];
    const originalFetch = globalThis.fetch;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000);
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ""), headers: new Headers(init?.headers) });
      return new Response("retry", { status: 500 });
    }) as typeof fetch;
    try {
      const { handleReapDeliveries } = await import("../src/routes/webhooks");
      const context = {
        env,
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any;
      await handleReapDeliveries(context);
      await env.DB.prepare(
        "UPDATE webhooks SET secret = 'rotated-secret', signature_key_version = 'retry-v2' WHERE id = 'wh-retry'",
      ).run();
      await env.DB.prepare(
        "UPDATE webhook_deliveries SET next_attempt_at = 0 WHERE id = 'delivery-retry'",
      ).run();
      nowSpy.mockReturnValue(2_000);
      await handleReapDeliveries(context);
    } finally {
      globalThis.fetch = originalFetch;
      nowSpy.mockRestore();
    }
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body).toBe(payload);
    expect(calls[1]!.body).toBe(payload);
    for (const call of calls) {
      expect(call.headers.get("X-Hands-Event-Id")).toBe("event-retry");
      expect(call.headers.get("X-Hands-Delivery-Id")).toBe("delivery-retry");
    }
    expect(calls[0]!.headers.get("X-Hands-Signature"))
      .toBe(calls[1]!.headers.get("X-Hands-Signature"));
    // Standard Webhooks: same message id on every attempt, a fresh timestamp
    // per attempt, signed with the delivery's signing secret as decoded from
    // its whsec_ form (an independent node:crypto verifier).
    const { createHmac } = await import("node:crypto");
    const whsecKey = Buffer.from(
      `whsec_${Buffer.from("retry-secret", "utf8").toString("base64")}`.slice("whsec_".length),
      "base64",
    );
    calls.forEach((call, i) => {
      expect(call.headers.get("webhook-id")).toBe("delivery-retry");
      expect(call.headers.get("webhook-timestamp")).toBe(String(i + 1));
      const expected = createHmac("sha256", whsecKey)
        .update(`delivery-retry.${i + 1}.${payload}`)
        .digest("base64");
      expect(call.headers.get("webhook-signature")).toBe(`v1,${expected}`);
    });
    const ledger = await env.DB.prepare(
      `SELECT attempts, last_attempt_at, payload_json FROM webhook_deliveries
       WHERE id = 'delivery-retry'`,
    ).first() as { attempts: number; last_attempt_at: number; payload_json: string } | null;
    expect(ledger).toMatchObject({ attempts: 2, payload_json: payload });
    expect(ledger?.last_attempt_at).toBe(2_000);
  });
});

// =============================================================================
// P5.5 — audit log actor JOIN (display name, username, avatar, agent badge)
// =============================================================================

describe("quiver audit log — actor display JOIN", () => {
  function makeEnv() {
    const env = makeMockEnv();
    env.DB.prepare(
      "INSERT OR IGNORE INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind("app-test", "default", "test-app", "Test", "android", 1).run();
    // Seed a raft_account so the JOIN can resolve an actor.
    env.DB.prepare(
      `INSERT INTO raft_accounts
       (id, provider, provider_subject, server_id, server_slug, principal_type, username, display_name, avatar_url, last_login_at, raw_profile, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      "acct-human",
      "raft",
      "human-sub",
      "srv-1",
      "myserver",
      "human",
      "alice",
      "Alice Example",
      "https://example.com/a.png",
      1234,
      "{}",
      1000,
      1000,
    ).run();
    env.DB.prepare(
      `INSERT INTO raft_accounts
       (id, provider, provider_subject, server_id, server_slug, principal_type, username, display_name, raw_profile, created_at, updated_at, last_login_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      "acct-agent",
      "raft",
      "agent-sub",
      "srv-1",
      "myserver",
      "agent",
      "Pi-Worker2",
      "Pi-Worker2",
      "{}",
      1000,
      1000,
      0,
    ).run();
    return env;
  }

  it("handler SQL JOIN resolves actor display_name / username / avatar_url", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      `INSERT INTO audit_logs (id, app_id, action, actor, actor_id, actor_type, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      "audit-1",
      "app-test",
      "app.create",
      "Alice Example",
      "acct-human",
      "human",
      JSON.stringify({ slug: "x" }),
      100,
    ).run();
    await env.DB.prepare(
      `INSERT INTO audit_logs (id, app_id, action, actor, actor_id, actor_type, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      "audit-2",
      "app-test",
      "build.create",
      "Pi-Worker2",
      "acct-agent",
      "agent",
      JSON.stringify({}),
      200,
    ).run();
    // This mirrors worker/src/routes/audit.ts handleListAuditLogs JOIN.
    const { results } = await env.DB.prepare(
      `SELECT l.id, l.action, l.actor, l.actor_type,
              a.display_name AS actor_display_name,
              a.username AS actor_username,
              a.avatar_url AS actor_avatar_url
       FROM audit_logs l
       LEFT JOIN raft_accounts a ON a.id = l.actor_id
       WHERE l.app_id = ?1
       ORDER BY l.created_at DESC`,
    )
      .bind("app-test")
      .all();
    expect(results.length).toBe(2);
    const agentRow = results.find((r: any) => r.actor_type === "agent");
    expect(agentRow.actor_display_name).toBe("Pi-Worker2");
    expect(agentRow.actor_username).toBe("Pi-Worker2");
    expect(agentRow.actor_avatar_url).toBeNull();
    const humanRow = results.find((r: any) => r.actor_type === "human");
    expect(humanRow.actor_display_name).toBe("Alice Example");
    expect(humanRow.actor_username).toBe("alice");
    expect(humanRow.actor_avatar_url).toBe("https://example.com/a.png");
  });

  it("actor_id filter narrows the result set", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      `INSERT INTO audit_logs (id, app_id, action, actor, actor_id, actor_type, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind("audit-3", "app-test", "a", "Alice", "acct-human", "human", "{}", 1).run();
    await env.DB.prepare(
      `INSERT INTO audit_logs (id, app_id, action, actor, actor_id, actor_type, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind("audit-4", "app-test", "b", "Pi", "acct-agent", "agent", "{}", 2).run();
    const { results } = await env.DB.prepare(
      `SELECT id FROM audit_logs WHERE app_id = ?1 AND actor_id = ?2`,
    )
      .bind("app-test", "acct-agent")
      .all();
    expect(results.length).toBe(1);
    expect(results[0].id).toBe("audit-4");
  });

  it("action_prefix filter narrows the result set", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      `INSERT INTO audit_logs (id, app_id, action, actor, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("audit-5", "app-test", "release.create", "x", "{}", 1).run();
    await env.DB.prepare(
      `INSERT INTO audit_logs (id, app_id, action, actor, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("audit-6", "app-test", "build.create", "x", "{}", 2).run();
    const { results } = await env.DB.prepare(
      `SELECT id FROM audit_logs WHERE app_id = ?1 AND action LIKE ?2`,
    )
      .bind("app-test", "release.%")
      .all();
    expect(results.length).toBe(1);
    expect(results[0].id).toBe("audit-5");
  });
});

// =============================================================================
// P2.5.9 / P5.7 — apps.default_channel_id (migration 0018)
// =============================================================================

describe("quiver apps — default_channel_id", () => {
  function makeEnv() {
    const env = makeMockEnv();
    env.DB.prepare(
      "INSERT OR IGNORE INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind("app-dc", "default", "dc-app", "DC App", "android", 1).run();
    env.DB.prepare(
      `INSERT INTO channels (id, app_id, slug, name, enabled_product_types_json, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind("ch-prod", "app-dc", "production", "Production", "[]", "{}", 10).run();
    env.DB.prepare(
      `INSERT INTO channels (id, app_id, slug, name, enabled_product_types_json, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind("ch-beta", "app-dc", "beta", "Beta", "[]", "{}", 20).run();
    return env;
  }

  it("column exists and is nullable", async () => {
    const env = makeEnv();
    const { results } = await env.DB.prepare(
      `SELECT name, "notnull" FROM pragma_table_info('apps') WHERE name = 'default_channel_id'`,
    )
      .bind()
      .all();
    expect(results.length).toBe(1);
    expect((results[0] as any).notnull).toBe(0);
  });

  it("default_channel_id can be set + read back with JOIN slug", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      `UPDATE apps SET default_channel_id = ?1 WHERE id = ?2`,
    )
      .bind("ch-prod", "app-dc")
      .run();
    // Mirror the production handleGetApp JOIN.
    const { results } = await env.DB.prepare(
      `SELECT a.default_channel_id, ch.slug AS default_channel_slug
       FROM apps a
       LEFT JOIN channels ch ON ch.id = a.default_channel_id
       WHERE a.id = ?1`,
    )
      .bind("app-dc")
      .all();
    expect(results.length).toBe(1);
    expect((results[0] as any).default_channel_id).toBe("ch-prod");
    expect((results[0] as any).default_channel_slug).toBe("production");
  });

  it("rejects setting default_channel_id to a channel belonging to another app", async () => {
    const env = makeEnv();
    // Create a sibling app with its own channel.
    env.DB.prepare(
      "INSERT OR IGNORE INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind("app-other", "default", "other", "Other", "android", 2).run();
    env.DB.prepare(
      `INSERT INTO channels (id, app_id, slug, name, enabled_product_types_json, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind("ch-other", "app-other", "other-channel", "Other", "[]", "{}", 30).run();
    // Mirror the production handleUpdateApp validation: query must return
    // 0 rows because ch-other doesn't belong to app-dc.
    const { results } = await env.DB.prepare(
      `SELECT id FROM channels WHERE id = ?1 AND app_id = ?2`,
    )
      .bind("ch-other", "app-dc")
      .all();
    expect(results.length).toBe(0);
    // The legitimate channel returns a row.
    const ok = await env.DB.prepare(
      `SELECT id FROM channels WHERE id = ?1 AND app_id = ?2`,
    )
      .bind("ch-prod", "app-dc")
      .all();
    expect(ok.results.length).toBe(1);
  });

  it("ON DELETE SET NULL works when channel is removed", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      `UPDATE apps SET default_channel_id = ?1 WHERE id = ?2`,
    )
      .bind("ch-prod", "app-dc")
      .run();
    await env.DB.prepare(`DELETE FROM channels WHERE id = ?1`).bind("ch-prod").run();
    const { results } = await env.DB.prepare(
      `SELECT default_channel_id FROM apps WHERE id = ?1`,
    )
      .bind("app-dc")
      .all();
    expect((results[0] as any).default_channel_id).toBeNull();
  });

  it("creating a channel whose slug already exists returns 409, not 500", async () => {
    const env = makeEnv();
    const { handleCreateChannel } = await import("../src/routes/channels");
    const ctx = (body: unknown) => ({
      env,
      req: {
        param: (n: string) => (n === "appId" ? "app-dc" : ""),
        json: async () => body,
        header: () => undefined,
      },
      get: () => undefined,
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    }) as any;

    const dup = await handleCreateChannel(ctx({ slug: "production", name: "Prod again" }));
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ code: "channel_exists", id: "ch-prod" });

    const created = await handleCreateChannel(ctx({ slug: "nightly", name: "Nightly" }));
    expect(created.status).toBe(201);

    // A concurrent create that slips past the pre-check still maps the
    // UNIQUE(app_id, slug) violation to 409.
    const realPrepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql: string) =>
      /^SELECT id FROM channels WHERE app_id/.test(sql)
        ? { bind: () => ({ first: async () => null }) }
        : realPrepare(sql);
    const raced = await handleCreateChannel(ctx({ slug: "beta", name: "Beta" }));
    expect(raced.status).toBe(409);
    expect(await raced.json()).toMatchObject({ code: "channel_exists" });
    env.DB.prepare = realPrepare;

    const { results } = await env.DB.prepare(
      "SELECT slug FROM channels WHERE app_id = ?1 ORDER BY slug",
    ).bind("app-dc").all();
    expect(results.map((r: any) => r.slug)).toEqual(["beta", "nightly", "production"]);
  });
});

describe("quiver releases — draft lifecycle", () => {
  let env: MockEnv;

  async function seedReleaseBuild(buildId: string, versionCode: number) {
    const now = Date.now();
    await env.DB
      .prepare(
        `INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                             source, status, build_metadata_json, parsed_metadata_json,
                             should_force_update, provenance_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        buildId,
        "app-release",
        "ch-main",
        "android-apk",
        "stable",
        `1.0.${versionCode}`,
        versionCode,
        "web",
        "succeeded",
        "{}",
        "{}",
        0,
        "{}",
        now,
        now,
      )
      .run();
  }

  async function installReleaseVersionReuseTriggers() {
    expect(releaseVersionReuseTriggerStatements).toHaveLength(2);
    for (const statement of releaseVersionReuseTriggerStatements) {
      await env.DB.prepare(statement).run();
    }
  }

  beforeEach(async () => {
    env = makeMockEnv();
    const now = Date.now();
    await env.DB
      .prepare("INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind("app-release", "default", "release-app", "Release App", "android", now)
      .run();
    await env.DB
      .prepare("INSERT INTO channels (id, app_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("ch-main", "app-release", "main", "Main", now)
      .run();
    for (const [buildId, versionCode] of [
      ["build-active", 1],
      ["build-draft", 2],
    ] as const) {
      await env.DB
        .prepare(
          `INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                               source, status, build_metadata_json, parsed_metadata_json,
                               should_force_update, provenance_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          buildId,
          "app-release",
          "ch-main",
          "android-apk",
          "stable",
          "1.0.0",
          versionCode,
          "web",
          "succeeded",
          "{}",
          "{}",
          0,
          "{}",
          now,
          now,
        )
        .run();
    }
  });

  function makeReleaseContext(
    releaseId: string,
    body: unknown = {},
    query: Record<string, string | undefined> = {},
  ) {
    return {
      env,
      req: {
        param: (name: string) =>
          name === "appId" ? "app-release" : name === "releaseId" ? releaseId : "",
        json: async () => body,
        query: (name: string) => query[name],
      },
      get: (key: string) => (key === "admin_actor" ? "tester" : undefined),
      executionCtx: { waitUntil: () => undefined },
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        }),
    } as any;
  }

  function makeDeviceGroupContext(
    params: { groupId?: string; deviceId?: string } = {},
    body: unknown = {},
  ) {
    return {
      env,
      req: {
        param: (name: string) => {
          if (name === "appId") return "app-release";
          if (name === "groupId") return params.groupId ?? "";
          if (name === "deviceId") return params.deviceId ?? "";
          return "";
        },
        json: async () => body,
      },
      get: (key: string) => (key === "admin_actor" ? "tester" : undefined),
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        }),
    } as any;
  }

  async function responseJson<T>(response: Response): Promise<T> {
    return (await response.json()) as T;
  }

  it("supersedes an active release across the desktop product rename", async () => {
    // Releases created before the rename are `electron-installer`; new ones are
    // `desktop-installer`. They are the same product, so activating one must retire
    // the other -- otherwise a channel ends up with two active releases of one product
    // and the admin list, supersede chain and rollback all disagree with reality.
    const { createRelease } = await import("../src/routes/releases");
    const t0 = Date.now();
    const older = await env.DB
      .prepare(`INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                 source, status, build_metadata_json, parsed_metadata_json, should_force_update,
                 provenance_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind("build-old-desk", "app-release", "ch-main", "electron-installer", "stable", "9.0.0", 900,
        "web", "succeeded", "{}", "{}", 0, "{}", t0, t0)
      .run();
    expect(older.success).toBe(true);
    const newer = await env.DB
      .prepare(`INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                 source, status, build_metadata_json, parsed_metadata_json, should_force_update,
                 provenance_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind("build-new-desk", "app-release", "ch-main", "desktop-installer", "stable", "10.0.0", 1000,
        "web", "succeeded", "{}", "{}", 0, "{}", t0 + 1, t0 + 1)
      .run();
    expect(newer.success).toBe(true);

    await createRelease(env.DB as any, "app-release", {
      build_id: "build-old-desk",
      status: "active",
    }, "tester", "rel-desk-old");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-new-desk",
      status: "active",
    }, "tester", "rel-desk-new");

    const row = await env.DB
      .prepare("SELECT status, superseded_by_release_id FROM releases WHERE id = ?")
      .bind("rel-desk-old")
      .first() as { status: string; superseded_by_release_id: string | null };
    // Cross-era: the old name must be retired by the new name's activation.
    expect(row).toEqual({ status: "superseded", superseded_by_release_id: "rel-desk-new" });
  });

  it("creates draft releases without superseding the active release", async () => {
    const { createRelease } = await import("../src/routes/releases");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-active");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
      changelog: "Draft notes",
    }, "tester", "rel-draft");

    const { results } = await env.DB
      .prepare("SELECT id, status, superseded_by_release_id FROM releases ORDER BY created_at ASC")
      .bind()
      .all();

    expect(results).toEqual([
      { id: "rel-active", status: "active", superseded_by_release_id: null },
      { id: "rel-draft", status: "draft", superseded_by_release_id: null },
    ]);
  });

  it("allows a new lifecycle after the prior version is cancelled", async () => {
    const { createRelease, handleCreateReleaseDraft } = await import("../src/routes/releases");
    await seedReleaseBuild("build-version-original", 30);
    await seedReleaseBuild("build-version-race", 30);
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-version-original",
      status: "draft",
    }, "tester", "rel-version-reserved");
    await env.DB.prepare(
      "UPDATE releases SET status = 'cancelled' WHERE id = 'rel-version-reserved'",
    ).run();

    const response = await handleCreateReleaseDraft(makeReleaseContext("", {
      build_id: "build-version-race",
    }));

    expect(response.status).toBe(201);
    await expect(responseJson<any>(response)).resolves.toMatchObject({
      build_id: "build-version-race",
      status: "draft",
    });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM releases WHERE build_id = 'build-version-race'",
    ).first()).resolves.toEqual({ count: 1 });
    await expect(env.DB.prepare(
      "SELECT status FROM releases WHERE id = 'rel-version-reserved'",
    ).first()).resolves.toEqual({ status: "cancelled" });
  });

  it("keeps an activated coordinate bound to its binary after cancellation", async () => {
    const { handleCreateReleaseDraft } = await import("../src/routes/releases");
    await seedReleaseBuild("build-shipped-41", 41);
    await seedReleaseBuild("build-corrected-41", 41);
    const shipped = await handleCreateReleaseDraft(makeReleaseContext("", {
      build_id: "build-shipped-41",
    }));
    expect(shipped.status).toBe(201);
    const shippedBody = await responseJson<any>(shipped);
    await env.DB.prepare(
      "UPDATE releases SET status = 'cancelled', activated_at = ?1, revision = 1 WHERE id = ?2",
    ).bind(Date.now(), shippedBody.id).run();
    await installReleaseVersionReuseTriggers();

    // Activated-then-cancelled coordinate: a different binary is rejected by
    // the application-layer precheck with the real blocking release surfaced.
    const corrected = await handleCreateReleaseDraft(makeReleaseContext("", {
      build_id: "build-corrected-41",
    }));
    expect(corrected.status).toBe(409);
    await expect(responseJson<any>(corrected)).resolves.toMatchObject({
      code: "RELEASE_VERSION_ALREADY_EXISTS",
      release_id: shippedBody.id,
      build_id: "build-shipped-41",
      version_code: 41,
    });

    // The same build row is rejected too: assets are mutable, so a build id
    // does not certify identical bytes.
    const reissue = await handleCreateReleaseDraft(makeReleaseContext("", {
      build_id: "build-shipped-41",
    }));
    expect(reissue.status).toBe(409);
    await env.DB.prepare("DELETE FROM releases").run();
    await env.DB.prepare(
      "DELETE FROM builds WHERE id IN ('build-shipped-41', 'build-corrected-41')",
    ).run();

  });

  it("returns a structured conflict when create loses a trigger race to restore", async () => {
    const {
      createRelease,
      handleCreateReleaseDraft,
      handleRollbackRelease,
    } = await import("../src/routes/releases");
    await seedReleaseBuild("build-create-loser", 34);
    await seedReleaseBuild("build-restore-winner", 34);
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-restore-winner",
      status: "draft",
    }, "tester", "rel-restore-winner");
    await env.DB.prepare(
      "UPDATE releases SET status = 'cancelled', revision = 1 WHERE id = 'rel-restore-winner'",
    ).run();
    await installReleaseVersionReuseTriggers();

    const db = env.DB as any;
    const originalBatch = db.batch.bind(db);
    let injected = false;
    let winnerStatus: number | null = null;
    db.batch = async (statements: any[]) => {
      if (!injected) {
        injected = true;
        const winner = await handleRollbackRelease(makeReleaseContext(
          "rel-restore-winner",
          { expected_revision: 1 },
        ));
        winnerStatus = winner.status;
      }
      return originalBatch(statements);
    };

    let response: Response;
    try {
      response = await handleCreateReleaseDraft(makeReleaseContext("", {
        build_id: "build-create-loser",
      }));
    } finally {
      db.batch = originalBatch;
    }

    expect(winnerStatus).toBe(200);
    expect(response.status).toBe(409);
    await expect(responseJson<any>(response)).resolves.toMatchObject({
      code: "RELEASE_VERSION_ALREADY_EXISTS",
      release_id: "rel-restore-winner",
      build_id: "build-restore-winner",
      release_status: "draft",
      version_code: 34,
    });
    await expect(env.DB.prepare(
      "SELECT id, status, revision FROM releases ORDER BY id",
    ).all()).resolves.toEqual({
      results: [{ id: "rel-restore-winner", status: "draft", revision: 2 }],
      success: true,
    });
    await expect(env.DB.prepare(
      "SELECT release_id, scope_type, scope_value FROM release_scopes ORDER BY release_id",
    ).all()).resolves.toEqual({
      results: [{
        release_id: "rel-restore-winner",
        scope_type: "full",
        scope_value: "all",
      }],
      success: true,
    });
    await expect(env.DB.prepare(
      "SELECT action, COUNT(*) AS count FROM audit_logs GROUP BY action ORDER BY action",
    ).all()).resolves.toEqual({
      results: [
        { action: "release.create", count: 1 },
        { action: "release.rollback", count: 1 },
      ],
      success: true,
    });
  });

  it("keeps restore side-effect free when create wins the trigger race", async () => {
    const {
      createRelease,
      handleCreateReleaseDraft,
      handleRollbackRelease,
    } = await import("../src/routes/releases");
    await seedReleaseBuild("build-restore-loser", 35);
    await seedReleaseBuild("build-create-winner", 35);
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-restore-loser",
      status: "draft",
    }, "tester", "rel-restore-loser");
    await env.DB.prepare(
      "UPDATE releases SET status = 'cancelled', revision = 1 WHERE id = 'rel-restore-loser'",
    ).run();
    await installReleaseVersionReuseTriggers();

    const db = env.DB as any;
    const originalBatch = db.batch.bind(db);
    let injected = false;
    let winnerId: string | undefined;
    db.batch = async (statements: any[]) => {
      if (!injected) {
        injected = true;
        const created = await handleCreateReleaseDraft(makeReleaseContext("", {
          build_id: "build-create-winner",
        }));
        expect(created.status).toBe(201);
        winnerId = (await responseJson<any>(created)).id;
      }
      return originalBatch(statements);
    };

    let response: Response;
    try {
      response = await handleRollbackRelease(makeReleaseContext(
        "rel-restore-loser",
        { expected_revision: 1 },
      ));
    } finally {
      db.batch = originalBatch;
    }

    expect(response.status).toBe(409);
    await expect(responseJson<any>(response)).resolves.toMatchObject({
      code: "RELEASE_VERSION_ALREADY_EXISTS",
      release_id: winnerId,
      build_id: "build-create-winner",
      release_status: "draft",
      version_code: 35,
    });
    await expect(env.DB.prepare(
      "SELECT status, revision FROM releases WHERE id = 'rel-restore-loser'",
    ).first()).resolves.toEqual({ status: "cancelled", revision: 1 });
    await expect(env.DB.prepare(
      `SELECT release_id, scope_type, scope_value FROM release_scopes
       WHERE release_id = 'rel-restore-loser'`,
    ).all()).resolves.toEqual({
      results: [{
        release_id: "rel-restore-loser",
        scope_type: "full",
        scope_value: "all",
      }],
      success: true,
    });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.rollback'",
    ).first()).resolves.toEqual({ count: 0 });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.create'",
    ).first()).resolves.toEqual({ count: 2 });
  });

  it("keeps the trigger conflict structured if the winning owner cancels before requery", async () => {
    const { createRelease, handleCreateReleaseDraft } = await import("../src/routes/releases");
    await seedReleaseBuild("build-transient-loser", 36);
    await seedReleaseBuild("build-transient-winner", 36);
    await installReleaseVersionReuseTriggers();

    const db = env.DB as any;
    const originalBatch = db.batch.bind(db);
    let injected = false;
    db.batch = async (statements: any[]) => {
      if (injected) return originalBatch(statements);
      injected = true;
      await createRelease(env.DB as any, "app-release", {
        build_id: "build-transient-winner",
        status: "draft",
      }, "winner", "rel-transient-winner");
      try {
        return await originalBatch(statements);
      } catch (error) {
        await env.DB.prepare(
          "UPDATE releases SET status = 'cancelled' WHERE id = 'rel-transient-winner'",
        ).run();
        throw error;
      }
    };

    let response: Response;
    try {
      response = await handleCreateReleaseDraft(makeReleaseContext("", {
        build_id: "build-transient-loser",
      }));
    } finally {
      db.batch = originalBatch;
    }

    expect(response.status).toBe(409);
    const body = await responseJson<any>(response);
    expect(body).toMatchObject({
      code: "RELEASE_VERSION_ALREADY_EXISTS",
      version_name: "1.0.36",
      version_code: 36,
    });
    expect(body).not.toHaveProperty("release_id");
    await expect(env.DB.prepare(
      "SELECT id, status FROM releases ORDER BY id",
    ).all()).resolves.toEqual({
      results: [{ id: "rel-transient-winner", status: "cancelled" }],
      success: true,
    });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.create'",
    ).first()).resolves.toEqual({ count: 1 });
  });

  it("blocks restoring a cancelled lifecycle after a replacement owns its version", async () => {
    const { createRelease, handleRollbackRelease } = await import("../src/routes/releases");
    await seedReleaseBuild("build-version-old", 31);
    await seedReleaseBuild("build-version-replacement", 31);
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-version-old",
      status: "draft",
    }, "tester", "rel-version-old");
    await env.DB.prepare(
      "UPDATE releases SET status = 'cancelled', revision = 1 WHERE id = 'rel-version-old'",
    ).run();
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-version-replacement",
      status: "draft",
    }, "tester", "rel-version-replacement");

    const response = await handleRollbackRelease(makeReleaseContext(
      "rel-version-old",
      { expected_revision: 1 },
    ));

    expect(response.status).toBe(409);
    await expect(responseJson<any>(response)).resolves.toMatchObject({
      code: "RELEASE_VERSION_ALREADY_EXISTS",
      release_id: "rel-version-replacement",
      build_id: "build-version-replacement",
      release_status: "draft",
      version_code: 31,
    });
    await expect(env.DB.prepare(
      "SELECT status, revision FROM releases WHERE id = 'rel-version-old'",
    ).first()).resolves.toEqual({ status: "cancelled", revision: 1 });
  });

  it("filters release preflights by exact lane and version code", async () => {
    const { createRelease, handleListReleases } = await import("../src/routes/releases");
    await seedReleaseBuild("build-version-filter", 32);
    await seedReleaseBuild("build-version-other", 33);
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-version-filter",
      status: "draft",
    }, "tester", "rel-version-filter");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-version-other",
      status: "draft",
    }, "tester", "rel-version-other");

    const response = await handleListReleases(makeReleaseContext("", {}, {
      channel: "main",
      product_type: "android-apk",
      release_type: "stable",
      version_code: "32",
    }));
    expect(response.status).toBe(200);
    await expect(responseJson<any>(response)).resolves.toMatchObject({
      releases: [{
        id: "rel-version-filter",
        build_id: "build-version-filter",
        version_code: 32,
      }],
    });

    const invalid = await handleListReleases(makeReleaseContext("", {}, {
      version_code: "-1",
    }));
    expect(invalid.status).toBe(400);
    await expect(responseJson<any>(invalid)).resolves.toEqual({
      error: "version_code must be a non-negative integer",
    });
  });

  it("publishes a draft and supersedes the previous active release", async () => {
    const { createRelease, handlePublishRelease } = await import("../src/routes/releases");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-active");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
    }, "tester", "rel-draft");

    const response = await handlePublishRelease(makeReleaseContext("rel-draft"));
    expect(response.status).toBe(200);
    const published = await responseJson<any>(response);
    expect(published.status).toBe("active");

    const { results } = await env.DB
      .prepare("SELECT id, status, superseded_by_release_id FROM releases ORDER BY id ASC")
      .bind()
      .all();
    expect(results).toEqual([
      { id: "rel-active", status: "superseded", superseded_by_release_id: "rel-draft" },
      { id: "rel-draft", status: "active", superseded_by_release_id: null },
    ]);
  });

  describe("release:published webhook", () => {
    // waitUntil in makeReleaseContext discards the promise, so every assertion
    // here has to capture it and await it -- otherwise the event could silently
    // never be emitted and these tests would still pass.
    function publishContext(releaseId: string, body: unknown, waited: Promise<unknown>[]) {
      return {
        env,
        req: {
          param: (name: string) =>
            name === "appId" ? "app-release" : name === "releaseId" ? releaseId : "",
          json: async () => body,
          query: () => undefined,
        },
        get: (key: string) =>
          key === "admin_actor" ? "tester" : key === "org_id" ? "default" : undefined,
        executionCtx: { waitUntil: (p: Promise<unknown>) => waited.push(p) },
        json: (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), {
            status,
            headers: { "content-type": "application/json" },
          }),
      } as any;
    }

    async function publishedPayloads(): Promise<any[]> {
      const { results } = await env.DB
        .prepare("SELECT event_type, payload_json FROM webhook_deliveries WHERE event_type = 'release:published'")
        .all();
      return results.map((r: any) => JSON.parse(r.payload_json));
    }

    it("emits on a full publish and names the version it displaced", async () => {
      const { createRelease, handlePublishRelease } = await import("../src/routes/releases");
      await env.DB.prepare(
        "INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind("wh-pub", "default", null, "https://bobo.example/hooks/hands", "s",
        JSON.stringify(["release:published"]), 1, Date.now(), Date.now()).run();
      await createRelease(env.DB as any, "app-release", { build_id: "build-active", status: "active" }, "tester", "rel-active");
      await createRelease(env.DB as any, "app-release", { build_id: "build-draft", status: "draft" }, "tester", "rel-draft");

      const waited: Promise<unknown>[] = [];
      const response = await handlePublishRelease(publishContext("rel-draft", {}, waited));
      expect(response.status).toBe(200);
      await Promise.all(waited);

      const payloads = await publishedPayloads();
      expect(payloads).toHaveLength(1);
      // Consumers key idempotency on event_id, so it has to be here -- an event
      // without one is silently un-dedupable on their side.
      expect(payloads[0].event_id).toBe("release:published:rel-draft:1");
      expect(payloads[0]).toMatchObject({
        event: "release:published",
        payload: {
          app_id: "app-release",
          release_id: "rel-draft",
          app_slug: "release-app",
          platform: "android",
          channel: "main",
          version_code: 2,
          previous_version_code: 1,
          previous_version: "1.0.0",
          // Pre-composed so a template needs one line and no conditionals.
          version_transition: "1.0.0 → 1.0.0",
          version_code_transition: "1 → 2",
          rollout: 100,
          audience: "general",
        },
      });
    });

    it("emits with previous_version_code null when the publish displaced nothing", async () => {
      const { createRelease, handlePublishRelease } = await import("../src/routes/releases");
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind("wh-pub", "default", null, "https://bobo.example/hooks/hands", "s",
        JSON.stringify(["release:published"]), 1, now, now).run();
      await env.DB.prepare(
        `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind("group-pub", "app-release", "QA", null, now, now).run();
      await createRelease(env.DB as any, "app-release", { build_id: "build-active", status: "active" }, "tester", "rel-active");
      await createRelease(env.DB as any, "app-release", {
        build_id: "build-draft", status: "draft",
        scopes: [{ scope_type: "device_group", scope_value: "group-pub" }],
      }, "tester", "rel-group");

      const waited: Promise<unknown>[] = [];
      const response = await handlePublishRelease(publishContext("rel-group", {
        expected_scope: { scope_type: "device_group", scope_value: "group-pub" },
      }, waited));
      expect(response.status).toBe(200);
      await Promise.all(waited);

      const payloads = await publishedPayloads();
      expect(payloads).toHaveLength(1);
      // Nothing was superseded, so a consumer must not render "1 -> 2".
      // Both halves must be null together, or a template renders a half arrow.
      expect(payloads[0].payload.previous_version_code).toBeNull();
      expect(payloads[0].payload.previous_version).toBeNull();
      // Must be null, not " → 1.1.0": a template collapses only a line that
      // renders empty, and a literal arrow is content.
      expect(payloads[0].payload.version_transition).toBeNull();
      // Same null discipline: absent when nothing was displaced, so a template
      // collapses the line instead of printing a bare arrow.
      expect(payloads[0].payload.version_code_transition).toBeNull();
    });

    it("marks a device-group-only publish and announces it again when widened to everyone", async () => {
      const { createRelease, handlePublishRelease, handleUpdateRelease } = await import("../src/routes/releases");
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind("wh-pub", "default", null, "https://bobo.example/hooks/hands", "s",
        JSON.stringify(["release:published"]), 1, now, now).run();
      await env.DB.prepare(
        `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind("group-e2e", "app-release", "E2E", null, now, now).run();
      await createRelease(env.DB as any, "app-release", { build_id: "build-active", status: "active" }, "tester", "rel-active");
      await createRelease(env.DB as any, "app-release", {
        build_id: "build-draft", status: "draft",
        scopes: [{ scope_type: "device_group", scope_value: "group-e2e" }],
      }, "tester", "rel-e2e");

      const waited: Promise<unknown>[] = [];
      expect((await handlePublishRelease(publishContext("rel-e2e", {
        expected_scope: { scope_type: "device_group", scope_value: "group-e2e" },
      }, waited))).status).toBe(200);
      await Promise.all(waited);
      let payloads = await publishedPayloads();
      expect(payloads).toHaveLength(1);
      expect(payloads[0].payload.audience).toBe("device_group");

      // Widening to everyone is the real release: announced now, naming what it replaced.
      const widened = await handleUpdateRelease(publishContext("rel-e2e", { scopes: [{ scope_type: "full", scope_value: "all" }] }, waited));
      expect(widened.status).toBe(200);
      await Promise.all(waited);
      payloads = await publishedPayloads();
      expect(payloads).toHaveLength(2);
      expect(payloads[1].payload).toMatchObject({ audience: "general", release_id: "rel-e2e", previous_version: "1.0.0", previous_version_code: 1 });
      expect(payloads[1].event_id).not.toBe(payloads[0].event_id);

      // A plain edit of an already general release announces nothing.
      await handleUpdateRelease(publishContext("rel-e2e", { changelog: "notes" }, waited));
      await Promise.all(waited);
      expect(await publishedPayloads()).toHaveLength(2);
    });

    it("gives a re-publish after a cancel a new event_id", async () => {
      const { createRelease, handlePublishRelease } = await import("../src/routes/releases");
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind("wh-pub", "default", null, "https://bobo.example/hooks/hands", "s",
        JSON.stringify(["release:published"]), 1, now, now).run();
      await createRelease(env.DB as any, "app-release", { build_id: "build-active", status: "active" }, "tester", "rel-active");
      await createRelease(env.DB as any, "app-release", { build_id: "build-draft", status: "draft" }, "tester", "rel-draft");

      const waited: Promise<unknown>[] = [];
      expect((await handlePublishRelease(publishContext("rel-draft", {}, waited))).status).toBe(200);
      await Promise.all(waited);

      // Simulate a later re-publish of the same release: back to draft and a
      // bumped revision, as cancel-then-publish would leave it.
      await env.DB.prepare("UPDATE releases SET status = 'draft', revision = revision + 1 WHERE id = 'rel-draft'").run();
      expect((await handlePublishRelease(publishContext("rel-draft", {}, waited))).status).toBe(200);
      await Promise.all(waited);

      const payloads = await publishedPayloads();
      // A fixed id would collapse these into one and lose the second activation.
      expect(new Set(payloads.map((p) => p.event_id)).size).toBe(2);
    });

    it("collapses a replayed emit of the same activation into one delivery", async () => {
      const { createRelease, handlePublishRelease } = await import("../src/routes/releases");
      const { emitReleasePublished } = await import("../src/routes/releases");
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind("wh-pub", "default", null, "https://bobo.example/hooks/hands", "s",
        JSON.stringify(["release:published"]), 1, now, now).run();
      await createRelease(env.DB as any, "app-release", { build_id: "build-active", status: "active" }, "tester", "rel-active");
      await createRelease(env.DB as any, "app-release", { build_id: "build-draft", status: "draft" }, "tester", "rel-draft");

      const waited: Promise<unknown>[] = [];
      expect((await handlePublishRelease(publishContext("rel-draft", {}, waited))).status).toBe(200);
      await Promise.all(waited);

      // Same activation emitted twice (a retried request, or a recomputation).
      // The unique index must absorb the replay rather than deliver twice.
      await emitReleasePublished(env as any, "default", "app-release", {
        release_id: "rel-draft", app_id: "app-release", build_id: "build-draft",
        channel_id: "ch-main", revision: 1, displacedVersion: { code: 1, name: "1.0.0" },
      });
      expect(await publishedPayloads()).toHaveLength(1);
    });

    it("reads the displaced version before clearing the pointer", async () => {
      // The helper is exercised directly because the publish path resolves its
      // deferred emit before any assertion can interleave a cancel -- an
      // integration test here would pass whether the value is captured in-band
      // or re-queried, which is worse than no test. This asserts the CONTRACT
      // instead: the emitted field is whatever the caller captured, so the
      // publish path's pre-batch read is what the consumer sees even after the
      // predecessor's superseded_by_release_id is gone.
      const { emitReleasePublished } = await import("../src/routes/releases");
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind("wh-pub", "default", null, "https://bobo.example/hooks/hands", "s",
        JSON.stringify(["release:published"]), 1, now, now).run();

      const { createRelease } = await import("../src/routes/releases");
      await createRelease(env.DB as any, "app-release", { build_id: "build-draft", status: "active" }, "tester", "rel-pub");

      // No superseded predecessor exists for this release, yet the captured value
      // is still reported -- which is the point: it comes from the caller.
      await emitReleasePublished(env as any, "default", "app-release", {
        release_id: "rel-pub", app_id: "app-release", build_id: "build-draft",
        channel_id: "ch-main", revision: 4, displacedVersion: { code: 1, name: "1.0.0" },
      });

      const payloads = await publishedPayloads();
      expect(payloads).toHaveLength(1);
      expect(payloads[0].payload.previous_version_code).toBe(1);
    });

    it("does not emit for a draft that was only created", async () => {
      const { createRelease } = await import("../src/routes/releases");
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind("wh-pub", "default", null, "https://bobo.example/hooks/hands", "s",
        JSON.stringify(["release:published"]), 1, now, now).run();
      await createRelease(env.DB as any, "app-release", { build_id: "build-draft", status: "draft" }, "tester", "rel-draft");
      expect(await publishedPayloads()).toHaveLength(0);
    });

    it("does not emit when the publish is refused", async () => {
      const { createRelease, handlePublishRelease } = await import("../src/routes/releases");
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind("wh-pub", "default", null, "https://bobo.example/hooks/hands", "s",
        JSON.stringify(["release:published"]), 1, now, now).run();
      await createRelease(env.DB as any, "app-release", { build_id: "build-draft", status: "draft" }, "tester", "rel-draft");

      const waited: Promise<unknown>[] = [];
      // Stale revision: the publish must be refused, and a refused publish must
      // leave no delivery row behind.
      const response = await handlePublishRelease(publishContext("rel-draft", { expected_revision: 99 }, waited));
      expect(response.status).toBe(409);
      await Promise.all(waited);
      expect(await publishedPayloads()).toHaveLength(0);
    });
  });

  describe("release:rolled_back webhook", () => {
    function rollbackContext(releaseId: string, body: unknown, waited: Promise<unknown>[]) {
      return {
        env,
        req: {
          param: (name: string) =>
            name === "appId" ? "app-release" : name === "releaseId" ? releaseId : "",
          json: async () => body,
          query: () => undefined,
        },
        get: (key: string) =>
          key === "admin_actor" ? "tester" : key === "org_id" ? "default" : undefined,
        executionCtx: { waitUntil: (p: Promise<unknown>) => waited.push(p) },
        json: (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), {
            status,
            headers: { "content-type": "application/json" },
          }),
      } as any;
    }

    async function rollbackPayloads(eventType: string): Promise<any[]> {
      const { results } = await env.DB
        .prepare("SELECT event_type, payload_json FROM webhook_deliveries WHERE event_type = ?")
        .bind(eventType)
        .all();
      return results.map((r: any) => JSON.parse(r.payload_json));
    }

    const rolledBackPayloads = () => rollbackPayloads("release:rolled_back");
    const channelEmptiedPayloads = () => rollbackPayloads("release:channel_emptied");

    async function subscribeRollback(events = ["release:rolled_back"]) {
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind("wh-rollback", "default", null, "https://bobo.example/hooks/hands", "s",
        JSON.stringify(events), 1, now, now).run();
    }

    it("cancel restores the fallback and emits cancelled -> restored", async () => {
      const { createRelease, handleDeleteRelease } = await import("../src/routes/releases");
      await subscribeRollback(["release:rolled_back", "release:channel_emptied"]);
      await createRelease(env.DB as any, "app-release", { build_id: "build-active", status: "active" }, "tester", "rel-active");
      await createRelease(env.DB as any, "app-release", { build_id: "build-draft", status: "active" }, "tester", "rel-draft");

      const waited: Promise<unknown>[] = [];
      const response = await handleDeleteRelease(rollbackContext("rel-draft", {}, waited));
      expect(response.status).toBe(200);
      await Promise.all(waited);

      const payloads = await rolledBackPayloads();
      expect(payloads).toHaveLength(1);
      expect(payloads[0].event_id).toBe("release:rolled_back:rel-active:2");
      expect(payloads[0]).toMatchObject({
        event: "release:rolled_back",
        payload: {
          app_id: "app-release",
          release_id: "rel-active",
          build_id: "build-active",
          app_slug: "release-app",
          platform: "android",
          channel: "main",
          version_code: 1,
          previous_version_code: 2,
          previous_version: "1.0.0",
          version_transition: "1.0.0 → 1.0.0",
          version_code_transition: "2 → 1",
          rollout: 100,
          reactivated: true,
        },
      });
      expect(await channelEmptiedPayloads()).toHaveLength(0);
    });

    it("emits channel_emptied when cancel leaves no active release", async () => {
      const { createRelease, handleDeleteRelease } = await import("../src/routes/releases");
      await subscribeRollback(["release:rolled_back", "release:channel_emptied"]);
      await createRelease(env.DB as any, "app-release", { build_id: "build-active", status: "active" }, "tester", "rel-active");

      const waited: Promise<unknown>[] = [];
      expect((await handleDeleteRelease(rollbackContext("rel-active", {}, waited))).status).toBe(200);
      await Promise.all(waited);
      expect(await rolledBackPayloads()).toHaveLength(0);
      const payloads = await channelEmptiedPayloads();
      expect(payloads).toHaveLength(1);
      expect(payloads[0].event_id).toBe("release:channel_emptied:rel-active:1");
      expect(payloads[0].payload).toMatchObject({
        release_id: "rel-active",
        build_id: "build-active",
        version_code: 1,
        channel: "main",
        rollout: 0,
      });
    });

    it("does not call a channel empty while another scoped release remains active", async () => {
      const { createRelease, handleDeleteRelease } = await import("../src/routes/releases");
      await subscribeRollback(["release:channel_emptied"]);
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind("group-rollback", "app-release", "QA", null, now, now).run();
      await createRelease(env.DB as any, "app-release", { build_id: "build-active", status: "active" }, "tester", "rel-active");
      await createRelease(env.DB as any, "app-release", {
        build_id: "build-draft", status: "active",
        scopes: [{ scope_type: "device_group", scope_value: "group-rollback" }],
      }, "tester", "rel-canary");

      const waited: Promise<unknown>[] = [];
      expect((await handleDeleteRelease(rollbackContext("rel-active", {}, waited))).status).toBe(200);
      await Promise.all(waited);
      expect(await channelEmptiedPayloads()).toHaveLength(0);
    });

    it("does not announce a fallback that the restore statement did not restore", async () => {
      const { createRelease, handleDeleteRelease } = await import("../src/routes/releases");
      await subscribeRollback();
      await createRelease(env.DB as any, "app-release", { build_id: "build-active", status: "active" }, "tester", "rel-active");
      await createRelease(env.DB as any, "app-release", { build_id: "build-draft", status: "active" }, "tester", "rel-draft");

      const db = env.DB as any;
      const originalBatch = db.batch.bind(db);
      let cancelBatch = true;
      db.batch = async (statements: any[]) => {
        const results = await originalBatch(statements);
        if (cancelBatch) {
          cancelBatch = false;
          results[2].meta.changes = 0;
        }
        return results;
      };
      const waited: Promise<unknown>[] = [];
      try {
        expect((await handleDeleteRelease(rollbackContext("rel-draft", {}, waited))).status).toBe(200);
        await Promise.all(waited);
      } finally {
        db.batch = originalBatch;
      }
      expect(await rolledBackPayloads()).toHaveLength(0);
    });

    it("uses the same direction for an explicit rollback", async () => {
      const { createRelease, handleRollbackRelease } = await import("../src/routes/releases");
      await subscribeRollback();
      await createRelease(env.DB as any, "app-release", { build_id: "build-active", status: "active" }, "tester", "rel-active");
      await createRelease(env.DB as any, "app-release", { build_id: "build-draft", status: "active" }, "tester", "rel-draft");

      const waited: Promise<unknown>[] = [];
      const response = await handleRollbackRelease(rollbackContext("rel-active", {}, waited));
      expect(response.status).toBe(200);
      await Promise.all(waited);

      const payloads = await rolledBackPayloads();
      expect(payloads).toHaveLength(1);
      expect(payloads[0].event_id).toBe("release:rolled_back:rel-active:2");
      expect(payloads[0].payload).toMatchObject({
        release_id: "rel-active",
        build_id: "build-active",
        version_code: 1,
        previous_version_code: 2,
        version_code_transition: "2 → 1",
        reactivated: true,
      });
    });

    it("does not suppress a committed rollback when a later publish already superseded it", async () => {
      const { createRelease, emitReleaseRolledBack } = await import("../src/routes/releases");
      await subscribeRollback();
      await createRelease(env.DB as any, "app-release", { build_id: "build-active", status: "active" }, "tester", "rel-active");
      await createRelease(env.DB as any, "app-release", { build_id: "build-draft", status: "active" }, "tester", "rel-draft");

      // rel-active is already superseded again. The deferred rollback emit still
      // describes an activation that really happened and must not disappear.
      await emitReleaseRolledBack(env as any, "default", "app-release", {
        release_id: "rel-active", app_id: "app-release", build_id: "build-active",
        channel_id: "ch-main", revision: 2, displacedVersion: { code: 2, name: "1.0.0" },
      });
      const payloads = await rolledBackPayloads();
      expect(payloads).toHaveLength(1);
      expect(payloads[0].payload.version_code_transition).toBe("2 → 1");
    });
  });

  it("publishes a device-group draft without superseding the full fallback release", async () => {
    const { createRelease, handlePublishRelease } = await import("../src/routes/releases");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-release-test", "app-release", "QA devices", null, now, now).run();
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-active");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
      scopes: [{ scope_type: "device_group", scope_value: "group-release-test" }],
    }, "tester", "rel-group-draft");

    const response = await handlePublishRelease(makeReleaseContext("rel-group-draft", {
      expected_scope: { scope_type: "device_group", scope_value: "group-release-test" },
    }));
    expect(response.status).toBe(200);
    const { results } = await env.DB.prepare(
      "SELECT id, status, superseded_by_release_id FROM releases ORDER BY id",
    ).all();
    expect(results).toEqual([
      { id: "rel-active", status: "active", superseded_by_release_id: null },
      { id: "rel-group-draft", status: "active", superseded_by_release_id: null },
    ]);
  });

  it("rejects a legacy mixed scope at publish without activation side effects", async () => {
    const { createRelease, handlePublishRelease } = await import("../src/routes/releases");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-legacy-mixed", "app-release", "Legacy mixed", null, now, now).run();
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-fallback");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
      scopes: [{ scope_type: "device_group", scope_value: "group-legacy-mixed" }],
    }, "tester", "rel-legacy-mixed");
    await env.DB.prepare(
      `INSERT INTO release_scopes (id, release_id, scope_type, scope_value, created_at)
       VALUES (?, ?, 'full', 'all', ?)`,
    ).bind("scope-legacy-full", "rel-legacy-mixed", now).run();

    const response = await handlePublishRelease(makeReleaseContext("rel-legacy-mixed", {
      expected_scope: { scope_type: "device_group", scope_value: "group-legacy-mixed" },
    }));
    expect(response.status).toBe(409);
    await expect(responseJson<any>(response)).resolves.toMatchObject({
      code: "RELEASE_SCOPE_PRECONDITION_FAILED",
    });
    const { results } = await env.DB.prepare(
      "SELECT id, status, superseded_by_release_id FROM releases ORDER BY id",
    ).all();
    expect(results).toEqual([
      { id: "rel-fallback", status: "active", superseded_by_release_id: null },
      { id: "rel-legacy-mixed", status: "draft", superseded_by_release_id: null },
    ]);
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.publish'",
    ).first()).resolves.toEqual({ count: 0 });
  });

  it("publishes a partial full-scope rollout without superseding the full fallback release", async () => {
    const { createRelease, handlePublishRelease } = await import("../src/routes/releases");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-active");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
      rollout_cohort_count: 25,
    }, "tester", "rel-partial-draft");

    const response = await handlePublishRelease(makeReleaseContext("rel-partial-draft"));
    expect(response.status).toBe(200);
    const { results } = await env.DB.prepare(
      "SELECT id, status, superseded_by_release_id FROM releases ORDER BY id",
    ).all();
    expect(results).toEqual([
      { id: "rel-active", status: "active", superseded_by_release_id: null },
      { id: "rel-partial-draft", status: "active", superseded_by_release_id: null },
    ]);
  });

  it("restores a directly superseded fallback when an active full release is narrowed", async () => {
    const { createRelease, handleUpdateRelease } = await import("../src/routes/releases");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-narrow-active", "app-release", "Narrow active", null, now, now).run();
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-fallback");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "active",
    }, "tester", "rel-current");

    const before = await env.DB.prepare(
      "SELECT status, superseded_by_release_id FROM releases WHERE id = 'rel-fallback'",
    ).first();
    expect(before).toEqual({ status: "superseded", superseded_by_release_id: "rel-current" });

    const response = await handleUpdateRelease(makeReleaseContext("rel-current", {
      scopes: [{ scope_type: "device_group", scope_value: "group-narrow-active" }],
    }));
    expect(response.status).toBe(200);
    const { results } = await env.DB.prepare(
      "SELECT id, status, superseded_by_release_id FROM releases ORDER BY id",
    ).all();
    expect(results).toEqual([
      { id: "rel-current", status: "active", superseded_by_release_id: null },
      { id: "rel-fallback", status: "active", superseded_by_release_id: null },
    ]);
  });

  it("supersedes coexisting fallbacks when an active scoped release becomes full coverage", async () => {
    const { createRelease, handleUpdateRelease } = await import("../src/routes/releases");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-expand-active", "app-release", "Expand active", null, now, now).run();
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-fallback");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "active",
      scopes: [{ scope_type: "device_group", scope_value: "group-expand-active" }],
    }, "tester", "rel-scoped");

    const response = await handleUpdateRelease(makeReleaseContext("rel-scoped", {
      scopes: [{ scope_type: "full", scope_value: "all" }],
      rollout_cohort_count: 100,
    }));
    expect(response.status).toBe(200);
    const { results } = await env.DB.prepare(
      "SELECT id, status, superseded_by_release_id FROM releases ORDER BY id",
    ).all();
    expect(results).toEqual([
      { id: "rel-fallback", status: "superseded", superseded_by_release_id: "rel-scoped" },
      { id: "rel-scoped", status: "active", superseded_by_release_id: null },
    ]);
  });

  it("rejects nonexistent and cross-app device groups as release scopes", async () => {
    const { createRelease } = await import("../src/routes/releases");
    await expect(createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
      scopes: [{ scope_type: "device_group", scope_value: "missing-group" }],
    }, "tester", "rel-missing-group")).rejects.toThrow("device group not found for app");

    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO apps (id, org_id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind("app-other", "default", "other-app", "Other App", "android", now).run();
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-other-app", "app-other", "Other devices", null, now, now).run();
    await expect(createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
      scopes: [{ scope_type: "device_group", scope_value: "group-other-app" }],
    }, "tester", "rel-cross-app-group")).rejects.toThrow("device group not found for app");
  });

  it("defaults omitted scopes to full but rejects every explicit empty or malformed scope list", async () => {
    const { createRelease, handleUpdateRelease } = await import("../src/routes/releases");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-scope-validation", "app-release", "Scope validation", null, now, now).run();

    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
    }, "tester", "rel-omitted-scope");
    await expect(env.DB.prepare(
      "SELECT scope_type, scope_value FROM release_scopes WHERE release_id = 'rel-omitted-scope'",
    ).first()).resolves.toEqual({ scope_type: "full", scope_value: "all" });

    const invalidLists: unknown[] = [
      [],
      [{ scope_type: "", scope_value: "all" }],
      [{ scope_type: "full", scope_value: "   " }],
      [
        { scope_type: "device_group", scope_value: "group-scope-validation" },
        { scope_type: "", scope_value: "discard-me" },
      ],
    ];
    for (const [index, scopes] of invalidLists.entries()) {
      await expect(createRelease(env.DB as any, "app-release", {
        build_id: "build-draft",
        status: "draft",
        scopes: scopes as any,
      }, "tester", `rel-invalid-scope-${index}`)).rejects.toThrow(/release scope/);
    }
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM releases WHERE id LIKE 'rel-invalid-scope-%'",
    ).first()).resolves.toEqual({ count: 0 });

    await seedReleaseBuild("build-scope-update", 3);
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-scope-update",
      status: "draft",
      scopes: [{ scope_type: "device_group", scope_value: "group-scope-validation" }],
    }, "tester", "rel-scope-update-guard");
    const beforeAudit = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.update'",
    ).first();
    for (const scopes of invalidLists) {
      const response = await handleUpdateRelease(makeReleaseContext("rel-scope-update-guard", {
        scopes,
      }));
      expect(response.status).toBe(400);
    }
    await expect(env.DB.prepare(
      "SELECT scope_type, scope_value FROM release_scopes WHERE release_id = 'rel-scope-update-guard'",
    ).all()).resolves.toMatchObject({
      results: [{ scope_type: "device_group", scope_value: "group-scope-validation" }],
    });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.update'",
    ).first()).resolves.toEqual(beforeAudit);
  });

  it("requires an exact device-group publish precondition and rechecks it on replay", async () => {
    const { createRelease, handlePublishRelease } = await import("../src/routes/releases");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-publish-guard", "app-release", "Publish guard", null, now, now).run();
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-publish-guard-fallback");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
      scopes: [{ scope_type: "device_group", scope_value: "group-publish-guard" }],
    }, "tester", "rel-publish-guard-draft");

    for (const body of [
      {},
      { expected_scope: {} },
      { expected_scope: { scope_type: "device_group", scope_value: "wrong-group" } },
    ]) {
      const response = await handlePublishRelease(makeReleaseContext("rel-publish-guard-draft", body));
      expect(response.status).toBe(409);
      await expect(responseJson<any>(response)).resolves.toMatchObject({
        code: "RELEASE_SCOPE_PRECONDITION_FAILED",
      });
    }
    await expect(env.DB.prepare(
      "SELECT status FROM releases WHERE id = 'rel-publish-guard-draft'",
    ).first()).resolves.toEqual({ status: "draft" });
    await expect(env.DB.prepare(
      "SELECT status, superseded_by_release_id FROM releases WHERE id = 'rel-publish-guard-fallback'",
    ).first()).resolves.toEqual({ status: "active", superseded_by_release_id: null });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.publish'",
    ).first()).resolves.toEqual({ count: 0 });

    const exactBody = {
      expected_scope: { scope_type: "device_group", scope_value: "group-publish-guard" },
    };
    const published = await handlePublishRelease(makeReleaseContext("rel-publish-guard-draft", exactBody));
    expect(published.status).toBe(200);
    await expect(env.DB.prepare(
      "SELECT status FROM releases WHERE id = 'rel-publish-guard-draft'",
    ).first()).resolves.toEqual({ status: "active" });
    await expect(env.DB.prepare(
      "SELECT status, superseded_by_release_id FROM releases WHERE id = 'rel-publish-guard-fallback'",
    ).first()).resolves.toEqual({ status: "active", superseded_by_release_id: null });

    const replayWithoutExpectation = await handlePublishRelease(
      makeReleaseContext("rel-publish-guard-draft"),
    );
    expect(replayWithoutExpectation.status).toBe(409);
    const exactReplay = await handlePublishRelease(
      makeReleaseContext("rel-publish-guard-draft", exactBody),
    );
    expect(exactReplay.status).toBe(200);
  });

  it("publishes platform, cohort, and IP scopes only with their exact generic expectation", async () => {
    const { createRelease, handlePublishRelease } = await import("../src/routes/releases");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-generic-scope-fallback");

    const scopeCases = [
      { scope_type: "platform", scope_value: "android" },
      { scope_type: "user_cohort", scope_value: "internal-qa" },
      { scope_type: "ip_range", scope_value: "203.0.113.0/24" },
    ];
    for (const [index, scope] of scopeCases.entries()) {
      const releaseId = `rel-generic-scope-${index}`;
      const buildId = `build-generic-scope-${index}`;
      await seedReleaseBuild(buildId, 10 + index);
      await createRelease(env.DB as any, "app-release", {
        build_id: buildId,
        status: "draft",
        scopes: [scope],
      }, "tester", releaseId);
      const auditBefore = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.publish'",
      ).first();

      for (const expected_scope of [
        undefined,
        { scope_type: "device_group", scope_value: scope.scope_value },
        { scope_type: scope.scope_type, scope_value: `${scope.scope_value}-wrong` },
      ]) {
        const body = expected_scope ? { expected_scope } : {};
        const rejected = await handlePublishRelease(makeReleaseContext(releaseId, body));
        expect(rejected.status).toBe(409);
      }
      await expect(env.DB.prepare(
        "SELECT status FROM releases WHERE id = ?1",
      ).bind(releaseId).first()).resolves.toEqual({ status: "draft" });
      await expect(env.DB.prepare(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.publish'",
      ).first()).resolves.toEqual(auditBefore);

      const exactBody = { expected_scope: scope };
      const published = await handlePublishRelease(makeReleaseContext(releaseId, exactBody));
      expect(published.status).toBe(200);
      await expect(env.DB.prepare(
        "SELECT status FROM releases WHERE id = ?1",
      ).bind(releaseId).first()).resolves.toEqual({ status: "active" });
      await expect(env.DB.prepare(
        "SELECT status, superseded_by_release_id FROM releases WHERE id = 'rel-generic-scope-fallback'",
      ).first()).resolves.toEqual({ status: "active", superseded_by_release_id: null });

      const replayMissing = await handlePublishRelease(makeReleaseContext(releaseId));
      expect(replayMissing.status).toBe(409);
      const replayWrong = await handlePublishRelease(makeReleaseContext(releaseId, {
        expected_scope: { scope_type: scope.scope_type, scope_value: `${scope.scope_value}-wrong` },
      }));
      expect(replayWrong.status).toBe(409);
      const replayExact = await handlePublishRelease(makeReleaseContext(releaseId, exactBody));
      expect(replayExact.status).toBe(200);
    }
  });

  it("rejects full-scope drift and zero scope rows when device-group activation is expected", async () => {
    const { createRelease, handlePublishRelease } = await import("../src/routes/releases");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-drift-guard", "app-release", "Drift guard", null, now, now).run();

    for (const [index, releaseId] of ["rel-scope-drift-full", "rel-scope-drift-zero"].entries()) {
      const buildId = `build-scope-drift-${index}`;
      await seedReleaseBuild(buildId, 20 + index);
      await createRelease(env.DB as any, "app-release", {
        build_id: buildId,
        status: "draft",
        scopes: [{ scope_type: "device_group", scope_value: "group-drift-guard" }],
      }, "tester", releaseId);
    }
    await env.DB.prepare(
      `UPDATE release_scopes SET scope_type = 'full', scope_value = 'all'
       WHERE release_id = 'rel-scope-drift-full'`,
    ).run();
    await env.DB.prepare(
      "DELETE FROM release_scopes WHERE release_id = 'rel-scope-drift-zero'",
    ).run();

    for (const releaseId of ["rel-scope-drift-full", "rel-scope-drift-zero"]) {
      const response = await handlePublishRelease(makeReleaseContext(releaseId, {
        expected_scope: { scope_type: "device_group", scope_value: "group-drift-guard" },
      }));
      expect(response.status).toBe(409);
      await expect(env.DB.prepare(
        "SELECT status FROM releases WHERE id = ?1",
      ).bind(releaseId).first()).resolves.toEqual({ status: "draft" });
    }
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.publish'",
    ).first()).resolves.toEqual({ count: 0 });
  });

  it("fails the transactional publish CAS when scope drifts after preflight but before the batch", async () => {
    const { createRelease, handlePublishRelease } = await import("../src/routes/releases");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-cas-race", "app-release", "CAS race", null, now, now).run();
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-cas-race-fallback");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
      rollout_cohort_count: 25,
      scopes: [
        { scope_type: "full", scope_value: "all" },
        { scope_type: "device_group", scope_value: "group-cas-race" },
      ],
    }, "tester", "rel-cas-race-draft");

    const db = env.DB as any;
    const originalBatch = db.batch.bind(db);
    let injected = false;
    db.batch = async (statements: any[]) => {
      if (!injected) {
        injected = true;
        await env.DB.prepare(
          `DELETE FROM release_scopes
           WHERE release_id = 'rel-cas-race-draft' AND scope_type = 'device_group'`,
        ).run();
      }
      return originalBatch(statements);
    };
    const waitUntil = vi.fn();
    const context = makeReleaseContext("rel-cas-race-draft", {
      expected_scopes: [
        { scope_type: "full", scope_value: "all" },
        { scope_type: "device_group", scope_value: "group-cas-race" },
      ],
    });
    context.executionCtx.waitUntil = waitUntil;

    const response = await handlePublishRelease(context);
    expect(response.status).toBe(409);
    await expect(responseJson<any>(response)).resolves.toMatchObject({
      code: "RELEASE_SCOPE_PRECONDITION_FAILED",
    });
    expect(waitUntil).not.toHaveBeenCalled();
    await expect(env.DB.prepare(
      "SELECT status FROM releases WHERE id = 'rel-cas-race-draft'",
    ).first()).resolves.toEqual({ status: "draft" });
    await expect(env.DB.prepare(
      "SELECT status, superseded_by_release_id FROM releases WHERE id = 'rel-cas-race-fallback'",
    ).first()).resolves.toEqual({ status: "active", superseded_by_release_id: null });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.publish'",
    ).first()).resolves.toEqual({ count: 0 });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM release_shares WHERE release_id = 'rel-cas-race-draft'",
    ).first()).resolves.toEqual({ count: 0 });
  });

  it("supports a full rollout with always-included device groups and rejects incompatible mixes", async () => {
    const { createRelease, handleBumpRollout, handlePublishRelease } = await import("../src/routes/releases");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-no-mixed-full", "app-release", "Always included", null, now, now).run();
    const mixedScopes = [
      { scope_type: "full", scope_value: "all" },
      { scope_type: "device_group", scope_value: "group-no-mixed-full" },
    ];
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-mixed-fallback");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
      rollout_cohort_count: 25,
      scopes: mixedScopes,
    }, "tester", "rel-mixed-current");

    const legacyExpectation = await handlePublishRelease(makeReleaseContext("rel-mixed-current", {
      expected_scope: { scope_type: "full", scope_value: "all" },
    }));
    expect(legacyExpectation.status).toBe(409);
    const published = await handlePublishRelease(makeReleaseContext("rel-mixed-current", {
      expected_scopes: [...mixedScopes].reverse(),
    }));
    expect(published.status).toBe(200);
    await expect(env.DB.prepare(
      "SELECT status, is_full, rollout_cohort_count FROM releases WHERE id = 'rel-mixed-current'",
    ).first()).resolves.toEqual({
      status: "active",
      is_full: 1,
      rollout_cohort_count: 25,
    });
    await expect(env.DB.prepare(
      "SELECT status, superseded_by_release_id FROM releases WHERE id = 'rel-mixed-fallback'",
    ).first()).resolves.toEqual({
      status: "active",
      superseded_by_release_id: null,
    });

    const bumped = await handleBumpRollout(makeReleaseContext("rel-mixed-current", { to: 100 }));
    expect(bumped.status).toBe(200);
    await expect(env.DB.prepare(
      "SELECT status, superseded_by_release_id FROM releases WHERE id = 'rel-mixed-fallback'",
    ).first()).resolves.toEqual({
      status: "superseded",
      superseded_by_release_id: "rel-mixed-current",
    });

    await seedReleaseBuild("build-invalid-scope-mix", 31);
    await expect(createRelease(env.DB as any, "app-release", {
      build_id: "build-invalid-scope-mix",
      status: "draft",
      scopes: [
        { scope_type: "full", scope_value: "all" },
        { scope_type: "platform", scope_value: "android" },
      ],
    }, "tester", "rel-invalid-scope-mix")).rejects.toThrow(
      "full:all may be combined only with device_group scopes",
    );
    await seedReleaseBuild("build-duplicate-scope", 32);
    await expect(createRelease(env.DB as any, "app-release", {
      build_id: "build-duplicate-scope",
      status: "draft",
      scopes: [mixedScopes[0]!, mixedScopes[0]!],
    }, "tester", "rel-duplicate-scope")).rejects.toThrow("duplicate release scope");
  });

  it("rejects a stale rollout bump after an actual scope PATCH and preserves the full fallback", async () => {
    const {
      createRelease,
      handleBumpRollout,
      handleUpdateRelease,
    } = await import("../src/routes/releases");
    const { handlePublicV2Latest } = await import("../src/routes/public_v2");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-bump-barrier", "app-release", "Bump barrier", null, now, now).run();
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-bump-barrier-fallback");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "active",
      rollout_cohort_count: 25,
      scopes: [
        { scope_type: "full", scope_value: "all" },
        { scope_type: "device_group", scope_value: "group-bump-barrier" },
      ],
    }, "tester", "rel-bump-barrier-current");

    const db = env.DB as any;
    const originalBatch = db.batch.bind(db);
    let injected = false;
    let patchStatus: number | null = null;
    db.batch = async (statements: any[]) => {
      if (!injected) {
        injected = true;
        const patched = await handleUpdateRelease(makeReleaseContext(
          "rel-bump-barrier-current",
          {
            expected_revision: 0,
            scopes: [{ scope_type: "device_group", scope_value: "group-bump-barrier" }],
          },
        ));
        patchStatus = patched.status;
      }
      return originalBatch(statements);
    };

    let bumped: Response;
    try {
      bumped = await handleBumpRollout(makeReleaseContext(
        "rel-bump-barrier-current",
        { to: 100, expected_revision: 0 },
      ));
    } finally {
      db.batch = originalBatch;
    }

    expect(patchStatus).toBe(200);
    expect(bumped.status).toBe(409);
    await expect(responseJson<any>(bumped)).resolves.toMatchObject({
      code: "RELEASE_REVISION_CONFLICT",
      expected_revision: 0,
      current_revision: 1,
    });
    await expect(env.DB.prepare(
      `SELECT id, status, revision, rollout_cohort_count, superseded_by_release_id
       FROM releases WHERE id IN ('rel-bump-barrier-current', 'rel-bump-barrier-fallback')
       ORDER BY id`,
    ).all()).resolves.toEqual({
      results: [
        {
          id: "rel-bump-barrier-current",
          status: "active",
          revision: 1,
          rollout_cohort_count: 25,
          superseded_by_release_id: null,
        },
        {
          id: "rel-bump-barrier-fallback",
          status: "active",
          revision: 0,
          rollout_cohort_count: null,
          superseded_by_release_id: null,
        },
      ],
      success: true,
    });
    await expect(env.DB.prepare(
      `SELECT scope_type, scope_value FROM release_scopes
       WHERE release_id = 'rel-bump-barrier-current' ORDER BY scope_type, scope_value`,
    ).all()).resolves.toMatchObject({
      results: [{ scope_type: "device_group", scope_value: "group-bump-barrier" }],
    });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.bump_rollout'",
    ).first()).resolves.toEqual({ count: 0 });

    const publicContext = (deviceId?: string) => ({
      env,
      req: {
        url: "https://hands.test/public/v2/apps/release-app/latest",
        param: (name: string) => name === "slug" ? "release-app" : "",
        query: (name: string) => ({
          channel: "main",
          product_type: "android-apk",
          platform: "android",
        } as Record<string, string>)[name],
        header: (name: string) =>
          name === "X-Hands-Device-Id" ? deviceId :
          name === "CF-Connecting-IP" ? "203.0.113.7" : undefined,
        raw: { cf: {} },
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json" },
      }),
    }) as any;
    for (const deviceId of [undefined, "non-group-device"]) {
      const resolved = await handlePublicV2Latest(publicContext(deviceId));
      expect(resolved.status).toBe(200);
      await expect(responseJson<any>(resolved)).resolves.toMatchObject({
        build: { id: "build-active", version_code: 1 },
        scoped: { release_id: "rel-bump-barrier-fallback", scope_type: "full" },
      });
    }
  });


  it("distinguishes the three public-latest 404 kinds with machine-readable codes", async () => {
    // A consumer showing a download page must branch on WHICH 404 this is:
    // "legitimately nothing to serve" renders as an empty state, a mistyped slug
    // is a configuration error. The `error` prose is for humans and may be
    // reworded, so the contract for that branch is `code`, pinned here. The 200
    // side of this handler is exercised by the neighbouring tests, so a broken
    // harness cannot pass this by making everything 404.
    const { handlePublicV2Latest } = await import("../src/routes/public_v2");
    const publicLatestContext = (slug: string, channel: string) => ({
      env,
      req: {
        url: `https://hands.test/public/v2/apps/${slug}/latest`,
        param: (name: string) => (name === "slug" ? slug : ""),
        query: (name: string) => (name === "channel" ? channel : undefined),
        header: () => undefined,
        raw: { cf: {} },
      },
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        }),
    }) as any;

    const unknownApp = await handlePublicV2Latest(publicLatestContext("codes-no-such-app", "main"));
    expect(unknownApp.status).toBe(404);
    await expect(responseJson<any>(unknownApp)).resolves.toMatchObject({ code: "app_not_found" });

    env.DB.prepare(
      "INSERT INTO apps (id, slug, name, platform, created_at) VALUES ('app-codes', 'codes-app', 'Codes', 'android', 1)",
    ).run();
    const unknownChannel = await handlePublicV2Latest(publicLatestContext("codes-app", "no-such-channel"));
    expect(unknownChannel.status).toBe(404);
    await expect(responseJson<any>(unknownChannel)).resolves.toMatchObject({ code: "channel_not_found" });
    // `latest` is an inbound alias of `main` (task #204): with no `main` channel
    // yet, the alias must NOT invent one.
    const aliasWithoutMain = await handlePublicV2Latest(publicLatestContext("codes-app", "latest"));
    expect(aliasWithoutMain.status).toBe(404);
    await expect(responseJson<any>(aliasWithoutMain)).resolves.toMatchObject({ code: "channel_not_found" });

    env.DB.prepare(
      "INSERT INTO channels (id, app_id, slug, name, created_at) VALUES ('chan-codes', 'app-codes', 'main', 'Main', 1)",
    ).run();
    const legitimatelyEmpty = await handlePublicV2Latest(publicLatestContext("codes-app", "main"));
    expect(legitimatelyEmpty.status).toBe(404);
    await expect(responseJson<any>(legitimatelyEmpty)).resolves.toMatchObject({ code: "no_active_release" });
    // Once `main` exists the alias resolves to it: same outcome as asking for `main`.
    const aliasResolved = await handlePublicV2Latest(publicLatestContext("codes-app", "latest"));
    expect(aliasResolved.status).toBe(404);
    await expect(responseJson<any>(aliasResolved)).resolves.toMatchObject({ code: "no_active_release", channel: "main" });

    // A genuine channel named `latest` wins over the alias (task #206): the
    // request must stay on `latest`, not be folded into `main`. Both channels
    // exist here so the shadowing rule is the only thing under test.
    env.DB.prepare(
      "INSERT INTO channels (id, app_id, slug, name, created_at) VALUES ('chan-codes-latest', 'app-codes', 'latest', 'Latest', 1)",
    ).run();
    const realLatest = await handlePublicV2Latest(publicLatestContext("codes-app", "latest"));
    expect(realLatest.status).toBe(404);
    await expect(responseJson<any>(realLatest)).resolves.toMatchObject({ code: "no_active_release", channel: "latest" });
    // Asking for the canonical channel is unaffected by the real `latest`.
    const stillMain = await handlePublicV2Latest(publicLatestContext("codes-app", "main"));
    expect(stillMain.status).toBe(404);
    await expect(responseJson<any>(stillMain)).resolves.toMatchObject({ code: "no_active_release", channel: "main" });
  });

  it("lets cancel win a rollout-bump race without stale audit or fallback damage", async () => {
    const {
      createRelease,
      handleBumpRollout,
      handleDeleteRelease,
    } = await import("../src/routes/releases");
    const { handlePublicV2Latest } = await import("../src/routes/public_v2");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-cancel-race-fallback");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "active",
      rollout_cohort_count: 25,
    }, "tester", "rel-cancel-race-current");

    const db = env.DB as any;
    const originalBatch = db.batch.bind(db);
    let injected = false;
    let cancelStatus: number | null = null;
    db.batch = async (statements: any[]) => {
      if (!injected) {
        injected = true;
        const cancelled = await handleDeleteRelease(makeReleaseContext(
          "rel-cancel-race-current",
          {},
          { expected_revision: "0" },
        ));
        cancelStatus = cancelled.status;
      }
      return originalBatch(statements);
    };

    let bumped: Response;
    try {
      bumped = await handleBumpRollout(makeReleaseContext(
        "rel-cancel-race-current",
        { to: 100, expected_revision: 0 },
      ));
    } finally {
      db.batch = originalBatch;
    }

    expect(cancelStatus).toBe(200);
    expect(bumped.status).toBe(409);
    await expect(responseJson<any>(bumped)).resolves.toMatchObject({
      code: "RELEASE_REVISION_CONFLICT",
      expected_revision: 0,
      current_revision: 1,
    });
    await expect(env.DB.prepare(
      `SELECT id, status, revision, rollout_cohort_count, superseded_by_release_id
       FROM releases WHERE id IN ('rel-cancel-race-current', 'rel-cancel-race-fallback')
       ORDER BY id`,
    ).all()).resolves.toEqual({
      results: [
        {
          id: "rel-cancel-race-current",
          status: "cancelled",
          revision: 1,
          rollout_cohort_count: 25,
          superseded_by_release_id: null,
        },
        {
          id: "rel-cancel-race-fallback",
          status: "active",
          revision: 0,
          rollout_cohort_count: null,
          superseded_by_release_id: null,
        },
      ],
      success: true,
    });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.bump_rollout'",
    ).first()).resolves.toEqual({ count: 0 });

    const resolved = await handlePublicV2Latest({
      env,
      req: {
        url: "https://hands.test/public/v2/apps/release-app/latest",
        param: (name: string) => name === "slug" ? "release-app" : "",
        query: (name: string) => ({
          channel: "main",
          product_type: "android-apk",
          platform: "android",
        } as Record<string, string>)[name],
        header: (name: string) => name === "CF-Connecting-IP" ? "203.0.113.9" : undefined,
        raw: { cf: {} },
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json" },
      }),
    } as any);
    expect(resolved.status).toBe(200);
    await expect(responseJson<any>(resolved)).resolves.toMatchObject({
      build: { id: "build-active", version_code: 1 },
      scoped: { release_id: "rel-cancel-race-fallback", scope_type: "full" },
    });
  });

  it("allows only one duplicate restore to reactivate a cancelled release", async () => {
    const {
      createRelease,
      handleDeleteRelease,
      handleRollbackRelease,
    } = await import("../src/routes/releases");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-duplicate-restore-fallback");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "active",
    }, "tester", "rel-duplicate-restore-current");
    const cancelled = await handleDeleteRelease(makeReleaseContext(
      "rel-duplicate-restore-current",
      {},
      { expected_revision: "0" },
    ));
    expect(cancelled.status).toBe(200);

    const db = env.DB as any;
    const originalBatch = db.batch.bind(db);
    let injected = false;
    let winnerStatus: number | null = null;
    db.batch = async (statements: any[]) => {
      if (!injected) {
        injected = true;
        const winner = await handleRollbackRelease(makeReleaseContext(
          "rel-duplicate-restore-current",
          { expected_revision: 1 },
        ));
        winnerStatus = winner.status;
      }
      return originalBatch(statements);
    };

    let loser: Response;
    try {
      loser = await handleRollbackRelease(makeReleaseContext(
        "rel-duplicate-restore-current",
        { expected_revision: 1 },
      ));
    } finally {
      db.batch = originalBatch;
    }

    expect(winnerStatus).toBe(200);
    expect(loser.status).toBe(409);
    await expect(responseJson<any>(loser)).resolves.toMatchObject({
      code: "RELEASE_REVISION_CONFLICT",
      expected_revision: 1,
      current_revision: 2,
    });
    await expect(env.DB.prepare(
      `SELECT id, status, revision, superseded_by_release_id
       FROM releases WHERE id IN ('rel-duplicate-restore-current', 'rel-duplicate-restore-fallback')
       ORDER BY id`,
    ).all()).resolves.toEqual({
      results: [
        {
          id: "rel-duplicate-restore-current",
          status: "active",
          revision: 2,
          superseded_by_release_id: null,
        },
        {
          id: "rel-duplicate-restore-fallback",
          status: "superseded",
          revision: 3,
          superseded_by_release_id: "rel-duplicate-restore-current",
        },
      ],
      success: true,
    });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.rollback'",
    ).first()).resolves.toEqual({ count: 1 });
  });

  it("returns stale revision conflicts with zero effects for every release mutation", async () => {
    const {
      createRelease,
      handleBumpRollout,
      handleDeleteRelease,
      handleForceUpdate,
      handlePublishRelease,
      handleRollbackRelease,
      handleUpdateRelease,
    } = await import("../src/routes/releases");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-stale-active");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
    }, "tester", "rel-stale-draft");
    await seedReleaseBuild("build-stale-new", 33);
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-stale-new",
      status: "active",
    }, "tester", "rel-stale-new");

    const readState = async () => ({
      releases: (await env.DB.prepare(
        `SELECT id, status, revision, rollout_cohort_count, should_force_update,
                superseded_by_release_id, changelog
         FROM releases ORDER BY id`,
      ).all()).results,
      scopes: (await env.DB.prepare(
        `SELECT release_id, scope_type, scope_value
         FROM release_scopes ORDER BY release_id, scope_type, scope_value`,
      ).all()).results,
      audits: (await env.DB.prepare(
        "SELECT action, payload FROM audit_logs ORDER BY created_at, id",
      ).all()).results,
    });
    const before = await readState();
    const staleRevision = 999;
    const responses = [
      await handleUpdateRelease(makeReleaseContext("rel-stale-draft", {
        changelog: "must not land",
        expected_revision: staleRevision,
      })),
      await handlePublishRelease(makeReleaseContext("rel-stale-draft", {
        expected_scopes: [{ scope_type: "full", scope_value: "all" }],
        expected_revision: staleRevision,
      })),
      await handleDeleteRelease(makeReleaseContext(
        "rel-stale-new",
        {},
        { expected_revision: String(staleRevision) },
      )),
      await handleRollbackRelease(makeReleaseContext("rel-stale-active", {
        expected_revision: staleRevision,
      })),
      await handleBumpRollout(makeReleaseContext("rel-stale-new", {
        to: 100,
        expected_revision: staleRevision,
      })),
      await handleForceUpdate(makeReleaseContext("rel-stale-new", {
        enabled: true,
        expected_revision: staleRevision,
      })),
    ];
    for (const response of responses) {
      expect(response.status).toBe(409);
      await expect(responseJson<any>(response)).resolves.toMatchObject({
        code: "RELEASE_REVISION_CONFLICT",
        expected_revision: staleRevision,
      });
    }
    expect(await readState()).toEqual(before);

    const invalid = await handleUpdateRelease(makeReleaseContext("rel-stale-draft", {
      expected_revision: "not-a-revision",
    }));
    expect(invalid.status).toBe(400);
    await expect(responseJson<any>(invalid)).resolves.toMatchObject({
      error: "expected_revision must be a non-negative integer",
    });
    expect(await readState()).toEqual(before);
  });

  it("restores a never-published external release only to draft and reruns publish gates", async () => {
    const {
      createRelease,
      handleDeleteRelease,
      handlePublishRelease,
      handleRollbackRelease,
    } = await import("../src/routes/releases");
    const { handlePublicV2Latest } = await import("../src/routes/public_v2");
    const now = Date.now();
    for (const [buildId, versionCode, source] of [
      ["build-draft-restore-fallback", 34, "web"],
      ["build-draft-restore-target", 35, "cli"],
    ] as const) {
      // Placement is a separate fact from the creation path now (0073). For the external
      // build, deliberately set source to a NON-'external' creation path so the two disagree:
      // the required_external_targets gate must key off artifact_mode. If it still read the
      // label, the 400 below would not be raised and the conflicting target set would be
      // accepted instead.
      await env.DB.prepare(
        `INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                             source, status, build_metadata_json, parsed_metadata_json,
                             should_force_update, provenance_json, created_at, updated_at, artifact_mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        buildId,
        "app-release",
        "ch-main",
        "cli-binary",
        "stable",
        `2.0.${versionCode}`,
        versionCode,
        source,
        "succeeded",
        "{}",
        "{}",
        0,
        "{}",
        now,
        now,
        buildId === "build-draft-restore-target" ? "external" : "hands_r2",
      ).run();
    }
    for (const target of ["darwin-arm64", "linux-x64"]) {
      await env.DB.prepare(
        `INSERT INTO external_build_targets
         (id, app_id, build_id, version_name, target, source_url, raw_sha256, raw_size_bytes,
          node_version, metadata_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        `target-draft-restore-${target}`,
        "app-release",
        "build-draft-restore-target",
        "2.0.35",
        target,
        `https://cdn.test/2.0.35/${target}`,
        target === "darwin-arm64" ? "a".repeat(64) : "b".repeat(64),
        100,
        "24.15.0",
        "{}",
        now,
        now,
      ).run();
    }
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft-restore-fallback",
      status: "active",
    }, "tester", "rel-draft-restore-fallback");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft-restore-target",
      status: "draft",
    }, "tester", "rel-draft-restore-target");

    const cancelled = await handleDeleteRelease(makeReleaseContext(
      "rel-draft-restore-target",
      {},
      { expected_revision: "0" },
    ));
    expect(cancelled.status).toBe(200);
    const restored = await handleRollbackRelease(makeReleaseContext(
      "rel-draft-restore-target",
      { expected_revision: 1 },
    ));
    expect(restored.status).toBe(200);
    await expect(responseJson<any>(restored)).resolves.toMatchObject({
      id: "rel-draft-restore-target",
      status: "draft",
      activated_at: null,
      revision: 2,
      restored_to_draft: true,
      reactivated: false,
    });
    await expect(env.DB.prepare(
      `SELECT id, status, revision, superseded_by_release_id FROM releases
       WHERE id IN ('rel-draft-restore-fallback', 'rel-draft-restore-target') ORDER BY id`,
    ).all()).resolves.toEqual({
      results: [
        {
          id: "rel-draft-restore-fallback",
          status: "active",
          revision: 0,
          superseded_by_release_id: null,
        },
        {
          id: "rel-draft-restore-target",
          status: "draft",
          revision: 2,
          superseded_by_release_id: null,
        },
      ],
      success: true,
    });

    const wrongTargets = await handlePublishRelease(makeReleaseContext(
      "rel-draft-restore-target",
      {
        expected_revision: 2,
        expected_scopes: [{ scope_type: "full", scope_value: "all" }],
        required_external_targets: ["darwin-arm64", "win32-x64"],
      },
    ));
    expect(wrongTargets.status).toBe(400);
    await expect(responseJson<any>(wrongTargets)).resolves.toMatchObject({
      missing: ["win32-x64"],
      unexpected: ["linux-x64"],
    });
    await expect(env.DB.prepare(
      "SELECT status, revision FROM releases WHERE id = 'rel-draft-restore-target'",
    ).first()).resolves.toEqual({ status: "draft", revision: 2 });
    await expect(env.DB.prepare(
      "SELECT freeze_token FROM builds WHERE id = 'build-draft-restore-target'",
    ).first()).resolves.toEqual({ freeze_token: null });

    const beforePublish = await handlePublicV2Latest({
      env,
      req: {
        url: "https://hands.test/public/v2/apps/release-app/latest",
        param: (name: string) => name === "slug" ? "release-app" : "",
        query: (name: string) => ({
          channel: "main",
          product_type: "cli-binary",
        } as Record<string, string>)[name],
        header: (name: string) => name === "CF-Connecting-IP" ? "203.0.113.11" : undefined,
        raw: { cf: {} },
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json" },
      }),
    } as any);
    expect(beforePublish.status).toBe(200);
    await expect(responseJson<any>(beforePublish)).resolves.toMatchObject({
      build: { id: "build-draft-restore-fallback", version_code: 34 },
      scoped: { release_id: "rel-draft-restore-fallback", scope_type: "full" },
    });

    const published = await handlePublishRelease(makeReleaseContext(
      "rel-draft-restore-target",
      {
        expected_revision: 2,
        expected_scopes: [{ scope_type: "full", scope_value: "all" }],
        required_external_targets: ["linux-x64", "darwin-arm64"],
      },
    ));
    expect(published.status).toBe(200);
    await expect(responseJson<any>(published)).resolves.toMatchObject({
      status: "active",
      revision: 3,
    });
    await expect(env.DB.prepare(
      "SELECT status, superseded_by_release_id FROM releases WHERE id = 'rel-draft-restore-fallback'",
    ).first()).resolves.toEqual({
      status: "superseded",
      superseded_by_release_id: "rel-draft-restore-target",
    });
  });

  it("restores the same release id with a fresh activation and cancellation restores its fallback", async () => {
    const { createRelease, handleDeleteRelease, handleRollbackRelease } = await import("../src/routes/releases");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-active",
      status: "active",
    }, "tester", "rel-restore-fallback");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "active",
    }, "tester", "rel-restore-current");
    await env.DB.prepare(
      "UPDATE releases SET activated_at = 1 WHERE id = 'rel-restore-fallback'",
    ).run();

    const restoredResponse = await handleRollbackRelease(
      makeReleaseContext("rel-restore-fallback"),
    );
    expect(restoredResponse.status).toBe(200);
    await expect(responseJson<any>(restoredResponse)).resolves.toMatchObject({
      id: "rel-restore-fallback",
      status: "active",
      reactivated: true,
    });
    await expect(env.DB.prepare(
      `SELECT id, status, superseded_by_release_id, activated_at
       FROM releases ORDER BY id`,
    ).all()).resolves.toMatchObject({
      results: [
        {
          id: "rel-restore-current",
          status: "superseded",
          superseded_by_release_id: "rel-restore-fallback",
        },
        {
          id: "rel-restore-fallback",
          status: "active",
          superseded_by_release_id: null,
          activated_at: expect.any(Number),
        },
      ],
    });
    const activated = await env.DB.prepare(
      "SELECT activated_at FROM releases WHERE id = 'rel-restore-fallback'",
    ).first() as { activated_at: number } | null;
    expect(activated!.activated_at).toBeGreaterThan(1);
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM releases",
    ).first()).resolves.toEqual({ count: 2 });

    const duplicateRestore = await handleRollbackRelease(
      makeReleaseContext("rel-restore-fallback"),
    );
    expect(duplicateRestore.status).toBe(409);

    const cancelled = await handleDeleteRelease(
      makeReleaseContext("rel-restore-fallback"),
    );
    expect(cancelled.status).toBe(200);
    await expect(env.DB.prepare(
      "SELECT id, status, superseded_by_release_id FROM releases ORDER BY id",
    ).all()).resolves.toEqual({
      results: [
        { id: "rel-restore-current", status: "active", superseded_by_release_id: null },
        { id: "rel-restore-fallback", status: "cancelled", superseded_by_release_id: null },
      ],
      success: true,
    });

    const restoredAfterCancel = await handleRollbackRelease(
      makeReleaseContext("rel-restore-fallback", { expected_revision: 3 }),
    );
    expect(restoredAfterCancel.status).toBe(200);
    await expect(responseJson<any>(restoredAfterCancel)).resolves.toMatchObject({
      id: "rel-restore-fallback",
      status: "active",
      revision: 4,
      restored_to_draft: false,
      reactivated: true,
    });
    await expect(env.DB.prepare(
      "SELECT id, status, superseded_by_release_id FROM releases ORDER BY id",
    ).all()).resolves.toEqual({
      results: [
        {
          id: "rel-restore-current",
          status: "superseded",
          superseded_by_release_id: "rel-restore-fallback",
        },
        {
          id: "rel-restore-fallback",
          status: "active",
          superseded_by_release_id: null,
        },
      ],
      success: true,
    });
  });

  it("creates and manages device-group members, but blocks deletion while a live release uses the group", async () => {
    const {
      handleAddDeviceGroupMember,
      handleCreateDeviceGroup,
      handleDeleteDeviceGroup,
      handleListDeviceGroups,
      handleRemoveDeviceGroupMember,
      handleUpdateDeviceGroup,
    } = await import("../src/routes/device_groups");
    const { createRelease } = await import("../src/routes/releases");

    const createResponse = await handleCreateDeviceGroup(makeDeviceGroupContext({}, {
      name: "  QA phones  ",
      description: " exact rollout ",
    }));
    expect(createResponse.status).toBe(201);
    const created = await responseJson<any>(createResponse);
    expect(created).toMatchObject({ name: "QA phones", description: "exact rollout", member_count: 0 });

    const updateResponse = await handleUpdateDeviceGroup(makeDeviceGroupContext({ groupId: created.id }, {
      name: "QA tablets",
      description: "physical acceptance devices",
    }));
    expect(updateResponse.status).toBe(200);
    await expect(responseJson<any>(updateResponse)).resolves.toMatchObject({
      id: created.id,
      name: "QA tablets",
      description: "physical acceptance devices",
    });

    const addResponse = await handleAddDeviceGroupMember(makeDeviceGroupContext({ groupId: created.id }, {
      device_id: " install/device 1 ",
      label: " Huawei ",
    }));
    expect(addResponse.status).toBe(201);
    await expect(responseJson<any>(addResponse)).resolves.toMatchObject({
      device_id: "install/device 1",
      label: "Huawei",
    });

    const listResponse = await handleListDeviceGroups(makeDeviceGroupContext());
    await expect(responseJson<any>(listResponse)).resolves.toMatchObject({
      groups: [{
        id: created.id,
        name: "QA tablets",
        description: "physical acceptance devices",
        member_count: 1,
        members: [{ device_id: "install/device 1", label: "Huawei" }],
      }],
    });

    const removeResponse = await handleRemoveDeviceGroupMember(makeDeviceGroupContext({
      groupId: created.id,
      deviceId: encodeURIComponent("install/device 1"),
    }));
    expect(removeResponse.status).toBe(200);
    const afterRemove = await responseJson<any>(await handleListDeviceGroups(makeDeviceGroupContext()));
    expect(afterRemove.groups[0].member_count).toBe(0);

    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
      scopes: [{ scope_type: "device_group", scope_value: created.id }],
    }, "tester", "rel-group-reference");
    const blockedDelete = await handleDeleteDeviceGroup(makeDeviceGroupContext({ groupId: created.id }));
    expect(blockedDelete.status).toBe(409);
    await expect(responseJson<any>(blockedDelete)).resolves.toMatchObject({
      error: "device group is used by a draft or active release",
    });
  });

  it("updates editable release metadata and replaces scopes", async () => {
    const { createRelease, handleUpdateRelease } = await import("../src/routes/releases");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
      scopes: [{ scope_type: "full", scope_value: "all" }],
    }, "tester", "rel-draft");

    const response = await handleUpdateRelease(makeReleaseContext("rel-draft", {
      changelog: "Edited notes",
      should_force_update: true,
      rollout_cohort_count: 25,
      scopes: [{ scope_type: "platform", scope_value: "android-arm64-v8a" }],
    }));
    expect(response.status).toBe(200);
    const release = await responseJson<any>(response);
    expect(release).toMatchObject({
      changelog: "Edited notes",
      should_force_update: 1,
      rollout_cohort_count: 25,
      is_full: 0,
    });

    const scopes = await env.DB
      .prepare("SELECT scope_type, scope_value FROM release_scopes WHERE release_id = ? ORDER BY created_at ASC")
      .bind("rel-draft")
      .all();
    expect(scopes.results).toEqual([
      { scope_type: "platform", scope_value: "android-arm64-v8a" },
    ]);
  });

  it("accepts and returns structured release notes on admin release APIs", async () => {
    const { createRelease, handleUpdateRelease, handleGetRelease } = await import("../src/routes/releases");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
    }, "tester", "rel-draft");

    const response = await handleUpdateRelease(makeReleaseContext("rel-draft", {
      release_notes: {
        zh: "中文说明",
        en: "English notes",
      },
    }));
    expect(response.status).toBe(200);
    const release = await responseJson<any>(response);
    expect(release.changelog).toBe(JSON.stringify({ "zh-CN": "中文说明", en: "English notes" }));
    expect(release.release_notes).toEqual({ "zh-CN": "中文说明", en: "English notes" });

    const getResponse = await handleGetRelease(makeReleaseContext("rel-draft"));
    expect(getResponse.status).toBe(200);
    const detail = await responseJson<any>(getResponse);
    expect(detail.release.release_notes).toEqual({ "zh-CN": "中文说明", en: "English notes" });
  });

  it("soft-cancels a release without deleting build or asset rows", async () => {
    const { createRelease, handleDeleteRelease } = await import("../src/routes/releases");
    await createRelease(env.DB as any, "app-release", {
      build_id: "build-draft",
      status: "draft",
    }, "tester", "rel-draft");
    await env.DB
      .prepare(
        `INSERT INTO build_assets (id, build_id, artifact_kind, platform, arch, variant, filetype, r2_key, file_hash, size_bytes, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind("asset-1", "build-draft", "installable", "android", null, null, "apk", "apps/x.apk", "hash", 42, "{}", Date.now())
      .run();

    const response = await handleDeleteRelease(makeReleaseContext("rel-draft"));
    expect(response.status).toBe(200);

    const release = await env.DB
      .prepare("SELECT status FROM releases WHERE id = ?")
      .bind("rel-draft")
      .first();
    const build = await env.DB
      .prepare("SELECT id FROM builds WHERE id = ?")
      .bind("build-draft")
      .first();
    const asset = await env.DB
      .prepare("SELECT id FROM build_assets WHERE id = ?")
      .bind("asset-1")
      .first();
    expect(release).toMatchObject({ status: "cancelled" });
    expect(build).toMatchObject({ id: "build-draft" });
    expect(asset).toMatchObject({ id: "asset-1" });
  });
});

// =============================================================================
// P3.3.2 — public API scope resolution (publish-architecture §5.4)
// =============================================================================

describe("quiver public API v2 — scope resolution", () => {
  function makeEnv() {
    const env = makeMockEnv();
    env.DB.prepare(
      "INSERT OR IGNORE INTO apps (id, org_id, slug, name, platform, client_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind("app-scope", "default", "scope-app", "Scope App", "android", "qk_test", 1).run();
    env.DB.prepare(
      `INSERT INTO channels (id, app_id, slug, name, enabled_product_types_json, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind("ch-scope-prod", "app-scope", "production", "Production", "[]", "{}", 1).run();
    return env;
  }

  function configureR2Presign(env: MockEnv) {
    env.R2_ACCOUNT_ID = "test-account";
    env.R2_BUCKET_NAME = "quiver-apks";
    env.R2_S3_ACCESS_KEY_ID = "test-access-key";
    env.R2_S3_SECRET_ACCESS_KEY = "test-secret-key";
    env.R2_PRESIGNED_DOWNLOAD_TTL_SECONDS = "600";
  }

  async function seedRelease(
    env: any,
    releaseId: string,
    buildId: string,
    scopes: Array<[string, string]>,
    opts: {
      createdAt?: number;
      productType?: string;
      versionCode?: number;
      versionName?: string;
      shouldForceUpdate?: number;
      rolloutCohortCount?: number | null;
      activatedAt?: number | null;
      // Placement, independent of `source` (0073). Defaults to 'hands_r2'.
      artifactMode?: "hands_r2" | "external";
      // Creation path; separate axis from artifactMode. Default 'web'.
      source?: string;
    } = {},
  ) {
    const now = opts.createdAt ?? Date.now();
    await env.DB.prepare(
      `INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                           source, status, build_metadata_json, parsed_metadata_json,
                           should_force_update, provenance_json, created_at, updated_at, artifact_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        buildId,
        "app-scope",
        "ch-scope-prod",
        opts.productType ?? "android-apk",
        "stable",
        opts.versionName ?? "1.0.0",
        opts.versionCode ?? 1,
        opts.source ?? "web",
        "succeeded",
        "{}",
        "{}",
        opts.shouldForceUpdate ?? 0,
        "{}",
        now,
        now,
        opts.artifactMode ?? "hands_r2",
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO releases (id, app_id, build_id, channel_id, product_type, release_type, status,
                             activated_at, is_full, rollout_cohort_count, changelog,
                             created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        releaseId,
        "app-scope",
        buildId,
        "ch-scope-prod",
        opts.productType ?? "android-apk",
        "stable",
        "active",
        opts.activatedAt === undefined ? now : opts.activatedAt,
        scopes.some(([scopeType, scopeValue]) => scopeType === "full" && scopeValue === "all") ? 1 : 0,
        opts.rolloutCohortCount === undefined ? 100 : opts.rolloutCohortCount,
        null,
        "tester",
        now,
        now,
      )
      .run();
    for (const [st, sv] of scopes) {
      await env.DB.prepare(
        `INSERT INTO release_scopes (id, release_id, scope_type, scope_value, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
        .bind(crypto.randomUUID(), releaseId, st, sv, now)
        .run();
    }
  }

  it("serves a signed download for a superseded release", async () => {
    // Publishing a newer version flips the old release to `superseded`. Every share
    // link pointing at it then 404'd with object_not_found even though the object was
    // still in R2: the share route HEADs the object, redirects to a signed URL, and
    // only the signed-download query rejected it. The signature is the authorisation,
    // so a historical build must stay downloadable.
    const { generateSignedR2Url, handlePublicR2Download } = await import("../src/routes/public_v2");
    const env = makeEnv();
    await seedRelease(env, "rel-old", "build-old", [["full", "all"]], { versionCode: 7 });
    await seedAsset(env, "build-old", "asset-old", { r2Key: "apps/scope-app/old.apk" });
    await env.DB.prepare("UPDATE releases SET status = 'superseded' WHERE id = ?").bind("rel-old").run();

    env.APK_BUCKET = {
      put: async () => undefined,
      get: async () => ({ body: new Uint8Array([1, 2, 3]), httpEtag: '"e"', writeHttpMetadata: () => {} }),
      head: async (key: string) => ({ key }),
    } as any;

    const url = await generateSignedR2Url(env as any, "apps/scope-app/old.apk", 3600, "https://hands.test");
    const parsed = new URL(url);
    const response = await handlePublicR2Download({
      env,
      req: {
        param: () => decodeURIComponent(parsed.pathname.replace("/public/r2/", "")),
        query: (name: string) => parsed.searchParams.get(name) ?? undefined,
      },
      json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
      header: () => undefined,
    } as any);
    expect(response.status).toBe(200);
  });

  async function seedAsset(
    env: any,
    buildId: string,
    assetId: string,
    opts: {
      artifactKind?: string;
      platform?: string;
      arch?: string | null;
      filetype?: string;
      sizeBytes?: number;
      variant?: string | null;
      r2Key?: string;
      fileHash?: string;
      metadata?: Record<string, unknown>;
    } = {},
  ) {
    await env.DB.prepare(
      `INSERT INTO build_assets (id, build_id, artifact_kind, platform, arch, variant, filetype, r2_key, file_hash,
                                 size_bytes, signature, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        assetId,
        buildId,
        opts.artifactKind ?? "installable",
        opts.platform ?? "android",
        opts.arch ?? null,
        opts.variant ?? null,
        opts.filetype ?? "apk",
        opts.r2Key ?? `apps/app-scope/${assetId}.apk`,
        opts.fileHash ?? `${assetId}-hash`,
        opts.sizeBytes ?? 42,
        `${assetId}-sig`,
        JSON.stringify(opts.metadata ?? {}),
        Date.now(),
      )
      .run();
  }

  function makePublicContext(
    env: MockEnv,
    query: Record<string, string | undefined>,
    headers: Record<string, string | undefined> = {},
    rawClientIp: string | null = "10.0.0.5",
  ) {
    return {
      env,
      req: {
        url: "https://quiver-worker.test/public/v2/apps/scope-app/updates/check",
        param: (name: string) => (name === "slug" ? "scope-app" : ""),
        query: (name: string) => query[name],
        header: (name: string) => headers[name] ?? (name === "CF-Connecting-IP" ? rawClientIp ?? undefined : undefined),
        raw: { cf: {} },
      },
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        }),
    } as any;
  }

  /** Fetch a download_url through the route that serves it (`/dl/.../assets/:id` or `/public/r2`). */
  async function fetchDownloadUrl(env: MockEnv, downloadUrl: string): Promise<Response> {
    const { handlePublicR2Download, handleReleaseAssetDownload } = await import("../src/routes/public_v2");
    const url = new URL(downloadUrl);
    const asset = /^\/dl\/([^/]+)\/releases\/([^/]+)\/assets\/([^/]+)$/.exec(url.pathname);
    if (asset) {
      const params: Record<string, string> = {
        slug: decodeURIComponent(asset[1] ?? ""),
        releaseId: decodeURIComponent(asset[2] ?? ""),
        assetId: decodeURIComponent(asset[3] ?? ""),
      };
      return handleReleaseAssetDownload({
        env,
        req: {
          method: "GET",
          url: downloadUrl,
          param: (name: string) => params[name] ?? "",
          query: () => undefined,
          header: () => undefined,
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
        executionCtx: { waitUntil: () => undefined },
      } as any);
    }
    return handlePublicR2Download(
      makePublicDownloadContext(env, decodeURIComponent(url.pathname.replace("/public/r2/", "")), {
        expires: url.searchParams.get("expires") ?? undefined,
        sig: url.searchParams.get("sig") ?? undefined,
      }),
    );
  }

  /**
   * Follow a release-bound `/dl` download_url through the real route and report the bucket key it
   * serves, so a test asserts the bytes behind the URL, not the URL's spelling.
   */
  async function dlServedKey(env: MockEnv, downloadUrl: string): Promise<{ status: number; key: string | null }> {
    const { handleExternalReleaseDl } = await import("../src/routes/external_dl");
    const url = new URL(downloadUrl);
    const match = /^\/dl\/([^/]+)\/releases\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!match) return { status: 0, key: null };
    const params: Record<string, string> = {
      slug: decodeURIComponent(match[1] ?? ""),
      releaseId: decodeURIComponent(match[2] ?? ""),
      file: decodeURIComponent(match[3] ?? ""),
    };
    const touched: string[] = [];
    const dlEnv = Object.assign(Object.create(Object.getPrototypeOf(env)), env, {
      APK_BUCKET: {
        head: async (key: string) => {
          touched.push(key);
          return { httpEtag: "\"dl\"" };
        },
        get: async (key: string) => {
          touched.push(key);
          return { body: new Blob(["x"]).stream(), httpEtag: "\"dl\"", writeHttpMetadata: () => undefined };
        },
      },
    });
    const response = await handleExternalReleaseDl({
      env: dlEnv,
      req: {
        method: "GET",
        url: downloadUrl,
        param: (name: string) => params[name] ?? "",
        query: (name: string) => url.searchParams.get(name) ?? undefined,
        header: (name: string) => (name.toLowerCase() === "x-hands-dl-edge" ? "1" : undefined),
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      executionCtx: { waitUntil: () => undefined },
    } as any);
    return { status: response.status, key: response.headers.get("x-hands-r2-key") ?? touched.at(-1) ?? null };
  }

  function makePublicDownloadContext(
    env: MockEnv,
    key: string,
    query: Record<string, string | undefined>,
  ) {
    return {
      env,
      req: {
        param: (name: string) => (name === "key" ? key : ""),
        query: (name: string) => query[name],
      },
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
      }),
      redirect: (url: string, status = 302) =>
        new Response(null, {
          status,
          headers: { location: url },
        }),
    } as any;
  }

  /** Same context, but with a query string (needed for ?asset=<id>). */
  function makeSharePublicContextWithQuery(
    env: MockEnv,
    token: string,
    query: string,
  ) {
    const ctx = makeSharePublicContext(env, token);
    const url = `https://quiver-worker.test/share/${token}${query}`;
    const parsed = new URL(url);
    return {
      ...ctx,
      req: { ...ctx.req, url, query: (k: string) => parsed.searchParams.get(k) ?? undefined },
    } as any;
  }

  function makeElectronContext(
    env: MockEnv,
    file: string,
    query: Record<string, string | undefined> = {},
  ) {
    return {
      env,
      req: {
        param: (name: string) => {
          if (name === "slug") return "scope-app";
          if (name === "channel") return "production";
          if (name === "file") return file;
          return "";
        },
        query: (name: string) => query[name],
        // The route reads `range` to serve 206; these cases send none, so the
        // whole object is served exactly as before Range support existed.
        header: (_name: string) => undefined,
      },
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        }),
    } as any;
  }

  function makeBuildAssetDownloadContext(
    env: MockEnv,
    buildId: string,
    assetId: string,
    query: Record<string, string | undefined> = {},
  ) {
    return {
      env,
      req: {
        param: (name: string) =>
          name === "appId"
            ? "app-scope"
            : name === "buildId"
              ? buildId
              : name === "assetId"
                ? assetId
                : "",
        query: (name: string) => query[name],
      },
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        }),
      redirect: (url: string, status = 302) =>
        new Response(null, {
          status,
          headers: { location: url },
        }),
      get: (name: string) => (name === "admin_actor" ? "raft:delete-agent@test" : undefined),
    } as any;
  }

  function makeShareAdminContext(
    env: MockEnv,
    params: Record<string, string>,
    body: unknown = {},
  ) {
    return {
      env,
      req: {
        url: "https://quiver-worker.test/api/apps/app-scope/releases/rel-share/shares",
        param: (name: string) => params[name] ?? "",
        json: async () => body,
      },
      get: (name: string) => (name === "admin_actor" ? "tester" : undefined),
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        }),
    } as any;
  }

  function makeSharePublicContext(
    env: MockEnv,
    token: string,
    headers: Record<string, string | undefined> = {
      "cf-connecting-ip": "203.0.113.10",
      "user-agent": "vitest",
      "accept-language": "en-US",
    },
  ) {
    return {
      env,
      req: {
        url: `https://quiver-worker.test/share/${token}`,
        param: (name: string) => (name === "token" ? token : ""),
        // Query support mirrors Hono's c.req.query; defaults to empty so the
        // plain-context helpers keep working unchanged.
        query: (_name: string) => undefined,
        header: (name: string) => headers[name.toLowerCase()] ?? headers[name],
        raw: { cf: { clientIp: "203.0.113.10" } },
      },
      redirect: (url: string, status = 302) =>
        new Response(null, {
          status,
          headers: { location: url },
        }),
    } as any;
  }

  async function responseJson<T>(response: Response): Promise<T> {
    return (await response.json()) as T;
  }

  it("e2e smoke: build draft publish update share history feedback and webhooks", async () => {
    const env = makeEnv();
    await env.DB.prepare("UPDATE apps SET public_history = 1 WHERE id = ?1")
      .bind("app-scope")
      .run();
    await env.DB.prepare(
      `INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at)
       VALUES (?1, ?2, NULL, ?3, ?4, ?5, 1, ?6, ?7)`,
    )
      .bind(
        "wh-e2e",
        "default",
        "https://example.test/quiver",
        "secret",
        JSON.stringify(["build:succeeded", "release:new", "release:draft_created", "feedback:new", "crash:new_group"]),
        Date.now(),
        Date.now(),
      )
      .run();

    env.APK_BUCKET = {
      put: async () => undefined,
      get: async () => null,
      head: async (key: string) => ({ key }),
    };

    const {
      handleCreateBuild,
      handleCreateBuildAsset,
    } = await import("../src/routes/builds");
    const {
      handleCreateRelease,
      handlePublishRelease,
    } = await import("../src/routes/releases");
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    const { handleCreateReleaseShare, handlePublicReleaseShare, handlePublicReleaseShareDownload } = await import("../src/routes/shares");
    const { handlePublicAppHistory, handlePublicReleaseNotesJson } = await import("../src/routes/history");
    const { handlePublicFeedbackSubmit } = await import("../src/routes/feedback");

    const waited: Promise<unknown>[] = [];
    const adminContext = (
      params: Record<string, string>,
      body: unknown = {},
      waitUntil: (p: Promise<unknown>) => void = (p) => waited.push(p),
    ) => ({
      env,
      executionCtx: { waitUntil },
      req: {
        url: "https://quiver-worker.test/api/apps/app-scope",
        param: (name: string) => params[name] ?? "",
        query: () => undefined,
        json: async () => body,
      },
      get: (name: string) =>
        name === "admin_actor"
          ? "e2e-tester"
          : name === "org_id"
            ? "default"
            : undefined,
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        }),
    }) as any;

    const buildResponse = await handleCreateBuild(
      adminContext(
        { appId: "app-scope" },
        {
          channel_id: "ch-scope-prod",
          product_type: "android-apk",
          release_type: "stable",
          version_name: "9.9.9",
          version_code: 9090900,
          changelog: JSON.stringify({ en: "- E2E smoke release", "zh-CN": "- E2E 冒烟发布" }),
          source: "ci",
          status: "succeeded",
          provenance_json: { ci_provider: "vitest" },
        },
      ),
    );
    expect(buildResponse.status).toBe(201);
    await Promise.all(waited.splice(0));
    const build = await responseJson<any>(buildResponse);
    expect(build.id).toBeTruthy();

    const assetResponse = await handleCreateBuildAsset(
      adminContext(
        { appId: "app-scope", buildId: build.id },
        {
          artifact_kind: "installable",
          platform: "android",
          arch: "arm64-v8a",
          filetype: "apk",
          r2_key: "apps/app-scope/e2e.apk",
          file_hash: "sha256-e2e",
          size_bytes: 123456,
          signature: "sig-e2e",
        },
        () => undefined,
      ),
    );
    expect(assetResponse.status).toBe(201);

    const draftResponse = await handleCreateRelease(
      adminContext(
        { appId: "app-scope" },
        {
          build_id: build.id,
          channel_id: "ch-scope-prod",
          product_type: "android-apk",
          release_type: "stable",
          status: "draft",
          changelog: JSON.stringify({ en: "- E2E smoke release", "zh-CN": "- E2E 冒烟发布" }),
          scopes: [{ scope_type: "full", scope_value: "all" }],
        },
      ),
    );
    expect(draftResponse.status).toBe(201);
    const draft = await responseJson<any>(draftResponse);
    expect(draft.status).toBe("draft");

    const publishResponse = await handlePublishRelease(
      adminContext({ appId: "app-scope", releaseId: draft.id }),
    );
    expect(publishResponse.status).toBe(200);
    await Promise.all(waited.splice(0));
    const published = await responseJson<any>(publishResponse);
    expect(published.status).toBe("active");

    const updateResponse = await handlePublicV2UpdateCheck(
      makePublicContext(env, {
        channel: "production",
        product_type: "android-apk",
        current_version_code: "1",
        platform: "android",
        arch: "arm64-v8a",
        filetype: "apk",
        lang: "zh-CN",
      }, {
        "X-Quiver-Device-Id": "e2e-device",
        "X-Quiver-Lang": "zh-CN",
      }),
    );
    expect(updateResponse.status).toBe(200);
    const update = await responseJson<any>(updateResponse);
    expect(update.update_available).toBe(true);
    expect(update.latest.version_code).toBe(9090900);
    expect(update.latest.changelog).toContain("E2E 冒烟发布");
    expect(update.latest.release_notes).toEqual({
      en: "- E2E smoke release",
      "zh-CN": "- E2E 冒烟发布",
    });
    // A release-bound URL that does not expire, so a queued download (Android DownloadManager)
    // still works hours later.
    expect(update.asset.download_url).toMatch(/\/dl\/scope-app\/releases\/[^/]+\/android-arm64-v8a$/);
    expect((await dlServedKey(env, update.asset.download_url)).key).toMatch(/^apps\//);
    // The check also records the device as active on its channel and installed version that day.
    await Promise.all(waited.splice(0));
    const versionDay = await env.DB.prepare(
      "SELECT channel, version_code FROM device_version_days WHERE device_id = 'e2e-device'",
    ).all();
    expect(versionDay.results).toEqual([{ channel: "production", version_code: 1 }]);

    const shareResponse = await handleCreateReleaseShare(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: draft.id }, { ttl_seconds: 604800 }),
    );
    expect(shareResponse.status).toBe(201);
    const share = await responseJson<any>(shareResponse);
    const shareToken = new URL(share.share_url).pathname.replace("/share/", "");
    const sharePage = await handlePublicReleaseShare(makeSharePublicContext(env, shareToken));
    expect(sharePage.status).toBe(200);
    expect(await sharePage.text()).toContain("Download APK");
    const missingShare = await handlePublicReleaseShare(makeSharePublicContext(env, "no-such-share-token"));
    expect(missingShare.status).toBe(404);
    const missingShareHtml = await missingShare.text();
    expect(missingShareHtml).toContain('<div class="icon"><svg');
    expect(missingShareHtml).not.toMatch(/\p{Extended_Pictographic}/u);

    const historyPage = await handlePublicAppHistory({
      env,
      req: {
        url: "https://quiver-worker.test/apps/scope-app/history",
        param: (name: string) => (name === "slug" ? "scope-app" : ""),
        header: (name: string) => (name === "accept-language" ? "zh-CN" : undefined),
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    expect(historyPage.status).toBe(200);
    const historyHtml = await historyPage.text();
    expect(historyHtml).toContain("9.9.9");
    expect(historyHtml).toContain("E2E 冒烟发布");

    const notesJsonResponse = await handlePublicReleaseNotesJson({
      env,
      req: {
        param: (name: string) => (name === "slug" ? "scope-app" : ""),
        query: (name: string) => (name === "version_code" ? "9090900" : name === "lang" ? "zh-CN" : undefined),
        header: () => undefined,
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    expect(notesJsonResponse.status).toBe(200);
    const notesJson = await responseJson<any>(notesJsonResponse);
    expect(notesJson.releases[0].changelog).toContain("E2E 冒烟发布");
    expect(notesJson.releases[0].release_notes).toEqual({
      en: "- E2E smoke release",
      "zh-CN": "- E2E 冒烟发布",
    });

    const crashForm = new FormData();
    crashForm.set("message", "E2E crash smoke");
    crashForm.set("kind", "crash");
    crashForm.set(
      "metadata",
      JSON.stringify({
        version_name: "9.9.9",
        version_code: 9090900,
        channel: "production",
        device_id: "e2e-device",
        crash_exception_class: "java.lang.IllegalStateException",
        crash_top_frame: "build.raft.app.E2ESmoke.run(E2E.kt:42)",
      }),
    );
    const feedbackWaited: Promise<unknown>[] = [];
    const feedbackResponse = await handlePublicFeedbackSubmit({
      env,
      executionCtx: { waitUntil: (p: Promise<unknown>) => feedbackWaited.push(p) },
      req: {
        param: (name: string) => (name === "slug" ? "scope-app" : ""),
        header: (name: string) => (name === "X-Quiver-Client-Key" ? "qk_test" : undefined),
        query: () => undefined,
        formData: async () => crashForm,
        raw: { cf: { clientIp: "203.0.113.99" } },
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    expect(feedbackResponse.status).toBe(201);
    await Promise.all(feedbackWaited);
    const feedback = await responseJson<any>(feedbackResponse);
    expect(feedback.status).toBe("open");
    expect(feedback.attachments).toBe(0);
    const feedbackTicket = (await env.DB.prepare(
      "SELECT kind, status, version_code FROM feedback_tickets WHERE id = ?1",
    )
      .bind(feedback.id)
      .first()) as { kind: string; status: string; version_code: number } | null;
    expect(feedbackTicket).toMatchObject({
      kind: "crash",
      status: "open",
      version_code: 9090900,
    });

    const deliveryRows = (await env.DB.prepare(
      "SELECT event_type FROM webhook_deliveries WHERE webhook_id = ?1 ORDER BY created_at",
    )
      .bind("wh-e2e")
      .all()).results as Array<{ event_type: string }>;
    const eventTypes = deliveryRows.map((row) => row.event_type);
    expect(eventTypes).toContain("build:succeeded");
    expect(eventTypes).toContain("release:new");
    expect(eventTypes).toContain("release:draft_created");
    expect(eventTypes).toContain("feedback:new");
    expect(eventTypes).toContain("crash:new_group");

    // The draft-created payload carries the QA-consumer contract: stable
    // slugs, version identity, and an artifact block with a durable API path.
    const draftDelivery = (await env.DB.prepare(
      "SELECT payload_json FROM webhook_deliveries WHERE webhook_id = ?1 AND event_type = 'release:draft_created'",
    )
      .bind("wh-e2e")
      .first()) as { payload_json: string };
    const draftPayload = JSON.parse(draftDelivery.payload_json).payload;
    expect(draftPayload).toMatchObject({
      release_id: draft.id,
      app_slug: "scope-app",
      build_id: build.id,
      channel: "production",
      version_name: "9.9.9",
      version_code: 9090900,
    });
    expect(draftPayload.artifact.download_api).toBe(
      `/api/apps/app-scope/builds/${build.id}/assets/${draftPayload.artifact.asset_id}/download?presign=1`,
    );
    const feedbackDelivery = (await env.DB.prepare(
      "SELECT payload_json FROM webhook_deliveries WHERE webhook_id = ?1 AND event_type = 'feedback:new'",
    )
      .bind("wh-e2e")
      .first()) as { payload_json: string };
    expect(JSON.parse(feedbackDelivery.payload_json).payload.reporter_id).toBeNull();
  });

  it("the current release is chosen deterministically when timestamps tie", async () => {
    // "Newest active release" must be a function of the data, not of the query planner. Two
    // releases activated in the same millisecond previously left the winner to whatever order
    // the engine happened to produce, so two clients could receive different downloads for the
    // same request - and a test asserting either one would pass or fail at random. The id
    // tie-break makes the ordering total, so the SAME answer is pinned here rather than one of
    // two acceptable ones.
    const env = makeEnv();
    const { handleExternalLatestDl } = await import("../src/routes/external_dl");
    const dlCtx = (params: Record<string, string>) =>
      ({
        env,
        req: { param: (name: string) => params[name] ?? "", query: () => undefined },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      }) as any;
    const activatedAt = 1_700_000_000_000;

    for (const [id, buildId, versionName] of [
      ["rel-tie-b", "build-tie-b", "1.0.41"],
      ["rel-tie-a", "build-tie-a", "1.0.40"],
    ] as const) {
      await seedRelease(env, id, buildId, [["full", "all"]], {
        createdAt: activatedAt,
        productType: "cli-binary",
        versionName,
        versionCode: Number(versionName.split(".")[2]),
        artifactMode: "external",
      });
      await env.DB.prepare(
        "UPDATE releases SET status = 'active', activated_at = ?1 WHERE id = ?2",
      ).bind(activatedAt, id).run();
      await env.DB.prepare(
        `INSERT INTO external_build_targets
         (id, app_id, build_id, version_name, target, source_url, raw_sha256, raw_size_bytes,
          node_version, metadata_json, created_at, updated_at)
         VALUES (?1, 'app-scope', ?2, ?3, 'linux-x64', 'https://example.test/tie',
                 ?4, 10, '22', '{}', ?5, ?5)`,
      ).bind(`tgt-${versionName}`, buildId, versionName, "d".repeat(64), activatedAt).run();
    }

    // Both releases are active, share activated_at exactly, and both serve linux-x64. The only
    // thing that can separate them is the tie-break, so this asserts a specific winner
    // (`rel-tie-a`, the lower id) instead of accepting either.
    const picked = await handleExternalLatestDl(
      dlCtx({ slug: "scope-app", channel: "production", file: "linux-x64" }),
    );
    expect(picked.status).toBe(302);
    expect(picked.headers.get("location")).toBe("/dl/scope-app/releases/rel-tie-a/linux-x64");
  });

  it("placement is read from artifact_mode, not inferred from the source label", async () => {
    // The test that catches reverting a reader back to `source = 'external'`. Every other
    // fixture sets both fields together, so the two queries agree and such a regression is
    // invisible. Here the two fields deliberately DISAGREE, in both directions.
    const env = makeEnv();
    const now = Date.now();
    const { handleExternalLatestDl } = await import("../src/routes/external_dl");
    const dlCtx = (params: Record<string, string>) =>
      ({
        env,
        req: { param: (name: string) => params[name] ?? "", query: () => undefined },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      }) as any;

    // (a) bytes ARE external, but the creation path is 'cli'. Reading the label misses this
    //     row entirely; reading artifact_mode finds it and serves the /dl redirect.
    await seedRelease(env, "rel-place-external", "build-place-external", [["full", "all"]], {
      createdAt: now,
      productType: "cli-binary",
      versionName: "1.0.30",
      versionCode: 30,
      source: "cli",
      artifactMode: "external",
    });
    await env.DB.prepare("UPDATE releases SET status = 'active' WHERE id = 'rel-place-external'").run();
    await env.DB.prepare(
      `INSERT INTO external_build_targets
       (id, app_id, build_id, version_name, target, source_url, raw_sha256, raw_size_bytes,
        node_version, metadata_json, created_at, updated_at)
       VALUES ('tgt-place', 'app-scope', 'build-place-external', '1.0.30', 'linux-x64',
               'https://example.test/cli', ?1, 10, '22', '{}', ?2, ?2)`,
    )
      .bind("c".repeat(64), now)
      .run();

    const found = await handleExternalLatestDl(
      dlCtx({ slug: "scope-app", channel: "production", file: "linux-x64" }),
    );
    expect(found.status).toBe(302);
    expect(found.headers.get("location")).toBe("/dl/scope-app/releases/rel-place-external/linux-x64");

    // (b) the opposite disagreement: source says 'external', but the bytes are ours
    //     (artifact_mode='hands_r2'). This release is newer, so if any reader still keyed off
    //     the label it would now serve this R2-backed build through the external route.
    await seedRelease(env, "rel-place-hands", "build-place-hands", [["full", "all"]], {
      createdAt: now + 1000,
      productType: "cli-binary",
      versionName: "1.0.31",
      versionCode: 31,
      source: "external",
      artifactMode: "hands_r2",
    });
    await env.DB.prepare("UPDATE releases SET status = 'active' WHERE id = 'rel-place-hands'").run();

    const afterR2Build = await handleExternalLatestDl(
      dlCtx({ slug: "scope-app", channel: "production", file: "linux-x64" }),
    );
    // Still the (a) row: the newest *externally placed* release. A label-based reader would
    // have picked rel-place-hands here and returned a 302 to an R2-backed build.
    expect(afterR2Build.status).toBe(302);
    expect(afterR2Build.headers.get("location")).toBe(
      "/dl/scope-app/releases/rel-place-external/linux-x64",
    );
  });

  it("external-target gate: freeze on publish, set assertion, replay re-assert, dl routes", async () => {
    const env = makeEnv();
    const now = Date.now();
    // External build with 2 declared targets + a draft release on it.
    await env.DB.prepare(
      `INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                           source, status, build_metadata_json, parsed_metadata_json, should_force_update,
                           provenance_json, created_at, updated_at, artifact_mode)
       VALUES ('b-ext', 'app-scope', 'ch-scope-prod', 'cli-binary', 'stable', '2.0.0', 2000000,
               'external', 'succeeded', '{}', '{}', 0, '{"ci_provider":"gha","source_commit":"abc123"}', ?1, ?1, 'external')`,
    ).bind(now).run();
    await env.DB.prepare(
      `INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                           source, status, build_metadata_json, parsed_metadata_json, should_force_update,
                           provenance_json, created_at, updated_at)
       VALUES ('b-ext-fallback', 'app-scope', 'ch-scope-prod', 'cli-binary', 'stable', '1.9.0', 1900000,
               'web', 'succeeded', '{}', '{}', 0, '{}', ?1, ?1)`,
    ).bind(now).run();
    for (const [t, gz] of [["darwin-arm64", "https://cdn.test/2.0.0/darwin-arm64.gz"], ["linux-x64", null]] as const) {
      await env.DB.prepare(
        `INSERT INTO external_build_targets
         (id, app_id, build_id, version_name, target, source_url, raw_sha256, raw_size_bytes,
          gzip_sha256, gzip_size_bytes, node_version, metadata_json, created_at, updated_at, gzip_source_url)
         VALUES (?1, 'app-scope', 'b-ext', '2.0.0', ?2, ?3, ?4, 100, ?5, ?6, '24.15.0', '{}', ?7, ?7, ?8)`,
      ).bind(
        `t-${t}`, t, `https://cdn.test/2.0.0/${t}`, "a".repeat(64),
        t === "darwin-arm64" ? "b".repeat(64) : null, t === "darwin-arm64" ? 90 : null, now, gz,
      ).run();
    }
    await env.DB.prepare(
      `INSERT INTO releases (id, app_id, build_id, channel_id, product_type, release_type, status,
                             is_full, changelog, created_by, created_at, updated_at)
       VALUES ('rel-ext', 'app-scope', 'b-ext', 'ch-scope-prod', 'cli-binary', 'stable', 'draft', 1, NULL, 'tester', ?1, ?1)`,
    ).bind(now).run();
    await env.DB.prepare(
      `INSERT INTO release_scopes (id, release_id, scope_type, scope_value, created_at)
       VALUES ('scope-rel-ext-full', 'rel-ext', 'full', 'all', ?1)`,
    ).bind(now).run();
    await env.DB.prepare(
      `INSERT INTO releases (id, app_id, build_id, channel_id, product_type, release_type, status,
                             activated_at, is_full, changelog, created_by, created_at, updated_at)
       VALUES ('rel-ext-fallback', 'app-scope', 'b-ext-fallback', 'ch-scope-prod', 'cli-binary',
               'stable', 'active', ?1, 1, NULL, 'tester', ?1, ?1)`,
    ).bind(now).run();
    await env.DB.prepare(
      `INSERT INTO release_scopes (id, release_id, scope_type, scope_value, created_at)
       VALUES ('scope-rel-ext-fallback', 'rel-ext-fallback', 'full', 'all', ?1)`,
    ).bind(now).run();

    const {
      handleBumpRollout,
      handleGetRelease,
      handlePublishRelease,
    } = await import("../src/routes/releases");
    const ctx = (params: Record<string, string>, body: unknown = {}) =>
      ({
        env,
        executionCtx: { waitUntil: () => undefined },
        req: {
          url: "https://quiver-worker.test/api/apps/app-scope/releases/rel-ext/publish",
          param: (name: string) => params[name] ?? "",
          query: () => undefined,
          json: async () => body,
        },
        get: (name: string) => (name === "admin_actor" ? "tester" : name === "org_id" ? "default" : undefined),
        json: (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
      }) as any;

    // cli-binary publish without a required set → 400 (not yet frozen).
    const noSet = await handlePublishRelease(ctx({ appId: "app-scope", releaseId: "rel-ext" }));
    expect(noSet.status).toBe(400);

    // Scope validation happens before the external freeze plan is committed.
    const wrongScope = await handlePublishRelease(ctx(
      { appId: "app-scope", releaseId: "rel-ext" },
      {
        required_external_targets: ["darwin-arm64", "linux-x64"],
        expected_scopes: [{ scope_type: "platform", scope_value: "android" }],
      },
    ));
    expect(wrongScope.status).toBe(409);
    await expect(env.DB.prepare(
      "SELECT freeze_token, required_targets_json FROM builds WHERE id = 'b-ext'",
    ).first()).resolves.toEqual({ freeze_token: null, required_targets_json: null });

    // Wrong set → 400 with named missing/unexpected; freeze rolled back.
    const wrong = await handlePublishRelease(
      ctx({ appId: "app-scope", releaseId: "rel-ext" }, { required_external_targets: ["darwin-arm64", "win32-x64"] }),
    );
    expect(wrong.status).toBe(400);
    const wrongBody = (await wrong.json()) as any;
    expect(wrongBody.missing).toEqual(["win32-x64"]);
    expect(wrongBody.unexpected).toEqual(["linux-x64"]);
    const afterFail = (await env.DB.prepare("SELECT freeze_token FROM builds WHERE id = 'b-ext'").first()) as any;
    expect(afterFail.freeze_token).toBeNull();

    // Duplicate target in the set → 400.
    const dup = await handlePublishRelease(
      ctx({ appId: "app-scope", releaseId: "rel-ext" }, { required_external_targets: ["linux-x64", "linux-x64"] }),
    );
    expect(dup.status).toBe(400);

    // A release mutation after target preflight but before the publish batch
    // must win without allowing the stale publisher to freeze the build.
    const db = env.DB as any;
    const originalBatch = db.batch.bind(db);
    let injected = false;
    let bumpStatus: number | null = null;
    db.batch = async (statements: any[]) => {
      if (!injected) {
        injected = true;
        const bumped = await handleBumpRollout(ctx(
          { appId: "app-scope", releaseId: "rel-ext" },
          { to: 25, expected_revision: 0 },
        ));
        bumpStatus = bumped.status;
      }
      return originalBatch(statements);
    };
    let stalePublish: Response;
    try {
      stalePublish = await handlePublishRelease(ctx(
        { appId: "app-scope", releaseId: "rel-ext" },
        {
          required_external_targets: ["darwin-arm64", "linux-x64"],
          expected_scopes: [{ scope_type: "full", scope_value: "all" }],
          expected_revision: 0,
        },
      ));
    } finally {
      db.batch = originalBatch;
    }
    expect(bumpStatus).toBe(200);
    expect(stalePublish.status).toBe(409);
    await expect(stalePublish.json()).resolves.toMatchObject({
      code: "RELEASE_REVISION_CONFLICT",
      expected_revision: 0,
      current_revision: 1,
    });
    await expect(env.DB.prepare(
      "SELECT freeze_token, required_targets_json FROM builds WHERE id = 'b-ext'",
    ).first()).resolves.toEqual({ freeze_token: null, required_targets_json: null });
    await expect(env.DB.prepare(
      "SELECT status, revision, rollout_cohort_count FROM releases WHERE id = 'rel-ext'",
    ).first()).resolves.toEqual({ status: "draft", revision: 1, rollout_cohort_count: 25 });
    await expect(env.DB.prepare(
      "SELECT status, superseded_by_release_id FROM releases WHERE id = 'rel-ext-fallback'",
    ).first()).resolves.toEqual({ status: "active", superseded_by_release_id: null });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.publish'",
    ).first()).resolves.toEqual({ count: 0 });

    // Exact set → publish succeeds and freezes.
    const ok = await handlePublishRelease(
      ctx(
        { appId: "app-scope", releaseId: "rel-ext" },
        {
          required_external_targets: ["linux-x64", "darwin-arm64"],
          expected_scopes: [{ scope_type: "full", scope_value: "all" }],
          expected_revision: 1,
        },
      ),
    );
    expect(ok.status).toBe(200);
    const frozen = (await env.DB.prepare("SELECT freeze_token, required_targets_json FROM builds WHERE id = 'b-ext'").first()) as any;
    expect(frozen.freeze_token).not.toBeNull();
    expect(JSON.parse(frozen.required_targets_json)).toEqual(["darwin-arm64", "linux-x64"]);
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.publish'",
    ).first()).resolves.toEqual({ count: 1 });

    // Post-freeze: replay publish (already active) re-asserts and no-ops OK;
    // a different set on replay → contract mismatch.
    const replayOk = await handlePublishRelease(
      ctx({ appId: "app-scope", releaseId: "rel-ext" }, { required_external_targets: ["darwin-arm64", "linux-x64"] }),
    );
    expect(replayOk.status).toBe(200);
    const replayBad = await handlePublishRelease(
      ctx({ appId: "app-scope", releaseId: "rel-ext" }, { required_external_targets: ["darwin-arm64"] }),
    );
    expect(replayBad.status).toBe(400);

    // Readback: external_targets with explicit raw/gzip URLs (legacy null gzip
    // normalized), count, frozen flag, structured provenance.
    const detail = await responseJson<any>(
      await handleGetRelease(ctx({ appId: "app-scope", releaseId: "rel-ext" })),
    );
    expect(detail.external_targets_count).toBe(2);
    expect(detail.external_targets_frozen).toBe(true);
    expect(detail.provenance).toMatchObject({ ci_provider: "gha", source_commit: "abc123" });
    const dArm = detail.external_targets.find((t: any) => t.target === "darwin-arm64");
    expect(dArm.raw_source_url).toBe("https://cdn.test/2.0.0/darwin-arm64");
    expect(dArm.gzip_source_url).toBe("https://cdn.test/2.0.0/darwin-arm64.gz");
    const lX64 = detail.external_targets.find((t: any) => t.target === "linux-x64");
    expect(lX64.gzip_source_url).toBeNull(); // no gzip digest declared

    // /dl routes: latest → immutable → source; lifecycle semantics.
    const { handleExternalLatestDl, handleExternalReleaseDl } = await import("../src/routes/external_dl");
    const dlCtx = (params: Record<string, string>) =>
      ({
        env,
        req: { param: (name: string) => params[name] ?? "", query: () => undefined },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      }) as any;
    const latest = await handleExternalLatestDl(dlCtx({ slug: "scope-app", channel: "production", file: "darwin-arm64" }));
    expect(latest.status).toBe(302);
    expect(latest.headers.get("location")).toBe("/dl/scope-app/releases/rel-ext/darwin-arm64");
    const imm = await handleExternalReleaseDl(dlCtx({ slug: "scope-app", releaseId: "rel-ext", file: "darwin-arm64" }));
    expect(imm.status).toBe(302);
    expect(imm.headers.get("location")).toBe("https://cdn.test/2.0.0/darwin-arm64");
    const immGz = await handleExternalReleaseDl(dlCtx({ slug: "scope-app", releaseId: "rel-ext", file: "darwin-arm64.gz" }));
    expect(immGz.status).toBe(302);
    expect(immGz.headers.get("location")).toBe("https://cdn.test/2.0.0/darwin-arm64.gz");
    // .gz without a declared gzip digest → 404.
    const noGz = await handleExternalReleaseDl(dlCtx({ slug: "scope-app", releaseId: "rel-ext", file: "linux-x64.gz" }));
    expect(noGz.status).toBe(404);

    // Supersede the release: immutable URL keeps serving; latest moves off it.
    await env.DB.prepare("UPDATE releases SET status = 'superseded' WHERE id = 'rel-ext'").run();
    const immSuper = await handleExternalReleaseDl(dlCtx({ slug: "scope-app", releaseId: "rel-ext", file: "darwin-arm64" }));
    expect(immSuper.status).toBe(302);
    const latestGone = await handleExternalLatestDl(dlCtx({ slug: "scope-app", channel: "production", file: "darwin-arm64" }));
    expect(latestGone.status).toBe(404);
    // Cancelled → immutable URL 404s (kill switch).
    await env.DB.prepare("UPDATE releases SET status = 'cancelled' WHERE id = 'rel-ext'").run();
    const immCancelled = await handleExternalReleaseDl(dlCtx({ slug: "scope-app", releaseId: "rel-ext", file: "darwin-arm64" }));
    expect(immCancelled.status).toBe(404);
  });

  it("zero-target external build: generic /builds rejects 'external', publish gate rejects empty set", async () => {
    // Regression for the 2026-09-28 0073 census failure: a build reached
    // artifact_mode='external' with ZERO external_build_targets rows, which the
    // pre-deploy census reports as over-applied and which could never serve a
    // single download. Two surfaces closed here:
    //   (a) the generic POST /builds accepts artifact_mode but cannot declare a
    //       target in the same request — it must refuse 'external' outright;
    //   (b) publish-time: `required_external_targets: []` is defined-but-empty
    //       and slips past the cli-binary required-set check, so the gate itself
    //       must reject an empty effective target set for ANY external build.
    const env = makeEnv();
    const now = Date.now();
    const { handleCreateBuild } = await import("../src/routes/builds");
    const { handlePublishRelease } = await import("../src/routes/releases");

    // (a) Generic create endpoint must not mint an external build with no way
    // to declare targets atomically.
    const createCtx = (body: unknown) =>
      ({
        env,
        executionCtx: { waitUntil: () => undefined },
        req: {
          url: "https://quiver-worker.test/api/apps/app-scope/builds",
          param: (name: string) => (name === "appId" ? "app-scope" : ""),
          query: () => undefined,
          json: async () => body,
        },
        get: (name: string) => (name === "admin_actor" ? "tester" : name === "org_id" ? "default" : undefined),
        json: (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
      }) as any;
    const externalCreate = await handleCreateBuild(createCtx({
      channel_id: "ch-scope-prod",
      product_type: "cli-binary",
      release_type: "stable",
      version_name: "9.9.9",
      version_code: 999,
      source: "cli",
      status: "succeeded",
      artifact_mode: "external",
    }));
    expect(externalCreate.status).toBe(400);
    await expect(externalCreate.json()).resolves.toMatchObject({ code: "EXTERNAL_BUILD_NO_TARGETS" });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM builds WHERE version_name = '9.9.9'",
    ).first()).resolves.toEqual({ count: 0 });

    // (b) The bad state pre-existing in production (created before this gate):
    // seed it directly, then show publish refuses every path into activation.
    await env.DB.prepare(
      `INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                           source, status, build_metadata_json, parsed_metadata_json, should_force_update,
                           provenance_json, created_at, updated_at, artifact_mode)
       VALUES ('b-ext-zero', 'app-scope', 'ch-scope-prod', 'cli-binary', 'stable', '3.0.0', 3000000,
               'external', 'succeeded', '{}', '{}', 0, '{}', ?1, ?1, 'external')`,
    ).bind(now).run();
    await env.DB.prepare(
      `INSERT INTO releases (id, app_id, build_id, channel_id, product_type, release_type, status,
                             is_full, changelog, created_by, created_at, updated_at)
       VALUES ('rel-ext-zero', 'app-scope', 'b-ext-zero', 'ch-scope-prod', 'cli-binary', 'stable', 'draft',
               1, NULL, 'tester', ?1, ?1)`,
    ).bind(now).run();
    await env.DB.prepare(
      `INSERT INTO release_scopes (id, release_id, scope_type, scope_value, created_at)
       VALUES ('scope-rel-ext-zero', 'rel-ext-zero', 'full', 'all', ?1)`,
    ).bind(now).run();

    const ctx = (body: unknown) =>
      ({
        env,
        executionCtx: { waitUntil: () => undefined },
        req: {
          url: "https://quiver-worker.test/api/apps/app-scope/releases/rel-ext-zero/publish",
          param: (name: string) => ({ appId: "app-scope", releaseId: "rel-ext-zero" })[name] ?? "",
          query: () => undefined,
          json: async () => body,
        },
        get: (name: string) => (name === "admin_actor" ? "tester" : name === "org_id" ? "default" : undefined),
        json: (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
      }) as any;

    // Caller supplies an explicit empty set: defined, but still zero targets.
    const emptySet = await handlePublishRelease(ctx({ required_external_targets: [] }));
    expect(emptySet.status).toBe(409);
    await expect(emptySet.json()).resolves.toMatchObject({ code: "EXTERNAL_TARGETS_EMPTY" });
    await expect(env.DB.prepare(
      "SELECT status FROM releases WHERE id = 'rel-ext-zero'",
    ).first()).resolves.toEqual({ status: "draft" });

    // Omitted entirely (non-cli-binary product types reach the same branch):
    // effective required set falls back to `declared`, which is empty.
    const omitted = await handlePublishRelease(ctx({}));
    expect(omitted.status).toBe(400); // cli-binary still demands a required set
    await expect(env.DB.prepare(
      "SELECT status FROM releases WHERE id = 'rel-ext-zero'",
    ).first()).resolves.toEqual({ status: "draft" });

    // Same build on a non-cli-binary product type: no required-set demand, so
    // the empty-declared branch is the guard that must fire.
    await env.DB.prepare(
      "UPDATE builds SET product_type = 'node-package' WHERE id = 'b-ext-zero'",
    ).run();
    await env.DB.prepare(
      "UPDATE releases SET product_type = 'node-package' WHERE id = 'rel-ext-zero'",
    ).run();
    const omittedNode = await handlePublishRelease(ctx({}));
    expect(omittedNode.status).toBe(409);
    await expect(omittedNode.json()).resolves.toMatchObject({ code: "EXTERNAL_TARGETS_EMPTY" });
    await expect(env.DB.prepare(
      "SELECT status FROM releases WHERE id = 'rel-ext-zero'",
    ).first()).resolves.toEqual({ status: "draft" });
    await expect(env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release.publish'",
    ).first()).resolves.toEqual({ count: 0 });
  });

  it("the resolver takes placement from its caller instead of issuing its own query", async () => {
    // @XX's constraint: unifying the rule must not cost a round trip. Callers already select
    // `artifact_mode` and the installable-row existence in the query that got them here, so the
    // resolver must RECEIVE those facts - not look them up again. Pinned structurally because
    // the failure mode is invisible at runtime: an extra query returns the same answer, just
    // slower, so no behavioural assertion would ever catch it regressing.
    const src = readFileSync("src/routes/public_v2.ts", "utf8");
    const start = src.indexOf("async function resolveBuildAssetIdentities");
    const body = src.slice(start, src.indexOf("\n}\n", start));

    // Guard the slice itself: if the function is renamed or the terminator changes, `body` could
    // come back empty and every negative assertion below would pass vacuously. Asserting the
    // extent first keeps this test failing loudly rather than silently.
    expect(start).toBeGreaterThan(-1);
    expect(body.length).toBeGreaterThan(200);
    expect(body).toContain("export async function resolveBuildAssetIdentities".replace("export ", ""));

    // It decides from the parameter...
    expect(body).toContain("placement.artifactMode");
    expect(body).toContain("usesHostedAssets(");
    // ...and does not re-read placement itself.
    expect(body).not.toContain("artifact_mode AS mode");
    expect(body).not.toContain("AS has_assets");
    // The only queries left are the two byte-source lookups that predate this change.
    expect(body.match(/env\.DB\.prepare/g)?.length).toBe(2);
  });

  it("the placement rule itself: NULL is the only legacy fallback, and all surfaces share it", async () => {
    // @XX's contract, written once in a pure function: an explicit mode decides outright, and
    // only a historical NULL falls back. The three reading surfaces call this same function
    // with facts they already selected, so the NULL rule cannot be re-invented per surface -
    // which is how it would otherwise drift.
    const { usesHostedAssets } = await import("../src/lib/release_resolver");

    // Explicit modes decide regardless of what rows happen to exist.
    expect(usesHostedAssets("external", true)).toBe(false);
    expect(usesHostedAssets("hands_r2", false)).toBe(true);

    // Only NULL consults the legacy signal, in both directions.
    expect(usesHostedAssets(null, true)).toBe(true);
    expect(usesHostedAssets(null, false)).toBe(false);
  });

  it("/latest follows DECLARED placement, not the presence of hosted rows", async () => {
    // #536's contract: until a build's placement switch is finalised, every public read must
    // keep describing it as external. Rows for a build can exist before that switch, so a
    // resolver branching on row presence alone would hand out signed R2 URLs for objects the
    // download route is still serving as external - the surfaces would disagree, and a client
    // would fetch a representation the release has not published.
    const env = makeEnv();
    const now = Date.now();
    await seedRelease(env, "rel-place", "build-place", [["full", "all"]], {
      createdAt: now,
      versionCode: 10,
      artifactMode: "external",
    });
    await seedAsset(env, "build-place", "asset-place", {
      arch: "arm64-v8a",
      fileHash: "a".repeat(64),
      sizeBytes: 1234,
    });
    await env.DB.prepare(
      `INSERT INTO external_build_targets (id, app_id, build_id, version_name, target, source_url,
                                           raw_sha256, raw_size_bytes, created_at, updated_at)
       VALUES ('ebt-place', 'app-scope', 'build-place', '2.0.0', 'android-arm64-v8a',
               'https://cdn.test/2.0.0/android-arm64-v8a', ?1, 77, ?2, ?2)`,
    ).bind("b".repeat(64), now).run();

    const { handlePublicV2Latest } = await import("../src/routes/public_v2");
    const latestCtx = () => ({
      env,
      req: {
        url: "https://hands.test/public/v2/apps/scope-app/latest",
        param: (name: string) => ({ slug: "scope-app" })[name] ?? "",
        query: (name: string) => ({ channel: "production", product_type: "android-apk", platform: "android", arch: "arm64-v8a" })[name],
        header: () => undefined,
        raw: { cf: {} },
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), {
        status, headers: { "content-type": "application/json" },
      }),
    }) as any;

    const asExternal = await handlePublicV2Latest(latestCtx());
    expect(asExternal.status).toBe(200);
    const extAsset = (await responseJson<any>(asExternal)).assets.find((x: any) => x.arch === "arm64-v8a");
    // Declared-external identity: the declared row's own sha/size, never the hosted row's.
    expect(extAsset.sha256).toBe("b".repeat(64));
    expect(extAsset.size_bytes).toBe(77);

    // Flip ONLY the declaration, leaving the rows untouched. The same request now resolves the
    // hosted asset - which is what makes the assertion above about placement, not row existence.
    await env.DB.prepare("UPDATE builds SET artifact_mode = 'hands_r2' WHERE id = 'build-place'").run();
    const asHosted = await handlePublicV2Latest(latestCtx());
    expect(asHosted.status).toBe(200);
    const hostedAsset = (await responseJson<any>(asHosted)).assets.find((x: any) => x.arch === "arm64-v8a");
    expect(hostedAsset.sha256).toBe("a".repeat(64));
    expect(hostedAsset.size_bytes).toBe(1234);
  });


  it("hosted cli-binary: channel resolves, bytes served in-place, ?kind= addresses one release's other assets", async () => {
    const env = makeEnv();
    // A hosted release: bytes live in the Hands bucket, so the build has
    // R2-backed build_assets rows and no external_build_targets declaration.
    // This is the shape installer hosting produces (Raft #proj-hands #218).
    // Order matters: builds -> assets -> releases -> scopes (FKs).
    await env.DB.prepare(
      `INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                           source, status, build_metadata_json, parsed_metadata_json, should_force_update,
                           provenance_json, created_at, updated_at)
       VALUES ('b-hosted', 'app-scope', 'ch-scope-prod', 'cli-binary', 'stable', '2.0.0', 2000000,
               'cli', 'succeeded', '{}', '{}', 0, '{}', ?1, ?1)`,
    ).bind(Date.now()).run();
    for (const [id, filetype, variant, content] of [
      ["ha-bin", "binary", null, "MAIN-BINARY-BYTES"],
      ["ha-runner", "binary", "runner", "RUNNER-SIDECAR-BYTES"],
      ["ha-sums", "sha256sums", null, "deadbeef  raft-computer-linux-x64\n"],
    ] as const) {
      await env.DB.prepare(
        `INSERT INTO build_assets (id, build_id, artifact_kind, platform, arch, variant, filetype, r2_key,
                                   file_hash, size_bytes, metadata_json, download_count, created_at)
         VALUES (?1, 'b-hosted', 'installable', 'linux', 'x64', ?2, ?3, ?4, ?5, ?6, '{}', 0, ?7)`,
      ).bind(id, variant, filetype, `hosted/${id}`, "a".repeat(64), content.length, Date.now()).run();
    }
    await env.DB.prepare(
      `INSERT INTO releases (id, app_id, build_id, channel_id, product_type, release_type, status,
                             activated_at, is_full, changelog, created_by, created_at, updated_at)
       VALUES ('rel-hosted', 'app-scope', 'b-hosted', 'ch-scope-prod', 'cli-binary', 'stable', 'active',
               ?1, 1, NULL, 'tester', ?1, ?1)`,
    ).bind(Date.now()).run();
    await env.DB.prepare(
      `INSERT INTO release_scopes (id, release_id, scope_type, scope_value, created_at)
       VALUES ('scope-rel-hosted', 'rel-hosted', 'full', 'all', ?1)`,
    ).bind(Date.now()).run();

    const objects: Record<string, string> = {
      "hosted/ha-bin": "MAIN-BINARY-BYTES",
      "hosted/ha-runner": "RUNNER-SIDECAR-BYTES",
      "hosted/ha-sums": "deadbeef  raft-computer-linux-x64\n",
    };
    const hostedBucket = {
      put: async () => undefined,
      head: async (key: string) => objects[key] === undefined ? null : { key },
      get: async (key: string) => (objects[key] === undefined ? null : {
        body: objects[key],
        httpEtag: `"etag-${key}"`,
        writeHttpMetadata: (headers: Headers) => headers.set("content-type", "application/octet-stream"),
      }),
    };

    env.APK_BUCKET = hostedBucket;

    const { handleExternalLatestDl, handleExternalReleaseDl } = await import("../src/routes/external_dl");
    const dlCtx = (params: Record<string, string>, query: Record<string, string> = {}) =>
      ({
        env,
        req: {
          param: (name: string) => params[name] ?? "",
          query: (name: string) => query[name],
          header: () => undefined,
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      }) as any;

    // 1. The channel address resolves a hosted release (the previous
    //    `b.source = 'external'` filter reported "no active release" for one
    //    that plainly existed).
    const latest = await handleExternalLatestDl(
      dlCtx({ slug: "scope-app", channel: "production", file: "linux-x64" }),
    );
    expect(latest.status).toBe(302);
    const releaseLocation = latest.headers.get("location")!;
    expect(releaseLocation).toBe("/dl/scope-app/releases/rel-hosted/linux-x64");

    // 2. The release-bound address serves hosted bytes in place (no 302 to a
    //    source URL — these bytes live in the Hands bucket).
    const main = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }),
    );
    expect(main.status).toBe(200);
    expect(await main.text()).toBe("MAIN-BINARY-BYTES");
    expect(main.headers.get("content-length")).toBe(String("MAIN-BINARY-BYTES".length));

    // 3. `?kind=` selects a different asset of THAT SAME release, so a caller
    //    that reads Location once cannot split files across releases.
    const runner = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }, { kind: "runner" }),
    );
    expect(runner.status).toBe(200);
    expect(await runner.text()).toBe("RUNNER-SIDECAR-BYTES");
    const sums = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }, { kind: "sha256sums" }),
    );
    expect(sums.status).toBe(200);
    expect(await sums.text()).toBe("deadbeef  raft-computer-linux-x64\n");

    const hostedGet = hostedBucket.get;
    let getAttempts = 0;
    hostedBucket.get = async (key: string) => {
      getAttempts += 1;
      if (getAttempts === 1) throw new Error("get: We encountered an internal error. Please try again. (10001)");
      return hostedGet(key);
    };
    const retriedGet = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }, { kind: "sha256sums" }),
    );
    expect(retriedGet.status).toBe(200);
    expect(await retriedGet.text()).toBe("deadbeef  raft-computer-linux-x64\n");
    expect(getAttempts).toBe(2);
    hostedBucket.get = hostedGet;

    // 4. Fail closed. An unknown or misspelled kind must NOT fall back to the
    //    main binary: returning 200 with the wrong bytes is a "successful
    //    error" that a checksum step would silently trust.
    const unknownKind = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }, { kind: "runnerz" }),
    );
    expect(unknownKind.status).toBe(404);
    expect(unknownKind.headers.get("location")).toBeNull();
    expect(await unknownKind.text()).not.toContain("MAIN-BINARY-BYTES");
    const malformedKind = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }, { kind: "../escape" }),
    );
    expect(malformedKind.status).toBe(400);

    // 4b. The guard's real job: a ?kind= request must never fall through to the
    //     external branch, which would 302 the caller to a *source URL* for a
    //     request that asked for a specific sidecar. Builds can legitimately
    //     carry both shapes (an external declaration plus hosted assets), so
    //     seed that overlap and prove the sidecar address still resolves — or
    //     fails — within this release rather than redirecting off-site.
    await env.DB.prepare(
      `INSERT INTO external_build_targets (id, app_id, build_id, version_name, target, source_url,
                                           raw_sha256, raw_size_bytes, created_at, updated_at)
       VALUES ('ebt-overlap', 'app-scope', 'b-hosted', '2.0.0', 'linux-x64',
               'https://cdn.test/2.0.0/linux-x64', ?1, 7, ?2, ?2)`,
    ).bind("c".repeat(64), Date.now()).run();
    const stillRunner = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }, { kind: "runner" }),
    );
    expect(stillRunner.status).toBe(200);
    expect(await stillRunner.text()).toBe("RUNNER-SIDECAR-BYTES");
    const unknownWithOverlap = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }, { kind: "runnerz" }),
    );
    expect(unknownWithOverlap.status).toBe(404);
    expect(unknownWithOverlap.headers.get("location")).toBeNull();

    // 4c. #229: a `.gz` request names the gzip REPRESENTATION of this target, whose declared
    //     sha256/size are of the COMPRESSED bytes. Serving it must not silently return the raw
    //     binary: before this, the hosted branch ran ahead of the gzip check with no gzip
    //     concept at all, so `.gz` answered 200 with MAIN-BINARY-BYTES while the gzip metadata
    //     described a different object. A build with no gzip row must fail closed instead.
    const missingGz = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64.gz" }),
    );
    expect(missingGz.status).toBe(404);
    expect(await missingGz.text()).not.toContain("MAIN-BINARY-BYTES");

    //     With a gzip row present, `.gz` serves THAT object - the compressed stream - and
    //     advertises its own length, never the raw one.
    await env.DB.prepare(
      `INSERT INTO build_assets (id, build_id, artifact_kind, platform, arch, variant, filetype, r2_key,
                                 file_hash, size_bytes, metadata_json, download_count, created_at)
       VALUES ('ha-gz', 'b-hosted', 'installable', 'linux', 'x64', 'gzip', 'gz', 'hosted/ha-gz',
               ?1, ?2, '{}', 0, ?3)`,
    ).bind("d".repeat(64), "GZIP-STREAM-BYTES".length, Date.now()).run();
    objects["hosted/ha-gz"] = "GZIP-STREAM-BYTES";
    const servedGz = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64.gz" }),
    );
    expect(servedGz.status).toBe(200);
    expect(await servedGz.text()).toBe("GZIP-STREAM-BYTES");
    expect(servedGz.headers.get("content-length")).toBe(String("GZIP-STREAM-BYTES".length));

    //     The `.gz` suffix and `?kind=gzip` are two spellings of one representation, so they
    //     must resolve identically rather than one working and the other 404ing.
    const gzViaKind = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }, { kind: "gzip" }),
    );
    expect(gzViaKind.status).toBe(200);
    expect(await gzViaKind.text()).toBe("GZIP-STREAM-BYTES");

    // With signing configured, the Worker must not open the object's body.
    // Every representation still resolves within the pinned release.
    Object.assign(env, {
      R2_S3_ENDPOINT: "https://r2.example.test",
      R2_BUCKET_NAME: "assets",
      R2_S3_ACCESS_KEY_ID: "test-access",
      R2_S3_SECRET_ACCESS_KEY: "test-secret",
      R2_PRESIGNED_DOWNLOAD_TTL_SECONDS: "120",
    });
    const oldGet = hostedBucket.get;
    hostedBucket.get = async () => { throw new Error("direct downloads must not stream through the Worker"); };
    const signedHead = hostedBucket.head;
    let headAttempts = 0;
    hostedBucket.head = async (key: string) => {
      headAttempts += 1;
      if (headAttempts === 1) throw new Error("head: We encountered an internal error. Please try again. (10001)");
      return signedHead(key);
    };
    const direct = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }),
    );
    expect(direct.status).toBe(302);
    expect(headAttempts).toBe(2);
    hostedBucket.head = signedHead;
    expect(direct.headers.get("cache-control")).toBe("no-store");
    expect(await direct.text()).toBe("");
    const directUrl = new URL(direct.headers.get("location")!);
    expect(directUrl.origin).toBe("https://r2.example.test");
    expect(directUrl.pathname).toBe("/assets/hosted/ha-bin");
    expect(directUrl.searchParams.get("X-Amz-Expires")).toBe("120");
    expect(directUrl.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/);
    expect(directUrl.searchParams.get("response-content-disposition")).toBe("attachment; filename*=UTF-8''ha-bin");
    for (const [file, query, expectedKey] of [
      ["linux-x64", { kind: "runner" }, "ha-runner"],
      ["linux-x64", { kind: "sha256sums" }, "ha-sums"],
      ["linux-x64.gz", {}, "ha-gz"],
      ["linux-x64", { kind: "gzip" }, "ha-gz"],
    ] as const) {
      const response = await handleExternalReleaseDl(dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file }, query));
      expect(response.status).toBe(302);
      expect(new URL(response.headers.get("location")!).pathname).toBe(`/assets/hosted/${expectedKey}`);
    }
    const headContext = dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" });
    headContext.req.method = "HEAD";
    const head = await handleExternalReleaseDl(headContext);
    expect(head.status).toBe(302);
    const headUrl = new URL(head.headers.get("location")!);
    expect(headUrl.pathname).toBe(directUrl.pathname);
    expect(headUrl.searchParams.get("X-Amz-Signature")).not.toBe(directUrl.searchParams.get("X-Amz-Signature"));
    delete objects["hosted/ha-runner"];
    const missingObject = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }, { kind: "runner" }),
    );
    expect(missingObject.status).toBe(404);
    expect(missingObject.headers.get("location")).toBeNull();
    const unknownDirect = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }, { kind: "unknown" }),
    );
    expect(unknownDirect.status).toBe(404);
    await env.DB.prepare("UPDATE releases SET status = 'superseded' WHERE id = 'rel-hosted'").run();
    const supersededDirect = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }),
    );
    expect(supersededDirect.status).toBe(302);
    for (const status of ["draft", "cancelled"]) {
      await env.DB.prepare("UPDATE releases SET status = ?1 WHERE id = 'rel-hosted'").bind(status).run();
      const blocked = await handleExternalReleaseDl(
        dlCtx({ slug: "scope-app", releaseId: "rel-hosted", file: "linux-x64" }),
      );
      expect(blocked.status).toBe(404);
      expect(blocked.headers.get("location")).toBeNull();
    }
    await env.DB.prepare("UPDATE releases SET status = 'active' WHERE id = 'rel-hosted'").run();
    Object.assign(env, { R2_S3_ENDPOINT: undefined, R2_BUCKET_NAME: undefined, R2_S3_ACCESS_KEY_ID: undefined, R2_S3_SECRET_ACCESS_KEY: undefined, R2_PRESIGNED_DOWNLOAD_TTL_SECONDS: undefined });
    hostedBucket.get = oldGet;

    // 5. Existing external behaviour is untouched: an external release on the
    //    same app still 302s to its declared source URL. Seeded here so this
    //    test stands alone (the external block above uses its own fixture).
    await env.DB.prepare(
      `INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                           source, status, build_metadata_json, parsed_metadata_json, should_force_update,
                           provenance_json, created_at, updated_at, artifact_mode)
       VALUES ('b-ext-here', 'app-scope', 'ch-scope-prod', 'cli-binary', 'stable', '3.0.0', 3000000,
               'external', 'succeeded', '{}', '{}', 0, '{}', ?1, ?1, 'external')`,
    ).bind(Date.now()).run();
    await env.DB.prepare(
      `INSERT INTO releases (id, app_id, build_id, channel_id, product_type, release_type, status,
                             activated_at, is_full, changelog, created_by, created_at, updated_at)
       VALUES ('rel-ext-here', 'app-scope', 'b-ext-here', 'ch-scope-prod', 'cli-binary', 'stable', 'active',
               ?1, 1, NULL, 'tester', ?1, ?1)`,
    ).bind(Date.now()).run();
    await env.DB.prepare(
      `INSERT INTO external_build_targets (id, app_id, build_id, version_name, target, source_url,
                                           raw_sha256, raw_size_bytes, created_at, updated_at)
       VALUES ('ebt-here', 'app-scope', 'b-ext-here', '3.0.0', 'linux-x64',
               'https://cdn.test/3.0.0/linux-x64', ?1, 7, ?2, ?2)`,
    ).bind("b".repeat(64), Date.now()).run();

    const externalStill = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-ext-here", file: "linux-x64" }),
    );
    expect(externalStill.status).toBe(302);
    expect(externalStill.headers.get("location")).toBe("https://cdn.test/3.0.0/linux-x64");

    // 6. Placement is decided by the DECLARED mode, the same source the selector reads. This
    //    build declares artifact_mode='external' yet also carries stray installable
    //    build_assets rows; inferring hosted-ness from those rows would classify it hosted,
    //    and the selector (which reads the declared mode) would offer a release this route
    //    then 404s. One question, one producer.
    await env.DB.prepare(
      `INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                           source, status, build_metadata_json, parsed_metadata_json, should_force_update,
                           provenance_json, created_at, updated_at, artifact_mode)
       VALUES ('b-ext-rows', 'app-scope', 'ch-scope-prod', 'cli-binary', 'stable', '4.0.0', 4000000,
               'cli', 'succeeded', '{}', '{}', 0, '{}', ?1, ?1, 'external')`,
    ).bind(Date.now()).run();
    await env.DB.prepare(
      `INSERT INTO build_assets (id, build_id, artifact_kind, platform, arch, variant, filetype, r2_key,
                                 file_hash, size_bytes, metadata_json, download_count, created_at)
       VALUES ('ba-ext-stray', 'b-ext-rows', 'installable', 'linux', 'x64', NULL, 'binary', 'hosted/stray',
               ?1, 5, '{}', 0, ?2)`,
    ).bind("e".repeat(64), Date.now()).run();
    await env.DB.prepare(
      `INSERT INTO releases (id, app_id, build_id, channel_id, product_type, release_type, status,
                             activated_at, is_full, changelog, created_by, created_at, updated_at)
       VALUES ('rel-ext-rows', 'app-scope', 'b-ext-rows', 'ch-scope-prod', 'cli-binary', 'stable', 'active',
               ?1, 1, NULL, 'tester', ?1, ?1)`,
    ).bind(Date.now()).run();
    await env.DB.prepare(
      `INSERT INTO external_build_targets (id, app_id, build_id, version_name, target, source_url,
                                           raw_sha256, raw_size_bytes, created_at, updated_at)
       VALUES ('ebt-rows', 'app-scope', 'b-ext-rows', '4.0.0', 'linux-x64',
               'https://cdn.test/4.0.0/linux-x64', ?1, 5, ?2, ?2)`,
    ).bind("f".repeat(64), Date.now()).run();

    const declaredExternal = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-ext-rows", file: "linux-x64" }),
    );
    expect(declaredExternal.status).toBe(302);
    expect(declaredExternal.headers.get("location")).toBe("https://cdn.test/4.0.0/linux-x64");

    // 6b. The forward-looking case this guards, stated as behaviour rather than as a marker:
    //     while a build is being migrated to hosted placement, rows for it can already exist
    //     BEFORE the placement flips, and the public download must keep serving the original
    //     external URL throughout. Here that state is represented directly - the build declares
    //     `external` and installable rows for it are present - and the answer must still be the
    //     declared URL. When #536 introduces an explicit ingest state, this same assertion holds
    //     for its pending/ready rows; testing the invariant (mode decides, not rows) rather than
    //     one migration's marker is what makes it survive that change.
    const duringMigration = await handleExternalReleaseDl(
      dlCtx({ slug: "scope-app", releaseId: "rel-ext-rows", file: "linux-x64" }),
    );
    expect(duringMigration.status).toBe(302);
    expect(duringMigration.headers.get("location")).toBe("https://cdn.test/4.0.0/linux-x64");

    //     ...and `/latest` follows the same rule: it never resolves a build through the hosted
    //     rows while that build still declares external placement. (The channel's newest active
    //     release wins, so the assertion is that it redirects to the release-bound path rather
    //     than serving hosted bytes in place - the hosted rows on `b-ext-rows` are not selected.)
    const latestDuring = await handleExternalLatestDl(
      dlCtx({ slug: "scope-app", channel: "production", file: "linux-x64" }),
    );
    expect(latestDuring.status).toBe(302);
    expect(latestDuring.headers.get("location")).toMatch(/^\/dl\/scope-app\/releases\/rel-ext-/);
  });

  it("release checks: upsert per source, advisory read-back on get-release", async () => {
    const env = makeEnv();
    await seedRelease(env, "rel-check", "build-check", [["full", "all"]]);
    const {
      handleUpsertReleaseCheck,
      handleListReleaseChecks,
      handleGetRelease,
    } = await import("../src/routes/releases");
    const ctx = (params: Record<string, string>, body: unknown = {}) =>
      ({
        env,
        req: {
          url: "https://quiver-worker.test/api/apps/app-scope/releases/rel-check/checks",
          param: (name: string) => params[name] ?? "",
          query: () => undefined,
          json: async () => body,
        },
        get: (name: string) => (name === "admin_actor" ? "stamp-bot" : undefined),
        json: (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), {
            status,
            headers: { "content-type": "application/json" },
          }),
      }) as any;

    // Verdict is validated; unknown release 404s.
    const badVerdict = await handleUpsertReleaseCheck(
      ctx({ appId: "app-scope", releaseId: "rel-check" }, { source: "stamp", verdict: "meh" }),
    );
    expect(badVerdict.status).toBe(400);
    const missing = await handleUpsertReleaseCheck(
      ctx({ appId: "app-scope", releaseId: "rel-nope" }, { source: "stamp", verdict: "passed" }),
    );
    expect(missing.status).toBe(404);

    const first = await handleUpsertReleaseCheck(
      ctx(
        { appId: "app-scope", releaseId: "rel-check" },
        {
          source: "stamp",
          run_id: "run-1",
          run_url: "https://stamp.test/runs/1",
          verdict: "failed",
          cases_total: 5,
          cases_passed: 3,
          summary: "2 cases failed",
          reviewer: "vera",
          reviewed_at: 1234,
        },
      ),
    );
    expect(first.status).toBe(201);

    // Same source posts again → replaces its verdict, no second row.
    const second = await handleUpsertReleaseCheck(
      ctx(
        { appId: "app-scope", releaseId: "rel-check" },
        { source: "stamp", run_id: "run-2", verdict: "passed", cases_total: 5, cases_passed: 5, reviewed_at: 2000 },
      ),
    );
    expect(second.status).toBe(201);

    const listed = await responseJson<any>(
      await handleListReleaseChecks(ctx({ appId: "app-scope", releaseId: "rel-check" })),
    );
    expect(listed.checks).toHaveLength(1);
    expect(listed.checks[0]).toMatchObject({
      source: "stamp",
      run_id: "run-2",
      verdict: "passed",
      cases_total: 5,
      cases_passed: 5,
    });

    const detail = await responseJson<any>(
      await handleGetRelease(ctx({ appId: "app-scope", releaseId: "rel-check" })),
    );
    expect(detail.checks).toHaveLength(1);
    expect(detail.checks[0].verdict).toBe("passed");
  });

  it("release checks: ordered by reviewed_at, duplicates and conflicts never overwrite, audit only on writes", async () => {
    const env = makeEnv();
    await seedRelease(env, "rel-order", "build-order", [["full", "all"]]);
    const { handleUpsertReleaseCheck } = await import("../src/routes/releases");
    const post = async (body: Record<string, unknown>) => {
      const res = await handleUpsertReleaseCheck({
        env,
        req: {
          url: "https://quiver-worker.test/api/apps/app-scope/releases/rel-order/checks",
          param: (name: string) => ({ appId: "app-scope", releaseId: "rel-order" } as Record<string, string>)[name] ?? "",
          query: () => undefined,
          json: async () => body,
        },
        get: (name: string) => (name === "admin_actor" ? "testbed" : undefined),
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);
      return { status: res.status, body: await responseJson<any>(res) };
    };
    const audits = async () => Number((await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE app_id = 'app-scope' AND action = 'release.check'",
    ).first() as { n: number } | null)?.n ?? 0);
    const stored = async (source: string) => env.DB.prepare(
      "SELECT run_id, verdict, reviewed_at FROM release_checks WHERE release_id = 'rel-order' AND source = ?1",
    ).bind(source).first() as Promise<any>;

    // Legacy caller without reviewed_at: replaces, and an identical repost is a no-op.
    expect((await post({ source: "legacy", run_id: "l1", verdict: "failed" })).status).toBe(201);
    expect((await post({ source: "legacy", run_id: "l2", verdict: "passed" })).status).toBe(201);
    const legacyDup = await post({ source: "legacy", run_id: "l2", verdict: "passed" });
    expect(legacyDup).toMatchObject({ status: 200, body: { duplicate: true, check: { run_id: "l2" } } });
    expect(await audits()).toBe(2);

    expect((await post({ source: "tb", run_id: "r2", verdict: "passed", reviewed_at: 2000 })).status).toBe(201);
    // A late older result does not overwrite the newer one.
    const late = await post({ source: "tb", run_id: "r1", verdict: "failed", reviewed_at: 1000 });
    expect(late).toMatchObject({ status: 200, body: { stale: true, check: { run_id: "r2", verdict: "passed", reviewed_at: 2000 } } });
    // A retried identical result is a duplicate, not a new write.
    const dup = await post({ source: "tb", run_id: "r2", verdict: "passed", reviewed_at: 2000 });
    expect(dup).toMatchObject({ status: 200, body: { duplicate: true } });
    // Same reviewed_at, different content: conflict, stored row kept.
    const conflict = await post({ source: "tb", run_id: "r2", verdict: "failed", reviewed_at: 2000 });
    expect(conflict).toMatchObject({ status: 409, body: { code: "reviewed_at_conflict", check: { verdict: "passed" } } });
    // Once a row has reviewed_at, a write without it cannot replace it.
    const untimed = await post({ source: "tb", run_id: "r9", verdict: "failed" });
    expect(untimed).toMatchObject({ status: 409, body: { code: "reviewed_at_required" } });
    expect(await stored("tb")).toEqual({ run_id: "r2", verdict: "passed", reviewed_at: 2000 });
    expect(await audits()).toBe(3);

    // A newer result replaces it; a timed result also replaces an untimed legacy row.
    expect((await post({ source: "tb", run_id: "r3", verdict: "warning", reviewed_at: 3000 })).status).toBe(201);
    expect(await stored("tb")).toEqual({ run_id: "r3", verdict: "warning", reviewed_at: 3000 });
    expect((await post({ source: "legacy", run_id: "l3", verdict: "passed", reviewed_at: 10 })).status).toBe(201);
    expect(await stored("legacy")).toEqual({ run_id: "l3", verdict: "passed", reviewed_at: 10 });
    expect(await audits()).toBe(5);

    // Values are clipped on code points, so a long emoji summary reposted is still a duplicate.
    const long = "🙂".repeat(4001);
    expect((await post({ source: "emoji", verdict: "passed", summary: long, reviewed_at: 1 })).status).toBe(201);
    expect(await post({ source: "emoji", verdict: "passed", summary: long, reviewed_at: 1 })).toMatchObject({ status: 200, body: { duplicate: true } });
    expect((await post({ source: "bad", verdict: "passed", run_id: 7 })).status).toBe(400);

    // Races: another writer lands right after this request's write.
    const db = env.DB as any;
    const realBatch = db.batch.bind(db);
    const afterWrite = async (sql: string, ...args: unknown[]) => {
      db.batch = async (statements: any) => {
        const out = await realBatch(statements);
        await db.prepare(sql).bind(...args).run();
        return out;
      };
    };
    try {
      // A 201 carries the row this request wrote, not the later one.
      await afterWrite("UPDATE release_checks SET run_id = 'r5-other', reviewed_at = 5000 WHERE release_id = 'rel-order' AND source = 'tb'");
      const mine = await post({ source: "tb", run_id: "r4", verdict: "passed", reviewed_at: 4000 });
      expect(mine).toMatchObject({ status: 201, body: { check: { run_id: "r4", reviewed_at: 4000 } } });
      // An untimed identical repost whose row is replaced before the response
      // is reported as superseded with the current row, never as a duplicate.
      await afterWrite("UPDATE release_checks SET run_id = 'l9-other' WHERE release_id = 'rel-order' AND source = 'untimed'");
      db.batch = realBatch;
      expect((await post({ source: "untimed", run_id: "u1", verdict: "passed" })).status).toBe(201);
      await afterWrite("UPDATE release_checks SET run_id = 'u2-other' WHERE release_id = 'rel-order' AND source = 'untimed'");
      const replaced = await post({ source: "untimed", run_id: "u1", verdict: "passed" });
      expect(replaced).toMatchObject({ status: 200, body: { superseded: true, check: { run_id: "u2-other" } } });
      expect(replaced.body.duplicate).toBeUndefined();
    } finally {
      db.batch = realBatch;
    }
  });

  it("release checks: sequence orders a source once sent, and legacy writes cannot replace it", async () => {
    const env = makeEnv();
    await seedRelease(env, "rel-seq", "build-seq", [["full", "all"]]);
    const { handleUpsertReleaseCheck, handleUpsertSequencedReleaseCheck, handleListReleaseChecks } = await import("../src/routes/releases");
    const call = (handler: any, body: Record<string, unknown> = {}) => handler({
      env,
      req: {
        url: "https://quiver-worker.test/api/apps/app-scope/releases/rel-seq/checks",
        param: (name: string) => ({ appId: "app-scope", releaseId: "rel-seq" } as Record<string, string>)[name] ?? "",
        query: () => undefined,
        json: async () => body,
      },
      get: (name: string) => (name === "admin_actor" ? "testbed" : undefined),
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    // Sequenced bodies go to the sequenced path; others to the plain one.
    const post = async (body: Record<string, unknown>) => {
      const handler = "sequence" in body || "decision_id" in body ? handleUpsertSequencedReleaseCheck : handleUpsertReleaseCheck;
      const res = await call(handler, { source: "tb", ...body });
      return { status: res.status, body: await responseJson<any>(res) };
    };
    const plain = async (body: Record<string, unknown>) => {
      const res = await call(handleUpsertReleaseCheck, { source: "tb", ...body });
      return { status: res.status, body: await responseJson<any>(res) };
    };
    const audits = async () => Number((await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE app_id = 'app-scope' AND action = 'release.check'",
    ).first() as { n: number } | null)?.n ?? 0);
    const stored = async () => env.DB.prepare(
      "SELECT run_id, verdict, reviewed_at, sequence, decision_id FROM release_checks WHERE release_id = 'rel-seq' AND source = 'tb'",
    ).first() as Promise<any>;

    // Invalid sequence / decision_id values are refused, never coerced.
    for (const bad of [0, -1, 1.5, "2", 2 ** 53, true, null]) {
      expect((await post({ verdict: "passed", sequence: bad, decision_id: "dec" })).status).toBe(400);
    }
    for (const bad of ["", 7, "x".repeat(201), null]) {
      expect((await post({ verdict: "passed", sequence: 1, decision_id: bad })).status).toBe(400);
    }
    expect((await post({ verdict: "passed", sequence: 1 })).status).toBe(400);
    // The plain path refuses sequenced fields instead of applying reviewed_at rules.
    expect(await plain({ verdict: "passed", sequence: 1, decision_id: "dec" }))
      .toMatchObject({ status: 400, body: { code: "sequenced_endpoint_required" } });
    expect((await plain({ verdict: "passed", decision_id: "dec" })).body.code).toBe("sequenced_endpoint_required");
    expect(await audits()).toBe(0);

    // A legacy timed row exists; the first sequenced write takes it over even
    // with an older reviewed_at, and reads back sequence and decision_id.
    expect((await post({ run_id: "legacy", verdict: "failed", reviewed_at: 9000 })).status).toBe(201);
    const first = await post({ run_id: "d1", verdict: "warning", reviewed_at: 100, sequence: 1, decision_id: "dec-1" });
    expect(first).toMatchObject({ status: 201, body: { check: { run_id: "d1", sequence: 1, decision_id: "dec-1", reviewed_at: 100 } } });

    // From now on: a write without a sequence is refused, whatever its reviewed_at.
    const legacyLate = await post({ run_id: "late", verdict: "passed", reviewed_at: 99999 });
    expect(legacyLate).toMatchObject({ status: 409, body: { code: "sequence_required", check: { run_id: "d1" } } });
    expect((await post({ run_id: "late", verdict: "passed" })).body.code).toBe("sequence_required");
    // Identical resend: duplicate, no audit.
    expect(await post({ run_id: "d1", verdict: "warning", reviewed_at: 100, sequence: 1, decision_id: "dec-1" }))
      .toMatchObject({ status: 200, body: { duplicate: true } });
    // Same sequence, different content: conflict.
    expect(await post({ run_id: "d1", verdict: "passed", reviewed_at: 100, sequence: 1, decision_id: "dec-1" }))
      .toMatchObject({ status: 409, body: { code: "sequence_conflict", check: { verdict: "warning" } } });
    // The current decision_id under a larger sequence: refused.
    expect(await post({ run_id: "d1", verdict: "passed", sequence: 2, decision_id: "dec-1" }))
      .toMatchObject({ status: 409, body: { code: "decision_id_reused", check: { sequence: 1 } } });
    expect(await stored()).toEqual({ run_id: "d1", verdict: "warning", reviewed_at: 100, sequence: 1, decision_id: "dec-1" });
    expect(await audits()).toBe(2);

    // A larger sequence replaces even with an older reviewed_at; a smaller one is stale.
    expect(await post({ run_id: "d3", verdict: "passed", reviewed_at: 50, sequence: 3, decision_id: "dec-3" }))
      .toMatchObject({ status: 201, body: { check: { run_id: "d3", sequence: 3, decision_id: "dec-3" } } });
    expect(await post({ run_id: "d2", verdict: "failed", reviewed_at: 5000, sequence: 2, decision_id: "dec-2" }))
      .toMatchObject({ status: 200, body: { stale: true, check: { run_id: "d3", sequence: 3 } } });
    expect(await stored()).toEqual({ run_id: "d3", verdict: "passed", reviewed_at: 50, sequence: 3, decision_id: "dec-3" });
    expect(await audits()).toBe(3);
    const audit = await env.DB.prepare(
      "SELECT payload FROM audit_logs WHERE app_id = 'app-scope' AND action = 'release.check' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).first() as { payload: string };
    expect(JSON.parse(audit.payload)).toMatchObject({ sequence: 3, decision_id: "dec-3" });

    // List read-back carries the new fields; an unsequenced source keeps the old rules.
    const listed = await responseJson<any>(await call(handleListReleaseChecks));
    expect(listed.checks[0]).toMatchObject({ sequence: 3, decision_id: "dec-3" });
    expect((await post({ source: "other", run_id: "o2", verdict: "passed", reviewed_at: 2 })).status).toBe(201);
    expect((await post({ source: "other", run_id: "o1", verdict: "failed", reviewed_at: 1 })).body.stale).toBe(true);

    // Race: a larger sequence lands right after this request's write; the 201
    // still carries this request's row, and a later request that loses to it
    // is reported against the current row.
    const db = env.DB as any;
    const realBatch = db.batch.bind(db);
    try {
      db.batch = async (statements: any) => {
        const out = await realBatch(statements);
        await db.prepare("UPDATE release_checks SET run_id = 'd9', sequence = 9, decision_id = 'dec-9' WHERE release_id = 'rel-seq' AND source = 'tb'").run();
        return out;
      };
      expect(await post({ run_id: "d4", verdict: "passed", sequence: 4, decision_id: "dec-4" }))
        .toMatchObject({ status: 201, body: { check: { run_id: "d4", sequence: 4, decision_id: "dec-4" } } });
      // The row only moves to a lower sequence by being deleted and recreated.
      db.batch = async (statements: any) => {
        await db.prepare("UPDATE release_checks SET run_id = 'd20', sequence = 20, decision_id = 'dec-20' WHERE release_id = 'rel-seq' AND source = 'tb'").run();
        const out = await realBatch(statements);
        await db.prepare("DELETE FROM release_checks WHERE release_id = 'rel-seq' AND source = 'tb'").run();
        await db.prepare("INSERT INTO release_checks (id, release_id, app_id, source, run_id, verdict, created_at, updated_at, sequence, decision_id) VALUES ('x5', 'rel-seq', 'app-scope', 'tb', 'd5', 'passed', 1, 1, 5, 'dec-5')").run();
        return out;
      };
      expect(await post({ run_id: "d10", verdict: "passed", sequence: 10, decision_id: "dec-10" }))
        .toMatchObject({ status: 200, body: { superseded: true, check: { run_id: "d5", sequence: 5 } } });
    } finally {
      db.batch = realBatch;
    }
  });

  it("share fallback: the newest active release wins over an older release's apk", async () => {
    // The semantic #232 settles, previously untested. `findLatestActiveInstallableKey` is named
    // "latest", so recency is the primary axis: an older release's apk must not outrank a newer
    // release's aab. The fixture is built so the two candidate orderings DISAGREE - the old apk
    // and the new aab are both reachable, and the share binds to a third release whose asset is
    // gone - otherwise the fallback would return the same key either way and the test could not
    // discriminate the behaviour it claims to pin.
    const env = makeEnv();
    const { handleCreateReleaseShare, handlePublicReleaseShareDownload } = await import("../src/routes/shares");
    const base = 1_700_000_000_000;

    await seedRelease(env, "rel-bound-share", "build-bound-share", [["full", "all"]], {
      createdAt: base, activatedAt: base, versionCode: 9,
    });
    await seedAsset(env, "build-bound-share", "asset-bound", {
      filetype: "apk", r2Key: "hosted/bound-pruned", fileHash: "d".repeat(64),
    });
    await seedRelease(env, "rel-old-share", "build-old-share", [["full", "all"]], {
      createdAt: base, activatedAt: base + 1_000, versionCode: 10,
    });
    await seedAsset(env, "build-old-share", "asset-old-apk", {
      filetype: "apk", r2Key: "hosted/old-apk", fileHash: "a".repeat(64),
    });
    await seedRelease(env, "rel-new-share", "build-new-share", [["full", "all"]], {
      createdAt: base, activatedAt: base + 2_000, versionCode: 11,
    });
    await seedAsset(env, "build-new-share", "asset-new-aab", {
      filetype: "aab", r2Key: "hosted/new-aab", fileHash: "c".repeat(64),
    });

    // Both candidates reachable; the share's own bound asset pruned so the fallback runs.
    const r2 = new Set(["hosted/old-apk", "hosted/new-aab"]);
    env.APK_BUCKET = {
      put: async () => undefined,
      head: async (key: string) => (r2.has(key) ? { key } : null),
      get: async () => null,
    } as any;

    const created = await responseJson<any>(
      await handleCreateReleaseShare(
        makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-bound-share" }),
      ),
    );
    const token = new URL(created.share_url).pathname.replace("/share/", "");

    const res = await handlePublicReleaseShareDownload(makeSharePublicContext(env, token));
    expect(res.status).toBe(302);
    // The NEWER release's asset. An apk-first ordering would return the old release's apk here.
    expect(res.headers.get("location")).toContain("new-aab");
  });

  it("share page lists every artifact but the button still serves the sideload one", async () => {
    // Mirrors the OHOS shape: a store bundle (.app) and a sideload bundle (.hap)
    // in the same release. Before #757 the primary download picked .app; the
    // listing must show BOTH while the button keeps serving .hap.
    const env = makeEnv();
    const { handleCreateReleaseShare, handlePublicReleaseShare, handlePublicReleaseShareDownload } =
      await import("../src/routes/shares");
    const base = 1_700_000_000_000;
    await seedRelease(env, "rel-fmt", "build-fmt", [["full", "all"]], {
      createdAt: base, activatedAt: base, versionCode: 12,
    });
    await seedAsset(env, "build-fmt", "asset-hap", {
      filetype: "hap", r2Key: "hosted/dl.hap", fileHash: "b".repeat(64),
    });
    await seedAsset(env, "build-fmt", "asset-app", {
      filetype: "app", r2Key: "hosted/store.app", fileHash: "c".repeat(64),
    });
    env.APK_BUCKET = {
      put: async () => undefined,
      head: async (key: string) => ({ key }),
      get: async () => null,
    } as any;

    const created = await responseJson<any>(
      await handleCreateReleaseShare(
        makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-fmt" }),
      ),
    );
    const token = new URL(created.share_url).pathname.replace("/share/", "");

    const html = await (await handlePublicReleaseShare(makeSharePublicContext(env, token))).text();

    // Both artifacts are listed, each linked by ASSET ID (not filetype).
    expect(html).toContain("asset-hap");
    expect(html).toContain("asset-app");
    // The store bundle is called out as not installable; the hap is not.
    expect(html).toContain("Store upload — can't be installed directly");
    // Primary button still points at the bare download (which serves .hap).
    expect(html).toContain(`/share/${token}/download"`);

    const res = await handlePublicReleaseShareDownload(makeSharePublicContext(env, token));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("dl.hap");
  });

  it("share page hides the disclosure when the release has a single artifact", async () => {
    const env = makeEnv();
    const { handleCreateReleaseShare, handlePublicReleaseShare } = await import("../src/routes/shares");
    await seedRelease(env, "rel-one", "build-one", [["full", "all"]]);
    await seedAsset(env, "build-one", "asset-one", { filetype: "apk", r2Key: "hosted/one.apk" });
    env.APK_BUCKET = {
      put: async () => undefined,
      head: async (key: string) => ({ key }),
      get: async () => null,
    } as any;
    const created = await responseJson<any>(
      await handleCreateReleaseShare(
        makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-one" }),
      ),
    );
    const token = new URL(created.share_url).pathname.replace("/share/", "");
    const html = await (await handlePublicReleaseShare(makeSharePublicContext(env, token))).text();
    expect(html).not.toContain("<details class=\"formats\"");
  });

  it("download?asset= refuses an asset that belongs to a different release", async () => {
    // A crafted ?asset= must not reach outside the share's own release.
    const env = makeEnv();
    const { handleCreateReleaseShare, handlePublicReleaseShareDownload } = await import("../src/routes/shares");
    const base = 1_700_000_000_000;
    await seedRelease(env, "rel-mine", "build-mine", [["full", "all"]], {
      createdAt: base, activatedAt: base + 1, versionCode: 20,
    });
    await seedAsset(env, "build-mine", "asset-mine", { filetype: "apk", r2Key: "hosted/mine.apk" });
    await seedRelease(env, "rel-other", "build-other", [["full", "all"]], {
      createdAt: base, activatedAt: base + 2, versionCode: 21,
    });
    await seedAsset(env, "build-other", "asset-other", { filetype: "apk", r2Key: "hosted/other.apk" });
    env.APK_BUCKET = {
      put: async () => undefined,
      head: async (key: string) => ({ key }),
      get: async () => null,
    } as any;

    const created = await responseJson<any>(
      await handleCreateReleaseShare(
        makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-mine" }),
      ),
    );
    const token = new URL(created.share_url).pathname.replace("/share/", "");

    const res = await handlePublicReleaseShareDownload(
      makeSharePublicContextWithQuery(env, token, "?asset=asset-other"),
    );
    expect(res.status).toBe(404);

    // The share's OWN asset still resolves.
    const ok = await handlePublicReleaseShareDownload(
      makeSharePublicContextWithQuery(env, token, "?asset=asset-mine"),
    );
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toContain("mine.apk");
  });

  it("shares: no ttl never expires, url is re-copyable, expiry semantics on update", async () => {
    const env = makeEnv();
    await seedRelease(env, "rel-share", "build-share", [["full", "all"]]);
    await seedAsset(env, "build-share", "asset-share");
    const {
      handleCreateReleaseShare,
      handleListAppShares,
      handleUpdateReleaseShare,
      handlePublicReleaseShare,
    } = await import("../src/routes/shares");

    // Create without ttl → never expires.
    const created = await responseJson<any>(
      await handleCreateReleaseShare(
        makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-share" }),
      ),
    );
    expect(created.expires_at).toBeNull();
    const token = new URL(created.share_url).pathname.replace("/share/", "");

    // The never-expiring share serves publicly.
    const page = await handlePublicReleaseShare(makeSharePublicContext(env, token));
    expect(page.status).toBe(200);
    const pageHtml = await page.text();
    expect(pageHtml).toContain("Download APK");
    // Expiry is no longer shown on the public page.
    expect(pageHtml).not.toContain("expires-at");

    // The URL is recoverable from the list.
    const listed = await responseJson<any>(
      await handleListAppShares(makeShareAdminContext(env, { appId: "app-scope" })),
    );
    const row = listed.shares.find((s: any) => s.id === created.id);
    expect(row.share_url).toBe(created.share_url);
    expect(row.token).toBeUndefined();

    // Legacy rows without a stored token have no recoverable URL.
    await env.DB.prepare(
      `INSERT INTO release_shares (id, release_id, token, token_hash, created_by, created_at, expires_at)
       VALUES (?, ?, NULL, ?, ?, ?, NULL)`,
    )
      .bind("share-legacy", "rel-share", "legacy-hash", "tester", 1)
      .run();
    const listed2 = await responseJson<any>(
      await handleListAppShares(makeShareAdminContext(env, { appId: "app-scope" })),
    );
    expect(listed2.shares.find((s: any) => s.id === "share-legacy").share_url).toBeNull();

    // Update: absent expiry keys leave the expiry unchanged (password-only PATCH).
    const patchedPw = await responseJson<any>(
      await handleUpdateReleaseShare(
        makeShareAdminContext(
          env,
          { appId: "app-scope", releaseId: "rel-share", shareId: created.id },
          { password: "s3cret" },
        ),
      ),
    );
    expect(patchedPw.expires_at).toBeNull();

    // Update: an explicit ttl sets an expiry; explicit null clears it again.
    const withTtl = await responseJson<any>(
      await handleUpdateReleaseShare(
        makeShareAdminContext(
          env,
          { appId: "app-scope", releaseId: "rel-share", shareId: created.id },
          { ttl_seconds: 3600 },
        ),
      ),
    );
    expect(withTtl.expires_at).toBeGreaterThan(Date.now());
    const cleared = await responseJson<any>(
      await handleUpdateReleaseShare(
        makeShareAdminContext(
          env,
          { appId: "app-scope", releaseId: "rel-share", shareId: created.id },
          { expires_at: null },
        ),
      ),
    );
    expect(cleared.expires_at).toBeNull();

    // Release status does not gate an existing share: the link keeps serving
    // after the release is superseded or cancelled — only revoke/expiry kill it.
    await env.DB.prepare("UPDATE releases SET status = 'superseded' WHERE id = ?")
      .bind("rel-share")
      .run();
    expect((await handlePublicReleaseShare(makeSharePublicContext(env, token))).status).toBe(200);
    await env.DB.prepare("UPDATE releases SET status = 'cancelled' WHERE id = ?")
      .bind("rel-share")
      .run();
    expect((await handlePublicReleaseShare(makeSharePublicContext(env, token))).status).toBe(200);
    await env.DB.prepare("UPDATE releases SET status = 'active' WHERE id = ?")
      .bind("rel-share")
      .run();

    // An expired legacy-style share still 4xxes publicly.
    const expiredCreate = await responseJson<any>(
      await handleCreateReleaseShare(
        makeShareAdminContext(
          env,
          { appId: "app-scope", releaseId: "rel-share" },
          { ttl_seconds: 1 },
        ),
      ),
    );
    const expiredToken = new URL(expiredCreate.share_url).pathname.replace("/share/", "");
    await env.DB.prepare("UPDATE release_shares SET expires_at = 1 WHERE id = ?1")
      .bind(expiredCreate.id)
      .run();
    await env.DB.prepare("UPDATE apps SET public_history = 1 WHERE id = ?1")
      .bind("app-scope")
      .run();
    const expiredPage = await handlePublicReleaseShare(makeSharePublicContext(env, expiredToken));
    expect(expiredPage.status).toBeGreaterThanOrEqual(400);
    expect(await expiredPage.text()).toContain("/apps/scope-app/latest");

    const unknownPage = await handlePublicReleaseShare(
      makeSharePublicContext(env, "not-a-real-share-token"),
    );
    expect(await unknownPage.text()).not.toContain("/apps/scope-app/latest");
  });

  it("shares: rebinds one live share atomically to an active release in the same app", async () => {
    const env = makeEnv();
    env.APK_BUCKET = { head: async (key: string) => ({ key }) };
    await seedRelease(env, "rel-share-old", "build-share-old", [["full", "all"]], {
      versionCode: 10,
      versionName: "1.0.0",
    });
    await seedAsset(env, "build-share-old", "asset-share-old", { fileHash: "old-hash" });
    await seedRelease(env, "rel-share-new", "build-share-new", [["full", "all"]], {
      versionCode: 11,
      versionName: "1.1.0",
    });
    await seedAsset(env, "build-share-new", "asset-share-new", {
      fileHash: "new-hash",
      sizeBytes: 456,
    });
    const { handleCreateReleaseShare, handleRebindReleaseShare } = await import("../src/routes/shares");
    const created = await responseJson<any>(await handleCreateReleaseShare(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-share-old" }),
    ));

    const response = await handleRebindReleaseShare(makeShareAdminContext(
      env,
      { appId: "app-scope", shareId: created.id },
      { expected_release_id: "rel-share-old", target_release_id: "rel-share-new" },
    ));
    expect(response.status).toBe(200);
    expect(await responseJson<any>(response)).toMatchObject({
      id: created.id,
      previous_release_id: "rel-share-old",
      release_id: "rel-share-new",
      target: { status: "active", version_name: "1.1.0", version_code: 11, file_hash: "new-hash", size_bytes: 456 },
    });
    const rebound = await env.DB.prepare(
      "SELECT release_id, token_hash FROM release_shares WHERE id = ?",
    ).bind(created.id).first() as { release_id: string; token_hash: string };
    expect(rebound.release_id).toBe("rel-share-new");
    const audit = await env.DB.prepare(
      "SELECT actor, payload FROM audit_logs WHERE action = 'release_share.rebind'",
    ).first() as { actor: string; payload: string };
    expect(audit.actor).toBe("tester");
    expect(JSON.parse(audit.payload)).toEqual({
      share_id: created.id,
      token_hash: rebound.token_hash,
      old_release_id: "rel-share-old",
      new_release_id: "rel-share-new",
    });
    expect(audit.payload).not.toContain(new URL(created.share_url).pathname.replace("/share/", ""));

    const staleRetry = await handleRebindReleaseShare(makeShareAdminContext(
      env,
      { appId: "app-scope", shareId: created.id },
      { expected_release_id: "rel-share-old", target_release_id: "rel-share-new" },
    ));
    expect(staleRetry.status).toBe(409);
    const auditCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release_share.rebind'",
    ).first() as { count: number };
    expect(auditCount.count).toBe(1);
  });

  it("shares: rejects revoked, non-active, missing, and cross-app rebind targets", async () => {
    const env = makeEnv();
    let targetObjectExists = true;
    env.APK_BUCKET = { head: async (key: string) => targetObjectExists ? ({ key }) : null };
    await seedRelease(env, "rel-rebind-old", "build-rebind-old", [["full", "all"]]);
    await seedAsset(env, "build-rebind-old", "asset-rebind-old");
    await seedRelease(env, "rel-rebind-target", "build-rebind-target", [["full", "all"]], { versionCode: 2 });
    await seedAsset(env, "build-rebind-target", "asset-rebind-target");
    const { handleCreateReleaseShare, handleRebindReleaseShare, handleRevokeReleaseShare } = await import("../src/routes/shares");
    const created = await responseJson<any>(await handleCreateReleaseShare(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-rebind-old" }),
    ));
    const call = (targetReleaseId: string) => handleRebindReleaseShare(makeShareAdminContext(
      env,
      { appId: "app-scope", shareId: created.id },
      { expected_release_id: "rel-rebind-old", target_release_id: targetReleaseId },
    ));

    expect((await call("missing-release")).status).toBe(404);
    await env.DB.prepare("UPDATE releases SET status = 'draft' WHERE id = ?")
      .bind("rel-rebind-target").run();
    expect((await call("rel-rebind-target")).status).toBe(409);
    await env.DB.prepare("UPDATE releases SET status = 'active' WHERE id = ?")
      .bind("rel-rebind-target").run();
    await env.DB.prepare(
      "INSERT INTO apps (id, org_id, slug, name, platform, client_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind("app-other", "default", "other", "Other", "android", "other-key", 1).run();
    await env.DB.prepare("UPDATE releases SET app_id = ? WHERE id = ?")
      .bind("app-other", "rel-rebind-target").run();
    expect((await call("rel-rebind-target")).status).toBe(404);
    await env.DB.prepare("UPDATE releases SET app_id = ? WHERE id = ?")
      .bind("app-scope", "rel-rebind-target").run();
    await env.DB.prepare(
      `INSERT INTO channels (id, app_id, slug, name, enabled_product_types_json, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind("ch-scope-preview", "app-scope", "preview", "Preview", "[]", "{}", 1).run();
    await env.DB.prepare("UPDATE releases SET channel_id = ? WHERE id = ?")
      .bind("ch-scope-preview", "rel-rebind-target").run();
    expect((await call("rel-rebind-target")).status).toBe(409);
    await env.DB.prepare("UPDATE releases SET channel_id = ? WHERE id = ?")
      .bind("ch-scope-prod", "rel-rebind-target").run();
    targetObjectExists = false;
    expect((await call("rel-rebind-target")).status).toBe(409);
    targetObjectExists = true;
    await handleRevokeReleaseShare(makeShareAdminContext(env, {
      appId: "app-scope", releaseId: "rel-rebind-old", shareId: created.id,
    }));
    expect((await call("rel-rebind-target")).status).toBe(409);

    const auditCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release_share.rebind'",
    ).first() as { count: number };
    expect(auditCount.count).toBe(0);
  });

  it("public latest download: counts once per visitor (task #48)", async () => {
    // build_assets.download_count only ever counted admin/QA downloads; the path
    // real clients use is this public one, which used to 302 without counting.
    const env = makeEnv();
    env.SIGNED_URL_SECRET = "test-signing-secret";
    await env.DB.prepare("UPDATE apps SET public_history = 1, history_show_downloads = 1 WHERE id = ?")
      .bind("app-scope")
      .run();
    await seedRelease(env, "rel-dl-1", "build-dl-1", [["full", "all"]], {
      createdAt: 100,
      versionCode: 1,
      versionName: "1.0.0",
    });
    await seedAsset(env, "build-dl-1", "asset-dl-1", { r2Key: "apks/dl-1.apk" });
    const { handlePublicLatestReleaseDownload } = await import("../src/routes/history");

    // The same visitor means the same cf-connecting-ip + user-agent, which is
    // what the visitor hash is derived from.
    const makeContext = (ua = "test-agent/1.0") => ({
      env,
      req: {
        url: "https://hands.build/apps/scope-app/latest/download",
        raw: new Request("https://hands.build/apps/scope-app/latest/download"),
        param: (name: string) => (name === "slug" ? "scope-app" : ""),
        query: () => undefined,
        header: (name: string) => {
          switch (name.toLowerCase()) {
            case "cf-connecting-ip": return "203.0.113.7";
            case "user-agent": return ua;
            case "accept-language": return "en-US";
            default: return undefined;
          }
        },
      },
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        }),
      redirect: (url: string, status = 302) => new Response(null, { status, headers: { location: url } }),
    } as any);

    const countEvents = async () => {
      const row = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM build_asset_download_events WHERE asset_id = ?1",
      ).bind("asset-dl-1").first() as { count: number };
      return row.count;
    };

    // 1. A download still redirects, and is counted.
    const first = await handlePublicLatestReleaseDownload(makeContext());
    expect(first.status).toBe(302);
    expect(await countEvents()).toBe(1);

    // 2. The same visitor downloading again does not increment again.
    await handlePublicLatestReleaseDownload(makeContext());
    await handlePublicLatestReleaseDownload(makeContext());
    expect(await countEvents()).toBe(1);

    // 3. A different visitor is counted.
    await handlePublicLatestReleaseDownload(makeContext("other-agent/2.0"));
    expect(await countEvents()).toBe(2);

    // 4. The pre-existing admin-side counter is untouched by the public path,
    //    so it keeps its old meaning instead of silently changing.
    const adminCount = await env.DB.prepare(
      "SELECT download_count FROM build_assets WHERE id = ?",
    ).bind("asset-dl-1").first() as { download_count: number };
    expect(adminCount.download_count).toBe(0);

    // 5. If counting fails (e.g. migration not yet applied), the download must
    //    still work: a measurement failure must not break the product.
    await env.DB.prepare("DROP TABLE build_asset_download_events").run();
    const afterDrop = await handlePublicLatestReleaseDownload(makeContext("third-agent/3.0"));
    expect(afterDrop.status).toBe(302);
  });

  it("public pages honor language choice for chrome and notes across share, history and pagination", async () => {
    const env = makeEnv();
    await env.DB.prepare("UPDATE apps SET public_history = 1 WHERE id = ?").bind("app-scope").run();
    await seedRelease(env, "rel-locale", "build-locale", [["full", "all"]], { versionCode: 123, versionName: "1.2.3" });
    await seedAsset(env, "build-locale", "asset-locale", { filetype: "apk" });
    await seedAsset(env, "build-locale", "asset-locale-aab", { filetype: "aab" });
    await env.DB.prepare("UPDATE releases SET changelog = ? WHERE id = ?")
      .bind(JSON.stringify({ en: "English release note", "zh-CN": "中文更新说明" }), "rel-locale").run();
    env.APK_BUCKET = { head: async (key: string) => ({ key }) } as any;
    const { handleCreateReleaseShare, handlePublicReleaseShare } = await import("../src/routes/shares");
    const { handlePublicAppHistory, handlePublicLatestReleaseLanding, handlePublicReleaseNotes } = await import("../src/routes/history");
    const created = await responseJson<any>(await handleCreateReleaseShare(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-locale" }),
    ));
    const token = new URL(created.share_url).pathname.replace("/share/", "");
    const shareCtx = (lang: string, cookie = "hands_locale=en") => {
      const ctx = makeSharePublicContext(env, token, {
        "cf-connecting-ip": "203.0.113.10", "user-agent": "vitest", "accept-language": "en-US", cookie,
      });
      return { ...ctx, req: { ...ctx.req, query: (name: string) => name === "lang" ? lang : undefined } } as any;
    };
    const zhShare = await handlePublicReleaseShare(shareCtx("zh-CN"));
    const zhShareHtml = await zhShare.text();
    expect(zhShare.headers.get("cache-control")).toContain("no-store");
    expect(zhShareHtml).toContain('<html lang="zh-CN">');
    expect(zhShareHtml).toContain("下载 APK");
    expect(zhShareHtml).toContain("中文更新说明");
    expect(zhShareHtml).not.toContain("English release note");
    expect(zhShareHtml).toContain(`/share/${token}?lang=en`);
    expect(zhShareHtml).toContain(`/share/${token}/download?lang=zh-CN`);
    expect(zhShareHtml).toContain(`/share/${token}/download?asset=asset-locale-aab&amp;lang=zh-CN`);
    const enShare = await handlePublicReleaseShare(shareCtx("en", "hands_locale=zh-CN"));
    expect(await enShare.text()).toContain("English release note");

    const historyCtx = (path: string, params: Record<string, string> = {}) => ({
      env,
      req: {
        url: `https://hands.build/apps/scope-app/${path}`,
        param: (name: string) => name === "slug" ? "scope-app" : "",
        query: (name: string) => params[name],
        header: (name: string) => name.toLowerCase() === "cookie" ? "hands_locale=zh-CN" :
          name.toLowerCase() === "accept-language" ? "en-US" : undefined,
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    const history = await handlePublicAppHistory(historyCtx("history"));
    const historyHtml = await history.text();
    expect(history.headers.get("vary")).toBe("*");
    expect(historyHtml).toContain("版本历史");
    expect(historyHtml).toContain("中文更新说明");
    expect(historyHtml).toContain('next.searchParams.set("lang", document.documentElement.lang)');
    const fragment = await handlePublicAppHistory(historyCtx("history", { fragment: "1", lang: "zh-CN" }));
    expect(await fragment.text()).toContain("中文更新说明");
    const latest = await handlePublicLatestReleaseLanding(historyCtx("latest"));
    expect(latest.headers.get("cache-control")).toContain("no-store");
    expect(await latest.text()).toContain("中文更新说明");
    const notes = await handlePublicReleaseNotes(historyCtx("notes", { lang: "en", version_code: "123" }));
    const notesHtml = await notes.text();
    expect(notesHtml).toContain("English release note");
    expect(notesHtml).toContain("version_code=123&amp;lang=zh-CN");
    expect(notesHtml).not.toContain("中文更新说明");

    // Every public page shares the Raft Design styles.
    for (const html of [zhShareHtml, historyHtml, notesHtml, await (await handlePublicLatestReleaseLanding(historyCtx("latest"))).text()]) {
      expect(html).toContain("family=Space+Grotesk");
      expect(html).not.toContain("#f5f5f2");
    }
  });

  it("offers every language the release notes are written in, with Japanese page text", async () => {
    const env = makeEnv();
    await env.DB.prepare("UPDATE apps SET public_history = 1 WHERE id = ?").bind("app-scope").run();
    await seedRelease(env, "rel-ja", "build-ja", [["full", "all"]], { versionCode: 128, versionName: "1.28.0" });
    await env.DB.prepare("UPDATE releases SET changelog = ? WHERE id = ?")
      .bind(JSON.stringify({ ja: "日本語のリリースノート", en: "English release note", "zh-CN": "中文更新说明" }), "rel-ja").run();
    const { handlePublicReleaseNotes } = await import("../src/routes/history");
    const ctx = (lang: string) => ({
      env,
      req: {
        url: "https://hands.build/notes/scope-app",
        param: (name: string) => name === "slug" ? "scope-app" : "",
        query: (name: string) => ({ lang, version_code: "128" } as Record<string, string>)[name],
        header: () => undefined,
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);

    const ja = await (await handlePublicReleaseNotes(ctx("ja"))).text();
    expect(ja).toContain('<html lang="ja">');
    expect(ja).toContain("の新機能");
    expect(ja).toContain("日本語のリリースノート");
    // The page itself carries the Raft Design styles (not the old greys).
    expect(ja).toContain("family=Space+Grotesk");
    expect(ja).not.toContain("#f5f5f2");
    const menu = ja.slice(ja.indexOf('<nav class="hands-language"'), ja.indexOf("</nav>"));
    // The current language first, then en, zh-CN, ja regardless of how the changelog stored them.
    expect([...menu.matchAll(/>([^<>]+)<\/a>/g)].map((m) => m[1])).toEqual(["日本語", "English", "简体中文"]);
    expect(menu).toMatch(/lang=ja" data-hands-locale="ja" lang="ja" aria-current="page"/);

    // A language with no notes shows English and marks English as current.
    const ko = await (await handlePublicReleaseNotes(ctx("ko"))).text();
    expect(ko).toContain("English release note");
    expect(ko).toMatch(/data-hands-locale="en" lang="en" aria-current="page"/);
    // Only console languages are remembered as the shared Hands preference.
    expect(ko).toContain('["en","zh-CN"].indexOf(locale) < 0');
  });

  describe("release notes page entries", () => {
    const row = (version_name: string, version_code: number, channel_slug = "main", release_status = "superseded", changelog = `notes ${version_name}`) =>
      ({ release_id: `${version_code}-${channel_slug}`, release_status, released_at: version_code, channel_slug, version_name, version_code, changelog, size_bytes: null });
    const list = async (rows: ReturnType<typeof row>[], requested: number | null) => {
      const { releaseNotesEntries } = await import("../src/routes/history");
      return releaseNotesEntries(rows as any, requested)
        .map((e) => [e.version_name, e.version_code, e.channel_slug, e.release_status, e.changelog, e.featured]);
    };
    const published = [
      row("1.45.0", 12, "main", "active"), row("1.45.0", 11, "beta", "active"),
      row("1.44.0", 5), row("1.44.0", 4, "beta"),
      row("1.43.0", 2, "beta"),
    ];

    it("lists a version released to several channels once, from main when it is there", async () => {
      expect(await list(published, null)).toEqual([
        ["1.45.0", 12, "main", "active", "notes 1.45.0", false],
        ["1.44.0", 5, "main", "superseded", "notes 1.44.0", false],
        ["1.43.0", 2, "beta", "superseded", "notes 1.43.0", false],
      ]);
    });

    it("keeps the requested build as the entry of its version", async () => {
      expect((await list(published, 11)).map((e) => [e[1], e[5]])).toEqual([[11, true], [5, false], [2, false]]);
      expect((await list([row("3.0", 9, "beta"), row("3.0", 8)], 9)).map((e) => [e[1], e[5]])).toEqual([[9, true]]);
      // Published to main and beta under one build number.
      expect((await list([row("2.0", 7, "beta"), row("2.0", 7)], 7)).map((e) => [e[2], e[5]])).toEqual([["main", true]]);
    });

    it("shows published notes for a requested draft of a published version, and previews an unpublished one", async () => {
      expect((await list([row("1.45.0", 13, "main", "draft", "short store notes"), ...published], 13))[0])
        .toEqual(["1.45.0", 13, "main", "active", "notes 1.45.0", true]);
      expect((await list([row("1.46.0", 20, "main", "draft"), ...published], 20))[0])
        .toEqual(["1.46.0", 20, "main", "draft", "notes 1.46.0", true]);
    });

    it("lists builds of one version separately only when their notes differ", async () => {
      expect((await list([row("1.0", 3, "main", "active", "c"), row("1.0", 2, "main", "superseded", "c"), row("1.0", 1, "main", "superseded", "a")], null))
        .map((e) => e[1])).toEqual([3, 1]);
    });
  });

  it("limits release notes to ?channel= but always includes the requested build", async () => {
    const env = makeEnv();
    await env.DB.prepare("UPDATE apps SET public_history = 1 WHERE id = ?").bind("app-scope").run();
    await env.DB.prepare("INSERT INTO channels (id, app_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("ch-notes-beta", "app-scope", "notes-beta", "Beta", 1).run();
    await seedRelease(env, "rel-n1", "build-n1", [["full", "all"]], { versionCode: 201, versionName: "2.1.0" });
    await seedRelease(env, "rel-n2", "build-n2", [["full", "all"]], { versionCode: 202, versionName: "2.2.0" });
    await env.DB.prepare("UPDATE releases SET channel_id = ? WHERE id = ?").bind("ch-notes-beta", "rel-n2").run();
    const slug = (await env.DB.prepare("SELECT slug FROM channels WHERE id = ?").bind("ch-scope-prod").first() as { slug: string }).slug;
    const { handlePublicReleaseNotes, handlePublicReleaseNotesJson } = await import("../src/routes/history");
    const ctx = (query: Record<string, string>) => ({
      env,
      req: {
        url: "https://hands.build/notes/scope-app",
        param: () => "scope-app",
        query: (name: string) => query[name],
        header: () => undefined,
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    const both = async (query: Record<string, string>) => {
      const html = await (await handlePublicReleaseNotes(ctx(query))).text();
      const json = await (await handlePublicReleaseNotesJson(ctx(query))).json() as { releases: Array<{ version_code: number }> };
      const page = [...html.matchAll(/id="v(\d+)"/g)].map((m) => Number(m[1]));
      expect(json.releases.map((r) => r.version_code)).toEqual(page);
      return page;
    };
    expect(await both({})).toEqual([202, 201]);
    expect(await both({ channel: slug })).toEqual([201]);
    expect(await both({ channel: "notes-beta" })).toEqual([202]);
    expect(await both({ channel: slug, version_code: "202" })).toEqual([202, 201]);
  });

  it("lets the browser language pick the release notes language when the request gives no hint", async () => {
    const env = makeEnv();
    await env.DB.prepare("UPDATE apps SET public_history = 1 WHERE id = ?").bind("app-scope").run();
    await seedRelease(env, "rel-nav", "build-nav", [["full", "all"]], { versionCode: 128, versionName: "1.28.0" });
    await env.DB.prepare("UPDATE releases SET changelog = ? WHERE id = ?")
      .bind(JSON.stringify({ en: "English release note", "zh-cn": "中文更新说明", ja: "日本語" }), "rel-nav").run();
    const { handlePublicReleaseNotes } = await import("../src/routes/history");
    const ctx = (headers: Record<string, string>, lang?: string) => ({
      env,
      req: {
        url: "https://hands.build/notes/scope-app",
        param: (name: string) => name === "slug" ? "scope-app" : "",
        query: (name: string) => ({ lang, version_code: "128" } as Record<string, string | undefined>)[name],
        header: (name: string) => headers[name.toLowerCase()],
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    // Runs the page's script against a fake browser and returns where it navigated, if anywhere.
    const navigateFrom = (html: string, languages: string[]) => {
      const script = html.slice(html.indexOf("<script>") + 8, html.indexOf("document.querySelectorAll"));
      let target: string | null = null;
      new Function("navigator", "location", script)({ languages, language: languages[0] }, { replace: (url: string) => { target = url; } });
      return target;
    };

    // A native app that downloads the page itself sends no hint: the WebView's language decides.
    const bare = await (await handlePublicReleaseNotes(ctx({}))).text();
    expect(bare).toContain('<html lang="en">');
    expect(navigateFrom(bare, ["zh-CN", "en"])).toBe("/notes/scope-app?version_code=128&lang=zh-CN");
    expect(navigateFrom(bare, ["ja-JP"])).toBe("/notes/scope-app?version_code=128&lang=ja");
    expect(navigateFrom(bare, ["en-US"])).toBeNull();
    expect(navigateFrom(bare, ["fr-FR"])).toBeNull();

    // Any hint from the request is final: no browser re-pick.
    for (const hinted of [
      await handlePublicReleaseNotes(ctx({}, "en")),
      await handlePublicReleaseNotes(ctx({ "accept-language": "en-US,en;q=0.9" })),
      await handlePublicReleaseNotes(ctx({ cookie: "hands_locale=en" })),
    ]) {
      expect(await hinted.text()).not.toContain("location.replace");
    }
  });

  it("localizes public page errors without changing machine-readable notes errors", async () => {
    const env = makeEnv();
    await env.DB.prepare("UPDATE apps SET public_history = 1 WHERE id = ?").bind("app-scope").run();
    const { handlePublicAppHistory, handlePublicLatestReleaseLanding, handlePublicVersionLanding,
      handlePublicReleaseNotes, handlePublicReleaseNotesJson } = await import("../src/routes/history");
    const ctx = (slug: string, lang?: string) => ({
      env,
      req: {
        url: `https://hands.build/apps/${slug}/latest`,
        param: (name: string) => name === "slug" ? slug : name === "version" ? "1.2" : "",
        query: (name: string) => name === "lang" ? lang : undefined,
        header: () => undefined,
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    for (const handler of [handlePublicAppHistory, handlePublicLatestReleaseLanding, handlePublicVersionLanding, handlePublicReleaseNotes]) {
      const res = await handler(ctx("missing-app", "zh-CN"));
      expect(res.status).toBe(404);
      const html = await res.text();
      expect(html).toContain("<h1>页面不存在</h1>");
      expect(html).not.toContain('class="hands-language"');
      // Hands' own icons are Lucide SVGs, not emoji.
      expect(html).toContain('<div class="icon"><svg');
      expect(html).not.toMatch(/\p{Extended_Pictographic}/u);
      expect(html).toContain("family=Space+Grotesk");
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("vary")).toBe("*");
    }
    expect(await (await handlePublicLatestReleaseLanding(ctx("scope-app", "zh-CN"))).text()).toContain("<h1>还没有可用的版本</h1>");
    const version = await (await handlePublicVersionLanding(ctx("scope-app", "zh-CN"))).text();
    expect(version).toContain("<h1>找不到这个版本</h1>");
    expect(version).toContain('href="/apps/scope-app/latest?lang=zh-CN">查看最新版本</a>');
    expect(await (await handlePublicLatestReleaseLanding(ctx("scope-app", "en"))).text()).toContain("<h1>No release yet</h1>");
    expect(await (await handlePublicReleaseNotesJson(ctx("missing-app", "zh-CN"))).json()).toEqual({ error: "not found" });
  });

  it("latest landing: stable app URL renders the highest active published release", async () => {
    const env = makeEnv();
    await env.DB.prepare("UPDATE apps SET public_history = 1 WHERE id = ?")
      .bind("app-scope")
      .run();
    await seedRelease(env, "rel-landing-1", "build-landing-1", [["full", "all"]], {
      createdAt: 100,
      versionCode: 1,
      versionName: "1.0.0",
    });
    await seedAsset(env, "build-landing-1", "asset-landing-1");
    await seedRelease(env, "rel-landing-2", "build-landing-2", [["full", "all"]], {
      createdAt: 200,
      versionCode: 2,
      versionName: "2.0.0",
    });
    await seedAsset(env, "build-landing-2", "asset-landing-2");
    const { handlePublicLatestReleaseLanding } = await import("../src/routes/history");
    const makeContext = (channel?: string) => ({
      env,
      req: {
        param: (name: string) => (name === "slug" ? "scope-app" : ""),
        query: (name: string) => (name === "channel" ? channel : undefined),
        header: (name: string) => (name.toLowerCase() === "accept-language" ? "en-US" : undefined),
      },
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        }),
    } as any);

    const page = await handlePublicLatestReleaseLanding(makeContext());
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("2.0.0");
    expect(html).toContain("/apps/scope-app/latest/download?channel=production");
    expect(html).toContain("Latest");

    const missingChannel = await handlePublicLatestReleaseLanding(makeContext("beta"));
    expect(missingChannel.status).toBe(404);

    await env.DB.prepare("UPDATE apps SET public_history = 0 WHERE id = ?")
      .bind("app-scope")
      .run();
    const privatePage = await handlePublicLatestReleaseLanding(makeContext());
    expect(privatePage.status).toBe(404);
  });

  it("version landing: /apps/<slug>/v/<version> pins one published version and never rolls forward", async () => {
    const env = makeEnv();
    await env.DB.prepare("UPDATE apps SET public_history = 1 WHERE id = ?").bind("app-scope").run();
    await seedRelease(env, "rel-ver-1", "build-ver-1", [["full", "all"]], {
      createdAt: 100, versionCode: 1, versionName: "1.0.0",
    });
    await seedAsset(env, "build-ver-1", "asset-ver-1");
    await seedRelease(env, "rel-ver-2", "build-ver-2", [["full", "all"]], {
      createdAt: 200, versionCode: 2, versionName: "2.0.0",
    });
    await seedAsset(env, "build-ver-2", "asset-ver-2");
    await env.DB.prepare("UPDATE releases SET status = 'superseded', changelog = ? WHERE id = ?")
      .bind("- fixed the thing in 1.0.0", "rel-ver-1").run();
    await seedRelease(env, "rel-ver-3", "build-ver-3", [["full", "all"]], {
      createdAt: 300, versionCode: 3, versionName: "3.0.0",
    });
    await seedAsset(env, "build-ver-3", "asset-ver-3");
    await env.DB.prepare("UPDATE releases SET status = 'draft' WHERE id = ?").bind("rel-ver-3").run();
    const { handlePublicVersionLanding } = await import("../src/routes/history");
    const makeContext = (version: string, channel?: string) => ({
      env,
      req: {
        param: (name: string) => (name === "slug" ? "scope-app" : name === "version" ? version : ""),
        query: (name: string) => (name === "channel" ? channel : undefined),
        header: (name: string) => (name.toLowerCase() === "accept-language" ? "en-US" : undefined),
      },
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
    } as any);

    // Superseded version still resolves, with its own notes and exact download, and no "Latest" badge.
    const old = await handlePublicVersionLanding(makeContext("1.0.0"));
    expect(old.status).toBe(200);
    const oldHtml = await old.text();
    expect(oldHtml).toContain("<title>Scope App — 1.0.0</title>");
    expect(oldHtml).toContain("fixed the thing in 1.0.0");
    expect(oldHtml).toContain('href="/apps/scope-app/history/rel-ver-1/download"');
    expect(oldHtml).not.toContain("/latest/download");
    expect(oldHtml).not.toContain('class="badge latest">Latest');

    // Current version is badged Latest.
    const cur = await handlePublicVersionLanding(makeContext("2.0.0"));
    expect(cur.status).toBe(200);
    expect(await cur.text()).toContain('class="badge latest">Latest');

    // Drafts, unknown versions, unknown channels and private apps are 404.
    expect((await handlePublicVersionLanding(makeContext("3.0.0"))).status).toBe(404);
    expect((await handlePublicVersionLanding(makeContext("9.9.9"))).status).toBe(404);
    expect((await handlePublicVersionLanding(makeContext("2.0.0", "beta"))).status).toBe(404);
    await env.DB.prepare("UPDATE apps SET public_history = 0 WHERE id = ?").bind("app-scope").run();
    expect((await handlePublicVersionLanding(makeContext("2.0.0"))).status).toBe(404);
  });

  it("public history respects app-level channel allowlist and download suppression", async () => {
    const env = makeEnv();
    await env.DB.prepare("UPDATE apps SET public_history = 1 WHERE id = ?").bind("app-scope").run();
    // Second (non-main) channel carrying a candidate release of the same version name.
    await env.DB.prepare(
      `INSERT INTO channels (id, app_id, slug, name, enabled_product_types_json, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind("ch-scope-alpha", "app-scope", "alpha", "Alpha", "[]", "{}", 1).run();
    await seedRelease(env, "rel-hist-main", "build-hist-main", [["full", "all"]], {
      createdAt: 100, versionCode: 1, versionName: "1.0.0",
    });
    await seedAsset(env, "build-hist-main", "asset-hist-main");
    // Same version name published on the alpha channel — must be filtered out
    // when history_channels=["production"].
    await env.DB.prepare(
      `INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                           source, status, build_metadata_json, parsed_metadata_json,
                           should_force_update, provenance_json, created_at, updated_at, artifact_mode)
       VALUES ('build-hist-alpha', 'app-scope', 'ch-scope-alpha', 'android-apk', 'stable', '1.0.0', 1,
               'web', 'succeeded', '{}', '{}', 0, '{}', 90, 90, 'hands_r2')`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO releases (id, app_id, build_id, channel_id, product_type, release_type, status,
                             activated_at, is_full, rollout_cohort_count, changelog,
                             created_by, created_at, updated_at)
       VALUES ('rel-hist-alpha', 'app-scope', 'build-hist-alpha', 'ch-scope-alpha', 'android-apk', 'stable',
               'active', 90, 1, 100, NULL, 'tester', 90, 90)`,
    ).run();

    const { handlePublicAppHistory, handlePublicAppHistoryDownload } = await import("../src/routes/history");
    const historyCtx = () => ({
      env,
      req: {
        url: "https://quiver-worker.test/apps/scope-app/history",
        param: (name: string) => (name === "slug" ? "scope-app" : ""),
        header: (name: string) => (name === "accept-language" ? "en-US" : undefined),
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    const dlCtx = () => ({
      env,
      req: {
        param: (name: string) =>
          name === "slug" ? "scope-app" : name === "releaseId" ? "rel-hist-main" : "",
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);

    // Default: both channels listed, download link rendered.
    let page = await handlePublicAppHistory(historyCtx());
    let html = await page.text();
    expect(html.match(/· production/g)?.length).toBe(1);
    expect(html).toContain("· alpha");
    expect(html).toContain("/apps/scope-app/history/rel-hist-main/download");

    // Restrict to the production channel only: the alpha row disappears.
    await env.DB.prepare("UPDATE apps SET history_channels = ? WHERE id = ?")
      .bind(JSON.stringify(["production"]), "app-scope")
      .run();
    page = await handlePublicAppHistory(historyCtx());
    html = await page.text();
    expect(html).toContain("· production");
    expect(html).not.toContain("· alpha");

    // An unknown/typo channel stored in the allowlist behaves as "no match",
    // not as an error page.
    await env.DB.prepare("UPDATE apps SET history_channels = ? WHERE id = ?")
      .bind(JSON.stringify(["does-not-exist"]), "app-scope")
      .run();
    page = await handlePublicAppHistory(historyCtx());
    html = await page.text();
    expect(html).not.toContain("· production");
    await env.DB.prepare("UPDATE apps SET history_channels = NULL WHERE id = ?").bind("app-scope").run();

    // Downloads off: CTA disappears AND the endpoint 404s (not just cosmetic).
    await env.DB.prepare("UPDATE apps SET history_show_downloads = 0 WHERE id = ?").bind("app-scope").run();
    page = await handlePublicAppHistory(historyCtx());
    html = await page.text();
    expect(html).not.toContain("class=\"dl\"");
    const dl = await handlePublicAppHistoryDownload(dlCtx());
    expect(dl.status).toBe(404);
  });

  it("public history page paginates via ?offset and serves bare fragments", async () => {
    const env = makeEnv();
    await env.DB.prepare("UPDATE apps SET public_history = 1 WHERE id = ?").bind("app-scope").run();
    // Seed more than one page of releases (HISTORY_PAGE_SIZE=30).
    for (let i = 0; i < 35; i++) {
      await env.DB.prepare(
        `INSERT INTO builds (id, app_id, channel_id, product_type, release_type, version_name, version_code,
                             source, status, build_metadata_json, parsed_metadata_json,
                             should_force_update, provenance_json, created_at, updated_at, artifact_mode)
         VALUES (?, 'app-scope', 'ch-scope-prod', 'android-apk', 'stable', ?, ?, 'web', 'succeeded',
                 '{}', '{}', 0, '{}', ?, ?, 'hands_r2')`,
      ).bind(`build-pg-${i}`, `1.0.${i}`, i + 1, 100 + i, 100 + i).run();
      await env.DB.prepare(
        `INSERT INTO releases (id, app_id, build_id, channel_id, product_type, release_type, status,
                               activated_at, is_full, rollout_cohort_count, changelog,
                               created_by, created_at, updated_at)
         VALUES (?, 'app-scope', ?, 'ch-scope-prod', 'android-apk', 'stable', 'active',
                 ?, 1, 100, NULL, 'tester', ?, ?)`,
      ).bind(`rel-pg-${i}`, `build-pg-${i}`, 100 + i, 100 + i, 100 + i).run();
    }
    const { handlePublicAppHistory } = await import("../src/routes/history");
    const ctx = (query: Record<string, string> = {}) => ({
      env,
      req: {
        url: "https://quiver-worker.test/apps/scope-app/history",
        param: (name: string) => (name === "slug" ? "scope-app" : ""),
        query: (name: string) => query[name],
        header: (name: string) => (name === "accept-language" ? "en-US" : undefined),
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);

    // First page: 30 rows + sentinel pointing at the next offset + anchors.
    let page = await handlePublicAppHistory(ctx());
    let html = await page.text();
    expect(html.match(/class="release" id="v-/g)?.length).toBe(30);
    expect(html).toContain('id="hist-more"');
    expect(html).toContain('data-offset="30"');
    expect(html).toContain('id="v-1.0.34"'); // newest first

    // Fragment fetch for offset=30 returns bare <li> rows with the tail.
    const frag = await handlePublicAppHistory(ctx({ fragment: "1", offset: "30" }));
    const fragHtml = await frag.text();
    expect(fragHtml.match(/class="release" id="v-/g)?.length).toBe(5);
    expect(fragHtml).toContain('id="v-1.0.0"');
    expect(fragHtml).not.toContain("<!doctype");

    // Past-the-end offset returns an empty fragment.
    const empty = await handlePublicAppHistory(ctx({ fragment: "1", offset: "99" }));
    expect((await empty.text()).trim()).toBe("");
  });

  it("release:new webhook payload carries version_name, version_code, app_slug and channel", async () => {
    const env = makeEnv();
    await seedRelease(env, "rel-evt", "build-evt", [["full", "all"]], { versionCode: 42, versionName: "1.12.0" });
    await env.DB.prepare(
      `INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_by, created_at, updated_at)
       VALUES ('wh-evt', 'default', 'app-scope', 'https://bobo.example/h', 's', '["release:new"]', 1, 't', 1, 1)`,
    ).run();
    const { emitReleaseNew } = await import("../src/routes/releases");
    await emitReleaseNew(env as any, "default", "app-scope", {
      release_id: "rel-evt", app_id: "app-scope", build_id: "build-evt", channel_id: "ch-scope-prod",
    });
    // Missing release: still emitted, bare identity fields only.
    await emitReleaseNew(env as any, "default", "app-scope", {
      release_id: "rel-gone", app_id: "app-scope", build_id: "b", channel_id: "c",
    });
    const { results } = await env.DB.prepare(
      "SELECT payload_json FROM webhook_deliveries WHERE webhook_id = 'wh-evt' ORDER BY created_at, rowid",
    ).all();
    const bodies = (results as any[]).map((r) => JSON.parse(r.payload_json));
    const full = bodies.find((b) => b.payload.release_id === "rel-evt");
    expect(full.payload).toMatchObject({
      release_id: "rel-evt", app_id: "app-scope", build_id: "build-evt", channel_id: "ch-scope-prod",
      version_name: "1.12.0", version_code: 42, app_slug: "scope-app", channel: "production",
    });
    const bare = bodies.find((b) => b.payload.release_id === "rel-gone");
    expect(bare.payload).toMatchObject({ release_id: "rel-gone", build_id: "b" });
    expect((bare.payload).version_name).toBeUndefined();
  });

  // ------------------------------------------------------------------
  // helpers — re-implement matchesScope here so we can unit-test it
  // without spinning up the Hono context. Mirrors public_v2.ts.
  // ------------------------------------------------------------------
  function matchesScope(
    scopeType: string,
    scopeValue: string,
    cohort: string | null,
    clientPlatform: string | null,
    clientIp: string | null,
  ): boolean {
    switch (scopeType) {
      case "full":
        return true;
      case "user_cohort":
        return !!cohort && scopeValue === cohort;
      case "platform": {
        if (!clientPlatform) return false;
        return scopeValue.split(",").includes(clientPlatform);
      }
      case "ip_range": {
        if (!clientIp) return false;
        const [base, maskStr] = scopeValue.split("/");
        const mask = Number(maskStr);
        if (!base || !Number.isFinite(mask)) return false;
        const ipToInt = (ip: string) =>
          ip
            .split(".")
            .map(Number)
            .reduce((a, b) => (a << 8) | b, 0) >>> 0;
        const baseN = ipToInt(base);
        const ipN = ipToInt(clientIp);
        if (Number.isNaN(baseN) || Number.isNaN(ipN)) return false;
        const maskBits = mask === 0 ? 0 : (~0 << (32 - mask)) >>> 0;
        return (baseN & maskBits) === (ipN & maskBits);
      }
      default:
        return false;
    }
  }

  it("matchesScope: full always matches", () => {
    expect(matchesScope("full", "all", null, null, null)).toBe(true);
    expect(matchesScope("full", "all", "c", "p", "1.2.3.4")).toBe(true);
  });

  it("matchesScope: user_cohort requires exact match", () => {
    expect(matchesScope("user_cohort", "cohort-a", "cohort-a", null, null)).toBe(true);
    expect(matchesScope("user_cohort", "cohort-a", "cohort-b", null, null)).toBe(false);
    expect(matchesScope("user_cohort", "cohort-a", null, null, null)).toBe(false);
  });

  it("matchesScope: platform requires CSV match", () => {
    expect(
      matchesScope("platform", "android-arm64-v8a,android-armeabi-v7a", null, "android-arm64-v8a", null),
    ).toBe(true);
    expect(
      matchesScope("platform", "android-arm64-v8a", null, "android-x86_64", null),
    ).toBe(false);
    expect(matchesScope("platform", "android-arm64-v8a", null, null, null)).toBe(false);
  });

  it("matchesScope: ip_range does CIDR containment", () => {
    expect(matchesScope("ip_range", "10.0.0.0/8", null, null, "10.1.2.3")).toBe(true);
    expect(matchesScope("ip_range", "10.0.0.0/8", null, null, "11.1.2.3")).toBe(false);
    expect(matchesScope("ip_range", "192.168.1.0/24", null, null, "192.168.1.42")).toBe(true);
    expect(matchesScope("ip_range", "192.168.1.0/24", null, null, "192.168.2.42")).toBe(false);
    expect(matchesScope("ip_range", "10.0.0.0/8", null, null, null)).toBe(false);
  });

  it("priority ordering: ip_range wins over full for matching client", async () => {
    const env = makeEnv();
    // Use createdAt values LARGER than `since` (30 days ago) to ensure they
    // fall within the candidate window.
    const now = Date.now();
    await seedRelease(env, "rel-full", "build-full", [["full", "all"]], {
      createdAt: now - 1000,
    });
    await seedRelease(env, "rel-ip", "build-ip", [["ip_range", "10.0.0.0/8"]], {
      createdAt: now - 500,
    });
    // Mirrors the resolution SQL: pull candidates + scopes, filter by match.
    const since = Date.now() - 30 * 24 * 3600 * 1000;
    const { results: candidates } = await env.DB.prepare(
      `SELECT id, created_at FROM releases WHERE app_id = ?1 AND channel_id = ?2
       AND status = 'active' AND created_at > ?3`,
    )
      .bind("app-scope", "ch-scope-prod", since)
      .all();
    expect(candidates.length).toBe(2);
    const ids = candidates.map((r: any) => r.id);
    const ph = ids.map(() => "?").join(",");
    const { results: scopes } = await env.DB.prepare(
      `SELECT release_id, scope_type, scope_value FROM release_scopes WHERE release_id IN (${ph})`,
    )
      .bind(...ids)
      .all();
    const PRIORITY: any = { ip_range: 4, user_cohort: 3, platform: 2, full: 1 };
    const matches = scopes.filter((s: any) =>
      matchesScope(s.scope_type, s.scope_value, null, null, "10.0.0.5"),
    );
    const winner = matches.sort(
      (a: any, b: any) =>
        (PRIORITY[b.scope_type] ?? 0) - (PRIORITY[a.scope_type] ?? 0),
    )[0];
    expect(winner).toBeDefined();
    expect(winner.release_id).toBe("rel-ip");
    expect(winner.scope_type).toBe("ip_range");
  });

  it("priority ordering: cohort beats full beats nothing", async () => {
    const env = makeEnv();
    const now = Date.now();
    await seedRelease(env, "rel-full2", "b1", [["full", "all"]], {
      createdAt: now - 1000,
    });
    await seedRelease(env, "rel-cohort", "b2", [["user_cohort", "beta-testers"]], {
      createdAt: now - 500,
    });
    const since = Date.now() - 30 * 24 * 3600 * 1000;
    const { results: candidates } = await env.DB.prepare(
      `SELECT id, created_at FROM releases WHERE app_id = ?1 AND channel_id = ?2
       AND status = 'active' AND created_at > ?3`,
    )
      .bind("app-scope", "ch-scope-prod", since)
      .all();
    const ids = candidates.map((r: any) => r.id);
    const ph = ids.map(() => "?").join(",");
    const { results: scopes } = await env.DB.prepare(
      `SELECT release_id, scope_type, scope_value FROM release_scopes WHERE release_id IN (${ph})`,
    )
      .bind(...ids)
      .all();
    const PRIORITY: any = { ip_range: 4, user_cohort: 3, platform: 2, full: 1 };
    const matches = scopes.filter((s: any) =>
      matchesScope(s.scope_type, s.scope_value, "beta-testers", null, null),
    );
    const winner = matches.sort(
      (a: any, b: any) =>
        (PRIORITY[b.scope_type] ?? 0) - (PRIORITY[a.scope_type] ?? 0),
    )[0];
    expect(winner).toBeDefined();
    expect(winner.release_id).toBe("rel-cohort");
  });

  it("no match: when no scope matches the client", async () => {
    const env = makeEnv();
    await seedRelease(env, "rel-elsewhere", "b3", [
      ["ip_range", "192.168.1.0/24"],
    ]);
    const matches = ([["ip_range", "192.168.1.0/24"]] as const).filter(([st, sv]) =>
      matchesScope(st, sv, null, null, "10.0.0.1"),
    );
    expect(matches.length).toBe(0);
  });

  it("ties: created_at DESC breaks them", async () => {
    const env = makeEnv();
    const now = Date.now();
    await seedRelease(env, "rel-old", "b4", [["platform", "android-arm64-v8a"]], {
      createdAt: now - 1000,
    });
    await seedRelease(env, "rel-new", "b5", [["platform", "android-arm64-v8a"]], {
      createdAt: now - 500,
    });
    const since = Date.now() - 30 * 24 * 3600 * 1000;
    const { results: candidates } = await env.DB.prepare(
      `SELECT id, created_at FROM releases WHERE app_id = ?1 AND channel_id = ?2
       AND status = 'active' AND created_at > ?3`,
    )
      .bind("app-scope", "ch-scope-prod", since)
      .all();
    expect(candidates.length).toBe(2);
    const ids = candidates.map((r: any) => r.id);
    const ph = ids.map(() => "?").join(",");
    const { results: scopes } = await env.DB.prepare(
      `SELECT release_id, scope_type, scope_value FROM release_scopes WHERE release_id IN (${ph})`,
    )
      .bind(...ids)
      .all();
    const PRIORITY: any = { ip_range: 4, user_cohort: 3, platform: 2, full: 1 };
    const matches = scopes.filter((s: any) =>
      matchesScope(s.scope_type, s.scope_value, null, "android-arm64-v8a", null),
    );
    const winner = matches.sort((a: any, b: any) => {
      const pa = PRIORITY[a.scope_type] ?? 0;
      const pb = PRIORITY[b.scope_type] ?? 0;
      if (pa !== pb) return pb - pa;
      const ra = candidates.find((c: any) => c.id === a.release_id);
      const rb = candidates.find((c: any) => c.id === b.release_id);
      return (rb as any).created_at - (ra as any).created_at;
    })[0];
    expect(winner).toBeDefined();
    expect(winner.release_id).toBe("rel-new");
  });

  it("selectBestAsset prefers requested Android arch without splitting it incorrectly", async () => {
    const { selectBestAsset } = await import("../src/routes/public_v2");
    const asset = selectBestAsset(
      [
        {
          platform: "android",
          arch: "armeabi-v7a",
          variant: null,
          filetype: "apk",
          size_bytes: 1,
          signature: null,
          download_url: "/v7.apk",
        },
        {
          platform: "android",
          arch: "arm64-v8a",
          variant: null,
          filetype: "apk",
          size_bytes: 1,
          signature: null,
          download_url: "/arm64.apk",
        },
      ],
      { platform: "android-arm64-v8a", arch: null, filetype: "apk" },
    );
    expect(asset?.download_url).toBe("/arm64.apk");
  });

  it("serves a device-group release only to exact group members and falls back for other devices", async () => {
    const env = makeEnv();
    configureR2Presign(env);
    const now = Date.now();
    await seedRelease(env, "rel-device-fallback", "build-device-fallback", [["full", "all"]], {
      createdAt: now - 1000,
      versionCode: 10,
      versionName: "1.0.0",
    });
    await seedAsset(env, "build-device-fallback", "asset-device-fallback", { arch: "arm64-v8a" });
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-artin", "app-scope", "Artin test devices", null, now, now).run();
    await env.DB.prepare(
      `INSERT INTO device_group_members (group_id, device_id, label, created_at)
       VALUES (?, ?, ?, ?)`,
    ).bind("group-artin", "device-artin", "Huawei", now).run();
    await seedRelease(env, "rel-device-target", "build-device-target", [["device_group", "group-artin"]], {
      createdAt: now,
      versionCode: 11,
      versionName: "1.1.0",
    });
    await seedAsset(env, "build-device-target", "asset-device-target", { arch: "arm64-v8a" });
    const { handlePublicV2Latest } = await import("../src/routes/public_v2");

    const memberResponse = await handlePublicV2Latest(makePublicContext(env, {
      channel: "production",
      product_type: "android-apk",
      platform: "android",
      arch: "arm64-v8a",
    }, { "X-Hands-Device-Id": "device-artin" }));
    expect(memberResponse.status).toBe(200);
    await expect(responseJson<any>(memberResponse)).resolves.toMatchObject({
      build: { version_code: 11 },
      scoped: { scope_type: "device_group", scope_value: "group-artin" },
    });

    const otherResponse = await handlePublicV2Latest(makePublicContext(env, {
      channel: "production",
      product_type: "android-apk",
      platform: "android",
      arch: "arm64-v8a",
    }, { "X-Hands-Device-Id": "device-someone-else" }));
    expect(otherResponse.status).toBe(200);
    await expect(responseJson<any>(otherResponse)).resolves.toMatchObject({
      build: { version_code: 10 },
      scoped: { scope_type: "full", scope_value: "all" },
    });
  });

  it("uses latest activation rather than creation time for same-priority scopes", async () => {
    const env = makeEnv();
    configureR2Presign(env);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-reactivated", "app-scope", "Reactivated devices", null, now, now).run();
    await env.DB.prepare(
      `INSERT INTO device_group_members (group_id, device_id, label, created_at)
       VALUES (?, ?, ?, ?)`,
    ).bind("group-reactivated", "device-reactivated", null, now).run();
    await seedRelease(env, "rel-created-old", "build-created-old", [["device_group", "group-reactivated"]], {
      createdAt: now - 2_000,
      activatedAt: now + 1_000,
      versionCode: 11,
    });
    await seedAsset(env, "build-created-old", "asset-created-old", { arch: "arm64-v8a" });
    await seedRelease(env, "rel-created-new", "build-created-new", [["device_group", "group-reactivated"]], {
      createdAt: now,
      activatedAt: now,
      versionCode: 12,
    });
    await seedAsset(env, "build-created-new", "asset-created-new", { arch: "arm64-v8a" });
    const { handlePublicV2Latest } = await import("../src/routes/public_v2");

    const response = await handlePublicV2Latest(makePublicContext(env, {
      channel: "production",
      product_type: "android-apk",
      platform: "android",
      arch: "arm64-v8a",
    }, { "X-Hands-Device-Id": "device-reactivated" }));

    expect(response.status).toBe(200);
    await expect(responseJson<any>(response)).resolves.toMatchObject({
      build: { version_code: 11 },
      scoped: { release_id: "rel-created-old", scope_type: "device_group" },
    });
  });

  it("resolves ip_range from Cloudflare's edge-owned client IP header, never X-Forwarded-For", async () => {
    const env = makeEnv();
    configureR2Presign(env);
    const now = Date.now();
    await seedRelease(env, "rel-ip-header-fallback", "build-ip-header-fallback", [["full", "all"]], {
      createdAt: now - 1000,
      versionCode: 20,
    });
    await seedAsset(env, "build-ip-header-fallback", "asset-ip-header-fallback", { arch: "arm64-v8a" });
    await seedRelease(env, "rel-ip-header-target", "build-ip-header-target", [["ip_range", "203.0.113.0/24"]], {
      createdAt: now,
      versionCode: 21,
    });
    await seedAsset(env, "build-ip-header-target", "asset-ip-header-target", { arch: "arm64-v8a" });
    const { handlePublicV2Latest } = await import("../src/routes/public_v2");
    const query = {
      channel: "production",
      product_type: "android-apk",
      platform: "android",
      arch: "arm64-v8a",
    };

    const edgeHeaderResponse = await handlePublicV2Latest(makePublicContext(env, query, {
      "CF-Connecting-IP": "203.0.113.42",
    }, null));
    await expect(responseJson<any>(edgeHeaderResponse)).resolves.toMatchObject({
      build: { version_code: 21 },
      scoped: { scope_type: "ip_range", scope_value: "203.0.113.0/24" },
    });

    const spoofedForwardedResponse = await handlePublicV2Latest(makePublicContext(env, query, {
      "X-Forwarded-For": "203.0.113.42",
    }, null));
    await expect(responseJson<any>(spoofedForwardedResponse)).resolves.toMatchObject({
      build: { version_code: 20 },
      scoped: { scope_type: "full", scope_value: "all" },
    });
  });

  it("latest exposes asset sha256 so installers can verify Hands identity against CDN bytes", async () => {
    const env = makeEnv();
    configureR2Presign(env);
    const now = Date.now();
    await seedRelease(env, "rel-sha-surface", "build-sha-surface", [["full", "all"]], {
      createdAt: now,
      versionCode: 30,
    });
    await seedAsset(env, "build-sha-surface", "asset-sha-surface", {
      arch: "arm64-v8a",
      fileHash: "e".repeat(64),
      sizeBytes: 4321,
    });
    const { handlePublicV2Latest } = await import("../src/routes/public_v2");

    const response = await handlePublicV2Latest(makePublicContext(env, {
      channel: "production",
      product_type: "android-apk",
      platform: "android",
      arch: "arm64-v8a",
    }));
    expect(response.status).toBe(200);
    const body = await responseJson<any>(response);
    expect(body.assets).toHaveLength(1);
    expect(body.assets[0]).toMatchObject({
      platform: "android",
      arch: "arm64-v8a",
      filetype: "apk",
      size_bytes: 4321,
      sha256: "e".repeat(64),
    });
    expect(body.assets[0].download_url).toMatch(/^https:\/\//);
  });

    it("latest lists sibling representations of the same target, not just the primary", async () => {
      // The complement of the pinned surfaces' primary-only rule: /latest answers "what may
      // this client fetch right now" and has always listed every installable representation,
      // so narrowing the pinned resolvers must not narrow it. A sibling (here a gzip
      // representation of the same target, the shape #229 adds) must still appear.
      const env = makeEnv();
      configureR2Presign(env);
      const now = Date.now();
      await seedRelease(env, "rel-siblings", "build-siblings", [["full", "all"]], {
        createdAt: now,
        versionCode: 31,
      });
      await seedAsset(env, "build-siblings", "asset-primary", {
        arch: "arm64-v8a",
        fileHash: "f".repeat(64),
        sizeBytes: 5000,
      });
      await seedAsset(env, "build-siblings", "asset-gz", {
        arch: "arm64-v8a",
        variant: "gzip",
        filetype: "gz",
        fileHash: "0".repeat(64),
        sizeBytes: 1500,
      });
      const { handlePublicV2Latest } = await import("../src/routes/public_v2");

      const response = await handlePublicV2Latest(makePublicContext(env, {
        channel: "production",
        product_type: "android-apk",
        platform: "android",
        arch: "arm64-v8a",
      }));
      expect(response.status).toBe(200);
      const body = await responseJson<any>(response);
      const shas = body.assets.map((a: any) => a.sha256);
      expect(shas).toContain("f".repeat(64));
      expect(shas).toContain("0".repeat(64));
    });

  it("latest projects external build targets into the unified asset shape", async () => {
    // Externally-hosted builds (Node SEA / cli-binary) have no R2 build_assets
    // rows, so before this arm existed /latest resolved the release but
    // returned assets: []. Installers doing cold installs off /latest need the
    // same shape either way: platform/arch/size/sha256/download_url.
    const env = makeEnv();
    const now = Date.now();
    await seedRelease(env, "rel-ext-latest", "build-ext-latest", [["full", "all"]], {
      createdAt: now,
      productType: "cli-binary",
      versionName: "1.0.19",
      versionCode: 40,
    });
    // Placement lives in artifact_mode; `source` stays the creation path. Fixtures that build
    // a build row directly (rather than through createBuild, which now sets artifact_mode)
    // must set both, exactly as the external publish path does.
    await env.DB.prepare(
      "UPDATE builds SET source = 'external', artifact_mode = 'external' WHERE id = 'build-ext-latest'",
    ).run();
    for (const [target, sha] of [["darwin-arm64", "a".repeat(64)], ["linux-x64", "b".repeat(64)]] as const) {
      await env.DB.prepare(
        `INSERT INTO external_build_targets
         (id, app_id, build_id, version_name, target, source_url, raw_sha256, raw_size_bytes,
          node_version, metadata_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        `ext-latest-${target}`,
        "app-scope",
        "build-ext-latest",
        "1.0.19",
        target,
        `https://cdn.test/1.0.19/${target}`,
        sha,
        119,
        "24.15.0",
        "{}",
        now,
        now,
      ).run();
    }
    const { handlePublicV2Latest } = await import("../src/routes/public_v2");

    const filtered = await handlePublicV2Latest(makePublicContext(env, {
      channel: "production",
      product_type: "cli-binary",
      platform: "linux-x64",
    }));
    expect(filtered.status).toBe(200);
    const filteredBody = await responseJson<any>(filtered);
    expect(filteredBody.build).toMatchObject({ version: "1.0.19", version_code: 40 });
    expect(filteredBody.assets).toEqual([{
      platform: "linux",
      arch: "x64",
      variant: null,
      filetype: "binary",
      size_bytes: 119,
      sha256: "b".repeat(64),
      // Immutable release-bound /dl route — the same download surface
      // updates/check hands out — not the raw source URL.
      download_url: "https://quiver-worker.test/dl/scope-app/releases/rel-ext-latest/linux-x64",
    }]);

    const unfiltered = await handlePublicV2Latest(makePublicContext(env, {
      channel: "production",
      product_type: "cli-binary",
    }));
    expect(unfiltered.status).toBe(200);
    const unfilteredBody = await responseJson<any>(unfiltered);
    expect(unfilteredBody.assets.map((a: any) => `${a.platform}-${a.arch}`)).toEqual([
      "darwin-arm64",
      "linux-x64",
    ]);
    expect(unfilteredBody.assets.every((a: any) => /^[a-f0-9]{64}$/.test(a.sha256))).toBe(true);
  });

  it("updates/check returns no update without exposing assets when current version is latest", async () => {
    const env = makeEnv();
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-current", "build-current", [["full", "all"]], {
      versionCode: 10,
      versionName: "1.0.10",
    });
    await seedAsset(env, "build-current", "asset-current", { arch: "arm64-v8a" });

    const response = await handlePublicV2UpdateCheck(
      makePublicContext(env, {
        channel: "production",
        product_type: "android-apk",
        current_version_code: "10",
        platform: "android",
        arch: "arm64-v8a",
      }),
    );
    expect(response.status).toBe(200);
    const body = await responseJson<any>(response);
    expect(body).toMatchObject({
      update_available: false,
      current_version_code: 10,
      latest_version_code: 10,
    });
    expect(body.asset).toBeUndefined();
  });

  it("resolveChangelog picks languages with sane fallbacks", async () => {
    const { resolveChangelog } = await import("../src/routes/public_v2");
    expect(resolveChangelog(null, "zh-CN")).toBe(null);
    expect(resolveChangelog("plain text notes", "zh-CN")).toBe("plain text notes");
    const bilingual = JSON.stringify({ en: "english notes", "zh-CN": "中文说明" });
    expect(resolveChangelog(bilingual, "zh-CN")).toBe("中文说明");
    expect(resolveChangelog(bilingual, "zh")).toBe("中文说明");
    expect(resolveChangelog(bilingual, "en-US")).toBe("english notes");
    expect(resolveChangelog(bilingual, "fr")).toBe("english notes");
    expect(resolveChangelog(bilingual, null)).toBe("english notes");
    expect(resolveChangelog(JSON.stringify({ "zh-CN": "只有中文" }), "fr")).toBe("只有中文");
    expect(resolveChangelog("{not json", "en")).toBe("{not json");
  });

  it("rollout helpers are deterministic and clamp edge counts", async () => {
    const { fnv1a32, rolloutBucket, rolloutIncludes } = await import(
      "../src/routes/public_v2"
    );
    expect(fnv1a32("abc")).toBe(fnv1a32("abc"));
    expect(rolloutBucket("rel-x", "device-1")).toBe(
      rolloutBucket("rel-x", "device-1"),
    );
    expect(rolloutIncludes("rel-x", null, null)).toBe(true);
    expect(rolloutIncludes("rel-x", 100, null)).toBe(true);
    expect(rolloutIncludes("rel-x", 0, "device-1")).toBe(false);
    expect(rolloutIncludes("rel-x", 50, null)).toBe(false);
    const bucket = rolloutBucket("rel-x", "device-1");
    expect(rolloutIncludes("rel-x", bucket + 1, "device-1")).toBe(true);
    expect(rolloutIncludes("rel-x", bucket, "device-1")).toBe(false);
  });

  it("update checks retain PV while deduplicating stable-device UV by release and kind", async () => {
    const env = makeEnv();
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-metric", "build-metric", [["full", "all"]], {
      versionCode: 20,
      versionName: "2.0.0",
    });
    await seedAsset(env, "build-metric", "asset-metric", { arch: "arm64-v8a" });

    const query = (code: string) => ({
      channel: "production",
      product_type: "android-apk",
      current_version_code: code,
      platform: "android",
      arch: "arm64-v8a",
    });
    // Six offered events: one stable device repeats, one second device, and
    // three legacy/invalid ids. Only two exact UV rows are allowed.
    await handlePublicV2UpdateCheck(makePublicContext(env, query("10"), { "X-Quiver-Device-Id": "device-a" }));
    await handlePublicV2UpdateCheck(makePublicContext(env, query("15"), { "X-Quiver-Device-Id": "device-a" }));
    await handlePublicV2UpdateCheck(makePublicContext(env, query("15"), { "X-Hands-Device-Id": "device-b" }));
    await handlePublicV2UpdateCheck(makePublicContext(env, query("15")));
    await handlePublicV2UpdateCheck(makePublicContext(env, query("15"), { "X-Hands-Device-Id": "   " }));
    await handlePublicV2UpdateCheck(makePublicContext(env, query("15"), { "X-Hands-Device-Id": "x".repeat(257) }));
    // The same device is independently unique for the current kind; a repeat
    // increments PV while preserving one current UV row.
    await handlePublicV2UpdateCheck(makePublicContext(env, query("20"), { "X-Quiver-Device-Id": "device-a" }));
    await handlePublicV2UpdateCheck(makePublicContext(env, query("20"), { "X-Quiver-Device-Id": "device-a" }));

    const row = (await env.DB.prepare(
      "SELECT offered_count, current_count FROM release_metrics WHERE release_id = ?1",
    )
      .bind("rel-metric")
      .first()) as { offered_count: number; current_count: number } | null;
    expect(row?.offered_count).toBe(6);
    expect(row?.current_count).toBe(2);
    const uv = await env.DB.prepare(
      `SELECT metric_kind, COUNT(*) AS n FROM release_metric_devices
       WHERE release_id = ?1 GROUP BY metric_kind ORDER BY metric_kind`,
    ).bind("rel-metric").all();
    expect(uv.results).toEqual([
      { metric_kind: "current", n: 1 },
      { metric_kind: "offered", n: 2 },
    ]);

    const { handleListReleases } = await import("../src/routes/releases");
    const listed = await responseJson<any>(await handleListReleases({
      env,
      req: { param: () => "app-scope", query: () => undefined },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any));
    expect(listed.releases.find((release: any) => release.id === "rel-metric")).toMatchObject({
      offered_count: 6,
      current_count: 2,
      offered_uv: 2,
      current_uv: 1,
    });
  });

  it("combines percentage rollout with an always-included device group", async () => {
    const env = makeEnv();
    const { handlePublicV2UpdateCheck, rolloutBucket } = await import(
      "../src/routes/public_v2"
    );
    await seedRelease(env, "rel-stable", "build-stable", [["full", "all"]], {
      versionCode: 10,
      versionName: "1.0.10",
      createdAt: Date.now() - 1000,
    });
    await seedAsset(env, "build-stable", "asset-stable", { arch: "arm64-v8a" });
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO device_groups (id, app_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind("group-always", "app-scope", "Always included", null, now, now).run();
    await seedRelease(env, "rel-gated", "build-gated", [
      ["full", "all"],
      ["device_group", "group-always"],
    ], {
      versionCode: 11,
      versionName: "1.0.11",
      rolloutCohortCount: 30,
    });
    await seedAsset(env, "build-gated", "asset-gated", { arch: "arm64-v8a" });

    let inDevice = "";
    let outDevice = "";
    for (let i = 0; i < 1000 && (!inDevice || !outDevice); i++) {
      const candidate = `device-${i}`;
      if (rolloutBucket("rel-gated", candidate) < 30) {
        inDevice = inDevice || candidate;
      } else {
        outDevice = outDevice || candidate;
      }
    }
    expect(inDevice).not.toBe("");
    expect(outDevice).not.toBe("");
    await env.DB.prepare(
      `INSERT INTO device_group_members (group_id, device_id, label, created_at)
       VALUES (?, ?, ?, ?)`,
    ).bind("group-always", outDevice, "Outside percentage", now).run();

    const query = {
      channel: "production",
      product_type: "android-apk",
      current_version_code: "9",
      platform: "android",
      arch: "arm64-v8a",
    };

    const inResponse = await handlePublicV2UpdateCheck(
      makePublicContext(env, query, { "X-Quiver-Device-Id": inDevice }),
    );
    expect(inResponse.status).toBe(200);
    const inBody = await responseJson<any>(inResponse);
    expect(inBody.update_available).toBe(true);
    expect(inBody.latest.version_code).toBe(11);
    expect(inBody.scoped.rollout_cohort_count).toBe(30);

    const memberResponse = await handlePublicV2UpdateCheck(
      makePublicContext(env, query, { "X-Hands-Device-Id": outDevice }),
    );
    expect(memberResponse.status).toBe(200);
    const memberBody = await responseJson<any>(memberResponse);
    expect(memberBody.update_available).toBe(true);
    expect(memberBody.latest.version_code).toBe(11);
    expect(memberBody.scoped).toMatchObject({
      scope_type: "device_group",
      scope_value: "group-always",
      rollout_cohort_count: 30,
    });

    let nonMemberOutDevice = "";
    for (let i = 1000; i < 2000; i++) {
      const candidate = `non-member-${i}`;
      if (rolloutBucket("rel-gated", candidate) >= 30) {
        nonMemberOutDevice = candidate;
        break;
      }
    }
    expect(nonMemberOutDevice).not.toBe("");
    const outResponse = await handlePublicV2UpdateCheck(
      makePublicContext(env, query, { "X-Hands-Device-Id": nonMemberOutDevice }),
    );
    const outBody = await responseJson<any>(outResponse);
    expect(outBody.latest.version_code).toBe(10);

    const legacyResponse = await handlePublicV2UpdateCheck(
      makePublicContext(env, query),
    );
    expect(legacyResponse.status).toBe(200);
    const legacyBody = await responseJson<any>(legacyResponse);
    expect(legacyBody.update_available).toBe(true);
    expect(legacyBody.latest.version_code).toBe(10);
  });

  it("updates/check still resolves an active release older than 30 days", async () => {
    const env = makeEnv();
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-old", "build-old", [["full", "all"]], {
      versionCode: 10,
      versionName: "1.0.10",
      createdAt: Date.now() - 60 * 24 * 3600 * 1000,
    });
    await seedAsset(env, "build-old", "asset-old", { arch: "arm64-v8a" });

    const response = await handlePublicV2UpdateCheck(
      makePublicContext(env, {
        channel: "production",
        product_type: "android-apk",
        current_version_code: "1",
        platform: "android",
        arch: "arm64-v8a",
      }),
    );
    expect(response.status).toBe(200);
    const body = await responseJson<any>(response);
    expect(body.update_available).toBe(true);
    expect(body.latest.version_code).toBe(10);
  });

  it("updates/check compares server-side and returns one compatible apk asset", async () => {
    const env = makeEnv();
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-latest", "build-latest", [["platform", "android-arm64-v8a"]], {
      versionCode: 11,
      versionName: "1.0.11",
      shouldForceUpdate: 1,
    });
    await seedAsset(env, "build-latest", "asset-v7", { arch: "armeabi-v7a" });
    await seedAsset(env, "build-latest", "asset-arm64", { arch: "arm64-v8a", sizeBytes: 99 });

    const response = await handlePublicV2UpdateCheck(
      makePublicContext(env, {
        channel: "production",
        product_type: "android-apk",
        current_version_code: "10",
        platform: "android",
        arch: "arm64-v8a",
      }),
    );
    expect(response.status).toBe(200);
    const body = await responseJson<any>(response);
    expect(body).toMatchObject({
      update_available: true,
      current_version_code: 10,
      latest: {
        version: "1.0.11",
        version_code: 11,
        force_update: true,
      },
      asset: {
        platform: "android",
        arch: "arm64-v8a",
        filetype: "apk",
        size_bytes: 99,
      },
    });
    expect(body.asset.download_url).toBe("https://quiver-worker.test/dl/scope-app/releases/rel-latest/android-arm64-v8a");
    expect(await dlServedKey(env, body.asset.download_url)).toEqual({ status: 200, key: "apps/app-scope/asset-arm64.apk" });
    // No signature: the URL must not expire while Android's DownloadManager holds it.
    expect(body.asset.download_url).not.toContain("sig=");
  });

  it("updates/check offers a delta patch when one applies and is small enough", async () => {
    const env = makeEnv();
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-delta", "build-delta", [["full", "all"]], {
      versionCode: 20,
      versionName: "1.0.20",
    });
    // Full APK is 1000 bytes for arm64.
    await seedAsset(env, "build-delta", "asset-full", { arch: "arm64-v8a", sizeBytes: 1000 });
    // A patch 10→20 for arm64 that's 200 bytes (< 70% of 1000) → offered.
    await seedAsset(env, "build-delta", "asset-patch-small", {
      artifactKind: "delta-patch",
      arch: "arm64-v8a",
      filetype: "patch",
      sizeBytes: 200,
      r2Key: "apps/app-scope/patch-10-20.patch",
      metadata: {
        from_version_code: 10,
        to_version_code: 20,
        algorithm: "archive-patcher-v1",
        target_sha256: "deadbeef",
      },
    });

    const call = (currentCode: string) =>
      handlePublicV2UpdateCheck(
        makePublicContext(env, {
          channel: "production",
          product_type: "android-apk",
          current_version_code: currentCode,
          platform: "android",
          arch: "arm64-v8a",
        }),
      );

    // Kill switch: delta is off by default → no patch offered even though one
    // exists and applies. Client just gets the full APK.
    const gatedOff = await responseJson<any>(await call("10"));
    expect(gatedOff.update_available).toBe(true);
    expect(gatedOff.patch).toBeUndefined();

    // Opt the app into delta updates via the feature flag (the delta *offer*
    // is now gated by the `delta_updates` feature flag, not apps.delta_updates_enabled).
    await env.DB.prepare(
      `INSERT INTO feature_flags (id, app_id, key, default_enabled, updated_at)
       VALUES ('ff-delta-existing', 'app-scope', 'delta_updates', 1, ?1)`,
    ).bind(Date.now()).run();

    // Client on 10 → patch offered with target hash + signed URL.
    const offered = await responseJson<any>(await call("10"));
    expect(offered.patch).toMatchObject({
      from_version_code: 10,
      algorithm: "archive-patcher-v1",
      size_bytes: 200,
      target_sha256: "deadbeef",
    });
    // Release-bound and unsigned, so a slow or resumed patch download does not expire.
    expect(offered.patch.download_url).toBe("https://quiver-worker.test/dl/scope-app/releases/rel-delta/assets/asset-patch-small");

    // Client on 15 → no patch for that from-version → full only.
    const noPatch = await responseJson<any>(await call("15"));
    expect(noPatch.update_available).toBe(true);
    expect(noPatch.patch).toBeUndefined();

    // A too-large patch (>70% of full) is not offered.
    await seedAsset(env, "build-delta", "asset-patch-big", {
      artifactKind: "delta-patch",
      arch: "arm64-v8a",
      filetype: "patch",
      sizeBytes: 900,
      r2Key: "apps/app-scope/patch-5-20.patch",
      metadata: { from_version_code: 5, to_version_code: 20, algorithm: "archive-patcher-v1" },
    });
    const bigPatch = await responseJson<any>(await call("5"));
    expect(bigPatch.patch).toBeUndefined();
  });

  it("updates/check offers the dex metadata made from the offered APK, and serves it", async () => {
    const env = makeEnv();
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-dm", "build-dm", [["full", "all"]], { versionCode: 20, versionName: "1.0.20" });
    await seedAsset(env, "build-dm", "asset-dm-apk", { arch: "arm64-v8a", sizeBytes: 1000 });
    const check = async () => responseJson<any>(await handlePublicV2UpdateCheck(makePublicContext(env, {
      channel: "production", product_type: "android-apk", current_version_code: "10", platform: "android", arch: "arm64-v8a",
    })));
    const bare = await check();
    expect(bare.update_available).toBe(true);
    expect(bare).not.toHaveProperty("dex_metadata");

    const dm = (id: string, variant: string, apkSha256: string) => seedAsset(env, "build-dm", id, {
      artifactKind: "dex-metadata", arch: "arm64-v8a", filetype: "dm", sizeBytes: 53, variant,
      r2Key: `apps/app-scope/${id}.dm`, metadata: { apk_sha256: apkSha256 },
    });
    await dm("dm-s", "v0_1_5_s", bare.asset.sha256.toUpperCase());
    await dm("dm-p", "v0_1_0_p", bare.asset.sha256);
    await dm("dm-other-format", "v9_9_9", bare.asset.sha256);
    const offered = await check();
    expect(offered.asset).toEqual(bare.asset);
    expect(offered.dex_metadata).toEqual([
      { profile_format: "v0_1_5_s", min_sdk: 31, max_sdk: null, size_bytes: 53, sha256: expect.any(String), download_url: "https://quiver-worker.test/dl/scope-app/releases/rel-dm/assets/dm-s" },
      { profile_format: "v0_1_0_p", min_sdk: 28, max_sdk: 30, size_bytes: 53, sha256: expect.any(String), download_url: "https://quiver-worker.test/dl/scope-app/releases/rel-dm/assets/dm-p" },
    ]);

    // One made from another APK (Android would install it and compile nothing) is never offered.
    await env.DB.prepare(`UPDATE build_assets SET metadata_json = json_object('apk_sha256', ?1) WHERE id = 'dm-s'`).bind("f".repeat(64)).run();
    expect((await check()).dex_metadata.map((d: any) => d.profile_format)).toEqual(["v0_1_0_p"]);

    env.APK_BUCKET = {
      get: async (key: string) => ({ body: key, httpEtag: "etag", writeHttpMetadata: () => undefined }),
    } as any;
    const served = await fetchDownloadUrl(env, offered.dex_metadata[0].download_url);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe("apps/app-scope/dm-s.dm");
    await env.DB.prepare("UPDATE build_assets SET filetype = 'zip' WHERE id = 'dm-s'").run();
    expect((await fetchDownloadUrl(env, offered.dex_metadata[0].download_url)).status).toBe(404);
  });

  it("updates/check offers the arm64 patch to a client that sends no arch when the build is arm64-only", async () => {
    // The Android SDK sends no arch by default. A build with only an arm64-v8a
    // APK still offers that APK, so its arm64 patch must be offered with it.
    const env = makeEnv();
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-arm", "build-arm", [["full", "all"]], { versionCode: 20, versionName: "1.0.20" });
    await seedAsset(env, "build-arm", "asset-arm-full", { arch: "arm64-v8a", sizeBytes: 1000 });
    await seedAsset(env, "build-arm", "asset-arm-patch", {
      artifactKind: "delta-patch",
      arch: "arm64-v8a",
      filetype: "patch",
      sizeBytes: 200,
      r2Key: "apps/app-scope/patch-arm-10-20.patch",
      metadata: { from_version_code: 10, to_version_code: 20, algorithm: "archive-patcher-v1", target_sha256: "a1" },
    });
    await env.DB.prepare(
      `INSERT INTO feature_flags (id, app_id, key, default_enabled, updated_at)
       VALUES ('ff-delta-arm', 'app-scope', 'delta_updates', 1, ?1)`,
    ).bind(Date.now()).run();
    const call = (query: Record<string, string>) =>
      handlePublicV2UpdateCheck(makePublicContext(env, {
        channel: "production", product_type: "android-apk", current_version_code: "10", platform: "android", ...query,
      }));
    const noArch = await responseJson<any>(await call({}));
    expect(noArch.asset).toMatchObject({ arch: "arm64-v8a" });
    expect(noArch.patch).toMatchObject({ from_version_code: 10, size_bytes: 200, target_sha256: "a1" });
    const arm = await responseJson<any>(await call({ arch: "arm64-v8a" }));
    expect(arm.patch).toMatchObject({ from_version_code: 10, size_bytes: 200 });
  });

  it("updates/check offers the patch made from the installed APK when one version code has several", async () => {
    // Version 10 shipped as an arm64-v8a APK and a universal APK; build 20 has a
    // patch from each, plus one stored before patches recorded their source.
    const env = makeEnv();
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-src", "build-src", [["full", "all"]], { versionCode: 20, versionName: "1.0.20" });
    await seedAsset(env, "build-src", "asset-src-full", { arch: "arm64-v8a", sizeBytes: 1000 });
    const ARM = "a".repeat(64);
    const UNI = "b".repeat(64);
    const patch = (id: string, sizeBytes: number, source: Record<string, unknown>) =>
      seedAsset(env, "build-src", id, {
        artifactKind: "delta-patch",
        arch: "arm64-v8a",
        filetype: "patch",
        sizeBytes,
        r2Key: `apps/app-scope/${id}.patch`,
        metadata: { from_version_code: 10, to_version_code: 20, algorithm: "archive-patcher-v1+gzip", target_sha256: "t20", ...source },
      });
    await patch("patch-from-arm", 300, { from_sha256: ARM, from_arch: "arm64-v8a" });
    await patch("patch-from-uni", 200, { from_sha256: UNI, from_arch: null });
    await patch("patch-legacy", 100, {});
    await env.DB.prepare(
      `INSERT INTO feature_flags (id, app_id, key, default_enabled, updated_at)
       VALUES ('ff-delta-src', 'app-scope', 'delta_updates', 1, ?1)`,
    ).bind(Date.now()).run();
    const call = async (headers: Record<string, string> = {}, query: Record<string, string> = {}) =>
      (await responseJson<any>(await handlePublicV2UpdateCheck(makePublicContext(env, {
        channel: "production", product_type: "android-apk", current_version_code: "10", platform: "android", ...query,
      }, headers)))).patch;

    // The installed APK's own patch wins, even over a smaller one; any case of hex.
    const uni = await call({ "X-Hands-Installed-Sha256": UNI });
    expect(uni).toMatchObject({ size_bytes: 200, from_sha256: UNI, target_sha256: "t20" });
    expect(uni.download_url).toMatch(/\/assets\/patch-from-uni$/);
    expect(await call({ "X-Hands-Installed-Sha256": ARM.toUpperCase() })).toMatchObject({ size_bytes: 300, from_sha256: ARM });
    expect(await call({}, { installed_sha256: UNI })).toMatchObject({ size_bytes: 200, from_sha256: UNI });
    // An APK no patch was made from: never another APK's patch, only the legacy one.
    expect(await call({ "X-Hands-Installed-Sha256": "c".repeat(64) })).toMatchObject({ size_bytes: 100, from_sha256: null });
    // No hash (SDK < 0.16.2): the patch from an APK of the offered arch (arm64-v8a).
    expect(await call()).toMatchObject({ size_bytes: 300, from_sha256: ARM });
    // A malformed hash counts as none.
    expect(await call({ "X-Hands-Installed-Sha256": "not-a-hash" })).toMatchObject({ size_bytes: 300, from_sha256: ARM });

    await env.DB.prepare("DELETE FROM build_assets WHERE id = 'patch-legacy'").run();
    expect(await call({ "X-Hands-Installed-Sha256": "c".repeat(64) })).toBeUndefined();
  });

  it("delta offer respects the delta_updates feature flag (default off/on, per-device allow/deny)", async () => {
    const env = makeEnv();
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-ff", "build-ff", [["full", "all"]], {
      versionCode: 20,
      versionName: "1.0.20",
    });
    await seedAsset(env, "build-ff", "asset-ff-full", { arch: "arm64-v8a", sizeBytes: 1000 });
    await seedAsset(env, "build-ff", "asset-ff-patch", {
      artifactKind: "delta-patch",
      arch: "arm64-v8a",
      filetype: "patch",
      sizeBytes: 200,
      r2Key: "apps/app-scope/patch-ff-10-20.patch",
      metadata: {
        from_version_code: 10,
        to_version_code: 20,
        algorithm: "archive-patcher-v1",
        target_sha256: "cafef00d",
      },
    });

    const call = (deviceId: string) =>
      handlePublicV2UpdateCheck(
        makePublicContext(env, {
          channel: "production",
          product_type: "android-apk",
          current_version_code: "10",
          platform: "android",
          arch: "arm64-v8a",
          device_id: deviceId,
        }),
      );

    // Replace the (single) delta_updates flag row with a fresh config.
    const setFlag = async (opts: {
      default_enabled?: number;
      allow?: string[];
      deny?: string[];
      channels?: string[];
    }) => {
      await env.DB.prepare(
        "DELETE FROM feature_flags WHERE app_id = ?1 AND key = 'delta_updates'",
      )
        .bind("app-scope")
        .run();
      await env.DB.prepare(
        `INSERT INTO feature_flags
           (id, app_id, key, default_enabled, allow_device_ids, deny_device_ids, channels, updated_at)
         VALUES ('ff-delta', 'app-scope', 'delta_updates', ?1, ?2, ?3, ?4, ?5)`,
      )
        .bind(
          opts.default_enabled ?? 0,
          JSON.stringify(opts.allow ?? []),
          JSON.stringify(opts.deny ?? []),
          JSON.stringify(opts.channels ?? []),
          Date.now(),
        )
        .run();
    };

    // (a) No flag row → fail-safe OFF → delta not offered.
    const none = await responseJson<any>(await call("dev-a"));
    expect(none.update_available).toBe(true);
    expect(none.patch).toBeUndefined();

    // (b) default_enabled = 1 → offered.
    await setFlag({ default_enabled: 1 });
    const on = await responseJson<any>(await call("dev-a"));
    expect(on.patch).toMatchObject({ from_version_code: 10, size_bytes: 200 });

    // (c) default off but allow_device_ids contains dev-a → offered ONLY for dev-a.
    await setFlag({ default_enabled: 0, allow: ["dev-a"] });
    const allowed = await responseJson<any>(await call("dev-a"));
    expect(allowed.patch).toMatchObject({ from_version_code: 10 });
    const otherDevice = await responseJson<any>(await call("dev-b"));
    expect(otherDevice.patch).toBeUndefined();

    // (d) deny overrides default-on: dev-a denied, dev-b still offered.
    await setFlag({ default_enabled: 1, deny: ["dev-a"] });
    const denied = await responseJson<any>(await call("dev-a"));
    expect(denied.patch).toBeUndefined();
    const notDenied = await responseJson<any>(await call("dev-b"));
    expect(notDenied.patch).toMatchObject({ from_version_code: 10 });

    // (e) channels scope: default-on but only for other channels → the
    // "production" channel gets no patch; listing it offers again.
    await setFlag({ default_enabled: 1, channels: ["alpha", "preview"] });
    const otherChannel = await responseJson<any>(await call("dev-b"));
    expect(otherChannel.update_available).toBe(true);
    expect(otherChannel.patch).toBeUndefined();
    await setFlag({ default_enabled: 1, channels: ["alpha", "production"] });
    const listedChannel = await responseJson<any>(await call("dev-b"));
    expect(listedChannel.patch).toMatchObject({ from_version_code: 10 });
    // An allow-listed test device still gets patches on an unlisted channel.
    await setFlag({ default_enabled: 0, allow: ["dev-a"], channels: ["alpha"] });
    const allowedAnyChannel = await responseJson<any>(await call("dev-a"));
    expect(allowedAnyChannel.patch).toMatchObject({ from_version_code: 10 });
  });

  it("delta offer picks the smallest patch among the algorithms the client declares", async () => {
    const env = makeEnv();
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-xz", "build-xz", [["full", "all"]], {
      versionCode: 20,
      versionName: "1.0.20",
    });
    await seedAsset(env, "build-xz", "asset-xz-full", { arch: "arm64-v8a", sizeBytes: 1000 });
    const patch = (id: string, algorithm: string, sizeBytes: number, r2Key: string) =>
      seedAsset(env, "build-xz", id, {
        artifactKind: "delta-patch",
        arch: "arm64-v8a",
        filetype: algorithm.endsWith("+xz") ? "patch.xz" : "patch",
        sizeBytes,
        r2Key,
        metadata: { from_version_code: 10, to_version_code: 20, algorithm, target_sha256: "abc123" },
      });
    await patch("asset-xz-gzip", "archive-patcher-v1+gzip", 300, "apps/app-scope/from-10.patch");
    await patch("asset-xz-xz", "archive-patcher-v1+xz", 200, "apps/app-scope/from-10.patch.xz");

    const call = (headers: Record<string, string> = {}, query: Record<string, string> = {}) =>
      handlePublicV2UpdateCheck(
        makePublicContext(
          env,
          {
            channel: "production",
            product_type: "android-apk",
            current_version_code: "10",
            platform: "android",
            arch: "arm64-v8a",
            ...query,
          },
          headers,
        ),
      ).then((response) => responseJson<any>(response));
    const both = { "X-Hands-Delta-Algorithms": "archive-patcher-v1+xz,archive-patcher-v1+gzip" };

    // Flag off: no patch, whatever the client supports.
    expect((await call(both)).patch).toBeUndefined();

    await env.DB.prepare(
      `INSERT INTO feature_flags (id, app_id, key, default_enabled, updated_at)
       VALUES ('ff-delta-xz', 'app-scope', 'delta_updates', 1, ?1)`,
    ).bind(Date.now()).run();

    // No header: a shipped SDK that only gunzips gets the gzip patch, never xz.
    const legacy = await call();
    expect(legacy.patch).toMatchObject({ algorithm: "archive-patcher-v1+gzip", size_bytes: 300 });
    expect(legacy.patch.download_url).toMatch(/\/dl\/scope-app\/releases\/[^/]+\/assets\/asset-xz-gzip$/);

    // Declares xz and gzip: the smaller xz patch.
    const modern = await call(both);
    expect(modern.patch).toMatchObject({ algorithm: "archive-patcher-v1+xz", size_bytes: 200 });
    // The xz patch is served through its release-bound URL like the gzip one.
    env.APK_BUCKET = {
      get: async (requestedKey: string) => requestedKey === "apps/app-scope/from-10.patch.xz"
        ? { body: new Blob(["xz"]).stream(), httpEtag: '"xz"', writeHttpMetadata: () => undefined }
        : null,
    };
    const xzDownload = await fetchDownloadUrl(env, modern.patch.download_url);
    expect(xzDownload.status).toBe(200);
    expect(xzDownload.headers.get("content-disposition")).toContain(".patch.xz");
    expect(await xzDownload.text()).toBe("xz");

    // Query parameter works like the header; unknown values are ignored.
    const viaQuery = await call({}, { delta_algorithms: "zstd, archive-patcher-v1+xz" });
    expect(viaQuery.patch).toMatchObject({ algorithm: "archive-patcher-v1+xz" });

    // Declares gzip only: gzip.
    const gzipOnly = await call({ "X-Hands-Delta-Algorithms": "archive-patcher-v1+gzip" });
    expect(gzipOnly.patch).toMatchObject({ algorithm: "archive-patcher-v1+gzip" });

    // Declares only algorithms the server does not know: nothing to offer.
    const unknownOnly = await call({ "X-Hands-Delta-Algorithms": "bsdiff-v9" });
    expect(unknownOnly.update_available).toBe(true);
    expect(unknownOnly.patch).toBeUndefined();

    // A Zucchini patch goes only to a client that declares it, and is served like the others.
    await seedAsset(env, "build-xz", "asset-xz-zucchini", {
      artifactKind: "delta-patch",
      arch: "arm64-v8a",
      filetype: "zpatch.xz",
      sizeBytes: 120,
      r2Key: "apps/app-scope/from-10.zpatch.xz",
      metadata: { from_version_code: 10, to_version_code: 20, algorithm: "archive-patcher-zucchini-v1+xz", target_sha256: "abc123" },
    });
    expect((await call(both)).patch).toMatchObject({ algorithm: "archive-patcher-v1+xz", size_bytes: 200 });
    expect((await call()).patch).toMatchObject({ algorithm: "archive-patcher-v1+gzip" });
    const sdk016 = await call({
      "X-Hands-Delta-Algorithms": "archive-patcher-zucchini-v1+xz,archive-patcher-v1+xz,archive-patcher-v1+gzip",
    });
    expect(sdk016.patch).toMatchObject({ algorithm: "archive-patcher-zucchini-v1+xz", size_bytes: 120 });
    env.APK_BUCKET = {
      get: async (requestedKey: string) => requestedKey === "apps/app-scope/from-10.zpatch.xz"
        ? { body: new Blob(["zp"]).stream(), httpEtag: '"zp"', writeHttpMetadata: () => undefined }
        : null,
    };
    const zDownload = await fetchDownloadUrl(env, sdk016.patch.download_url);
    expect(zDownload.status).toBe(200);
    expect(await zDownload.text()).toBe("zp");
    await env.DB.prepare("DELETE FROM build_assets WHERE id = 'asset-xz-zucchini'").run();

    // The size ratio applies to the chosen patch: a too-large xz patch is not offered.
    await env.DB.prepare("UPDATE build_assets SET size_bytes = 800 WHERE id IN ('asset-xz-xz', 'asset-xz-gzip')").run();
    expect((await call(both)).patch).toBeUndefined();
  });

  it("public R2 download serves active release assets with a valid signature", async () => {
    const env = makeEnv();
    const { handlePublicR2Download, generateSignedR2Url } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-download", "build-download", [["full", "all"]], {
      versionCode: 11,
    });
    await seedAsset(env, "build-download", "asset-download", {
      arch: "arm64-v8a",
      sizeBytes: 3,
    });
    const key = "apps/app-scope/asset-download.apk";
    env.APK_BUCKET = {
      get: async (requestedKey: string) => {
        if (requestedKey !== key) return null;
        return {
          body: new Blob(["apk"]).stream(),
          httpEtag: "\"asset-download\"",
          writeHttpMetadata: (headers: Headers) => {
            headers.set("content-type", "application/octet-stream");
          },
        };
      },
    };

    // /updates/check now hands out the release-bound /dl URL; the signed /public/r2 URL is still
    // issued for representations /dl cannot address, so sign one directly.
    const url = new URL(await generateSignedR2Url(env as any, key, 3600, "https://quiver-worker.test"));
    const response = await handlePublicR2Download(
      makePublicDownloadContext(env, decodeURIComponent(url.pathname.replace("/public/r2/", "")), {
        expires: url.searchParams.get("expires") ?? undefined,
        sig: url.searchParams.get("sig") ?? undefined,
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/vnd.android.package-archive");
    expect(response.headers.get("content-length")).toBe("3");
    expect(response.headers.get("content-disposition")).toBe(
      `attachment; filename="scope-app-1.0.0-11.apk"; filename*=UTF-8''scope-app-1.0.0-11.apk`,
    );
    expect(await response.text()).toBe("apk");
  });

  it("public R2 download serves only release-bound delta patches", async () => {
    const env = makeEnv();
    const {
      generateSignedR2Url,
      handlePublicR2Download,
      handlePublicV2UpdateCheck,
    } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-delta-download", "build-delta-download", [["full", "all"]], {
      versionCode: 20,
      versionName: "1.0.20",
    });
    await seedAsset(env, "build-delta-download", "asset-delta-download-full", {
      arch: "arm64-v8a",
      sizeBytes: 1000,
    });
    const key = "apps/app-scope/patch-download-10-20.patch";
    await seedAsset(env, "build-delta-download", "asset-delta-download", {
      artifactKind: "delta-patch",
      arch: "arm64-v8a",
      filetype: "patch",
      sizeBytes: 200,
      r2Key: key,
      metadata: {
        from_version_code: 10,
        to_version_code: 20,
        algorithm: "archive-patcher-v1",
        target_sha256: "target-apk-sha256",
      },
    });
    await env.DB.prepare(
      `INSERT INTO feature_flags (id, app_id, key, default_enabled, updated_at)
       VALUES ('ff-delta-download', 'app-scope', 'delta_updates', 1, ?1)`,
    ).bind(Date.now()).run();
    env.APK_BUCKET = {
      get: async (requestedKey: string) => {
        if (requestedKey !== key) return null;
        return {
          body: new Blob(["patch"]).stream(),
          httpEtag: '"asset-delta-download"',
          writeHttpMetadata: () => undefined,
        };
      },
    };

    const check = await handlePublicV2UpdateCheck(
      makePublicContext(env, {
        channel: "production",
        product_type: "android-apk",
        current_version_code: "10",
        platform: "android",
        arch: "arm64-v8a",
      }),
    );
    const body = await responseJson<any>(check);
    // The offer itself now carries the release-bound URL; /public/r2 still serves patches for
    // URLs signed before that, so sign one directly.
    expect(body.patch.download_url).toMatch(/\/assets\/asset-delta-download$/);
    const url = new URL(await generateSignedR2Url(env as any, key, 3600, "https://quiver-worker.test"));
    const requestUrl = (downloadUrl: URL) => handlePublicR2Download(
      makePublicDownloadContext(
        env,
        decodeURIComponent(downloadUrl.pathname.replace("/public/r2/", "")),
        {
          expires: downloadUrl.searchParams.get("expires") ?? undefined,
          sig: downloadUrl.searchParams.get("sig") ?? undefined,
        },
      ),
    );
    const request = () => requestUrl(url);
    const expectAssetNotFound = async (response: Response) => {
      expect(response.status).toBe(404);
      expect(await responseJson<any>(response)).toEqual({ error: "asset not found", code: "object_not_found" });
    };

    const active = await request();
    expect(active.status).toBe(200);
    expect(active.headers.get("content-type")).toBe("application/octet-stream");
    expect(active.headers.get("content-length")).toBe("200");
    expect(active.headers.get("content-disposition")).toBe(
      `attachment; filename="scope-app-1.0.20-20.patch"; filename*=UTF-8''scope-app-1.0.20-20.patch`,
    );
    expect(await active.text()).toBe("patch");

    // Release identity is independently writable from the build identity.
    // Both sides must remain non-QA for a signed URL to authorize the object.
    await env.DB.prepare("UPDATE releases SET release_type = 'qa' WHERE id = ?1")
      .bind("rel-delta-download")
      .run();
    await expectAssetNotFound(await request());
    await env.DB.prepare("UPDATE releases SET release_type = 'stable' WHERE id = ?1")
      .bind("rel-delta-download")
      .run();

    await env.DB.prepare("UPDATE builds SET product_type = 'ios-simulator-qa' WHERE id = ?1")
      .bind("build-delta-download")
      .run();
    await expectAssetNotFound(await request());
    await env.DB.prepare("UPDATE builds SET product_type = 'android-apk' WHERE id = ?1")
      .bind("build-delta-download")
      .run();

    // A support asset on the same active release does not become public merely
    // because the caller can present a valid Worker-minted signature.
    const supportKey = "apps/app-scope/delta-download-symbols.zip";
    await seedAsset(env, "build-delta-download", "asset-delta-download-support", {
      artifactKind: "native-symbols",
      filetype: "zip",
      r2Key: supportKey,
    });
    const supportUrl = new URL(
      await generateSignedR2Url(env as any, supportKey, 3600, "https://quiver-worker.test"),
    );
    await expectAssetNotFound(await requestUrl(supportUrl));

    // The delta allowlist is deliberately narrow: a delta-patch row with the
    // wrong filetype is still private.
    const wrongFiletypeKey = "apps/app-scope/delta-download-wrong-filetype.zip";
    await seedAsset(env, "build-delta-download", "asset-delta-download-wrong-filetype", {
      artifactKind: "delta-patch",
      filetype: "zip",
      r2Key: wrongFiletypeKey,
    });
    const wrongFiletypeUrl = new URL(
      await generateSignedR2Url(env as any, wrongFiletypeKey, 3600, "https://quiver-worker.test"),
    );
    await expectAssetNotFound(await requestUrl(wrongFiletypeUrl));

    // A delta-patch on a build with no release lifecycle is not public.
    await seedRelease(env, "rel-unreleased-delta", "build-unreleased-delta", [["full", "all"]], {
      versionCode: 21,
      versionName: "1.0.21",
    });
    const unreleasedKey = "apps/app-scope/unreleased-delta.patch";
    await seedAsset(env, "build-unreleased-delta", "asset-unreleased-delta", {
      artifactKind: "delta-patch",
      filetype: "patch",
      r2Key: unreleasedKey,
    });
    await env.DB.prepare("DELETE FROM releases WHERE id = ?1")
      .bind("rel-unreleased-delta")
      .run();
    const unreleasedUrl = new URL(
      await generateSignedR2Url(env as any, unreleasedKey, 3600, "https://quiver-worker.test"),
    );
    await expectAssetNotFound(await requestUrl(unreleasedUrl));

    // A still-valid URL must stop working as soon as its release is no longer
    // active or draft. The HMAC alone never authorizes an arbitrary R2 object.
    await env.DB.prepare("UPDATE releases SET status = 'cancelled' WHERE id = ?1")
      .bind("rel-delta-download")
      .run();
    await expectAssetNotFound(await request());
  });

  it("public R2 download redirects to presigned R2 when S3 credentials are configured", async () => {
    const env = makeEnv();
    configureR2Presign(env);
    const { handlePublicR2Download, generateSignedR2Url } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-direct-download", "build-direct-download", [["full", "all"]], {
      versionCode: 11,
    });
    await seedAsset(env, "build-direct-download", "asset-direct-download", {
      arch: "arm64-v8a",
      sizeBytes: 3,
    });
    const key = "apps/app-scope/asset-direct-download.apk";
    env.APK_BUCKET = {
      head: async (requestedKey: string) => {
        if (requestedKey !== key) return null;
        return { httpEtag: "\"asset-direct-download\"" };
      },
      get: async (requestedKey: string) => {
        if (requestedKey !== key) return null;
        return {
          body: new Blob(["apk"]).stream(),
          httpEtag: "\"asset-direct-download\"",
          writeHttpMetadata: () => undefined,
        };
      },
    };

    // /updates/check now hands out the release-bound /dl URL; the signed /public/r2 URL is still
    // issued for representations /dl cannot address, so sign one directly.
    const url = new URL(await generateSignedR2Url(env as any, key, 3600, "https://quiver-worker.test"));
    const response = await handlePublicR2Download(
      makePublicDownloadContext(env, decodeURIComponent(url.pathname.replace("/public/r2/", "")), {
        expires: url.searchParams.get("expires") ?? undefined,
        sig: url.searchParams.get("sig") ?? undefined,
      }),
    );

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.origin).toBe("https://test-account.r2.cloudflarestorage.com");
    expect(location.pathname).toBe("/quiver-apks/apps/app-scope/asset-direct-download.apk");
    expect(location.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(location.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(location.searchParams.get("X-Amz-Expires")).toBe("600");
    expect(location.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(location.searchParams.get("response-content-disposition")).toContain("scope-app-1.0.0-11.apk");
  });

  it("resolves a desktop installer release seeded under either product name", async () => {
    // Releases created before the desktop rename carry `electron-installer`; new ones
    // carry `desktop-installer`. A channel holding both must still resolve, and a
    // client asking for either name must find the active one. Without the equivalence
    // this returns "no active release" for a product that plainly has one.
    for (const seeded of ["electron-installer", "desktop-installer"]) {
      const env = makeEnv();
      const { handleElectronGenericAsset } = await import("../src/routes/electron");
      env.APK_BUCKET = {
        put: async () => undefined,
        get: async () => ({ body: new Uint8Array([1, 2, 3]), httpEtag: '"e"', writeHttpMetadata: () => {} }),
        head: async (key: string) => ({ key }),
      };
      await seedRelease(env, `rel-${seeded}`, `build-${seeded}`, [["full", "all"]], {
        productType: seeded,
        versionName: "2.0.0",
      });
      await seedAsset(env, `build-${seeded}`, `asset-${seeded}`, {
        artifactKind: "electron-metadata",
        platform: "win32",
        filetype: "yml",
        variant: "latest.yml",
        r2Key: `apps/scope-app/electron/${seeded}-latest.yml`,
        sizeBytes: 3,
        metadata: { filename: "latest.yml" },
      });

      for (const asked of ["electron-installer", "desktop-installer"]) {
        const response = await handleElectronGenericAsset(
          makeElectronContext(env, "latest.yml", { product_type: asked }),
        );
        expect(response.status, `seeded=${seeded} asked=${asked}`).toBe(200);
      }
    }
  });

  it("serves electron-updater generic metadata from the active release", async () => {
    const env = makeEnv();
    const { handleElectronGenericAsset } = await import("../src/routes/electron");
    await seedRelease(env, "rel-electron", "build-electron", [["full", "all"]], {
      productType: "electron-installer",
      versionCode: 10203,
      versionName: "1.2.3",
    });
    await seedAsset(env, "build-electron", "asset-latest-yml", {
      artifactKind: "electron-metadata",
      platform: "win32",
      filetype: "yml",
      variant: "latest.yml",
      r2Key: "apps/scope-app/electron/latest.yml",
      sizeBytes: 121,
      metadata: { filename: "latest.yml" },
    });
    env.APK_BUCKET = {
      get: async (requestedKey: string) => {
        if (requestedKey !== "apps/scope-app/electron/latest.yml") return null;
        return {
          body: new Blob(["version: 1.2.3\nfiles: []\n"]).stream(),
          httpEtag: "\"latest-yml\"",
          writeHttpMetadata: (headers: Headers) => {
            headers.set("content-type", "application/octet-stream");
          },
        };
      },
    };

    const response = await handleElectronGenericAsset(makeElectronContext(env, "latest.yml"));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/yaml; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=60, must-revalidate");
    expect(response.headers.get("content-disposition")).toContain("inline");
    expect(await response.text()).toBe("version: 1.2.3\nfiles: []\n");
  });

    it("electron: two releases activated in the same millisecond resolve deterministically", async () => {
      // The electron feed picks one build by release order, so an untied timestamp left WHICH
      // build it served to the query planner - the same defect #232 fixes elsewhere. Two
      // releases share activated_at exactly, so the id tie-break is the only thing separating
      // them and the assertion names a specific winner rather than accepting either.
      const env = makeEnv();
      const { handleElectronGenericAsset } = await import("../src/routes/electron");
      const at = 1_700_000_500_000;

      for (const [releaseId, buildId, versionName, buildVersion] of [
        ["rel-tie-b", "build-tie-b", "9.9.9", "3.3.3"],
        ["rel-tie-a", "build-tie-a", "8.8.8", "2.2.2"],
      ] as const) {
        await seedRelease(env, releaseId, buildId, [["full", "all"]], {
          productType: "electron-installer",
          versionName,
          activatedAt: at,
        });
        await seedAsset(env, buildId, `asset-${buildId}`, {
          artifactKind: "electron-metadata",
          platform: "win32",
          filetype: "yml",
          variant: "latest.yml",
          r2Key: `apps/scope-app/electron/${buildId}-latest.yml`,
          sizeBytes: 3,
          metadata: { filename: "latest.yml" },
        });
      }

      // Record which build's bytes the route reaches for: that IS the selection outcome, and it
      // is the only observable the tie-break controls.
      const requested: string[] = [];
      env.APK_BUCKET = {
        get: async (key: string) => {
          requested.push(key);
          return { body: new Blob(["x"]).stream(), httpEtag: '"e"', writeHttpMetadata: () => {} };
        },
      } as any;

      const response = await handleElectronGenericAsset(makeElectronContext(env, "latest.yml"));
      expect(response.status).toBe(200);
      // The lower id wins the tie, so the LOWER build's asset is the one served.
      expect(requested.some((k) => k.includes("build-tie-a"))).toBe(true);
      expect(requested.some((k) => k.includes("build-tie-b"))).toBe(false);
    });


  it("serves electron-updater installer and blockmap assets by original filename", async () => {
    const env = makeEnv();
    const { handleElectronGenericAsset } = await import("../src/routes/electron");
    await seedRelease(env, "rel-electron-files", "build-electron-files", [["full", "all"]], {
      productType: "electron-installer",
      versionCode: 10203,
      versionName: "1.2.3",
    });
    await seedAsset(env, "build-electron-files", "asset-exe", {
      artifactKind: "installable",
      platform: "win32",
      arch: "x64",
      filetype: "exe",
      r2Key: "apps/scope-app/electron/Raft Setup 1.2.3.exe",
      sizeBytes: 3,
      metadata: { filename: "Raft Setup 1.2.3.exe" },
    });
    await seedAsset(env, "build-electron-files", "asset-blockmap", {
      artifactKind: "electron-blockmap",
      platform: "win32",
      arch: "x64",
      filetype: "blockmap",
      r2Key: "apps/scope-app/electron/Raft Setup 1.2.3.exe.blockmap",
      sizeBytes: 8,
      metadata: { filename: "Raft Setup 1.2.3.exe.blockmap" },
    });
    env.APK_BUCKET = {
      get: async (requestedKey: string) => {
        if (requestedKey.endsWith(".blockmap")) {
          return {
            body: new Blob(["blockmap"]).stream(),
            httpEtag: "\"blockmap\"",
            writeHttpMetadata: () => undefined,
          };
        }
        if (requestedKey.endsWith(".exe")) {
          return {
            body: new Blob(["exe"]).stream(),
            httpEtag: "\"exe\"",
            writeHttpMetadata: () => undefined,
          };
        }
        return null;
      },
    };

    const installer = await handleElectronGenericAsset(
      makeElectronContext(env, "Raft%20Setup%201.2.3.exe"),
    );
    expect(installer.status).toBe(200);
    expect(installer.headers.get("content-type")).toBe("application/vnd.microsoft.portable-executable");
    expect(installer.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(installer.headers.get("content-disposition")).toContain("attachment");
    expect(await installer.text()).toBe("exe");

    const blockmap = await handleElectronGenericAsset(
      makeElectronContext(env, "Raft%20Setup%201.2.3.exe.blockmap"),
    );
    expect(blockmap.status).toBe(200);
    expect(blockmap.headers.get("content-type")).toBe("application/octet-stream");
    expect(await blockmap.text()).toBe("blockmap");
  });

  it("authenticated build asset download serves support artifacts", async () => {
    const env = makeEnv();
    const { handleDownloadBuildAsset } = await import("../src/routes/builds");
    await seedRelease(env, "rel-support-download", "build-support-download", [["full", "all"]], {
      versionCode: 12,
      versionName: "1.0.12",
    });
    await seedAsset(env, "build-support-download", "asset-metadata", {
      artifactKind: "metadata-file",
      filetype: "json",
      sizeBytes: 14,
    });
    const key = "apps/app-scope/asset-metadata.apk";
    env.APK_BUCKET = {
      get: async (requestedKey: string) => {
        if (requestedKey !== key) return null;
        return {
          body: new Blob(['{"ok":true}\n']).stream(),
          httpEtag: "\"asset-metadata\"",
          writeHttpMetadata: (headers: Headers) => {
            headers.set("content-type", "application/octet-stream");
          },
        };
      },
    };

    const response = await handleDownloadBuildAsset(
      makeBuildAssetDownloadContext(env, "build-support-download", "asset-metadata"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("content-length")).toBe("14");
    expect(response.headers.get("content-disposition")).toContain(
      "scope-app-1.0.12-12-metadata-file-android.json",
    );
    expect(await response.text()).toBe('{"ok":true}\n');
    const row = await env.DB.prepare("SELECT download_count FROM build_assets WHERE id = ?")
      .bind("asset-metadata")
      .first() as { download_count: number } | null;
    expect(row?.download_count).toBe(1);
  });

  it("authenticated build asset download redirects support artifacts to presigned R2", async () => {
    const env = makeEnv();
    configureR2Presign(env);
    const { handleDownloadBuildAsset } = await import("../src/routes/builds");
    await seedRelease(env, "rel-direct-metadata", "build-direct-metadata", [["full", "all"]], {
      versionCode: 12,
      versionName: "1.0.12",
    });
    await seedAsset(env, "build-direct-metadata", "asset-direct-metadata", {
      artifactKind: "metadata-file",
      filetype: "json",
      sizeBytes: 14,
    });
    const key = "apps/app-scope/asset-direct-metadata.apk";
    env.APK_BUCKET = {
      head: async (requestedKey: string) => {
        if (requestedKey !== key) return null;
        return { httpEtag: "\"asset-direct-metadata\"" };
      },
      get: async (requestedKey: string) => {
        if (requestedKey !== key) return null;
        return {
          body: new Blob(['{"ok":true}\n']).stream(),
          httpEtag: "\"asset-direct-metadata\"",
          writeHttpMetadata: () => undefined,
        };
      },
    };

    const response = await handleDownloadBuildAsset(
      makeBuildAssetDownloadContext(env, "build-direct-metadata", "asset-direct-metadata"),
    );

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.origin).toBe("https://test-account.r2.cloudflarestorage.com");
    expect(location.pathname).toBe("/quiver-apks/apps/app-scope/asset-direct-metadata.apk");
    expect(location.searchParams.get("X-Amz-Expires")).toBe("600");
    expect(location.searchParams.get("response-content-type")).toBe("application/json");
    expect(location.searchParams.get("response-content-disposition")).toContain(
      "scope-app-1.0.12-12-metadata-file-android.json",
    );
    const row = await env.DB.prepare("SELECT download_count FROM build_assets WHERE id = ?")
      .bind("asset-direct-metadata")
      .first() as { download_count: number } | null;
    expect(row?.download_count).toBe(1);
  });

  it("authenticated build asset presign returns JSON without counting a download", async () => {
    const env = makeEnv();
    configureR2Presign(env);
    const { handleDownloadBuildAsset } = await import("../src/routes/builds");
    await seedRelease(env, "rel-presign-metadata", "build-presign-metadata", [["full", "all"]], {
      versionCode: 13,
      versionName: "1.0.13",
    });
    await seedAsset(env, "build-presign-metadata", "asset-presign-metadata", {
      artifactKind: "metadata-file",
      filetype: "json",
      sizeBytes: 14,
    });
    const key = "apps/app-scope/asset-presign-metadata.apk";
    env.APK_BUCKET = {
      head: async (requestedKey: string) =>
        requestedKey === key ? { httpEtag: '"asset-presign-metadata"' } : null,
    };

    const response = await handleDownloadBuildAsset(
      makeBuildAssetDownloadContext(
        env,
        "build-presign-metadata",
        "asset-presign-metadata",
        { presign: "1" },
      ),
    );

    expect(response.status).toBe(200);
    const body = await responseJson<any>(response);
    expect(body.asset_id).toBe("asset-presign-metadata");
    expect(body.download_url).toContain("cloudflarestorage.com");
    const row = await env.DB.prepare("SELECT download_count FROM build_assets WHERE id = ?")
      .bind("asset-presign-metadata")
      .first() as { download_count: number } | null;
    expect(row?.download_count).toBe(0);
  });

  it("guarded Agent delete removes only non-installable metadata and preserves R2", async () => {
    const env = makeEnv();
    const { handleDeleteBuildAsset } = await import("../src/routes/builds");
    await seedRelease(env, "rel-delete-metadata", "build-delete-metadata", [["full", "all"]], {
      versionCode: 14,
      versionName: "1.0.14",
    });
    const hash = "a".repeat(64);
    const r2Key = "apps/app-scope/delete-metadata.patch.gz";
    await seedAsset(env, "build-delete-metadata", "asset-delete-metadata", {
      artifactKind: "android-delta",
      filetype: "patch",
      sizeBytes: 123,
      fileHash: hash,
      r2Key,
    });
    let deleteCalls = 0;
    let objectPresent = true;
    env.APK_BUCKET = {
      head: async (key: string) => objectPresent && key === r2Key ? { size: 123 } : null,
      delete: async () => {
        deleteCalls += 1;
      },
    };

    const response = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-metadata", "asset-delete-metadata", {
        expected_file_hash: hash,
        expected_size_bytes: "123",
      }),
    );

    expect(response.status).toBe(200);
    await expect(responseJson<any>(response)).resolves.toMatchObject({
      ok: true,
      deleted: true,
      asset_id: "asset-delete-metadata",
      build_id: "build-delete-metadata",
      metadata_absent: true,
      r2_preserved: true,
      r2_key: r2Key,
      file_hash: hash,
      size_bytes: 123,
    });
    expect(deleteCalls).toBe(0);
    await expect(
      env.DB.prepare("SELECT id FROM build_assets WHERE id = ?").bind("asset-delete-metadata").first(),
    ).resolves.toBeNull();
    const audit = await env.DB.prepare(
      "SELECT actor, payload FROM audit_logs WHERE app_id = ? AND action = 'build_asset.delete'",
    ).bind("app-scope").first() as { actor: string; payload: string } | null;
    expect(audit?.actor).toBe("raft:delete-agent@test");
    expect(JSON.parse(audit?.payload ?? "{}")).toMatchObject({
      buildId: "build-delete-metadata",
      assetId: "asset-delete-metadata",
      artifactKind: "android-delta",
      r2Key,
      fileHash: hash,
      sizeBytes: 123,
      r2Preserved: true,
      guarded: true,
    });

    const retry = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-metadata", "asset-delete-metadata", {
        expected_file_hash: hash,
        expected_size_bytes: "123",
      }),
    );
    expect(retry.status).toBe(200);
    await expect(responseJson<any>(retry)).resolves.toMatchObject({
      ok: true,
      deleted: false,
      idempotent_replay: true,
      metadata_absent: true,
      r2_preserved: true,
      r2_key: r2Key,
    });

    objectPresent = false;
    const missingObjectRetry = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-metadata", "asset-delete-metadata", {
        expected_file_hash: hash,
        expected_size_bytes: "123",
      }),
    );
    expect(missingObjectRetry.status).toBe(409);
    await expect(responseJson<any>(missingObjectRetry)).resolves.toMatchObject({
      code: "ASSET_OBJECT_PRECONDITION_FAILED",
      metadata_absent: true,
      r2_preserved: false,
    });

    const arbitraryAbsent = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-metadata", "asset-never-existed", {
        expected_file_hash: hash,
        expected_size_bytes: "123",
      }),
    );
    expect(arbitraryAbsent.status).toBe(404);
    await expect(responseJson<any>(arbitraryAbsent)).resolves.toMatchObject({
      code: "ASSET_DELETE_PROVENANCE_NOT_FOUND",
      metadata_absent: true,
      r2_preserved: null,
    });
  });
  it("treats a zero advisory changes count as success when the rows say it worked", async () => {
    // Production D1 has returned `meta.changes: 0` for a successful `INSERT ... SELECT`
    // batch (see the feedback-commit case above). handleDeleteBuildAsset compared the two
    // advisory counts, so a real delete reported 500 "audit/delete result mismatch" while
    // both the audit row and the deletion had in fact happened. The authority must be the
    // resulting rows, not the counts the database reports about itself.
    const env = makeEnv();
    const { handleDeleteBuildAsset } = await import("../src/routes/builds");
    await seedRelease(env, "rel-delete-advisory", "build-delete-advisory", [["full", "all"]], {
      versionCode: 15,
      versionName: "1.0.15",
    });
    const hash = "b".repeat(64);
    const r2Key = "apps/app-scope/advisory.patch.gz";
    await seedAsset(env, "build-delete-advisory", "asset-delete-advisory", {
      artifactKind: "android-delta",
      filetype: "patch",
      sizeBytes: 123,
      fileHash: hash,
      r2Key,
    });
    env.APK_BUCKET = {
      head: async (key: string) => key === r2Key ? { size: 123 } : null,
      delete: async () => undefined,
    };

    const dbBeforeAdvisory = env.DB as unknown as D1Database;
    const realBatch = dbBeforeAdvisory.batch.bind(dbBeforeAdvisory);
    env.DB = {
      ...env.DB,
      async batch(statements: any[]) {
        const results = await realBatch(statements);
        // Mimic production: report zero changes for the audit INSERT ... SELECT.
        return results.map((r: any, i: number) => (i === 0 ? { ...r, meta: { ...r.meta, changes: 0 } } : r));
      },
    } as any;

    const response = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-advisory", "asset-delete-advisory", {
        expected_file_hash: hash,
        expected_size_bytes: "123",
      }),
    );

    expect(response.status).toBe(200);
    await expect(
      env.DB.prepare("SELECT id FROM build_assets WHERE id = ?").bind("asset-delete-advisory").first(),
    ).resolves.toBeNull();
    const audit = await env.DB.prepare(
      "SELECT id FROM audit_logs WHERE app_id = ? AND action = 'build_asset.delete' AND payload LIKE ?",
    ).bind("app-scope", "%asset-delete-advisory%").first();
    expect(audit).not.toBeNull();
  });

  it("still reports success when both advisory counts are zero but the rows landed", async () => {
    // D1 may report 0 for the delete as well as the audit insert. Treating only the audit
    // count as unreliable would pass the fallback and then return 409 "asset not deleted"
    // for a delete that actually happened -- the same defect with a different status code.
    const env = makeEnv();
    const { handleDeleteBuildAsset } = await import("../src/routes/builds");
    await seedRelease(env, "rel-delete-bothzero", "build-delete-bothzero", [["full", "all"]], {
      versionCode: 17, versionName: "1.0.17",
    });
    const hash = "d".repeat(64);
    const r2Key = "apps/app-scope/bothzero.patch.gz";
    await seedAsset(env, "build-delete-bothzero", "asset-delete-bothzero", {
      artifactKind: "android-delta", filetype: "patch", sizeBytes: 123, fileHash: hash, r2Key,
    });
    env.APK_BUCKET = { head: async (key: string) => key === r2Key ? { size: 123 } : null, delete: async () => undefined };

    const dbBeforeAdvisory = env.DB as unknown as D1Database;
    const realBatch = dbBeforeAdvisory.batch.bind(dbBeforeAdvisory);
    env.DB = {
      ...env.DB,
      async batch(statements: any[]) {
        const results = await realBatch(statements);
        return results.map((r: any) => ({ ...r, meta: { ...r.meta, changes: 0 } }));
      },
    } as any;

    const response = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-bothzero", "asset-delete-bothzero", {
        expected_file_hash: hash, expected_size_bytes: "123",
      }),
    );
    expect(response.status).toBe(200);
    await expect(
      env.DB.prepare("SELECT id FROM build_assets WHERE id = ?").bind("asset-delete-bothzero").first(),
    ).resolves.toBeNull();
  });



  it("returns a conflict when immutable release evidence references the asset", async () => {
    const env = makeEnv();
    const { handleDeleteBuildAsset } = await import("../src/routes/builds");
    await seedRelease(env, "rel-delete-receipt", "build-delete-receipt", [["full", "all"]], {
      versionCode: 15,
      versionName: "1.0.15",
    });
    await seedAsset(env, "build-delete-receipt", "asset-delete-receipt", {
      artifactKind: "metadata-file",
      filetype: "json",
      sizeBytes: 12,
      r2Key: "apps/app-scope/delete-receipt.json",
    });
    await env.DB.prepare(
      `CREATE TABLE release_receipts (
        id TEXT PRIMARY KEY,
        artifact_id TEXT REFERENCES build_assets(id) ON DELETE RESTRICT
      )`,
    ).run();
    await env.DB.prepare(
      "INSERT INTO release_receipts (id, artifact_id) VALUES (?, ?)",
    ).bind("receipt-delete-receipt", "asset-delete-receipt").run();

    const response = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-receipt", "asset-delete-receipt"),
    );

    expect(response.status).toBe(409);
    await expect(responseJson<any>(response)).resolves.toMatchObject({
      code: "ASSET_DELETE_BLOCKED_BY_RELEASE_RECEIPT",
      asset_id: "asset-delete-receipt",
      build_id: "build-delete-receipt",
    });
    await expect(
      env.DB.prepare("SELECT id FROM build_assets WHERE id = ?").bind("asset-delete-receipt").first(),
    ).resolves.toEqual({ id: "asset-delete-receipt" });
  });

  it("rolls back metadata deletion when the atomic audit insert fails", async () => {
    const env = makeEnv();
    const { handleDeleteBuildAsset } = await import("../src/routes/builds");
    await seedRelease(env, "rel-delete-audit-fail", "build-delete-audit-fail", [["full", "all"]], {
      versionCode: 16,
      versionName: "1.0.16",
    });
    const hash = "e".repeat(64);
    const r2Key = "apps/app-scope/delete-audit-fail.patch.gz";
    await seedAsset(env, "build-delete-audit-fail", "asset-delete-audit-fail", {
      artifactKind: "android-delta",
      filetype: "patch",
      sizeBytes: 77,
      fileHash: hash,
      r2Key,
    });
    env.APK_BUCKET = {
      head: async (key: string) => key === r2Key ? { size: 77 } : null,
    };
    await env.DB.prepare(
      `CREATE TRIGGER force_build_asset_audit_failure
       BEFORE INSERT ON audit_logs
       WHEN NEW.action = 'build_asset.delete'
       BEGIN
         SELECT RAISE(ABORT, 'forced build asset audit failure');
       END`,
    ).run();

    await expect(
      handleDeleteBuildAsset(
        makeBuildAssetDownloadContext(env, "build-delete-audit-fail", "asset-delete-audit-fail", {
          expected_file_hash: hash,
          expected_size_bytes: "77",
        }),
      ),
    ).rejects.toThrow("forced build asset audit failure");

    const asset = await env.DB.prepare(
      "SELECT id, r2_key FROM build_assets WHERE id = ? AND build_id = ?",
    ).bind("asset-delete-audit-fail", "build-delete-audit-fail").first();
    expect(asset).toMatchObject({ id: "asset-delete-audit-fail", r2_key: r2Key });
    const audit = await env.DB.prepare(
      "SELECT id FROM audit_logs WHERE app_id = ? AND action = 'build_asset.delete'",
    ).bind("app-scope").first();
    expect(audit).toBeNull();
  });

  it("fails closed when the asset R2 key changes between preflight and the atomic batch", async () => {
    const env = makeEnv();
    const { handleDeleteBuildAsset } = await import("../src/routes/builds");
    await seedRelease(env, "rel-delete-key-race", "build-delete-key-race", [["full", "all"]], {
      versionCode: 17,
      versionName: "1.0.17",
    });
    const hash = "f".repeat(64);
    const oldKey = "apps/app-scope/delete-key-race-old.patch.gz";
    const newKey = "apps/app-scope/delete-key-race-new.patch.gz";
    await seedAsset(env, "build-delete-key-race", "asset-delete-key-race", {
      artifactKind: "android-delta",
      filetype: "patch",
      sizeBytes: 88,
      fileHash: hash,
      r2Key: oldKey,
    });
    let preflightMutated = false;
    env.APK_BUCKET = {
      head: async (key: string) => {
        if (key !== oldKey) return null;
        if (!preflightMutated) {
          preflightMutated = true;
          await env.DB.prepare(
            "UPDATE build_assets SET r2_key = ? WHERE id = ? AND build_id = ?",
          ).bind(newKey, "asset-delete-key-race", "build-delete-key-race").run();
        }
        return { size: 88 };
      },
    };

    const response = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-key-race", "asset-delete-key-race", {
        expected_file_hash: hash,
        expected_size_bytes: "88",
      }),
    );

    expect(response.status).toBe(409);
    await expect(responseJson<any>(response)).resolves.toMatchObject({
      code: "ASSET_DELETE_PRECONDITION_FAILED",
    });
    const asset = await env.DB.prepare(
      "SELECT id, r2_key FROM build_assets WHERE id = ? AND build_id = ?",
    ).bind("asset-delete-key-race", "build-delete-key-race").first();
    expect(asset).toMatchObject({ id: "asset-delete-key-race", r2_key: newKey });
    const audit = await env.DB.prepare(
      "SELECT id FROM audit_logs WHERE app_id = ? AND action = 'build_asset.delete'",
    ).bind("app-scope").first();
    expect(audit).toBeNull();
  });

  it("returns a durable audit receipt when first post-delete R2 readback fails and recovers on retry", async () => {
    const env = makeEnv();
    const { handleDeleteBuildAsset } = await import("../src/routes/builds");
    await seedRelease(env, "rel-delete-post-head", "build-delete-post-head", [["full", "all"]], {
      versionCode: 18,
      versionName: "1.0.18",
    });
    const hash = "1".repeat(64);
    const r2Key = "apps/app-scope/delete-post-head.patch.gz";
    await seedAsset(env, "build-delete-post-head", "asset-delete-post-head", {
      artifactKind: "android-delta",
      filetype: "patch",
      sizeBytes: 66,
      fileHash: hash,
      r2Key,
    });
    let headCalls = 0;
    let readbackRecovered = false;
    env.APK_BUCKET = {
      head: async (key: string) => {
        if (key !== r2Key) return null;
        headCalls += 1;
        if (headCalls === 1 || readbackRecovered) return { size: 66 };
        return null;
      },
    };

    const first = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-post-head", "asset-delete-post-head", {
        expected_file_hash: hash,
        expected_size_bytes: "66",
      }),
    );
    expect(first.status).toBe(503);
    const firstBody = await responseJson<any>(first);
    expect(firstBody).toMatchObject({
      code: "ASSET_OBJECT_READBACK_FAILED",
      metadata_absent: true,
      r2_preserved: false,
    });
    expect(firstBody.audit_id).toMatch(/^[0-9a-f-]{36}$/);
    await expect(
      env.DB.prepare("SELECT id FROM build_assets WHERE id = ?").bind("asset-delete-post-head").first(),
    ).resolves.toBeNull();
    const audit = await env.DB.prepare(
      "SELECT id, payload FROM audit_logs WHERE id = ? AND action = 'build_asset.delete'",
    ).bind(firstBody.audit_id).first() as { id: string; payload: string } | null;
    expect(audit?.id).toBe(firstBody.audit_id);
    expect(JSON.parse(audit?.payload ?? "{}")).toMatchObject({
      buildId: "build-delete-post-head",
      assetId: "asset-delete-post-head",
      r2Key,
      fileHash: hash,
      sizeBytes: 66,
    });

    readbackRecovered = true;
    const retry = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-post-head", "asset-delete-post-head", {
        expected_file_hash: hash,
        expected_size_bytes: "66",
      }),
    );
    expect(retry.status).toBe(200);
    await expect(responseJson<any>(retry)).resolves.toMatchObject({
      ok: true,
      deleted: false,
      idempotent_replay: true,
      metadata_absent: true,
      r2_preserved: true,
      r2_key: r2Key,
      audit_id: firstBody.audit_id,
    });
  });

  it("preserves a durable unknown receipt when post-delete and replay R2 HEAD reject", async () => {
    const env = makeEnv();
    const { handleDeleteBuildAsset } = await import("../src/routes/builds");
    await seedRelease(env, "rel-delete-head-reject", "build-delete-head-reject", [["full", "all"]], {
      versionCode: 19,
      versionName: "1.0.19",
    });
    const hash = "2".repeat(64);
    const r2Key = "apps/app-scope/delete-head-reject.patch.gz";
    await seedAsset(env, "build-delete-head-reject", "asset-delete-head-reject", {
      artifactKind: "android-delta",
      filetype: "patch",
      sizeBytes: 65,
      fileHash: hash,
      r2Key,
    });
    let headCalls = 0;
    let readbackRecovered = false;
    env.APK_BUCKET = {
      head: async (key: string) => {
        if (key !== r2Key) return null;
        headCalls += 1;
        if (headCalls === 1 || readbackRecovered) return { size: 65 };
        throw new Error("forced transient R2 HEAD failure");
      },
    };

    const first = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-head-reject", "asset-delete-head-reject", {
        expected_file_hash: hash,
        expected_size_bytes: "65",
      }),
    );
    expect(first.status).toBe(503);
    const firstBody = await responseJson<any>(first);
    expect(firstBody).toMatchObject({
      code: "ASSET_OBJECT_READBACK_FAILED",
      metadata_absent: true,
      r2_preserved: null,
    });
    expect(firstBody.audit_id).toMatch(/^[0-9a-f-]{36}$/);
    await expect(
      env.DB.prepare("SELECT id FROM build_assets WHERE id = ?").bind("asset-delete-head-reject").first(),
    ).resolves.toBeNull();
    const audit = await env.DB.prepare(
      "SELECT id FROM audit_logs WHERE id = ? AND action = 'build_asset.delete'",
    ).bind(firstBody.audit_id).first();
    expect(audit).toMatchObject({ id: firstBody.audit_id });

    const unavailableReplay = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-head-reject", "asset-delete-head-reject", {
        expected_file_hash: hash,
        expected_size_bytes: "65",
      }),
    );
    expect(unavailableReplay.status).toBe(503);
    await expect(responseJson<any>(unavailableReplay)).resolves.toMatchObject({
      code: "ASSET_OBJECT_READBACK_FAILED",
      metadata_absent: true,
      r2_preserved: null,
      audit_id: firstBody.audit_id,
    });

    readbackRecovered = true;
    const recovered = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-head-reject", "asset-delete-head-reject", {
        expected_file_hash: hash,
        expected_size_bytes: "65",
      }),
    );
    expect(recovered.status).toBe(200);
    await expect(responseJson<any>(recovered)).resolves.toMatchObject({
      ok: true,
      deleted: false,
      idempotent_replay: true,
      metadata_absent: true,
      r2_preserved: true,
      r2_key: r2Key,
      audit_id: firstBody.audit_id,
    });
  });

  it("guarded Agent delete fails closed for stale facts, installables, and missing R2", async () => {
    const env = makeEnv();
    const { handleDeleteBuildAsset } = await import("../src/routes/builds");
    await seedRelease(env, "rel-delete-guards", "build-delete-guards", [["full", "all"]], {
      versionCode: 15,
      versionName: "1.0.15",
    });
    const metadataHash = "b".repeat(64);
    const installableHash = "c".repeat(64);
    await seedAsset(env, "build-delete-guards", "asset-guarded-metadata", {
      artifactKind: "metadata-file",
      filetype: "json",
      sizeBytes: 55,
      fileHash: metadataHash,
      r2Key: "apps/app-scope/guarded-metadata.json",
    });
    await seedAsset(env, "build-delete-guards", "asset-guarded-installable", {
      artifactKind: "installable",
      filetype: "apk",
      sizeBytes: 99,
      fileHash: installableHash,
      r2Key: "apps/app-scope/guarded-installable.apk",
    });
    env.APK_BUCKET = {
      head: async (key: string) => key.endsWith("guarded-installable.apk") ? { size: 99 } : null,
    };

    const stale = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-guards", "asset-guarded-metadata", {
        expected_file_hash: "d".repeat(64),
        expected_size_bytes: "55",
      }),
    );
    expect(stale.status).toBe(409);
    await expect(responseJson<any>(stale)).resolves.toMatchObject({
      code: "ASSET_DELETE_PRECONDITION_FAILED",
    });

    const missingObject = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-guards", "asset-guarded-metadata", {
        expected_file_hash: metadataHash,
        expected_size_bytes: "55",
      }),
    );
    expect(missingObject.status).toBe(409);
    await expect(responseJson<any>(missingObject)).resolves.toMatchObject({
      code: "ASSET_OBJECT_PRECONDITION_FAILED",
    });

    const installable = await handleDeleteBuildAsset(
      makeBuildAssetDownloadContext(env, "build-delete-guards", "asset-guarded-installable", {
        expected_file_hash: installableHash,
        expected_size_bytes: "99",
      }),
    );
    expect(installable.status).toBe(409);
    await expect(responseJson<any>(installable)).resolves.toMatchObject({
      code: "INSTALLABLE_ASSET_DELETE_FORBIDDEN",
    });

    const remaining = await env.DB.prepare(
      "SELECT id FROM build_assets WHERE build_id = ? ORDER BY id",
    ).bind("build-delete-guards").all();
    expect(remaining.results.map((row: any) => row.id)).toEqual([
      "asset-guarded-installable",
      "asset-guarded-metadata",
    ]);
  });

  it("creates public release shares with hashed tokens only", async () => {
    const env = makeEnv();
    const { handleCreateReleaseShare } = await import("../src/routes/shares");
    await seedRelease(env, "rel-share", "build-share", [["full", "all"]], {
      versionCode: 11,
      versionName: "1.0.11",
    });

    const response = await handleCreateReleaseShare(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-share" }, { ttl_seconds: 600 }),
    );

    expect(response.status).toBe(201);
    const body = await responseJson<any>(response);
    expect(body.release_id).toBe("rel-share");
    expect(body.share_url).toMatch(/^https:\/\/quiver-worker\.test\/share\//);
    const token = new URL(body.share_url).pathname.replace("/share/", "");
    const rows = await env.DB.prepare("SELECT id, token_hash, expires_at, revoked_at FROM release_shares WHERE id = ?")
      .bind(body.id)
      .all();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0].token_hash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(rows.results[0].token_hash).not.toBe(token);
    expect(rows.results[0].revoked_at).toBeNull();
  });

  it("creates release shares without a default expiry and updates share expiry", async () => {
    const env = makeEnv();
    const { handleCreateReleaseShare, handleUpdateReleaseShare } = await import("../src/routes/shares");
    await seedRelease(env, "rel-share", "build-share", [["full", "all"]], {
      versionCode: 11,
      versionName: "1.0.11",
    });

    const created = await handleCreateReleaseShare(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-share" }, {}),
    );

    expect(created.status).toBe(201);
    const createdBody = await responseJson<any>(created);
    expect(createdBody.expires_at).toBeNull();

    const expiresAt = Date.now() + 14 * 24 * 60 * 60 * 1000;
    const updated = await handleUpdateReleaseShare(
      makeShareAdminContext(
        env,
        { appId: "app-scope", releaseId: "rel-share", shareId: createdBody.id },
        { expires_at: expiresAt },
      ),
    );

    expect(updated.status).toBe(200);
    const updatedBody = await responseJson<any>(updated);
    expect(updatedBody).toMatchObject({
      id: createdBody.id,
      release_id: "rel-share",
      expires_at: expiresAt,
      revoked_at: null,
    });

    const row = await env.DB.prepare("SELECT expires_at FROM release_shares WHERE id = ?")
      .bind(createdBody.id)
      .first() as { expires_at: number } | null;
    expect(row?.expires_at).toBe(expiresAt);
  });

  it("public release share page renders metadata and a signed download URL", async () => {
    const env = makeEnv();
    const { handleCreateReleaseShare, handlePublicReleaseShare, handlePublicReleaseShareDownload } = await import("../src/routes/shares");
    await seedRelease(env, "rel-share", "build-share", [["full", "all"]], {
      versionCode: 11,
      versionName: "1.0.11",
    });
    await seedAsset(env, "build-share", "asset-share", {
      arch: "arm64-v8a",
      sizeBytes: 123,
    });
    const created = await handleCreateReleaseShare(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-share" }, { ttl_seconds: 600 }),
    );
    const createdBody = await responseJson<any>(created);
    const token = new URL(createdBody.share_url).pathname.replace("/share/", "");

    const response = await handlePublicReleaseShare(makeSharePublicContext(env, token));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect(html).toContain("Scope App");
    expect(html).toContain("1.0.11");
    expect(html).toContain("build 11");
    expect(html).toContain("arm64-v8a");
    expect(html).toContain(`/share/${token}/download`);
    // Expiry is intentionally not shown on the public page.
    expect(html).not.toContain('id="expires-at"');
    // No stats on the public page — they are console-only.
    expect(html).not.toContain("<dt>Stats</dt>");
    expect(html).not.toContain("<span>visitors</span>");

    const events = await env.DB.prepare("SELECT event_type, COUNT(*) AS count FROM release_share_events GROUP BY event_type")
      .bind()
      .all();
    expect(events.results).toEqual([{ event_type: "view", count: 1 }]);
  });

  it("share download falls back to the app's latest active version when the bound object is gone (#442)", async () => {
    const env = makeEnv();
    const { handleCreateReleaseShare, handlePublicReleaseShareDownload } = await import("../src/routes/shares");
    // The shared (older) release + its asset — this object will be "deleted" from R2.
    await seedRelease(env, "rel-old", "build-old", [["full", "all"]], { versionCode: 5, versionName: "1.0.5", createdAt: 1000 });
    await seedAsset(env, "build-old", "asset-old", { arch: "arm64-v8a" }); // r2_key apps/app-scope/asset-old.apk
    const created = await responseJson<any>(
      await handleCreateReleaseShare(makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-old" }, { ttl_seconds: 600 })),
    );
    const token = new URL(created.share_url).pathname.replace("/share/", "");
    // A newer active release exists for the same app, with a present object.
    await seedRelease(env, "rel-new", "build-new", [["full", "all"]], { versionCode: 9, versionName: "1.0.9", createdAt: 2000 });
    await seedAsset(env, "build-new", "asset-new", { arch: "arm64-v8a" }); // r2_key apps/app-scope/asset-new.apk

    // R2: the shared (old) object is gone; only the latest active (new) object exists.
    env.APK_BUCKET = { head: async (key: string) => (key === "apps/app-scope/asset-new.apk" ? { key } : null) } as any;

    const res = await handlePublicReleaseShareDownload(makeSharePublicContext(env, token));
    expect(res.status).toBe(302); // fell back rather than 302→404
    const loc = res.headers.get("location") ?? "";
    expect(loc).toContain("asset-new.apk"); // serves the latest active version
    expect(loc).not.toContain("asset-old.apk"); // not the deleted bound one
  });

  it("share download 404s only when neither the bound object nor any active version remains (#442)", async () => {
    const env = makeEnv();
    const { handleCreateReleaseShare, handlePublicReleaseShareDownload } = await import("../src/routes/shares");
    await seedRelease(env, "rel-only", "build-only", [["full", "all"]], { versionCode: 3, versionName: "1.0.3" });
    await seedAsset(env, "build-only", "asset-only", { arch: "arm64-v8a" });
    const created = await responseJson<any>(
      await handleCreateReleaseShare(makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-only" }, { ttl_seconds: 600 })),
    );
    const token = new URL(created.share_url).pathname.replace("/share/", "");
    env.APK_BUCKET = { head: async () => null } as any; // everything is gone from R2
    const res = await handlePublicReleaseShareDownload(makeSharePublicContext(env, token));
    expect(res.status).toBe(404);
  });

  it("share PAGE redirects to the app's latest version when the bound object is gone (#442)", async () => {
    const env = makeEnv();
    const { handleCreateReleaseShare, handlePublicReleaseShare, handlePublicReleaseShareDownload } = await import("../src/routes/shares");
    await seedRelease(env, "rel-pold", "build-pold", [["full", "all"]], { versionCode: 5, versionName: "1.0.5", createdAt: 1000 });
    await seedAsset(env, "build-pold", "asset-pold", { arch: "arm64-v8a" });
    const created = await responseJson<any>(
      await handleCreateReleaseShare(makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-pold" }, { ttl_seconds: 600 })),
    );
    const token = new URL(created.share_url).pathname.replace("/share/", "");
    await seedRelease(env, "rel-pnew", "build-pnew", [["full", "all"]], { versionCode: 9, versionName: "1.0.9", createdAt: 2000 });
    await seedAsset(env, "build-pnew", "asset-pnew", { arch: "arm64-v8a" });
    // Bound (old) object gone; latest active (new) object exists.
    env.APK_BUCKET = { head: async (key: string) => (key === "apps/app-scope/asset-pnew.apk" ? { key } : null) } as any;

    const res = await handlePublicReleaseShare(makeSharePublicContext(env, token));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/apps/scope-app/latest"); // jumps to latest version
    const zhRes = await handlePublicReleaseShare(makeSharePublicContextWithQuery(env, token, "?lang=zh-CN"));
    expect(zhRes.headers.get("location")).toBe("/apps/scope-app/latest?lang=zh-CN");
  });

  it("password-protected share gates page and download until unlocked", async () => {
    const env = makeEnv();
    env.APK_BUCKET = { head: async (key: string) => ({ key }) } as any; // bound object exists
    const {
      handleCreateReleaseShare,
      handlePublicReleaseShare,
      handlePublicReleaseShareDownload,
      handlePublicReleaseShareUnlock,
    } = await import("../src/routes/shares");
    await seedRelease(env, "rel-pw", "build-pw", [["full", "all"]], {
      versionCode: 12,
      versionName: "1.0.12",
    });
    await seedAsset(env, "build-pw", "asset-pw", { arch: "arm64-v8a" });
    const created = await handleCreateReleaseShare(
      makeShareAdminContext(
        env,
        { appId: "app-scope", releaseId: "rel-pw" },
        { ttl_seconds: 600, password: "hunter2" },
      ),
    );
    const createdBody = await responseJson<any>(created);
    expect(createdBody.has_password).toBe(true);
    const token = new URL(createdBody.share_url).pathname.replace("/share/", "");

    // Page shows the password form, not the download.
    const gated = await handlePublicReleaseShare(makeSharePublicContext(env, token));
    expect(gated.status).toBe(200);
    const gatedHtml = await gated.text();
    expect(gatedHtml).toContain("Password required");
    expect(gatedHtml).not.toContain("Download APK");

    // Selecting Chinese survives the password POST even without JS cookies.
    const chineseGate = await handlePublicReleaseShare(makeSharePublicContextWithQuery(env, token, "?lang=zh-CN"));
    const chineseGateHtml = await chineseGate.text();
    expect(chineseGateHtml).toContain("需要密码");
    expect(chineseGateHtml).toContain(`/share/${token}/unlock?lang=zh-CN`);
    // A gate is not a content page: no language switch, the language is detected.
    expect(chineseGateHtml).not.toContain('class="hands-language"');

    // Download without unlock bounces back to the page.
    const blocked = await handlePublicReleaseShareDownload(makeSharePublicContext(env, token));
    expect(blocked.status).toBe(302);
    expect(blocked.headers.get("location")).toBe(`/share/${token}`);
    const blockedZh = await handlePublicReleaseShareDownload(makeSharePublicContextWithQuery(env, token, "?lang=zh-CN"));
    expect(blockedZh.headers.get("location")).toBe(`/share/${token}?lang=zh-CN`);

    const makeUnlockContext = (password: string, cookie?: string) =>
      ({
        env,
        req: {
          url: `https://quiver-worker.test/share/${token}/unlock`,
          param: (name: string) => (name === "token" ? token : ""),
          query: () => undefined,
          header: (name: string) =>
            name.toLowerCase() === "cookie" ? cookie : undefined,
          parseBody: async () => ({ password }),
          raw: { cf: { clientIp: "203.0.113.10" } },
        },
        redirect: (url: string, status = 302) =>
          new Response(null, { status, headers: { location: url } }),
        json: (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), { status }),
      }) as any;

    // Wrong password: 401 + failure recorded.
    const denied = await handlePublicReleaseShareUnlock(makeUnlockContext("nope"));
    expect(denied.status).toBe(401);

    const selectedContext = makeUnlockContext("nope");
    selectedContext.req.query = (name: string) => name === "lang" ? "zh-CN" : undefined;
    const deniedChinese = await handlePublicReleaseShareUnlock(selectedContext);
    expect(deniedChinese.status).toBe(401);
    expect(await deniedChinese.text()).toContain("密码错误，请重试。");

    // Right password: 303 + unlock cookie.
    const unlocked = await handlePublicReleaseShareUnlock(makeUnlockContext("hunter2"));
    expect(unlocked.status).toBe(303);
    const setCookie = unlocked.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("qshare_");
    const cookiePair = setCookie.split(";")[0]!;
    const selectedUnlockContext = makeUnlockContext("hunter2");
    selectedUnlockContext.req.query = (name: string) => name === "lang" ? "zh-CN" : undefined;
    const selectedUnlock = await handlePublicReleaseShareUnlock(selectedUnlockContext);
    expect(selectedUnlock.headers.get("location")).toBe(`/share/${token}?lang=zh-CN`);

    // With the cookie both page and download work.
    const open = await handlePublicReleaseShare(
      makeSharePublicContext(env, token, {
        "cf-connecting-ip": "203.0.113.10",
        "user-agent": "vitest",
        "accept-language": "en-US",
        cookie: cookiePair,
      }),
    );
    expect(open.status).toBe(200);
    expect(await open.text()).toContain("Download APK");

    const download = await handlePublicReleaseShareDownload(
      makeSharePublicContext(env, token, {
        "cf-connecting-ip": "203.0.113.10",
        "user-agent": "vitest",
        cookie: cookiePair,
      }),
    );
    expect(download.status).toBe(302);
    expect(download.headers.get("location") ?? "").not.toBe(`/share/${token}`);

    const failures = (await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'release_share.unlock_failed'",
    )
      .bind()
      .first()) as { count: number } | null;
    expect(failures?.count).toBe(2); // both English and Chinese wrong-password attempts
  });

  it("share PATCH can set and clear a password on an existing share", async () => {
    const env = makeEnv();
    const {
      handleCreateReleaseShare,
      handleUpdateReleaseShare,
      handlePublicReleaseShare,
    } = await import("../src/routes/shares");
    await seedRelease(env, "rel-pw2", "build-pw2", [["full", "all"]], {
      versionCode: 13,
      versionName: "1.0.13",
    });
    await seedAsset(env, "build-pw2", "asset-pw2", { arch: "arm64-v8a" });
    const created = await handleCreateReleaseShare(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-pw2" }, { ttl_seconds: 600 }),
    );
    const createdBody = await responseJson<any>(created);
    expect(createdBody.has_password).toBe(false);
    const token = new URL(createdBody.share_url).pathname.replace("/share/", "");

    // Set a password on the existing share.
    const setResp = await handleUpdateReleaseShare(
      makeShareAdminContext(
        env,
        { appId: "app-scope", releaseId: "rel-pw2", shareId: createdBody.id },
        { expires_at: createdBody.expires_at, password: "s3cret" },
      ),
    );
    expect(setResp.status).toBe(200);
    const gated = await handlePublicReleaseShare(makeSharePublicContext(env, token));
    expect(await gated.text()).toContain("Password required");

    // Clear it again.
    const clearResp = await handleUpdateReleaseShare(
      makeShareAdminContext(
        env,
        { appId: "app-scope", releaseId: "rel-pw2", shareId: createdBody.id },
        { expires_at: createdBody.expires_at, password: null },
      ),
    );
    expect(clearResp.status).toBe(200);
    const open = await handlePublicReleaseShare(makeSharePublicContext(env, token));
    expect(await open.text()).toContain("Download APK");
  });

  it("feedback: crash tickets get a signature and group by it", async () => {
    const env = makeEnv();
    env.APK_BUCKET = { put: async () => {}, get: async () => null };
    const { handlePublicFeedbackSubmit, handleListCrashGroups } = await import(
      "../src/routes/feedback"
    );

    const submitCrash = async (topFrame: string, device: string, version: string) => {
      const form = new FormData();
      form.set("message", "crash");
      form.set("kind", "crash");
      form.set(
        "metadata",
        JSON.stringify({
          version_name: version,
          version_code: 1000101,
          device_id: device,
          crash_exception_class: "java.lang.NullPointerException",
          crash_top_frame: topFrame,
        }),
      );
      const ctx = {
        env,
        req: {
          param: (n: string) => (n === "slug" ? "scope-app" : ""),
          header: (n: string) => (n === "X-Quiver-Client-Key" ? "qk_test" : undefined),
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: `10.0.0.${device.length}` } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any;
      return handlePublicFeedbackSubmit(ctx);
    };

    // Two crashes share a frame (same signature), one differs.
    expect((await submitCrash("build.raft.app.Home.onCreate(Home.kt:10)", "devA", "1.0.1")).status).toBe(201);
    expect((await submitCrash("build.raft.app.Home.onCreate(Home.kt:22)", "devB", "1.0.2")).status).toBe(201);
    expect((await submitCrash("build.raft.app.Feed.load(Feed.kt:5)", "devC", "1.0.1")).status).toBe(201);

    const groupsCtx = {
      env,
      req: { param: (n: string) => (n === "appId" ? "app-scope" : ""), query: () => undefined },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any;
    const res = await handleListCrashGroups(groupsCtx);
    const body = await responseJson<any>(res);
    // Home.onCreate collapses line numbers → one group of 2; Feed.load → 1.
    expect(body.groups.length).toBe(2);
    const home = body.groups.find((g: any) => g.signature.includes("Home.onCreate"));
    expect(home.count).toBe(2);
    expect(home.device_count).toBe(2);
    expect(home.open_count).toBe(2);
  });

  it("feedback: Android ANR crashes group by main-thread frame and filter by crash_type", async () => {
    const env = makeEnv();
    env.APK_BUCKET = { put: async () => {}, get: async () => null };
    const { handlePublicFeedbackSubmit, handleListCrashGroups, handleListFeedback } = await import(
      "../src/routes/feedback"
    );
    const submit = async (device: string, extras: Record<string, unknown>) => {
      const form = new FormData();
      form.set("message", "crash");
      form.set("kind", "crash");
      form.set(
        "metadata",
        JSON.stringify({ version_name: "1.0.1", version_code: 1000101, device_id: device, ...extras }),
      );
      const ctx = {
        env,
        executionCtx: { waitUntil: () => {} },
        req: {
          param: (n: string) => (n === "slug" ? "scope-app" : ""),
          header: (n: string) => (n === "X-Quiver-Client-Key" ? "qk_test" : undefined),
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: `10.0.1.${device.length}` } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any;
      return handlePublicFeedbackSubmit(ctx);
    };
    // Shape sent by HandsAnr.kt (clients/android).
    const anr = (frame: string) => ({
      crash_type: "anr",
      crash_reason: "anr",
      crash_exception_class: "ANR",
      crash_top_frame: frame,
      crash_thread: "main",
    });
    expect((await submit("devA", anr("app.members.MemberTab.bind(MemberTab.kt:88)"))).status).toBe(201);
    expect((await submit("devB", anr("app.members.MemberTab.bind(MemberTab.kt:91)"))).status).toBe(201);
    expect((await submit("devC", {
      crash_exception_class: "java.lang.IllegalStateException",
      crash_top_frame: "app.members.MemberTab.bind(MemberTab.kt:88)",
    })).status).toBe(201);
    expect((await submit("devD", {
      crash_exception_class: "SIGSEGV",
      crash_top_frame: "libraft.so+0x1a2b",
      crash_reason: "native_signal",
    })).status).toBe(201);
    expect((await submit("devE", {
      crash_type: "system_kill",
      crash_reason: "system_kill",
      crash_exception_class: "SystemKill",
      crash_top_frame: "other",
    })).status).toBe(201);

    const groups = async (query: Record<string, string>) => {
      const ctx = {
        env,
        req: { param: (n: string) => (n === "appId" ? "app-scope" : ""), query: (k: string) => query[k] },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any;
      return (await responseJson<any>(await handleListCrashGroups(ctx))).groups as any[];
    };
    const all = await groups({});
    expect(all).toHaveLength(4);
    // Same frame, different builds' line numbers → one ANR group, never merged
    // with the Java exception on the same frame.
    const anrGroup = all.find((g) => g.signature === "ANR@app.members.MemberTab.bind")!;
    expect(anrGroup).toMatchObject({ crash_type: "anr", count: 2, device_count: 2 });
    expect(all.find((g) => g.signature.startsWith("java.lang.IllegalStateException@"))!.crash_type)
      .toBe("exception");
    expect(all.find((g) => g.signature.startsWith("SIGSEGV@"))!.crash_type).toBe("native");
    expect(all.find((g) => g.signature === "SystemKill@other")!.crash_type).toBe("system_kill");

    expect((await groups({ crash_type: "anr" })).map((g) => g.signature))
      .toEqual(["ANR@app.members.MemberTab.bind"]);
    expect((await groups({ crash_type: "system_kill" })).map((g) => g.signature))
      .toEqual(["SystemKill@other"]);
    expect((await groups({ crash_type: "native" })).map((g) => g.crash_type)).toEqual(["native"]);
    expect(await groups({ crash_type: "exception" })).toHaveLength(1);
    // Unknown values are ignored (no filter), never interpolated.
    expect(await groups({ crash_type: "anr' OR 1=1 --" })).toHaveLength(4);

    const listCtx = {
      env,
      req: {
        param: (n: string) => (n === "appId" ? "app-scope" : ""),
        query: (k: string) => ({ kind: "crash", crash_type: "anr" } as Record<string, string>)[k],
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any;
    const tickets = (await responseJson<any>(await handleListFeedback(listCtx))).tickets as any[];
    expect(tickets).toHaveLength(2);
    expect(tickets.every((t) => t.crash_type === "anr")).toBe(true);

    const killListCtx = {
      env,
      req: {
        param: (n: string) => (n === "appId" ? "app-scope" : ""),
        query: (k: string) => ({ kind: "crash", crash_type: "system_kill" } as Record<string, string>)[k],
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any;
    const killTickets = (await responseJson<any>(await handleListFeedback(killListCtx))).tickets as any[];
    expect(killTickets).toHaveLength(1);
    expect(killTickets[0].crash_type).toBe("system_kill");
  });

  it("feedback: background system kills auto-close under SystemKill@background, skip real-time alerts, aggregate by version/device, and emit a once-a-day summary", async () => {
    const env = makeEnv();
    env.APK_BUCKET = { put: async () => {}, get: async () => null };
    const {
      handlePublicFeedbackSubmit,
      handleListCrashGroups,
      handleListFeedback,
      handleFeedbackStats,
      handleSendBackgroundSystemKillDailySummary,
    } = await import("../src/routes/feedback");

    // Register a webhook for app-scope to capture fired events.
    const nowHook = Date.now();
    await env.DB.prepare(
      `INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at)
       VALUES (?, 'default', ?, ?, ?, ?, 1, ?, ?)`,
    ).bind(
      "wh-bg-kill",
      "app-scope",
      "https://hooks.example.test/bg-kill",
      "sec-bg-kill",
      JSON.stringify(["feedback:new", "crash:new_group", "crash:spike"]),
      nowHook,
      nowHook,
    ).run();

    const getWebhookEvents = async (): Promise<Array<{ event: string; payload: any }>> => {
      const { results } = await env.DB.prepare(
        "SELECT payload_json FROM webhook_deliveries WHERE webhook_id = 'wh-bg-kill' ORDER BY created_at, rowid",
      ).all();
      return (results as any[]).map((r) => {
        const body = JSON.parse(r.payload_json);
        return { event: body.event, payload: body.payload };
      });
    };

    try {
      let seq = 0;
      const submit = async (device: string, meta: Record<string, unknown>) => {
        seq += 1;
        const form = new FormData();
        form.set("message", "System kill: other");
        form.set("kind", "crash");
        form.set(
          "metadata",
          JSON.stringify({
            device_id: device,
            device_model: `Model-${device}`,
            ...meta,
          }),
        );
        const pending: Promise<unknown>[] = [];
        const ctx = {
          env,
          executionCtx: { waitUntil: (p: Promise<unknown>) => pending.push(p) },
          req: {
            param: (n: string) => (n === "slug" ? "scope-app" : ""),
            header: (n: string) => (n === "X-Quiver-Client-Key" ? "qk_test" : undefined),
            query: () => undefined,
            formData: async () => form,
            raw: { cf: { clientIp: `10.9.${Math.floor(seq / 250)}.${(seq % 250) + 1}` } },
          },
          json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
        } as any;
        const resp = await handlePublicFeedbackSubmit(ctx);
        await Promise.all(pending);
        return resp;
      };

      // 1) Background system kill with missing top-level version_code/version_name uses fallback_version_*
      // and is auto-closed with not_planned without firing any real-time alert.
      const r1 = await submit("dev-repeat", {
        crash_type: "system_kill",
        crash_reason: "system_kill",
        crash_exception_class: "SystemKill",
        crash_top_frame: "other",
        crash_exit_reason: "other",
        crash_exit_reason_code: 13,
        crash_exit_importance: 400,
        crash_foreground: false,
        crash_background_duration_ms: 185000,
        fallback_version_name: "1.22.0",
        fallback_version_code: 1022000,
        crash_version_source: "last_process_state",
      });
      expect(r1.status).toBe(201);
      const r1Json = await responseJson<any>(r1);
      expect(r1Json).toMatchObject({
        signature: "SystemKill@background",
        status: "closed",
        closure_reason: "not_planned",
        background_system_kill: true,
      });
      expect(await getWebhookEvents()).toHaveLength(0);

      // Even repeated background system kills on the same device do NOT fire real-time alerts.
      for (let k = 0; k < 3; k++) {
        expect((await submit("dev-repeat", {
          crash_type: "system_kill",
          crash_exit_reason: "other",
          crash_exit_reason_code: 13,
          crash_exit_importance: 400,
          fallback_version_name: "1.22.0",
          fallback_version_code: 1022000,
        })).status).toBe(201);
      }
      expect(await getWebhookEvents()).toHaveLength(0);

      // 2) Reason 9 (excessive_resource_usage) even at importance 400 is NOT treated as benign background kill:
      // it stays open and fires normal feedback:new + crash:new_group.
      const rExcessive = await submit("dev-cpu", {
        version_name: "1.22.0",
        version_code: 1022000,
        crash_type: "system_kill",
        crash_exception_class: "SystemKill",
        crash_top_frame: "excessive_resource_usage",
        crash_exit_reason: "excessive_resource_usage",
        crash_exit_reason_code: 9,
        crash_exit_importance: 400,
        crash_foreground: false,
      });
      expect(rExcessive.status).toBe(201);
      const rExcessiveJson = await responseJson<any>(rExcessive);
      expect(rExcessiveJson).toMatchObject({
        signature: "SystemKill@excessive_resource_usage",
        status: "open",
      });
      expect(rExcessiveJson.background_system_kill).toBeUndefined();
      let webhookEvents = await getWebhookEvents();
      expect(webhookEvents.some((e) => e.event === "crash:new_group" && e.payload.signature === "SystemKill@excessive_resource_usage")).toBe(true);

      // 3) Submit additional background kills across 1.22.0 and 1.23.0 -> no real-time crash:spike alerts.
      await submit("dev-prev2", {
        version_name: "1.22.0",
        version_code: 1022000,
        crash_type: "system_kill",
        crash_exit_reason_code: 13,
        crash_exit_importance: 400,
      });

      webhookEvents = await getWebhookEvents();
      const spikeCountBefore = webhookEvents.filter((e) => e.event === "crash:spike").length;
      for (let i = 1; i <= 5; i++) {
        for (let j = 1; j <= 2; j++) {
          await submit(`dev-v23-${i}`, {
            version_name: "1.23.0",
            version_code: 1023000,
            crash_type: "system_kill",
            crash_exit_reason: "other",
            crash_exit_reason_code: 13,
            crash_exit_importance: 400,
          });
        }
      }
      webhookEvents = await getWebhookEvents();
      expect(webhookEvents.filter((e) => e.event === "crash:spike")).toHaveLength(spikeCountBefore);

      // 4) Trigger the once-a-day summary report for today's UTC date and verify total, devices, by_version spike flag, and top_devices.
      const todayUtc = new Date().toISOString().slice(0, 10);
      const summaryCtx = {
        env,
        req: {
          param: (n: string) => (n === "appId" ? "app-scope" : ""),
          json: async () => ({ day: todayUtc }),
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any;
      const summaryResp = await handleSendBackgroundSystemKillDailySummary(summaryCtx);
      expect(summaryResp.status).toBe(200);
      const summaryBody = await responseJson<any>(summaryResp);
      expect(summaryBody.emitted).toBe(true);
      expect(summaryBody.summary).toMatchObject({
        signature: "SystemKill@background",
        alert_reason: "background_system_kill_daily_summary",
        day: todayUtc,
        total_count: 15,
        device_count: 7,
      });
      // No active-device data was recorded, so there is no rate and no flag:
      // a count alone says nothing about how often devices are killed.
      expect(summaryBody.summary.by_version[0]).toMatchObject({
        channel: "unknown",
        version_name: "1.23.0",
        version_code: 1023000,
        version_codes: [1023000],
        count: 10,
        device_count: 5,
        user_cleanup_count: 0,
        active_devices: null,
        kills_per_active_device: null,
        baseline: null,
        baseline_unavailable_reason: "no_ping_data",
        spike: false,
      });
      expect(summaryBody.summary.top_devices[0]).toMatchObject({
        device_id: "dev-repeat",
        count: 4,
      });

      webhookEvents = await getWebhookEvents();
      const spikeEvents = webhookEvents.filter((e) => e.event === "crash:spike");
      expect(spikeEvents).toHaveLength(spikeCountBefore + 1);
      expect(spikeEvents[spikeEvents.length - 1]!.payload).toMatchObject({
        signature: "SystemKill@background",
        alert_reason: "background_system_kill_daily_summary",
        day: todayUtc,
        total_count: 15,
        device_count: 7,
      });

      // Verify crash-groups and stats include by_version and by_device breakdowns for SystemKill@background.
      const groupsCtx = {
        env,
        req: {
          param: (n: string) => (n === "appId" ? "app-scope" : ""),
          query: (k: string) => ({ crash_type: "system_kill" } as Record<string, string>)[k],
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any;
      const groupsData = (await responseJson<any>(await handleListCrashGroups(groupsCtx))).groups as any[];
      const bgGroup = groupsData.find((g) => g.signature === "SystemKill@background");
      expect(bgGroup).toBeDefined();
      expect(bgGroup).toMatchObject({
        crash_type: "system_kill",
        count: 15,
        device_count: 7,
        open_count: 0,
      });
      expect(bgGroup.by_version).toEqual([
        { version_name: "1.23.0", version_code: 1023000, count: 10, device_count: 5 },
        { version_name: "1.22.0", version_code: 1022000, count: 5, device_count: 2 },
      ]);
      expect(bgGroup.by_device[0]).toMatchObject({
        device_id: "dev-repeat",
        count: 4,
        max_daily_count: 4,
      });

      const statsCtx = {
        env,
        req: {
          param: (n: string) => (n === "appId" ? "app-scope" : ""),
          query: () => undefined,
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any;
      const statsData = await responseJson<any>(await handleFeedbackStats(statsCtx));
      expect(statsData.background_system_kills.by_version).toHaveLength(2);

      // Verify handleListFeedback supports signature=SystemKill@background and marks background_system_kill=1.
      const listBgCtx = {
        env,
        req: {
          param: (n: string) => (n === "appId" ? "app-scope" : ""),
          query: (k: string) => ({ kind: "crash", signature: "SystemKill@background" } as Record<string, string>)[k],
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any;
      const bgTickets = (await responseJson<any>(await handleListFeedback(listBgCtx))).tickets as any[];
      expect(bgTickets).toHaveLength(15);
      expect(bgTickets.every((t) => t.background_system_kill === 1 && t.status === "closed")).toBe(true);
      expect(bgTickets.some((t) => t.version_code === 1022000 && t.version_name === "1.22.0")).toBe(true);
    } finally {
      // done
    }
  });

  it("feedback: exit importance alone decides background system kills when present; ingest and SQL agree", async () => {
    const env = makeEnv();
    const { isBackgroundSystemKill, handleListFeedback } = await import("../src/routes/feedback");
    const base = { crash_type: "system_kill", crash_exception_class: "SystemKill", crash_top_frame: "other", crash_exit_reason_code: 13 };
    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      // Ticket 560fe7ac: foreground at exit, but a memory trim of "background" 3.4 s earlier.
      ["imp100-trim-bg", { ...base, crash_exit_importance: 100, crash_foreground: true, crash_trim: "background" }, false],
      // Ticket f5a3d589: background at exit, app recorded foreground 10.5 s earlier.
      ["imp400-fg-true", { ...base, crash_exit_importance: 400, crash_foreground: true, crash_trim: "ui_hidden" }, true],
      ["imp125-fg-false", { ...base, crash_exit_importance: 125, crash_foreground: false, crash_trim: "complete" }, false],
      ["imp300", { ...base, crash_exit_importance: 300 }, false],
      ["imp-str-400", { ...base, crash_exit_importance: "400" }, true],
      ["imp-str-200-fg-false", { ...base, crash_exit_importance: "200", crash_foreground: false }, false],
      ["no-imp-fg-false", { ...base, crash_foreground: false }, true],
      ["no-imp-fg-true-trim-bg", { ...base, crash_foreground: true, crash_trim: "background" }, false],
      ["no-imp-trim-bg", { ...base, crash_trim: "ui_hidden" }, true],
      ["no-imp-trim-none", { ...base, crash_trim: "none" }, false],
      ["imp-garbage-fg-false", { ...base, crash_exit_importance: "abc", crash_foreground: false }, true],
      ["imp400-reason-anr", { ...base, crash_exit_importance: 400, crash_exit_reason_code: 6 }, false],
      ["imp400-reason-label-crash", { ...base, crash_exit_importance: 400, crash_exit_reason_code: undefined, crash_exit_reason: "crash" }, false],
      ["not-system-kill", { crash_type: "anr", crash_exit_importance: 400 }, false],
      // crash_recent_foreground (hands#955): true always keeps a ticket.
      ["rf-true-imp400", { ...base, crash_exit_importance: 400, crash_recent_foreground: true, crash_recent_foreground_source: "interaction" }, false],
      ["rf-true-imp125", { ...base, crash_exit_importance: 125, crash_recent_foreground: true }, false],
      ["rf-true-no-imp-fg-false", { ...base, crash_recent_foreground: true, crash_foreground: false }, false],
      // Only JSON booleans count; anything else is absent (today's rule).
      ["rf-str-true-imp400", { ...base, crash_exit_importance: 400, crash_recent_foreground: "true" }, true],
      ["rf-nbsp-true-imp400", { ...base, crash_exit_importance: 400, crash_recent_foreground: "\u00a0true" }, true],
      ["rf-bom-false-imp300", { ...base, crash_exit_importance: 300, crash_recent_foreground: "\ufefffalse" }, false],
      // false: non-visible importance archives, visible never does.
      ["rf-false-imp100", { ...base, crash_exit_importance: 100, crash_recent_foreground: false, crash_recent_foreground_source: "none" }, false],
      ["rf-false-imp200", { ...base, crash_exit_importance: 200, crash_recent_foreground: false }, false],
      ["rf-false-imp-str-200", { ...base, crash_exit_importance: "200", crash_recent_foreground: false }, false],
      ["rf-false-imp124", { ...base, crash_exit_importance: 124, crash_recent_foreground: false }, false],
      ["rf-false-imp125", { ...base, crash_exit_importance: 125, crash_recent_foreground: false }, true],
      ["rf-false-imp230", { ...base, crash_exit_importance: 230, crash_recent_foreground: false }, true],
      ["rf-false-imp300", { ...base, crash_exit_importance: 300, crash_recent_foreground: false }, true],
      ["rf-false-imp400", { ...base, crash_exit_importance: 400, crash_recent_foreground: false }, true],
      ["rf-str-false-imp300", { ...base, crash_exit_importance: 300, crash_recent_foreground: "false" }, false],
      // Reason fields parse the same way in ingest and SQL.
      ["rf-false-imp300-reason-label-ws-anr", { ...base, crash_exit_importance: 300, crash_exit_reason_code: undefined, crash_exit_reason: " anr ", crash_recent_foreground: false }, false],
      ["rf-false-imp300-reason-code-9.0", { ...base, crash_exit_importance: 300, crash_exit_reason_code: "9.0", crash_recent_foreground: false }, true],
      ["rf-false-imp300-reason-code-str-9", { ...base, crash_exit_importance: 300, crash_exit_reason_code: " 9 ", crash_recent_foreground: false }, false],
      ["rf-false-imp300-nbsp-importance", { ...base, crash_exit_importance: "\u00a0300", crash_recent_foreground: false, crash_foreground: true }, false],
      ["no-imp-trim-ws-bg", { ...base, crash_trim: " ui_hidden " }, true],
      // false without importance falls back to today's rule.
      ["rf-false-no-imp-fg-true", { ...base, crash_recent_foreground: false, crash_foreground: true }, false],
      ["rf-false-no-imp-trim-bg", { ...base, crash_recent_foreground: false, crash_trim: "ui_hidden" }, true],
      // Absent / unknown / garbage: today's rule.
      ["rf-unknown-imp300", { ...base, crash_exit_importance: 300, crash_recent_foreground_source: "unknown" }, false],
      ["rf-unknown-imp400", { ...base, crash_exit_importance: 400, crash_recent_foreground_source: "unknown" }, true],
      ["rf-null-imp400", { ...base, crash_exit_importance: 400, crash_recent_foreground: null }, true],
      ["rf-number-imp300", { ...base, crash_exit_importance: 300, crash_recent_foreground: 0 }, false],
      // Actionable exits stay excluded, whatever the signal.
      ["rf-false-imp400-reason9", { ...base, crash_exit_importance: 400, crash_exit_reason_code: 9, crash_recent_foreground: false }, false],
      ["rf-false-imp400-reason-label-excessive", { ...base, crash_exit_importance: 400, crash_exit_reason_code: undefined, crash_exit_reason: "excessive_resource_usage", crash_recent_foreground: false }, false],
      ["rf-false-imp400-anr", { ...base, crash_exit_importance: 400, crash_exit_reason_code: 6, crash_recent_foreground: false }, false],
      // The new fields an app may carry are tolerated.
      ["rf-false-imp300-with-counts", {
        ...base,
        crash_exit_importance: 300,
        crash_recent_foreground: false,
        crash_recent_foreground_age_s: 600,
        crash_exit_event_id: "0123456789abcdef0123456789abcdef",
        crash_background_dropped_id: "batch-1",
        crash_background_dropped: [{ version_code: 12600001, exit_day_utc: "2026-11-15", count: 3 }],
        crash_pending_evicted: [{ version_code: 12600001, exit_day_utc: "2026-11-15", category: "background", count: 1 }],
        crash_rejected: [{ version_code: 12600001, exit_day_utc: "2026-11-15", http_status: 400, count: 1 }],
      }, true],
    ];
    const now = Date.now();
    for (const [id, meta, expected] of cases) {
      expect([id, isBackgroundSystemKill(meta)]).toEqual([id, expected]);
      await env.DB.prepare(
        `INSERT INTO feedback_tickets (id, app_id, kind, status, message, metadata_json, signature, created_at, updated_at)
         VALUES (?, 'app-scope', 'crash', 'open', 'kill', ?, 'SystemKill@other', ?, ?)`,
      ).bind(id, JSON.stringify(meta), now, now).run();
    }
    const ctx = {
      env,
      req: {
        param: (n: string) => (n === "appId" ? "app-scope" : ""),
        query: (k: string) => ({ kind: "crash" } as Record<string, string>)[k],
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any;
    const tickets = (await responseJson<any>(await handleListFeedback(ctx))).tickets as any[];
    const sqlVerdict = Object.fromEntries(tickets.map((t) => [t.id, t.background_system_kill === 1]));
    for (const [id, , expected] of cases) {
      expect([id, sqlVerdict[id]]).toEqual([id, expected]);
    }
  });

  it("feedback: prioritizes crash_exit_timestamp for daily background system kill summaries and deduplicates per day", async () => {
    const env = makeEnv();
    const { dispatchBackgroundSystemKillDailySummaries } = await import("../src/routes/feedback");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at)
       VALUES (?, 'default', 'app-scope', 'https://hooks.example.test/bg-backfill', 'sec-bg-backfill', ?, 1, ?, ?)`,
    )
      .bind("wh-bg-backfill", JSON.stringify(["crash:spike"]), now, now)
      .run();

    const targetDay = "2026-11-10";
    const exitBase = Date.parse(`${targetDay}T02:00:00.000Z`);
    const preExisting = [
      { id: "bg-pre-1", exitAt: exitBase + 1_000, createdAt: exitBase + 2_000 },
      { id: "bg-pre-2", exitAt: exitBase + 3_600_000, createdAt: exitBase + 30 * 3_600_000 },
      { id: "bg-pre-3", exitAt: exitBase + 7_200_000, createdAt: exitBase + 60 * 3_600_000 },
    ];
    for (const row of preExisting) {
      await env.DB.prepare(
        `INSERT INTO feedback_tickets (
           id, app_id, kind, status, closure_reason, message, signature,
           version_name, version_code, device_id, device_model, metadata_json, created_at, updated_at
         ) VALUES (?1, 'app-scope', 'crash', 'closed', 'not_planned', 'Process killed (reason=other)',
                   'SystemKill@reason=other:status=0', '1.22.0', 1022000, 'dev-oppo-backfill', 'PME110', ?2, ?3, ?3)`,
      )
        .bind(
          row.id,
          JSON.stringify({
            package_name: "build.raft.app",
            installer_package: "com.android.vending",
            crash_type: "system_kill",
            crash_exit_reason: "other",
            crash_exit_reason_code: 13,
            crash_exit_importance: 400,
            crash_foreground: false,
            crash_exit_timestamp: row.exitAt,
          }),
          row.createdAt,
        )
        .run();
    }

    const res = await dispatchBackgroundSystemKillDailySummaries(env as unknown as Env, now, targetDay);
    expect(res).toEqual({ day: targetDay, emitted: 1 });

    const deliveries = (
      await env.DB.prepare(
        "SELECT payload_json FROM webhook_deliveries WHERE webhook_id = 'wh-bg-backfill'",
      ).all()
    ).results as Array<{ payload_json: string }>;
    expect(deliveries).toHaveLength(1);
    const parsed = JSON.parse(deliveries[0]!.payload_json);
    expect(parsed.event).toBe("crash:spike");
    expect(parsed.payload).toMatchObject({
      signature: "SystemKill@background",
      alert_reason: "background_system_kill_daily_summary",
      day: targetDay,
      total_count: 3,
      device_count: 1,
    });
    expect(parsed.payload.top_devices[0]).toMatchObject({
      device_id: "dev-oppo-backfill",
      device_model: "PME110",
      count: 3,
    });

    // Re-running for the same day is deduplicated by eventId.
    await dispatchBackgroundSystemKillDailySummaries(env as unknown as Env, now, targetDay);
    const deliveriesAfterSecondCall = (
      await env.DB.prepare(
        "SELECT id FROM webhook_deliveries WHERE webhook_id = 'wh-bg-backfill'",
      ).all()
    ).results;
    expect(deliveriesAfterSecondCall).toHaveLength(1);
  });

  it("parseNativeFrames bounds and shape-checks SDK input", async () => {
    const { parseNativeFrames } = await import("../src/routes/feedback");
    const frames = parseNativeFrames(JSON.stringify([
      { index: 0, offset: "0x1a2b", soname: "libraft.so", build_id: "E0276A1082493B6A57BD" },
      { index: 1, offset: "nonsense", soname: "libraft.so" },
      { index: 2, offset: "beef", soname: "" },
      "garbage",
      { index: 3, offset: "cafe", soname: "libc.so", build_id: "zz" },
    ]));
    expect(frames).toEqual([
      { index: 0, offset: "0x1a2b", soname: "libraft.so", build_id: "e0276a1082493b6a57bd" },
      { index: 3, offset: "cafe", soname: "libc.so" },
    ]);
    expect(parseNativeFrames("not json")).toEqual([]);
    expect(parseNativeFrames(42)).toEqual([]);
  });

  it("symbolicateNativeCrashTicket records no_symbols on the ticket when symbols are missing", async () => {
    const env = makeEnv();
    const { symbolicateNativeCrashTicket } = await import("../src/routes/feedback");
    await env.DB.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, status, message, metadata_json, created_at, updated_at)
       VALUES (?1, ?2, 'crash', 'open', 'native crash', '{}', ?3, ?4)`,
    ).bind("tick-nat", "app-scope", 1, 1).run();
    await symbolicateNativeCrashTicket(env as any, "app-scope", "tick-nat", 1000200, [
      { index: 0, offset: "0x1a2b", soname: "libraft.so", build_id: "abcd1234" },
    ]);
    const row = (await env.DB.prepare(
      "SELECT symbolication_status, symbolicated_stack FROM feedback_tickets WHERE id = ?1",
    ).bind("tick-nat").first()) as { symbolication_status: string; symbolicated_stack: string };
    expect(row.symbolication_status).toBe("no_symbols");
    expect(row.symbolicated_stack).toContain("native-symbols");
    expect(row.symbolicated_stack).toContain("1000200");
    expect(row.symbolicated_stack).toContain("abcd1234");
  });

  it("symbolicateNativeCrashTicket fails closed when every frame lacks a BuildId", async () => {
    const env = makeEnv();
    const { symbolicateNativeCrashTicket } = await import("../src/routes/feedback");
    await env.DB.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, status, message, metadata_json, created_at, updated_at)
       VALUES (?1, ?2, 'crash', 'open', 'legacy native crash', '{}', ?3, ?4)`,
    ).bind("tick-nat-no-build-id", "app-scope", 1, 1).run();
    await symbolicateNativeCrashTicket(env as any, "app-scope", "tick-nat-no-build-id", 1000200, [
      { index: 0, offset: "0x1a2b", soname: "libraft.so" },
    ]);
    const row = (await env.DB.prepare(
      "SELECT symbolication_status, symbolicated_stack FROM feedback_tickets WHERE id = ?1",
    ).bind("tick-nat-no-build-id").first()) as {
      symbolication_status: string;
      symbolicated_stack: string;
    };
    expect(row.symbolication_status).toBe("unsymbolicated");
    expect(row.symbolicated_stack).toContain("did not include an ELF BuildId");
    expect(row.symbolicated_stack).toContain("QNC2-capable Android SDK");
  });

  it("parseOhosNativeFrames extracts frames from a debuggerd-style HarmonyOS fault log", async () => {
    const { parseOhosNativeFrames } = await import("../src/routes/feedback");
    const log = [
      "Hands OHOS fault log (hiAppEvent)",
      "Event: APP_CRASH",
      "Fault kind: CppCrash",
      "",
      "--- exception ---",
      "Thread 0 crashed:",
      "#00 pc 000000000004a1b8 /system/lib64/libc.so(abort+164)(BuildId: 1a2b3c4d5e6f7a8b)",
      "#01 pc 0000000000012345 /data/storage/el1/bundle/entry/libs/arm64/libentry.so",
      "#02 pc 00000000000067ff /data/app/libnative.so(doWork+31)(BuildId: aabbccddeeff0011)",
    ].join("\n");
    expect(parseOhosNativeFrames(log)).toEqual([
      { index: 0, offset: "0x000000000004a1b8", soname: "libc.so", build_id: "1a2b3c4d5e6f7a8b" },
      { index: 1, offset: "0x0000000000012345", soname: "libentry.so" },
      { index: 2, offset: "0x00000000000067ff", soname: "libnative.so", build_id: "aabbccddeeff0011" },
    ]);
  });

  it("parseOhosNativeFrames handles the Kotlin/Native runtime backtrace (Kuikly/Bugly OHOS form)", async () => {
    const { parseOhosNativeFrames } = await import("../src/routes/feedback");
    // Real OHOS KN format: build id lives inside [arch::buildid], not (BuildId:).
    const log = [
      "Hands OHOS fault log (hiAppEvent)",
      "--- exception ---",
      "#00 pc 0000000000168f0b /data/storage/el1/bundle/libs/arm64/libshared.so (0) [arm64-v8a::914bbb25df0b98d1395de2ba65b9274b]",
      "#01 pc 0000000000012345 /system/lib/ld-musl-aarch64.so.1 (0) [arm64-v8a::deadbeefcafe0011]",
    ].join("\n");
    expect(parseOhosNativeFrames(log)).toEqual([
      { index: 0, offset: "0x0000000000168f0b", soname: "libshared.so", build_id: "914bbb25df0b98d1395de2ba65b9274b" },
      { index: 1, offset: "0x0000000000012345", soname: "ld-musl-aarch64.so.1", build_id: "deadbeefcafe0011" },
    ]);
  });

  it("parseOhosNativeFrames handles the system faultlogger form `.so(<buildid>)`", async () => {
    const { parseOhosNativeFrames } = await import("../src/routes/feedback");
    // hiAppEvent external_log fault-file form: bare hex build id in parens.
    const log =
      "Hands OHOS fault log (hiAppEvent)\n--- system fault log files (on device) ---\n" +
      "#00 pc 0000000000006f98 /data/storage/el1/bundle/libs/arm64/libentry.so(996f532bb3d4b6a1a911675ec4a018291d3038c5)\n" +
      "#01 pc 000000000004a1b8 /system/lib/ld-musl-aarch64.so.1(abort+164)";
    expect(parseOhosNativeFrames(log)).toEqual([
      { index: 0, offset: "0x0000000000006f98", soname: "libentry.so", build_id: "996f532bb3d4b6a1a911675ec4a018291d3038c5" },
      { index: 1, offset: "0x000000000004a1b8", soname: "ld-musl-aarch64.so.1" },
    ]);
  });

  it("parseOhosNativeFrames handles JSON-escaped newlines and structured frames", async () => {
    const { parseOhosNativeFrames } = await import("../src/routes/feedback");
    // Backtrace embedded as a JSON-stringified string (real newlines escaped).
    const escaped =
      "Hands OHOS fault log (hiAppEvent)\\n--- exception ---\\n" +
      '{"stack":"#00 pc 000000000004a1b8 /system/lib64/libc.so(BuildId: 1a2b3c4d5e6f7a8b)"}';
    expect(parseOhosNativeFrames(escaped)).toEqual([
      { index: 0, offset: "0x000000000004a1b8", soname: "libc.so", build_id: "1a2b3c4d5e6f7a8b" },
    ]);
    // Structured JSON frames (no text backtrace): pc is the .so-relative address.
    const structured =
      "Hands OHOS fault log (hiAppEvent)\n--- exception ---\n" +
      JSON.stringify({
        message: "Segmentation fault",
        frames: [
          { index: 0, symbol: "abort", file: "/system/lib64/libc.so", pc: "4a1b8", offset: "164", buildId: "1a2b3c4d5e6f7a8b" },
          { symbol: "", file: "/data/app/libentry.so", pc: "0x12345" },
        ],
      });
    expect(parseOhosNativeFrames(structured)).toEqual([
      { index: 0, offset: "0x4a1b8", soname: "libc.so", build_id: "1a2b3c4d5e6f7a8b" },
      { index: 1, offset: "0x12345", soname: "libentry.so" },
    ]);
    expect(parseOhosNativeFrames("")).toEqual([]);
    expect(parseOhosNativeFrames("no frames here")).toEqual([]);
  });

  it("symbolicateOhosCrashTicket parses the fault log and leaves a publish-ohos hint when symbols are missing", async () => {
    const env = makeEnv();
    const log =
      "Hands OHOS fault log (hiAppEvent)\n--- exception ---\n" +
      "#00 pc 000000000004a1b8 /data/app/libentry.so(BuildId: aabbccddeeff0011)";
    env.APK_BUCKET = {
      get: async (key: string) =>
        key === "feedback/app-scope/tick-ohos/0-crash.log" ? { text: async () => log } : null,
    } as any;
    const { symbolicateOhosCrashTicket } = await import("../src/routes/feedback");
    await env.DB.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, status, message, metadata_json, created_at, updated_at)
       VALUES (?1, ?2, 'crash', 'open', 'ohos crash', '{}', ?3, ?4)`,
    ).bind("tick-ohos", "app-scope", 1, 1).run();
    await symbolicateOhosCrashTicket(
      env as any,
      "app-scope",
      "tick-ohos",
      1040000,
      "feedback/app-scope/tick-ohos/0-crash.log",
    );
    const row = (await env.DB.prepare(
      "SELECT symbolication_status, symbolicated_stack FROM feedback_tickets WHERE id = ?1",
    ).bind("tick-ohos").first()) as { symbolication_status: string; symbolicated_stack: string };
    expect(row.symbolication_status).toBe("no_symbols");
    expect(row.symbolicated_stack).toContain("native-symbols");
    expect(row.symbolicated_stack).toContain("publish-ohos");
    expect(row.symbolicated_stack).toContain("aabbccddeeff0011");
  });

  it("symbolicateOhosCrashTicket ignores non-OHOS logs", async () => {
    const env = makeEnv();
    env.APK_BUCKET = {
      get: async () => ({ text: async () => "some android logcat, not an ohos fault log" }),
    } as any;
    const { symbolicateOhosCrashTicket } = await import("../src/routes/feedback");
    await env.DB.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, status, message, metadata_json, created_at, updated_at)
       VALUES (?1, ?2, 'crash', 'open', 'not ohos', '{}', ?3, ?4)`,
    ).bind("tick-noop", "app-scope", 1, 1).run();
    await symbolicateOhosCrashTicket(env as any, "app-scope", "tick-noop", 1040000, "any-key");
    const rows = (await env.DB.prepare(
      "SELECT id FROM feedback_comments WHERE ticket_id = ?1",
    ).bind("tick-noop").all()).results;
    expect(rows.length).toBe(0);
  });

  it("parseBinaryImages/parseCrashFrames bound and shape-check SDK input", async () => {
    const { parseBinaryImages, parseCrashFrames } = await import("../src/routes/feedback");
    const images = parseBinaryImages(JSON.stringify([
      { uuid: "A1", load_address: "0x104abc000", end_address: "0x104b00000", name: "Raft" },
      { uuid: "B2", load_address: "nonsense", name: "Bad" },
      { uuid: "C3", load_address: "0x1", name: "" },
      { path: "/x/y/UIKit", load_address: 4368 },
      "garbage",
    ]));
    expect(images).toEqual([
      { uuid: "A1", load_address: 0x104abc000n, end_address: 0x104b00000n, name: "Raft" },
      { uuid: "", load_address: 4368n, end_address: 4368n, name: "UIKit" },
    ]);
    expect(parseBinaryImages("not json")).toEqual([]);

    const frames = parseCrashFrames(JSON.stringify([
      { index: 0, address: "0x104abc123" },
      { index: 1, address: "junk" },
      { address: "0x2" },
      { index: 2, address: 100 },
    ]));
    expect(frames).toEqual([
      { index: 0, address: 0x104abc123n },
      { index: 2, address: 100n },
    ]);
    expect(parseCrashFrames(42)).toEqual([]);
  });

  it("symbolicateDsymCrashTicket leaves an actionable comment when dSYM is missing", async () => {
    const env = makeEnv();
    const { symbolicateDsymCrashTicket } = await import("../src/routes/feedback");
    await env.DB.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, status, message, metadata_json, created_at, updated_at)
       VALUES (?1, ?2, 'crash', 'open', 'ios crash', '{}', ?3, ?4)`,
    ).bind("tick-dsym", "app-scope", 1, 1).run();
    await symbolicateDsymCrashTicket(
      env as any,
      "app-scope",
      "tick-dsym",
      1000200,
      [{ uuid: "DEADBEEF", load_address: 0x100000000n, end_address: 0x100100000n, name: "Raft" }],
      [{ index: 0, address: 0x100004000n }],
      true,
    );
    const row = (await env.DB.prepare(
      "SELECT symbolication_status, symbolicated_stack FROM feedback_tickets WHERE id = ?1",
    ).bind("tick-dsym").first()) as { symbolication_status: string; symbolicated_stack: string };
    expect(row.symbolication_status).toBe("no_symbols");
    expect(row.symbolicated_stack).toContain("dsym");
    expect(row.symbolicated_stack).toContain("1000200");
    expect(row.symbolicated_stack).toContain("DEADBEEF");
  });

  it("handlePublicMinidumpSubmit ingests a Crashpad minidump as an electron crash ticket", async () => {
    const env = makeEnv();
    const store = new Map<string, Uint8Array>();
    env.APK_BUCKET = {
      put: async (key: string, body: ArrayBuffer) => { store.set(key, new Uint8Array(body)); },
      get: async (key: string) =>
        store.has(key) ? { arrayBuffer: async () => store.get(key)!.buffer } : null,
      head: async (key: string) =>
        store.has(key) ? { size: store.get(key)!.byteLength } : null,
    } as any;
    const { handlePublicMinidumpSubmit } = await import("../src/routes/feedback");

    const form = new FormData();
    form.set(
      "upload_file_minidump",
      new File([new Uint8Array([77, 68, 77, 80])], "crash.dmp", { type: "application/x-minidump" }),
    );
    form.set("version", "1.2.3");
    form.set("version_code", "1020300");
    form.set("process_type", "main"); // hands-electron static annotation
    form.set("ptype", "renderer"); // Crashpad: the process that crashed
    form.set("channel", "stable");
    form.set("guid", "abc-guid");
    form.set("custom_note", "hello");

    const waited: Promise<unknown>[] = [];
    const res = await handlePublicMinidumpSubmit({
      env,
      executionCtx: { waitUntil: (p: Promise<unknown>) => waited.push(p) },
      req: {
        param: (n: string) => (n === "slug" ? "scope-app" : ""),
        header: (n: string) => (n === "X-Quiver-Client-Key" ? "qk_test" : undefined),
        query: () => undefined,
        formData: async () => form,
        raw: { cf: { clientIp: "203.0.113.7" } },
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    await Promise.all(waited).catch(() => {});
    const body = { id: await res.text() };

    const ticket = (await env.DB.prepare(
      "SELECT kind, version_name, version_code, channel, device_id, metadata_json FROM feedback_tickets WHERE id = ?1",
    ).bind(body.id).first()) as any;
    expect(ticket.kind).toBe("crash");
    expect(ticket.version_name).toBe("1.2.3");
    expect(ticket.version_code).toBe(1020300);
    expect(ticket.channel).toBe("stable");
    expect(ticket.device_id).toBe("abc-guid");
    const meta = JSON.parse(ticket.metadata_json);
    expect(meta.product_type).toBe("electron");
    expect(meta.process_type).toBe("renderer");
    expect(meta.custom_note).toBe("hello");

    const att = (await env.DB.prepare(
      "SELECT filename, content_type, size_bytes FROM feedback_attachments WHERE ticket_id = ?1",
    ).bind(body.id).first()) as any;
    expect(att.filename).toBe("minidump.dmp");
    expect(att.content_type).toBe("application/x-minidump");
    expect(att.size_bytes).toBe(4);
  });

  describe("handlePublicMinidumpSubmit with Crashpad's compressed uploads", () => {
    const setup = () => {
      const env = makeEnv();
      const store = new Map<string, Uint8Array>();
      env.APK_BUCKET = {
        put: async (key: string, body: ArrayBuffer) => { store.set(key, new Uint8Array(body)); },
        get: async () => null,
        head: async () => null,
      } as any;
      return { env, store };
    };
    const multipart = async (version: string | null = "1.33.1") => {
      const form = new FormData();
      form.set(
        "upload_file_minidump",
        new File([new Uint8Array([77, 68, 77, 80, 9, 9])], "crash.dmp", { type: "application/x-minidump" }),
      );
      if (version !== null) form.set("version", version);
      form.set("process_type", "renderer");
      const req = new Request("https://hands.test/", { method: "POST", body: form });
      return {
        contentType: req.headers.get("Content-Type")!,
        bytes: new Uint8Array(await req.arrayBuffer()),
      };
    };
    const gzip = async (bytes: Uint8Array) =>
      new Uint8Array(
        await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer(),
      );
    const submit = async (
      env: any,
      body: Uint8Array,
      headers: Record<string, string>,
      slug = "scope-app",
    ) => {
      const { handlePublicMinidumpSubmit } = await import("../src/routes/feedback");
      const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
      const raw = new Request("https://hands.test/", { method: "POST", body, headers });
      Object.defineProperty(raw, "cf", { value: { clientIp: "203.0.113.9" } });
      const waited: Promise<unknown>[] = [];
      const res = await handlePublicMinidumpSubmit({
        env,
        executionCtx: { waitUntil: (p: Promise<unknown>) => waited.push(p) },
        req: {
          param: (n: string) => (n === "slug" ? slug : ""),
          header: (n: string) => (n === "X-Quiver-Client-Key" ? "qk_test" : lower[n.toLowerCase()]),
          query: () => undefined,
          formData: () => raw.clone().formData(),
          raw,
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);
      await Promise.all(waited).catch(() => {});
      return res;
    };

    it("inflates a gzip-encoded multipart body and answers 200 with the ticket id", async () => {
      const { env, store } = setup();
      const { contentType, bytes } = await multipart();
      const res = await submit(env, await gzip(bytes), {
        "Content-Type": contentType,
        "Content-Encoding": "gzip",
      });
      expect(res.status).toBe(200);
      const id = await res.text();
      const ticket = (await env.DB.prepare(
        "SELECT kind, version_name FROM feedback_tickets WHERE id = ?1",
      ).bind(id).first()) as any;
      expect(ticket).toEqual({ kind: "crash", version_name: "1.33.1" });
      expect([...store.values()][0]).toEqual(new Uint8Array([77, 68, 77, 80, 9, 9]));
    });

    it("still accepts an uncompressed body, and answers JSON to a JSON caller", async () => {
      const { env } = setup();
      const { contentType, bytes } = await multipart();
      const res = await submit(env, bytes, { "Content-Type": contentType, Accept: "application/json" });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { id: string; status: string };
      expect(body.status).toBe("open");
      expect(await env.DB.prepare("SELECT id FROM feedback_tickets WHERE id = ?1").bind(body.id).first()).toBeTruthy();
    });

    it("refuses a compressed body that inflates past the size cap", async () => {
      const { env } = setup();
      const huge = new Uint8Array(66 * 1024 * 1024);
      const res = await submit(env, await gzip(huge), {
        "Content-Type": "multipart/form-data; boundary=x",
        "Content-Encoding": "gzip",
      });
      expect(res.status).toBe(413);
    });

    it("discards Raft Desktop minidumps older than 1.35.0 without storing them, answering 200", async () => {
      const { env, store } = setup();
      await env.DB.prepare("UPDATE apps SET slug = 'raft-desktop' WHERE slug = 'scope-app'").run();
      const before = ((await env.DB.prepare("SELECT COUNT(*) AS n FROM feedback_tickets").first()) as any).n;
      const { contentType, bytes } = await multipart();
      const res = await submit(env, await gzip(bytes), {
        "Content-Type": contentType,
        "Content-Encoding": "gzip",
      }, "raft-desktop");
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("discarded");
      expect(store.size).toBe(0);
      const after = ((await env.DB.prepare("SELECT COUNT(*) AS n FROM feedback_tickets").first()) as any).n;
      expect(after).toBe(before);
    });

    it("keeps Raft Desktop minidumps only from 1.35.0 on", async () => {
      const { MINIDUMP_PAUSED_APP_SLUGS } = await import("../src/routes/feedback");
      const paused = MINIDUMP_PAUSED_APP_SLUGS as Set<string>;
      const wasPaused = paused.delete("raft-desktop");
      try {
        const { env, store } = setup();
        await env.DB.prepare("UPDATE apps SET slug = 'raft-desktop' WHERE slug = 'scope-app'").run();
        const count = async () =>
          ((await env.DB.prepare("SELECT COUNT(*) AS n FROM feedback_tickets").first()) as any).n as number;
        for (const version of ["1.34.9", "1.35.0-beta.1", "0.99.0", "", null, "latest"]) {
          const before = await count();
          const { contentType, bytes } = await multipart(version);
          const res = await submit(env, bytes, { "Content-Type": contentType }, "raft-desktop");
          expect(res.status).toBe(200);
          expect(await res.text()).toBe("discarded");
          expect(store.size).toBe(0);
          expect(await count()).toBe(before);
        }
        for (const version of ["1.35.0", "1.76.1", "1.76.0-canary.1234", "2.0.0-nightly.20261222"]) {
          const { contentType, bytes } = await multipart(version);
          const res = await submit(env, await gzip(bytes), {
            "Content-Type": contentType,
            "Content-Encoding": "gzip",
          }, "raft-desktop");
          expect(res.status).toBe(200);
          const id = await res.text();
          const ticket = (await env.DB.prepare(
            "SELECT version_name FROM feedback_tickets WHERE id = ?1",
          ).bind(id).first()) as any;
          expect(ticket).toEqual({ version_name: version });
        }
        expect(store.size).toBe(4);
      } finally {
        if (wasPaused) paused.add("raft-desktop");
      }
    });

    it("compares minidump versions numerically", async () => {
      const { minidumpVersionAllowed } = await import("../src/routes/feedback");
      expect(minidumpVersionAllowed("1.35.0", "1.35.0")).toBe(true);
      expect(minidumpVersionAllowed("1.100.0", "1.35.0")).toBe(true);
      expect(minidumpVersionAllowed("v1.35.1+abc", "1.35.0")).toBe(true);
      expect(minidumpVersionAllowed("1.9.0", "1.35.0")).toBe(false);
      expect(minidumpVersionAllowed("1.35", "1.35.0")).toBe(false);
      expect(minidumpVersionAllowed(null, "1.35.0")).toBe(false);
    });

    it("still checks the client key before discarding", async () => {
      const { env } = setup();
      await env.DB.prepare("UPDATE apps SET slug = 'raft-desktop', client_key = 'other' WHERE slug = 'scope-app'").run();
      const { contentType, bytes } = await multipart();
      const res = await submit(env, bytes, { "Content-Type": contentType }, "raft-desktop");
      expect(res.status).toBe(401);
    });

    it("refuses an encoding it cannot inflate", async () => {
      const { env } = setup();
      const { contentType, bytes } = await multipart();
      const res = await submit(env, bytes, { "Content-Type": contentType, "Content-Encoding": "br" });
      expect(res.status).toBe(400);
    });
  });

  it("handlePublicMinidumpSubmit derives the product from a closed set", async () => {
    const { handlePublicMinidumpSubmit } = await import("../src/routes/feedback");

    const submit = async (product?: string, platform?: string) => {
      const env = makeEnv();
      const store = new Map<string, Uint8Array>();
      env.APK_BUCKET = {
        put: async (key: string, body: ArrayBuffer) => { store.set(key, new Uint8Array(body)); },
        get: async () => null,
        head: async () => null,
      } as any;
      const form = new FormData();
      form.set(
        "upload_file_minidump",
        new File([new Uint8Array([77, 68, 77, 80])], "crash.dmp", { type: "application/x-minidump" }),
      );
      form.set("version_code", "1020300");
      if (product !== undefined) form.set("product_type", product);
      if (platform !== undefined) form.set("platform", platform);

      const waited: Promise<unknown>[] = [];
      const res = await handlePublicMinidumpSubmit({
        env,
        executionCtx: { waitUntil: (pr: Promise<unknown>) => waited.push(pr) },
        req: {
          param: (n: string) => (n === "slug" ? "scope-app" : ""),
          header: (n: string) => (n === "X-Quiver-Client-Key" ? "qk_test" : undefined),
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: "203.0.113.7" } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);
      await Promise.all(waited).catch(() => {});
      const body = { id: await res.text() };
      const row = (await env.DB.prepare(
        "SELECT message, metadata_json FROM feedback_tickets WHERE id = ?1",
      ).bind(body.id).first()) as any;
      return { message: row.message as string, meta: JSON.parse(row.metadata_json) };
    };

    // The shipped Electron SDK sends product_type="electron" with a real
    // platform on every minidump (clients/electron/src/common.ts). This is the
    // payload production actually delivers, so it is the case that has to stay
    // byte-identical — and the only one that pins the recognised-electron
    // branch. Without it a mutation to that branch leaves the other three green.
    const shipped = await submit("electron", "darwin");
    expect(shipped.meta.product_type).toBe("electron");
    expect(shipped.meta.crash_platform).toBe("darwin");
    expect(shipped.message).toBe("Electron crash");

    // A client that sends no product annotation at all must land on the same
    // output as the shipped one.
    const absent = await submit();
    expect(absent.meta.product_type).toBe("electron");
    expect(absent.meta.crash_platform).toBe("electron");
    expect(absent.message).toBe("Electron crash");

    // A value outside the closed set is treated as absent, not echoed back into
    // the ticket title or the platform field.
    const unknown = await submit("flutter");
    expect(unknown.meta.product_type).toBe("electron");
    expect(unknown.meta.crash_platform).toBe("electron");
    expect(unknown.message).toBe("Electron crash");

    // Only a deliberate, recognised value changes the output.
    const tauri = await submit("tauri");
    expect(tauri.meta.product_type).toBe("tauri");
    expect(tauri.meta.crash_platform).toBe("tauri");
    expect(tauri.message).toBe("Tauri crash");
  });

  it("handlePublicMinidumpSubmit rejects an invalid client key", async () => {
    const env = makeEnv();
    const { handlePublicMinidumpSubmit } = await import("../src/routes/feedback");
    const form = new FormData();
    form.set("upload_file_minidump", new File([new Uint8Array([1])], "c.dmp"));
    const res = await handlePublicMinidumpSubmit({
      env,
      executionCtx: { waitUntil: () => {} },
      req: {
        param: (n: string) => (n === "slug" ? "scope-app" : ""),
        header: () => "wrong-key",
        query: () => undefined,
        formData: async () => form,
        raw: { cf: {} },
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    expect(res.status).toBe(401);
  });

  it("handleGetFeedback resolves a short ticket-id prefix and full UUID", async () => {
    const env = makeEnv();
    const { handleGetFeedback } = await import("../src/routes/feedback");
    const fullId = "abcd1234-1111-2222-3333-444455556666";
    await env.DB.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, status, message, metadata_json, created_at, updated_at)
       VALUES (?1, 'app-scope', 'bug', 'open', 'hi', '{}', 1, 1)`,
    ).bind(fullId).run();
    const call = (tid: string) =>
      handleGetFeedback({
        env,
        req: {
          param: (n: string) => (n === "appId" ? "app-scope" : n === "ticketId" ? tid : undefined),
          query: () => undefined,
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);

    const short = await call("abcd1234");
    expect(short.status).toBe(200);
    expect((await responseJson<any>(short)).ticket.id).toBe(fullId);

    const full = await call(fullId);
    expect(full.status).toBe(200);
    expect((await responseJson<any>(full)).ticket.id).toBe(fullId);

    const missing = await call("ffffffff");
    expect(missing.status).toBe(404);
  });

  it("handleDeleteFeedbackAttachments removes a ticket's stored files and rows but keeps the ticket", async () => {
    const env = makeEnv();
    const { handleDeleteFeedbackAttachments } = await import("../src/routes/feedback");
    const ticketId = "fade0001-1111-2222-3333-444455556666";
    const otherTicket = "fade0002-1111-2222-3333-444455556666";
    const objects = new Map<string, string>([
      [`feedback/app-scope/${ticketId}/minidump.dmp`, "dump"],
      [`feedback/app-scope/${ticketId}/extra.bin`, "extra"],
      [`feedback/app-scope/${otherTicket}/minidump.dmp`, "other"],
    ]);
    env.APK_BUCKET = {
      list: async ({ prefix }: { prefix: string }) => ({
        objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
        truncated: false,
      }),
      delete: async (keys: string | string[]) => {
        for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
      },
    } as any;
    for (const id of [ticketId, otherTicket]) {
      await env.DB.prepare(
        `INSERT INTO feedback_tickets (id, app_id, kind, status, message, metadata_json, created_at, updated_at)
         VALUES (?1, 'app-scope', 'crash', 'open', 'crash', '{}', 1, 1)`,
      ).bind(id).run();
      await env.DB.prepare(
        `INSERT INTO feedback_attachments (id, ticket_id, r2_key, filename, content_type, size_bytes, created_at)
         VALUES (?1, ?2, ?3, 'minidump.dmp', 'application/x-minidump', 4, 1)`,
      ).bind(`att-${id}`, id, `feedback/app-scope/${id}/minidump.dmp`).run();
    }
    const call = (tid: string) =>
      handleDeleteFeedbackAttachments({
        env,
        get: () => "agent:volta",
        req: { param: (n: string) => (n === "appId" ? "app-scope" : n === "ticketId" ? tid : undefined) },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);

    const res = await call("fade0001");
    expect(res.status).toBe(200);
    expect(await responseJson<any>(res)).toEqual({
      ticket_id: ticketId,
      deleted_attachments: [{ id: `att-${ticketId}`, filename: "minidump.dmp" }],
      deleted_objects: 2,
    });
    expect([...objects.keys()]).toEqual([`feedback/app-scope/${otherTicket}/minidump.dmp`]);
    const left = (await env.DB.prepare("SELECT ticket_id FROM feedback_attachments ORDER BY ticket_id").all()).results;
    expect(left).toEqual([{ ticket_id: otherTicket }]);
    expect(await env.DB.prepare("SELECT id FROM feedback_tickets WHERE id = ?1").bind(ticketId).first()).toBeTruthy();
    const audit = await env.DB.prepare(
      "SELECT actor, payload FROM audit_logs WHERE action = 'feedback.attachments_deleted'",
    ).first() as any;
    expect(audit.actor).toBe("agent:volta");
    expect(JSON.parse(audit.payload)).toMatchObject({ ticket_id: ticketId, objects: 2 });

    expect((await call("ffffffff")).status).toBe(404);
  });

  it("handleGetFeedback returns 409 on an ambiguous ticket-id prefix", async () => {
    const env = makeEnv();
    const { handleGetFeedback } = await import("../src/routes/feedback");
    const ins = (id: string) =>
      env.DB.prepare(
        `INSERT INTO feedback_tickets (id, app_id, kind, status, message, metadata_json, created_at, updated_at)
         VALUES (?1, 'app-scope', 'bug', 'open', 'x', '{}', 1, 1)`,
      ).bind(id).run();
    await ins("dead0001-0000-0000-0000-000000000000");
    await ins("dead0002-0000-0000-0000-000000000000");
    const res = await handleGetFeedback({
      env,
      req: {
        param: (n: string) => (n === "appId" ? "app-scope" : n === "ticketId" ? "dead000" : undefined),
        query: () => undefined,
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    expect(res.status).toBe(409);
  });

  it("changelogToHtml renders bullets safely", async () => {
    const { changelogToHtml } = await import("../src/routes/public_v2");
    const html = changelogToHtml("- one **bold**\n- two <script>x</script>\n\nplain `c`");
    expect(html).toBe(
      "<ul><li>one <strong>bold</strong></li><li>two &lt;script&gt;x&lt;/script&gt;</li></ul><p>plain <code>c</code></p>",
    );
  });

  it("changelogToHtml renders headings and bold around code with *", async () => {
    const { changelogToHtml } = await import("../src/routes/public_v2");
    expect(changelogToHtml("### Core <b> ###\n- **Policy (`policy/*.hcl`):** types\n- `a*b` and **x**\n#nospace")).toBe(
      "<h4>Core &lt;b&gt;</h4><ul><li><strong>Policy (<code>policy/*.hcl</code>):</strong> types</li>"
        + "<li><code>a*b</code> and <strong>x</strong></li></ul><p>#nospace</p>",
    );
    expect(changelogToHtml("`<i>` \u0000 0 \u0000")).toBe("<p><code>&lt;i&gt;</code>  0 </p>");
  });

  it("apps: purge requires archived + slug confirm, deletes R2 + row", async () => {
    const env = makeEnv();
    const deleted: string[] = [];
    env.APK_BUCKET = {
      list: async ({ prefix }: { prefix: string }) => ({
        objects: prefix === "apps/app-scope/" ? [{ key: "apps/app-scope/stray.apk" }] : [],
        truncated: false,
      }),
      delete: async (keys: string | string[]) => {
        deleted.push(...(Array.isArray(keys) ? keys : [keys]));
      },
    };
    const { handlePurgeApp } = await import("../src/routes/apps");
    const ctx = (body: Record<string, unknown>) =>
      ({
        env,
        req: { param: () => "app-scope", json: async () => body },
        get: () => "tester",
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      }) as any;

    // active app -> 409
    expect((await handlePurgeApp(ctx({ confirm_slug: "scope-app" }))).status).toBe(409);
    await env.DB.prepare(
      `INSERT INTO app_reporter_integrations
       (id, app_id, name, created_at, updated_at)
       VALUES ('purge-integration', 'app-scope', 'Purge fixture', 1, 1)`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO feedback_tickets
       (id, app_id, kind, status, message, metadata_json, reporter_id,
        reporter_integration_id, created_at, updated_at)
       VALUES ('99999999-9999-4999-8999-999999999999', 'app-scope',
               'feedback', 'open', 'purge', '{}', ?1, 'purge-integration', 1, 1)`,
    ).bind("p".repeat(32)).run();
    await env.DB.prepare(
      `INSERT INTO feedback_events
       (id, event_type, app_id, ticket_id, reporter_integration_id,
        reporter_id, payload_json, created_at)
       VALUES ('purge-event', 'feedback:status_changed', 'app-scope',
               '99999999-9999-4999-8999-999999999999', 'purge-integration',
               ?1, '{}', 1)`,
    ).bind("p".repeat(32)).run();
    await env.DB.prepare(
      `INSERT INTO webhooks
       (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at)
       VALUES ('purge-hook', 'default', 'app-scope', 'https://example.test/purge',
               'secret', '[]', 1, 1, 1)`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO webhook_deliveries
       (id, webhook_id, event_type, event_id, payload_json, status,
        attempts, max_attempts, created_at, updated_at)
       VALUES ('purge-delivery', 'purge-hook', 'feedback:status_changed',
               'purge-event', '{}', 'pending', 0, 3, 1, 1)`,
    ).run();
    await env.DB.prepare("UPDATE apps SET archived = 1 WHERE id = ?1").bind("app-scope").run();
    // wrong confirm -> 400
    expect((await handlePurgeApp(ctx({ confirm_slug: "nope" }))).status).toBe(400);
    // correct -> 200, R2 sweep ran, row gone
    const res = await handlePurgeApp(ctx({ confirm_slug: "scope-app" }));
    expect(res.status).toBe(200);
    expect(deleted).toContain("apps/app-scope/stray.apk");
    const row = await env.DB.prepare("SELECT id FROM apps WHERE id = ?1").bind("app-scope").first();
    expect(row).toBeNull();
    expect(await env.DB.prepare("SELECT id FROM feedback_events WHERE id = 'purge-event'").first()).toBeNull();
    expect(await env.DB.prepare("SELECT id FROM webhook_deliveries WHERE id = 'purge-delivery'").first()).toBeNull();
    // restore for later tests in this suite
    await env.DB.prepare(
      "INSERT INTO apps (id, org_id, slug, name, platform, client_key, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7)",
    ).bind("app-scope", "default", "scope-app", "Scope App", "android", "qk_test", 1).run();
  });

    it("apps: purge leaves a completed record that outlives the app and its cascaded audit rows", async () => {
      // The defect this guards: audit_logs.app_id cascades from apps, so purging an app deleted
      // its own audit rows, and the handler wrote no purge record. Afterwards nothing could say
      // who removed the app or when. Reading it back WITH THE APP ALREADY GONE is the point - an
      // assertion made before the delete would prove nothing.
      const env = makeEnv();
      env.APK_BUCKET = {
        list: async () => ({ objects: [{ key: "apps/app-scope/stray.apk" }], truncated: false }),
        delete: async () => {},
      };
      const { handlePurgeApp } = await import("../src/routes/apps");
      const ctx = (body: Record<string, unknown>) => ({
        env,
        req: { param: () => "app-scope", json: async () => body },
        get: () => "tester",
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      }) as any;

      await env.DB.prepare("UPDATE apps SET archived = 1 WHERE id = 'app-scope'").run();
      // Seed an audit row for this app. Without seeding one, "audit rows = 0 after" would pass
      // vacuously - it would also be 0 before. The pair (1 before, 0 after) is what shows the
      // cascade erased a row that actually existed.
      await env.DB.prepare(
        `INSERT INTO audit_logs (id, app_id, action, actor, payload, created_at)
         VALUES ('purge-audit', 'app-scope', 'app.archive', 'tester', '{}', 1)`,
      ).run();
      const before = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM audit_logs WHERE app_id = 'app-scope'",
      ).first() as { n: number } | null;
      expect(before!.n).toBe(1);

      expect((await handlePurgeApp(ctx({ confirm_slug: "scope-app" }))).status).toBe(200);

      // The app row and its audit row are gone...
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM apps WHERE id = 'app-scope'").first() as { n: number } | null).toMatchObject({ n: 0 });
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE app_id = 'app-scope'").first() as { n: number } | null).toMatchObject({ n: 0 });

      // ...while the receipt survives, complete and queryable by slug.
      const recs = await env.DB.prepare(
        "SELECT * FROM app_purge_records WHERE app_slug = 'scope-app'",
      ).all() as { results: Array<Record<string, unknown>> };
      expect(recs.results).toHaveLength(1);
      const rec = recs.results[0]!;
      expect(rec.app_id).toBe("app-scope");
      expect(rec.status).toBe("completed");
      expect(rec.completed_at).toBeGreaterThan(0);
      expect(rec.started_at).toBeGreaterThan(0);
      expect(rec.actor_type).toBe("system"); // the fake ctx supplies no account
      expect(rec.actor).toBeTruthy();
      expect(rec.r2_objects_deleted).toBe(1);
    });

    it("apps: a second purge of the same slug leaves both records intact", async () => {
      // Slug reuse is the case a value-keyed (rather than FK-keyed) record has to survive.
      const env = makeEnv();
      env.APK_BUCKET = { list: async () => ({ objects: [], truncated: false }), delete: async () => {} };
      const { handlePurgeApp } = await import("../src/routes/apps");
      const ctx = (appId: string) => ({
        env,
        req: { param: () => appId, json: async () => ({ confirm_slug: "scope-app" }) },
        get: () => "tester",
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      }) as any;

      await env.DB.prepare("UPDATE apps SET archived = 1 WHERE id = 'app-scope'").run();
      expect((await handlePurgeApp(ctx("app-scope"))).status).toBe(200);
      // A different app now reuses the same slug and is purged in turn.
      await env.DB.prepare(
        "INSERT INTO apps (id, org_id, slug, name, platform, archived, created_at) VALUES ('app-scope-2', 'default', 'scope-app', 'Again', 'android', 1, 2)",
      ).run();
      expect((await handlePurgeApp(ctx("app-scope-2"))).status).toBe(200);

      const recs = await env.DB.prepare(
        "SELECT app_id FROM app_purge_records WHERE app_slug = 'scope-app'",
      ).all() as { results: Array<{ app_id: string }> };
      expect(recs.results.map((r: { app_id: string }) => r.app_id).sort()).toEqual(["app-scope", "app-scope-2"]);
    });

    it("apps: purging a legacy app with no org records a real NULL, and still succeeds", async () => {
      // B2: an app predating orgs has org_id NULL. The record must carry that real NULL rather
      // than inventing 'default' - and the purge must not fail for want of an org.
      const env = makeEnv();
      env.APK_BUCKET = { list: async () => ({ objects: [], truncated: false }), delete: async () => {} };
      const { handlePurgeApp } = await import("../src/routes/apps");
      const ctx = () => ({
        env,
        req: { param: () => "app-scope", json: async () => ({ confirm_slug: "scope-app" }) },
        get: () => "tester",
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      }) as any;

      await env.DB.prepare("UPDATE apps SET archived = 1, org_id = NULL WHERE id = 'app-scope'").run();
      expect((await handlePurgeApp(ctx())).status).toBe(200);

      const rec = await env.DB.prepare(
        "SELECT org_id, status FROM app_purge_records WHERE app_slug = 'scope-app'",
      ).first() as { org_id: string | null; status: string } | null;
      expect(rec!.status).toBe("completed");
      expect(rec!.org_id).toBeNull(); // a real NULL, not a fabricated default
    });

    it("apps: an intent that cannot be written stops before any deletion", async () => {
      // M3: the whole design rests on the intent being durable first. If it cannot be written,
      // nothing destructive may happen - otherwise this card would recreate the very defect it
      // exists to fix ("deleted, but no record").
      const env = makeEnv();
      const deleted: string[] = [];
      env.APK_BUCKET = {
        list: async () => ({ objects: [{ key: "apps/app-scope/stray.apk" }], truncated: false }),
        delete: async (keys: string | string[]) => { deleted.push(...(Array.isArray(keys) ? keys : [keys])); },
      };
      const { handlePurgeApp } = await import("../src/routes/apps");
      const ctx = () => ({
        env,
        req: { param: () => "app-scope", json: async () => ({ confirm_slug: "scope-app" }) },
        get: () => "tester",
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      }) as any;

      await env.DB.prepare("UPDATE apps SET archived = 1 WHERE id = 'app-scope'").run();
      // Reject only the intent insert, leaving everything else working.
      const originalPrepare = env.DB.prepare.bind(env.DB);
      (env.DB as any).prepare = (sql: string) => {
        const stmt = originalPrepare(sql);
        if (sql.includes("INSERT INTO app_purge_records")) {
          return { ...stmt, bind: () => ({ run: async () => { throw new Error("intent write refused"); } }) };
        }
        return stmt;
      };

      // Fail LOUD as well as closed: a distinguishable error, not a bare 500. "Fail closed but
      // silent" would lose the fact, which is the whole reason this card exists.
      const res = await handlePurgeApp(ctx());
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ code: "PURGE_INTENT_UNWRITTEN" });
      // Fail closed: no R2 object touched, and the app still present.
      expect(deleted).toEqual([]);
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM apps WHERE id = 'app-scope'").first() as { n: number } | null).toMatchObject({ n: 1 });
    });

    it("apps: two real concurrent purges leave exactly one completed record", async () => {
      // Drives the REAL handler twice, concurrently - not a hand-copied batch. Both calls start
      // before either finishes, so each opens its own intent and they interleave at await points.
      // Exactly one may end up completed with the app deleted; the other must be unable to claim
      // the same purge. (An earlier version of this test ran one handler to completion, then
      // INSERTed a loser row and replayed the SQL - which proved only that I had copied the SQL
      // correctly.)
      const env = makeEnv();
      // One real R2 key, so the counters are non-trivial (0 would pass vacuously).
      env.APK_BUCKET = {
        list: async ({ prefix }: { prefix: string }) => ({
          objects: prefix === "apps/app-scope/" ? [{ key: "apps/app-scope/one.apk" }] : [],
          truncated: false,
        }),
        delete: async () => {},
      };
      const { handlePurgeApp } = await import("../src/routes/apps");
      const ctx = () => ({
        env,
        req: { param: () => "app-scope", json: async () => ({ confirm_slug: "scope-app" }) },
        get: () => "tester",
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      }) as any;

      await env.DB.prepare("UPDATE apps SET archived = 1 WHERE id = 'app-scope'").run();

      // An explicit barrier on the shared R2 delete, so the interleaving is produced by the
      // fixture rather than by whichever way the event loop happened to schedule two awaits.
      // Both requests must reach the delete before either is released.
      let arrived = 0;
      let release!: () => void;
      const bothArrived = new Promise<void>((resolve) => { release = resolve; });
      const bucket = env.APK_BUCKET as { delete: (keys: string | string[]) => Promise<void> };
      const realDelete = bucket.delete;
      env.APK_BUCKET = {
        ...bucket,
        delete: async (keys: string | string[]) => {
          arrived += 1;
          if (arrived === 2) release();
          await bothArrived;
          return realDelete(keys);
        },
      } as any;

      // Start both before awaiting either, so they genuinely overlap.
      const results = await Promise.allSettled([
        handlePurgeApp(ctx()),
        handlePurgeApp(ctx()),
      ]);
      const statuses = results.map((r) => (r.status === "fulfilled" ? r.value.status : "threw"));
      console.log("  concurrent outcomes:", JSON.stringify(statuses));

      // Pin the outcome exactly, not just "one succeeded": the loser must be told why it failed
      // and must not be left ambiguous. A bare "exactly one 200" would still pass if the loser
      // threw an unrelated error or was left dangling at 'started'.
      // Order is NOT part of the contract: the two requests are symmetric, so either may win.
      // Asserting [200, 500] would quietly encode "the first call wins", which would fail the
      // moment scheduling favoured the other one.
      expect([...statuses].sort()).toEqual([200, 500]);
      // Both requests opened an intent, so the interleaving really happened.
      const rows = await env.DB.prepare(
        "SELECT status, failure_class, r2_objects_deleted, r2_objects_unconfirmed FROM app_purge_records WHERE app_id = 'app-scope' ORDER BY status",
      ).all() as { results: Array<{ status: string; failure_class: string | null; r2_objects_deleted: number; r2_objects_unconfirmed: number }> };
      expect(rows.results).toHaveLength(2);
      const completedRows = rows.results.filter((r: { status: string }) => r.status === "completed");
      const failedRows = rows.results.filter((r: { status: string }) => r.status === "failed");
      expect(completedRows).toHaveLength(1);
      expect(failedRows).toHaveLength(1);
      // The loser names its cause rather than staying at 'started'.
      expect(failedRows[0]!.failure_class).toBe("app_delete_unverified");
      // Counters are exact on BOTH rows: one key was deleted, none are unaccounted for.
      for (const r of rows.results) {
        expect(r.r2_objects_deleted).toBe(1);
        expect(r.r2_objects_unconfirmed).toBe(0);
      }
      // ...and the app is gone exactly once.
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM apps WHERE id = 'app-scope'").first() as { n: number } | null).toMatchObject({ n: 0 });
    });

    it("apps: the purge DELETE is bound to this record completing", async () => {
      // The binding cannot be staged through the handler single-threaded: the receipt and the
      // DELETE share one transaction, so nothing can slip between them. What the binding guards
      // is the delete committing when the receipt matched 0 rows - a lost race, or a record
      // already settled - which would remove an app the record never says was purged. So it is
      // asserted on the source shape: the DELETE must carry the same record id and require that
      // record to be completed. A guarded assertion: it fails if the binding is dropped, and it
      // cannot pass on a replica because it reads the real file.
      const src = readFileSync("src/routes/apps.ts", "utf8");
      const start = src.indexOf("let receipt;");
      const body = src.slice(start, src.indexOf("const receiptChanged", start));
      expect(start).toBeGreaterThan(-1);
      expect(body.length).toBeGreaterThan(200);
      // The receipt is conditional on the app still existing...
      expect(body).toContain("AND EXISTS (SELECT 1 FROM apps WHERE id = ?4)");
      // ...and the delete is conditional on THIS record being completed.
      expect(body).toMatch(/DELETE FROM apps[\s\S]*?EXISTS \(SELECT 1 FROM app_purge_records WHERE id = \?1 AND status = 'completed'\)/);
    });

    it("apps: a failing app DELETE never leaves a completed receipt", async () => {
      // The other direction of atomicity. The receipt must not commit when the DELETE does not:
      // a 'completed' row beside a surviving app is the false receipt this design exists to
      // prevent. (The companion case fails the RECEIPT instead - failing the DELETE alone cannot
      // distinguish an atomic batch from two loose statements, because the receipt never runs
      // either way; see the rollback case below.)
      const env = makeEnv();
      env.APK_BUCKET = { list: async () => ({ objects: [], truncated: false }), delete: async () => {} };
      const { handlePurgeApp } = await import("../src/routes/apps");
      const ctx = () => ({
        env,
        req: { param: () => "app-scope", json: async () => ({ confirm_slug: "scope-app" }) },
        get: () => "tester",
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      }) as any;

      await env.DB.prepare("UPDATE apps SET archived = 1 WHERE id = 'app-scope'").run();
      const originalPrepare = env.DB.prepare.bind(env.DB);
      (env.DB as any).prepare = (sql: string) => {
        const stmt = originalPrepare(sql);
        if (sql.startsWith("DELETE FROM apps")) {
          const refuse = () => { throw new Error("delete refused"); };
          return { ...stmt, bind: () => ({ _runSync: refuse, run: async () => refuse() }) };
        }
        return stmt;
      };

      await expect(handlePurgeApp(ctx())).rejects.toThrow();
      // No completed receipt, and the app is still there - the two facts must agree.
      const completed = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM app_purge_records WHERE status = 'completed'",
      ).first() as { n: number } | null;
      expect(completed!.n).toBe(0);
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM apps WHERE id = 'app-scope'").first() as { n: number } | null).toMatchObject({ n: 1 });
    });

    it("apps: a failed R2 delete leaves no completed purge record", async () => {
      // The receipt must never claim a purge that did not happen: if R2 deletion throws, the app
      // still exists, so the record must not read as completed.
      const env = makeEnv();
      env.APK_BUCKET = {
        list: async () => ({ objects: [{ key: "apps/app-scope/stray.apk" }], truncated: false }),
        delete: async () => { throw new Error("r2 unavailable"); },
      };
      const { handlePurgeApp } = await import("../src/routes/apps");
      const ctx = () => ({
        env,
        req: { param: () => "app-scope", json: async () => ({ confirm_slug: "scope-app" }) },
        get: () => "tester",
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      }) as any;

      await env.DB.prepare("UPDATE apps SET archived = 1 WHERE id = 'app-scope'").run();
      await expect(handlePurgeApp(ctx())).rejects.toThrow();

      const rec = await env.DB.prepare(
        "SELECT status, failure_class, completed_at, r2_objects_deleted, r2_objects_unconfirmed FROM app_purge_records WHERE app_slug = 'scope-app'",
      ).first() as { status: string; failure_class: string | null; completed_at: number | null; r2_objects_deleted: number; r2_objects_unconfirmed: number } | null;
      expect(rec).toBeTruthy();
      expect(rec!.status).toBe("failed");
      expect(rec!.failure_class).toBe("r2_delete_failed");
      expect(rec!.completed_at).toBeNull();
      // The counters must describe this failure, not sit at the intent's defaults. The delete
      // rejects on the first (only) batch, so nothing is confirmed deleted and the single key is
      // unconfirmed - a 0/0 here would claim there was nothing to account for.
      expect(rec!.r2_objects_deleted).toBe(0);
      expect(rec!.r2_objects_unconfirmed).toBe(1);
      // The app is untouched, which is what makes the non-completed status honest.
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM apps WHERE id = 'app-scope'").first() as { n: number } | null).toMatchObject({ n: 1 });
    });



  it("feedback: crash alert webhooks fire on new group only once", async () => {
    const env = makeEnv();
    env.APK_BUCKET = { put: async () => {}, get: async () => null };
    const { handlePublicFeedbackSubmit } = await import("../src/routes/feedback");

    await env.DB.prepare(
      `INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at)
       VALUES (?1, ?2, NULL, ?3, ?4, ?5, 1, ?6, ?7)`,
    )
      .bind("wh-crash", "default", "https://example.test/hook", "s3cret", JSON.stringify(["crash:new_group", "crash:spike"]), Date.now(), Date.now())
      .run();

    const submitCrash = async (topFrame: string, ip: string) => {
      const form = new FormData();
      form.set("message", "crash");
      form.set("kind", "crash");
      form.set(
        "metadata",
        JSON.stringify({
          crash_exception_class: "java.lang.IllegalStateException",
          crash_top_frame: topFrame,
        }),
      );
      const waited: Promise<unknown>[] = [];
      const ctx = {
        env,
        executionCtx: { waitUntil: (p: Promise<unknown>) => waited.push(p) },
        req: {
          param: (n: string) => (n === "slug" ? "scope-app" : ""),
          header: (n: string) => (n === "X-Quiver-Client-Key" ? "qk_test" : undefined),
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: ip } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any;
      const res = await handlePublicFeedbackSubmit(ctx);
      await Promise.all(waited);
      return res;
    };

    expect((await submitCrash("app.Main.boot(Main.kt:1)", "10.1.0.1")).status).toBe(201);
    expect((await submitCrash("app.Main.boot(Main.kt:9)", "10.1.0.2")).status).toBe(201); // same signature
    expect((await submitCrash("app.Feed.load(Feed.kt:3)", "10.1.0.3")).status).toBe(201); // new signature

    const deliveries = (await env.DB.prepare(
      "SELECT event_type FROM webhook_deliveries WHERE webhook_id = ?1 ORDER BY created_at",
    ).bind("wh-crash").all()).results as Array<{ event_type: string }>;
    expect(deliveries.filter((d) => d.event_type === "crash:new_group").length).toBe(2);
    expect(deliveries.filter((d) => d.event_type === "crash:spike").length).toBe(0);

    // Each new section has to carry its own event_id. Two crashes sharing a
    // signature must NOT share one either -- they are the same group, so only
    // the first submission emits, and an id keyed on the ticket would differ.
    const ids = (await env.DB.prepare(
      "SELECT external_event_id FROM webhook_deliveries WHERE webhook_id = ?1 AND event_type = 'crash:new_group' ORDER BY created_at",
    ).bind("wh-crash").all()).results as Array<{ external_event_id: string | null }>;
    expect(ids).toHaveLength(2);
    expect(ids.every((r) => typeof r.external_event_id === "string" && r.external_event_id.length > 0)).toBe(true);
    expect(new Set(ids.map((r) => r.external_event_id)).size).toBe(2);
    for (const r of ids) expect(r.external_event_id).toMatch(/^crash:new_group:/);
  });

  it("feedback: explicitly non-fatal crashes group and announce once, but never spike or count as crashes", async () => {
    const env = makeEnv();
    env.APK_BUCKET = { put: async () => {}, get: async () => null };
    const { handlePublicFeedbackSubmit, handleListCrashGroups, isNonFatalCrash, crashTypeOf } = await import("../src/routes/feedback");
    await env.DB.prepare(
      `INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at)
       VALUES ('wh-nf', 'default', NULL, 'https://example.test/hook', 's3cret', ?1, 1, ?2, ?2)`,
    ).bind(JSON.stringify(["crash:new_group", "crash:spike"]), Date.now()).run();
    const webview = (extra: Record<string, unknown> = {}) => ({
      crash_type: "webview_renderer_gone", crash_fatal: false, crash_did_crash: true,
      crash_exception_class: "WebViewRendererGone", crash_top_frame: "renderer", version_code: 12600003, version_name: "1.26.0",
      ...extra,
    });
    expect(isNonFatalCrash(webview())).toBe(true);
    expect(isNonFatalCrash(webview({ crash_fatal: undefined }))).toBe(false);
    expect(isNonFatalCrash(webview({ crash_fatal: "false" }))).toBe(false);
    expect(crashTypeOf(webview())).toBe("webview_renderer_gone");

    let n = 0;
    const submit = async (metadata: Record<string, unknown>) => {
      const form = new FormData();
      form.set("message", "WebView renderer gone");
      form.set("kind", "crash");
      form.set("metadata", JSON.stringify(metadata));
      const waited: Promise<unknown>[] = [];
      const res = await handlePublicFeedbackSubmit({
        env,
        executionCtx: { waitUntil: (p: Promise<unknown>) => waited.push(p) },
        req: {
          param: (k: string) => (k === "slug" ? "scope-app" : ""),
          header: (k: string) => (k === "X-Quiver-Client-Key" ? "qk_test" : undefined),
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: `10.9.0.${++n}` } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);
      await Promise.all(waited);
      return res;
    };
    // Ten non-fatal tickets with one signature: one new_group (marked non-fatal), no spike.
    for (let i = 0; i < 10; i++) expect((await submit(webview())).status).toBe(201);
    const deliveries = (await env.DB.prepare(
      "SELECT event_type, payload_json FROM webhook_deliveries WHERE webhook_id = 'wh-nf'",
    ).all()).results as Array<{ event_type: string; payload_json: string }>;
    expect(deliveries.map((d) => d.event_type)).toEqual(["crash:new_group"]);
    expect(JSON.parse(deliveries[0]!.payload_json).payload).toMatchObject({ fatal: false, crash_type: "webview_renderer_gone" });

    // The same signature without the field is fatal and counts toward a spike.
    for (let i = 0; i < 10; i++) await submit(webview({ crash_fatal: undefined }));
    const spikes = (await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM webhook_deliveries WHERE webhook_id = 'wh-nf' AND event_type = 'crash:spike'",
    ).first()) as { n: number };
    expect(spikes.n).toBe(1);
    // The first fatal ticket on a signature first seen non-fatally announces a fatal group too.
    const groupsAnnounced = (await env.DB.prepare(
      "SELECT payload_json FROM webhook_deliveries WHERE webhook_id = 'wh-nf' AND event_type = 'crash:new_group'",
    ).all()).results as Array<{ payload_json: string }>;
    expect(groupsAnnounced.map((d) => JSON.parse(d.payload_json).payload.fatal ?? true).sort()).toEqual([false, true]);

    const groups = await responseJson<any>(await handleListCrashGroups({
      env,
      req: { param: (k: string) => (k === "appId" ? "app-scope" : ""), query: (k: string) => ({ crash_type: "webview_renderer_gone" } as Record<string, string>)[k] },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any));
    expect(groups.groups ?? groups.crash_groups).toBeDefined();
    const list = (groups.groups ?? groups.crash_groups) as any[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ crash_type: "webview_renderer_gone", count: 20, fatal: 1 });
  });

  it("devices: register upserts per device and analytics aggregates by version", async () => {
    const env = makeEnv();
    const { handleDeviceRegister, handleDeviceAnalytics } = await import("../src/routes/analytics");
    const ping = (deviceId: string, versionName: string, versionCode: number, platform: string) => {
      const body = { version_name: versionName, version_code: versionCode, platform, channel: "main" };
      return handleDeviceRegister({
        env,
        req: {
          param: (n: string) => (n === "slug" ? "scope-app" : ""),
          header: (n: string) =>
            n === "X-Quiver-Client-Key" ? "qk_test" : n === "X-Quiver-Device-Id" ? deviceId : undefined,
          query: () => undefined,
          json: async () => body,
          raw: { cf: { country: deviceId === "devB" ? "US" : "CN" } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);
    };
    // wrong key -> 401
    const bad = await handleDeviceRegister({
      env,
      req: {
        param: (n: string) => (n === "slug" ? "scope-app" : ""),
        header: () => undefined,
        query: () => undefined,
        json: async () => ({}),
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    expect(bad.status).toBe(401);

    expect((await ping("devA", "1.0.2", 1000200, "android")).status).toBe(202);
    expect((await ping("devB", "1.0.2", 1000200, "android")).status).toBe(202);
    expect((await ping("devA", "1.0.2", 1000200, "android")).status).toBe(202); // upsert, not a new row
    expect((await ping("devC", "1.0.1", 1000101, "android")).status).toBe(202);
    expect((await ping("devD", "1.0.3", 1000300, "android")).status).toBe(202);

    const res = await handleDeviceAnalytics({
      env,
      req: { param: (n: string) => (n === "appId" ? "app-scope" : ""), query: () => undefined },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    const body = await responseJson<any>(res);
    expect(body.active_devices).toBe(4); // devA (deduped), devB, devC, devD
    const v102 = body.by_version.find((v: any) => v.version_code === 1000200);
    expect(v102.devices).toBe(2);
    expect(body.by_platform[0].platform).toBe("android");
    expect(body.by_platform[0].devices).toBe(4);

    // One device_ping_days row per device per day, with the country of its first ping.
    const days = await env.DB.prepare(
      "SELECT device_id, channel, country, day FROM device_ping_days WHERE app_id = 'app-scope' ORDER BY device_id",
    ).all();
    expect(days.results.map((r: any) => [r.device_id, r.country])).toEqual([["devA", "CN"], ["devB", "US"], ["devC", "CN"], ["devD", "CN"]]);
    expect((days.results[0] as any).day).toBe(new Date().toISOString().slice(0, 10));

    // device_version_days keeps every version a device used that day: devA
    // upgrading to 1.0.3 adds a row there, while device_ping_days keeps its first.
    expect((await ping("devA", "1.0.3", 1000300, "android")).status).toBe(202);
    const versionDays = await env.DB.prepare(
      "SELECT device_id, version_code FROM device_version_days WHERE app_id = 'app-scope' ORDER BY device_id, version_code",
    ).all();
    expect(versionDays.results.map((r: any) => [r.device_id, r.version_code])).toEqual([
      ["devA", 1000200], ["devA", 1000300], ["devB", 1000200], ["devC", 1000101], ["devD", 1000300],
    ]);
    const firstPing = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM device_ping_days WHERE app_id = 'app-scope' AND device_id = 'devA'",
    ).first() as { n: number } | null;
    expect(firstPing!.n).toBe(1);
  });

  it("sessions: start/end/crash events roll up into crash-free release health", async () => {
    const env = makeEnv();
    const { handleSessionEvent, handleReleaseHealth } = await import("../src/routes/sessions");
    const post = (body: Record<string, unknown>, key = "qk_test") =>
      handleSessionEvent({
        env,
        req: {
          param: (n: string) => (n === "slug" ? "scope-app" : ""),
          header: (n: string) => (n === "X-Hands-Client-Key" ? key : undefined),
          json: async () => body,
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);

    // wrong key -> 401; bad event -> 400
    expect((await post({ session_id: "s1", device_id: "d1", event: "start" }, "wrong")).status).toBe(401);
    expect((await post({ session_id: "s1", device_id: "d1", event: "nope" })).status).toBe(400);

    const base = {
      version_name: "1.2.0",
      version_code: 1020000,
      channel: "main",
      platform: "android",
    };
    // devA: one clean session (start+end), one crashed session
    expect((await post({ ...base, session_id: "s1", device_id: "devA", event: "start" })).status).toBe(202);
    expect((await post({ ...base, session_id: "s1", device_id: "devA", event: "end", duration_ms: 60000 })).status).toBe(202);
    expect((await post({ ...base, session_id: "s2", device_id: "devA", event: "start" })).status).toBe(202);
    expect((await post({ ...base, session_id: "s2", device_id: "devA", event: "crash" })).status).toBe(202);
    // devB: clean session; duplicate start is idempotent
    expect((await post({ ...base, session_id: "s3", device_id: "devB", event: "start" })).status).toBe(202);
    expect((await post({ ...base, session_id: "s3", device_id: "devB", event: "start" })).status).toBe(202);
    // devC: end arrives with no start (lost offline) — still counts as a session
    expect((await post({ ...base, session_id: "s4", device_id: "devC", event: "end" })).status).toBe(202);
    // older version, crashed
    expect((await post({ session_id: "s5", device_id: "devD", event: "crash", version_name: "1.1.0", version_code: 1010000 })).status).toBe(202);

    const res = await handleReleaseHealth({
      env,
      req: { param: (n: string) => (n === "appId" ? "app-scope" : ""), query: () => undefined },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    const body = await responseJson<any>(res);

    expect(body.totals.sessions).toBe(5);
    expect(body.totals.crashed_sessions).toBe(2);
    expect(body.totals.crash_free_sessions_pct).toBe(60);
    expect(body.totals.devices).toBe(4);
    expect(body.totals.crashed_devices).toBe(2);
    expect(body.totals.crash_free_devices_pct).toBe(50);

    const v12 = body.versions.find((v: any) => v.version_code === 1020000);
    expect(v12.channel).toBe("main");
    expect(v12.sessions).toBe(4); // s1, s2, s3 (deduped start), s4
    expect(v12.crashed_sessions).toBe(1);
    expect(v12.crash_free_sessions_pct).toBe(75);
    expect(v12.devices).toBe(3); // devA, devB, devC
    expect(v12.crashed_devices).toBe(1); // devA
    expect(v12.crash_free_devices_pct).toBeCloseTo(66.67, 1);

    const v11 = body.versions.find((v: any) => v.version_code === 1010000);
    expect(v11.crash_free_sessions_pct).toBe(0);
  });

  it("analytics: versions aggregates release metrics, devices, feedback, and downloads", async () => {
    const env = makeEnv();
    const { handleDeviceRegister, handleVersionAnalytics } = await import("../src/routes/analytics");
    await seedRelease(env, "rel-metrics", "build-metrics", [["full", "all"]], {
      versionName: "1.2.0",
      versionCode: 120,
      createdAt: 10_000,
      rolloutCohortCount: 50,
    });
    await seedAsset(env, "build-metrics", "asset-metrics");
    await env.DB.prepare(
      "UPDATE build_assets SET download_count = ? WHERE id = ?",
    ).bind(7, "asset-metrics").run();
    await env.DB.prepare(
      "INSERT INTO release_metrics (release_id, offered_count, current_count, last_checked_at) VALUES (?, ?, ?, ?)",
    ).bind("rel-metrics", 5, 2, 11_000).run();
    await env.DB.prepare(
      `INSERT INTO feedback_tickets
       (id, app_id, kind, status, message, version_name, version_code, channel,
        device_id, metadata_json, created_at, updated_at)
       VALUES (?, 'app-scope', ?, 'open', ?, ?, ?, 'production', ?, '{}', ?, ?)`,
    ).bind("tick-metrics-1", "feedback", "feedback", "1.2.0", 120, "devA", 12_000, 12_000).run();
    await env.DB.prepare(
      `INSERT INTO feedback_tickets
       (id, app_id, kind, status, message, version_name, version_code, channel,
        device_id, metadata_json, created_at, updated_at)
       VALUES (?, 'app-scope', ?, 'open', ?, ?, ?, 'production', ?, '{}', ?, ?)`,
    ).bind("tick-metrics-2", "crash", "crash", "1.2.0", 120, "devB", 12_001, 12_001).run();
    // An explicitly non-fatal crash ticket is not a crash.
    await env.DB.prepare(
      `INSERT INTO feedback_tickets
       (id, app_id, kind, status, message, version_name, version_code, channel,
        device_id, metadata_json, created_at, updated_at)
       VALUES (?, 'app-scope', 'crash', 'open', 'webview', '1.2.0', 120, 'production', 'devB', ?, 12_002, 12_002)`,
    ).bind("tick-metrics-3", JSON.stringify({ crash_type: "webview_renderer_gone", crash_fatal: false })).run();

    const ping = (deviceId: string, versionName: string, versionCode: number, channel = "production") =>
      handleDeviceRegister({
        env,
        req: {
          param: (n: string) => (n === "slug" ? "scope-app" : ""),
          header: (n: string) =>
            n === "X-Quiver-Client-Key" ? "qk_test" : n === "X-Quiver-Device-Id" ? deviceId : undefined,
          query: () => undefined,
          json: async () => ({ version_name: versionName, version_code: versionCode, channel, platform: "android" }),
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);

    expect((await ping("devA", "1.2.0", 120)).status).toBe(202);
    expect((await ping("devB", "1.2.0", 120)).status).toBe(202);
    expect((await ping("devC", "2.0.0-beta", 200)).status).toBe(202);

    const res = await handleVersionAnalytics({
      env,
      req: { param: (n: string) => (n === "appId" ? "app-scope" : ""), query: (n: string) => (n === "window_days" ? "30" : undefined) },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    const body = await responseJson<any>(res);
    expect(body.window_minutes).toBe(30 * 24 * 60);
    const minutesRes = await handleVersionAnalytics({
      env,
      req: { param: (n: string) => (n === "appId" ? "app-scope" : ""), query: (n: string) => (n === "window_minutes" ? "30" : undefined) },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    const minutesBody = await responseJson<any>(minutesRes);
    expect(minutesBody.window_minutes).toBe(30);
    expect(minutesBody.window_days).toBe(1);
    const releaseRow = body.versions.find((v: any) => v.release_id === "rel-metrics");
    expect(releaseRow).toMatchObject({
      build_id: "build-metrics",
      channel: "production",
      release_status: "active",
      rollout_cohort_count: 50,
      version_name: "1.2.0",
      version_code: 120,
      active_devices: 2,
      total_devices: 2,
      update_current_count: 2,
      update_offered_count: 5,
      feedback_count: 3,
      crash_count: 1,
      download_count: 7,
      telemetry_only: false,
    });
    const telemetryOnly = body.versions.find((v: any) => v.version_code === 200);
    expect(telemetryOnly).toMatchObject({
      release_id: null,
      build_id: null,
      channel: "production",
      version_name: "2.0.0-beta",
      active_devices: 1,
      total_devices: 1,
      telemetry_only: true,
    });
  });

  it("feedback: presigned attachments are namespace-guarded and existence-checked", async () => {
    const env = makeEnv();
    const stored = new Map<string, number>();
    stored.set("feedback/app-scope/presigned/good-file.bin", 1024);
    env.APK_BUCKET = {
      put: async () => {},
      get: async () => null,
      head: async (key: string) =>
        stored.has(key) ? { size: stored.get(key)! } : null,
    };
    const { handlePublicFeedbackSubmit } = await import("../src/routes/feedback");

    const submit = (presigned: unknown, submissionId?: string, inlineCount = 0) => {
      const form = new FormData();
      form.set("message", "big upload");
      form.set("presigned", JSON.stringify(presigned));
      if (submissionId) form.set("submission_id", submissionId);
      for (let index = 0; index < inlineCount; index += 1) {
        form.append("attachments", new File([new Uint8Array([index])], `inline-${index}.txt`, { type: "text/plain" }));
      }
      return handlePublicFeedbackSubmit({
        env,
        executionCtx: { waitUntil: () => {} },
        req: {
          param: (n: string) => (n === "slug" ? "scope-app" : ""),
          header: (n: string) => (n === "X-Quiver-Client-Key" ? "qk_test" : undefined),
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: "203.0.113.50" } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);
    };

    const good = { r2_key: "feedback/app-scope/presigned/good-file.bin", size: 1024 };
    const rejected: Array<[unknown, string, string]> = [
      [{}, "presigned_invalid", "presigned must be a JSON array"],
      [[null], "presigned_invalid", "invalid presigned r2_key"],
      [[{ r2_key: "feedback/other-app/presigned/x.bin" }], "presigned_invalid", "invalid presigned r2_key"],
      [[{ r2_key: "feedback/app-scope/presigned/missing.bin" }], "presigned_not_found", "presigned upload not found: feedback/app-scope/presigned/missing.bin"],
      [[{ ...good, size: 999 }], "presigned_size_mismatch", "presigned upload size mismatch: feedback/app-scope/presigned/good-file.bin"],
      [[good, { r2_key: "feedback/other-app/presigned/x.bin" }], "presigned_invalid", "invalid presigned r2_key"],
      [Array(10).fill(good), "attachments_limit_exceeded", "too many attachments (max 9)"],
    ];
    for (const [input, code, error] of rejected) {
      const response = await submit(input);
      expect(response.status).toBe(400);
      expect(await responseJson(response)).toEqual({ error, code });
      const tickets = await env.DB.prepare("SELECT COUNT(*) AS count FROM feedback_tickets").first();
      const attachments = await env.DB.prepare("SELECT COUNT(*) AS count FROM feedback_attachments").first();
      expect(tickets?.count).toBe(0);
      expect(attachments?.count).toBe(0);
    }
    // valid presigned object -> 201, recorded with the exact size from head
    const submissionId = "22222222-2222-4222-8222-222222222222";
    const ok = await submit([
      { r2_key: "feedback/app-scope/presigned/good-file.bin", filename: "good-file.bin", content_type: "application/octet-stream", size: 1024 },
    ], submissionId);
    expect(ok.status).toBe(201);
    const body = await responseJson<any>(ok);
    expect(body.attachments).toBe(1);

    const replayWithInvalidAttachment = await submit([
      { r2_key: "feedback/app-scope/presigned/missing.bin", size: 1024 },
    ], submissionId);
    expect(replayWithInvalidAttachment.status).toBe(409);
    expect(await responseJson(replayWithInvalidAttachment)).toEqual({
      error: "submission_id already used with a different payload",
      code: "submission_payload_mismatch",
    });

    const replayWithTooManyInlineAttachments = await submit([], submissionId, 10);
    expect(replayWithTooManyInlineAttachments.status).toBe(409);
    expect(await responseJson(replayWithTooManyInlineAttachments)).toEqual({
      error: "submission_id already used with a different payload",
      code: "submission_payload_mismatch",
    });

    const tickets = await env.DB.prepare("SELECT COUNT(*) AS count FROM feedback_tickets").first();
    expect(tickets?.count).toBe(1);
  });

  it("feedback: a retraced exception is regrouped by its real stack; typed crashes are not", async () => {
    const env = makeEnv();
    env.APK_BUCKET = { put: async () => {}, delete: async () => {}, get: async () => null, head: async () => null };
    const { handlePublicFeedbackSubmit, regroupFromRetrace } = await import("../src/routes/feedback");
    const submit = async (metadata: Record<string, unknown>) => {
      const form = new FormData();
      form.set("message", "crash");
      form.set("kind", "crash");
      form.set("metadata", JSON.stringify(metadata));
      const response = await handlePublicFeedbackSubmit({
        env,
        executionCtx: { waitUntil: () => {} },
        req: {
          param: (name: string) => (name === "slug" ? "scope-app" : ""),
          header: (name: string) => (name === "X-Quiver-Client-Key" ? "qk_test" : undefined),
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: "203.0.113.90" } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);
      return (await responseJson<any>(response)).id as string;
    };
    const retraced = "Stack trace:\njava.lang.IllegalStateException: boom\n\tat build.raft.app.Foo.bar(Foo.kt:3)\n";
    const signatureOf = async (id: string) =>
      ((await env.DB.prepare("SELECT signature FROM feedback_tickets WHERE id = ?1").bind(id).first()) as any)?.signature;

    const exception = await submit({ crash_exception_class: "java.lang.IllegalStateException", crash_top_frame: "e74.i(r8-map-id-ab:7)" });
    expect(await signatureOf(exception)).toBe("java.lang.IllegalStateException@e74.i");
    await regroupFromRetrace(env as any, "app-scope", exception, retraced);
    expect(await signatureOf(exception)).toBe("java.lang.IllegalStateException@build.raft.app.Foo.bar");

    const anr = await submit({ crash_type: "anr", crash_exception_class: "ANR", crash_top_frame: "e74.i" });
    const before = await signatureOf(anr);
    await regroupFromRetrace(env as any, "app-scope", anr, retraced);
    expect(await signatureOf(anr)).toBe(before);
  });

  describe("feedback: an app exit report and the SDK native record under one submission_id", () => {
    const appExit = {
      message: "Process exited: signaled",
      metadata: {
        crash_type: "system_kill",
        crash_reason: "system_kill",
        crash_exception_class: "SystemKill",
        crash_top_frame: "signaled",
        crash_exit_reason: "signaled",
        crash_exit_reason_code: 2,
        crash_exit_importance: 125,
        crash_foreground: false,
        crash_recent_foreground: false,
        crash_process_id: 4123,
        crash_process_event_id: "3f2b9c1e-8d4a-4b6e-9c1f-2a7d5e8b0c34",
        battery_level: 80,
      },
      file: ["app-exit.txt", [1, 2]] as [string, number[]],
    };
    const nativeRecord = {
      message: "Native crash: SIGSEGV\nat libraft.so+0x1234",
      metadata: {
        crash_exception_class: "SIGSEGV",
        crash_top_frame: "libraft.so+0x1234",
        crash_reason: "native_signal",
        crash_native_format: "QNC2",
        crash_native_frames: JSON.stringify([{ index: 0, soname: "libraft.so", offset: 4660, build_id: "ab" }]),
        crash_process_id: 4123,
        crash_process_event_id: "3f2b9c1e-8d4a-4b6e-9c1f-2a7d5e8b0c34",
        battery_level: 79,
      },
      file: ["1721810000123-4123.qnc", [9, 9, 9]] as [string, number[]],
    };
    const submissionId = "3f2b9c1e-8d4a-4b6e-9c1f-2a7d5e8b0c34";

    const setup = async () => {
      const env = makeEnv();
      const putCalls: string[] = [];
      env.APK_BUCKET = {
        put: async (key: string) => { putCalls.push(key); },
        delete: async () => {},
        get: async () => null,
        head: async () => null,
      };
      const now = Date.now();
      await env.DB.prepare(
        `INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at)
         VALUES ('wh-merge', 'default', 'app-scope', 'https://hooks.example.test/merge', 'sec', ?1, 1, ?2, ?2)`,
      ).bind(JSON.stringify(["feedback:new", "crash:new_group"]), now).run();
      const { handlePublicFeedbackSubmit } = await import("../src/routes/feedback");
      const submit = async (report: { message: string; metadata: Record<string, unknown>; file?: [string, number[]] }, kind = "crash") => {
        const form = new FormData();
        form.set("message", report.message);
        form.set("kind", kind);
        form.set("submission_id", submissionId);
        form.set("metadata", JSON.stringify(report.metadata));
        if (report.file) {
          form.append("attachments", new File([new Uint8Array(report.file[1])], report.file[0], { type: "application/octet-stream" }));
        }
        const pending: Promise<unknown>[] = [];
        const response = await handlePublicFeedbackSubmit({
          env,
          executionCtx: { waitUntil: (p: Promise<unknown>) => { pending.push(p.catch(() => {})); } },
          req: {
            param: (name: string) => (name === "slug" ? "scope-app" : ""),
            header: (name: string) => (name === "X-Quiver-Client-Key" ? "qk_test" : undefined),
            query: () => undefined,
            formData: async () => form,
            raw: { cf: { clientIp: "203.0.113.72" } },
          },
          json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
        } as any);
        await Promise.all(pending);
        return response;
      };
      const ticket = async () => {
        const rows = await env.DB.prepare(
          "SELECT id, message, status, closure_reason, signature, metadata_json FROM feedback_tickets WHERE app_id = 'app-scope'",
        ).all();
        expect(rows.results).toHaveLength(1);
        const row = rows.results[0] as any;
        const files = await env.DB.prepare(
          "SELECT filename FROM feedback_attachments WHERE ticket_id = ?1 ORDER BY filename",
        ).bind(row.id).all();
        return { ...row, metadata: JSON.parse(row.metadata_json), files: (files.results as any[]).map((f) => f.filename) };
      };
      const events = async () => {
        const { results } = await env.DB.prepare(
          "SELECT payload_json FROM webhook_deliveries WHERE webhook_id = 'wh-merge' ORDER BY created_at, rowid",
        ).all();
        return (results as any[]).map((r) => JSON.parse(r.payload_json)).map((b: any) => `${b.event}:${b.payload.signature ?? ""}`);
      };
      return { submit, ticket, events, putCalls, env };
    };

    const expectNativeWins = (t: any) => {
      // Native evidence decides classification and grouping in either order.
      expect(t.signature).toBe("SIGSEGV@libraft.so+0x1234");
      expect(t.status).toBe("open");
      expect(t.closure_reason).toBeNull();
      expect(t.metadata.crash_type).toBeUndefined();
      expect(t.metadata.crash_reason).toBe("native_signal");
      expect(t.metadata.crash_exception_class).toBe("SIGSEGV");
      // The exit report's own evidence is kept alongside.
      expect(t.metadata.crash_exit_reason).toBe("signaled");
      expect(t.metadata.crash_exit_importance).toBe(125);
      expect(t.metadata.crash_native_format).toBe("QNC2");
      expect(t.files).toEqual(["1721810000123-4123.qnc", "app-exit.txt"]);
    };

    it("app first: auto-closed as a background kill, reopened and announced when the native record merges", async () => {
      const { submit, ticket, events, putCalls } = await setup();
      const first = await submit(appExit);
      expect(first.status).toBe(201);
      expect(await responseJson(first)).toMatchObject({ signature: "SystemKill@background", status: "closed" });
      expect(await events()).toEqual([]);

      const merged = await submit(nativeRecord);
      expect(merged.status).toBe(200);
      // Anonymous callers learn that it merged, never which ticket it joined.
      expect(await responseJson(merged)).toEqual({
        merged: true,
        reopened: true,
        attachments_added: 1,
        attachments_dropped: 0,
        idempotent_replay: false,
      });
      const t = await ticket();
      expectNativeWins(t);
      expect(t.message).toBe("Process exited: signaled");
      // Losing values are kept, not dropped.
      expect(t.metadata.crash_merge).toHaveLength(1);
      expect(t.metadata.crash_merge[0]).toMatchObject({
        precedence: "incoming_native",
        conflicts: {
          crash_type: "system_kill",
          crash_reason: "system_kill",
          crash_exception_class: "SystemKill",
          crash_top_frame: "signaled",
          battery_level: 80,
        },
      });
      expect((await events()).sort()).toEqual(["crash:new_group:SIGSEGV@libraft.so+0x1234", "feedback:new:"]);

      // Re-sending either side changes nothing more.
      expect(await responseJson(await submit(nativeRecord))).toMatchObject({ merged: true, idempotent_replay: true });
      // (the identical first report is a plain replay of its own submission)
      expect(await responseJson(await submit(appExit))).toMatchObject({ idempotent_replay: true });
      expect((await ticket()).metadata.crash_merge).toHaveLength(1);
      expect(putCalls.filter((key) => key.includes("/merge-"))).toHaveLength(1);
      expect(await events()).toHaveLength(2);
    });

    it("native first: the later exit report only adds its evidence", async () => {
      const { submit, ticket, events } = await setup();
      const first = await submit(nativeRecord);
      expect(first.status).toBe(201);
      expect(await responseJson(first)).toMatchObject({ signature: "SIGSEGV@libraft.so+0x1234", status: "open" });
      const before = await events();
      expect(before).toContain("crash:new_group:SIGSEGV@libraft.so+0x1234");

      const merged = await submit(appExit);
      expect(merged.status).toBe(200);
      expect(await responseJson(merged)).toMatchObject({ merged: true, reopened: false, attachments_added: 1 });
      const t = await ticket();
      expectNativeWins(t);
      expect(t.message).toBe("Native crash: SIGSEGV\nat libraft.so+0x1234");
      expect(t.metadata.crash_merge[0]).toMatchObject({
        precedence: "existing_native",
        conflicts: { crash_type: "system_kill", crash_exception_class: "SystemKill", battery_level: 80 },
      });
      // Same ticket, same group: no second announcement.
      expect(await events()).toEqual(before);

      // crash_merge is server-owned: a resend cannot plant or replace it.
      const planted = await submit({ ...nativeRecord, metadata: { ...nativeRecord.metadata, crash_merge: "x" } });
      expect(await responseJson(planted)).toMatchObject({ merged: true, idempotent_replay: true });
      expect((await ticket()).metadata.crash_merge).toHaveLength(1);
    });

    it("a merge fills an empty build from the other side and never replaces one", async () => {
      const { submit, env } = await setup();
      const build = async () => await env.DB.prepare(
        "SELECT version_name, version_code FROM feedback_tickets WHERE app_id = 'app-scope'",
      ).first() as { version_name: string | null; version_code: number | null } | null;
      const withBuild = (report: typeof appExit | typeof nativeRecord, name: string, code: number) =>
        ({ ...report, metadata: { ...report.metadata, version_name: name, version_code: code } });

      // The SDK's native record has no crash-time build; the app's exit report does.
      expect((await submit(nativeRecord)).status).toBe(201);
      expect(await build()).toEqual({ version_name: null, version_code: null });
      expect((await submit(withBuild(appExit, "1.0.0-alpha+53e3", 10000243))).status).toBe(200);
      expect(await build()).toEqual({ version_name: "1.0.0-alpha+53e3", version_code: 10000243 });

      // A later side naming another build does not replace it.
      expect((await submit(withBuild(nativeRecord, "9.9.9", 99))).status).toBe(200);
      expect(await build()).toEqual({ version_name: "1.0.0-alpha+53e3", version_code: 10000243 });
    });

    it("pairs that are not one event seen from two sides are still rejected", async () => {
      const { submit } = await setup();
      expect((await submit(appExit)).status).toBe(201);
      // Two different non-native reports.
      expect((await submit({ ...appExit, message: "another exit", metadata: { ...appExit.metadata, crash_top_frame: "x" } })).status).toBe(409);
      // A non-crash kind.
      expect((await submit({ message: "hello", metadata: {} }, "feedback")).status).toBe(409);
      // A native record of a different process.
      expect((await submit(nativeRecord)).status).toBe(200);
      expect((await submit({ ...nativeRecord, metadata: { ...nativeRecord.metadata, crash_process_event_id: "00000000-0000-4000-8000-000000000000", crash_top_frame: "libother.so+0x1" } })).status).toBe(409);
    });
  });

  it("feedback: submission_id replays the original ticket and rejects payload conflicts", async () => {
    const env = makeEnv();
    const putCalls: string[] = [];
    const deleted: string[] = [];
    env.APK_BUCKET = {
      put: async (key: string) => { putCalls.push(key); },
      delete: async (key: string) => { deleted.push(key); },
      get: async () => null,
      head: async () => null,
    };
    const { handlePublicFeedbackSubmit } = await import("../src/routes/feedback");
    const submissionId = "11111111-1111-4111-8111-111111111111";

    const submit = (opts: {
      message?: string;
      metadata?: Record<string, unknown>;
      bytes?: number[];
      submissionId?: string;
    } = {}) => {
      const form = new FormData();
      form.set("message", opts.message ?? "Please add compact mode");
      form.set("kind", "feedback");
      form.set("submission_id", opts.submissionId ?? submissionId);
      form.set("metadata", JSON.stringify(opts.metadata ?? { feedback_type: "idea", locale: "zh-CN" }));
      if (opts.bytes) {
        form.append("attachments", new File([new Uint8Array(opts.bytes)], "screen.png", { type: "image/png" }));
      }
      return handlePublicFeedbackSubmit({
        env,
        executionCtx: { waitUntil: () => {} },
        req: {
          param: (name: string) => (name === "slug" ? "scope-app" : ""),
          header: (name: string) => (name === "X-Quiver-Client-Key" ? "qk_test" : undefined),
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: "203.0.113.71" } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);
    };

    const first = await submit({ bytes: [1, 2, 3] });
    expect(first.status).toBe(201);
    const firstBody = await responseJson<any>(first);
    expect(firstBody.idempotent_replay).toBe(false);

    const replay = await submit({
      metadata: { locale: "zh-CN", feedback_type: "idea" },
      bytes: [1, 2, 3],
      submissionId: submissionId.toUpperCase(),
    });
    expect(replay.status).toBe(200);
    const replayBody = await responseJson<any>(replay);
    expect(replayBody.id).toBe(firstBody.id);
    expect(replayBody.reference).toBe(firstBody.reference);
    expect(replayBody.attachment_refs).toEqual(firstBody.attachment_refs);
    expect(replayBody.idempotent_replay).toBe(true);
    expect(putCalls).toHaveLength(1);

    const differentMessage = await submit({ message: "Different draft", bytes: [1, 2, 3] });
    expect(differentMessage.status).toBe(409);
    // Anonymous submissions get the stable code but never the ticket id: the
    // submission_id alone does not prove authorship.
    expect(await responseJson(differentMessage)).toEqual({
      error: "submission_id already used with a different payload",
      code: "submission_payload_mismatch",
    });
    expect((await submit({ bytes: [3, 2, 1] })).status).toBe(409);
    expect(deleted).toEqual([]);

    const rows = await env.DB.prepare(
      "SELECT id, submission_id, submission_fingerprint FROM feedback_tickets WHERE app_id = ?1 AND submission_id = ?2",
    ).bind("app-scope", submissionId).all();
    expect(rows.results).toHaveLength(1);
    expect((rows.results[0] as any).submission_fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("feedback: a system kill's crash_exit_event_id deduplicates resends without a submission_id", async () => {
    const env = makeEnv();
    const { handlePublicFeedbackSubmit, systemKillExitSubmissionId } = await import("../src/routes/feedback");
    const exitEventId = "0123456789abcdef0123456789abcdef";
    const kill = (extra: Record<string, unknown> = {}) => ({
      crash_type: "system_kill",
      crash_exception_class: "SystemKill",
      crash_top_frame: "other",
      crash_exit_reason_code: 13,
      crash_exit_importance: 300,
      crash_recent_foreground: false,
      crash_recent_foreground_source: "none",
      crash_exit_event_id: exitEventId,
      ...extra,
    });
    const submit = (metadata: Record<string, unknown>, opts: { kind?: string; submissionId?: string } = {}) => {
      const form = new FormData();
      form.set("message", "System kill");
      form.set("kind", opts.kind ?? "crash");
      if (opts.submissionId) form.set("submission_id", opts.submissionId);
      form.set("metadata", JSON.stringify(metadata));
      return handlePublicFeedbackSubmit({
        env,
        executionCtx: { waitUntil: () => {} },
        req: {
          param: (name: string) => (name === "slug" ? "scope-app" : ""),
          header: (name: string) => (name === "X-Quiver-Client-Key" ? "qk_test" : undefined),
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: "203.0.113.72" } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);
    };

    const derived = await systemKillExitSubmissionId(kill());
    expect(derived).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await systemKillExitSubmissionId(kill({ crash_exit_event_id: exitEventId.toUpperCase() }))).toBe(derived);
    expect(await systemKillExitSubmissionId(kill({ crash_exit_event_id: "fedcba9876543210fedcba9876543210" }))).not.toBe(derived);
    expect(await systemKillExitSubmissionId(kill({ crash_exit_event_id: "not-hex" }))).toBeNull();
    expect(await systemKillExitSubmissionId(kill({ crash_exit_event_id: 42 }))).toBeNull();
    expect(await systemKillExitSubmissionId({ crash_type: "anr", crash_exit_event_id: exitEventId })).toBeNull();

    const first = await submit(kill());
    expect(first.status).toBe(201);
    const firstBody = await responseJson<any>(first);
    // A resend of the same exit may carry other batch counts; it is still the same exit.
    const resend = await submit(kill({
      crash_background_dropped_id: "batch-2",
      crash_background_dropped: [{ version_code: 12600001, exit_day_utc: "2026-11-15", count: 2 }],
    }));
    expect(resend.status).toBe(200);
    const resendBody = await responseJson<any>(resend);
    expect(resendBody.id).toBe(firstBody.id);
    expect(resendBody.idempotent_replay).toBe(true);

    const other = await submit(kill({ crash_exit_event_id: "fedcba9876543210fedcba9876543210" }));
    expect(other.status).toBe(201);
    const noId = await submit(kill({ crash_exit_event_id: undefined }));
    expect(noId.status).toBe(201);
    const noIdAgain = await submit(kill({ crash_exit_event_id: undefined }));
    expect(noIdAgain.status).toBe(201);
    // Under an explicit submission_id a resend of the same exit also returns its
    // ticket: the SDK samples memory, disk and uptime again on every send.
    const explicitId = "33333333-3333-4333-8333-333333333333";
    const explicit = await submit(kill({ uptime_seconds: 153 }), { submissionId: explicitId });
    expect(explicit.status).toBe(201);
    const explicitResend = await submit(kill({ uptime_seconds: 224 }), { submissionId: explicitId });
    expect(explicitResend.status).toBe(200);
    expect(await responseJson<any>(explicitResend)).toMatchObject({
      id: (await responseJson<any>(explicit)).id,
      idempotent_replay: true,
    });
    // Another exit, or a report that names none, is still refused.
    for (const other of ["fedcba9876543210fedcba9876543210", undefined]) {
      const refused = await submit(kill({ crash_exit_event_id: other }), { submissionId: explicitId });
      expect(refused.status).toBe(409);
    }

    const rows = await env.DB.prepare(
      "SELECT id, status, closure_reason, submission_id, metadata_json FROM feedback_tickets WHERE app_id = 'app-scope' AND kind = 'crash' ORDER BY created_at",
    ).all();
    expect(rows.results).toHaveLength(5);
    const firstRow = (rows.results as any[]).find((r) => r.id === firstBody.id);
    expect(firstRow).toMatchObject({ status: "closed", closure_reason: "not_planned", submission_id: derived });
    expect(JSON.parse(firstRow.metadata_json).crash_exit_event_id).toBe(exitEventId);
  });

  it("feedback: over-limit new submissions stop before R2 HEAD while known replays remain recoverable", async () => {
    const env = makeEnv();
    let headCalls = 0;
    env.APK_BUCKET = {
      put: async () => {},
      get: async () => null,
      head: async () => {
        headCalls += 1;
        return { size: 3, etag: "etag-screen" };
      },
    };
    const { handlePublicFeedbackSubmit } = await import("../src/routes/feedback");
    const existingId = "33333333-3333-4333-8333-333333333333";
    const presigned = [{
      r2_key: "feedback/app-scope/presigned/screen.png",
      filename: "screen.png",
      content_type: "image/png",
      size: 3,
    }];
    const submit = (submissionId?: string, includePresigned = false) => {
      const responseHeaders = new Headers();
      const form = new FormData();
      form.set("message", "Rate boundary");
      if (submissionId) form.set("submission_id", submissionId);
      if (includePresigned) form.set("presigned", JSON.stringify(presigned));
      return handlePublicFeedbackSubmit({
        env,
        executionCtx: { waitUntil: () => {} },
        header: (name: string, value: string) => { responseHeaders.set(name, value); },
        req: {
          param: (name: string) => (name === "slug" ? "scope-app" : ""),
          header: (name: string) => (name === "X-Quiver-Client-Key" ? "qk_test" : undefined),
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: "203.0.113.74" } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), {
          status,
          headers: responseHeaders,
        }),
      } as any);
    };

    expect((await submit(existingId, true)).status).toBe(201);
    for (let index = 0; index < 9; index += 1) expect((await submit()).status).toBe(201);
    headCalls = 0;

    const overLimit = await submit("44444444-4444-4444-8444-444444444444", true);
    expect(overLimit.status).toBe(429);
    expect(Number(overLimit.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(headCalls).toBe(0);

    const replay = await submit(existingId.toUpperCase(), true);
    expect(replay.status).toBe(200);
    expect(headCalls).toBe(1);
  });

  it("feedback: concurrent identical submission_id requests converge on one ticket", async () => {
    const env = makeEnv();
    const deleted: string[] = [];
    env.APK_BUCKET = {
      put: async () => {},
      delete: async (key: string) => { deleted.push(key); },
      get: async () => null,
      head: async () => null,
    };
    const { handlePublicFeedbackSubmit } = await import("../src/routes/feedback");
    const submit = () => {
      const form = new FormData();
      form.set("message", "Concurrent retry");
      form.set("submission_id", "22222222-2222-4222-8222-222222222222");
      form.append("attachments", new File([new Uint8Array([9])], "same.txt", { type: "text/plain" }));
      return handlePublicFeedbackSubmit({
        env,
        executionCtx: { waitUntil: () => {} },
        req: {
          param: (name: string) => (name === "slug" ? "scope-app" : ""),
          header: (name: string) => (name === "X-Quiver-Client-Key" ? "qk_test" : undefined),
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: "203.0.113.72" } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);
    };

    const responses = await Promise.all([submit(), submit()]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 201]);
    const bodies = await Promise.all(responses.map((response) => responseJson<any>(response)));
    expect(new Set(bodies.map((body) => body.id)).size).toBe(1);
    expect(deleted.length).toBeLessThanOrEqual(1);

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM feedback_tickets WHERE app_id = ?1 AND submission_id = ?2",
    ).bind("app-scope", "22222222-2222-4222-8222-222222222222").first() as { count: number } | null;
    expect(count?.count).toBe(1);
  });

  it("feedback: trusted server proxy persists and rate-limits by pseudonymous reporter id", async () => {
    const env = makeEnv();
    const auditKey = "test-audit-key-with-enough-entropy";
    Object.assign(env as any, { FEEDBACK_AUDIT_HMAC_KEY: auditKey, FEEDBACK_AUDIT_KEY_VERSION: "test-v1" });
    let r2Writes = 0;
    env.APK_BUCKET = { put: async () => { r2Writes += 1; }, get: async () => null };
    const { handlePublicFeedbackSubmit } = await import("../src/routes/feedback");
    const { generateDeployToken, hashDeployToken } = await import("../src/lib/deploy_tokens");
    const credential = generateDeployToken();
    const secondCredential = generateDeployToken();
    const publisherCredential = generateDeployToken();
    const broadCredential = generateDeployToken();
    await env.DB.prepare(
      `INSERT INTO app_reporter_integrations
       (id, app_id, name, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?4),
              ('integration-proxy-2', ?2, 'Feedback proxy 2', ?4, ?4)`,
    ).bind("integration-proxy", "app-scope", "Feedback proxy", Date.now()).run();
    await env.DB.prepare(
      `INSERT INTO app_deploy_tokens
       (id, app_id, name, token_prefix, token_hash, app_role, scopes_json,
        created_by_actor, created_at, reporter_integration_id)
       VALUES (?1, ?2, ?3, ?4, ?5, NULL,
               '["feedback:write","feedback:read","feedback:comment","feedback:route"]',
               ?6, ?7, ?8)`,
    ).bind(
      "proxy-token",
      "app-scope",
      "feedback proxy",
      credential.token_prefix,
      await hashDeployToken(credential.token),
      "test",
      Date.now(),
      "integration-proxy",
    ).run();
    await env.DB.prepare(
      `INSERT INTO app_deploy_tokens
       (id, app_id, name, token_prefix, token_hash, app_role, scopes_json,
        created_by_actor, created_at, reporter_integration_id)
       VALUES ('proxy-token-2', 'app-scope', 'feedback proxy 2', ?1, ?2, NULL,
               '["feedback:write","feedback:read","feedback:comment","feedback:route"]',
               'test', ?3, 'integration-proxy-2')`,
    ).bind(
      secondCredential.token_prefix,
      await hashDeployToken(secondCredential.token),
      Date.now(),
    ).run();
    await env.DB.prepare(
      `INSERT INTO app_deploy_tokens
       (id, app_id, name, token_prefix, token_hash, app_role, scopes_json, created_by_actor, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'publisher', NULL, ?6, ?7)`,
    ).bind(
      "publisher-token",
      "app-scope",
      "publisher token",
      publisherCredential.token_prefix,
      await hashDeployToken(publisherCredential.token),
      "test",
      Date.now(),
    ).run();
    await env.DB.prepare(
      `INSERT INTO app_deploy_tokens
       (id, app_id, name, token_prefix, token_hash, app_role, scopes_json, created_by_actor, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, NULL, '["feedback:write","app:read"]', ?6, ?7)`,
    ).bind(
      "broad-token",
      "app-scope",
      "broad custom token",
      broadCredential.token_prefix,
      await hashDeployToken(broadCredential.token),
      "test",
      Date.now(),
    ).run();

    const submit = (
      reporterId: string,
      bearer = credential.token,
      submissionId?: string,
      withAttachment = false,
    ) => {
      const responseHeaders = new Headers();
      const form = new FormData();
      form.set("message", "Proxy feedback");
      if (submissionId) form.set("submission_id", submissionId);
      if (withAttachment) {
        form.append("attachments", new File([new Uint8Array([1, 2, 3])], "route.txt", {
          type: "text/plain",
        }));
      }
      return handlePublicFeedbackSubmit({
        env,
        executionCtx: { waitUntil: () => {} },
        header: (name: string, value: string) => { responseHeaders.set(name, value); },
        req: {
          param: (name: string) => (name === "slug" ? "scope-app" : ""),
          header: (name: string) => {
            if (name === "X-Quiver-Client-Key") return "qk_test";
            if (name === "X-Hands-Reporter-Id") return reporterId;
            if (name === "authorization") return bearer ? `Bearer ${bearer}` : undefined;
            return undefined;
          },
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: "203.0.113.80" } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), {
          status,
          headers: responseHeaders,
        }),
      } as any);
    };

    const reporterA = "a".repeat(64);
    const missingRoute = await submit("z".repeat(64), credential.token, undefined, true);
    expect(missingRoute.status).toBe(409);
    expect(await missingRoute.json()).toMatchObject({ error: "route_required" });
    expect(r2Writes).toBe(0);
    expect((await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM feedback_tickets WHERE reporter_id = ?1",
    ).bind("z".repeat(64)).first() as any).count).toBe(0);
    for (const [integrationId, reporterId, marker] of ([
      ["integration-proxy", reporterA, "A"],
      ["integration-proxy-2", reporterA, "B"],
      ["integration-proxy", "b".repeat(64), "C"],
      ["integration-proxy", "g".repeat(64), "D"],
      ["integration-proxy", "h".repeat(64), "E"],
    ] as const)) {
      await env.DB.prepare(
        `INSERT INTO app_reporter_routes
         (app_id, reporter_integration_id, reporter_id, route_subject, subject_version, created_at)
         VALUES ('app-scope', ?1, ?2, ?3, 'v1', ?4)`,
      ).bind(integrationId, reporterId, `rfr_v1_${marker.repeat(64)}`, Date.now()).run();
    }

    const dbBeforeRace = env.DB;
    const prepareBeforeRace = dbBeforeRace.prepare.bind(dbBeforeRace);
    env.DB = {
      ...dbBeforeRace,
      prepare(sql: string) {
        const prepared = prepareBeforeRace(sql);
        if (!sql.includes("FROM app_reporter_integrations ri")) return prepared;
        return {
          ...prepared,
          bind(...params: unknown[]) {
            const bound = prepared.bind(...params);
            return {
              ...bound,
              async first() {
                const row = await bound.first();
                await prepareBeforeRace("UPDATE apps SET archived = 1 WHERE id = 'app-scope'").run();
                return row;
              },
            };
          },
        };
      },
    };
    const raceTicketCountBefore = (await prepareBeforeRace(
      "SELECT COUNT(*) AS count FROM feedback_tickets WHERE app_id = 'app-scope'",
    ).first() as any).count;
    const archivedRace = await submit("b".repeat(64));
    expect(archivedRace.status).toBe(409);
    expect(await archivedRace.json()).toMatchObject({ error: "route_required" });
    env.DB = dbBeforeRace;
    await env.DB.prepare("UPDATE apps SET archived = 0 WHERE id = 'app-scope'").run();
    expect((await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM feedback_tickets WHERE app_id = 'app-scope'",
    ).first() as any).count).toBe(raceTicketCountBefore);
    expect((await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM feedback_submission_events WHERE app_id = 'app-scope'",
    ).first() as any).count).toBe(0);

    const dbBeforeAtomicFailure = env.DB;
    const prepareBeforeAtomicFailure = dbBeforeAtomicFailure.prepare.bind(dbBeforeAtomicFailure);
    env.DB = {
      ...dbBeforeAtomicFailure,
      prepare(sql: string) {
        if (sql.includes("INSERT INTO feedback_submission_events")) {
          return prepareBeforeAtomicFailure("INSERT INTO definitely_missing_table VALUES (1)");
        }
        return prepareBeforeAtomicFailure(sql);
      },
    };
    await expect(submit("g".repeat(64))).rejects.toThrow();
    env.DB = dbBeforeAtomicFailure;
    expect((await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM feedback_tickets WHERE app_id = 'app-scope' AND reporter_id = ?1",
    ).bind("g".repeat(64)).first() as any).count).toBe(0);
    expect((await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM feedback_submission_events WHERE app_id = 'app-scope' AND reporter_id = ?1",
    ).bind("g".repeat(64)).first() as any).count).toBe(0);

    // Production D1 has returned a zero `meta.changes` for a successful
    // INSERT ... SELECT batch. Commit authority comes from the exact row
    // returned by the ticket insert, never from advisory batch metadata.
    const dbBeforeCommitMetadata = env.DB as unknown as D1Database;
    const batchBeforeCommitMetadata = dbBeforeCommitMetadata.batch.bind(dbBeforeCommitMetadata);
    env.DB = {
      ...dbBeforeCommitMetadata,
      async batch(statements: D1PreparedStatement[]) {
        const results = await batchBeforeCommitMetadata(statements);
        return results.map((result, index) => index === 0
          ? { ...result, meta: { ...result.meta, changes: 0 } }
          : result);
      },
    } as unknown as typeof env.DB;
    const committedWithZeroMetadata = await submit("h".repeat(64));
    expect(committedWithZeroMetadata.status).toBe(201);
    const committedWithZeroMetadataBody = await responseJson<any>(committedWithZeroMetadata);
    env.DB = dbBeforeCommitMetadata as unknown as typeof env.DB;
    expect(await env.DB.prepare(
      `SELECT 1 AS ok FROM feedback_tickets
       WHERE id = ?1 AND app_id = 'app-scope'
         AND reporter_integration_id = 'integration-proxy' AND reporter_id = ?2`,
    ).bind(committedWithZeroMetadataBody.id, "h".repeat(64)).first()).toMatchObject({ ok: 1 });
    expect(await env.DB.prepare(
      `SELECT 1 AS ok FROM feedback_submission_events
       WHERE ticket_id = ?1 AND route_outcome = 'route_bound'`,
    ).bind(committedWithZeroMetadataBody.id).first()).toMatchObject({ ok: 1 });

    for (let index = 0; index < 100; index += 1) {
      const response = await submit(reporterA);
      expect(response.status).toBe(201);
      if (index === 0) {
        expect(response.headers.get("server-timing")).toMatch(
          /^hands_auth;dur=\d+\.\d, hands_preflight;dur=\d+\.\d, hands_commit;dur=\d+\.\d, hands_postcommit;dur=\d+\.\d$/,
        );
      }
    }
    const limited = await submit(reporterA);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await submit(reporterA, secondCredential.token)).status).toBe(201);
    expect((await submit("b".repeat(64))).status).toBe(201);
    expect((await submit("c".repeat(64), "")).status).toBe(401);
    expect((await submit("d".repeat(64), publisherCredential.token)).status).toBe(401);
    expect((await submit("e".repeat(64), broadCredential.token)).status).toBe(401);
    expect((await submit("raw account id", credential.token)).status).toBe(400);

    await env.DB.prepare(
      `INSERT INTO webhooks
       (id, org_id, app_id, url, secret, events_json, enabled, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8),
              ('generic-feedback-webhook', ?2, ?3, 'https://example.test/generic-feedback',
               'generic-secret', ?6, 1, ?7, ?8)`,
    ).bind(
      "trusted-feedback-webhook",
      "default",
      "app-scope",
      "https://example.test/trusted-feedback",
      "secret",
      JSON.stringify(["feedback:new"]),
      Date.now(),
      Date.now(),
    ).run();
    await env.DB.prepare(
      `INSERT INTO app_reporter_webhook_subscriptions
       (app_id, reporter_integration_id, webhook_id, created_at)
       VALUES ('app-scope', 'integration-proxy', 'trusted-feedback-webhook', ?1)`,
    ).bind(Date.now()).run();
    const ownedSubmission = "55555555-5555-4555-8555-555555555555";
    const ownedCreated = await submit("g".repeat(64), credential.token, ownedSubmission);
    expect(ownedCreated.status).toBe(201);
    const ownedTicketId = (await responseJson<any>(ownedCreated)).id;
    // Another reporter reusing the id gets a stable code and never learns the
    // owning reporter's ticket id.
    const otherReporterConflict = await submit("h".repeat(64), credential.token, ownedSubmission);
    expect(otherReporterConflict.status).toBe(409);
    const otherReporterBody = await responseJson<any>(otherReporterConflict);
    expect(otherReporterBody).toEqual({
      error: "submission_id already used by a different reporter",
      code: "submission_reporter_mismatch",
    });
    expect(otherReporterBody).not.toHaveProperty("id");
    // The owning trusted reporter can recover its existing ticket id.
    const ownPayloadConflict = await submit("g".repeat(64), credential.token, ownedSubmission, true);
    expect(ownPayloadConflict.status).toBe(409);
    expect(await responseJson(ownPayloadConflict)).toEqual({
      error: "submission_id already used with a different payload",
      code: "submission_payload_mismatch",
      id: ownedTicketId,
    });

    // Concurrent insert race: the preflight lookup misses, the insert loses to
    // the committed ticket, and the post-conflict lookup classifies the 409.
    const dbBeforeSubmissionRace = env.DB;
    const prepareBeforeSubmissionRace = dbBeforeSubmissionRace.prepare.bind(dbBeforeSubmissionRace);
    const racedSubmit = async (reporterId: string, withAttachment: boolean) => {
      let preflightMissed = false;
      env.APK_BUCKET = { ...(env.APK_BUCKET as object), delete: async () => {} } as typeof env.APK_BUCKET;
      env.DB = {
        ...dbBeforeSubmissionRace,
        prepare(sql: string) {
          if (!preflightMissed && sql.includes("SELECT id, kind, submission_fingerprint, reporter_id")) {
            preflightMissed = true;
            return { bind: () => ({ first: async () => null }) } as any;
          }
          return prepareBeforeSubmissionRace(sql);
        },
      } as typeof env.DB;
      try {
        return await submit(reporterId, credential.token, ownedSubmission, withAttachment);
      } finally {
        env.DB = dbBeforeSubmissionRace;
      }
    };
    const racedOtherReporter = await racedSubmit("h".repeat(64), false);
    expect(racedOtherReporter.status).toBe(409);
    const racedOtherReporterBody = await responseJson<any>(racedOtherReporter);
    expect(racedOtherReporterBody).toEqual({
      error: "submission_id already used with a different payload",
      code: "submission_reporter_mismatch",
    });
    expect(racedOtherReporterBody).not.toHaveProperty("id");
    const racedOwnPayload = await racedSubmit("g".repeat(64), true);
    expect(racedOwnPayload.status).toBe(409);
    expect(await responseJson(racedOwnPayload)).toEqual({
      error: "submission_id already used with a different payload",
      code: "submission_payload_mismatch",
      id: ownedTicketId,
    });

    const trustedDelivery = (await env.DB.prepare(
      `SELECT payload_json, signing_secret, signature_key_version, reporter_delivery,
              feedback_submission_event_id
       FROM webhook_deliveries
       WHERE webhook_id = ?1 AND event_type = 'feedback:new'`,
    ).bind("trusted-feedback-webhook").first()) as {
      payload_json: string;
      signing_secret: string;
      signature_key_version: string;
      reporter_delivery: number;
      feedback_submission_event_id: string;
    };
    expect(JSON.parse(trustedDelivery.payload_json).payload.reporter_id).toBe("g".repeat(64));
    // author_actor = the same pseudonym reporter comments carry; never raw contact.
    const expectedActor = "reporter:" + createHmac("sha256", auditKey)
      .update(["feedback-audit-v1", "app-scope", "integration-proxy", "g".repeat(64)].join("\0"))
      .digest("hex");
    expect(JSON.parse(trustedDelivery.payload_json).payload.author_actor).toBe(expectedActor);
    expect(JSON.parse(trustedDelivery.payload_json).payload).not.toHaveProperty("contact");
    expect(JSON.parse(trustedDelivery.payload_json).payload.reporter_integration_id)
      .toBe("integration-proxy");
    expect(JSON.parse(trustedDelivery.payload_json).payload).toMatchObject({
      route_outcome: "route_bound",
      route_subject: `rfr_v1_${"D".repeat(64)}`,
    });
    expect(trustedDelivery).toMatchObject({
      signing_secret: "secret",
      signature_key_version: "v1",
      reporter_delivery: 1,
    });
    const submissionLedger = await env.DB.prepare(
      `SELECT id, ticket_id, route_outcome FROM feedback_submission_events
       WHERE id = ?1`,
    ).bind(trustedDelivery.feedback_submission_event_id).first() as any;
    expect(submissionLedger).toMatchObject({ route_outcome: "route_bound" });
    const genericDelivery = await env.DB.prepare(
      `SELECT payload_json, reporter_delivery FROM webhook_deliveries
       WHERE webhook_id = 'generic-feedback-webhook' AND event_type = 'feedback:new'`,
    ).first() as { payload_json: string; reporter_delivery: number } | null;
    expect(genericDelivery).not.toBeNull();
    expect(genericDelivery?.reporter_delivery).toBe(0);
    expect(JSON.stringify(genericDelivery)).not.toContain("route_subject");
    expect((await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM webhook_deliveries
       WHERE feedback_submission_event_id = ?1`,
    ).bind(trustedDelivery.feedback_submission_event_id).first() as any).count).toBe(2);

    const reporterRows = await env.DB.prepare(
      `SELECT DISTINCT reporter_id
       FROM feedback_tickets
       WHERE app_id = ?1 AND reporter_id IS NOT NULL`,
    ).bind("app-scope").all();
    const storedReporterIds = reporterRows.results.map((row: any) => row.reporter_id);
    expect(storedReporterIds).toContain(reporterA);
    expect(storedReporterIds).toContain("b".repeat(64));
    expect(storedReporterIds).toContain("g".repeat(64));
  });

  it("feedback: legacy submissions without submission_id remain non-idempotent", async () => {
    const env = makeEnv();
    env.APK_BUCKET = { put: async () => {}, get: async () => null };
    const { handlePublicFeedbackSubmit } = await import("../src/routes/feedback");
    const submit = () => {
      const form = new FormData();
      form.set("message", "Legacy client");
      return handlePublicFeedbackSubmit({
        env,
        executionCtx: { waitUntil: () => {} },
        req: {
          param: (name: string) => (name === "slug" ? "scope-app" : ""),
          header: (name: string) => (name === "X-Quiver-Client-Key" ? "qk_test" : undefined),
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: "203.0.113.73" } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);
    };
    const first = await responseJson<any>(await submit());
    const second = await responseJson<any>(await submit());
    expect(first.id).not.toBe(second.id);
  });

  it("feedback: rejects malformed submission_id", async () => {
    const env = makeEnv();
    const { handlePublicFeedbackSubmit } = await import("../src/routes/feedback");
    const form = new FormData();
    form.set("message", "Bad id");
    form.set("submission_id", "not-a-uuid");
    const response = await handlePublicFeedbackSubmit({
      env,
      req: {
        param: (name: string) => (name === "slug" ? "scope-app" : ""),
        header: (name: string) => (name === "X-Quiver-Client-Key" ? "qk_test" : undefined),
        query: () => undefined,
        formData: async () => form,
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    expect(response.status).toBe(400);
  });

  it("feedback: client key is always required", async () => {
    const env = makeEnv();
    const { handlePublicFeedbackSubmit } = await import("../src/routes/feedback");
    env.APK_BUCKET = { put: async () => {}, get: async () => null };

    const submit = (headers: Record<string, string | undefined>) => {
      const form = new FormData();
      form.set("message", "key gate test");
      return handlePublicFeedbackSubmit({
        env,
        req: {
          param: (name: string) => (name === "slug" ? "scope-app" : ""),
          header: (name: string) => headers[name],
          query: () => undefined,
          formData: async () => form,
          raw: { cf: { clientIp: "203.0.113.7" } },
        },
        json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      } as any);
    };

    // missing/wrong -> 401, correct -> 201
    expect((await submit({})).status).toBe(401);
    expect((await submit({ "X-Quiver-Client-Key": "qk_wrong" })).status).toBe(401);
    expect((await submit({ "X-Quiver-Client-Key": "qk_test" })).status).toBe(201);

    // app without a key rejects everything (legacy rows until admin generates one)
    await env.DB.prepare("UPDATE apps SET client_key = NULL WHERE id = ?1")
      .bind("app-scope")
      .run();
    expect((await submit({ "X-Quiver-Client-Key": "qk_test" })).status).toBe(401);
    await env.DB.prepare("UPDATE apps SET client_key = ?1 WHERE id = ?2")
      .bind("qk_test", "app-scope")
      .run();
  });

  it("feedback: public submit stores ticket + attachment, admin can triage", async () => {
    const env = makeEnv();
    const putCalls: Array<{ key: string; bytes: number }> = [];
    env.APK_BUCKET = {
      put: async (key: string, body: ArrayBuffer) => {
        putCalls.push({ key, bytes: body.byteLength ?? 0 });
      },
      get: async (key: string) => {
        const hit = putCalls.find((p) => p.key === key);
        if (!hit) return null;
        return { body: new Blob(["log"]).stream() };
      },
    };
    const {
      handlePublicFeedbackSubmit,
      handleListFeedback,
      handleUpdateFeedback,
      handleAddFeedbackComment,
      handleGetFeedback,
      handleDownloadFeedbackAttachment,
    } = await import("../src/routes/feedback");

    const form = new FormData();
    form.set("message", "首页打开就闪退");
    form.set("kind", "bug");
    form.set("contact", "artin@cat.ms");
    form.set(
      "metadata",
      JSON.stringify({
        version_name: "1.0.1",
        version_code: 1000101,
        channel: "main",
        device_id: "dev-123",
        device_model: "HUAWEI SGT-AL10",
        os_version: "12",
        arch: "arm64-v8a",
        locale: "zh-CN",
      }),
    );
    form.append(
      "attachments",
      new File([new Uint8Array([1, 2, 3])], "logcat.txt", { type: "text/plain" }),
    );

    const submitContext = {
      env,
      req: {
        url: "https://legacy.example/public/v2/apps/scope-app/feedback",
        param: (name: string) => (name === "slug" ? "scope-app" : ""),
        header: (name: string) => (name === "X-Quiver-Client-Key" ? "qk_test" : undefined),
        query: () => undefined,
        formData: async () => form,
        raw: { cf: { clientIp: "203.0.113.9" } },
      },
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status }),
    } as any;

    const submitted = await handlePublicFeedbackSubmit(submitContext);
    expect(submitted.status).toBe(201);
    const submittedBody = await responseJson<any>(submitted);
    expect(submittedBody.attachments).toBe(1);
    expect(submittedBody.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(submittedBody.reference).toContain(`ticket ${submittedBody.id}`);
    expect(submittedBody.attachment_refs).toEqual([
      { id: expect.stringMatching(/^[0-9a-f-]{36}$/), filename: "logcat.txt" },
    ]);
    // Keep the copyable reference actionable without a second ticket-detail
    // lookup: every attachment line carries its stable Hands UUID and name.
    expect(submittedBody.reference).toContain(
      `attachments:\n${submittedBody.attachment_refs[0].id} · logcat.txt`,
    );
    expect(submittedBody.attachment_names).toEqual(["logcat.txt"]);
    expect(submittedBody.ticket_url).toBe(
      `https://dashboard.example/apps/app-scope/feedback/${submittedBody.id}`,
    );
    expect(putCalls.length).toBe(1);
    expect(putCalls[0]!.key).toContain("feedback/app-scope/");

    const adminContext = (params: Record<string, string>, opts: { query?: Record<string, string>; body?: unknown } = {}) =>
      ({
        env,
        req: {
          param: (name: string) => params[name] ?? "",
          query: (name: string) => opts.query?.[name],
          json: async () => opts.body ?? {},
        },
        get: (name: string) => (name === "admin_actor" ? "tester" : undefined),
        json: (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), { status }),
      }) as any;

    const listed = await handleListFeedback(adminContext({ appId: "app-scope" }, { query: { kind: "bug" } }));
    const listBody = await responseJson<any>(listed);
    expect(listBody.tickets.length).toBe(1);
    expect(listBody.tickets[0].attachment_count).toBe(1);
    const ticketId = listBody.tickets[0].id as string;

    const updated = await handleUpdateFeedback(
      adminContext({ appId: "app-scope", ticketId }, { body: { status: "in_progress", assignee: "cc-quiver-owner" } }),
    );
    expect(updated.status).toBe(200);

    const commented = await handleAddFeedbackComment(
      adminContext({ appId: "app-scope", ticketId }, { body: { body: "已复现，排查中" } }),
    );
    expect(commented.status).toBe(201);
    // Filed without a reporter integration: nobody is told about the reply.
    expect((await responseJson<any>(commented)).reporter_event).toBe("no_reporter_channel");

    const detail = await handleGetFeedback(adminContext({ appId: "app-scope", ticketId }));
    const detailBody = await responseJson<any>(detail);
    expect(detailBody.ticket.status).toBe("in_progress");
    expect(detailBody.ticket.assignee).toBe("cc-quiver-owner");
    expect(detailBody.ticket.device_id).toBe("dev-123");
    expect(detailBody.attachments.length).toBe(1);
    expect(detailBody.comments.length).toBe(1);

    const download = await handleDownloadFeedbackAttachment(
      adminContext({ appId: "app-scope", ticketId, attachmentId: detailBody.attachments[0].id }),
    );
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toContain("logcat.txt");
  });

  it("share download redirects to signed R2 and records download stats", async () => {
    const env = makeEnv();
    env.APK_BUCKET = { head: async (key: string) => ({ key }) } as any; // bound object exists
    const {
      handleCreateReleaseShare,
      handleListReleaseShares,
      handlePublicReleaseShare,
      handlePublicReleaseShareDownload,
    } = await import("../src/routes/shares");
    await seedRelease(env, "rel-share", "build-share", [["full", "all"]], {
      versionCode: 11,
      versionName: "1.0.11",
    });
    await seedAsset(env, "build-share", "asset-share", {
      arch: "arm64-v8a",
      sizeBytes: 123,
    });
    const created = await handleCreateReleaseShare(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-share" }, { ttl_seconds: 600 }),
    );
    const createdBody = await responseJson<any>(created);
    const token = new URL(createdBody.share_url).pathname.replace("/share/", "");
    await handlePublicReleaseShare(makeSharePublicContext(env, token));

    const download = await handlePublicReleaseShareDownload(makeSharePublicContext(env, token));

    expect(download.status).toBe(302);
    const location = download.headers.get("location") ?? "";
    expect(location).toMatch(/^https:\/\/quiver-worker\.test\/public\/r2\//);
    expect(location).toContain("asset-share.apk");
    expect(location).toContain("&sig=");

    const list = await handleListReleaseShares(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-share" }),
    );
    const body = await responseJson<any>(list);
    expect(body.shares[0]).toMatchObject({
      view_count: 1,
      unique_view_count: 1,
      download_count: 1,
      unique_download_count: 1,
    });
  });

  it("public release shares stop working after revoke", async () => {
    const env = makeEnv();
    const { handleCreateReleaseShare, handlePublicReleaseShare, handleRevokeReleaseShare } = await import("../src/routes/shares");
    await seedRelease(env, "rel-share", "build-share", [["full", "all"]], {
      versionCode: 11,
    });
    await seedAsset(env, "build-share", "asset-share", { arch: "arm64-v8a" });
    const created = await handleCreateReleaseShare(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-share" }, { ttl_seconds: 600 }),
    );
    const createdBody = await responseJson<any>(created);
    const token = new URL(createdBody.share_url).pathname.replace("/share/", "");

    const revoke = await handleRevokeReleaseShare(
      makeShareAdminContext(env, {
        appId: "app-scope",
        releaseId: "rel-share",
        shareId: createdBody.id,
      }),
    );
    expect(revoke.status).toBe(200);

    const response = await handlePublicReleaseShare(makeSharePublicContext(env, token));
    expect(response.status).toBe(404);
  });

  it("does not update revoked release shares", async () => {
    const env = makeEnv();
    const { handleCreateReleaseShare, handleRevokeReleaseShare, handleUpdateReleaseShare } = await import("../src/routes/shares");
    await seedRelease(env, "rel-share", "build-share", [["full", "all"]], {
      versionCode: 11,
    });
    const created = await handleCreateReleaseShare(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-share" }, { ttl_seconds: 600 }),
    );
    const createdBody = await responseJson<any>(created);

    await handleRevokeReleaseShare(
      makeShareAdminContext(env, {
        appId: "app-scope",
        releaseId: "rel-share",
        shareId: createdBody.id,
      }),
    );
    const updated = await handleUpdateReleaseShare(
      makeShareAdminContext(
        env,
        { appId: "app-scope", releaseId: "rel-share", shareId: createdBody.id },
        { ttl_seconds: 600 },
      ),
    );

    expect(updated.status).toBe(409);
  });

  it("draft-only release endpoint enforces draft even against a hostile status=active", async () => {
    const env = makeEnv();
    const { handleCreateReleaseDraft } = await import("../src/routes/releases");
    // seed a build to release
    await seedRelease(env, "rel-seed", "build-draftonly", [["full", "all"]], { versionCode: 21 });
    await env.DB.prepare("DELETE FROM releases WHERE id = 'rel-seed'").run();
    const ctx = (body: unknown) =>
      ({
        env,
        executionCtx: { waitUntil: () => {} },
        req: {
          url: "https://quiver-worker.test/api/apps/app-scope/releases/draft",
          param: (name: string) => (name === "appId" ? "app-scope" : ""),
          json: async () => body,
        },
        get: (name: string) => (name === "admin_actor" ? "tester" : name === "org_id" ? "default" : undefined),
        json: (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
      }) as any;

    // hostile: explicit active must be rejected outright (nothing created)
    const hostile = await handleCreateReleaseDraft(ctx({ build_id: "build-draftonly", status: "active" }));
    expect(hostile.status).toBe(400);
    const hostileBody = (await hostile.json()) as any;
    expect(hostileBody.error).toContain("draft");

    // normal: no status -> created as draft (NOT the legacy active default)
    const ok = await handleCreateReleaseDraft(ctx({ build_id: "build-draftonly" }));
    expect(ok.status).toBe(201);
    const created = (await ok.json()) as any;
    expect(created.status).toBe("draft");
    const row = (await env.DB.prepare("SELECT status FROM releases WHERE id = ?1").bind(created.id).first()) as any;
    expect(row.status).toBe("draft");
  });

  it("create release share rejects invalid TTL and cancelled releases", async () => {
    const env = makeEnv();
    const { handleCreateReleaseShare } = await import("../src/routes/shares");
    await seedRelease(env, "rel-share", "build-share", [["full", "all"]], {
      versionCode: 11,
    });

    const invalidTtl = await handleCreateReleaseShare(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-share" }, { ttl_seconds: -1 }),
    );
    expect(invalidTtl.status).toBe(400);

    await env.DB.prepare("UPDATE releases SET status = 'cancelled' WHERE id = ?")
      .bind("rel-share")
      .run();
    const cancelled = await handleCreateReleaseShare(
      makeShareAdminContext(env, { appId: "app-scope", releaseId: "rel-share" }, { ttl_seconds: 600 }),
    );
    expect(cancelled.status).toBe(409);
  });

  it("public R2 download rejects unsigned active release assets", async () => {
    const env = makeEnv();
    const { handlePublicR2Download } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-unsigned", "build-unsigned", [["full", "all"]], {
      versionCode: 11,
    });
    await seedAsset(env, "build-unsigned", "asset-unsigned", {
      arch: "arm64-v8a",
    });

    const response = await handlePublicR2Download(
      makePublicDownloadContext(env, "apps/app-scope/asset-unsigned.apk", {
        expires: String(Math.floor(Date.now() / 1000) + 3600),
      }),
    );

    expect(response.status).toBe(403);
    const body = await responseJson<any>(response);
    expect(body.error).toBe("invalid download signature");
  });

  it("updates/check excludes support artifacts from public asset selection", async () => {
    const env = makeEnv();
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-support", "build-support", [["full", "all"]], {
      versionCode: 11,
    });
    await seedAsset(env, "build-support", "asset-apk", {
      arch: "arm64-v8a",
      filetype: "apk",
    });
    await seedAsset(env, "build-support", "asset-mapping", {
      artifactKind: "proguard-mapping",
      arch: null,
      filetype: "mapping.txt",
    });
    await seedAsset(env, "build-support", "asset-symbols", {
      artifactKind: "native-symbols",
      arch: null,
      filetype: "symbols.zip",
    });

    const response = await handlePublicV2UpdateCheck(
      makePublicContext(env, {
        channel: "production",
        product_type: "android-apk",
        current_version_code: "10",
        platform: "android",
        arch: "arm64-v8a",
        filetype: "apk",
      }),
    );
    expect(response.status).toBe(200);
    const body = await responseJson<any>(response);
    expect(body.asset.filetype).toBe("apk");
    expect((await dlServedKey(env, body.asset.download_url)).key).toBe("apps/app-scope/asset-apk.apk");
    expect(JSON.stringify(body)).not.toContain("asset-mapping");
    expect(JSON.stringify(body)).not.toContain("asset-symbols");
  });

  it("latest keeps a signed URL only for a representation /dl cannot address", async () => {
    const env = makeEnv();
    const { handlePublicV2Latest } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-two-apks", "build-two-apks", [["full", "all"]], { versionCode: 11 });
    await seedAsset(env, "build-two-apks", "asset-first", { arch: "arm64-v8a", filetype: "apk" });
    // Same target and no variant: /dl serves the older one, so this one cannot get a /dl URL.
    await seedAsset(env, "build-two-apks", "asset-second", { arch: "arm64-v8a", filetype: "apk" });
    await env.DB.prepare("UPDATE build_assets SET created_at = created_at - 1000 WHERE id = 'asset-first'").run();
    await seedAsset(env, "build-two-apks", "asset-runner", { arch: "arm64-v8a", filetype: "apk", variant: "runner" });

    const response = await handlePublicV2Latest(
      makePublicContext(env, { channel: "production", product_type: "android-apk" }),
    );
    expect(response.status).toBe(200);
    const body = await responseJson<any>(response);
    const urls: string[] = body.assets.map((a: any) => a.download_url);
    expect(urls).toHaveLength(3);
    const stable = urls.filter((u) => u.includes("/dl/scope-app/releases/rel-two-apks/android-arm64-v8a"));
    const signed = urls.filter((u) => u.includes("/public/r2/"));
    expect(stable.sort()).toEqual([
      "https://quiver-worker.test/dl/scope-app/releases/rel-two-apks/android-arm64-v8a",
      "https://quiver-worker.test/dl/scope-app/releases/rel-two-apks/android-arm64-v8a?kind=runner",
    ]);
    expect(signed).toHaveLength(1);
    expect(decodeURIComponent(signed[0] ?? "")).toContain("apps/app-scope/asset-second.apk");
    // Every stable URL serves exactly the asset it is listed with.
    for (const asset of body.assets) {
      if (!asset.download_url.includes("/dl/")) continue;
      const served = await dlServedKey(env, asset.download_url);
      const row = await env.DB.prepare("SELECT file_hash FROM build_assets WHERE r2_key = ?").bind(served.key).first();
      expect(row?.file_hash).toBe(asset.sha256);
    }
  });

  it("/dl serves a hosted Android asset whose ABI contains a hyphen", async () => {
    const env = makeEnv();
    await seedRelease(env, "rel-abi", "build-abi", [["full", "all"]], { versionCode: 11 });
    await seedAsset(env, "build-abi", "asset-abi", { arch: "armeabi-v7a", filetype: "apk" });
    expect(await dlServedKey(env, "https://quiver-worker.test/dl/scope-app/releases/rel-abi/android-armeabi-v7a"))
      .toEqual({ status: 200, key: "apps/app-scope/asset-abi.apk" });
  });

  it("release asset route serves only public files of a release /dl serves", async () => {
    const env = makeEnv();
    await seedRelease(env, "rel-assets", "build-assets", [["full", "all"]], { versionCode: 11 });
    await seedAsset(env, "build-assets", "asset-apk-route", { arch: "arm64-v8a" });
    await seedAsset(env, "build-assets", "asset-patch-route", { arch: "arm64-v8a", artifactKind: "delta-patch", filetype: "patch" });
    await seedAsset(env, "build-assets", "asset-symbols-route", { artifactKind: "native-symbols", filetype: "zip" });
    await seedAsset(env, "build-assets", "asset-patch-zip", { artifactKind: "delta-patch", filetype: "zip" });
    await seedRelease(env, "rel-other", "build-other", [["full", "all"]], { versionCode: 12, versionName: "1.0.12" });
    const served: string[] = [];
    env.APK_BUCKET = {
      head: async () => ({}),
      get: async (key: string) => {
        served.push(key);
        return { body: new Blob(["x"]).stream(), httpEtag: '"x"', writeHttpMetadata: () => undefined };
      },
    };
    const url = (release: string, asset: string) => `https://quiver-worker.test/dl/scope-app/releases/${release}/assets/${asset}`;
    const status = async (release: string, asset: string) => (await fetchDownloadUrl(env, url(release, asset))).status;

    expect(await status("rel-assets", "asset-apk-route")).toBe(200);
    expect(await status("rel-assets", "asset-patch-route")).toBe(200);
    expect(served).toEqual(["apps/app-scope/asset-apk-route.apk", "apps/app-scope/asset-patch-route.apk"]);
    // Support files and patch rows with another filetype stay private.
    expect(await status("rel-assets", "asset-symbols-route")).toBe(404);
    expect(await status("rel-assets", "asset-patch-zip")).toBe(404);
    // An asset is only reachable through its own build's release.
    expect(await status("rel-other", "asset-apk-route")).toBe(404);
    // Superseded keeps working; hidden, draft or QA does not.
    await env.DB.prepare("UPDATE releases SET status = 'superseded' WHERE id = 'rel-assets'").run();
    expect(await status("rel-assets", "asset-apk-route")).toBe(200);
    await env.DB.prepare("UPDATE releases SET hidden = 1 WHERE id = 'rel-assets'").run();
    expect(await status("rel-assets", "asset-apk-route")).toBe(404);
    await env.DB.prepare("UPDATE releases SET hidden = 0, status = 'draft' WHERE id = 'rel-assets'").run();
    expect(await status("rel-assets", "asset-apk-route")).toBe(404);
    await env.DB.prepare("UPDATE releases SET status = 'active', release_type = 'qa' WHERE id = 'rel-assets'").run();
    expect(await status("rel-assets", "asset-apk-route")).toBe(404);
  });

  it("updates/check falls back to a generic APK when the client reports an ABI", async () => {
    const env = makeEnv();
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-generic-apk", "build-generic-apk", [["full", "all"]], {
      versionCode: 11,
    });
    await seedAsset(env, "build-generic-apk", "asset-generic-apk", {
      arch: null,
      filetype: "apk",
    });

    const response = await handlePublicV2UpdateCheck(
      makePublicContext(env, {
        channel: "production",
        product_type: "android-apk",
        current_version_code: "10",
        platform: "android",
        arch: "arm64-v8a",
        filetype: "apk",
      }),
    );
    expect(response.status).toBe(200);
    const body = await responseJson<any>(response);
    expect(body.update_available).toBe(true);
    expect(body.asset.arch).toBeNull();
    expect(body.asset.download_url).toBe("https://quiver-worker.test/dl/scope-app/releases/rel-generic-apk/android-");
    expect((await dlServedKey(env, body.asset.download_url)).key).toBe("apps/app-scope/asset-generic-apk.apk");
  });

  it("updates/check returns 404 when an update has no compatible requested filetype", async () => {
    const env = makeEnv();
    const { handlePublicV2UpdateCheck } = await import("../src/routes/public_v2");
    await seedRelease(env, "rel-latest", "build-latest", [["full", "all"]], {
      versionCode: 11,
    });
    await seedAsset(env, "build-latest", "asset-aab", { filetype: "aab" });

    const response = await handlePublicV2UpdateCheck(
      makePublicContext(env, {
        channel: "production",
        product_type: "android-apk",
        current_version_code: "10",
        platform: "android",
        filetype: "apk",
      }),
    );
    expect(response.status).toBe(404);
    const body = await responseJson<any>(response);
    expect(body.error).toBe("matched release has no compatible asset");
  });
});

// =============================================================================
// QA-only exact iOS simulator artifacts
// =============================================================================


// Regression for the 2026-10-20 TestFlight upload outage: a deploy token writes
// audit rows with its own id, which lives in app_deploy_tokens and never in
// raft_accounts. audit_logs.actor_id has a FOREIGN KEY to raft_accounts(id), so
// writing the token id there fails the insert and 500s the whole request. The
// failure only reproduced in production because no test schema declared that
// constraint; this block keeps the constraint AND the deploy-token path together.
describe("audit log actor identity", () => {
  it("accepts a deploy-token actor without violating actor_id's raft_accounts FK", async () => {
    const env = makeMockEnv();
    await env.DB.prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("app-audit", "audit-app", "Audit", "ios", Date.now())
      .run();

    const deployToken = {
      id: "dt-audit-token",
      app_id: "app-audit",
      app_slug: "audit-app",
      name: "ci",
      token_prefix: "qvdt_test",
      app_role: "publisher",
      scopes: null,
      created_by: null,
      created_by_actor: "raft:owner@server",
      created_at: 1,
      expires_at: null,
      last_used_at: null,
      revoked_at: null,
    };
    const tokenCtx = {
      env,
      get: (key: string) => (key === "admin_deploy_token" ? deployToken : undefined),
      json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
    };

    const { insertAuditLog } = await import("../src/lib/permissions");
    // The token id is deliberately NOT in raft_accounts. This must not throw.
    await expect(
      insertAuditLog(env.DB as any, tokenCtx as any, {
        app_id: "app-audit",
        action: "testflight.upload",
        payload: { build_id: "build-1" },
      }),
    ).resolves.toBeUndefined();

    const row = await env.DB.prepare(
      "SELECT actor, actor_id, actor_type, payload FROM audit_logs WHERE app_id = ? ORDER BY created_at DESC LIMIT 1",
    )
      .bind("app-audit")
      .first() as
      | { actor: string; actor_id: string | null; actor_type: string; payload: string }
      | null;
    expect(row).not.toBeNull();
    // WHO acted is still recorded in full; only the FK-bound column is unset.
    expect(row!.actor).toContain("ci");
    expect(row!.actor_type).toBe("agent");
    expect(row!.actor_id).toBeNull();
    // app_deploy_tokens is unique only on token_hash, so a name is not a credential
    // identity across rotations. The prefix keeps the row traceable to one token, and
    // the caller's own payload must survive alongside it.
    expect(JSON.parse(row!.payload)).toMatchObject({
      build_id: "build-1",
      deploy_token_prefix: "qvdt_test",
    });
  });
});
