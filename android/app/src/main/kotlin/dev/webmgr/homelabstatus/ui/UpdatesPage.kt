package dev.webmgr.homelabstatus.ui

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.material3.ButtonDefaults
import dev.webmgr.homelabstatus.AppModel
import dev.webmgr.homelabstatus.api.J
import dev.webmgr.homelabstatus.api.seg

private fun hostName(a: J) = a["report"]["host"]["node"].str ?: a["name"].text

/** What is waiting for approval, what is being installed right now, and the last update runs. */
@Composable
fun UpdatesPage(model: AppModel, nav: Nav, twoPane: Boolean) {
    val listState = rememberLazyListState()
    var pending by remember { mutableStateOf<Pending?>(null) }
    val guestRef = GuestRef.parse(nav.detail)
    val runRef = nav.detail?.split("|")?.takeIf { it.size == 3 && it[0] == "r" }

    ListDetail(
        twoPane = twoPane, hasDetail = guestRef != null || runRef != null, placeholder = "Pick a container or an update run to see it here.",
        list = {
            PageScaffold("Updates", model.refreshing, model::refresh, listState = listState, footer = { LoadFooter(model.loadError, model.loadedAt) }) {
                val waiting = model.agents.flatMap { a -> a["report"]["pending"].arr.filter { a["decisions"][it["id"].text].isNull }.map { a to it } }
                val answered = model.agents.flatMap { a -> a["report"]["pending"].arr.filter { !a["decisions"][it["id"].text].isNull }.map { a to it } }
                header("Waiting for approval")
                if (waiting.isEmpty() && answered.isEmpty()) card {
                    EmptyNote(if (model.infra.isNull) (if (model.loadError != null) "Couldn't load." else "Loading…") else "Nothing is waiting for you.")
                }
                // Waiting and answered requests share one card (two cards stacked here looked like a slip).
                rows(waiting.map { Triple(it.first, it.second, false) } + answered.map { Triple(it.first, it.second, true) }) { (a, item, done) ->
                    if (!done) {
                        Approval(model, a["name"].text, item) { approve ->
                            pending = Pending(
                                if (approve) "Approve this?" else "Deny this?",
                                item["summary"].text + "\n\n" + if (approve) "The agent runs this as root on the host." else "The agent will not do this.",
                                if (approve) "Approve" else "Deny", destructive = !approve,
                            ) { model.decide(a["name"].text, item["id"].text, approve) }
                        }
                    } else {
                        val d = a["decisions"][item["id"].text]["decision"].text
                        InfoRow(Tone.Warn, item["summary"].text, "${if (d == "approve") "Approved" else "Denied"}: the agent is on it", toneLabel = "in progress")
                    }
                }

                // An agent can run two at once: its own run (or the backup server's) and a Proxmox host update.
                model.agents.flatMap { a -> listOf("progress", "hostProgress").filter { !a[it].isNull }.map { a to a[it] } }.forEach { (a, p) ->
                    header("Running now on ${hostName(a)}")
                    card {
                        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(p["title"].str ?: "Update run", style = MaterialTheme.typography.titleSmall)
                            val total = p["total"].num
                            if (total != null && total > 0) {
                                LinearProgressIndicator(progress = { ((p["done"].num ?: 0.0) / total).coerceIn(0.0, 1.0).toFloat() }, modifier = Modifier.fillMaxWidth())
                            }
                            p["log"].arr.takeLast(4).forEach { l ->
                                Text(l["m"].text, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                }

                header("Updates waiting")
                val withUpdates = model.agents.flatMap { a ->
                    a["report"]["containers"].arr.filter { (it["updates"]["count"].int ?: 0) > 0 }.map { a["name"].text to it }
                }
                if (withUpdates.isEmpty()) card { EmptyNote(if (model.infra.isNull) "—" else "Every container is up to date (installed nightly).") }
                rows(withUpdates) { (agent, c) ->
                    val ref = GuestRef(agent, c["vmid"].int ?: 0, false)
                    InfoRow(
                        if ((c["updates"]["security"].int ?: 0) > 0) Tone.Bad else Tone.Warn, c["name"].text,
                        "${c["updates"]["count"].text} waiting, ${c["updates"]["security"].text} security",
                        toneLabel = "updates waiting", selected = twoPane && guestRef == ref,
                    ) { nav.open(ref.key) }
                }

                model.agents.forEach { a ->
                    val agent = a["name"].text
                    header("Recent runs on ${hostName(a)}")
                    val runs = a["runs"].arr.take(6)
                    val parts = mutableListOf<@Composable () -> Unit>()
                    if (runs.isEmpty()) parts += { EmptyNote("No runs yet.") }
                    runs.forEach { r ->
                        parts += {
                            val lvl = r["level"].str
                            InfoRow(
                                if (lvl == "error") Tone.Bad else if (lvl == "warn") Tone.Warn else Tone.Good,
                                r["title"].text, r["summary"].str?.lineSequence()?.firstOrNull(), Fmt.ago(r["t"].millis),
                                toneLabel = lvl ?: "info",
                                selected = twoPane && runRef?.getOrNull(1) == agent && runRef.getOrNull(2) == r["id"].text,
                            ) { nav.open("r|$agent|${r["id"].text}") }
                        }
                    }
                    if (model.canControl) parts += {
                        ActionRow("Check host updates now", Icons.Outlined.Search) {
                            pending = Pending("Check host updates now on ${hostName(a)}?", "The agent looks for new packages on the Proxmox host itself.", "Check") {
                                model.containerAction(agent, "check-updates", null)
                            }
                        }
                    }
                    rows(parts) { it() }
                }
            }
        },
        detail = {
            val back: (() -> Unit)? = if (twoPane) null else ({ nav.detail = null })
            when {
                guestRef != null -> GuestDetail(model, guestRef, back)
                runRef != null -> RunLog(model, runRef[1], runRef[2], back)
            }
        },
    )
    PendingDialog(pending) { pending = null }
}

@Composable
private fun Approval(model: AppModel, agent: String, item: J, decide: (Boolean) -> Unit) {
    var showDetails by rememberSaveable(item["id"].text) { mutableStateOf(false) }
    var showPackages by rememberSaveable(item["id"].text + "p") { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().padding(16.dp).animateContentSize(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(item["summary"].text, style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold))
        Text("$agent · asked ${Fmt.ago(item["t"].millis)}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        item["details"].str?.takeIf { it.isNotBlank() }?.let { d ->
            Expander("Details", showDetails) { showDetails = it }
            if (showDetails) SelectionContainer {
                Text(d, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        val pk = item["packages"].arr
        if (pk.isNotEmpty()) {
            Expander(Fmt.plural(pk.size, "package"), showPackages) { showPackages = it }
            if (showPackages) pk.take(200).forEach { p ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(p["name"].text, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                    if (p["security"].flag) Pill("security", Tone.Bad)
                }
            }
        }
        if (model.canControl) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End)) {
                OutlinedButton(onClick = { decide(false) }, colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error)) { Text("Deny") }
                Button(onClick = { decide(true) }) { Text("Approve") }
            }
        }
    }
}

@Composable
fun Expander(label: String, open: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        Modifier
            .clickable(role = Role.Button) { onChange(!open) }
            .padding(vertical = 4.dp)
            .semantics { stateDescription = if (open) "Expanded" else "Collapsed" },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
        Icon(if (open) Icons.Filled.ExpandLess else Icons.Filled.ExpandMore, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
    }
}

/** One update run and its log lines. */
@Composable
fun RunLog(model: AppModel, agent: String, runId: String, onBack: (() -> Unit)?) {
    val summary = model.agents.firstOrNull { it["name"].str == agent }?.get("runs")?.arr?.firstOrNull { it["id"].text == runId } ?: J.Null
    var full by remember(agent, runId) { mutableStateOf<J?>(null) }
    var loaded by remember(agent, runId) { mutableStateOf(false) }
    LaunchedEffect(agent, runId) { full = model.fetch("infra/${seg(agent)}/runs/${seg(runId)}"); loaded = true }
    val run = if (full?.isNull == false) full!! else summary
    PageScaffold(run["title"].str ?: "Update run", model.refreshing, onRefresh = {
        model.refresh()
    }, onBack = onBack) {
        header("Run")
        val parts = mutableListOf<@Composable () -> Unit>()
        parts += { LabeledRow("Started", Fmt.whenAt(run["t"].millis)) }
        val t = run["t"].num ?: 0.0
        val end = run["end"].num ?: 0.0
        parts += { LabeledRow("Took", if (end > t) Fmt.span(((end - t) / 1000).toInt()) else "—") }
        run["summary"].str?.let { s -> parts += { Text(s, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(16.dp)) } }
        rows(parts) { it() }
        header("Log")
        val lines = run["log"].arr.ifEmpty { run["lines"].arr }
        if (lines.isEmpty()) card { EmptyNote(if (!loaded) "Loading…" else "No log lines kept for this run.") }
        rows(lines) { l -> LogLine(l["m"].str ?: l["msg"].text, l["l"].str ?: l["level"].str) }
    }
}
