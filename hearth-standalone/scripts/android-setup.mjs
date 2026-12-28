// Makes Tauri's Android project (src-tauri/gen/android, from `npx tauri android init`)
// fit Hearth. Safe to run again: each change is made once.
//
//   node scripts/android-setup.mjs
//
// - Microphone permission for voice chat (the WebView asks for it when the mic is turned on).
// - The player reads the video from Hearth's own server on 127.0.0.1 over plain HTTP
//   (src-tauri/src/stream.rs): allowed for that address only.
// - The screen stays on while Hearth is open, and the page keeps clear of the status bar,
//   navigation bar, camera cutout and keyboard on every Android version.
// - The name under the icon is "Hearth".
import fs from "node:fs";
import path from "node:path";

const root = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "src-tauri", "gen", "android");
const main = path.join(root, "app", "src", "main");
if (!fs.existsSync(main)) throw new Error(`No Android project at ${root}: run npx tauri android init first.`);

function patch(file, fn) {
  const before = fs.readFileSync(file, "utf8");
  const after = fn(before);
  if (after !== before) {
    fs.writeFileSync(file, after);
    console.log(`changed ${path.relative(root, file)}`);
  }
}

// Permissions and the local server.
patch(path.join(main, "AndroidManifest.xml"), (t) => {
  for (const p of ["RECORD_AUDIO", "MODIFY_AUDIO_SETTINGS", "ACCESS_NETWORK_STATE"]) {
    if (!t.includes(`android.permission.${p}"`)) {
      t = t.replace(/(<uses-permission android:name="android\.permission\.INTERNET"\s*\/>)/, `$1\n    <uses-permission android:name="android.permission.${p}" />`);
      if (!t.includes(`android.permission.${p}"`)) throw new Error(`couldn't add ${p} to the manifest`);
    }
  }
  if (!t.includes("android:networkSecurityConfig")) {
    t = t.replace(/<application\b/, `<application\n        android:networkSecurityConfig="@xml/network_security_config"`);
  }
  return t;
});
fs.mkdirSync(path.join(main, "res", "xml"), { recursive: true });
fs.writeFileSync(
  path.join(main, "res", "xml", "network_security_config.xml"),
  `<?xml version="1.0" encoding="utf-8"?>
<!-- Hearth's player reads the video from Hearth's own server on this phone
     (127.0.0.1, src-tauri/src/stream.rs). Everything else stays HTTPS only. -->
<network-security-config>
    <base-config cleartextTrafficPermitted="false" />
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="false">127.0.0.1</domain>
    </domain-config>
</network-security-config>
`,
);

// The name under the icon.
patch(path.join(main, "res", "values", "strings.xml"), (t) =>
  t.replace(/(<string name="app_name">)[^<]*(<\/string>)/, "$1Hearth$2").replace(/(<string name="main_activity_title">)[^<]*(<\/string>)/, "$1Hearth$2"),
);

// Hearth's dark look from the first frame: launch screen, status bar and navigation
// bar in the page's own #141414 with light icons, and the same behind the app icon.
const theme = `<resources xmlns:tools="http://schemas.android.com/tools">
    <!-- Written by scripts/android-setup.mjs: change it there. -->
    <style name="Theme.hearth" parent="Theme.Material3.Dark.NoActionBar">
        <item name="android:windowBackground">@color/hearth_background</item>
        <item name="android:statusBarColor">@color/hearth_background</item>
        <item name="android:navigationBarColor">@color/hearth_background</item>
        <item name="android:windowLightStatusBar">false</item>
        <item name="android:windowLightNavigationBar" tools:targetApi="27">false</item>
        <item name="colorPrimary">@color/hearth_red</item>
    </style>
</resources>
`;
for (const dir of ["values", "values-night"]) fs.writeFileSync(path.join(main, "res", dir, "themes.xml"), theme);
patch(path.join(main, "res", "values", "colors.xml"), (t) =>
  t.includes("hearth_background") ? t : t.replace("</resources>", `    <color name="hearth_background">#FF141414</color>\n    <color name="hearth_red">#FFE50914</color>\n</resources>`),
);
patch(path.join(main, "res", "values", "ic_launcher_background.xml"), (t) => t.replace(/#FFFFFF/i, "#141414"));

// The activity.
const activity = fs
  .readdirSync(path.join(main, "java"), { recursive: true })
  .map((f) => path.join(main, "java", String(f)))
  .find((f) => path.basename(f) === "MainActivity.kt");
if (!activity) throw new Error("No MainActivity.kt in the Android project");
fs.writeFileSync(
  activity,
  `package com.abhinavsatheesh.hearth.standalone

import android.os.Bundle
import android.view.View
import android.view.WindowManager
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

// Hearth Standalone on Android. Written by scripts/android-setup.mjs: change it there.
class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // A video is on most of the time Hearth is open: the screen mustn't go dark.
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    // Hearth draws behind the system bars on every Android version (Android 15 makes
    // apps do so anyway) and pads the page clear of them, the camera cutout and the
    // keyboard. Hearth's dark background shows behind the bars, with light icons.
    WindowCompat.setDecorFitsSystemWindows(window, false)
    window.decorView.setBackgroundColor(0xFF141414.toInt())
    val bars = WindowCompat.getInsetsController(window, window.decorView)
    bars.isAppearanceLightStatusBars = false
    bars.isAppearanceLightNavigationBars = false
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val edge = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
      )
      view.setPadding(edge.left, edge.top, edge.right, edge.bottom)
      WindowInsetsCompat.CONSUMED
    }
  }
}
`,
);
console.log("Android project ready");
