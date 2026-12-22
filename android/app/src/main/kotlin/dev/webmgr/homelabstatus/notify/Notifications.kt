package dev.webmgr.homelabstatus.notify

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import dev.webmgr.homelabstatus.MainActivity
import dev.webmgr.homelabstatus.R
import dev.webmgr.homelabstatus.api.J
import dev.webmgr.homelabstatus.widget.Snapshot
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Which kinds of notification the person wants (Account > Notifications). */
data class NotifySettings(
    val sites: Boolean = true,
    val problems: Boolean = true,
    val approvals: Boolean = true,
    val warnings: Boolean = false,
) {
    val any: Boolean get() = sites || problems || approvals || warnings
}

/** What was last seen (and so already announced, or deliberately not announced). */
data class NotifyState(
    val down: Set<String> = emptySet(),
    val errors: Set<String> = emptySet(),
    val warnings: Set<String> = emptySet(),
    val approvals: Int = 0,
) {
    fun toJson(): String = JsonObject(mapOf(
        "down" to JsonArray(down.map { JsonPrimitive(it) }),
        "errors" to JsonArray(errors.map { JsonPrimitive(it) }),
        "warnings" to JsonArray(warnings.map { JsonPrimitive(it) }),
        "approvals" to JsonPrimitive(approvals),
    )).toString()

    companion object {
        fun fromJson(text: String?): NotifyState? {
            val j = J.parse(text ?: return null)
            if (j.isNull) return null
            return NotifyState(
                j["down"].arr.mapNotNull { it.str }.toSet(), j["errors"].arr.mapNotNull { it.str }.toSet(),
                j["warnings"].arr.mapNotNull { it.str }.toSet(), j["approvals"].int ?: 0,
            )
        }
    }
}

enum class Channel(val id: String) { Important("important"), General("general") }

data class Notice(val channel: Channel, val key: String, val title: String, val text: String, val page: String)

object NotifyDiff {
    /** "Agent x offline — last report 6 h ago" and "… 7 h ago" are the same problem. */
    fun key(text: String): String = text.replace(Regex("\\d+"), "#")

    /**
     * What is new in [snap] compared with [old] (null = first run: only remember). Every kind is always tracked, so
     * switching one on later does not announce what was already there. [post] = false (app in front) only remembers.
     */
    fun diff(old: NotifyState?, snap: Snapshot, settings: NotifySettings, post: Boolean): Pair<List<Notice>, NotifyState> {
        val down = snap.monitors.filter { !it.paused && it.status == "down" }.map { it.name }.toSet()
        val upNow = snap.monitors.filter { !it.paused && it.status == "up" }.map { it.name }.toSet()
        val errorLines = snap.attention.filter { it.level == "error" }.associateBy { key(it.text) }
        val warnLines = snap.attention.filter { it.level == "warn" }.associateBy { key(it.text) }
        val now = NotifyState(down, errorLines.keys, warnLines.keys, snap.approvals)
        if (old == null || !post) return emptyList<Notice>() to now

        val out = mutableListOf<Notice>()
        if (settings.sites) {
            (down - old.down).sorted().forEach { out += Notice(Channel.Important, "down:$it", "Site down", "$it is not answering.", "uptime") }
            (old.down - down).filter { it in upNow }.sorted().forEach { out += Notice(Channel.General, "down:$it", "Back up", "$it is answering again.", "uptime") }
        }
        if (settings.problems) (errorLines.keys - old.errors).forEach {
            out += Notice(Channel.Important, "error:$it", "Problem", errorLines.getValue(it).text, "overview")
        }
        if (settings.warnings) (warnLines.keys - old.warnings).forEach {
            out += Notice(Channel.General, "warn:$it", "Warning", warnLines.getValue(it).text, "overview")
        }
        if (settings.approvals && snap.approvals > old.approvals) {
            val n = snap.approvals
            out += Notice(Channel.General, "approvals", "Approvals", if (n == 1) "1 waiting for your approval" else "$n waiting for your approval", "updates")
        }
        return out to now
    }
}

/** Settings, the remembered state, and posting. */
object Notifier {
    private const val PREFS = "notify"

    /** True while an activity of the app is on screen (MainActivity keeps it). Then nothing is posted. */
    @Volatile var foreground = false

    private fun prefs(c: Context) = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun settings(c: Context): NotifySettings = prefs(c).let {
        NotifySettings(it.getBoolean("sites", true), it.getBoolean("problems", true), it.getBoolean("approvals", true), it.getBoolean("warnings", false))
    }

    fun saveSettings(c: Context, s: NotifySettings) {
        val was = settings(c)
        prefs(c).edit {
            putBoolean("sites", s.sites); putBoolean("problems", s.problems); putBoolean("approvals", s.approvals); putBoolean("warnings", s.warnings)
            // From all off to something on: the next check only remembers what is there now.
            if (!was.any && s.any) remove("state")
        }
    }

    /** Unpaired or revoked: forget what was seen (the next pairing starts by only remembering). */
    fun clearState(c: Context) = prefs(c).edit { remove("state") }

    fun permitted(c: Context): Boolean =
        (Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(c, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
            NotificationManagerCompat.from(c).areNotificationsEnabled()

    /** A fresh snapshot from the server: post what is new, remember the rest. */
    @Synchronized
    fun process(c: Context, snap: Snapshot, forcePost: Boolean = false) {
        if (!snap.paired || snap.error != null || snap.updatedAt == null) return
        val settings = settings(c)
        val old = NotifyState.fromJson(prefs(c).getString("state", null))
        val post = forcePost || (!foreground && settings.any)
        val (notices, now) = NotifyDiff.diff(old, snap, settings, post)
        prefs(c).edit { putString("state", now.toJson()) }
        if (notices.isNotEmpty() && permitted(c)) post(c, notices)
    }

    fun ensureChannels(c: Context) {
        val nm = c.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(Channel.Important.id, "Important", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "A site goes down, or a problem needs you"
        })
        nm.createNotificationChannel(NotificationChannel(Channel.General.id, "General", NotificationManager.IMPORTANCE_DEFAULT).apply {
            description = "Sites back up, approvals waiting, warnings"
        })
    }

    @android.annotation.SuppressLint("MissingPermission") // checked in permitted()
    private fun post(c: Context, notices: List<Notice>) {
        ensureChannels(c)
        val nm = NotificationManagerCompat.from(c)
        notices.forEach { n ->
            val id = n.key.hashCode()
            val open = PendingIntent.getActivity(
                c, id,
                Intent(c, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                    putExtra(MainActivity.EXTRA_PAGE, n.page)
                },
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            nm.notify(id, NotificationCompat.Builder(c, n.channel.id)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(n.title)
                .setContentText(n.text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(n.text))
                .setPriority(if (n.channel == Channel.Important) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
                .setColor(0xFF16A34A.toInt())
                .setContentIntent(open)
                .setAutoCancel(true)
                .build())
        }
    }
}
