package build.hands.update

import android.app.DownloadManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import build.hands.update.installer.ApkInstaller
import build.hands.update.installer.DownloadState
import build.hands.update.installer.dexMetadataForSdk
import build.hands.update.internal.DeltaUpdater
import build.hands.update.internal.HandsClient
import build.hands.update.internal.InstalledApkHash
import build.hands.update.models.LatestUpdate
import build.hands.update.models.Patch
import build.hands.update.models.UpdateAsset
import build.hands.update.models.UpdateCheckResponse
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext
import java.io.Closeable
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

internal const val DOWNLOAD_COMPLETED_SENDER_PERMISSION =
    "android.permission.SEND_DOWNLOAD_COMPLETED_INTENTS"

/**
 * DownloadManager completion is sent by a privileged package rather than the
 * system UID on some Android builds. The receiver must therefore be exported,
 * while the signature sender permission prevents third-party spoofing.
 */
internal fun downloadReceiverRegistrationFlags(sdkInt: Int): Int? =
    if (sdkInt >= Build.VERSION_CODES.TIRAMISU) Context.RECEIVER_EXPORTED else null

private fun Context.registerDownloadReceiver(
    receiver: BroadcastReceiver,
    filter: IntentFilter,
) {
    registerDownloadReceiverForSdk(
        sdkInt = Build.VERSION.SDK_INT,
        registerLegacy = { senderPermission ->
            @Suppress("DEPRECATION")
            registerReceiver(receiver, filter, senderPermission, null)
        },
        registerModern = { senderPermission, flags ->
            registerReceiver(receiver, filter, senderPermission, null, flags)
        },
    )
}

internal fun registerDownloadReceiverForSdk(
    sdkInt: Int,
    registerLegacy: (senderPermission: String) -> Unit,
    registerModern: (senderPermission: String, flags: Int) -> Unit,
) {
    val flags = downloadReceiverRegistrationFlags(sdkInt)
    if (flags == null) {
        registerLegacy(DOWNLOAD_COMPLETED_SENDER_PERMISSION)
    } else {
        registerModern(DOWNLOAD_COMPLETED_SENDER_PERMISSION, flags)
    }
}

/**
 * High-level entry point for "check if there's a new version on the quiver
 * server, and if so, install it".
 *
 * Typical usage from an Activity:
 *
 * ```kotlin
 * class MainActivity : ComponentActivity() {
 *     private val checker by lazy {
 *         UpdateChecker(
 *             context = applicationContext,
 *             baseUrl = "https://your-quiver-server.workers.dev",
 *             appSlug = "slock-android",
 *             installedVersionCode = BuildConfig.VERSION_CODE.toLong(),
 *         )
 *     }
 *
 *     override fun onStart() {
 *         super.onStart()
 *         checker.checkAndInstall()  // suspends; show progress UI before
 *     }
 * }
 * ```
 *
 * Behavior:
 *  1. Hits `GET /public/v2/apps/{slug}/updates/check`.
 *  2. The server resolves scope/rollout, compares version_code, and picks
 *     one APK asset for this device.
 *  3. If `update_available` is true, queues a download via DownloadManager.
 *  4. Persists the transaction and registers a [BroadcastReceiver] that
 *     reconciles the completed download before opening the package installer.
 *  5. If no update is available, returns silently.
 */
