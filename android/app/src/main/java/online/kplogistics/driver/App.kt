package online.kplogistics.driver

import android.app.Application
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions

class App : Application() {
    override fun onCreate() {
        super.onCreate()
        Alerts.createChannels(this)
        if (canRing) {
            // The same public project details as the website uses
            FirebaseApp.initializeApp(
                this,
                FirebaseOptions.Builder()
                    .setApplicationId(BuildConfig.FIREBASE_APP_ID)
                    .setProjectId("kp-logistics-1a015")
                    .setGcmSenderId("334125590321")
                    .setApiKey("AIzaSyABtMzUk8hZ0fJgPG3Osz2lQ64RkmBS3kw")
                    .build()
            )
        }
    }

    companion object {
        /** False until the app is registered in Firebase. See gradle.properties. */
        val canRing = BuildConfig.FIREBASE_APP_ID.isNotEmpty()
    }
}
