package online.kplogistics.driver

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONException
import org.json.JSONObject
import java.io.File

/** Shows the driver pages, and gives them what a browser cannot: ringing alerts and location while locked. */
class MainActivity : ComponentActivity() {
    private lateinit var web: WebView
    private lateinit var offline: View
    private lateinit var directions: Directions
    private var page: JavaScriptReplyProxy? = null
    private var pageFailed = false
    private var webGone = false
    private var lastUrl = Site.PORTAL
    private var resumed = false

    private var afterPermissions: (() -> Unit)? = null
    private val askPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        afterPermissions?.invoke()
        afterPermissions = null
    }

    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var cameraFile: Uri? = null
    private val pickFile = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val picked = if (result.resultCode == Activity.RESULT_OK) result.data?.data ?: cameraFile else null
        fileCallback?.onReceiveValue(picked?.let { arrayOf(it) })
        fileCallback = null
        cameraFile = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.main)
        web = findViewById(R.id.web)
        offline = findViewById(R.id.offline)
        directions = Directions(this, findViewById(R.id.directions), web, ::send)
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.root)) { view, insets ->
            val space = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.setPadding(space.left, space.top, space.right, space.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setUpWeb()
        findViewById<View>(R.id.retry).setOnClickListener {
            if (webGone) recreate() else web.reload()
        }
        onBackPressedDispatcher.addCallback(this) {
            if (directions.showing) directions.stop() else if (web.canGoBack()) web.goBack() else moveTaskToBack(true)
        }
        TripService.onState = ::sendSharing
        val before = savedInstanceState?.getString(LAST_URL)
        if (before != null) web.loadUrl(before)
        else if (savedInstanceState == null || web.restoreState(savedInstanceState) == null) web.loadUrl(startPage(intent))
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.hasExtra(Alerts.EXTRA_PORTAL) && !webGone && web.url?.startsWith(Site.PORTAL) == true) return // onResume tells the page
        if (intent.hasExtra(Alerts.EXTRA_REF) || intent.hasExtra(Alerts.EXTRA_PORTAL)) {
            if (webGone) lastUrl = startPage(intent) else web.loadUrl(startPage(intent))
        }
    }

    private fun startPage(intent: Intent): String {
        val ref = intent.getStringExtra(Alerts.EXTRA_REF)
        return if (ref != null && Site.isRef(ref)) Site.trip(ref) else Site.PORTAL
    }

    override fun onStart() {
        super.onStart()
        directions.onStart()
    }

    override fun onStop() {
        directions.onStop()
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        directions.onResume()
        resumed = true
        open = this
        Alerts.stopRinging(this)
        if (webGone) return recreate()
        sendOffer()
        web.onResume()
        sendStatus() // the driver may be back from the settings
    }

    override fun onPause() {
        resumed = false
        if (open === this) open = null
        // The driver left the app without an answer: keep ringing as a notification
        ringing?.let { (pickup, dropoff, ends) ->
            val left = (ends - SystemClock.elapsedRealtime()) / 1000
            if (left > 3) Alerts.ringForOffer(this, pickup, dropoff, left)
        }
        stopSound()
        directions.onPause()
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (webGone) outState.putString(LAST_URL, lastUrl) else web.saveState(outState)
    }

    override fun onDestroy() {
        TripService.onState = null
        directions.onDestroy()
        if (!webGone) web.destroy()
        super.onDestroy()
    }

    // ---- The page ----

    @SuppressLint("SetJavaScriptEnabled")
    private fun setUpWeb() {
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            userAgentString = "$userAgentString KPDriver/${BuildConfig.VERSION_NAME}"
        }
        web.webViewClient = Pages()
        web.webChromeClient = Asks()
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "KPApp", Site.origins) { _, message, _, isMainFrame, reply ->
                if (isMainFrame) {
                    page = reply
                    message.data?.let(::onPageMessage)
                }
            }
        }
    }

    private inner class Pages : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (!request.isForMainFrame || Site.isOurs(request.url)) return false
            openOutside(request.url)
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            directions.stop() // the new page does not know about them
            page = null
            pageFailed = false
        }

        /** Phones with little memory stop the page to make room. Without this, Android would close the whole app. */
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            lastUrl = view.url?.takeIf { Site.isOurs(Uri.parse(it)) } ?: Site.PORTAL
            webGone = true
            directions.stop()
            page = null
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
            val now = SystemClock.elapsedRealtime()
            val again = lastGone != 0L && now - lastGone < 30_000
            lastGone = now
            hideSplash()
            if (again || !resumed) offline.visibility = View.VISIBLE // comes back on "Try again", or when the app opens
            else recreate()
            return true
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) pageFailed = true
        }

        override fun onPageCommitVisible(view: WebView, url: String?) = hideSplash()

        override fun onPageFinished(view: WebView, url: String?) {
            hideSplash()
            offline.visibility = if (pageFailed) View.VISIBLE else View.GONE
        }
    }

    private fun hideSplash() {
        findViewById<View>(R.id.splash).visibility = View.GONE
    }

    /** Google Maps, WhatsApp, phone calls and other websites open in their own app. */
    private fun openOutside(url: Uri) {
        if (url.scheme !in setOf("https", "http", "tel", "sms", "mailto", "geo")) return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (e: ActivityNotFoundException) {
            Toast.makeText(this, "This phone has no app for that.", Toast.LENGTH_LONG).show()
        }
    }

    private inner class Asks : WebChromeClient() {
        override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
            if (!Site.isOurs(Uri.parse(origin))) return callback.invoke(origin, false, false)
            withPermissions(LOCATION) { callback.invoke(origin, TripService.hasPermission(this@MainActivity), false) }
        }

        override fun onPermissionRequest(request: PermissionRequest) {
            val wanted = request.resources.filter { it == PermissionRequest.RESOURCE_VIDEO_CAPTURE }
            if (wanted.isEmpty() || !Site.isOurs(request.origin)) return request.deny()
            withPermissions(CAMERA) { if (has(Manifest.permission.CAMERA)) request.grant(wanted.toTypedArray()) else request.deny() }
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            withPermissions(CAMERA) { openFileChooser(params) }
            return true
        }
    }

    private fun openFileChooser(params: WebChromeClient.FileChooserParams) {
        val types = params.acceptTypes.filter { it.isNotBlank() }
        val video = types.any { it.startsWith("video") }
        val camera = if (has(Manifest.permission.CAMERA)) cameraIntent(video) else null
        val files = Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType(
            if (video) "video/*" else if (types.isNotEmpty() && types.all { it.startsWith("image") }) "image/*" else "*/*"
        )
        if (files.type == "*/*") files.putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("image/*", "application/pdf"))
        val chooser = if (params.isCaptureEnabled && camera != null) camera
        else Intent.createChooser(files, null).putExtra(Intent.EXTRA_INITIAL_INTENTS, listOfNotNull(camera).toTypedArray())
        try {
            pickFile.launch(chooser)
        } catch (e: ActivityNotFoundException) {
            fileCallback?.onReceiveValue(null)
            fileCallback = null
        }
    }

    private fun cameraIntent(video: Boolean): Intent {
        val folder = File(cacheDir, "camera").apply { mkdirs() }
        folder.listFiles()?.filter { it.lastModified() < System.currentTimeMillis() - 86_400_000L }?.forEach { it.delete() }
        val file = File(folder, "${System.currentTimeMillis()}.${if (video) "mp4" else "jpg"}")
        val uri = FileProvider.getUriForFile(this, "$packageName.files", file)
        cameraFile = uri
        return Intent(if (video) MediaStore.ACTION_VIDEO_CAPTURE else MediaStore.ACTION_IMAGE_CAPTURE)
            .putExtra(MediaStore.EXTRA_OUTPUT, uri)
            .putExtra(MediaStore.EXTRA_DURATION_LIMIT, 45)
            .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }

    // ---- Messages from and to the page (see driver-session.js) ----

    private fun onPageMessage(text: String) {
        val message = try { JSONObject(text) } catch (e: JSONException) { return }
        when (message.optString("type")) {
            "status" -> sendStatus()
            "permissions" -> askForSetup()
            "battery" -> openSettings(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
            "startTrip" -> {
                val ref = message.optString("ref")
                val key = message.optString("key")
                if (Site.isRef(ref) && key.isNotEmpty()) withPermissions(LOCATION) {
                    if (TripService.hasPermission(this)) TripService.start(this, ref, key) else sendSharing("denied")
                }
            }
            "stopTrip" -> TripService.stop(this)
            "navigate" -> {
                val key = message.optString("key")
                val lat = message.optDouble("lat")
                val lng = message.optDouble("lng")
                if (key.isNotEmpty() && lat in -90.0..90.0 && lng in -180.0..180.0) withPermissions(LOCATION) {
                    directions.start(key, lat, lng, message.optString("name"))
                }
            }
            "navSize" -> directions.resize(message.optInt("height"))
            "navStop" -> directions.stop()
            "ring" -> startSound(message.optString("pickup"), message.optString("dropoff"), message.optLong("seconds", 60).coerceIn(1, 600))
            "quiet" -> stopSound()
            "bar" -> colourBars(message.optBoolean("orange"))
            "logout" -> {
                TripService.stop(this)
                directions.stop()
                if (App.canRing) FirebaseMessaging.getInstance().deleteToken()
            }
        }
    }

    /** The strips behind the clock and the buttons follow the page: orange on the login screen, dark after that. */
    private fun colourBars(orange: Boolean) {
        findViewById<View>(R.id.root).setBackgroundColor(ContextCompat.getColor(this, if (orange) R.color.orange else R.color.ink))
        WindowCompat.getInsetsController(window, web).apply {
            isAppearanceLightStatusBars = orange
            isAppearanceLightNavigationBars = orange
        }
    }

    private fun send(message: JSONObject) {
        try { page?.postMessage(message.toString()) } catch (e: IllegalStateException) { page = null }
    }

    private fun sendSharing(state: String) =
        send(JSONObject().put("type", "sharing").put("state", state).put("at", System.currentTimeMillis()))

    private fun sendStatus() {
        if (page == null) return
        val status = JSONObject()
            .put("type", "status")
            .put("notifications", Alerts.allowed(this))
            .put("location", TripService.hasPermission(this))
            .put("battery", getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName))
        if (!App.canRing) return send(status.put("push", "off"))
        FirebaseMessaging.getInstance().token.addOnCompleteListener(this) { task ->
            if (task.isSuccessful) send(status.put("push", "ready").put("token", task.result))
            else send(status.put("push", "waiting"))
        }
    }

    // ---- Ringing while the app is open ----

    private var player: MediaPlayer? = null
    private var ringing: Triple<String, String, Long>? = null // pickup, drop-off, when it ends
    private val stopLater = Runnable { stopSound() }

    private fun startSound(pickup: String, dropoff: String, seconds: Long) {
        stopSound()
        if (!resumed) return
        ringing = Triple(pickup, dropoff, SystemClock.elapsedRealtime() + seconds * 1000)
        val alarm = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
        player = MediaPlayer.create(this, R.raw.trip, alarm, getSystemService(AudioManager::class.java).generateAudioSessionId())?.apply {
            isLooping = true
            start()
        }
        web.postDelayed(stopLater, seconds * 1000)
    }

    private fun stopSound() {
        web.removeCallbacks(stopLater)
        ringing = null
        player?.release()
        player = null
    }

    private fun sendOffer() = send(JSONObject().put("type", "offer"))

    // ---- Permissions ----

    private fun askForSetup() {
        val wanted = LOCATION + if (Build.VERSION.SDK_INT >= 33) arrayOf(Manifest.permission.POST_NOTIFICATIONS) else emptyArray()
        withPermissions(wanted) {
            // Android stops asking after two refusals. Then only the settings page helps.
            val blocked = wanted.any { !has(it) && it != Manifest.permission.ACCESS_FINE_LOCATION && !shouldShowRequestPermissionRationale(it) }
            if (blocked || (Build.VERSION.SDK_INT < 33 && !Alerts.allowed(this))) {
                openSettings(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null))
            }
            sendStatus()
        }
    }

    private fun openSettings(action: String, data: Uri? = null) {
        try {
            startActivity(Intent(action, data))
        } catch (e: ActivityNotFoundException) {
            startActivity(Intent(Settings.ACTION_SETTINGS))
        }
    }

    private fun has(permission: String) = ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    private fun withPermissions(wanted: Array<String>, then: () -> Unit) {
        val missing = wanted.filterNot(::has)
        if (missing.isEmpty()) return then()
        val earlier = afterPermissions
        afterPermissions = { earlier?.invoke(); then() }
        if (earlier == null) askPermissions.launch(missing.toTypedArray())
    }

    companion object {
        private const val LAST_URL = "url"
        private var lastGone = 0L
        private val LOCATION = arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
        @Volatile private var open: MainActivity? = null

        /** Lets the open portal page show a new offer at once. False when the app is not on the screen. Any thread. */
        fun showOffer(): Boolean {
            val now = open ?: return false
            now.runOnUiThread {
                if (now.webGone) return@runOnUiThread
                if (now.web.url?.startsWith(Site.PORTAL) == true && now.page != null) now.sendOffer() else now.web.loadUrl(Site.PORTAL)
            }
            return true
        }

        private val CAMERA = arrayOf(Manifest.permission.CAMERA)
    }
}
