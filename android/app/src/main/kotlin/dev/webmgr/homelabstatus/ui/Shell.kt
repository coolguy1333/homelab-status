package dev.webmgr.homelabstatus.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AccountCircle
import androidx.compose.material.icons.outlined.Backup
import androidx.compose.material.icons.outlined.Build
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.Dashboard
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material.icons.outlined.Inventory2
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.outlined.MonitorHeart
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.SystemUpdateAlt
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationDrawerItem
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.PermanentDrawerSheet
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.material3.windowsizeclass.WindowWidthSizeClass
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.webmgr.homelabstatus.AppModel
import dev.webmgr.homelabstatus.R

enum class Page(val id: String, val title: String, val icon: ImageVector, val main: Boolean = false) {
    Overview("overview", "Overview", Icons.Outlined.Dashboard, true),
    Guests("guests", "CTs & VMs", Icons.Outlined.Inventory2, true),
    Updates("updates", "Updates", Icons.Outlined.SystemUpdateAlt, true),
    Uptime("uptime", "Uptime", Icons.Outlined.MonitorHeart, true),
    Backups("backups", "Backups", Icons.Outlined.Backup),
    Schedule("schedule", "Schedule", Icons.Outlined.CalendarMonth),
    WebManager("webmanager", "WebManager", Icons.Outlined.Language),
    CI("ci", "Local CI", Icons.Outlined.Build),
    Ask("ask", "Ask agents", Icons.Outlined.Forum),
    Activity("activity", "Activity", Icons.Outlined.History),
    Logs("logs", "Logs", Icons.Outlined.Terminal),
    Servers("servers", "Servers", Icons.Outlined.Dns),
    Account("account", "Account", Icons.Outlined.AccountCircle),
    More("more", "More", Icons.Outlined.MoreHoriz);

    companion object {
        fun byId(id: String?): Page? = entries.firstOrNull { it.id == id }
        /** Everything but "More": what the rail and the drawer list. */
        val all get() = entries.filter { it != More }
        val extras get() = entries.filter { !it.main && it != More }
    }
}

/**
 * What is open: a page, and maybe one thing on it. The detail is a short string so it survives rotation:
 * "g|agent|vmid|ct" (a container), "g|agent|vmid|vm", "m|monitorId", "r|agent|runId".
 */
class Nav(page: Page, detail: String?) {
    var page by mutableStateOf(page)
    var detail by mutableStateOf(detail)

    fun go(p: Page) { page = p; detail = null }
    fun open(d: String) { detail = d }

    companion object {
        val Saver = listSaver<Nav, String?>(
            save = { listOf(it.page.id, it.detail) },
            restore = { Nav(Page.byId(it[0]) ?: Page.Overview, it[1]) },
        )
    }
}

/** A debug-build start straight on a page (see MainActivity). */
data class DebugStart(val screen: String?, val detail: String?)

@Composable
fun AppRoot(model: AppModel, widthClass: WindowWidthSizeClass, debugStart: DebugStart?, onDebugStartUsed: () -> Unit) {
    if (!model.paired) {
        PairScreen(model)
        return
    }
    if (model.locked) {
        LockScreen(model)
        return
    }
    val nav = rememberSaveable(saver = Nav.Saver) { Nav(Page.Overview, null) }
    LaunchedEffect(debugStart) {
        if (debugStart != null) {
            Page.byId(debugStart.screen)?.let { nav.go(it) }
            nav.detail = debugStart.detail
            onDebugStartUsed()
        }
    }
    val compact = widthClass == WindowWidthSizeClass.Compact
    val expanded = widthClass == WindowWidthSizeClass.Expanded
    // On a phone "More" holds the pages that don't fit the bar; on a tablet every page has its own entry.
    LaunchedEffect(compact) { if (!compact && nav.page == Page.More) nav.go(Page.Overview) }

    BackHandler(enabled = nav.detail != null || nav.page != Page.Overview) {
        when {
            nav.detail != null -> nav.detail = null
            compact && !nav.page.main && nav.page != Page.More -> nav.go(Page.More)
            else -> nav.go(Page.Overview)
        }
    }

    val snack = remember { SnackbarHostState() }
    LaunchedEffect(model.notice) {
        model.notice?.let { snack.showSnackbar(it, withDismissAction = true); model.notice = null }
    }

    // Two panes (list + detail) need room: an expanded window, or a medium one that is wide enough.
    val widthDp = with(LocalDensity.current) { LocalWindowInfo.current.containerSize.width.toDp().value }
    val twoPane = expanded || (widthClass == WindowWidthSizeClass.Medium && widthDp >= 760)

    if (compact) {
        Scaffold(
            bottomBar = { BottomBar(model, nav) },
            snackbarHost = { SnackbarHost(snack) },
            contentWindowInsets = WindowInsets(0),
        ) { pad ->
            Box(Modifier.padding(pad).consumeWindowInsets(pad)) { PageContent(model, nav, twoPane = false, compact = true) }
        }
    } else {
        Scaffold(snackbarHost = { SnackbarHost(snack) }, contentWindowInsets = WindowInsets(0)) { pad ->
            Row(Modifier.padding(pad).fillMaxSize()) {
                if (expanded) SideDrawer(model, nav) else SideRail(model, nav)
                Box(Modifier.weight(1f).fillMaxHeight()) { PageContent(model, nav, twoPane = twoPane, compact = false) }
            }
        }
    }
}

