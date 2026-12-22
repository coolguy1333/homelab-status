package dev.webmgr.homelabstatus

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.edit
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * What the app remembers: the server's address and name (plain) and the device token (encrypted with an AES key that
 * lives in the Android Keystore and never leaves it). The token is never logged and the app has no backups.
 */
class Storage(context: Context) {
    private val prefs = context.getSharedPreferences("homelab", Context.MODE_PRIVATE)

    var server: String?
        get() = prefs.getString("server", null)
        set(v) = prefs.edit { if (v == null) remove("server") else putString("server", v) }

    var title: String?
        get() = prefs.getString("title", null)
        set(v) = prefs.edit { if (v == null) remove("title") else putString("title", v) }

    var deviceId: String?
        get() = prefs.getString("deviceId", null)
        set(v) = prefs.edit { if (v == null) remove("deviceId") else putString("deviceId", v) }

    var deviceName: String?
        get() = prefs.getString("deviceName", null)
        set(v) = prefs.edit { if (v == null) remove("deviceName") else putString("deviceName", v) }

    var pairedAt: Long
        get() = prefs.getLong("pairedAt", 0L)
        set(v) = prefs.edit { putLong("pairedAt", v) }

    var token: String?
        get() = prefs.getString("token", null)?.let { decrypt(it) }
        set(v) {
            val e = v?.let { encrypt(it) }
            prefs.edit(commit = true) { if (e == null) remove("token") else putString("token", e) }
        }

    fun forgetPairing() {
        prefs.edit(commit = true) { remove("token"); remove("deviceId"); remove("deviceName"); remove("pairedAt") }
    }

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return gen.generateKey()
    }

    private fun encrypt(plain: String): String? = try {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key())
        val out = c.doFinal(plain.toByteArray(Charsets.UTF_8))
        Base64.encodeToString(c.iv, Base64.NO_WRAP) + ":" + Base64.encodeToString(out, Base64.NO_WRAP)
    } catch (_: Exception) { null }

    private fun decrypt(stored: String): String? = try {
        val (iv, data) = stored.split(":", limit = 2)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)))
        String(c.doFinal(Base64.decode(data, Base64.NO_WRAP)), Charsets.UTF_8)
    } catch (_: Exception) { null } // key gone (app data moved, keystore reset): treated as not paired

    private companion object { const val ALIAS = "homelab-device-token" }
}
