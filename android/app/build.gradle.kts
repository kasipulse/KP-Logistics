import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Only for testing against a copy of the site: -PsiteUrl=http://localhost:4000
val siteUrl = (findProperty("siteUrl") as String?) ?: "https://www.kplogistics.online"
val keystore: String? = System.getenv("KP_KEYSTORE")

android {
    namespace = "online.kplogistics.driver"
    compileSdk = 36

    defaultConfig {
        applicationId = "online.kplogistics.driver"
        minSdk = 26
        targetSdk = 36
        versionCode = 3
        versionName = "0.3"
        buildConfigField("String", "SITE_URL", "\"$siteUrl\"")
        buildConfigField("String", "FIREBASE_APP_ID", "\"${property("firebaseAppId")}\"")
        manifestPlaceholders["cleartext"] = siteUrl.startsWith("http://localhost").toString()
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    signingConfigs {
        if (keystore != null) create("kp") {
            storeFile = file(keystore)
            storePassword = System.getenv("KP_KEYSTORE_PASSWORD")
            keyAlias = "kp"
            keyPassword = System.getenv("KP_KEYSTORE_PASSWORD")
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("kp")
        }
    }
    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin { compilerOptions { jvmTarget.set(JvmTarget.JVM_17) } }

dependencies {
    implementation("androidx.activity:activity-ktx:1.11.0")
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.fragment:fragment:1.8.9") // Firebase asks for a very old one
    implementation("androidx.webkit:webkit:1.15.0")
    implementation("com.google.firebase:firebase-messaging:25.1.3")
    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("androidx.test:rules:1.7.0")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
}
