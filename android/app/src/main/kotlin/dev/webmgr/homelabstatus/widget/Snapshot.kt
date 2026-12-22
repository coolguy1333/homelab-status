package dev.webmgr.homelabstatus.widget

import android.content.Context
import dev.webmgr.homelabstatus.api.J
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.File

/**
 * The small summary the home-screen widgets show. It is built from /api/app/status, /api/app/overview and (for the
 * Updates widget) /api/app/infra, and kept in a file so the widgets can draw without the network.
 */
data class Snapshot(
    val paired: Boolean,
    val title: String = "Homelab Status",
    /** When the server last answered (null = never). */
    val updatedAt: Long? = null,
    /** The last refresh failed: why. The numbers are then from [updatedAt]. */
    val error: String? = null,
    val attention: List<Line> = emptyList(),
    val sitesUp: Int = 0,
    val sitesTotal: Int = 0,
    val sitesDown: Int = 0,
    val approvals: Int = 0,
    val agentsOnline: Int = 0,
    val agentsTotal: Int = 0,
    val monitors: List<Mon> = emptyList(),
    val approvalTitles: List<String> = emptyList(),
    val updates: List<GuestUpdates> = emptyList(),
    /** [approvalTitles] and [updates] came from /infra (else they are unknown, not empty). */
    val hasInfra: Boolean = false,
) {
    data class Line(val level: String, val text: String)
    data class Mon(val name: String, val status: String, val paused: Boolean, val uptime24h: Double?)
    data class GuestUpdates(val name: String, val host: String, val count: Int, val security: Int)

    val problems: Int get() = attention.size

    fun toJson(): JsonObject = JsonObject(mapOf(
        "paired" to JsonPrimitive(paired), "title" to JsonPrimitive(title),
        "updatedAt" to (updatedAt?.let { JsonPrimitive(it) } ?: JsonNull), "error" to JsonPrimitive(error),
        "attention" to JsonArray(attention.map { JsonObject(mapOf("level" to JsonPrimitive(it.level), "text" to JsonPrimitive(it.text))) }),
        "sitesUp" to JsonPrimitive(sitesUp), "sitesTotal" to JsonPrimitive(sitesTotal), "sitesDown" to JsonPrimitive(sitesDown),
        "approvals" to JsonPrimitive(approvals), "agentsOnline" to JsonPrimitive(agentsOnline), "agentsTotal" to JsonPrimitive(agentsTotal),
        "monitors" to JsonArray(monitors.map {
            JsonObject(mapOf("name" to JsonPrimitive(it.name), "status" to JsonPrimitive(it.status), "paused" to JsonPrimitive(it.paused), "uptime24h" to JsonPrimitive(it.uptime24h)))
        }),
        "approvalTitles" to JsonArray(approvalTitles.map { JsonPrimitive(it) }),
        "updates" to JsonArray(updates.map {
            JsonObject(mapOf("name" to JsonPrimitive(it.name), "host" to JsonPrimitive(it.host), "count" to JsonPrimitive(it.count), "security" to JsonPrimitive(it.security)))
        }),
        "hasInfra" to JsonPrimitive(hasInfra),
    ))

    companion object {
        val Unpaired = Snapshot(paired = false)
        private const val MAX_MONITORS = 60

        fun fromJson(j: J): Snapshot? {
            if (j["paired"].isNull) return null
            return Snapshot(
                paired = j["paired"].flag, title = j["title"].str ?: "Homelab Status", updatedAt = j["updatedAt"].long, error = j["error"].str,
                attention = j["attention"].arr.map { Line(it["level"].text, it["text"].text) },
                sitesUp = j["sitesUp"].int ?: 0, sitesTotal = j["sitesTotal"].int ?: 0, sitesDown = j["sitesDown"].int ?: 0,
                approvals = j["approvals"].int ?: 0, agentsOnline = j["agentsOnline"].int ?: 0, agentsTotal = j["agentsTotal"].int ?: 0,
                monitors = j["monitors"].arr.map { Mon(it["name"].text, it["status"].text, it["paused"].flag, it["uptime24h"].num) },
                approvalTitles = j["approvalTitles"].arr.mapNotNull { it.str },
                updates = j["updates"].arr.map { GuestUpdates(it["name"].text, it["host"].text, it["count"].int ?: 0, it["security"].int ?: 0) },
                hasInfra = j["hasInfra"].flag,
            )
        }

        /**
         * The widgets' view of the server's answers. [infra] may be null (not fetched): the approval titles and
         * containers with updates then stay as they were in [previous].
         */
        fun from(status: J, overview: J, infra: J?, now: Long, previous: Snapshot? = null): Snapshot {
            val c = overview["counts"]
            val monitors = status["monitors"].arr
            val shown = monitors.filterNot { it["paused"].flag }
            val mons = monitors.map { Mon(it["name"].str ?: it["id"].text, it["status"].str ?: "unknown", it["paused"].flag, it["uptime"]["24h"].num) }
                .sortedWith(compareBy<Mon>({ if (it.paused) 3 else when (it.status) { "down" -> 0; "pending" -> 1; else -> 2 } }, { it.name.lowercase() }))
                .take(MAX_MONITORS)
            val agents = infra?.get("agents")?.arr
            return Snapshot(
                paired = true,
                title = status["title"].str?.takeIf { it.isNotBlank() } ?: previous?.title ?: "Homelab Status",
                updatedAt = now,
                error = null,
                attention = overview["needs_attention"].arr.map { Line(it["level"].str ?: "warn", it["text"].text) },
                sitesUp = c["monitors_up"].int ?: shown.count { it["status"].str == "up" },
                sitesTotal = shown.size,
                sitesDown = c["monitors_down"].int ?: shown.count { it["status"].str == "down" },
                approvals = c["approvals_waiting"].int ?: 0,
                agentsOnline = c["agents_online"].int ?: 0,
                agentsTotal = c["agents_total"].int ?: 0,
                monitors = mons,
                approvalTitles = agents?.flatMap { a ->
                    a["report"]["pending"].arr.filter { a["decisions"][it["id"].text].isNull }.map { it["summary"].str ?: it["id"].text }
                } ?: previous?.approvalTitles.orEmpty(),
                updates = agents?.flatMap { a ->
                    val host = a["report"]["host"]["node"].str ?: a["name"].text
                    a["report"]["containers"].arr.filter { (it["updates"]["count"].int ?: 0) > 0 }
                        .map { GuestUpdates(it["name"].text, host, it["updates"]["count"].int ?: 0, it["updates"]["security"].int ?: 0) }
                }?.sortedWith(compareByDescending<GuestUpdates> { it.security }.thenByDescending { it.count })
                    ?: previous?.updates.orEmpty(),
                hasInfra = agents != null || (previous?.hasInfra ?: false),
            )
        }
    }
}

/** The snapshot file, and a flow the widgets draw from (the same process gets new numbers at once). */
object SnapshotStore {
    private const val FILE = "widget-snapshot.json"
    @Volatile private var state: MutableStateFlow<Snapshot>? = null

    private fun file(context: Context) = File(context.filesDir, FILE)

    fun load(context: Context): Snapshot =
        try { file(context).takeIf { it.exists() }?.readText()?.let { Snapshot.fromJson(J.parse(it)) } } catch (_: Exception) { null }
            ?: Snapshot.Unpaired

    @Synchronized
    fun flow(context: Context): StateFlow<Snapshot> = state ?: MutableStateFlow(load(context.applicationContext)).also { state = it }

    @Synchronized
    fun save(context: Context, s: Snapshot) {
        val f = file(context)
        val tmp = File(f.parentFile, "$FILE.tmp")
        tmp.writeText(s.toJson().toString())
        tmp.renameTo(f)
        (state ?: MutableStateFlow(s).also { state = it }).value = s
    }
}
