package online.kplogistics.driver

import android.net.Uri

/** Which addresses belong to us. Only these open inside the app and may use the camera or location. */
object Site {
    private val home: Uri = Uri.parse(BuildConfig.SITE_URL)
    const val PORTAL = BuildConfig.SITE_URL + "/driver-portal.html"

    val origins: Set<String> = setOf(BuildConfig.SITE_URL)

    fun isOurs(url: Uri?): Boolean =
        url != null && url.scheme == home.scheme && url.port == home.port &&
            (url.host == home.host || url.host == home.host?.removePrefix("www."))

    fun trip(ref: String): String =
        BuildConfig.SITE_URL + "/driver-update.html?ref=" + Uri.encode(ref)

    fun isRef(ref: String?): Boolean = ref != null && Regex("[A-Za-z0-9_-]{4,80}").matches(ref)
}
