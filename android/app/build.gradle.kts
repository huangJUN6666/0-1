/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
plugins {
    id("com.android.application")
}

android {
    namespace = "com.shenxiandao.alpha"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.shenxiandao.alpha"
        minSdk = 24
        targetSdk = 35
        versionCode = 63
        versionName = "1.6.8"
        /* 普通版留空；A 版由 flavor 覆盖成 "A"，页面靠这个值裁剪设置项 */
        buildConfigField("String", "EDITION", "\"\"")
    }

    buildFeatures {
        buildConfig = true
    }

    /* 一次性打两个包：
     *   std —— 自用完整版，设置里六项都在；
     *   a   —— 发给别人用的 A 版，内置 Key、设置只留「显示设置 / 许可与来源」。
     * 用 flavor 而不是手工换文件：BuildConfig 由 Gradle 管，
     * 不会出现「忘了改标记，把 A 版当普通版发出去」这种事。 */
    flavorDimensions += "edition"
    productFlavors {
        create("std") {
            dimension = "edition"
        }
        create("a") {
            dimension = "edition"
            buildConfigField("String", "EDITION", "\"A\"")
        }
    }

    buildTypes {
        release {
            /* R8 压缩 + 类/方法名混淆：反编译出来是 a/b/c，读不到业务命名。
             * 工程里没有反射 / JNI / @JavascriptInterface，不需要额外 keep 规则。 */
            isMinifyEnabled = true
            isShrinkResources = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            /* 自用工具，release 直接沿用 debug 签名，省掉一套 keystore 管理 */
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    /* 页面资产是现成的，不复制第二份：构建时从项目根目录同步过来。
     * 手动 cp 迟早会忘 —— 改完 index.html 直接打包，跑的还是上一版页面，这种坑最难查。 */
    sourceSets["main"].assets.srcDirs("src/main/assets")
}

/* 每次构建前把根目录的 index.html / data.js / media 同步进 assets/www */
val syncWebAssets by tasks.registering(Copy::class) {
    from(rootProject.projectDir.parentFile) {
        include("index.html", "data.js", "media/**")
    }
    into(layout.projectDirectory.dir("src/main/assets/www"))
}

tasks.named("preBuild") {
    dependsOn(syncWebAssets)
}

dependencies {
    /* 零第三方依赖：本地 HTTP 服务用 java.net，转发用 HttpURLConnection，
     * 解析用 org.json（framework 自带）。这样离线也能构建。 */
}
