package dev.webmgr.homelabstatus.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.NotificationsActive
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.outlined.Logout
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.PaddingValues
import androidx.core.content.edit
import dev.webmgr.homelabstatus.AppModel
import dev.webmgr.homelabstatus.notify.NotifySettings
import dev.webmgr.homelabstatus.notify.Notifier
import dev.webmgr.homelabstatus.BuildConfig
import dev.webmgr.homelabstatus.api.J
import dev.webmgr.homelabstatus.api.seg
import kotlinx.coroutines.launch

// ---------------------------------------------------------------- More (phone)

/** The pages that don't fit the phone's bottom bar. */
@Composable
fun MorePage(model: AppModel, nav: Nav) {
    PageScaffold("More", model.refreshing, model::refresh) {
        item { Spacer(Modifier.height(8.dp)) }
        rows(Page.extras.filter { it != Page.Account }) { p -> MoreRow(p) { nav.go(p) } }
        item { Spacer(Modifier.height(16.dp)) }
        rows(listOf(Page.Account)) { p -> MoreRow(p) { nav.go(p) } }
        footnote(
            "${model.siteTitle} ${model.status["version"].text} · paired as ${model.userName.ifEmpty { "—" }}" +
                if (model.canControl) "" else " (view only)"
        )
    }
}

