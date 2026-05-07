import SwiftUI

/// Top-level UI for the .app's UI mode. We use a `TabView` (rather than
/// `NavigationSplitView`) for v1 because:
///   - The four sections are roughly co-equal and small.
///   - Tabs work cleanly with `.toolbar` on macOS 13+, which is our deployment target.
///   - A sidebar adds visual chrome we don't need for four leaves.
///
/// Each tab is a self-contained view that observes the shared `AppState`.
struct ContentView: View {
    /// One source of truth for the four tabs. Owned at the top level so
    /// state survives tab switches.
    @StateObject private var state = AppState()

    @State private var selectedTab: Tab = .status

    var body: some View {
        TabView(selection: $selectedTab) {
            StatusView()
                .tabItem { Label("Status", systemImage: "circle.dashed") }
                .tag(Tab.status)

            PermissionsView()
                .tabItem { Label("Permissions", systemImage: "lock.shield") }
                .tag(Tab.permissions)

            LogsView()
                .tabItem { Label("Logs", systemImage: "doc.text.magnifyingglass") }
                .tag(Tab.logs)

            SettingsView()
                .tabItem { Label("Settings", systemImage: "gearshape") }
                .tag(Tab.settings)
        }
        .environmentObject(state)
        .frame(minWidth: 700, minHeight: 500)
    }

    enum Tab: Hashable { case status, permissions, logs, settings }
}

#if DEBUG
struct ContentView_Previews: PreviewProvider {
    static var previews: some View {
        ContentView()
            .frame(width: 700, height: 500)
    }
}
#endif
