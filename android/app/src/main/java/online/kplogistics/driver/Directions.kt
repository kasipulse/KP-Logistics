package online.kplogistics.driver

import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.core.view.updateLayoutParams
import com.google.android.gms.maps.GoogleMap
import com.google.android.libraries.navigation.NavigationApi
import com.google.android.libraries.navigation.NavigationView
import com.google.android.libraries.navigation.Navigator
import com.google.android.libraries.navigation.Waypoint
import org.json.JSONObject

/**
 * Google's spoken directions inside our app. They fill the top of the screen and the trip page stays below them,
 * so the driver never has to look for our app. When they cannot start, the page opens Google Maps instead.
 */
class Directions(
    private val activity: ComponentActivity,
    private val box: FrameLayout,
    private val web: View,
    private val tellPage: (JSONObject) -> Unit,
) {
    private var view: NavigationView? = null
    private var navigator: Navigator? = null
    private var started = false
    private var resumed = false
    private var trip = 0 // goes up with every start and stop, so late answers are ignored

    val showing get() = box.visibility == View.VISIBLE

    private val progress = Navigator.RemainingTimeOrDistanceChangedListener {
        val left = navigator?.currentTimeAndDistance ?: return@RemainingTimeOrDistanceChangedListener
        if (showing) tell("on") { put("seconds", left.seconds).put("metres", left.meters) }
    }

    fun start(key: String, lat: Double, lng: Double, name: String) {
        val me = ++trip
        useKey(key)
        if (NavigationApi.areTermsAccepted(activity.application)) return open(me, lat, lng, name)
        NavigationApi.showTermsAndConditionsDialog(activity, activity.getString(R.string.company)) { accepted ->
            Log.i(TAG, "terms accepted: $accepted")
            if (me != trip) return@showTermsAndConditionsDialog
            if (accepted) open(me, lat, lng, name) else fail("terms")
        }
    }

    private fun open(me: Int, lat: Double, lng: Double, name: String) {
        Log.i(TAG, "asking Google")
        // Without signal Google may never answer, and the driver must not wait for it
        web.postDelayed({ if (me == trip && !showing) fail("slow") }, patienceMs)
        NavigationApi.getNavigator(activity, object : NavigationApi.NavigatorListener {
            override fun onNavigatorReady(ready: Navigator) {
                if (me != trip || activity.isDestroyed) return
                if (navigator == null) {
                    navigator = ready
                    ready.addRemainingTimeOrDistanceChangedListener(15, 100, progress)
                    ready.setTaskRemovedBehavior(Navigator.TaskRemovedBehavior.QUIT_SERVICE)
                }
                val goal = Waypoint.builder().setLatLng(lat, lng).setTitle(name).setVehicleStopover(true).build()
                ready.setDestination(goal).setOnResultListener { status ->
                    Log.i(TAG, "route: $status")
                    if (me != trip || activity.isDestroyed) return@setOnResultListener
                    if (status != Navigator.RouteStatus.OK) return@setOnResultListener fail(status.name)
                    show()
                    ready.startGuidance()
                    progress.onRemainingTimeOrDistanceChanged()
                }
            }

            override fun onError(code: Int) {
                if (me == trip) fail("error $code")
            }
        })
    }

    internal fun show() {
        if (view == null) {
            view = NavigationView(activity).also {
                box.addView(it, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                it.onCreate(null)
                it.setEtaCardEnabled(false) // our page shows the time and distance
                it.setTrafficIncidentCardsEnabled(false)
                if (started) it.onStart()
                if (resumed) it.onResume()
            }
        }
        box.visibility = View.VISIBLE
        resize(FIRST_HEIGHT)
        // The map can be ready after the driver has already closed the directions
        view?.getMapAsync { map -> if (navigator != null && showing && TripService.hasPermission(activity)) follow(map) }
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        tell("on")
    }

    @android.annotation.SuppressLint("MissingPermission")
    private fun follow(map: GoogleMap) = map.followMyLocation(GoogleMap.CameraPerspective.TILTED)

    /** The page says how much room it needs below the directions. */
    fun resize(heightDp: Int) {
        if (!showing) return
        val full = (box.parent as View).height
        val wanted = (heightDp * activity.resources.displayMetrics.density).toInt()
        val height = if (full > 0) wanted.coerceIn(full / 6, full * 3 / 4) else wanted
        web.updateLayoutParams<FrameLayout.LayoutParams> { this.height = height }
        box.updateLayoutParams<FrameLayout.LayoutParams> { bottomMargin = height }
    }

    fun stop() {
        trip++
        navigator?.apply { stopGuidance(); clearDestinations() }
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (!showing) return
        box.visibility = View.GONE
        web.updateLayoutParams<FrameLayout.LayoutParams> { height = ViewGroup.LayoutParams.MATCH_PARENT }
        tell("off")
    }

    private fun fail(why: String) {
        Log.w(TAG, "could not start: $why")
        stop()
        tell("failed") { put("why", why) }
    }

    private fun tell(state: String, more: JSONObject.() -> Unit = {}) =
        tellPage(JSONObject().put("type", "nav").put("state", state).apply(more))

    // ---- The view wants to know what the activity does ----

    fun onStart() { started = true; view?.onStart() }
    fun onResume() { resumed = true; view?.onResume() }
    fun onPause() { resumed = false; view?.onPause() }
    fun onStop() { started = false; view?.onStop() }
    fun onDestroy() {
        trip++
        navigator?.apply {
            removeRemainingTimeOrDistanceChangedListener(progress)
            stopGuidance()
            cleanup()
        }
        view?.onDestroy()
        view = null
        navigator = null
    }

    companion object {
        private const val TAG = "KPDirections"
        private const val FIRST_HEIGHT = 230
        private var keySet = false
        internal var patienceMs = 25_000L

        /** Google allows this once, before anything else. */
        internal fun useKey(key: String) {
            if (!keySet) NavigationApi.setApiKey(key)
            keySet = true
        }
    }
}
