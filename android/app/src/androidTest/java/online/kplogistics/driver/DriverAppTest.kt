package online.kplogistics.driver

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.location.Location
import android.media.AudioAttributes
import android.net.Uri
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class DriverAppTest {
    @get:Rule val permission: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.POST_NOTIFICATIONS)

    private val app: Context = InstrumentationRegistry.getInstrumentation().targetContext
    private val notes = app.getSystemService(NotificationManager::class.java)

    @After fun clear() = notes.cancelAll()

    private fun push(vararg data: Pair<String, String>): Notification? {
        Alerts.onPush(app, data.toMap())
        repeat(30) {
            notes.activeNotifications.firstOrNull()?.let { return it.notification }
            SystemClock.sleep(100)
        }
        return null
    }

    @Test fun onlyOurSiteOpensInTheApp() {
        assertTrue(Site.isOurs(Uri.parse(Site.PORTAL)))
        listOf(
            "https://kplogistics.online.evil.com/", "https://evil.com/www.kplogistics.online", "https://www.kplogistics.online@evil.com/",
            "https://www.kplogistics.online:8443/", "javascript:alert(1)", "https://www.google.com/maps/dir/?api=1", "tel:0821234567", ""
        ).forEach { assertFalse(it, Site.isOurs(Uri.parse(it))) }
        assertFalse(Site.isOurs(null))
    }

    @Test fun tripRingsUntilOpened() {
        val note = push("type" to "offer", "ref" to "KP_PAY_ABC123", "pickup" to "12 Main Rd, Boksburg", "dropoff" to "Springs")!!
        assertTrue(note.flags and Notification.FLAG_INSISTENT != 0)
        assertEquals("12 Main Rd, Boksburg to Springs", note.extras.getString(Notification.EXTRA_TEXT))
        val channel = notes.getNotificationChannel(Alerts.TRIPS)
        assertEquals(NotificationManager.IMPORTANCE_HIGH, channel.importance)
        assertEquals(AudioAttributes.USAGE_ALARM, channel.audioAttributes.usage)
    }

    @Test fun lockedScreenHidesTheAddress() {
        val note = push("type" to "offer", "ref" to "KP_PAY_ABC123", "pickup" to "12 Main Rd", "dropoff" to "Springs")!!
        assertEquals(Notification.VISIBILITY_PRIVATE, note.visibility)
        assertFalse(note.publicVersion.extras.getString(Notification.EXTRA_TEXT)!!.contains("Main"))
    }

    @Test fun strangeMessagesDoNothing() {
        assertNull(push("type" to "offer", "ref" to "../../evil?x=1"))
        assertNull(push("type" to "offer"))
        assertNull(push("type" to "other"))
    }

    @Test fun locationMessage() {
        val at = Location("gps").apply { latitude = -26.2; longitude = 28.2; accuracy = 8f }
        val body = TripService.body("KP_PAY_ABC123", "k", at)
        assertEquals(-26.2, body.getDouble("lat"), 0.0)
        assertEquals("k", body.getString("locationKey"))
        assertTrue(body.isNull("speed") && body.isNull("heading"))
    }
}
