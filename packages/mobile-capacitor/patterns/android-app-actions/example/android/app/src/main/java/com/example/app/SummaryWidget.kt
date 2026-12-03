package com.example.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.RemoteViews
import org.json.JSONObject

// A Home Screen widget showing what the app's screens wrote with mobile.sharedStore.set("summary", { title, unread }):
// JSON in the SharedPreferences named like the iOS App Group (config.mobile.sharedStore.group). The app reloads it
// after each write; a tap opens the app's inbox through its own scheme.
class SummaryWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, widgetIds: IntArray) {
        val text = context.getSharedPreferences("group.com.example.app", Context.MODE_PRIVATE).getString("summary", null)
        val summary = text?.let { runCatching { JSONObject(it) }.getOrNull() }
        val open = PendingIntent.getActivity(
            context,
            0,
            Intent(Intent.ACTION_VIEW, Uri.parse("exampleapp://inbox")).setPackage(context.packageName),
            PendingIntent.FLAG_IMMUTABLE
        )
        for (widgetId in widgetIds) {
            val views = RemoteViews(context.packageName, R.layout.summary_widget)
            views.setTextViewText(R.id.summary_title, summary?.optString("title") ?: "Example")
            views.setTextViewText(R.id.summary_unread, summary?.let { "${it.optInt("unread")} unread" } ?: "Open the app to start")
            views.setOnClickPendingIntent(R.id.summary_widget, open)
            manager.updateAppWidget(widgetId, views)
        }
    }
}
