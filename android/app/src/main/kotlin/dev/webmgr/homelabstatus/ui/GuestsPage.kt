package dev.webmgr.homelabstatus.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Backup
import androidx.compose.material.icons.outlined.CameraAlt
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material.icons.outlined.PowerSettingsNew
import androidx.compose.material.icons.outlined.RestartAlt
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.unit.dp
import dev.webmgr.homelabstatus.AppModel
import dev.webmgr.homelabstatus.api.J
import kotlin.math.roundToInt

/** "g|agent|vmid|ct" <-> a guest reference. */
data class GuestRef(val agent: String, val vmid: Int, val vm: Boolean) {
    val key get() = "g|$agent|$vmid|${if (vm) "vm" else "ct"}"

    companion object {
        fun parse(s: String?): GuestRef? {
            val p = s?.split("|") ?: return null
            if (p.size != 4 || p[0] != "g") return null
            return GuestRef(p[1], p[2].toIntOrNull() ?: return null, p[3] == "vm")
        }
    }
}

fun AppModel.guest(ref: GuestRef): J {
    val a = agents.firstOrNull { it["name"].str == ref.agent } ?: return J.Null
    return a["report"][if (ref.vm) "vms" else "containers"].arr.firstOrNull { it["vmid"].int == ref.vmid } ?: J.Null
}

/** Containers and VMs of every host. */
@Composable
fun GuestsPage(model: AppModel, nav: Nav, twoPane: Boolean) {
    var search by rememberSaveable { mutableStateOf("") }
    val listState = rememberLazyListState()
    val selected = GuestRef.parse(nav.detail)
    ListDetail(
        twoPane = twoPane, hasDetail = selected != null, placeholder = "Pick a container or VM to see it here.",
        list = {
            PageScaffold("CTs & VMs", model.refreshing, model::refresh, listState = listState, footer = { LoadFooter(model.loadError, model.loadedAt) }) {
                item { SearchField(search, { search = it }, "Name or ID") }
                val q = search.trim().lowercase()
                fun matches(g: J) = q.isEmpty() || g["name"].text.lowercase().contains(q) || g["vmid"].text.contains(q)
                var any = false
                model.agents.forEach { a ->
                    val agent = a["name"].text
                    val list = a["report"]["containers"].arr.filter(::matches).map { GuestRef(agent, it["vmid"].int ?: 0, false) to it } +
                        a["report"]["vms"].arr.filter(::matches).map { GuestRef(agent, it["vmid"].int ?: 0, true) to it }
                    if (list.isNotEmpty()) {
                        any = true
                        header(a["report"]["host"]["node"].str ?: agent)
                        rows(list) { (ref, g) -> GuestRow(g, ref.vm, selected = twoPane && ref == selected) { nav.open(ref.key) } }
                    }
                }
                if (!any) {
                    item { androidx.compose.foundation.layout.Spacer(androidx.compose.ui.Modifier.height(8.dp)) }
                    card {
                        EmptyNote(
                            when {
                                model.infra.isNull -> if (model.loadError != null) "Couldn't load the hosts." else "Loading…"
                                model.agents.isEmpty() -> "No agents report to this server yet. Install the connector agent on a Proxmox host (see agent/README.md)."
                                else -> "Nothing matches \"$search\"."
                            }
                        )
                    }
                }
            }
        },
        detail = { selected?.let { GuestDetail(model, it, onBack = if (twoPane) null else ({ nav.detail = null })) } },
    )
}

@Composable
private fun GuestRow(g: J, vm: Boolean, selected: Boolean, onClick: () -> Unit) {
    val updates = g["updates"]["count"].int ?: 0
    val running = g["status"].str == "running"
    InfoRow(
        tone = if (running) Tone.Good else Tone.Bad,
        toneLabel = g["status"].str ?: "unknown",
        title = "${g["name"].text}  ·  ${g["vmid"].text}",
        subtitle = if (running) "CPU ${((g["cpu"].num ?: 0.0) * 100).roundToInt()}% · memory ${((Fmt.frac(g["mem"].num, g["maxmem"].num) ?: 0.0) * 100).roundToInt()}%"
        else g["status"].text,
        selected = selected,
        onClick = onClick,
        end = {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                if (vm) Pill("VM")
                if (updates > 0) Pill(Fmt.plural(updates, "update"), if ((g["updates"]["security"].int ?: 0) > 0) Tone.Bad else Tone.Warn)
            }
        },
    )
}

