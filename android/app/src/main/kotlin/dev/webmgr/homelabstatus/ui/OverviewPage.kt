package dev.webmgr.homelabstatus.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.webmgr.homelabstatus.AppModel
import dev.webmgr.homelabstatus.api.J

@Composable
fun OverviewPage(model: AppModel, nav: Nav, columns: Int) {
    val attention = model.overview["needs_attention"].arr
    val c = model.overview["counts"]
    PageScaffold(
        title = model.siteTitle, refreshing = model.refreshing, onRefresh = model::refresh,
        footer = { LoadFooter(model.loadError, model.loadedAt) },
    ) {
        header("Needs attention")
        when {
            model.overview.isNull && model.loadError == null -> card {
                Row(Modifier.padding(16.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    Text("Loading…", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            model.overview.isNull -> card { EmptyNote("Couldn't load the overview.") }
            attention.isEmpty() -> card {
                Row(Modifier.padding(16.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Icon(Icons.Filled.CheckCircle, contentDescription = null, tint = Tone.Good.color())
                    Text("Everything looks fine.", style = MaterialTheme.typography.bodyLarge)
                }
            }
            else -> rows(attention) { item ->
                val error = item["level"].str == "error"
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Icon(
                        if (error) Icons.Filled.Error else Icons.Filled.Warning,
                        contentDescription = if (error) "Problem" else "Warning",
                        tint = if (error) Tone.Bad.color() else Tone.Warn.color(),
                    )
                    Text(item["text"].text, style = MaterialTheme.typography.bodyLarge)
                }
            }
        }

        item {
            val cts = model.agents.flatMap { it["report"]["containers"].arr }
            val running = cts.count { it["status"].str == "running" } + (c["vms_running"].int ?: 0)
            val total = cts.size + (c["vms_total"].int ?: 0)
            val monitorsShown = model.status["monitors"].arr.count { !it["paused"].flag }
            val tiles = listOf<@Composable (Modifier) -> Unit>(
                { m -> Tile(m, "Containers & VMs", "$running", "$total", "running", if ((c["containers_stopped"].int ?: 0) > 0) Tone.Warn else Tone.Good) { nav.go(Page.Guests) } },
                { m -> Tile(m, "Public sites", c["monitors_up"].text, "$monitorsShown", "up", if ((c["monitors_down"].int ?: 0) > 0) Tone.Bad else Tone.Good) { nav.go(Page.Uptime) } },
                { m -> Tile(m, "Approvals", c["approvals_waiting"].text, null, "waiting for you", if ((c["approvals_waiting"].int ?: 0) > 0) Tone.Warn else Tone.Good) { nav.go(Page.Updates) } },
                { m -> Tile(m, "Agents", c["agents_online"].text, c["agents_total"].text, "online", if (c["agents_online"].int == c["agents_total"].int) Tone.Good else Tone.Bad) { nav.go(Page.Activity) } },
            )
            Column(Modifier.padding(horizontal = 16.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                tiles.chunked(columns).forEach { line ->
                    Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        line.forEach { it(Modifier.weight(1f).fillMaxHeight()) }
                    }
                }
            }
        }

        val core = model.infra["core"].arr
        if (core.isNotEmpty()) {
            header("Core servers")
            rows(core) { s ->
                InfoRow(
                    Tone.of(s["status"].str), s["name"].text,
                    subtitle = listOfNotNull(s["role"].str, s["ip"].str).joinToString(" · "),
                    trailing = s["uptime24h"].num?.let { "24 h ${Fmt.pct(it)}" },
                    toneLabel = s["status"].str ?: "unknown",
                )
            }
        }

        model.agents.forEach { a -> hostSection(a) }
    }
}

@Composable
private fun Tile(modifier: Modifier, title: String, value: String, of: String?, note: String, tone: Tone, onClick: () -> Unit) {
    val accent = if (tone == Tone.Good) MaterialTheme.colorScheme.onSurface else tone.color()
    Surface(
        onClick = onClick,
        modifier = modifier.clearAndSetSemantics {
            contentDescription = "$title: ${value.ifEmpty { "unknown" }}${if (!of.isNullOrEmpty()) " of $of" else ""} $note"
            role = Role.Button
        },
        shape = MaterialTheme.shapes.large,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        border = if (tone == Tone.Good) null else BorderStroke(1.dp, tone.color().copy(alpha = 0.55f)),
    ) {
        Column(Modifier.padding(14.dp)) {
            Text(
                title, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            Row(verticalAlignment = Alignment.Bottom) {
                Text(value.ifEmpty { "—" }, style = MaterialTheme.typography.headlineMedium.copy(fontWeight = FontWeight.Bold), color = accent)
                if (!of.isNullOrEmpty()) {
                    Text(
                        "/$of", style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(start = 2.dp, bottom = 4.dp),
                    )
                }
            }
            Text(note, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** One Proxmox host as its agent reports it. */
fun androidx.compose.foundation.lazy.LazyListScope.hostSection(a: J) {
    val h = a["report"]["host"]
    val online = a["online"].flag
    header("Proxmox host")
    val parts = mutableListOf<@Composable () -> Unit>()
    parts += {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            StatusDot(if (online) Tone.Good else Tone.Bad, if (online) "Agent online" else "Agent offline")
            Column(Modifier.weight(1f)) {
                Text(h["node"].str ?: a["name"].text, style = MaterialTheme.typography.titleMedium)
                Text(
                    if (online) "agent ${a["name"].text} · ${a["report"]["agentVersion"].text}"
                    else "agent ${a["name"].text} offline since ${Fmt.ago(a["receivedAt"].millis)}",
                    style = MaterialTheme.typography.bodySmall,
                    color = if (online) MaterialTheme.colorScheme.onSurfaceVariant else Tone.Bad.color(),
                )
            }
            if (h["rebootRequired"].flag) Pill("reboot needed", Tone.Warn)
        }
    }
    parts += {
        Column(Modifier.padding(vertical = 4.dp)) {
            Meter("CPU", h["cpu"].num)
            Meter("Memory", Fmt.frac(h["memory"]["used"].num, h["memory"]["total"].num),
                detail = if (h["memory"]["total"].num != null) "${Fmt.bytes(h["memory"]["used"].num)} of ${Fmt.bytes(h["memory"]["total"].num)}" else null)
            h["storage"].arr.forEach { s ->
                val f = Fmt.frac(s["used"].num, s["total"].num)
                Meter(s["name"].text, f, detail = f?.let { "${(it * 100).toInt()}% of ${Fmt.bytes(s["total"].num)}" })
            }
        }
    }
    parts += { LabeledRow("Proxmox", (h["pveVersion"].str ?: "—").substringBefore("/")) }
    parts += { LabeledRow("Up", h["uptime"].int?.let { Fmt.span(it) } ?: "—") }
    parts += { LabeledRow("Nightly updates", a["report"]["schedule"]["updates"].str ?: "—") }
    rows(parts) { it() }
}
