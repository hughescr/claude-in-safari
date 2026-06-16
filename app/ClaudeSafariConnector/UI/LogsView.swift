import SwiftUI

/// Single `HH:mm:ss.SSS` timestamp formatter shared by the on-screen log
/// rows and the "Copy" button's dump. Hoisted to file scope so `LogsView`
/// and `LogRow` don't each carry an identical private copy.
private let logTimestampFormatter: DateFormatter = {
    let df = DateFormatter()
    df.dateFormat = "HH:mm:ss.SSS"
    return df
}()

/// Tail of the in-memory `LogStore` ring buffer. Read-only display; users can
/// select-copy text out. We deliberately don't try to plumb the system log
/// (`OSLogStore`) into the UI — that path requires entitlements outside the
/// sandbox profile we ship with.
struct LogsView: View {
    @ObservedObject private var store = LogStore.shared

    @State private var autoScroll: Bool = true

    /// Cached newline-joined dump, recomputed when the entry list changes.
    private var rendered: String {
        store.entries.map { e in
            "\(logTimestampFormatter.string(from: e.timestamp)) [\(e.level.symbol)] \(e.category): \(e.message)"
        }.joined(separator: "\n")
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Recent activity")
                    .font(.headline)
                Spacer()
                Toggle("Auto-scroll", isOn: $autoScroll)
                    .toggleStyle(.switch)
                    .controlSize(.small)
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(rendered, forType: .string)
                    LogStore.shared.info("Logs copied to clipboard", category: "UI")
                } label: {
                    Label("Copy", systemImage: "doc.on.doc")
                }
                Button {
                    LogStore.shared.clear()
                } label: {
                    Label("Clear", systemImage: "trash")
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)

            Divider()

            ScrollViewReader { proxy in
                ScrollView {
                    if store.entries.isEmpty {
                        Text("No logs yet.")
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.top, 80)
                    } else {
                        LazyVStack(alignment: .leading, spacing: 2) {
                            ForEach(store.entries) { entry in
                                LogRow(entry: entry)
                                    .id(entry.id)
                            }
                            // Anchor for autoscroll-to-bottom.
                            Color.clear.frame(height: 0).id(Self.bottomID)
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                    }
                }
                .background(Color(nsColor: .textBackgroundColor))
                .onChange(of: store.entries.count) { _ in
                    if autoScroll {
                        withAnimation { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
                    }
                }
            }
        }
    }

    private static let bottomID = "logs.bottom"
}

private struct LogRow: View {
    let entry: LogStore.Entry

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Text(logTimestampFormatter.string(from: entry.timestamp))
                .foregroundStyle(.secondary)
                .frame(width: 90, alignment: .leading)
            Text(entry.level.symbol)
                .foregroundStyle(color(for: entry.level))
                .frame(width: 32, alignment: .leading)
            Text(entry.category)
                .foregroundStyle(.secondary)
                .frame(width: 90, alignment: .leading)
            Text(entry.message)
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .font(.system(.caption, design: .monospaced))
    }

    private func color(for level: LogStore.Level) -> Color {
        switch level {
        case .debug: return .secondary
        case .info: return .blue
        case .warning: return .orange
        case .error: return .red
        }
    }
}
