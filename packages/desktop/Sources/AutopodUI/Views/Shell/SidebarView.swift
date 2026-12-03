import AutopodClient
import SwiftUI

/// Sidebar with smart groups, profiles, and connection status.
public struct SidebarView: View {
    public let pods: [Pod]
    @Binding public var selection: SidebarItem
    @Binding public var showCreateSheet: Bool
    @Binding public var showCreateSeriesSheet: Bool
    public var isConnected: Bool
    public var connectionLabel: String
    public var pendingMemoryCount: Int
    public var scheduledJobCount: Int
    public var catchupPendingCount: Int
    public var managedPodCount: Int
    public var onShowSettings: (() -> Void)?

    public init(
        pods: [Pod],
        selection: Binding<SidebarItem>,
        showCreateSheet: Binding<Bool>,
        showCreateSeriesSheet: Binding<Bool> = .constant(false),
        isConnected: Bool = true,
        connectionLabel: String = "localhost:3000",
        pendingMemoryCount: Int = 0,
        scheduledJobCount: Int = 0,
        catchupPendingCount: Int = 0,
        managedPodCount: Int = 0,
        onShowSettings: (() -> Void)? = nil
    ) {
        self.pods = pods.filter { $0.hasPendingAzureKill || ($0.fleetArchivedAt == nil && $0.operatorDisposal == nil) }
        self._selection = selection
        self._showCreateSheet = showCreateSheet
        self._showCreateSeriesSheet = showCreateSeriesSheet
        self.isConnected = isConnected
        self.connectionLabel = connectionLabel
        self.pendingMemoryCount = pendingMemoryCount
        self.scheduledJobCount = scheduledJobCount
        self.catchupPendingCount = catchupPendingCount
        self.managedPodCount = managedPodCount
        self.onShowSettings = onShowSettings
    }

    private var attentionCount: Int { pods.filter { $0.needsAttention }.count }
    private var activeCount: Int { pods.filter { ($0.status.isActive || $0.needsAttention) && !$0.isWorkspace }.count }
    private var runningCount: Int { pods.filter { $0.status.isActive && !$0.isWorkspace && !$0.hasPendingAzureKill }.count }
    private var workspaceCount: Int { pods.filter { $0.isWorkspace }.count }
    private var completedCount: Int { pods.filter { $0.isInCompletedFleet && !$0.isWorkspace && !$0.hasPendingAzureKill }.count }
    /// Count of series that have at least one non-terminal pod.
    private var activeSeriesCount: Int {
        let terminalStatuses: Set<PodStatus> = [.complete, .killed, .failed]
        var activeSeries = Set<String>()
        for pod in pods {
            guard let sid = pod.seriesId else { continue }
            if !terminalStatuses.contains(pod.status) { activeSeries.insert(sid) }
        }
        return activeSeries.count
    }
    private var profiles: [String] {
        Array(Set(pods.map(\.profileName))).sorted {
            profileLabel($0).localizedStandardCompare(profileLabel($1)) == .orderedAscending
        }
    }
    private func profileLabel(_ identity: String) -> String {
        pods.first(where: { $0.profileName == identity })?.profileLabel ?? identity
    }

    @Environment(\.desktopRedesign) private var redesign
    public var body: some View {
        if redesign { redesignedSidebar } else { legacySidebar }
    }

    private var legacySidebar: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Connection indicator
            connectionHeader

            Divider().padding(.bottom, 8)

            // New pod + new series
            HStack(spacing: 6) {
                Button {
                    showCreateSheet = true
                } label: {
                    Label("New Pod", systemImage: "plus.circle.fill")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.regular)

                Button {
                    showCreateSeriesSheet = true
                } label: {
                    Image(systemName: "rectangle.3.group.fill")
                        .font(.system(size: 13, weight: .medium))
                        .frame(width: 28, height: 22)
                }
                .buttonStyle(.bordered)
                .controlSize(.regular)
                .help("New Series — launch a dependency chain of pods from a brief folder")
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 12)

