import AppIntents
import Foundation
import UIKit

// "How many unread?" for Siri, Shortcuts and Spotlight: answered from the summary the app's screens keep in the shared
// store (mobile.sharedStore.set("summary", { title, unread })), without opening the app.
private let APP_GROUP_ID = "group.com.example.app"

struct UnreadCountIntent: AppIntent {
    static var title: LocalizedStringResource = "Unread messages"
    static var description = IntentDescription("Tells you how many messages are waiting.")

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let text = UserDefaults(suiteName: APP_GROUP_ID)?.string(forKey: "summary") ?? ""
        let summary = text.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        let unread = summary?["unread"] as? Int ?? 0
        return .result(dialog: "You have \(unread) unread messages.")
    }
}

// Opens the app on its compose page, through the app's own scheme, which its launch routing turns into a route.
struct NewMessageIntent: AppIntent {
    static var title: LocalizedStringResource = "New message"
    static var openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        if let url = URL(string: "exampleapp://messages/new") {
            await UIApplication.shared.open(url)
        }
        return .result()
    }
}
