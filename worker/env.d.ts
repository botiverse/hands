/**
 * Extra secret bindings are not emitted by wrangler types, so declare them
 * explicitly. Non-secret vars still live in wrangler.jsonc.
 */

import "@cloudflare/workers-types";

type GooglePlayCredential = import("./src/lib/google_play_bindings").GooglePlayCredential;

type GooglePlayTracks = Record<"internal" | "closed" | "open" | "production", string>;

type GooglePlayBindingInput = {
  credential: GooglePlayCredential;
  packageName: string;
  tracks: GooglePlayTracks;
};

type GooglePlayAdapterResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      // Mirrors AdapterResult in play-adapter/src/types.ts. Kept in step by the
      // promote route's use of `error.cause`: if the adapter renames or reshapes it,
      // the worker stops compiling instead of silently writing a receipt without it.
      error: { status: number; code: string; message: string; cause?: {
        stage?: string;
        response_shape?: { status: number; body_empty: boolean; json_parsed: boolean };
        provider_cause?: string;
        cause_source?: "structured" | "message";
        provider_identifiers?: { http_code?: number };
        /** sha256 + length of Google's unmatched message, never the text. */
        message_sha256?: string;
        message_length?: number;
        /** play_edit_state_unknown: the adapter's own descriptions of the patterns it tried. */
        tried?: string[];
        /** What Google said, redacted by the adapter (see lib/upstream_error.ts). */
        provider_message?: string;
        provider_http_status?: number;
      } };
    };

/** androidpublisher v3 `Listing`; mirrors PlayListing in play-adapter/src/types.ts. */
type GooglePlayListing = {
  language: string;
  title?: string;
  shortDescription?: string;
  fullDescription?: string;
  video?: string;
};

type GooglePlayStoreListingChange = {
  language: string;
  action: "create" | "update" | "delete" | "unchanged";
  changed_fields: Array<"title" | "shortDescription" | "fullDescription" | "video">;
  before: GooglePlayListing | null;
  after: GooglePlayListing | null;
};

type GooglePlayImageType = import("./src/lib/play_images").PlayImageType;
type GooglePlayAiGeneratedState = import("./src/lib/play_images").PlayAiGeneratedState;

