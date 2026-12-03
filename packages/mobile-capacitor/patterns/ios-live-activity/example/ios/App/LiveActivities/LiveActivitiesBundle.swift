import SwiftUI
import WidgetKit

// The widget extension's entry point. CapgoLiveActivityWidget comes from the plugin's template
// (node_modules/@capgo/capacitor-live-activities/ios/WidgetExtension/CapgoLiveActivityWidget.template.swift), copied
// into this target as CapgoLiveActivityWidget.swift with the app's App Group set; it draws the JSON layout the app
// starts each activity with.
@main
struct LiveActivitiesBundle: WidgetBundle {
    var body: some Widget {
        CapgoLiveActivityWidget()
    }
}
