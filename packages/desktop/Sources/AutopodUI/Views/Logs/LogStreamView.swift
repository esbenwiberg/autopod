import AppKit
import SwiftUI

/// Full log viewer — streaming events with filters, auto-scroll, and search.
public struct LogStreamView: View {
    @Environment(\.desktopRedesign) private var redesign
    public let events: [AgentEvent]
    public let sessionBranch: String
    public var isLoading: Bool
    public var loadError: String?
    public var limitedEventCount: Int?
    public var onReload: (() -> Void)?
    public var onLoadAll: (() -> Void)?

    public init(
        events: [AgentEvent],
        sessionBranch: String,
        isLoading: Bool = false,
        loadError: String? = nil,
        limitedEventCount: Int? = nil,
        onReload: (() -> Void)? = nil,
        onLoadAll: (() -> Void)? = nil
    ) {
        self.events = events
        self.sessionBranch = sessionBranch
        self.isLoading = isLoading
        self.loadError = loadError
        self.limitedEventCount = limitedEventCount
        self.onReload = onReload
        self.onLoadAll = onLoadAll
    }

    @State private var activeFilters: Set<LogEventFilter> = []
    @State private var searchText = ""
    @State private var rawEvents = false
    @State private var pinnedToBottom = true
    @State private var expandedEventId: Int?
    @State private var showCopiedFeedback = false
    @State private var isNearBottom = true
    @AppStorage("logs.showReasoning") private var showReasoning = false

    private var filterPillTypes: [LogEventFilter] {
        var types: [LogEventFilter] = [
            .eventType(.status), .eventType(.toolUse), .mcp, .category(.readSearch),
            .category(.checks), .category(.git), .category(.shell), .eventType(.fileChange),
            .eventType(.escalation), .eventType(.plan), .eventType(.progress), .eventType(.error),
            .eventType(.firewallDenied),
        ]
        if showReasoning { types.append(.eventType(.reasoning)) }
        return types
    }

    private var historyStatusLabel: String? {
        guard let limitedEventCount else { return nil }
        return "Latest \(limitedEventCount)"
    }

    public var body: some View {
        let visibleEvents = LogActivityRow.project(
            events, raw: rawEvents, showReasoning: showReasoning, filters: activeFilters, search: searchText
        )
        VStack(spacing: 0) {
            toolbar(visibleEvents: visibleEvents)
            Divider()
            logContent(visibleEvents: visibleEvents)
        }
        .background(redesign ? DesktopTheme.surface : Color(nsColor: .textBackgroundColor))
    }

    // MARK: - Toolbar