private fun badgeFor(model: AppModel, p: Page): Int = when (p) {
    Page.Overview -> model.overview["needs_attention"].arr.count { it["level"].str == "error" }
    Page.Updates -> model.overview["counts"]["approvals_waiting"].int ?: 0
    Page.Uptime -> model.status["counts"]["down"].int ?: 0
    else -> 0
}

private fun badgeWords(p: Page, n: Int): String = when (p) {
    Page.Overview -> "$n problem${if (n == 1) "" else "s"}"
    Page.Updates -> "$n waiting for approval"
    Page.Uptime -> "$n down"
    else -> "$n"
}

@Composable
private fun PageIcon(model: AppModel, p: Page) {
    val n = badgeFor(model, p)
    if (n > 0) {
        BadgedBox(badge = { Badge { Text("$n") } }, modifier = Modifier.semantics { contentDescription = "${p.title}, ${badgeWords(p, n)}" }) {
            Icon(p.icon, contentDescription = null)
        }
    } else Icon(p.icon, contentDescription = null)
}

@Composable
private fun BottomBar(model: AppModel, nav: Nav) {
    NavigationBar {
        listOf(Page.Overview, Page.Guests, Page.Updates, Page.Uptime, Page.More).forEach { p ->
            val selected = nav.page == p || (p == Page.More && !nav.page.main)
            NavigationBarItem(
                selected = selected,
                onClick = { if (nav.page == p) nav.detail = null else nav.go(p) },
                icon = { PageIcon(model, p) },
                label = { Text(p.title, maxLines = 1, overflow = TextOverflow.Ellipsis) },
            )
        }
    }
}

@Composable
private fun SideRail(model: AppModel, nav: Nav) {
    NavigationRail {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(vertical = 4.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Page.all.forEach { p ->
                NavigationRailItem(
                    selected = nav.page == p,
                    onClick = { if (nav.page == p) nav.detail = null else nav.go(p) },
                    icon = { PageIcon(model, p) },
                    label = { Text(p.title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.labelSmall) },
                )
            }
        }
    }
}

@Composable
private fun SideDrawer(model: AppModel, nav: Nav) {
    PermanentDrawerSheet(Modifier.width(264.dp), drawerContainerColor = MaterialTheme.colorScheme.surfaceContainerLow) {
        Column(
            Modifier
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 12.dp)
        ) {
            Row(Modifier.padding(start = 12.dp, top = 20.dp, bottom = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                Image(painterResource(R.drawable.logo), contentDescription = null, modifier = Modifier.size(32.dp))
                Spacer(Modifier.width(12.dp))
                Text(model.siteTitle, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            fun item(p: Page): @Composable () -> Unit = {
                val n = badgeFor(model, p)
                NavigationDrawerItem(
                    label = { Text(p.title) },
                    selected = nav.page == p,
                    onClick = { if (nav.page == p) nav.detail = null else nav.go(p) },
                    icon = { Icon(p.icon, contentDescription = null) },
                    badge = if (n > 0) ({ Badge { Text("$n") } }) else null,
                    modifier = Modifier.height(48.dp).semantics { if (n > 0) contentDescription = "${p.title}, ${badgeWords(p, n)}" },
                )
            }
            Page.all.filter { it.main }.forEach { item(it)() }
            HorizontalDivider(Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
            Page.extras.filter { it != Page.Account }.forEach { item(it)() }
            HorizontalDivider(Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
            item(Page.Account)()
            Spacer(Modifier.height(12.dp))
        }
    }
}

@Composable
private fun PageContent(model: AppModel, nav: Nav, twoPane: Boolean, compact: Boolean) {
    // Pages under "More" get a back arrow on a phone.
    val back: (() -> Unit)? = if (compact && !nav.page.main && nav.page != Page.More) ({ nav.go(Page.More) }) else null
    when (nav.page) {
        Page.Overview -> OverviewPage(model, nav, columns = if (compact) 2 else 4)
        Page.Guests -> GuestsPage(model, nav, twoPane)
        Page.Updates -> UpdatesPage(model, nav, twoPane)
        Page.Uptime -> UptimePage(model, nav, twoPane)
        Page.More -> MorePage(model, nav)
        Page.Backups -> BackupsPage(model, back)
        Page.Schedule -> SchedulePage(model, back)
        Page.WebManager -> WebManagerPage(model, back)
        Page.CI -> CIPage(model, back)
        Page.Ask -> AskPage(model, back)
        Page.Activity -> ActivityPage(model, back)
        Page.Logs -> LogsPage(model, back)
        Page.Servers -> ServersPage(model, back)
        Page.Account -> AccountPage(model, back)
    }
}

/** A list with a detail: side by side when there is room, otherwise the detail replaces the list. */
@Composable
fun ListDetail(
    twoPane: Boolean,
    hasDetail: Boolean,
    placeholder: String,
    list: @Composable () -> Unit,
    detail: @Composable () -> Unit,
) {
    if (twoPane) {
        androidx.compose.foundation.layout.BoxWithConstraints(Modifier.fillMaxSize()) {
          val listWidth = (maxWidth * 0.42f).coerceIn(340.dp, 440.dp)
          Row(Modifier.fillMaxSize()) {
            Box(Modifier.width(listWidth).fillMaxHeight()) {
                androidx.compose.runtime.CompositionLocalProvider(LocalListPane provides true) { list() }
            }
            VerticalDivider()
            Box(Modifier.weight(1f).fillMaxHeight()) {
                if (hasDetail) detail() else {
                    Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
                        Text(placeholder, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
          }
        }
    } else if (hasDetail) detail() else list()
}

@Composable
fun FullWidth(content: @Composable () -> Unit) = Box(Modifier.fillMaxWidth()) { content() }
