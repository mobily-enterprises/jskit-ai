import SwiftUI
import WidgetKit

// A Home Screen widget showing what the app's screens wrote with mobile.sharedStore.set("summary", { title, unread }):
// JSON in the App Group's UserDefaults, which the widget reads whenever the app asks it to reload.
private let APP_GROUP_ID = "group.com.example.app"

struct Summary: Codable {
    var title: String
    var unread: Int
}

struct SummaryEntry: TimelineEntry {
    let date: Date
    let summary: Summary?
}

struct SummaryProvider: TimelineProvider {
    func placeholder(in context: Context) -> SummaryEntry {
        SummaryEntry(date: Date(), summary: Summary(title: "Inbox", unread: 0))
    }

    func getSnapshot(in context: Context, completion: @escaping (SummaryEntry) -> Void) {
        completion(SummaryEntry(date: Date(), summary: readSummary()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<SummaryEntry>) -> Void) {
        // The app reloads the widget after each write, so the timeline never needs to refresh itself.
        completion(Timeline(entries: [SummaryEntry(date: Date(), summary: readSummary())], policy: .never))
    }

    private func readSummary() -> Summary? {
        guard let text = UserDefaults(suiteName: APP_GROUP_ID)?.string(forKey: "summary"),
              let data = text.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(Summary.self, from: data)
    }
}

struct SummaryWidgetView: View {
    let entry: SummaryEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(entry.summary?.title ?? "Example").font(.headline)
            Text(entry.summary.map { "\($0.unread) unread" } ?? "Open the app to start")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .widgetURL(URL(string: "exampleapp://inbox"))
        .containerBackground(.fill.tertiary, for: .widget)
    }
}

@main
struct SummaryWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "SummaryWidget", provider: SummaryProvider()) { entry in
            SummaryWidgetView(entry: entry)
        }
        .configurationDisplayName("Summary")
        .description("What's waiting in the app.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}