interface GooglePlayAdapterService {
  applySubscriptionProduct?(input: Pick<GooglePlayBindingInput, "credential" | "packageName"> & {
    product: unknown; mode: "dry_run" | "commit"; regionsVersion: string;
  }): Promise<GooglePlayAdapterResult<{
    product_id: string; mode: "dry_run" | "commit"; outcome: "planned" | "committed" | "no_changes" | "failed" | "pending";
    changes: Array<{ resource: string; action: "create" | "update" | "activate" | "unchanged" | "deferred"; before?: unknown; after?: unknown }>;
    completed: string[]; error?: { code: string; message: string };
  }>>;
  readStoreListings(input: Pick<GooglePlayBindingInput, "credential" | "packageName">): Promise<GooglePlayAdapterResult<{
    package_name: string;
    default_language: string | null;
    listings: GooglePlayListing[];
  }>>;
  pushStoreListings(input: Pick<GooglePlayBindingInput, "credential" | "packageName"> & {
    operationId: string;
    mode: "dry_run" | "commit";
    listings: GooglePlayListing[];
    deleteUnlistedLanguages?: boolean;
    changesNotSentForReview?: boolean;
    images?: Array<{
      language: string;
      imageType: GooglePlayImageType;
      images: Array<{ bytes: Uint8Array; sha256: string; contentType: "image/png" | "image/jpeg"; aiGeneratedState?: GooglePlayAiGeneratedState }>;
    }>;
  }): Promise<GooglePlayAdapterResult<{
    edit_id: string;
    package_name: string;
    mode: "dry_run" | "commit";
    outcome: "validated" | "committed" | "no_changes";
    default_language: string | null;
    changes: GooglePlayStoreListingChange[];
    /** Older adapters omit this; Hands then fails a push that carried images. */
    image_changes?: Array<{
      language: string;
      imageType: GooglePlayImageType;
      action: "replace" | "unchanged";
      /** Google's reported sha256 (null when absent or not a digest). */
      before: Array<{ id: string; sha256: string | null }>;
      /** sha256 is Hands' digest of the bytes sent; provider_sha256 is Google's, recorded only. */
      after: Array<{ id: string; sha256: string; provider_sha256: string | null; sha256_match: boolean | null; size_bytes: number; aiGeneratedState: GooglePlayAiGeneratedState | null }>;
      readback?: { count: number; sha256_match: boolean | null };
    }>;
    changes_not_sent_for_review: boolean;
  }>>;
  listTracks(input: Pick<GooglePlayBindingInput, "credential" | "packageName">): Promise<GooglePlayAdapterResult<{ client_email: string; package_name: string; tracks: string[] }>>;
  verifyBinding(input: GooglePlayBindingInput): Promise<GooglePlayAdapterResult<{
    client_email: string;
    package_name: string;
    tracks: GooglePlayTracks;
  }>>;
  listReleaseStates(input: GooglePlayBindingInput & { handsTrack: keyof GooglePlayTracks }): Promise<GooglePlayAdapterResult<Array<{
    releaseName: string; track: string; activeArtifacts: Array<{ versionCode: number }>; releaseLifecycleState: string;
  }>>>;
  readTrackContents?(input: GooglePlayBindingInput & { handsTrack: keyof GooglePlayTracks }): Promise<GooglePlayAdapterResult<Array<{
    name: string | null; status: "draft" | "inProgress" | "halted" | "completed"; version_codes: number[]; user_fraction?: number;
  }>>>;
  readTrackMaximum(input: GooglePlayBindingInput & { handsTrack: keyof GooglePlayTracks }): Promise<
    GooglePlayAdapterResult<{ max_version_code: number }>
  >;
  promote(
    input: GooglePlayBindingInput & {
      handsTrack: keyof GooglePlayTracks;
      versionCode: number;
      expectedSha256: string;
      expectedSize: number;
      rolloutPercent: number;
      operationId: string;
      /** Declared identity of the optional native debug symbols zip. */
      symbols?: { expectedSha256: string; expectedSize: number } | null;
      /** Declared identity of the optional R8/ProGuard mapping.txt (symbolType proguard). */
      mapping?: { expectedSha256: string; expectedSize: number } | null;
      /** Release notes for the new track release, as Play BCP-47 language tags. */
      releaseNotes?: Array<{ language: string; text: string }> | null;
      /** Commit every edit with changesNotSentForReview=true. Omitted = sent for review (unchanged). */
      changesNotSentForReview?: boolean;
      /** Commit the release edit with CANCEL_IN_REVIEW_AND_SUBMIT (withdraws what is in review). */
      cancelInReview?: boolean;
    },
    body: ReadableStream<Uint8Array>,
    symbolsBody: ReadableStream<Uint8Array> | null,
    mappingBody?: ReadableStream<Uint8Array> | null,
  ): Promise<GooglePlayAdapterResult<{
    edit_id: string;
    package_name: string;
    version_code: number;
    track: keyof GooglePlayTracks;
    sha256: string;
    rollout_percent: number;
    /** Older adapters omit these; Hands then records the files/notes as not acknowledged. */
    deobfuscation_files?: Array<{
      symbol_type: "nativeCode" | "proguard";
      sha256: string;
      size_bytes: number;
      uploaded: boolean;
      edit?: "promotion" | "existing_bundle";
      attempt?: "rejected";
      stage?: string;
      error_code?: string;
      http_status?: number;
      provider_reason?: string;
      provider_cause?: string;
      cause_source?: "structured" | "message";
    }>;
    /** false when Play already held this exact bundle and only the track was edited. */
    bundle_uploaded?: boolean;
    /** Returned only by promoteWithPriorMapping after an exact Play bundle check. */
    confirmed_existing_bundle?: boolean;
    release_notes_languages?: string[];
    /** true only when the adapter committed with changesNotSentForReview; older adapters omit it. */
    changes_not_sent_for_review?: boolean;
    /** true only when the adapter committed the release edit with CANCEL_IN_REVIEW_AND_SUBMIT. */
    cancelled_in_review?: boolean;
  }>>;
  /** Separate RPC rejects missing/mismatched bundles rather than uploading without mapping. */
  promoteWithPriorMapping?(
    input: Parameters<GooglePlayAdapterService["promote"]>[0],
    symbolsBody: ReadableStream<Uint8Array> | null,
  ): ReturnType<GooglePlayAdapterService["promote"]>;
  /** Commit an empty edit without changesNotSentForReview (ERROR_IF_IN_REVIEW) after checking bundle + track. */
  sendForReview(input: GooglePlayBindingInput & {
    handsTrack: keyof GooglePlayTracks;
    versionCode: number;
    expectedSha256: string;
    operationId: string;
  }): Promise<GooglePlayAdapterResult<{
    edit_id: string;
    package_name: string;
    version_code: number;
    track: keyof GooglePlayTracks;
    play_track: string;
    sha256: string;
    track_release: { status: string | null; user_fraction: number | null };
    commit: { changes_in_review_behavior: "ERROR_IF_IN_REVIEW"; changes_not_sent_for_review: false };
    lifecycle_before: string | null;
    lifecycle_after: string | null;
  }>>;
  /**
   * Replace the release notes of the track release carrying versionCode; nothing else
   * on the track changes. ERROR_IF_IN_REVIEW commit, then a readback. Optional: an
   * adapter deployed before this RPC does not have it.
   */
  updateReleaseNotes?(input: GooglePlayBindingInput & {
    handsTrack: keyof GooglePlayTracks;
    versionCode: number;
    expectedSha256: string;
    operationId: string;
    releaseNotes: Array<{ language: string; text: string }>;
  }): Promise<GooglePlayAdapterResult<{
    edit_id: string;
    package_name: string;
    version_code: number;
    track: keyof GooglePlayTracks;
    play_track: string;
    sha256: string;
    track_release: { status: string | null; user_fraction: number | null };
    previous_release_notes_languages: string[];
    release_notes_languages: string[];
    commit: { changes_in_review_behavior: "ERROR_IF_IN_REVIEW"; changes_not_sent_for_review: false };
  }>>;
  /**
   * Halt or resume the track release carrying versionCode; only its status and
   * userFraction change. ERROR_IF_IN_REVIEW commit, then a readback. Optional: an
   * adapter deployed before this RPC does not have it.
   */
  setRolloutState?(input: GooglePlayBindingInput & {
    handsTrack: keyof GooglePlayTracks;
    action: "halt" | "resume";
    versionCode: number;
    expectedSha256: string;
    operationId: string;
    rolloutPercent?: number | null;
  }): Promise<GooglePlayAdapterResult<{
    edit_id: string;
    package_name: string;
    version_code: number;
    track: keyof GooglePlayTracks;
    play_track: string;
    sha256: string;
    action: "halt" | "resume";
    before: { status: string | null; user_fraction: number | null };
    after: { status: string | null; user_fraction: number | null };
    serving_version_codes: number[];
    commit: { changes_in_review_behavior: "ERROR_IF_IN_REVIEW"; changes_not_sent_for_review: false };
  }>>;
  /**
   * Upload deobfuscation files for a versionCode Play already holds, in one edit of
   * their own (no track/rollout/bundle change). dry_run: insert, check, delete.
   * commit: insert, check, upload each declared file, commit. Failure deletes the edit.
   */
  uploadDeobfuscation(
    input: Pick<GooglePlayBindingInput, "credential" | "packageName"> & {
      mode: "dry_run" | "commit";
      versionCode: number;
      /** sha256 of the release's AAB; the bundle Play holds for versionCode must match. */
      expectedSha256: string;
      operationId: string;
      mapping?: { expectedSha256: string; expectedSize: number } | null;
      symbols?: { expectedSha256: string; expectedSize: number } | null;
    },
    mappingBody?: ReadableStream<Uint8Array> | null,
    symbolsBody?: ReadableStream<Uint8Array> | null,
  ): Promise<GooglePlayAdapterResult<{
    mode: "dry_run" | "commit";
    edit_id: string;
    package_name: string;
    version_code: number;
    version_on_play: true;
    files: Array<{
      symbol_type: "nativeCode" | "proguard";
      sha256: string;
      size_bytes: number;
      uploaded: boolean;
      edit?: string;
    }>;
    commit: { changes_in_review_behavior: "ERROR_IF_IN_REVIEW"; changes_not_sent_for_review: false } | null;
  }>>;
  /**
   * Play Console statistics exports (read-only, devstorage.read_only token
   * minted inside the adapter). Optional: an adapter deployed before this
   * method existed lacks it, and Hands reports service_unavailable.
   */
  listStatsObjects?(
    input: Pick<GooglePlayBindingInput, "credential" | "packageName"> & {
      bucket: string;
      report: "installs" | "store_performance";
    },
  ): Promise<GooglePlayAdapterResult<{
    bucket: string;
    report: "installs" | "store_performance";
    objects: Array<{ name: string; generation: string; md5_hash: string | null; size: number; updated: string | null }>;
    truncated: boolean;
  }>>;
  readStatsObject?(
    input: Pick<GooglePlayBindingInput, "credential" | "packageName"> & {
      bucket: string;
      name: string;
      generation: string;
      maxBytes: number;
    },
  ): Promise<GooglePlayAdapterResult<{ name: string; generation: string; size: number; bytes: Uint8Array }>>;
  callPlayApi?(
    input: Pick<GooglePlayBindingInput, "credential" | "packageName"> & {
      operationId: string;
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      path: string;
      query?: Record<string, string | string[]> | null;
      body?: unknown;
    },
  ): Promise<GooglePlayAdapterResult<{
    package_name: string;
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    status: number;
    body: unknown;
  }>>;
}

