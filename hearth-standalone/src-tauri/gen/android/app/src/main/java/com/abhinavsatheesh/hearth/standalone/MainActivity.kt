package com.abhinavsatheesh.hearth.standalone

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