@Composable
private fun MoreRow(p: Page, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).heightIn(min = 56.dp).padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Icon(p.icon, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
        Text(p.title, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

// ---------------------------------------------------------------- Account

@Composable
fun AccountPage(model: AppModel, onBack: (() -> Unit)?) {
    var pending by remember { mutableStateOf<Pending?>(null) }
    val context = androidx.compose.ui.platform.LocalContext.current
    var notify by remember { mutableStateOf(Notifier.settings(context)) }
    var permitted by remember { mutableStateOf(Notifier.permitted(context)) }
    val askPermission = androidx.activity.compose.rememberLauncherForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.RequestPermission(),
    ) { permitted = Notifier.permitted(context) }
    fun change(s: NotifySettings) {
        val turnedOn = s.any && (s.sites && !notify.sites || s.problems && !notify.problems || s.approvals && !notify.approvals || s.warnings && !notify.warnings)
        notify = s
        Notifier.saveSettings(context, s)
        if (turnedOn && !Notifier.permitted(context) && android.os.Build.VERSION.SDK_INT >= 33)
            askPermission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
    }
    PageScaffold("Account", model.refreshing, model::refresh, onBack = onBack) {
        header("Paired")
        group(
            { LabeledRow("Server", model.serverBase ?: "—") },
            { LabeledRow("Paired by", model.userName.ifEmpty { "—" }) },
            { LabeledRow("This device", model.deviceName ?: "—") },
            { LabeledRow("Sign-in", "Pairing code") },
            { LabeledRow("Can control", if (model.canControl) "yes" else "no, view only") },
            if (model.pairedAt > 0) ({ LabeledRow("Paired", Fmt.whenAt(model.pairedAt)) }) else null,
        )
        item { Spacer(Modifier.height(16.dp)) }
        card {
            ActionRow("Unpair this device", Icons.AutoMirrored.Outlined.Logout, destructive = true) {
                pending = Pending(
                    "Unpair this device?",
                    "This device forgets its pairing and goes back to the pairing screen. To end it on the server too, revoke it in Settings > Phone app on the website.",
                    "Unpair", destructive = true,
                ) { model.unpairFromServer() }
            }
        }
        footnote("Revoking it on the website (Settings > Phone app) stops this device at once.")
        if (model.noScreenLock) footnote("This device has no screen lock, so the app can't ask for your fingerprint, face or PIN. Set one in Android Settings > Security.")
        header("Notifications")
        group(
            { SwitchRow("Sites down and back up", notify.sites) { change(notify.copy(sites = it)) } },
            { SwitchRow("Problems", notify.problems) { change(notify.copy(problems = it)) } },
            { SwitchRow("Approvals waiting", notify.approvals) { change(notify.copy(approvals = it)) } },
            { SwitchRow("Warnings", notify.warnings) { change(notify.copy(warnings = it)) } },
        )
        if (notify.any && !permitted) {
            item { Spacer(Modifier.height(8.dp)) }
            card {
                ActionRow("Allow notifications", Icons.Outlined.NotificationsActive) {
                    // The system asks only so often; after that the switch is in Android's settings.
                    val prefs = context.getSharedPreferences("notify", android.content.Context.MODE_PRIVATE)
                    val asked = prefs.getInt("asked", 0)
                    if (android.os.Build.VERSION.SDK_INT >= 33 && asked < 2 && androidx.core.content.ContextCompat.checkSelfPermission(context, android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                        prefs.edit { putInt("asked", asked + 1) }
                        askPermission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
                    }
                    else context.startActivity(android.content.Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, context.packageName))
                }
            }
            footnote("Notifications are not allowed for this app yet, so nothing can be shown.")
        }
        footnote("Checked in the background about every 15 minutes, so not instant. Nothing is shown while the app is open.")
        header("About")
        group(
            { LabeledRow("App", BuildConfig.VERSION_NAME) },
            { LabeledRow("Server version", model.status["version"].text) },
        )
    }
    PendingDialog(pending) { pending = null }
}

// ---------------------------------------------------------------- Backups

@Composable
fun BackupsPage(model: AppModel, onBack: (() -> Unit)?) {
    PageScaffold("Backups", model.refreshing, model::refresh, onBack = onBack, footer = { LoadFooter(model.loadError, model.loadedAt) }) {
        if (model.infra.isNull) { card { EmptyNote(if (model.loadError != null) "Couldn't load." else "Loading…") }; return@PageScaffold }
        // Every agent reports the same backup server: show each once.
        val pbs = model.agents.flatMap { it["report"]["backups"]["pbs"].arr }
            .associateBy { "${it["storage"].text}@${it["server"].text}" }.values.sortedBy { it["storage"].text }
        pbs.forEach { p ->
            header("Backup server")
            val parts = mutableListOf<@Composable () -> Unit>()
            parts += {
                InfoRow(
                    if (p["reachable"].flag) Tone.Good else Tone.Bad, p["storage"].text, p["server"].text,
                    toneLabel = if (p["reachable"].flag) "reachable" else "not reachable",
                )
            }
            parts += { Meter(p["datastore"].str ?: "Datastore", Fmt.frac(p["used"].num, p["total"].num), "${Fmt.bytes(p["used"].num)} of ${Fmt.bytes(p["total"].num)}") }
            parts += { LabeledRow("Backups", "${p["count"].text} · ${p["guests"].text} guests") }
            parts += { LabeledRow("In the last 24 h", p["last24h"].text) }
            parts += { LabeledRow("Verified", "${p["verifiedOk"].text} ok · ${p["verifyFailed"].text} failed · ${p["unverified"].text} not yet") }
            parts += { LabeledRow("Newest", Fmt.ago(p["last"].millis)) }
            if ((p["staleGuests"].int ?: 0) > 0) parts += {
                Row(Modifier.padding(16.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Icon(Icons.Filled.Warning, contentDescription = null, tint = Tone.Warn.color())
                    Text("${p["staleGuests"].text} guest(s) with no backup in 3 days", color = Tone.Warn.color())
                }
            }
            rows(parts) { it() }
        }

        header("Guests")
        val guests = model.agents.flatMap { a -> (a["report"]["containers"].arr + a["report"]["vms"].arr).map { (a["report"]["host"]["node"].str ?: a["name"].text) to it } }
        if (guests.isEmpty()) card { EmptyNote("No guests reported.") }
        val now = System.currentTimeMillis()
        rows(guests) { (host, g) ->
            val last = g["backup"]["last"]["t"].millis
            val stale = last == null || now - last > 26 * 3600_000L
            InfoRow(
                if (stale) Tone.Bad else Tone.Good, "${g["name"].text} ${g["vmid"].text}",
                "$host · ${g["backup"]["count"].int ?: 0} kept · ${Fmt.bytes(g["backup"]["size"].num)}",
                if (last == null) "never" else Fmt.ago(last), toneLabel = if (stale) "no recent backup" else "backed up",
            )
        }

        val jobs = model.infra["backups"]["jobs"].arr
        if (jobs.isNotEmpty()) {
            header("Backup jobs")
            rows(jobs) { j ->
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        StatusDot(if (j["enabled"].flag) Tone.Good else Tone.Idle, if (j["enabled"].flag) "enabled" else "disabled")
                        Text(j["name"].str ?: j["id"].text, style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold), modifier = Modifier.weight(1f, fill = false))
                        if (j["managed"].flag) Pill("plan", Tone.Good)
                    }
                    Text(
                        (j["scheduleText"].str ?: j["schedule"].text) + if (j["enabled"].flag) "" else " · disabled",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    val next = j["nextRuns"][0].millis
                    if (next != null && j["enabled"].flag) {
                        Text("Next ${Fmt.whenAt(next)} · to ${j["target"].str ?: j["storage"].text}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    j["lastRuns"].arr.forEach { r ->
                        val st = r["status"].str
                        Text(
                            "${r["host"].text}: ${st ?: "no result"} ${Fmt.ago(r["t"].millis)}" + (r["duration"].num?.let { ", took ${Fmt.span((it / 1000).toInt())}" } ?: ""),
                            style = MaterialTheme.typography.bodySmall,
                            color = if (st == null || st == "OK") MaterialTheme.colorScheme.onSurfaceVariant else Tone.Bad.color(),
                        )
                    }
                }
            }
        }

        val tasks = model.agents.flatMap { a -> a["report"]["backups"]["tasks"].arr.map { (a["report"]["host"]["node"].str ?: a["name"].text) to it } }
            .sortedByDescending { it.second["t"].num ?: 0.0 }.take(20)
        if (tasks.isNotEmpty()) {
            header("Recent runs")
            rows(tasks) { (host, t) ->
                val st = t["status"].str
                InfoRow(
                    when (st) { "OK" -> Tone.Good; "running" -> Tone.Warn; else -> Tone.Bad },
                    "$host ${t["vmid"].int?.let { "guest $it" } ?: "backup job"}",
                    if (st == "OK") null else st, Fmt.ago(t["t"].millis), toneLabel = st ?: "unknown",
                )
            }
        }

        header("Backup plan")
        val plan = model.infra["backupPlan"]
        group({ LabeledRow("Backup plan", if (plan["enabled"].flag) "on" else if (plan["saved"].flag) "saved, off" else "off") })
        footnote("The backup plan is changed on the website.")
    }
}

// ---------------------------------------------------------------- Schedule

/** Everything that runs on a timer, soonest first (read only, like the site's Schedule tab). */
@Composable
fun SchedulePage(model: AppModel, onBack: (() -> Unit)?) {
    var kind by rememberSaveable { mutableStateOf("all") }
    var search by rememberSaveable { mutableStateOf("") }
    var housekeeping by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(model.loadedAt) { model.load(AppModel.Extra.Schedule) }
    val sc = model.schedule
    PageScaffold("Schedule", model.refreshing, { model.refresh(); model.load(AppModel.Extra.Schedule) }, onBack = onBack) {
        val kinds = sc["kinds"].obj
        item {
            LazyRow(contentPadding = PaddingValues(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                item { FilterChip(selected = kind == "all", onClick = { kind = "all" }, label = { Text("All kinds") }) }
                items(kinds.keys.sorted()) { k -> FilterChip(selected = kind == k, onClick = { kind = k }, label = { Text(kinds[k]?.text ?: k) }) }
            }
        }
        item { SearchField(search, { search = it }, "Job or host") }
        card { SwitchRow("System housekeeping", housekeeping) { housekeeping = it } }

        val q = search.trim().lowercase()
        val jobs = sc["jobs"].arr.filter { j ->
            (kind == "all" || j["kind"].str == kind) && (housekeeping || !j["housekeeping"].flag) &&
                (q.isEmpty() || j["name"].text.lowercase().contains(q) || j["where"].text.lowercase().contains(q))
        }.sortedBy { it["nextRuns"][0].num ?: Double.MAX_VALUE }
        header("${Fmt.plural(jobs.size, "job")} · times in ${sc["tz"].str ?: "host time"}")
        if (jobs.isEmpty()) card { EmptyNote(if (sc.isNull) "Loading…" else "No jobs match.") }
        rows(jobs.take(300)) { j ->
            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(j["name"].text, style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold), modifier = Modifier.weight(1f))
                    if (!j["enabled"].flag) Pill("off")
                }
                Text(
                    listOf(j["kindLabel"].str ?: j["kind"].text, j["where"].str ?: j["host"].str).filterNot { it.isNullOrBlank() }.distinct().joinToString(" · "),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(j["scheduleText"].str ?: j["schedule"].text, style = MaterialTheme.typography.bodySmall)
                Row(verticalAlignment = Alignment.CenterVertically) {
                    val next = j["nextRuns"][0].millis
                    if (next != null) {
                        Icon(Icons.Filled.Schedule, contentDescription = "Next run", modifier = Modifier.padding(end = 4.dp).height(14.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        Text(Fmt.ago(next), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Spacer(Modifier.weight(1f))
                    val last = j["lastRun"]["t"].millis
                    if (last != null) {
                        val st = j["lastRun"]["status"].text
                        Text(
                            "last ${Fmt.ago(last)} $st".trim(), style = MaterialTheme.typography.bodySmall,
                            color = if (st in listOf("OK", "ok", "")) MaterialTheme.colorScheme.onSurfaceVariant else Tone.Bad.color(),
                        )
                    }
                }
            }
        }
        if (jobs.size > 300) footnote("Showing the first 300. Search or pick a kind to see the rest.")
    }
}

// ---------------------------------------------------------------- WebManager

@Composable
fun WebManagerPage(model: AppModel, onBack: (() -> Unit)?) {
    LaunchedEffect(model.loadedAt) { model.load(AppModel.Extra.WebManager) }
    val wm = model.webmanager
    PageScaffold("WebManager", model.refreshing, { model.refresh(); model.load(AppModel.Extra.WebManager) }, onBack = onBack) {
        item { Spacer(Modifier.height(8.dp)) }
        when {
            wm.isNull -> card { EmptyNote("Loading…") }
            !wm["enabled"].flag -> card { EmptyNote("Not set up: set WEBMANAGER_STATUS_URLS and WEBMANAGER_STATUS_TOKEN on the server to show WebManager here.") }
            else -> {
                header("Servers")
                val servers = wm["servers"].arr
                if (servers.isEmpty()) card { EmptyNote("No servers.") }
                rows(servers) { s ->
                    val d = s["data"]["server"]
                    val ok = s["reachable"].flag
                    InfoRow(
                        if (ok) Tone.Good else Tone.Bad, s["name"].str ?: s["url"].text,
                        if (ok) listOfNotNull(d["role"].str, d["version"].str?.let { "v$it" }).joinToString(" · ") else s["error"].str ?: "not answering",
                        Fmt.ago(s["checkedAt"].millis), toneLabel = if (ok) "reachable" else "not reachable",
                    )
                }
                header("Sites and apps")
                val sites = wm["sites"].arr.sortedBy { it["name"].text.lowercase() }
                if (sites.isEmpty()) card { EmptyNote("No sites.") }
                rows(sites) { s ->
                    val st = s["monitor"]["status"].str ?: if (s["status"].str == "running") "up" else s["status"].str
                    InfoRow(
                        Tone.of(st), s["name"].text,
                        listOfNotNull(s["kind"].str, s["hostnames"][0].str, s["status"].str).joinToString(" · "),
                        s["monitor"]["uptime30d"].num?.let { Fmt.pct(it) }, toneLabel = st ?: "unknown",
                    )
                }
            }
        }
    }
}

// ---------------------------------------------------------------- Local CI

@Composable
fun CIPage(model: AppModel, onBack: (() -> Unit)?) {
    LaunchedEffect(model.loadedAt) { model.load(AppModel.Extra.CI) }
    var pending by remember { mutableStateOf<Pending?>(null) }
    val ci = model.ci
    fun short(repo: String) = repo.substringAfterLast('/')
    PageScaffold("Local CI", model.refreshing, { model.refresh(); model.load(AppModel.Extra.CI) }, onBack = onBack) {
        item { Spacer(Modifier.height(8.dp)) }
        when {
            ci.isNull -> card { EmptyNote("Loading…") }
            !ci["enabled"].flag -> card { EmptyNote("Not set up: set GITHUB_CI_TOKEN on the server to show GitHub Actions runners and jobs.") }
            else -> {
                ci["error"].str?.takeIf { it.isNotBlank() }?.let { e ->
                    card {
                        Row(Modifier.padding(16.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Icon(Icons.Filled.Warning, contentDescription = null, tint = Tone.Warn.color()); Text(e)
                        }
                    }
                }
                header("Running now")
                val running = ci["runners"].arr.filter { it["busy"].flag } + ci["github"].arr
                if (running.isEmpty()) card { EmptyNote("Nothing is running.") }
                val now = System.currentTimeMillis()
                rows(running) { r ->
                    val job = if (r["job"].isNull) r else r["job"]
                    InfoRow(
                        Tone.Warn, job["name"].str ?: r["name"].text,
                        "${short(r["repo"].str ?: job["repo"].text)} · ${if (r["job"].isNull) "GitHub-hosted" else r["name"].text}",
                        job["startedAt"].millis?.let { Fmt.span(((now - it) / 1000).toInt()) }, toneLabel = "running",
                    )
                }
                header("Waiting")
                val queue = ci["queue"].arr
                if (queue.isEmpty()) card { EmptyNote("No jobs waiting.") }
                rows(queue) { j ->
                    val canRun = model.canControl && ci["extra"]["enabled"].flag && j["kind"].str == "homelab" && !j["fromFork"].flag
                    InfoRow(
                        Tone.Idle, j["name"].text, "${short(j["repo"].text)} · ${j["status"].text}", Fmt.ago(j["createdAt"].millis), toneLabel = "waiting",
                        end = if (canRun) ({
                            OutlinedButton(onClick = {
                                val id = j["id"].long ?: return@OutlinedButton
                                pending = Pending("Start a runner for this job now?", j["name"].text, "Run now") { model.runNow(id) }
                            }) { Text("Run now") }
                        }) else null,
                    )
                }
                header("Recent jobs")
                val recent = ci["recent"].arr.take(40)
                if (recent.isEmpty()) card { EmptyNote("No finished jobs seen yet.") }
                rows(recent) { j ->
                    val where = j["pr"].int?.let { " · PR #$it" } ?: j["branch"].str?.let { " · $it" } ?: ""
                    InfoRow(
                        Tone.of(j["conclusion"].str), j["name"].text, "${short(j["repo"].text)} · ${j["conclusion"].str ?: "finished"}$where",
                        Fmt.ago(j["completedAt"].millis), toneLabel = j["conclusion"].str ?: "finished",
                    )
                }
            }
        }
    }
    PendingDialog(pending) { pending = null }
}

// ---------------------------------------------------------------- Ask agents

/** Messages to the agents and their answers. Each agent runs them on its own host. */
@Composable
fun AskPage(model: AppModel, onBack: (() -> Unit)?) {
    var target by rememberSaveable { mutableStateOf("_all") }
    var text by rememberSaveable { mutableStateOf("") }
    var pending by remember { mutableStateOf<Pending?>(null) }
    val keyboard = LocalSoftwareKeyboardController.current
    val focus = LocalFocusManager.current
    PageScaffold("Ask agents", model.refreshing, model::refresh, onBack = onBack, footer = { LoadFooter(model.loadError, model.loadedAt) }) {
        item { Spacer(Modifier.height(8.dp)) }
        if (model.canControl) {
            card {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("Ask", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        item { FilterChip(selected = target == "_all", onClick = { target = "_all" }, label = { Text("Every agent") }) }
                        items(model.agents) { a ->
                            val n = a["name"].text
                            FilterChip(selected = target == n, onClick = { target = n }, label = { Text("$n · ${a["report"]["host"]["node"].str ?: "host"}") })
                        }
                    }
                    OutlinedTextField(
                        value = text, onValueChange = { text = it.take(4000) }, label = { Text("What should the agent look at?") },
                        minLines = 2, maxLines = 6, modifier = Modifier.fillMaxWidth(),
                    )
                    Button(
                        onClick = {
                            keyboard?.hide(); focus.clearFocus()
                            val t = text.trim()
                            pending = Pending("Send this to ${if (target == "_all") "every agent" else target}?", t, "Send") {
                                text = ""; model.ask(target, t)
                            }
                        },
                        enabled = text.isNotBlank(), modifier = Modifier.align(Alignment.End),
                    ) {
                        Icon(Icons.AutoMirrored.Outlined.Send, contentDescription = null)
                        Spacer(Modifier.padding(start = 8.dp))
                        Text("Send")
                    }
                }
            }
            footnote("Agents act as root on their Proxmox host. Ask for what you would do yourself.")
        } else {
            card { EmptyNote("View only: this device can't send the agents work.") }
        }

        header("Recent")
        val tasks = model.agents.flatMap { a -> a["tasks"].arr.map { a["name"].text to it } }.sortedByDescending { it.second["createdAt"].num ?: 0.0 }.take(30)
        if (tasks.isEmpty()) card { EmptyNote(if (model.infra.isNull) "Loading…" else "Nothing asked yet.") }
        rows(tasks) { (agent, t) -> TaskRow(agent, t) }
    }
    PendingDialog(pending) { pending = null }
}

@Composable
private fun TaskRow(agent: String, t: J) {
    var open by rememberSaveable(agent + t["id"].text) { mutableStateOf(false) }
    val st = t["status"].str
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button) { open = !open }
                .semantics { stateDescription = if (open) "Answer shown" else "Answer hidden" }
        ) {
            InfoRow(
                Tone.of(when (st) { "done" -> "ok"; "failed" -> "failed"; else -> "pending" }), t["text"].text,
                "$agent · ${t["status"].text} · ${Fmt.ago(t["createdAt"].millis)}", toneLabel = st ?: "unknown",
            )
        }
        if (open) {
            SelectionContainer {
                Text(
                    t["output"].str ?: "No answer yet.", style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(start = 38.dp, end = 16.dp, bottom = 14.dp),
                )
            }
        }
    }
}

// ---------------------------------------------------------------- Activity and logs

@Composable
fun ActivityPage(model: AppModel, onBack: (() -> Unit)?) {
    var events by remember { mutableStateOf<List<Pair<String, J>>?>(null) }
    var onlyProblems by rememberSaveable { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val agentNames = model.agents.map { it["name"].text }
    suspend fun load() {
        val all = mutableListOf<Pair<String, J>>()
        for (a in agentNames) model.fetch("infra/${seg(a)}/events")?.let { r -> all += r["events"].arr.map { a to it } }
        events = all.sortedByDescending { it.second["t"].num ?: 0.0 }
    }
    LaunchedEffect(agentNames, model.loadedAt) { load() }
    PageScaffold("Activity", model.refreshing, { model.refresh(); scope.launch { load() } }, onBack = onBack) {
        item { Spacer(Modifier.height(8.dp)) }
        card { SwitchRow("Only warnings and errors", onlyProblems) { onlyProblems = it } }
        val shown = events.orEmpty().filter { !onlyProblems || it.second["level"].text in listOf("error", "warn") }.take(300)
        header("Newest first")
        if (shown.isEmpty()) card {
            EmptyNote(if (events == null) (if (model.infra.isNull || agentNames.isNotEmpty()) "Loading…" else "No agents.") else "Nothing to show.")
        }
        rows(shown) { (agent, e) ->
            val lvl = e["level"].str
            InfoRow(
                when (lvl) { "error" -> Tone.Bad; "warn" -> Tone.Warn; else -> Tone.Idle }, e["msg"].text,
                "$agent · ${Fmt.whenAt(e["t"].millis)}", toneLabel = lvl ?: "info",
            )
        }
    }
}

@Composable
fun LogsPage(model: AppModel, onBack: (() -> Unit)?) {
    val agentNames = model.agents.map { it["name"].text }
    var agent by rememberSaveable { mutableStateOf("") }
    if (agent.isEmpty() && agentNames.isNotEmpty()) agent = agentNames.first()
    var lines by remember { mutableStateOf<List<J>?>(null) }
    val scope = rememberCoroutineScope()
    suspend fun load() {
        if (agent.isEmpty()) return
        lines = model.fetch("infra/${seg(agent)}/logs")?.get("lines")?.arr ?: lines
    }
    LaunchedEffect(agent, model.loadedAt) { load() }
    PageScaffold("Logs", model.refreshing, { model.refresh(); scope.launch { load() } }, onBack = onBack) {
        if (agentNames.size > 1) item {
            LazyRow(contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                items(model.agents) { a ->
                    val n = a["name"].text
                    FilterChip(selected = agent == n, onClick = { if (agent != n) { agent = n; lines = null } }, label = { Text("$n · ${a["report"]["host"]["node"].str ?: "host"}") })
                }
            }
        }
        header(if (agent.isEmpty()) "Newest first" else "$agent · newest first")
        val shown = lines.orEmpty().takeLast(300).reversed()
        if (shown.isEmpty()) card {
            EmptyNote(if (agentNames.isEmpty()) (if (model.infra.isNull) "Loading…" else "No agents.") else if (lines == null) "Loading…" else "No log lines.")
        }
        rows(shown) { l ->
            LogLine(l["m"].text, l["l"].str, Fmt.whenAt(l["t"].millis) + (l["p"].str?.takeIf { it.isNotEmpty() }?.let { " · $it" } ?: ""))
        }
    }
}

// ---------------------------------------------------------------- Servers

/** The pair of status servers (um-ha): which is primary, their versions, when the replica last copied. */
@Composable
fun ServersPage(model: AppModel, onBack: (() -> Unit)?) {
    LaunchedEffect(model.loadedAt) { model.load(AppModel.Extra.Servers) }
    val sv = model.servers
    PageScaffold("Servers", model.refreshing, { model.refresh(); model.load(AppModel.Extra.Servers) }, onBack = onBack) {
        item { Spacer(Modifier.height(8.dp)) }
        when {
            sv.isNull -> card { EmptyNote("Loading…") }
            !sv["available"].flag -> card {
                EmptyNote("This dashboard isn't running on the um-ha server pair (or um-ha isn't answering: ${sv["error"].str ?: "unknown error"}).")
            }
            else -> {
                listOf("This server" to sv["self"], "The other server" to sv["peer"]).filterNot { it.second.isNull }.forEach { (title, x) ->
                    header(title)
                    val parts = mutableListOf<@Composable () -> Unit>()
                    parts += { LabeledRow("Name", x["hostname"].str ?: x["ip"].str ?: "server") }
                    x["ip"].str?.let { ip -> parts += { LabeledRow("Address", ip) } }
                    x["label"].str?.let { l -> parts += { LabeledRow("Label", l) } }
                    parts += { LabeledRow("Role", (x["role"].str ?: "—") + if (x["preferred"].flag) " · preferred primary" else "") }
                    if (!x["reachable"].isNull) parts += {
                        LabeledRow("Reachable", "") {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                StatusDot(if (x["reachable"].flag) Tone.Good else Tone.Bad, if (x["reachable"].flag) "reachable" else "not reachable")
                                Text(if (x["reachable"].flag) "yes" else "no", color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                    if (!x["reachable"].isNull && !x["reachable"].flag) parts += {
                        EmptyNote(x["error"].str ?: "Not answering")
                    }
                    listOf("CPU" to "cpu", "Memory" to "memory", "Disk" to "disk").forEach { (label, k) ->
                        x[k].num?.let { v -> parts += { Meter(label, (v / 100).coerceIn(0.0, 1.0), detail = "${v.toInt()}%") } }
                    }
                    parts += { LabeledRow("Version", listOfNotNull(x["version"].str, x["commit"].str?.take(7)).joinToString(" · ").ifEmpty { "—" }) }
                    x["syncedAt"].millis?.let { s -> parts += { LabeledRow("Last copy", Fmt.ago(s)) } }
                    parts += { LabeledRow("Installs updates itself", if (x["autoInstall"].isBool && !x["autoInstall"].flag) "no" else "yes") }
                    rows(parts) { it() }
                }
                footnote("Checking for and installing versions is done on the website.")
            }
        }
    }
}
