import Testing
@testable import AutopodUI

struct OverviewTaskBriefTests {
    @Test func prefersTheExplicitTaskSectionOverPreambleAndOtherHeadings() {
        let task = "Background before headings.\r\n## Task ###\r\n  Fix\t the editor. \n\n## Validation\nRun the suite."
        #expect(OverviewTaskBrief.text(task: task, planSummary: nil) == "Fix the editor.")
        #expect(OverviewTaskBrief.text(task: " Fix\n the editor.  ", planSummary: " \n\t") == "Fix the editor.")
        #expect(OverviewTaskBrief.text(task: "\n\t", planSummary: nil) == "No task brief available.")
    }

    @Test func clipsFallbackAtGraphemeBoundariesAndCountsTheEllipsis() {
        let grapheme = "👩🏽‍💻"
        let exact = String(repeating: grapheme, count: 200)
        #expect(OverviewTaskBrief.text(task: exact, planSummary: nil) == exact)
        let overflow = OverviewTaskBrief.text(task: exact + "x", planSummary: nil)
        #expect(overflow == String(repeating: grapheme, count: 199) + "…")
        #expect(overflow.count == 200)
    }

    @Test func overBudgetPlanIsNotClippedAndShownAsTheRewrite() {
        let brief = String(repeating: "e\u{301}", count: 200)
        #expect(OverviewTaskBrief.text(task: "Original request", planSummary: brief) == brief)
        #expect(OverviewTaskBrief.text(task: "Original request", planSummary: brief + "x") == "Original request")
        #expect(OverviewTaskBrief.text(task: "Original request", planSummary: "  Restore   import.\n") == "Restore import.")
    }
}
