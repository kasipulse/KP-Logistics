package online.kplogistics.driver

import android.Manifest
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import android.os.SystemClock
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Shares one trip for a while, so you can lock the phone and watch the server. Needs -e ref, -e key and -e seconds. */
@RunWith(AndroidJUnit4::class)
class LockedPhoneTest {
    @get:Rule val permissions: GrantPermissionRule =
        GrantPermissionRule.grant(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.POST_NOTIFICATIONS)

    @Test fun keepsSharing() {
        val asked = InstrumentationRegistry.getArguments()
        val ref = asked.getString("ref")
        assumeTrue(ref != null)
        TripService.start(InstrumentationRegistry.getInstrumentation().targetContext, ref!!, asked.getString("key")!!)
        SystemClock.sleep(asked.getString("seconds", "120").toLong() * 1000)
    }
}