declare global {
  interface Env {
    ADMIN_API_TOKEN?: string;
    RAFT_CLIENT_SECRET?: string;
    /** AES-GCM key used to encrypt the per-installation Raft App Bot key. */
    RAFT_BOT_ENC_KEY?: string;
    RAFT_ORIGIN?: string;
    RAFT_API_ORIGIN?: string;
    /** off | shadow | on (lib/raft_live_role.ts); unset is the code default. */
    RAFT_LIVE_ROLE_MODE?: string;
    RAFT_CLIENT_ID?: string;
    CORS_ALLOWED_ORIGINS?: string;
    BUSINESS_ORIGIN?: string;
    DASHBOARD_ORIGIN?: string;
    SIGNED_URL_SECRET?: string;
    R2_ACCOUNT_ID?: string;
    R2_BUCKET_NAME?: string;
    R2_S3_ENDPOINT?: string;
    R2_S3_ACCESS_KEY_ID?: string;
    R2_S3_SECRET_ACCESS_KEY?: string;
    R2_PRESIGNED_DOWNLOAD_TTL_SECONDS?: string;
    /** Public bucket of public release files (lib/public_downloads.ts); bound in production only. */
    PUBLIC_DOWNLOADS?: R2Bucket;
    /** https origin of PUBLIC_DOWNLOADS' custom domain, e.g. https://cdn.hands.build. Unset: off. */
    PUBLIC_DOWNLOADS_ORIGIN?: string;
    /** `*` or a comma list of `app-slug/channel-slug` whose releases get public copies. */
    PUBLIC_DOWNLOADS_SCOPE?: string;
    /** Download routes kept on signed URLs (lib/downloads.ts DownloadSurface names, comma list). */
    PUBLIC_DOWNLOADS_OFF?: string;
    /** Queue copying a release's files to PUBLIC_DOWNLOADS when it goes live. */
    PUBLIC_DOWNLOADS_QUEUE?: Queue<import("./src/lib/public_downloads").PublicDownloadsQueueMessage>;
    SHARE_STATS_SALT?: string;
    // AES-GCM key material for encrypting per-app App Store Connect .p8 keys
    // (see lib/asc_credentials.ts). Set via `wrangler secret put ASC_CRED_ENC_KEY`.
    ASC_CRED_ENC_KEY?: string;
    /** AES-GCM root secret for per-app AppGallery Connect credential JSON. */
    AGC_CRED_ENC_KEY?: string;
    /** Optional server-side Google OAuth Web client. */
    GOOGLE_PLAY_OAUTH_CLIENT_ID?: string;
    GOOGLE_PLAY_OAUTH_CLIENT_SECRET?: string;
    /** Secret JSON keyring used for app-scoped Google Play credentials. */
    PLAY_CRED_ENC_KEYS?: string;
    /** Active key version within PLAY_CRED_ENC_KEYS. */
    PLAY_CRED_ENC_ACTIVE_KEY_VERSION?: string;
    RAFT_ALLOWED_SERVER_IDS?: string;
    RAFT_ALLOWED_SERVER_SLUGS?: string;
    /** Exact HTTPS app-link callbacks registered for Hands Installer. */
    INSTALLER_REDIRECT_URIS?: string;
    HANDS_ADMIN_ALLOWED_SERVER_IDS?: string;
    FEEDBACK_AUDIT_HMAC_KEY?: string;
    FEEDBACK_AUDIT_KEY_VERSION?: string;
    /** Disabled unless exactly "true"; reporter sessions remain server-only. */
    FEEDBACK_REPORTER_SESSION_ENABLED?: string;
    /** Active version in FEEDBACK_REPORTER_SESSION_KEYS. */
    FEEDBACK_REPORTER_SESSION_ACTIVE_KEY_VERSION?: string;
    /** Secret JSON object containing one or two base64url HMAC keys by version. */
    FEEDBACK_REPORTER_SESSION_KEYS?: string;
    /** Private stateless adapter; only Hands decrypts and supplies app-scoped credentials. */
    PLAY_RELEASE_SERVICE?: GooglePlayAdapterService;
    /** Cloudflare Queue for real-time webhook first attempts (task webhooks-
     * queue). Optional: absent → webhook_deliveries are delivered only by the
     * cron reaper every 5 min. */
    WEBHOOK_QUEUE?: Queue<unknown>;
  }
}

export {};
