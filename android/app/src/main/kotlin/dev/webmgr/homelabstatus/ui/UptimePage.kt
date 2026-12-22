package dev.webmgr.homelabstatus.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Pause
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.webmgr.homelabstatus.AppModel
import dev.webmgr.homelabstatus.api.J
import dev.webmgr.homelabstatus.api.seg
import kotlinx.coroutines.launch
import java.util.Locale
import kotlin.math.roundToInt

/** Public sites checked by the server, and internal services checked by the agents. */
@Composable
fun UptimePage(model: AppModel, nav: Nav, twoPane: Boolean) {
    var search by rememberSaveable { mutableStateOf("") }
    var onlyProblems by rememberSaveable { mutableStateOf(false) }
    val listState = rememberLazyListState()
    val selected = nav.detail?.takeIf { it.startsWith("m|") }?.removePrefix("m|")

    ListDetail(
        twoPane = twoPane, hasDetail = selected != null, placeholder = "Pick a site to see its checks here.",
        list = {
            PageScaffold("Uptime", model.refreshing, model::refresh, listState = listState, footer = { LoadFooter(model.loadError, model.loadedAt) }) {
                val c = model.status["counts"]
                item {
                    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp)) {
                        Count(c["up"].int, "up", Tone.Good, Modifier.weight(1f))
                        Count(c["down"].int, "down", Tone.Bad, Modifier.weight(1f))
                        Count(c["pending"].int, "pending", Tone.Warn, Modifier.weight(1f))
                        Count(c["paused"].int, "paused", Tone.Idle, Modifier.weight(1f))
                    }
                }
                item { SearchField(search, { search = it }, "Site or address") }
                card { SwitchRow("Only problems", onlyProblems) { onlyProblems = it } }

                val q = search.trim().lowercase()
                val monitors = model.status["monitors"].arr.filter { m ->
                    (q.isEmpty() || m["name"].text.lowercase().contains(q) || (m["target"].str ?: "").lowercase().contains(q)) &&
                        (!onlyProblems || m["status"].str == "down" || m["status"].str == "pending")
                }
                header("Public sites")
                if (monitors.isEmpty()) card {
                    EmptyNote(
                        when {
                            model.status.isNull -> if (model.loadError != null) "Couldn't load." else "Loading…"
                            model.status["monitors"].arr.isEmpty() -> "No monitors yet. Add them on the website."
                            onlyProblems && q.isEmpty() -> "No problems: every site is up."
                            else -> "No monitors match."
                        }
                    )
                }
                rows(monitors) { m ->
                    val id = m["id"].text
                    MonitorRow(m, selected = twoPane && selected == id) { nav.open("m|$id") }
                }

                val services = model.infra["services"].arr.filter { !onlyProblems || it["status"].str == "down" }
                if (services.isNotEmpty()) {
                    header("Internal services")
                    rows(services) { s ->
                        val port = s["port"].int ?: 0
                        InfoRow(
                            if (s["stale"].flag) Tone.Idle else Tone.of(s["status"].str),
                            "${s["container"].text} ${if (port > 0) ":$port" else "ping"}",
                            listOfNotNull(s["proc"].str, s["ip"].str, if (s["stale"].flag) "no fresh check" else null).joinToString(" · "),
                            s["uptime24h"].num?.let { Fmt.pct(it) },
                            toneLabel = if (s["stale"].flag) "no fresh check" else s["status"].str ?: "unknown",
                        )
                    }
                }
            }
        },
        detail = { selected?.let { MonitorDetail(model, it, if (twoPane) null else ({ nav.detail = null })) } },
    )
}

