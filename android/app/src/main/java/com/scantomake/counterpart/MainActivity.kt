package com.scantomake.counterpart

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.NavigationRailItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import com.scantomake.counterpart.api.PublishedModelLink
import com.scantomake.counterpart.app.AppState
import com.scantomake.counterpart.app.Counterpart
import com.scantomake.counterpart.app.Notifications
import com.scantomake.counterpart.app.WatchService
import com.scantomake.counterpart.pairing.PairingLink
import com.scantomake.counterpart.scan.ScanScreen
import com.scantomake.counterpart.ui.CIcons
import com.scantomake.counterpart.ui.CounterpartTheme
import com.scantomake.counterpart.ui.FilamentLibraryScreen
import com.scantomake.counterpart.ui.FindYourMacScreen
import com.scantomake.counterpart.ui.HomeScreen
import com.scantomake.counterpart.ui.NewProjectScreen
import com.scantomake.counterpart.ui.NotifyPermissionScreen
import com.scantomake.counterpart.ui.Palette
import com.scantomake.counterpart.ui.PrintSheetScreen
import com.scantomake.counterpart.ui.PrintersScreen
import com.scantomake.counterpart.ui.PrintingScreen
import com.scantomake.counterpart.ui.ProjectScreen
import com.scantomake.counterpart.ui.SettingsScreen
import com.scantomake.counterpart.ui.WelcomeScreen

class MainActivity : ComponentActivity() {
    companion object {
        const val EXTRA_PROJECT = "projectId"
        const val WELCOMED = "CounterpartWelcomed"
        const val ASKED_NOTIFICATIONS = "CounterpartAskedNotifications"
        /** A link shared into the app (a MakerWorld page), waiting for the New screen. */
        var sharedText: String? = null
    }

