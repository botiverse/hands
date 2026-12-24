package build.hands.update.models

import kotlinx.serialization.Serializable

/**
 * Flat SDK-facing response returned by
 * `/public/v2/apps/{slug}/updates/check`.
 *
 * The server resolves release scopes, rollout, version comparison, and APK
 * asset selection. Android only needs to inspect [update_available].
 */
@Serializable
data class UpdateCheckResponse(
    val update_available: Boolean,
    val app: App,
    val channel: String,
    val current_version_code: Long,
    val latest_version_code: Long? = null,
    val latest: LatestUpdate? = null,
    val asset: UpdateAsset? = null,
    val scoped: ScopedRelease? = null,
    val patch: Patch? = null,
    val expires_in: Int? = null,
    val checked_at: Long? = null,
    val dex_metadata: List<DexMetadata>? = null,
) {
    fun requireUpdate(): Pair<LatestUpdate, UpdateAsset>? {
        if (!update_available) return null
        val next = latest ?: return null
        val nextAsset = asset ?: return null
        if (next.version_code <= current_version_code) return null
        return next to nextAsset
    }
}

@Serializable
data class LatestUpdate(
    val build_id: String,
    val version: String,
    val version_code: Long,
    val changelog: String? = null,
    val release_notes: Map<String, String>? = null,
    val force_update: Boolean = false,
    val released_at: Long,
)

@Serializable
data class UpdateAsset(
    val platform: String,
    val arch: String? = null,
    val variant: String? = null,
    val filetype: String,
    val size_bytes: Long,
    /** Optional future-compatible full APK digest; absent on older servers. */
    val sha256: String? = null,
    val download_url: String,
)

/**
 * Optional incremental-update offer. When present, the client MAY reconstruct
 * the target APK by applying [download_url]'s binary patch on top of the
 * currently-installed base APK, instead of downloading the full asset.
 *
 * Purely an optimization: the client falls back to the full download whenever
 * the patch is missing, disabled, invalid, or fails any safety verification.
 *
 *  - [from_version_code] MUST equal the installed version_code (the patch is
 *    built against that exact base APK).
 *  - [algorithm] identifies the delta engine and its compression:
 *    `archive-patcher-v1` (raw), `archive-patcher-v1+gzip` (gzip-wrapped),
 *    `archive-patcher-v1+xz` (xz-wrapped) or `archive-patcher-zucchini-v1+xz`;
 *    the patch bytes are decompressed before applying. Any other value is not
 *    applied.
 *  - [target_sha256] is the SHA-256 (hex) of the full TARGET APK; the client
 *    verifies the reconstructed file against it before installing.
 *  - [from_sha256] is the SHA-256 (hex) of the exact installed APK the patch
 *    applies to (one version code can ship as several APKs, e.g. universal
 *    and arm64-v8a), or null on patches stored without it. When it names
 *    another APK than the installed one, the client does not download the
 *    patch and takes the full APK.
 */
@Serializable
data class Patch(
    val from_version_code: Long,
    val algorithm: String,
    val download_url: String,
    val size_bytes: Long,
    val target_sha256: String? = null,
    val from_sha256: String? = null,
)

/**
 * Dex metadata (`.dm`) made from exactly the offered APK, for Android versions [min_sdk] to
 * [max_sdk] (null: no upper limit). Installed in one session with that APK, Android compiles the
 * app's profiled code at install time.
 */
@Serializable
data class DexMetadata(
    val profile_format: String,
    val min_sdk: Int,
    val max_sdk: Int? = null,
    val download_url: String,
    val size_bytes: Long,
    val sha256: String,
)

@Serializable
data class ScopedRelease(
    val scope_type: String,
    val scope_value: String,
    val release_id: String,
)