@Composable
fun GuestDetail(model: AppModel, ref: GuestRef, onBack: (() -> Unit)?) {
    val g = model.guest(ref)
    var pending by remember { mutableStateOf<Pending?>(null) }
    val running = g["status"].str == "running"
    val services = model.infra["services"].arr.filter { it["agent"].str == ref.agent && it["vmid"].int == ref.vmid }

    fun ask(title: String, type: String, destructive: Boolean = false) {
        pending = Pending(
            "$title: ${g["name"].text} (${ref.vmid})?",
            if (type == "shutdown") "It stays off until someone starts it again." else "The agent on the host does this and reports under Activity.",
            title, destructive,
        ) { model.containerAction(ref.agent, type, ref.vmid) }
    }

    PageScaffold(g["name"].str ?: "${ref.vmid}", model.refreshing, model::refresh, onBack = onBack) {
        if (g.isNull) {
            card { EmptyNote(if (model.infra.isNull) "Loading…" else "This ${if (ref.vm) "VM" else "container"} is no longer reported.") }
            return@PageScaffold
        }
        header(if (ref.vm) "Virtual machine ${ref.vmid}" else "Container ${ref.vmid}")
        val parts = mutableListOf<@Composable () -> Unit>()
        parts += {
            LabeledRow("Status", g["status"].text) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    StatusDot(if (running) Tone.Good else Tone.Bad, g["status"].str ?: "unknown")
                    Text(g["status"].text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
        if (running) {
            parts += { Meter("CPU", g["cpu"].num) }
            parts += { Meter("Memory", Fmt.frac(g["mem"].num, g["maxmem"].num), "${Fmt.bytes(g["mem"].num)} of ${Fmt.bytes(g["maxmem"].num)}") }
            if (!ref.vm) parts += { Meter("Disk", Fmt.frac(g["disk"].num, g["maxdisk"].num), "${Fmt.bytes(g["disk"].num)} of ${Fmt.bytes(g["maxdisk"].num)}") }
            parts += { LabeledRow("Up", g["uptime"].int?.let { Fmt.span(it) } ?: "—") }
        }
        parts += { LabeledRow("Starts at boot", if (g["onboot"].flag) "yes" else "no") }
        rows(parts) { it() }

        if (!ref.vm) {
            header("Updates")
            val u = mutableListOf<@Composable () -> Unit>()
            u += { LabeledRow("Waiting", "${g["updates"]["count"].int ?: 0} (${g["updates"]["security"].int ?: 0} security)") }
            u += { LabeledRow("Checked", Fmt.ago(g["updates"]["checkedAt"].millis)) }
            if (!g["lastUpdate"].isNull) u += {
                InfoRow(Tone.of(g["lastUpdate"]["result"].str), "Last update ${Fmt.ago(g["lastUpdate"]["t"].millis)}", g["lastUpdate"]["msg"].str,
                    toneLabel = g["lastUpdate"]["result"].str ?: "unknown")
            }
            rows(u) { it() }
        }

        header("Backups")
        val b = mutableListOf<@Composable () -> Unit>()
        b += { LabeledRow("Last backup", Fmt.ago(g["backup"]["last"]["t"].millis)) }
        b += { LabeledRow("Kept", "${g["backup"]["count"].int ?: 0} · ${Fmt.bytes(g["backup"]["size"].num)}") }
        if (!ref.vm) b += { LabeledRow("Snapshots", "${g["snapshots"].arr.size}") }
        rows(b) { it() }

        if (services.isNotEmpty()) {
            header("Services")
            rows(services) { s ->
                val port = s["port"].int ?: 0
                InfoRow(
                    if (s["stale"].flag) Tone.Idle else Tone.of(s["status"].str),
                    if (port > 0) "${s["proc"].str ?: "port"} :$port" else "ping",
                    s["ip"].str, s["uptime24h"].num?.let { "24 h ${Fmt.pct(it)}" },
                    toneLabel = if (s["stale"].flag) "no fresh check" else s["status"].str ?: "unknown",
                )
            }
        }

        if (model.canControl && !ref.vm) {
            header("Actions")
            val acts = mutableListOf<@Composable () -> Unit>()
            if (running) {
                acts += { ActionRow("Reboot", Icons.Outlined.RestartAlt) { ask("Reboot", "reboot") } }
                if (!g["self"].flag) acts += { ActionRow("Shut down", Icons.Outlined.PowerSettingsNew, destructive = true) { ask("Shut down", "shutdown", true) } }
                acts += { ActionRow("Take a snapshot", Icons.Outlined.CameraAlt) { ask("Take a snapshot", "snapshot") } }
                acts += { ActionRow("Back up now", Icons.Outlined.Backup) { ask("Back up now", "backup") } }
                acts += { ActionRow("Check for updates", Icons.Outlined.Search) { ask("Check for updates", "check") } }
                if ((g["updates"]["count"].int ?: 0) > 0) acts += { ActionRow("Update now", Icons.Outlined.Download) { ask("Update now", "update") } }
            } else {
                acts += { ActionRow("Start", Icons.Outlined.PlayArrow) { ask("Start", "start") } }
            }
            rows(acts) { it() }
            footnote("The agent on the host carries these out. VMs are only watched: agents never change them.")
        } else if (!model.canControl) {
            item { androidx.compose.foundation.layout.Spacer(androidx.compose.ui.Modifier.height(16.dp)) }
            card { EmptyNote("View only: this device can't start, stop or update containers.") }
        }
    }
    PendingDialog(pending) { pending = null }
}