    private val state: AppState get() = AppState.of(this)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        handle(intent)
        setContent { CounterpartTheme { Root() } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    private fun handle(intent: Intent?) {
        intent ?: return
        intent.getStringExtra(EXTRA_PROJECT)?.let { id ->
            // A notification opens Printing for a print still going, Print for "Print"/"Try Again", else the project.
            state.route.value = when (intent.getStringExtra(Notifications.EXTRA_SCREEN)) { "printing" -> "printing/$id"; "print" -> "print/$id"; else -> id }
        }
        val data = intent.dataString
        if (intent.action == Intent.ACTION_VIEW && data != null && PairingLink.isPairingLink(data)) state.pendingLink.value = data
        if (intent.action == Intent.ACTION_SEND) {
            val text = intent.getStringExtra(Intent.EXTRA_TEXT) ?: return
            if (PairingLink.isPairingLink(text.trim())) state.pendingLink.value = text.trim()
            else if (PublishedModelLink.find(text) != null) { sharedText = text; state.route.value = "new" }
        }
    }

    override fun onResume() {
        super.onResume()
        WatchService.stop(this)
        state.startFollowing()
    }

    override fun onPause() {
        super.onPause()
        // Leaving while a print or a design runs: keep following it, so notifications arrive in seconds.
        if (!isChangingConfigurations && !state.needsMac && state.anyRunning && Notifications.allowed(this)) WatchService.start(this)
        state.stopFollowing()
    }

    @Composable
    private fun Root() {
        val prefs = Counterpart.instance.prefs
        val status by state.status.collectAsState()
        val pendingLink by state.pendingLink.collectAsState()
        var welcomed by remember { mutableStateOf(prefs.getBoolean(WELCOMED, false)) }
        var asked by remember { mutableStateOf(prefs.getBoolean(ASKED_NOTIFICATIONS, false)) }
        var justPaired by remember { mutableStateOf(false) }
        val paired = status?.state == com.scantomake.counterpart.pairing.PairingStatus.State.Paired

        Box(Modifier.fillMaxSize().background(Color.Black)) {
            when {
                status == null -> {}
                !paired && !welcomed -> WelcomeScreen { prefs.edit().putBoolean(WELCOMED, true).apply(); welcomed = true }
                !paired -> FindYourMacScreen(onPaired = { justPaired = true; state.startFollowing() })
                justPaired && !asked && !Notifications.allowed(this@MainActivity) -> NotifyPermissionScreen {
                    prefs.edit().putBoolean(ASKED_NOTIFICATIONS, true).apply(); asked = true
                }
                else -> Main()
            }
        }
    }

    private enum class TopDestination(val route: String, val label: String, val icon: ImageVector) {
        Projects("home", "Projects", CIcons.Cube),
        Printers("printers", "Printers", CIcons.Printer),
        Materials("materials", "Materials", CIcons.Layers),
        Settings("settings", "Settings", CIcons.Gear),
    }

    @Composable
    private fun Main() {
        val nav = rememberNavController()
        val route by state.route.collectAsState()
        val pendingLink by state.pendingLink.collectAsState()
        val catalog by state.catalog.collectAsState()
        val backStack by nav.currentBackStackEntryAsState()
        val currentRoute = backStack?.destination?.route
        val isTopLevel = currentRoute in TopDestination.entries.map { it.route }
        val useRail = LocalConfiguration.current.screenWidthDp >= 600
        val problems = catalog?.destinations.orEmpty().count { it.state == "offline" || it.capabilities?.update != null }

        fun selectTab(destination: TopDestination) {
            nav.navigate(destination.route) {
                popUpTo(nav.graph.findStartDestination().id) { saveState = true }
                launchSingleTop = true
                restoreState = true
            }
        }

        LaunchedEffect(route) {
            val r = route ?: return@LaunchedEffect
            state.route.value = null
            if (r == "new") nav.navigate("new") else if (r.startsWith("printing/") || r.startsWith("print/")) nav.navigate(r) else nav.navigate("project/$r")
        }
        LaunchedEffect(pendingLink) { if (pendingLink != null) nav.navigate("pair") }

        val content: @Composable (Modifier) -> Unit = { modifier ->
            NavHost(nav, startDestination = "home", modifier = modifier) {
                composable("home") {
                    HomeScreen(
                        open = { id, printing -> nav.navigate(if (printing) "printing/$id" else "project/$id") },
                        newProject = { job -> nav.navigate(if (job != null) "new?job=$job" else "new") },
                        printers = { selectTab(TopDestination.Printers) },
                        settings = { selectTab(TopDestination.Settings) },
                        // The banner's Connect a Different Computer is the same pairing screen Settings opens.
                        pairAgain = { nav.navigate("pair") },
                        showTopNavActions = false,
                    )
                }
                composable("new?job={job}&seed={seed}", arguments = listOf(navArgument("job") { type = NavType.StringType; nullable = true; defaultValue = null },
                    navArgument("seed") { type = NavType.StringType; nullable = true; defaultValue = null })) { entry ->
                    NewProjectScreen(job = entry.arguments?.getString("job"), seed = entry.arguments?.getString("seed"), close = { nav.popBackStack() },
                        started = { id -> nav.popBackStack(); nav.navigate("project/$id") },
                        scan = { id -> nav.navigate("scan/$id") })
                }
                composable("project/{id}") { entry ->
                    val id = entry.arguments?.getString("id") ?: return@composable
                    ProjectScreen(id, back = { nav.popBackStack() }, print = { nav.navigate("print/$id") }, printing = { nav.navigate("printing/$id") },
                        scan = { nav.navigate("scan/$id") }, makeFromScan = { nav.navigate("new?seed=$id") }, open = { other -> nav.navigate("project/$other") })
                }
                composable("print/{id}") { entry ->
                    val id = entry.arguments?.getString("id") ?: return@composable
                    PrintSheetScreen(id, close = { nav.popBackStack() }, printing = { printed -> nav.popBackStack(); nav.navigate("printing/$printed") })
                }
                composable("printing/{id}") { entry ->
                    val id = entry.arguments?.getString("id") ?: return@composable
                    // Open Project from Printing goes back to the project when it's underneath, never a second copy of it.
                    PrintingScreen(id, back = { nav.popBackStack() }, project = {
                        val under = nav.previousBackStackEntry
                        nav.popBackStack()
                        if (under?.destination?.route != "project/{id}" || under.arguments?.getString("id") != id) nav.navigate("project/$id")
                    })
                }
                composable("scan/{id}") { entry ->
                    val id = entry.arguments?.getString("id") ?: return@composable
                    ScanScreen(id, done = { nav.popBackStack() })
                }
                composable("printers") { PrintersScreen(back = { selectTab(TopDestination.Projects) }, isTab = true) }
                composable("materials") { FilamentLibraryScreen(back = { selectTab(TopDestination.Projects) }, isTab = true) }
                composable("settings") {
                    SettingsScreen(
                        back = { selectTab(TopDestination.Projects) },
                        pairAgain = { nav.navigate("pair") },
                        openPrinters = { selectTab(TopDestination.Printers) },
                        isTab = true,
                    )
                }
                composable("pair") { FindYourMacScreen(replace = true, onPaired = { nav.popBackStack(); state.startFollowing() }, cancel = { state.pendingLink.value = null; nav.popBackStack() }) }
            }
        }

        if (isTopLevel && useRail) {
            Row(Modifier.fillMaxSize().background(Color.Black)) {
                NavigationRail(containerColor = Palette.card) {
                    TopDestination.entries.forEach { dest ->
                        val selected = currentRoute == dest.route
                        NavigationRailItem(
                            selected = selected,
                            onClick = { selectTab(dest) },
                            modifier = Modifier.testTag("nav-${dest.route}"),
                            icon = {
                                BadgedBox(badge = { if (dest == TopDestination.Printers && problems > 0) Badge { Text("$problems") } }) {
                                    Icon(dest.icon, dest.label)
                                }
                            },
                            label = { Text(dest.label) },
                            colors = NavigationRailItemDefaults.colors(
                                selectedIconColor = Palette.filament,
                                selectedTextColor = Palette.filament,
                                indicatorColor = Palette.filament.copy(alpha = 0.16f),
                                unselectedIconColor = Palette.secondary,
                                unselectedTextColor = Palette.secondary,
                            ),
                        )
                    }
                }
                content(Modifier.weight(1f).fillMaxSize())
            }
        } else {
            Scaffold(
                containerColor = Color.Black,
                bottomBar = {
                    if (isTopLevel) {
                        NavigationBar(containerColor = Palette.card) {
                            TopDestination.entries.forEach { dest ->
                                val selected = currentRoute == dest.route
                                NavigationBarItem(
                                    selected = selected,
                                    onClick = { selectTab(dest) },
                                    modifier = Modifier.testTag("nav-${dest.route}"),
                                    icon = {
                                        BadgedBox(badge = { if (dest == TopDestination.Printers && problems > 0) Badge { Text("$problems") } }) {
                                            Icon(dest.icon, dest.label)
                                        }
                                    },
                                    label = { Text(dest.label) },
                                    colors = NavigationBarItemDefaults.colors(
                                        selectedIconColor = Palette.filament,
                                        selectedTextColor = Palette.filament,
                                        indicatorColor = Palette.filament.copy(alpha = 0.16f),
                                        unselectedIconColor = Palette.secondary,
                                        unselectedTextColor = Palette.secondary,
                                    ),
                                )
                            }
                        }
                    }
                },
            ) { innerPadding ->
                content(Modifier.fillMaxSize().padding(innerPadding))
            }
        }
    }
}