            // Smart groups
            List(selection: $selection) {
                Section("Pods") {
                    sidebarRow(.attention, icon: "exclamationmark.circle.fill", color: .orange, badge: attentionCount)
                    sidebarRow(.runtimeInventory, icon: "server.rack", color: .secondary, badge: 0)
                    sidebarRow(.village, icon: "house.lodge.fill", color: .teal, badge: 0)
                    sidebarRow(.active, icon: "bolt.circle.fill", color: .blue, badge: activeCount)
                    sidebarRow(.running, icon: "play.circle.fill", color: .secondary, badge: runningCount)
                    sidebarRow(.workspaces, icon: "terminal.fill", color: .secondary, badge: workspaceCount)
                    sidebarRow(.seriesAll, icon: "rectangle.3.group.fill", color: .accentColor, badge: activeSeriesCount)
                    sidebarRow(.completed, icon: "checkmark.circle.fill", color: .secondary, badge: completedCount)
                    sidebarRow(.all, icon: "square.grid.2x2", color: .secondary, badge: pods.count)
                    sidebarRow(.history, icon: "clock.arrow.circlepath", color: .secondary, badge: 0)
                    sidebarRow(.memory, icon: "brain", color: .purple, badge: pendingMemoryCount)
                    sidebarRow(.scheduledJobs, icon: "clock.badge.checkmark", color: catchupPendingCount > 0 ? .orange : .secondary, badge: catchupPendingCount > 0 ? catchupPendingCount : scheduledJobCount)
                }

                Section("Managed") {
                    sidebarRow(.managedPods, icon: "shippingbox.fill", color: .indigo, badge: managedPodCount)
                }

                Section("Analytics") {
                    sidebarRow(.analytics, icon: "chart.bar.fill", color: .secondary, badge: 0)
                }

                Section("Profiles") {
                    ForEach(profiles, id: \.self) { profile in
                        sidebarRow(.profile(profile), icon: "folder.fill", color: .secondary, badge: pods.filter { $0.profileName == profile }.count)
                    }
                }
            }
            .listStyle(.sidebar)

            Spacer()