    private func toolbar(visibleEvents: [LogActivityRow]) -> some View {
        VStack(spacing: 8) {
            HStack {
                Image(systemName: "text.line.last.and.arrowtriangle.forward")
                    .foregroundStyle(.secondary)
                if redesign { Text(rawEvents ? "Logs" : "Activity").font(.title3.weight(.semibold)) }
                Text(sessionBranch)
                    .font(.system(.subheadline, design: .monospaced).weight(.medium))
                    .lineLimit(1)
                Spacer()
                Toggle("Raw events", isOn: $rawEvents)
                    .toggleStyle(.checkbox)
                    .controlSize(.small)
                if let historyStatusLabel {
                    Text(historyStatusLabel)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Text("\(visibleEvents.count) events")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if limitedEventCount != nil, let onLoadAll {
                    Button {
                        onLoadAll()
                    } label: {
                        Label("Load All", systemImage: "arrow.down.doc")
                    }
                    .buttonStyle(.borderless)
                    .controlSize(.small)
                    .help("Load full log history")
                    .disabled(isLoading)
                }
                Button {
                    copyLogsToClipboard(visibleEvents)
                } label: {
                    Image(systemName: showCopiedFeedback ? "checkmark" : "doc.on.doc")
                }
                .buttonStyle(.borderless)
                .foregroundStyle(showCopiedFeedback ? .green : .secondary)
                .help("Copy logs to clipboard")
                .disabled(visibleEvents.isEmpty)
                Button {
                    pinnedToBottom.toggle()
                } label: {
                    Image(systemName: pinnedToBottom ? "arrow.down.to.line.circle.fill" : "arrow.down.to.line.circle")
                }
                .buttonStyle(.borderless)
                .foregroundStyle(pinnedToBottom ? .blue : .secondary)
                .help(pinnedToBottom ? "Auto-scroll on" : "Auto-scroll off")
            }

            TextField("Filter logs…", text: $searchText).textFieldStyle(.roundedBorder)
                .font(.caption).accessibilityIdentifier("desktop-log-search")
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 90), alignment: .leading)], alignment: .leading, spacing: 6) {
                ForEach(filterPillTypes, id: \.self) { filter in filterPill(filter) }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background { if redesign { DesktopTheme.surface } else { Rectangle().fill(.ultraThinMaterial) } }
    }

    private func filterPill(_ filter: LogEventFilter) -> some View {
        let isActive = activeFilters.contains(filter)
        return Button {
            if isActive { activeFilters.remove(filter) }
            else { activeFilters.insert(filter) }
        } label: {
            HStack(spacing: 3) {
                Image(systemName: filter.icon)
                    .font(.system(size: 9))
                    .foregroundStyle(filter.color)
                    .accessibilityHidden(true)
                Text(filter.label)
                    .foregroundStyle(isActive ? Color.primary : Color.secondary)
            }
            .font(.system(.caption2).weight(isActive ? .semibold : .regular))
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(isActive ? filter.color.opacity(0.15) : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: 4))
            .overlay(
                RoundedRectangle(cornerRadius: 4)
                    .stroke(
                        isActive ? filter.color.opacity(0.3) : Color(nsColor: .separatorColor),
                        lineWidth: 0.5
                    )
            )
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }

    // MARK: - Copy

    private func copySingleEvent(_ row: LogActivityRow) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(row.copyText(timestamp: row.event.timeString), forType: .string)
    }

    private func copyLogsToClipboard(_ rows: [LogActivityRow]) {
        let text = rows.map { $0.copyText(timestamp: $0.event.timeString) }.joined(separator: "\n")

        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)

        withAnimation(.easeOut(duration: 0.15)) { showCopiedFeedback = true }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            withAnimation(.easeOut(duration: 0.3)) { showCopiedFeedback = false }
        }
    }

    // MARK: - Log content

    private func logContent(visibleEvents: [LogActivityRow]) -> some View {
        // Share within this render; new renders still use current locale and time zone.
        let timestampFormatter = DateFormatter()
        timestampFormatter.dateFormat = "HH:mm:ss"
        return Group {
            if isLoading {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Loading logs…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let error = loadError {
                VStack(spacing: 10) {
                    Image(systemName: "exclamationmark.triangle")
                        .font(.system(size: 28))
                        .foregroundStyle(.red.opacity(0.8))
                    Text("Failed to load logs")
                        .font(.subheadline)
                        .foregroundStyle(.primary)
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                    if let onReload {
                        Button("Retry") { onReload() }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .padding(.top, 4)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if events.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: "text.line.last.and.arrowtriangle.forward")
                        .font(.system(size: 28))
                        .foregroundStyle(.tertiary)
                    Text("No log events recorded")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    if let onReload {
                        Button("Reload") { onReload() }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .padding(.top, 4)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if visibleEvents.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "line.3.horizontal.decrease.circle")
                        .font(.system(size: 24))
                        .foregroundStyle(.tertiary)
                    Text("No matching events")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ZStack(alignment: .bottomTrailing) {
                        ScrollView(.vertical) {
                            LazyVStack(alignment: .leading, spacing: 0) {
                                ForEach(visibleEvents) { event in
                                    LogEventRow(
                                        row: event,
                                        timestampText: timestampFormatter.string(from: event.event.timestamp),
                                        isExpanded: expandedEventId == event.id,
                                        onTap: {
                                            withAnimation(.easeOut(duration: 0.15)) {
                                                expandedEventId = expandedEventId == event.id ? nil : event.id
                                            }
                                        }
                                    )
                                    .contextMenu {
                                        Button {
                                            copySingleEvent(event)
                                        } label: {
                                            Label("Copy", systemImage: "doc.on.doc")
                                        }
                                    }
                                    .accessibilityIdentifier("log-event-\(event.id)")
                                    .id(event.id)

                                    if event.id != visibleEvents.last?.id {
                                        Divider().padding(.leading, 80)
                                    }
                                }
                                // Anchor for scrolling to bottom
                                Color.clear.frame(height: 1).id("__bottom__")
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 4)
                        }
                        .defaultScrollAnchor(.bottom, for: .initialOffset)
                        .onScrollGeometryChange(for: Bool.self) { geo in
                            geo.contentOffset.y + geo.containerSize.height >= geo.contentSize.height - 40
                        } action: { _, atBottom in
                            isNearBottom = atBottom
                            if atBottom { pinnedToBottom = true }
                        }
                        .onChange(of: events.count) {
                            if pinnedToBottom {
                                proxy.scrollTo("__bottom__", anchor: .bottom)
                            }
                        }
                        .onChange(of: events.last?.id) {
                            if pinnedToBottom { proxy.scrollTo("__bottom__", anchor: .bottom) }
                        }
                        .onChange(of: rawEvents) {
                            if pinnedToBottom { proxy.scrollTo("__bottom__", anchor: .bottom) }
                        }
                        .onChange(of: pinnedToBottom) { _, pinned in
                            if pinned { proxy.scrollTo("__bottom__", anchor: .bottom) }
                        }

                        // Scroll-to-bottom FAB
                        if !isNearBottom {
                            Button {
                                pinnedToBottom = true
                                withAnimation { proxy.scrollTo("__bottom__", anchor: .bottom) }
                            } label: {
                                Image(systemName: "arrow.down.to.line.circle.fill")
                                    .font(.system(size: 28))
                                    .foregroundStyle(.white)
                                    .shadow(radius: 4)
                            }
                            .buttonStyle(.plain)
                            .padding(16)
                            .transition(.opacity.combined(with: .scale(scale: 0.8)))
                        }
                    }
                }
            }
        }
    }
}

