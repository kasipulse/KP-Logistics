package online.kplogistics.driver

import android.Manifest
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.FrameLayout
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import com.google.android.libraries.navigation.NavigationApi
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CopyOnWriteArrayList

/** Without a real key there is no route, so these check the frame around it and what happens when it cannot start. */
@RunWith(AndroidJUnit4::class)
class DirectionsTest {
    @get:Rule val permission: GrantPermissionRule =
        GrantPermissionRule.grant(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)

    private val tools = InstrumentationRegistry.getInstrumentation()
    private val told = CopyOnWriteArrayList<JSONObject>()

    private fun states() = told.map { it.getString("state") }

    private fun find(node: AccessibilityNodeInfo?, ok: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        if (node == null || ok(node)) return node
        for (i in 0 until node.childCount) find(node.getChild(i), ok)?.let { return it }
        return null
    }

    @After fun patience() { Directions.patienceMs = 25_000 }

    @Test fun startsThenFallsBackWithoutAValidKey() {
        ActivityScenario.launch(MainActivity::class.java).use { screen ->
            lateinit var directions: Directions
            lateinit var box: FrameLayout
            lateinit var web: View
            screen.onActivity {
                NavigationApi.resetTermsAccepted(it.application)
                box = it.findViewById(R.id.directions)
                web = it.findViewById(R.id.web)
                directions = Directions(it, box, web) { message -> told += message }
                directions.onStart()
                directions.onResume()
                directions.start("not-a-real-key", -26.21, 28.25, "Pickup")
            }
            val end = SystemClock.elapsedRealtime() + 900_000
            while ("failed" !in states() && SystemClock.elapsedRealtime() < end) {
                find(tools.uiAutomation.rootInActiveWindow) { it.isClickable && it.text?.matches(Regex("(?i).*(accept|agree|got it|ok).*")) == true }
                    ?.also { android.util.Log.i("KPDirections", "test taps: ${it.text}") }?.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                SystemClock.sleep(1000)
            }
            val seen = StringBuilder()
            find(tools.uiAutomation.rootInActiveWindow) { it.text?.let { text -> seen.append(text).append(" | ") }; false }
            assertTrue("told: $told, on screen: $seen", "failed" in states())
            screen.onActivity { assertFalse(directions.showing); assertEquals(ViewGroup.LayoutParams.MATCH_PARENT, web.layoutParams.height) }
        }
    }

    @Test fun pageStaysBelowTheDirections() {
        ActivityScenario.launch(MainActivity::class.java).use { screen ->
            lateinit var directions: Directions
            screen.onActivity {
                val box = it.findViewById<FrameLayout>(R.id.directions)
                val web = it.findViewById<View>(R.id.web)
                directions = Directions(it, box, web) { message -> told += message }
                directions.onStart()
                directions.onResume()
                Directions.useKey("not-a-real-key")
                directions.show()
                directions.resize(300)
            }
            var web = 0f; var gap = 1; var top = 0; var all = 0f
            fun until(ok: () -> Boolean) {
                for (i in 1..600) {
                    screen.onActivity {
                        val density = it.resources.displayMetrics.density
                        val box = it.findViewById<View>(R.id.directions)
                        val page = it.findViewById<View>(R.id.web)
                        web = page.height / density; gap = page.top - box.bottom; top = box.height
                        all = it.findViewById<View>(R.id.root).run { height - paddingTop - paddingBottom } / density
                    }
                    if (ok()) return
                    SystemClock.sleep(1000)
                }
                throw AssertionError("page $web of $all, gap $gap, directions $top")
            }
            until { web in 298f..302f && gap == 0 && top > 0 }
            screen.onActivity { directions.resize(5000) } // never more than three quarters
            until { web > 400 && web < all * 0.8 && gap == 0 && top > 0 }
            screen.onActivity { directions.stop() }
            until { web in all - 2..all + 2 }
            screen.onActivity { directions.onPause(); directions.onStop(); directions.onDestroy() }
            assertEquals(listOf("on", "off"), states())
        }
    }
}