            // Bottom bar — explore link + settings
            Divider()
            VStack(spacing: 2) {
                exploreButton(.salesPitch, icon: "bolt.fill", label: "Why Autopod")
                exploreButton(.featureOverview, icon: "sparkles", label: "How it Works")
                Button {
                    NSWorkspace.shared.open(URL(string: "https://esbenwiberg.github.io/autopod")!)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "book.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                            .frame(width: 18)
                        Text("Documentation")
                            .font(.system(.caption).weight(.medium))
                            .foregroundStyle(.secondary)
                        Spacer()
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 9))
                            .foregroundStyle(.tertiary)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(.clear)
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.top, 8)

            Divider()
            HStack {
                Button {
                    onShowSettings?()
                } label: {
                    Image(systemName: "gearshape")
                }
                .buttonStyle(.borderless)
                .foregroundStyle(.secondary)
                .help("Settings")
                Spacer()
            }
            .padding(12)
        }
        .background(.ultraThinMaterial)
        .frame(minWidth: 180, idealWidth: 200, maxWidth: 220)
    }

    private var redesignedSidebar: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 9) {
                Image(systemName: "square.on.square.fill").font(.title3).foregroundStyle(DesktopTheme.accent)
                Text("Autopod").font(.title3.weight(.semibold))
                Spacer()
                if DesktopIdentity.isPreview { Text("PREVIEW").font(.system(size: 8, weight: .semibold)).foregroundStyle(.secondary) }
            }.padding(.horizontal, 20).padding(.vertical, 24)
            ScrollView {
                VStack(alignment: .leading, spacing: 3) {
                    navigationHeading("Your work")
                    redesignedRow(.all, "square.grid.2x2", "All pods", pods.count)
                    redesignedRow(.attention, "exclamationmark.circle", "Needs attention", attentionCount)
                    redesignedRow(.runtimeInventory, "server.rack", SidebarItem.runtimeInventory.label, 0)
                        .accessibilityIdentifier("desktop-runtime-inventory")
                    redesignedRow(.active, "bolt.circle", "Active", activeCount)
                    redesignedRow(.running, "arrow.trianglehead.2.clockwise", "In progress", runningCount)
                    redesignedRow(.workspaces, "terminal", "Interactive", workspaceCount)
                    redesignedRow(.seriesAll, "rectangle.3.group", "Series", activeSeriesCount)
                    redesignedRow(.completed, "checkmark.circle", "Completed", completedCount)
                    navigationHeading("Workspace").padding(.top, 20)
                    redesignedRow(.profilesWorkspace, "person.crop.rectangle.stack", "Profiles", 0)
                        .accessibilityIdentifier("desktop-profiles")
                    redesignedRow(.scheduledJobs, "clock.badge.checkmark", "Schedules", catchupPendingCount > 0 ? catchupPendingCount : scheduledJobCount)
                    redesignedRow(.history, "clock.arrow.circlepath", "History", 0)
                    redesignedRow(.analytics, "chart.bar", "Analytics", 0)
                    redesignedRow(.memory, "brain", "Memory", pendingMemoryCount)
                    redesignedRow(.managedPods, "shippingbox", "Dispatcher attempts", managedPodCount)
                    if !profiles.isEmpty {
                        DisclosureGroup("Filter by profile") {
                            ForEach(profiles, id: \.self) { name in
                                redesignedRow(.profile(name), "folder", profileLabel(name), pods.filter { $0.profileName == name }.count)
                                    .help("\(profileLabel(name)) · \(name)")
                                    .accessibilityIdentifier("profile-filter-\(name)")
                            }
                        }.font(.caption).foregroundStyle(.secondary).padding(.horizontal, 12).padding(.top, 12)
                    }
                }.padding(.horizontal, 12)
            }
            VStack(alignment: .leading, spacing: 12) {
                Divider()
                HStack(spacing: 7) {
                    Circle().fill(isConnected ? DesktopTheme.success : .orange).frame(width: 6, height: 6)
                    Text(connectionLabel).font(.caption).lineLimit(1).truncationMode(.middle)
                }
                DesktopAppearancePicker()
                Divider()
                redesignedRow(.village, "house", "Village", 0)
                HStack {
                    Button {
                        selection = .settingsWorkspace
                    } label: {
                        Label("Settings", systemImage: "gearshape").font(.caption)
                    }
                    .buttonStyle(.plain).keyboardShortcut(",", modifiers: .command)
                    .accessibilityIdentifier("desktop-settings")
                    Spacer()
                    Menu {
                        Button("Why Autopod") { selection = .salesPitch }
                        Button("How it Works") { selection = .featureOverview }
                        Button("Documentation") { NSWorkspace.shared.open(URL(string: "https://esbenwiberg.github.io/autopod")!) }
                    } label: { Image(systemName: "questionmark.circle") }
                    .menuStyle(.borderlessButton).fixedSize().help("Help and documentation")
                }.padding(.horizontal, 12)
            }.padding(12)
        }
        .background(DesktopTheme.sidebar)
        .frame(minWidth: 200, idealWidth: 224, maxWidth: 260)
    }

    private func navigationHeading(_ title: String) -> some View {
        Text(title.uppercased()).font(.system(size: 9, weight: .semibold)).tracking(1.3)
            .foregroundStyle(.secondary).padding(.horizontal, 12).padding(.bottom, 8)
    }

    private func navigationLabel(_ title: String, _ icon: String, _ count: Int) -> some View {
        HStack(spacing: 10) {
            Image(systemName: icon).frame(width: 16)
            Text(title).lineLimit(1)
            Spacer(minLength: 4)
            if count > 0 { Text("\(count)").font(.caption2).monospacedDigit() }
        }.font(.system(size: 12)).foregroundStyle(.secondary)
            .padding(.horizontal, 12).padding(.vertical, 9).contentShape(Rectangle())
    }

    private func redesignedRow(_ item: SidebarItem, _ icon: String, _ title: String, _ count: Int) -> some View {
        Button { selection = item } label: {
            navigationLabel(title, icon, count)
                .background(selection == item ? DesktopTheme.selection : .clear, in: RoundedRectangle(cornerRadius: 6))
                .overlay(alignment: .leading) {
                    if selection == item { Capsule().fill(DesktopTheme.accent).frame(width: 2, height: 16) }
                }
        }.buttonStyle(.plain).accessibilityAddTraits(selection == item ? .isSelected : [])
    }

    // MARK: - Connection header

    private var connectionHeader: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(isConnected ? .green : .red)
                .frame(width: 7, height: 7)
            Text(connectionLabel)
                .font(.system(.caption, design: .monospaced))
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    // MARK: - Row

    private func exploreButton(_ item: SidebarItem, icon: String, label: String) -> some View {
        Button {
            selection = item
        } label: {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 11))
                    .foregroundStyle(selection == item ? .blue : .secondary)
                    .frame(width: 18)
                Text(label)
                    .font(.system(.caption).weight(.medium))
                    .foregroundStyle(selection == item ? .primary : .secondary)
                Spacer()
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(selection == item ? Color.blue.opacity(0.1) : .clear)
            .clipShape(RoundedRectangle(cornerRadius: 6))
        }
        .buttonStyle(.plain)
    }

    private func profileRowLabel(_ item: SidebarItem) -> String {
        if case .profile(let identity) = item { return profileLabel(identity) }
        return item.label
    }

    private func sidebarRow(_ item: SidebarItem, icon: String, color: Color, badge: Int) -> some View {
        Label {
            HStack {
                Text(profileRowLabel(item))
                Spacer()
                if badge > 0 {
                    Text("\(badge)")
                        .font(.system(.caption2).weight(.semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(color.opacity(0.12))
                        .foregroundStyle(color)
                        .clipShape(Capsule())
                }
            }
        } icon: {
            Image(systemName: icon)
                .foregroundStyle(color)
        }
        .tag(item)
    }
}

// MARK: - Sidebar items

public enum SidebarItem: Hashable {
    case attention
    case runtimeInventory
    case active
    case running
    case workspaces
    /// All pods that belong to any series — rollup view that makes the series
    /// entry point permanent even when no individual series has pods yet.
    case seriesAll
    case completed
    case all
    case managedPods
    case profilesWorkspace
    case settingsWorkspace
    case village
    case analytics
    case history
    case memory
    case profile(String)
    /// A pod series identified by its seriesId. Label is looked up from the
    /// pod list at render time so the sidebar can show the human-readable name.
    case series(String)
    case featureOverview
    case salesPitch
    case scheduledJobs

    public var label: String {
        switch self {
        case .attention: "Attention"
        case .runtimeInventory: "Runtime Inventory"
        case .active: "Active"
        case .running: "Running"
        case .workspaces: "Interactive"
        case .seriesAll: "Series"
        case .completed: "Completed"
        case .all: "Browse"
        case .managedPods: "Dispatcher attempts"
        case .profilesWorkspace: "Profiles"
        case .settingsWorkspace: "Settings"
        case .village: "Village"
        case .analytics: "Analytics"
        case .history: "History"
        case .memory: "Memory"
        case .profile(let name): name
        case .series(let id): id
        case .featureOverview: "How it Works"
        case .salesPitch: "Why Autopod"
        case .scheduledJobs: "Scheduled Jobs"
        }
    }
}

// MARK: - Preview

#Preview("Sidebar") {
    @Previewable @State var selection: SidebarItem = .attention
    @Previewable @State var showCreate = false
    SidebarView(pods: MockData.all, selection: $selection, showCreateSheet: $showCreate)
        .frame(height: 500)
}
