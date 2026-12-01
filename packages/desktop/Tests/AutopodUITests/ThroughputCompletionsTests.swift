import Foundation
import Testing
import AutopodClient
@testable import AutopodUI

struct ThroughputCompletionsTests {
    private func distribution(_ timestamps: [String]) throws -> ThroughputCompletions {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "America/New_York"))
        let rows = timestamps.enumerated().map { index, timestamp in
            ["podId": String(index), "profile": "test", "status": ["complete", "failed", "killed"][index % 3], "completedAt": timestamp]
        }
        let pods = try JSONDecoder().decode([ThroughputCohortPod].self, from: JSONEncoder().encode(rows))
        return ThroughputCompletions(cohort: pods, calendar: calendar)
    }

    @Test func localMidnightAndRepeatedFallBackHourMatchHeatmap() throws {
        let data = try distribution(["2024-11-03T04:00:00Z", "2024-11-03T05:30:00.001Z", "2024-11-03T06:30:00Z", "invalid"])
        #expect(data.hourlyCounts == [1, 2] + Array(repeating: 0, count: 22))
        #expect(data.grid[0][0].pods.map(\.podId) == ["0"])
        #expect(Set(data.grid[0][1].pods.map(\.podId)) == ["1", "2"])
        #expect(data.busiestHours == [1])
        #expect(data.peakSummary == "Busiest hour: 01:00 · 2 pods")
        let heatmapTotal = data.grid.flatMap { $0 }.map(\.count).reduce(0, +)
        let chartTotal = data.hourlyCounts.reduce(0, +)
        #expect(chartTotal == heatmapTotal)
    }

    @Test func sumsAcrossWeekdaysAndReportsAllTies() throws {
        let data = try distribution(["2024-11-03T04:00:00Z", "2024-11-04T05:10:00Z", "2024-11-05T04:10:00Z", "2024-11-06T04:10:00Z"])
        #expect(data.hourlyCounts[0] == 2)
        #expect(data.hourlyCounts[23] == 2)
        #expect(data.busiestHours == [0, 23])
        #expect(data.peakSummary == "Busiest hours: 00:00, 23:00 · 2 pods each")
    }

    @Test func emptyOrInvalidDatesHaveNoPeak() throws {
        for input in [[], ["not a timestamp"]] {
            let data = try distribution(input)
            #expect(data.busiestHours.isEmpty)
            #expect(data.hourlyCounts == Array(repeating: 0, count: 24))
            #expect(data.peakSummary == "No pods finished in this window.")
        }
    }
}
