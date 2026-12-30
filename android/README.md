# KP Driver for Android

Shows the driver pages of kplogistics.online and adds what a browser cannot do:

- rings for a new trip, also when the phone is locked (`Alerts.kt`, `PushService.kt`)
- keeps sharing the location during a trip, also when the phone is locked (`TripService.kt`)
- opens Google Maps, calls and WhatsApp in their own apps (`MainActivity.kt`)

The pages talk to the app through `KPApp` in `driver-session.js`. Most changes to the driver pages do not need a new app version.

Build with JDK 17 or newer, Gradle 8.14 and the Android SDK:

    gradle assembleDebug

Ringing needs the Firebase App ID in `gradle.properties`. Tests need a phone or emulator: `gradle connectedDebugAndroidTest`.

A signed build reads `KP_KEYSTORE` and `KP_KEYSTORE_PASSWORD`. Never commit the keystore.

## Directions inside the app

`Directions.kt` shows Google's Navigation SDK above the trip page. The key is not in the app or in this folder: the server gives it to a driver on a live trip (`GOOGLE_NAVIGATION_KEY`). Restrict that key to this app (package name and signing fingerprint) and to the Navigation SDK. Without a key, terms or signal, the app opens Google Maps instead.

To run on an emulator on a computer, add `-Pemulator` to the build. Before the app goes in the Play Store, add a page with the library's `LICENSE` and `NOTICE.txt`, which Google asks for.