class UpdateChecker @JvmOverloads constructor(
    private val context: Context,
    private val baseUrl: String,
    private val appSlug: String,
    private val installedVersionCode: Long,
    private val channel: String = "main",
    private val productType: String = "android-apk",
    private val platform: String = "android",
    private val arch: String? = null,
    private val client: HandsClient = HandsClient(baseUrl),
    private val installer: ApkInstaller = ApkInstaller(context),
    private val deviceId: String? = null,
    /** Master switch for client-side delta (incremental) update apply. */
    private val deltaApplyEnabled: Boolean = true,
    private val languageTag: String? = null,
    private val eventListener: HandsUpdateEventListener = HandsUpdateEventListener {},
    private val deltaUpdater: DeltaUpdater? = null,
    /**
     * Install the offered dex metadata (`.dm`) with the APK, so Android compiles the app right away.
     * Off by default: Android then shows no "App installed / Open" screen, and the person is left on
     * the home screen when the update finishes.
     */
    private val dexMetadataInstallEnabled: Boolean = false,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val authority = UpdateAuthority(
        packageName = context.packageName,
        baseUrl = baseUrl,
        appSlug = appSlug,
        channel = channel,
        productType = productType,
        platform = platform,
        arch = arch,
    )
    private val commandGate = AuthorityTransactionGate(
        commandMutexes.computeIfAbsent(authority.storageKey()) { Mutex() }
    )
    private val transactionStore = UpdateTransactionStore(context, authority)
    private val effectiveDeltaUpdater: DeltaUpdater by lazy {
        deltaUpdater ?: DeltaUpdater(
            context = context,
            installedVersionCode = installedVersionCode,
            httpClient = HandsClient.defaultClient(),
            installer = installer,
            deltaApplyEnabled = deltaApplyEnabled,
            eventSink = { name, errorCode ->
                emit(name, HandsUpdateState.PATCHING, errorCode = errorCode)
            },
            progressSink = { downloaded, total ->
                PatchProgressRegistry.set(
                    authorityKey,
                    HandsUpdateProgress(downloadedBytes = downloaded, totalBytes = total),
                )
            },
        )
    }
    private val authorityKey = authority.storageKey()
    private val publishedStatus =
        publishedStatuses.computeIfAbsent(authorityKey) { MutableStateFlow(null) }

    /** False while Android blocks this app from installing updates (API 26+). */
    fun canInstallUpdates(): Boolean = installer.canRequestPackageInstalls()

    /**
     * The system screen where a person allows this app to install updates.
     * Show it when a status carries [INSTALL_PERMISSION_REQUIRED], then call
     * [reopenPendingInstaller] when the app is back in the foreground.
     */
    fun installPermissionSettingsIntent(): Intent = installer.installPermissionSettingsIntent()

    /**
     * Live update status for a UI: the reconciled status first, then every
     * change made by any [UpdateChecker] for this app and channel. While a
     * download or patch runs it is re-read every [pollIntervalMillis], so
     * [HandsUpdateStatus.progress] advances. Collect it from a lifecycle-bound
     * scope; it never completes on its own.
     */
    fun statusUpdates(pollIntervalMillis: Long = DEFAULT_POLL_INTERVAL_MS): Flow<HandsUpdateStatus> = flow {
        require(pollIntervalMillis > 0) { "pollIntervalMillis must be positive" }
        var current = liveStatus()
        var seen = publishedStatus.value?.revision ?: 0L
        emit(current)
        while (true) {
            if (isActiveUpdateState(current.state)) {
                delay(pollIntervalMillis)
                current = liveStatus()
                seen = publishedStatus.value?.revision ?: seen
            } else {
                val next = publishedStatus.first { it != null && it.revision > seen }!!
                seen = next.revision
                current = next.status
            }
            emit(current)
        }
    }.distinctUntilChanged(::sameStatusForObservers)

    /** A status read that never waits behind a running patch. */
    private suspend fun liveStatus(): HandsUpdateStatus {
        val record = withContext(Dispatchers.IO) { transactionStore.read() }
        if (record?.state == HandsUpdateState.PATCHING && ActivePatchRegistry.isActive(authorityKey)) {
            return record.status(withContext(Dispatchers.IO) { installedVersionCodeNow() })
                .copy(progress = PatchProgressRegistry.get(authorityKey))
        }
        return status()
    }

    /** Every transaction write goes through here so observers see it. */
    private fun persist(record: UpdateTransactionRecord) {
        transactionStore.write(record)
        val progress = if (record.state == HandsUpdateState.PATCHING) PatchProgressRegistry.get(authorityKey) else null
        publish(record.status(installedVersionCodeNow()).copy(progress = progress))
    }

    private fun publish(status: HandsUpdateStatus) {
        synchronized(publishedStatus) {
            val revision = (publishedStatus.value?.revision ?: 0L) + 1L
            publishedStatus.value = PublishedStatus(revision, status)
        }
    }

    /**
     * Ask Hands whether an update is offered, without starting it. The offer
     * carries release notes picked for [languageTag] and the download size
     * this device would need; [HandsUpdateCheck.status] is the current
     * transaction. Call [install] to start the update.
     */
    suspend fun check(languageTag: String? = this.languageTag): HandsUpdateCheck {
        val requested = normalizedLanguageTag(languageTag)
        val installedSha256 = installedApkSha256()
        val response = client.checkForUpdate(
            slug = appSlug,
            channel = channel,
            currentVersionCode = installedVersionCode,
            productType = productType,
            platform = platform,
            arch = arch,
            deviceId = deviceId ?: withContext(Dispatchers.IO) { HandsDeviceId.get(context) },
            languageTag = requested,
            installedSha256 = installedSha256,
        )
        val offer = updateOffer(response, installedVersionCode, deltaApplyEnabled, requested, installedSha256)
        return HandsUpdateCheck(updateAvailable = offer != null, offer = offer, status = liveStatus())
    }

    /** [check] for Java hosts. Close the result to cancel. */
    @JvmOverloads
    fun checkAsync(
        languageTag: String? = this.languageTag,
        callback: HandsUpdateCallback<HandsUpdateCheck>,
    ): Closeable = scope.deliver(callback) { check(languageTag) }

    /** [install] for Java hosts. Close the result to stop waiting (the update itself goes on). */
    @JvmOverloads
    fun installAsync(
        languageTag: String? = this.languageTag,
        callback: HandsUpdateCallback<HandsUpdateStatus>,
    ): Closeable = scope.deliver(callback) { install(languageTag) }

    /** [status] for Java hosts. */
    fun statusAsync(callback: HandsUpdateCallback<HandsUpdateStatus>): Closeable =
        scope.deliver(callback) { status() }

    /** [reopenPendingInstaller] for Java hosts. */
    fun reopenPendingInstallerAsync(callback: HandsUpdateCallback<HandsUpdateStatus>): Closeable =
        scope.deliver(callback) { reopenPendingInstaller() }

    /**
     * [statusUpdates] for Java hosts: [listener] gets each status on the main
     * thread until the returned handle is closed.
     */
    @JvmOverloads
    fun observeStatus(
        listener: HandsUpdateStatusListener,
        pollIntervalMillis: Long = DEFAULT_POLL_INTERVAL_MS,
    ): Closeable {
        val job = scope.launch {
            statusUpdates(pollIntervalMillis).collect { status ->
                try {
                    listener.onStatus(status)
                } catch (_: Throwable) {
                    // A host listener must not stop observation.
                }
            }
        }
        return Closeable { job.cancel() }
    }

    /** Reconcile the persisted transaction with PackageManager, DownloadManager and disk. */
    suspend fun status(): HandsUpdateStatus = commandGate.run {
        withContext(Dispatchers.IO) {
            reconcileTransaction().also {
                if (staleDownloadSweepDone.compareAndSet(false, true)) {
                    removeStaleSdkDownloads(keepId = transactionStore.read()?.downloadId)
                }
            }
        }
    }

    /**
     * Idempotent install command for host UIs.
     *
     * An active patch/download is left alone. A verified local APK is first
     * reconciled against a fresh authoritative offer: only the same target is
     * reopened, while a withdrawn or changed target is cleaned up fail-closed.
     */
    suspend fun install(languageTag: String? = this.languageTag): HandsUpdateStatus {
        return commandGate.run {
            InstallerOpenIntent.request(authorityKey)
            val current = withContext(Dispatchers.IO) { reconcileTransaction() }
            when (current.state) {
                HandsUpdateState.CHECKING,
                HandsUpdateState.PATCHING,
                HandsUpdateState.DOWNLOADING,
                -> current

                else -> {
                    var failed = false
                    try {
                        checkAndInstallUnlocked(languageTag)
                    } catch (_: Exception) {
                        // The command records the precise failure boundary.
                        failed = true
                    }
                    val after = withContext(Dispatchers.IO) { reconcileTransaction() }
                    if (failed && shouldReopenAfterFailedCheck(current.state, after.state)) {
                        // Offline or Hands unreachable: the verified APK on
                        // disk is still the newest target this app knows of.
                        emit(
                            "offline_reopen",
                            after.state,
                            after.targetVersionCode,
                            requestedLanguageTag = after.requestedLanguageTag,
                            resolvedLanguageTag = after.resolvedLanguageTag,
                        )
                        withContext(Dispatchers.IO) { reopenPendingInstallerUnlocked() }
                    } else {
                        after
                    }
                }
            }
        }
    }

    /**
     * Like [install], but stops at [HandsUpdateState.READY_TO_INSTALL]
     * without opening the system installer: the patch is applied (or the
     * full APK downloaded) and verified, then kept as the pending target.
     * Call [reopenPendingInstaller] (or [install]) when the person chooses to
     * install. Suited to background pre-download; the host decides when
     * (for example only on unmetered Wi-Fi).
     *
     * A full download still runs through DownloadManager, which shows its
     * own notification. A patch interrupted by process death is recovered
     * by [status] exactly as for [install].
     */
    suspend fun prepare(languageTag: String? = this.languageTag): HandsUpdateStatus {
        return commandGate.run {
            val current = withContext(Dispatchers.IO) { reconcileTransaction() }
            when (current.state) {
                HandsUpdateState.CHECKING,
                HandsUpdateState.PATCHING,
                HandsUpdateState.DOWNLOADING,
                -> current

                else -> {
                    InstallerOpenIntent.deferOpen(authorityKey)
                    try {
                        checkAndInstallUnlocked(languageTag, openInstaller = false)
                    } catch (_: Exception) {
                        // The command records the precise failure boundary.
                    }
                    withContext(Dispatchers.IO) { reconcileTransaction() }
                }
            }
        }
    }

    /** [prepare] for Java hosts. Close the result to stop waiting (the work itself goes on). */
    @JvmOverloads
    fun prepareAsync(
        languageTag: String? = this.languageTag,
        callback: HandsUpdateCallback<HandsUpdateStatus>,
    ): Closeable = scope.deliver(callback) { prepare(languageTag) }

    /** Reopen the same verified APK without checking or downloading again. */
    suspend fun reopenPendingInstaller(): HandsUpdateStatus = commandGate.run {
        withContext(Dispatchers.IO) { reopenPendingInstallerUnlocked() }
    }

    private fun reopenPendingInstallerUnlocked(): HandsUpdateStatus {
        val current = reconcileTransaction()
        if (
            current.state != HandsUpdateState.READY_TO_INSTALL &&
            current.state != HandsUpdateState.INSTALLER_OPENED
        ) {
            return current
        }
        val record = transactionStore.read() ?: return idleStatus()
        val file = record.localFilePath?.let(::File)
        val validationError = validateLocalApk(record, file)
        if (validationError != null) {
            return cleanupTransition(
                record,
                HandsUpdateState.STALE,
                errorCode = validationError,
                retryable = true,
                installed = installedVersionCodeNow(),
            )
        }
        if (!installer.canRequestPackageInstalls()) {
            return requireInstallPermission(record)
        }
        try {
            installer.openInstaller(requireNotNull(file), record.assetSha256.takeIf { dexMetadataInstallEnabled }) { name, errorCode ->
                emit(
                    name,
                    HandsUpdateState.READY_TO_INSTALL,
                    record.targetVersionCode,
                    errorCode = errorCode,
                    requestedLanguageTag = record.requestedLanguageTag,
                    resolvedLanguageTag = record.resolvedLanguageTag,
                )
            }
        } catch (_: Exception) {
            val failure = installerLaunchFailureTransition()
            return try {
                transition(
                    record,
                    failure.state,
                    errorCode = failure.errorCode,
                    retryable = failure.retryable,
                    clearLocalAuthority = failure.clearLocalAuthority,
                ).status(installedVersionCodeNow())
            } catch (_: Exception) {
                // The existing READY/OPENED record remains the durable locator.
                record.status(installedVersionCodeNow())
            }
        }
        emit(
            "content_uri_ready",
            HandsUpdateState.READY_TO_INSTALL,
            record.targetVersionCode,
            requestedLanguageTag = record.requestedLanguageTag,
            resolvedLanguageTag = record.resolvedLanguageTag,
        )
        return try {
            transition(record, HandsUpdateState.INSTALLER_OPENED)
                .status(installedVersionCodeNow())
        } catch (_: Exception) {
            // The external installer is already open. Preserve the last
            // durable READY/OPENED authority instead of inventing a redownload.
            emit(
                "transaction_persist_failed",
                record.state,
                record.targetVersionCode,
                errorCode = "opened_persist_failed",
                requestedLanguageTag = record.requestedLanguageTag,
                resolvedLanguageTag = record.resolvedLanguageTag,
            )
            record.status(installedVersionCodeNow())
        }
    }

    private fun requireInstallPermission(record: UpdateTransactionRecord): HandsUpdateStatus {
        if (record.state == HandsUpdateState.READY_TO_INSTALL &&
            record.errorCode == INSTALL_PERMISSION_REQUIRED) {
            return record.status(installedVersionCodeNow())
        }
        emit(
            INSTALL_PERMISSION_REQUIRED,
            HandsUpdateState.READY_TO_INSTALL,
            record.targetVersionCode,
            errorCode = INSTALL_PERMISSION_REQUIRED,
            requestedLanguageTag = record.requestedLanguageTag,
            resolvedLanguageTag = record.resolvedLanguageTag,
        )
        return transition(
            record,
            HandsUpdateState.READY_TO_INSTALL,
            errorCode = INSTALL_PERMISSION_REQUIRED,
            retryable = true,
        ).status(installedVersionCodeNow())
    }

    /**
     * Check for an update; if newer, download and trigger install.
     *
     * Full downloads are persisted and reconciled through DownloadManager,
     * PackageManager, and the exact SDK-owned file before installation.
     *
     * @return UpdateCheckResponse (always, even when no update) so the
     *         caller can display a "you are up to date" message.
     */
    suspend fun checkAndInstall(languageTag: String? = this.languageTag): UpdateCheckResponse =
        commandGate.run {
            InstallerOpenIntent.request(authorityKey)
            checkAndInstallUnlocked(languageTag)
        }

    private suspend fun checkAndInstallUnlocked(
        languageTag: String?,
        openInstaller: Boolean = true,
    ): UpdateCheckResponse {
        val requestedLanguage = normalizedLanguageTag(languageTag)
        var prior = transactionStore.read()
        if (prior?.downloadRequestId != null && prior.downloadId == null &&
            prior.localFilePath != null) {
            val recovered = reconcileTransaction()
            prior = transactionStore.read()
            if (recovered.state == HandsUpdateState.CHECKING &&
                prior?.downloadRequestId != null && prior.downloadId == null) {
                throw IllegalStateException("prepared download authority is not yet recoverable")
            }
        }
        if (prior != null && shouldCleanupRestartableAuthority(
            state = prior.state,
            downloadId = prior.downloadId,
            localFilePath = prior.localFilePath,
        )) {
            requireCleanup(prior)
            prior = transition(
                prior,
                HandsUpdateState.STALE,
                retryable = true,
                clearLocalAuthority = true,
            )
        }
        if (prior == null || prior.state in RESTARTABLE_STATES) {
            persist(
                newRecord(
                    state = HandsUpdateState.CHECKING,
                    requestedLanguageTag = requestedLanguage,
                )
            )
        }
        emit(
            "check_started",
            HandsUpdateState.CHECKING,
            requestedLanguageTag = requestedLanguage,
        )
        val installedSha256 = installedApkSha256()
        val response = try {
            client.checkForUpdate(
                slug = appSlug,
                channel = channel,
                currentVersionCode = installedVersionCode,
                productType = productType,
                platform = platform,
                arch = arch,
                deviceId = deviceId ?: HandsDeviceId.get(context),
                languageTag = requestedLanguage,
                installedSha256 = installedSha256,
            )
        } catch (exception: Exception) {
            transactionStore.read()?.takeIf { it.state == HandsUpdateState.CHECKING }?.let {
                transition(it, HandsUpdateState.FAILED, "check_failed", true)
            }
            emit(
                "check_failed",
                HandsUpdateState.FAILED,
                errorCode = "check_failed",
                requestedLanguageTag = requestedLanguage,
            )
            throw exception
        }
        val resolvedLanguage = resolveLanguageTag(
            requestedLanguage,
            response.latest?.release_notes,
        )
        emit(
            "check_completed",
            HandsUpdateState.CHECKING,
            targetVersionCode = response.latest?.version_code,
            requestedLanguageTag = requestedLanguage,
            resolvedLanguageTag = resolvedLanguage,
        )
        val offeredUpdate = response.requireUpdate()
        if (offeredUpdate != null) {
            try {
                installUpdate(response, requestedLanguage, resolvedLanguage, openInstaller, installedSha256)
            } catch (exception: Exception) {
                transactionStore.read()?.takeIf {
                    (it.state == HandsUpdateState.CHECKING || it.state == HandsUpdateState.PATCHING) &&
                        it.downloadRequestId == null
                }?.let {
                    transition(it, HandsUpdateState.FAILED, "update_start_failed", true)
                }
                emit(
                    "update_start_failed",
                    HandsUpdateState.FAILED,
                    targetVersionCode = response.latest?.version_code,
                    errorCode = "update_start_failed",
                    requestedLanguageTag = requestedLanguage,
                    resolvedLanguageTag = resolvedLanguage,
                )
                throw exception
            }
        } else {
            val current = transactionStore.read()
            when (current?.state) {
                HandsUpdateState.READY_TO_INSTALL,
                HandsUpdateState.INSTALLER_OPENED,
                -> reconcilePendingInstallerOffer(
                    persistedTarget = current.pendingInstallerIdentity(),
                    offeredTarget = null,
                    reopenCurrent = { error("withdrawn offer cannot reopen current target") },
                    replaceCurrent = { error("withdrawn offer cannot replace current target") },
                    withdrawCurrent = {
                        cleanupTransition(
                            current,
                            HandsUpdateState.STALE,
                            errorCode = "offer_withdrawn",
                            retryable = true,
                            installed = installedVersionCodeNow(),
                        )
                    },
                )

                HandsUpdateState.CHECKING -> transactionStore.clear()
                else -> Unit
            }
        }
        return response
    }

    /**
     * Fire-and-forget variant for non-suspending call sites (e.g. onStart).
     * Exceptions are swallowed and logged — the caller can subscribe to
     * [errors] if it cares.
     */
    fun checkAndInstallAsync() {
        scope.launch {
            try {
                checkAndInstall()
            } catch (e: Exception) {
                // Quietly no-op; alternative is to surface to caller via
                // a SharedFlow or callback. Keep it simple here.
                e.printStackTrace()
            }
        }
    }

    private suspend fun installUpdate(
        response: UpdateCheckResponse,
        requestedLanguageTag: String?,
        resolvedLanguageTag: String?,
        openInstaller: Boolean = true,
        installedSha256: String? = null,
    ) {
        val (latest, asset) = response.requireUpdate() ?: return
        val existing = transactionStore.read()
        if (existing != null) {
            reconcilePendingInstallerOffer(
                persistedTarget = existing.pendingInstallerIdentity(),
                offeredTarget = PendingInstallerTargetIdentity(
                    versionCode = latest.version_code,
                    buildId = latest.build_id,
                    sha256 = asset.sha256 ?: response.patch?.target_sha256,
                    sizeBytes = asset.size_bytes,
                    filetype = asset.filetype,
                ),
                reopenCurrent = {
                    when (reconcileTransaction().state) {
                        HandsUpdateState.READY_TO_INSTALL,
                        HandsUpdateState.INSTALLER_OPENED,
                        -> {
                            if (openInstaller) {
                                withContext(Dispatchers.IO) { reopenPendingInstallerUnlocked() }
                            }
                            return
                        }

                        HandsUpdateState.PATCHING,
                        HandsUpdateState.DOWNLOADING,
                        -> return

                        else -> requireCleanup(existing)
                    }
                },
                replaceCurrent = {
                    if (existing.state != HandsUpdateState.CHECKING) {
                        requireCleanup(existing)
                        transition(
                            existing,
                            HandsUpdateState.STALE,
                            errorCode = "target_changed",
                            retryable = true,
                            clearLocalAuthority = true,
                        )
                    }
                },
                withdrawCurrent = { error("installUpdate requires an offered target") },
            )
        }

        val baseRecord = recordForOffer(
            latest = latest,
            asset = asset,
            patch = response.patch,
            releaseNotes = releaseNotesFor(response, requestedLanguageTag).first,
            requestedLanguageTag = requestedLanguageTag,
            resolvedLanguageTag = resolvedLanguageTag,
        )

        fetchDexMetadata(response, baseRecord)

        // Prefer the incremental (delta) path when the server offered a patch.
        // DeltaUpdater does blocking IO + a CPU-heavy patch apply and never
        // throws: it returns false for any failure/verification miss, and we
        // fall through to the unchanged full-APK download below.
        val patch = response.patch
        if (patch != null) {
            val patching = baseRecord.copy(state = HandsUpdateState.PATCHING)
            ActivePatchRegistry.begin(authorityKey)
            PatchProgressRegistry.set(
                authorityKey,
                HandsUpdateProgress(downloadedBytes = 0L, totalBytes = patch.size_bytes.takeIf { it > 0L }),
            )
            persist(patching)
            emit(
                "patch_started",
                HandsUpdateState.PATCHING,
                latest.version_code,
                requestedLanguageTag = requestedLanguageTag,
                resolvedLanguageTag = resolvedLanguageTag,
            )
            var durableReady: UpdateTransactionRecord? = null
            val applied = try {
                withContext(Dispatchers.IO) {
                effectiveDeltaUpdater.tryApplyAndInstall(
                    patch,
                    asset,
                    latest,
                    appSlug,
                    persistReadyToInstall = { apk, sha256 ->
                        val ready = baseRecord.copy(
                            state = HandsUpdateState.READY_TO_INSTALL,
                            assetSha256 = sha256,
                            localFilePath = apk.absolutePath,
                            updatedAt = System.currentTimeMillis(),
                        )
                        persist(ready)
                        durableReady = ready
                        emit(
                            "state_changed",
                            HandsUpdateState.READY_TO_INSTALL,
                            ready.targetVersionCode,
                            requestedLanguageTag = ready.requestedLanguageTag,
                            resolvedLanguageTag = ready.resolvedLanguageTag,
                        )
                    },
                    persistInstallerOpened = {
                        transition(
                            requireNotNull(durableReady) { "READY authority missing" },
                            HandsUpdateState.INSTALLER_OPENED,
                        )
                    },
                    openInstaller = openInstaller,
                    installedSha256 = installedSha256,
                )
                }
            } finally {
                PatchProgressRegistry.clear(authorityKey)
                ActivePatchRegistry.end(authorityKey)
            }
            if (applied) {
                durableReady?.takeIf {
                    openInstaller &&
                        transactionStore.read()?.state == HandsUpdateState.READY_TO_INSTALL &&
                        !installer.canRequestPackageInstalls()
                }?.let { ready -> withContext(Dispatchers.IO) { requireInstallPermission(ready) } }
                return
            }
            emit(
                "full_download_fallback",
                HandsUpdateState.DOWNLOADING,
                latest.version_code,
                requestedLanguageTag = requestedLanguageTag,
                resolvedLanguageTag = resolvedLanguageTag,
            )
        }

        val downloadRequestId = java.util.UUID.randomUUID().toString()
        val fileName = "hands-update-$downloadRequestId.apk"
        val plannedDestination = installer.downloadDestination(fileName)
        val prepared = baseRecord.copy(
            state = HandsUpdateState.CHECKING,
            downloadRequestId = downloadRequestId,
            localFilePath = plannedDestination.absolutePath,
            updatedAt = System.currentTimeMillis(),
        )
        persist(prepared)
        val enqueued = installer.enqueueDownload(
            downloadUrl = asset.download_url,
            fileName = fileName,
            title = downloadTitle(response.app.slug, latest.version),
        )
        val downloading = prepared.copy(
            state = HandsUpdateState.DOWNLOADING,
            downloadId = enqueued.id,
            updatedAt = System.currentTimeMillis(),
        )
        try {
            persist(downloading)
        } catch (exception: Exception) {
            val cleanup = cleanup(downloading)
            if (!cleanup.succeeded) {
                try {
                    persist(
                        downloading.copy(
                            state = HandsUpdateState.FAILED,
                            errorCode = CLEANUP_FAILED,
                            retryable = true,
                            updatedAt = System.currentTimeMillis(),
                        )
                    )
                } catch (_: Exception) {
                    // Storage is unavailable. We already attempted exact DM
                    // removal and file deletion before allowing this to escape.
                }
            }
            throw exception
        }
        emit(
            "full_download_started",
            HandsUpdateState.DOWNLOADING,
            latest.version_code,
            requestedLanguageTag = requestedLanguageTag,
            resolvedLanguageTag = resolvedLanguageTag,
        )
        val appContext = context.applicationContext ?: context
        lateinit var receiver: BroadcastReceiver
        receiver = installer.createDownloadCompletionReceiver(enqueued.id) {
            try {
                appContext.unregisterReceiver(receiver)
            } catch (_: Exception) {
                // Already unregistered.
            }
            scope.launch {
                commandGate.run {
                    val completed = withContext(Dispatchers.IO) { reconcileTransaction() }
                    if (completed.state == HandsUpdateState.READY_TO_INSTALL &&
                        InstallerOpenIntent.shouldOpen(authorityKey)) {
                        withContext(Dispatchers.IO) { reopenPendingInstallerUnlocked() }
                    }
                }
            }
        }
        // Register on the Application context so the receiver survives
        // Activity death, whichever context the host passed in.
        appContext.registerDownloadReceiver(
            receiver,
            IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE),
        )
    }

    /**
     * Dex metadata is optional and small, so it is fetched up front: the APK is the same whether it
     * is patched or downloaded, and the installer finds the file by the APK's hash.
     */
    private suspend fun fetchDexMetadata(response: UpdateCheckResponse, record: UpdateTransactionRecord) {
        if (!dexMetadataInstallEnabled) {
            // A file left from when it was on must not be used.
            installer.dexMetadataFiles.removeAll()
            return
        }
        val offer = dexMetadataForSdk(response.dex_metadata, Build.VERSION.SDK_INT) ?: return
        val apkSha256 = record.assetSha256 ?: return
        val fetched = withContext(Dispatchers.IO) {
            installer.dexMetadataFiles.fetch(offer, apkSha256, HandsClient.defaultClient())
        }
        emit(
            if (fetched) "dex_metadata_ready" else "dex_metadata_fallback",
            HandsUpdateState.CHECKING,
            record.targetVersionCode,
            errorCode = if (fetched) null else "dex_metadata_download_failed",
            requestedLanguageTag = record.requestedLanguageTag,
            resolvedLanguageTag = record.resolvedLanguageTag,
        )
    }

    private fun reconcileTransaction(): HandsUpdateStatus {
        val installed = installedVersionCodeNow()
        val record = transactionStore.read() ?: return idleStatus(installed)
        if (record.downloadRequestId != null && record.downloadId == null &&
            record.localFilePath != null) {
            return reconcilePreparedDownload(record, installed)
        }
        if (record.state == HandsUpdateState.INSTALLED) return record.status(installed)
        val target = record.targetVersionCode
        if (target != null && installed != null && installed >= target) {
            return cleanupTransition(
                record,
                HandsUpdateState.INSTALLED,
                retryable = false,
                installed = installed,
            )
        }
        if (target != null && installed != null && installed < (record.installedVersionCodeAtStart ?: 0)) {
            return cleanupTransition(
                record,
                HandsUpdateState.STALE,
                errorCode = "installed_version_regressed",
                retryable = true,
                installed = installed,
            )
        }
        if (record.errorCode == CLEANUP_FAILED) {
            return cleanupTransition(
                record,
                HandsUpdateState.STALE,
                retryable = true,
                installed = installed,
            )
        }
        return when (record.state) {
            HandsUpdateState.CHECKING -> {
                if (isExpired(record, CHECK_TIMEOUT_MS)) {
                    transition(record, HandsUpdateState.STALE, "check_interrupted", true)
                        .status(installed)
                } else {
                    record.status(installed)
                }
            }

            HandsUpdateState.PATCHING -> {
                if (isPatchingAbandoned(
                        activeInThisProcess = ActivePatchRegistry.isActive(authorityKey),
                        expired = isExpired(record, PATCH_TIMEOUT_MS),
                    )
                ) {
                    // Temp files are shared by name across authorities: only sweep
                    // when no patch at all runs in this process.
                    if (!ActivePatchRegistry.isAnyActive()) removeDeltaTempFiles()
                    cleanupTransition(
                        record,
                        HandsUpdateState.STALE,
                        errorCode = "patch_interrupted",
                        retryable = true,
                        installed = installed,
                    )
                } else {
                    record.status(installed).copy(progress = PatchProgressRegistry.get(authorityKey))
                }
            }

            HandsUpdateState.DOWNLOADING -> reconcileDownload(record, installed)
            HandsUpdateState.READY_TO_INSTALL,
            HandsUpdateState.INSTALLER_OPENED,
            -> {
                val error = validateLocalApk(record, record.localFilePath?.let(::File))
                if (error == null) {
                    record.status(installed)
                } else {
                    cleanupTransition(
                        record,
                        HandsUpdateState.STALE,
                        errorCode = error,
                        retryable = true,
                        installed = installed,
                    )
                }
            }

            else -> record.status(installed)
        }
    }

    private fun reconcileDownload(
        record: UpdateTransactionRecord,
        installed: Long?,
    ): HandsUpdateStatus {
        val downloadId = record.downloadId ?: return cleanupTransition(
            record,
            HandsUpdateState.STALE,
            errorCode = "download_id_missing",
            retryable = true,
            installed = installed,
        )
        val download = installer.queryDownload(downloadId)
        return when (download.state) {
            DownloadState.PENDING,
            DownloadState.RUNNING,
            DownloadState.PAUSED,
            -> record.status(installed).copy(progress = downloadProgress(download))

            DownloadState.READ_UNAVAILABLE,
            DownloadState.UNKNOWN,
            -> record.status(installed)

            DownloadState.SUCCESSFUL -> {
                val error = validateLocalApk(record, record.localFilePath?.let(::File))
                if (error == null) {
                    emit(
                        "full_download_completed",
                        HandsUpdateState.READY_TO_INSTALL,
                        record.targetVersionCode,
                        requestedLanguageTag = record.requestedLanguageTag,
                        resolvedLanguageTag = record.resolvedLanguageTag,
                    )
                    transition(record, HandsUpdateState.READY_TO_INSTALL).status(installed)
                } else {
                    cleanupTransition(
                        record,
                        HandsUpdateState.STALE,
                        errorCode = error,
                        retryable = true,
                        installed = installed,
                    )
                }
            }

            DownloadState.FAILED -> {
                cleanupTransition(
                    record,
                    HandsUpdateState.FAILED,
                    errorCode = "download_failed",
                    retryable = true,
                    installed = installed,
                )
            }

            DownloadState.MISSING -> {
                cleanupTransition(
                    record,
                    HandsUpdateState.STALE,
                    errorCode = "download_missing",
                    retryable = true,
                    installed = installed,
                )
            }
        }
    }

    private fun reconcilePreparedDownload(
        record: UpdateTransactionRecord,
        installed: Long?,
    ): HandsUpdateStatus {
        val destination = record.localFilePath?.let(::File) ?: return record.status(installed)
        val scan = installer.scanDownloadsForDestination(destination)
        val recovery = preparedDownloadRecovery(scan.readable, scan.matchingDownloadIds)
        return when (recovery.action) {
            PreparedDownloadRecoveryAction.NO_MATCH -> cleanupTransition(
                record,
                HandsUpdateState.STALE,
                errorCode = "download_not_enqueued",
                retryable = true,
                installed = installed,
            )
            PreparedDownloadRecoveryAction.RECOVER_ONE -> {
                val recovered = record.copy(
                    state = HandsUpdateState.DOWNLOADING,
                    downloadId = requireNotNull(recovery.downloadId),
                    errorCode = null,
                    retryable = false,
                    updatedAt = System.currentTimeMillis(),
                )
                persist(recovered)
                emit(
                    "download_authority_recovered",
                    recovered.state,
                    recovered.targetVersionCode,
                    requestedLanguageTag = recovered.requestedLanguageTag,
                    resolvedLanguageTag = recovered.resolvedLanguageTag,
                )
                reconcileTransaction()
            }
            PreparedDownloadRecoveryAction.KEEP_UNCERTAIN -> {
                val error = if (scan.readable) {
                    "download_recovery_ambiguous"
                } else {
                    "download_recovery_unavailable"
                }
                val uncertain = if (record.errorCode == error && record.retryable) record else record.copy(
                    errorCode = error,
                    retryable = true,
                    updatedAt = System.currentTimeMillis(),
                ).also(::persist)
                uncertain.status(installed)
            }
        }
    }

    private fun recordForOffer(
        latest: LatestUpdate,
        asset: UpdateAsset,
        patch: Patch?,
        releaseNotes: String?,
        requestedLanguageTag: String?,
        resolvedLanguageTag: String?,
    ): UpdateTransactionRecord = newRecord(
        state = HandsUpdateState.CHECKING,
        installedVersionCodeAtStart = installedVersionCodeNow() ?: installedVersionCode,
        targetVersionCode = latest.version_code,
        targetBuildId = latest.build_id,
        targetVersionName = latest.version,
        releaseNotes = releaseNotes,
        assetSizeBytes = asset.size_bytes,
        assetSha256 = asset.sha256 ?: patch?.target_sha256,
        filetype = asset.filetype,
        requestedLanguageTag = requestedLanguageTag,
        resolvedLanguageTag = resolvedLanguageTag,
    )

    private fun UpdateTransactionRecord.pendingInstallerIdentity() = PendingInstallerTargetIdentity(
        versionCode = targetVersionCode,
        buildId = targetBuildId,
        sha256 = assetSha256,
        sizeBytes = assetSizeBytes,
        filetype = filetype,
    )

    private fun newRecord(
        state: HandsUpdateState,
        installedVersionCodeAtStart: Long? = null,
        targetVersionCode: Long? = null,
        targetBuildId: String? = null,
        targetVersionName: String? = null,
        releaseNotes: String? = null,
        assetSizeBytes: Long? = null,
        assetSha256: String? = null,
        filetype: String? = null,
        requestedLanguageTag: String? = null,
        resolvedLanguageTag: String? = null,
    ): UpdateTransactionRecord = UpdateTransactionRecord(
        packageName = authority.packageName,
        baseUrl = authority.canonicalBaseUrl,
        appSlug = authority.appSlug,
        channel = authority.channel,
        productType = authority.productType,
        platform = authority.platform,
        arch = authority.arch,
        state = state,
        installedVersionCodeAtStart = installedVersionCodeAtStart,
        targetVersionCode = targetVersionCode,
        targetBuildId = targetBuildId,
        targetVersionName = targetVersionName,
        releaseNotes = releaseNotes,
        assetSizeBytes = assetSizeBytes,
        assetSha256 = assetSha256,
        filetype = filetype,
        requestedLanguageTag = requestedLanguageTag,
        resolvedLanguageTag = resolvedLanguageTag,
    )

    private fun transition(
        record: UpdateTransactionRecord,
        state: HandsUpdateState,
        errorCode: String? = null,
        retryable: Boolean = record.retryable,
        clearLocalAuthority: Boolean = false,
    ): UpdateTransactionRecord {
        val next = record.copy(
            state = state,
            downloadRequestId = if (clearLocalAuthority) null else record.downloadRequestId,
            downloadId = if (clearLocalAuthority) null else record.downloadId,
            localFilePath = if (clearLocalAuthority) null else record.localFilePath,
            errorCode = errorCode,
            retryable = retryable,
            updatedAt = System.currentTimeMillis(),
        )
        persist(next)
        if (record.state != next.state || record.errorCode != next.errorCode) {
            emit(
                "state_changed",
                state,
                next.targetVersionCode,
                errorCode,
                next.requestedLanguageTag,
                next.resolvedLanguageTag,
            )
        }
        return next
    }

    private fun cleanup(record: UpdateTransactionRecord): ExactCleanupResult {
        val result = performExactCleanup(
            downloadId = record.downloadId,
            localFilePath = record.localFilePath,
            removeDownload = installer::removeDownload,
            isOwnedFile = { isSdkOwnedFile(File(it)) },
            fileExists = { File(it).exists() },
            deleteFile = { File(it).delete() },
        )
        if (record.localFilePath != null) installer.dexMetadataFiles.removeAll()
        emit(
            if (result.succeeded) "cleanup" else CLEANUP_FAILED,
            record.state,
            record.targetVersionCode,
            errorCode = if (result.succeeded) null else CLEANUP_FAILED,
            requestedLanguageTag = record.requestedLanguageTag,
            resolvedLanguageTag = record.resolvedLanguageTag,
        )
        return result
    }

    private fun cleanupTransition(
        record: UpdateTransactionRecord,
        successState: HandsUpdateState,
        errorCode: String? = null,
        retryable: Boolean,
        installed: Long?,
    ): HandsUpdateStatus {
        val cleanup = cleanup(record)
        val outcome = exactCleanupTransition(
            cleanup = cleanup,
            successState = successState,
            successErrorCode = errorCode,
            successRetryable = retryable,
        )
        val next = transition(
            record,
            outcome.state,
            errorCode = outcome.errorCode,
            retryable = outcome.retryable,
            clearLocalAuthority = outcome.clearLocalAuthority,
        )
        return next.status(installed)
    }

    private fun requireCleanup(record: UpdateTransactionRecord) {
        if (cleanup(record).succeeded) return
        transition(
            record,
            HandsUpdateState.FAILED,
            errorCode = CLEANUP_FAILED,
            retryable = true,
            clearLocalAuthority = false,
        )
        throw IllegalStateException("unable to remove previous SDK update authority")
    }

    private fun validateLocalApk(record: UpdateTransactionRecord, file: File?): String? {
        if (file == null || !isSdkOwnedFile(file) || !file.isFile) return "apk_missing"
        if (record.filetype != null && record.filetype.lowercase() != "apk") return "filetype_mismatch"
        if (record.assetSizeBytes != null && file.length() != record.assetSizeBytes) {
            return "size_mismatch"
        }
        val expectedSha = record.assetSha256?.lowercase()
        if (expectedSha != null && !constantTimeEquals(sha256Hex(file), expectedSha)) {
            return "sha256_mismatch"
        }
        return validatePackageIdentity(file, record.targetVersionCode)
    }

    private fun isSdkOwnedFile(file: File): Boolean {
        val candidate = try {
            file.canonicalFile
        } catch (_: Exception) {
            return false
        }
        val roots = listOfNotNull(
            context.cacheDir,
            context.getExternalFilesDir(android.os.Environment.DIRECTORY_DOWNLOADS),
        ).mapNotNull {
            try {
                it.canonicalFile
            } catch (_: Exception) {
                null
            }
        }
        return candidate.name.endsWith(".apk", ignoreCase = true) && roots.any { root ->
            candidate.path.startsWith(root.path + File.separator)
        }
    }

    @Suppress("DEPRECATION")
    private fun validatePackageIdentity(file: File, targetVersionCode: Long?): String? {
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            PackageManager.GET_SIGNATURES
        }
        val archive = context.packageManager.getPackageArchiveInfo(file.path, flags)
            ?: return "invalid_apk"
        archive.applicationInfo?.apply {
            sourceDir = file.path
            publicSourceDir = file.path
        }
        if (archive.packageName != context.packageName) return "package_mismatch"
        val archiveVersion = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            archive.longVersionCode
        } else {
            archive.versionCode.toLong()
        }
        if (targetVersionCode == null || archiveVersion != targetVersionCode) {
            return "target_version_mismatch"
        }
        val installed = try {
            context.packageManager.getPackageInfo(context.packageName, flags)
        } catch (_: Exception) {
            return "installed_package_missing"
        }
        val archiveCertificates = signingCertificates(archive) ?: return "signer_mismatch"
        val installedCertificates = signingCertificates(installed) ?: return "signer_mismatch"
        if (archiveCertificates != installedCertificates) {
            return "signer_mismatch"
        }
        return null
    }

    @Suppress("DEPRECATION")
    private fun signingCertificates(info: PackageInfo): Set<String>? {
        val signatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signingInfo = info.signingInfo ?: return null
            if (signingInfo.hasMultipleSigners()) {
                signingInfo.apkContentsSigners
            } else {
                signingInfo.signingCertificateHistory
            }
        } else {
            info.signatures
        }
        return signatures?.map { bytesToHex(it.toByteArray()) }?.toSet()?.takeIf { it.isNotEmpty() }
    }

    /**
     * SHA-256 of the installed base APK, hashed once per install (cached) and
     * off the main thread; null when delta apply is off (no patch will be
     * used) or the APK cannot be read, so no header is sent.
     */
    private suspend fun installedApkSha256(): String? =
        if (!deltaApplyEnabled) null else withContext(Dispatchers.IO) { InstalledApkHash.get(context) }

    private fun installedVersionCodeNow(): Long? = try {
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.longVersionCode
        } else {
            @Suppress("DEPRECATION")
            info.versionCode.toLong()
        }
    } catch (_: Exception) {
        null
    }

    private fun idleStatus(installed: Long? = installedVersionCodeNow()) = HandsUpdateStatus(
        state = HandsUpdateState.IDLE,
        installedVersionCode = installed,
    )

    private fun removeDeltaTempFiles() {
        try {
            context.cacheDir.listFiles()
                ?.filter { it.isFile && isDeltaTempFileName(it.name) }
                ?.forEach { it.delete() }
        } catch (_: Exception) {
            // Best effort: a leftover temp file never blocks the next update.
        }
    }

    private fun isExpired(record: UpdateTransactionRecord, timeoutMs: Long): Boolean =
        System.currentTimeMillis() - record.updatedAt > timeoutMs

    private fun sha256Hex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(8192)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        return bytesToHex(digest.digest())
    }

    private fun bytesToHex(bytes: ByteArray): String =
        bytes.joinToString("") { "%02x".format(it) }

    private fun constantTimeEquals(left: String, right: String): Boolean {
        if (left.length != right.length) return false
        var difference = 0
        left.indices.forEach { difference = difference or (left[it].code xor right[it].code) }
        return difference == 0
    }

    private fun downloadTitle(slug: String, version: String): String {
        val label = try {
            context.applicationInfo.loadLabel(context.packageManager).toString().trim()
        } catch (_: Exception) {
            ""
        }
        return "${label.ifEmpty { slug }} $version".trim()
    }

    /** Once per process: drop finished SDK downloads that are no longer needed. */
    private fun removeStaleSdkDownloads(keepId: Long?) {
        val rows = installer.scanSdkDownloads(::isSdkDownloadFileName) ?: return
        val installed = installedVersionCodeNow()
        val stale = staleSdkDownloadIds(rows, keepId, installed, ::archiveVersionCode)
        var removed = 0
        stale.forEach { if (installer.removeDownload(it)) removed++ }
        if (stale.isNotEmpty()) {
            emit(
                "stale_downloads_removed",
                HandsUpdateState.IDLE,
                errorCode = if (removed == stale.size) null else CLEANUP_FAILED,
            )
        }
    }

    @Suppress("DEPRECATION")
    private fun archiveVersionCode(path: String): Long? = try {
        context.packageManager.getPackageArchiveInfo(path, 0)?.let { info ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode else info.versionCode.toLong()
        }
    } catch (_: Exception) {
        null
    }

    private fun emit(
        name: String,
        state: HandsUpdateState,
        targetVersionCode: Long? = null,
        errorCode: String? = null,
        requestedLanguageTag: String? = null,
        resolvedLanguageTag: String? = null,
    ) {
        try {
            eventListener.onEvent(
                HandsUpdateEvent(
                    name = name,
                    state = state,
                    targetVersionCode = targetVersionCode,
                    errorCode = errorCode,
                    requestedLanguageTag = requestedLanguageTag,
                    resolvedLanguageTag = resolvedLanguageTag,
                )
            )
        } catch (_: Throwable) {
            // Host diagnostics must never break delivery.
        }
    }

    private data class PublishedStatus(val revision: Long, val status: HandsUpdateStatus)

    private companion object {
        val commandMutexes = ConcurrentHashMap<String, Mutex>()
        val publishedStatuses = ConcurrentHashMap<String, MutableStateFlow<PublishedStatus?>>()
        val staleDownloadSweepDone = AtomicBoolean(false)
        const val DEFAULT_POLL_INTERVAL_MS = 500L
        val RESTARTABLE_STATES = setOf(
            HandsUpdateState.IDLE,
            HandsUpdateState.FAILED,
            HandsUpdateState.STALE,
            HandsUpdateState.INSTALLED,
        )
        const val CHECK_TIMEOUT_MS = 2 * 60 * 1000L
        const val PATCH_TIMEOUT_MS = 30 * 60 * 1000L
        const val CLEANUP_FAILED = "cleanup_failed"
    }
}