private extension LogToolCategory {
    var color: Color {
        switch self {
        case .readSearch: Self.searchColor
        case .checks: Self.checksColor
        case .git: Self.gitColor
        case .shell: Self.shellColor
        }
    }

    static let searchColor = adaptiveColor(light: 0x1261AD, dark: 0x72BAFF)
    static let checksColor = adaptiveColor(light: 0x26764A, dark: 0x71D49B)
    static let gitColor = adaptiveColor(light: 0x6246AF, dark: 0xBDABFF)
    static let shellColor = adaptiveColor(light: 0x52647A, dark: 0xAAB8C8)

    static func adaptiveColor(light: UInt32, dark: UInt32) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            DesktopPaletteColors.native(
                appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light)
        })
    }
}

extension LogEventFilter {
    var label: String {
        switch self {
        case .eventType(let type): type.label
        case .mcp: "MCP"
        case .category(let category): category.rawValue
        }
    }

    var icon: String {
        switch self {
        case .eventType(let type): type.icon
        case .mcp: "point.3.connected.trianglepath.dotted"
        case .category(let category): category.icon
        }
    }

    var color: Color {
        switch self {
        case .eventType(let type): type.color
        case .mcp: .teal
        case .category(let category): category.color
        }
    }
}

extension LogActivityRow {
    var displayIcon: String { category?.icon ?? event.displayIcon }
    var displayColor: Color { category?.color ?? event.displayColor }
}

// MARK: - Event row

struct LogEventRow: View {
    let row: LogActivityRow
    let timestampText: String
    let isExpanded: Bool
    let onTap: () -> Void

    var body: some View {
        let event = row.event
        Button(action: onTap) {
            HStack(alignment: .top, spacing: 8) {
                // Timestamp
                Text(timestampText)
                    .font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(.tertiary)
                    .frame(width: 55, alignment: .trailing)

                // Type indicator
                Image(systemName: row.displayIcon)
                    .font(.system(size: 10))
                    .foregroundStyle(row.isMuted ? Color.secondary : row.displayColor)
                    .accessibilityLabel(categoryLabel)
                    .frame(width: 16)

                // Content
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(row.summary)
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(event.type == .error ? Color.red : (row.isMuted ? Color.secondary : Color.primary))
                            .lineLimit(isExpanded ? nil : 1)
                            .truncationMode(.tail)
                            .fixedSize(horizontal: false, vertical: isExpanded)
                        if !row.raw, let failure = row.failure {
                            Label(failure, systemImage: "exclamationmark.triangle")
                                .font(.caption2)
                                .foregroundStyle(.red)
                                .fixedSize()
                        } else if !row.raw, !row.isMuted, let output = row.output, !output.isEmpty {
                            Text("Output")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .fixedSize()
                        }
                    }

                    if isExpanded, let detail = row.detail {
                        Text(detail)
                            .font(.system(.caption2, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                            .padding(6)
                            .background(Color(nsColor: .controlBackgroundColor))
                            .clipShape(RoundedRectangle(cornerRadius: 4))
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
            .contentShape(Rectangle())
            .background(
                isExpanded
                    ? row.displayColor.opacity(0.04)
                    : (event.type == .error ? Color.red.opacity(0.04) : Color.clear)
            )
        }
        .buttonStyle(.plain)
    }

    private var categoryLabel: String {
        row.category?.rawValue ?? (row.event.isMCPToolCall ? "MCP" : row.event.type.label)
    }
}

// MARK: - Previews

#Preview("Full log — running pod") {
    LogStreamView(events: MockEvents.running, sessionBranch: "refactor/api")
        .frame(width: 700, height: 500)
}

#Preview("Full log — failed pod") {
    LogStreamView(events: MockEvents.failed, sessionBranch: "fix/perf")
        .frame(width: 700, height: 400)
}

#Preview("Full log — awaiting input") {
    LogStreamView(events: MockEvents.awaitingInput, sessionBranch: "feat/oauth")
        .frame(width: 700, height: 350)
}
