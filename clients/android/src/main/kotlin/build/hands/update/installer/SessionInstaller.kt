package build.hands.update.installer

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.os.Build
import android.util.Log
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** What a session's status broadcast means for the update. */
internal enum class SessionOutcome {
    /** Android asks the person to confirm: show its dialog. */
    CONFIRM,
    INSTALLED,

    /** The person declined, or Android's verifier blocked it. Asking again would be wrong. */
    DECLINED,

    /** The session itself failed; the ordinary installer may still succeed, and shows why if not. */
    FAILED,
}

internal fun sessionOutcome(status: Int): SessionOutcome = when (status) {
    PackageInstaller.STATUS_PENDING_USER_ACTION -> SessionOutcome.CONFIRM
    PackageInstaller.STATUS_SUCCESS -> SessionOutcome.INSTALLED
    PackageInstaller.STATUS_FAILURE_ABORTED,
    PackageInstaller.STATUS_FAILURE_BLOCKED,
    -> SessionOutcome.DECLINED
    else -> SessionOutcome.FAILED
}

/**
 * Installs an APK together with its dex metadata through a `PackageInstaller` session, the only way
 * an app can hand Android a `.dm`. An `ACTION_VIEW` install takes a single APK.
 */
@RequiresApi(SESSION_INSTALL_MIN_SDK)
internal class SessionInstaller(context: Context) {
    private val context = context.applicationContext ?: context
    private val packageInstaller = this.context.packageManager.packageInstaller

    /**
     * Blocks until Android's confirmation is on screen, so not for the main thread.
     *
     * [onLaterFailure] runs on the main thread if the install fails after the person confirmed it.
     *
     * @return null when the confirmation was opened, else why it was not; nothing is left behind then.
     */
    fun open(apk: File, dexMetadata: File, onLaterFailure: (reason: String) -> Unit): String? {
        abandonPrevious()
        val sessionId = try {
            create(apk, dexMetadata)
        } catch (exception: Exception) {
            Log.w(TAG, "unable to create an install session", exception)
            return "session_create_failed"
        }
        val receiver = StatusReceiver(onLaterFailure)
        return try {
            ContextCompat.registerReceiver(
                context,
                receiver,
                IntentFilter(statusAction(sessionId)),
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            active = Active(sessionId, receiver)
            packageInstaller.openSession(sessionId).use { session ->
                write(session, "base.apk", apk)
                write(session, "base.dm", dexMetadata)
                session.commit(statusSender(sessionId))
            }
            receiver.awaitOpened().also { if (it != null) abandonPrevious() }
        } catch (exception: Exception) {
            Log.w(TAG, "install session failed", exception)
            abandonPrevious()
            "session_write_failed"
        }
    }

    private fun create(apk: File, dexMetadata: File): Int {
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(context.packageName)
            setSize(apk.length() + dexMetadata.length())
        }
        val sessionId = packageInstaller.createSession(params)
        // An abandoned session keeps a copy of the APK for days; remember it across process death.
        preferences().edit().putInt(KEY_SESSION, sessionId).commit()
        return sessionId
    }

    private fun write(session: PackageInstaller.Session, name: String, file: File) {
        session.openWrite(name, 0, file.length()).use { out ->
            file.inputStream().use { it.copyTo(out, 1 shl 16) }
            session.fsync(out)
        }
    }

    private fun statusAction(sessionId: Int) = "${context.packageName}.hands.INSTALL_STATUS.$sessionId"

    private fun statusSender(sessionId: Int) = PendingIntent.getBroadcast(
        context,
        sessionId,
        Intent(statusAction(sessionId)).setPackage(context.packageName),
        // Android adds the status to the intent, so it must be mutable.
        PendingIntent.FLAG_UPDATE_CURRENT or
            (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0),
    ).intentSender

    private fun abandonPrevious() {
        active?.receiver?.close()
        active = null
        val sessionId = preferences().getInt(KEY_SESSION, -1)
        if (sessionId < 0) return
        try {
            packageInstaller.abandonSession(sessionId)
        } catch (_: Exception) {
            // Already finished, or gone.
        }
        preferences().edit().remove(KEY_SESSION).apply()
    }

    private fun preferences() = context.getSharedPreferences("hands_install_session", Context.MODE_PRIVATE)

    private inner class StatusReceiver(
        private val onLaterFailure: (reason: String) -> Unit,
    ) : BroadcastReceiver() {
        private val answered = CountDownLatch(1)
        private var opened = false
        private var closed = false
        private var failure: String? = null

        /** Runs on the main thread. */
        override fun onReceive(ignored: Context?, intent: Intent?) {
            val status = intent?.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE) ?: return
            val outcome = sessionOutcome(status)
            val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
            Log.i(TAG, "install session status=$status message=$message")
            val failedLater = synchronized(this) {
                if (closed) return
                when (outcome) {
                    SessionOutcome.CONFIRM -> {
                        if (showConfirmation(intent)) opened = true else failure = "session_confirm_failed"
                        false
                    }
                    SessionOutcome.INSTALLED, SessionOutcome.DECLINED -> {
                        opened = true
                        unregister()
                        false
                    }
                    SessionOutcome.FAILED -> {
                        unregister()
                        if (!opened) failure = "session_status_$status"
                        opened
                    }
                }
            }
            answered.countDown()
            if (failedLater) onLaterFailure(failureReason(status, message))
        }

        fun awaitOpened(): String? {
            answered.await(OPEN_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            return synchronized(this) {
                if (opened) return@synchronized null
                if (!closed) unregister()
                failure ?: "session_timeout"
            }
        }

        fun close() {
            synchronized(this) { if (!closed) unregister() }
        }

        private fun unregister() {
            closed = true
            try {
                context.unregisterReceiver(this)
            } catch (_: Exception) {
                // Never registered, or already gone.
            }
        }

        private fun showConfirmation(intent: Intent): Boolean = try {
            val confirmation = requireNotNull(
                IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java),
            )
            context.startActivity(confirmation.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            true
        } catch (exception: Exception) {
            Log.w(TAG, "unable to show the install confirmation", exception)
            false
        }
    }

    private class Active(val sessionId: Int, val receiver: StatusReceiver)

    private companion object {
        const val TAG = "HandsSessionInstaller"
        const val KEY_SESSION = "session_id"
        const val OPEN_TIMEOUT_SECONDS = 30L

        /** One per process: a new install replaces the one before it. */
        @Volatile
        var active: Active? = null
    }
}

/** A stable code for diagnostics; the full message goes to Logcat. */
internal fun failureReason(status: Int, message: String?): String =
    if (message?.contains("BAD_DEX_METADATA") == true) "bad_dex_metadata" else "session_status_$status"
