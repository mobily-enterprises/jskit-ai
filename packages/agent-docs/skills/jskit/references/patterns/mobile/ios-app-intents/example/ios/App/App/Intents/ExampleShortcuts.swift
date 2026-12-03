import AppIntents

// The phrases Siri and Spotlight offer without setup.
struct ExampleShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: UnreadCountIntent(), phrases: ["How many unread in \(.applicationName)"], shortTitle: "Unread", systemImageName: "tray")
        AppShortcut(intent: NewMessageIntent(), phrases: ["New message in \(.applicationName)"], shortTitle: "New message", systemImageName: "square.and.pencil")
    }
}