@Composable
private fun Count(n: Int?, label: String, tone: Tone, modifier: Modifier) {
    val v = n ?: 0
    Column(modifier.clearAndSetSemantics { contentDescription = "$v $label" }, horizontalAlignment = Alignment.CenterHorizontally) {
        Text(
            "$v", style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.Bold),
            color = if (v > 0 && tone != Tone.Good) tone.color() else MaterialTheme.colorScheme.onSurface,
        )
        Text(label, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun MonitorRow(m: J, selected: Boolean, onClick: () -> Unit) {
    val paused = m["paused"].flag
    InfoRow(
        tone = if (paused) Tone.Idle else Tone.of(m["status"].str),
        toneLabel = if (paused) "paused" else m["status"].str ?: "unknown",
        title = m["name"].text,
        subtitle = null,
        selected = selected,
        onClick = onClick,
        below = { RecentBars(m["recent"].arr) },
        end = {
            Column(horizontalAlignment = Alignment.End) {
                Text(if (paused) "paused" else Fmt.pct(m["uptime"]["24h"].num), style = MaterialTheme.typography.bodyMedium)
                val ms = m["last"]["ms"].num
                if (ms != null && !paused) Text("${ms.roundToInt()} ms", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        },
    )
}

@Composable
fun MonitorDetail(model: AppModel, id: String, onBack: (() -> Unit)?) {
    var detail by remember(id) { mutableStateOf<J?>(null) }
    var pending by remember { mutableStateOf<Pending?>(null) }
    val scope = rememberCoroutineScope()
    suspend fun reload() { detail = model.fetch("monitors/${seg(id)}") ?: detail }
    LaunchedEffect(id, model.loadedAt) { reload() }
    val m = model.status["monitors"].arr.firstOrNull { it["id"].str == id } ?: detail ?: J.Null
    val paused = m["paused"].flag

    PageScaffold(m["name"].str ?: "Monitor", model.refreshing, onRefresh = { model.refresh(); scope.launch { reload() } }, onBack = onBack) {
        if (m.isNull) {
            card { EmptyNote(if (detail == null) "Loading…" else "This monitor is gone.") }
            return@PageScaffold
        }
        header("Now")
        val parts = mutableListOf<@Composable () -> Unit>()
        parts += {
            LabeledRow("Status", "") {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    StatusDot(if (paused) Tone.Idle else Tone.of(m["status"].str), if (paused) "paused" else m["status"].str ?: "unknown")
                    Text(if (paused) "paused" else m["status"].text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
        m["target"].str?.let { t -> parts += { LabeledRow("Checks", listOfNotNull(m["type"].str?.uppercase(Locale.ROOT), t).joinToString(" ")) } }
        parts += { LabeledRow("Last check", Fmt.ago(m["last"]["t"].millis) + (m["last"]["msg"].str?.let { " · $it" } ?: "")) }
        parts += { LabeledRow("Response", m["avgMs24h"].num?.let { "${it.roundToInt()} ms average (24 h)" } ?: "—") }
        m["cert"]["daysLeft"].int?.let { d -> parts += { LabeledRow("Certificate", "$d days left") } }
        rows(parts) { it() }

        header("Uptime")
        rows(listOf("24h" to "24 hours", "7d" to "7 days", "30d" to "30 days", "90d" to "90 days")) { (k, label) ->
            LabeledRow(label, Fmt.pct(m["uptime"][k].num))
        }

        if (model.canControl) {
            header("Actions")
            val name = m["name"].text
            rows(listOf<@Composable () -> Unit>(
                {
                    ActionRow("Check now", Icons.Outlined.Refresh) {
                        pending = Pending("Check $name now?", null, "Check") { model.checkNow(id) { reload() } }
                    }
                },
                {
                    ActionRow(if (paused) "Resume" else "Pause", if (paused) Icons.Outlined.PlayArrow else Icons.Outlined.Pause) {
                        pending = Pending(
                            "${if (paused) "Resume" else "Pause"} $name?",
                            if (paused) "Checks start again." else "No checks and no alerts until it is resumed.",
                            if (paused) "Resume" else "Pause",
                        ) { model.setPaused(id, !paused) { reload() } }
                    }
                },
            )) { it() }
        }

        header("Recent events")
        val ev = detail?.get("events")?.arr.orEmpty()
        if (ev.isEmpty()) card { EmptyNote(if (detail == null) "Loading…" else "No status changes recorded.") }
        rows(ev.take(30)) { e ->
            InfoRow(
                Tone.of(e["status"].str), e["status"].text.replaceFirstChar { it.titlecase() },
                e["msg"].str, Fmt.ago(e["t"].millis), toneLabel = e["status"].str ?: "unknown",
            )
        }
    }
    PendingDialog(pending) { pending = null }
}
