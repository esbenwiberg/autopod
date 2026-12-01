import Testing
@testable import AutopodUI

struct AnalyticsCardKindTests {
    @Test func desktopNavigationListsRemainingDrillsInOverviewOrder() {
        #expect(AnalyticsCardKind.desktopCases.map(\.rawValue) == [
            "cost", "reliability", "throughput", "quality", "safety", "escalations", "models", "memory", "schedules",
        ])
    }

    @MainActor @Test(arguments: AnalyticsCardKind.desktopCases)
    func remainingCardSelectsItsDrillAndTogglesOff(card: AnalyticsCardKind) {
        let selected = MainView.toggleAnalyticsCard(nil, tapping: card)
        #expect(AnalyticsRightPaneView.drillRoute(for: selected) == card.rawValue)
        #expect(MainView.toggleAnalyticsCard(selected, tapping: card) == nil)
    }

    @Test func retiredStatusIdentifierHasNoSelection() {
        #expect(AnalyticsCardKind(rawValue: "status") == nil)
    }
}
