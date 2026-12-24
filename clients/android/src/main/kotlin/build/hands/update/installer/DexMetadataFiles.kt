package build.hands.update.installer

import build.hands.update.models.DexMetadata
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/** The offered dex metadata this Android version reads, or null. */
internal fun dexMetadataForSdk(offered: List<DexMetadata>?, sdkInt: Int): DexMetadata? =
    offered.orEmpty().firstOrNull {
        sdkInt >= maxOf(it.min_sdk, SESSION_INSTALL_MIN_SDK) && (it.max_sdk == null || sdkInt <= it.max_sdk)
    }

/** `.dm` files are read since Android 9. */
internal const val SESSION_INSTALL_MIN_SDK = 28

/**
 * Verified dex metadata (`.dm`) in the app's cache, waiting to be installed with its APK.
 *
 * The file name carries both hashes, so no transaction state is needed: a file the system deleted,
 * or one that no longer matches, is simply not there and the APK is installed alone. The hash
 * matters because Android refuses the whole install when a `.dm` is damaged.
 */
internal class DexMetadataFiles(private val directory: File) {

    /** Downloads [offer] for the APK with [apkSha256]. False on any failure; never throws. */
    fun fetch(offer: DexMetadata, apkSha256: String, client: OkHttpClient): Boolean {
        val apk = normalized(apkSha256) ?: return false
        val expected = normalized(offer.sha256) ?: return false
        if (find(apk)?.name == fileName(apk, expected)) return true
        removeAll()
        if (offer.size_bytes !in 1..MAX_BYTES) return false
        val partial = File(directory, "${fileName(apk, expected)}.part")
        return try {
            download(offer, partial, client)
            sha256(partial) == expected && partial.renameTo(File(directory, fileName(apk, expected)))
        } catch (_: Exception) {
            false
        } finally {
            partial.delete()
        }
    }

    /** The intact dex metadata for the APK with [apkSha256], or null. */
    fun find(apkSha256: String?): File? {
        val apk = normalized(apkSha256) ?: return null
        return files().firstOrNull { file ->
            val hashes = NAME.matchEntire(file.name)?.groupValues ?: return@firstOrNull false
            try {
                hashes[1] == apk && sha256(file) == hashes[2]
            } catch (_: IOException) {
                false
            }
        }
    }

    /** Only one update is pending at a time, so files for any other APK are leftovers. */
    fun removeAll() {
        files().forEach { it.delete() }
    }

    private fun files(): List<File> =
        directory.listFiles { file -> file.name.startsWith(PREFIX) }?.toList().orEmpty()

    private fun download(offer: DexMetadata, destination: File, client: OkHttpClient) {
        // Bounded: this runs before the update itself starts downloading.
        val bounded = client.newBuilder().callTimeout(DOWNLOAD_TIMEOUT_SECONDS, TimeUnit.SECONDS).build()
        bounded.newCall(Request.Builder().url(offer.download_url).build()).execute().use { response ->
            if (!response.isSuccessful) throw IOException("HTTP ${response.code}")
            val body = response.body ?: throw IOException("empty response body")
            destination.outputStream().use { out ->
                body.byteStream().use { input ->
                    val buffer = ByteArray(8192)
                    var total = 0L
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        total += count
                        if (total > offer.size_bytes) throw IOException("larger than offered")
                        out.write(buffer, 0, count)
                    }
                }
            }
        }
    }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(8192)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private companion object {
        const val PREFIX = "hands-dm-"
        const val MAX_BYTES = 16L * 1024 * 1024
        const val DOWNLOAD_TIMEOUT_SECONDS = 15L
        val NAME = Regex("^hands-dm-([0-9a-f]{64})-([0-9a-f]{64})\\.dm$")
        val SHA256 = Regex("^[0-9a-f]{64}$")

        fun fileName(apkSha256: String, dexMetadataSha256: String) = "$PREFIX$apkSha256-$dexMetadataSha256.dm"

        fun normalized(sha256: String?): String? = sha256?.trim()?.lowercase()?.takeIf(SHA256::matches)
    }
}
