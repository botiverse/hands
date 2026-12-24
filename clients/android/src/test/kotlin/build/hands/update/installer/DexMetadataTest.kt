package build.hands.update.installer

import android.content.pm.PackageInstaller
import build.hands.update.internal.HandsClient
import build.hands.update.models.DexMetadata
import build.hands.update.models.UpdateCheckResponse
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.MessageDigest

class DexMetadataTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val content = ByteArray(20_000) { (it * 31).toByte() }
    private val apkSha = "a".repeat(64)
    private var requests = 0
    private val client = OkHttpClient.Builder().addInterceptor { chain ->
        requests++
        val found = chain.request().url.encodedPath == "/app.dm"
        Response.Builder()
            .request(chain.request())
            .protocol(Protocol.HTTP_1_1)
            .code(if (found) 200 else 404)
            .message("")
            .body((if (found) content else ByteArray(0)).toResponseBody())
            .build()
    }.build()

    private fun offer(
        min: Int = 31,
        max: Int? = null,
        sha256: String = sha(content),
        size: Long = content.size.toLong(),
        path: String = "/app.dm",
    ) = DexMetadata("v0_1_5_s", min, max, "https://hands.test$path", size, sha256)

    private fun sha(bytes: ByteArray) =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    @Test
    fun picksTheFormatThisAndroidVersionReads() {
        val s = offer(31, null)
        val p = offer(28, 30)
        val offered = listOf(s, p)
        assertEquals(s, dexMetadataForSdk(offered, 36))
        assertEquals(s, dexMetadataForSdk(offered, 31))
        assertEquals(p, dexMetadataForSdk(offered, 30))
        assertEquals(p, dexMetadataForSdk(offered, 28))
        assertNull(dexMetadataForSdk(offered, 27))
        assertNull(dexMetadataForSdk(listOf(offer(24, null)), 27))
        assertNull(dexMetadataForSdk(null, 34))
    }

    @Test
    fun readsTheOfferFromTheUpdateCheck() {
        val json = """{"update_available":true,"app":{"slug":"a","platform":"android"},"channel":"main",
            "current_version_code":1,"dex_metadata":[{"profile_format":"v0_1_5_s","min_sdk":31,"max_sdk":null,
            "download_url":"https://x/y","size_bytes":5,"sha256":"ab"}]}"""
        val response = HandsClient.defaultJson().decodeFromString(UpdateCheckResponse.serializer(), json)
        assertEquals(DexMetadata("v0_1_5_s", 31, null, "https://x/y", 5, "ab"), response.dex_metadata!!.single())
    }

    @Test
    fun keepsAVerifiedFileForItsApkOnly() {
        val files = DexMetadataFiles(folder.root)
        assertTrue(files.fetch(offer(), apkSha.uppercase(), client))
        assertArrayEquals(content, files.find(apkSha)!!.readBytes())
        assertNull(files.find("b".repeat(64)))
        assertNull(files.find(null))

        assertTrue("already there", files.fetch(offer(), apkSha, client))
        assertEquals(1, requests)

        assertTrue(files.fetch(offer(), "b".repeat(64), client))
        assertNull("the file of the replaced update is gone", files.find(apkSha))
        files.removeAll()
        assertEquals(0, folder.root.list()!!.size)
    }

    @Test
    fun neverKeepsAFileThatIsNotTheOfferedOne() {
        val files = DexMetadataFiles(folder.root)
        assertFalse("wrong hash", files.fetch(offer(sha256 = "c".repeat(64)), apkSha, client))
        assertFalse("longer than offered", files.fetch(offer(size = 100), apkSha, client))
        assertFalse("missing", files.fetch(offer(path = "/none"), apkSha, client))
        assertFalse("unsafe hash", files.fetch(offer(sha256 = "../x"), apkSha, client))
        assertEquals(0, folder.root.list()!!.size)
    }

    @Test
    fun aFileDamagedAfterTheDownloadIsNotInstalled() {
        val files = DexMetadataFiles(folder.root)
        files.fetch(offer(), apkSha, client)
        val file: File = files.find(apkSha)!!
        file.writeBytes(content.copyOf(content.size - 1))
        assertNull(files.find(apkSha))
    }

    @Test
    fun onlyARealFailureGoesBackToTheSystemInstaller() {
        assertEquals(SessionOutcome.CONFIRM, sessionOutcome(PackageInstaller.STATUS_PENDING_USER_ACTION))
        assertEquals(SessionOutcome.INSTALLED, sessionOutcome(PackageInstaller.STATUS_SUCCESS))
        assertEquals(SessionOutcome.DECLINED, sessionOutcome(PackageInstaller.STATUS_FAILURE_ABORTED))
        assertEquals(SessionOutcome.DECLINED, sessionOutcome(PackageInstaller.STATUS_FAILURE_BLOCKED))
        assertEquals(SessionOutcome.FAILED, sessionOutcome(PackageInstaller.STATUS_FAILURE_INVALID))
        assertEquals("bad_dex_metadata", failureReason(1, "INSTALL_FAILED_BAD_DEX_METADATA: x"))
        assertEquals("session_status_6", failureReason(6, null))
    }
}
