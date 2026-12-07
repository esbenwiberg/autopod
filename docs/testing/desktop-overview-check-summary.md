# Native Check summary verification

The materialized starting revision for wealthy-guanaco was
`a8e7f89b21e67a5d5152f4e3353198afcd011a49`. The worker read
`check-summary-fit.html` and visually inspected all 28 supplied PNGs at
1000×1050, 1100×768, and 390×740. No native application renders were captured
in the Linux worker. The native build, AppKit tests, and visual comparison
below are pending macOS execution.

## Run on macOS

From the repository root, build the app and run the native package suite.

```sh
xcodebuild -project packages/desktop/Autopod.xcodeproj -scheme Autopod \
  -configuration Debug -derivedDataPath /tmp/autopod-overview-build \
  CODE_SIGNING_ALLOWED=NO build
bash scripts/test-desktop.sh
```

Capture the 28 native pane views from the AppKit-hosted test matrix.

```sh
AUTOPOD_OVERVIEW_RENDER_DIR=/tmp/autopod-overview-renders \
  swift test --package-path packages/desktop --no-parallel \
  --filter 'OverviewCheckSummaryTests'
```

Pair captures to the original PNGs by filename. Normalize Retina captures to
logical points before comparing distances. The reference composition starts
below the tabs and ends above the comparison footer in the full view, or
below the pager in the compact view. Window controls, sidebar, native pod
header and tabs sit outside the tested pane.

| Reference viewport | Native test pane in points | Comparison |
| --- | --- | --- |
| 1000×1050 | 998×817 | All four full compositions. Compare the summary band, equal inset widths, 46/54 details/activity split, validation band when present, and bottom-aligned commits. |
| 1100×768 | 1058×532 | Use the full reference header and footer to establish the first fit budget. The compact reference itself then reclaims that chrome space. Compare compact panel internals and bottom pager anchoring with their reference, allowing for the different blank space between content and pager. |
| 390×740 | 388×552 | Compare the stacked insets, every panel, and the pager. Use the hosted width when the main window's minimum size or sidebar limits the pane. |

The fixture uses independent event and validation records. Check relative
spacing, hierarchy and dividers using equivalent content. Confirm that
the recorded failure and live phase read as two distinct results. Confirm
that adding or removing milestones keeps both summary cards in place and
preserves the selected panel. A first active attempt can have a live status
with no completed validation detail.

The matrix also checks the Overview milestone plan popover in wide and compact
panes, including Markdown content, accessible button activation, missing and
live-updated plans, bounded scrolling, and closing on pod switch or milestone
removal. The render command above writes `milestone-plan.png` alongside the
matrix captures.

In the built app, hover over the milestone label and its rail. Move into the
popover and scroll a long plan, then move the pointer off both surfaces to
dismiss it. Click or activate with the keyboard to keep it open while reading;
verify Escape and an outside click dismiss it. The reported milestone is
separate from the numbered plan steps. Switching pods should close the preview.

In the built app, resize with the native header and tabs present and verify
the switch occurs when the available detail pane runs out of space. Verify
the pager, preview launch, full event text, and the run-actions sheet with
an awaiting decision, a research result, and a failed run with recovery and
artifacts available. In Recent activity, check that event icons match Logs,
the list is marked **Newest first**, and the elapsed ages advance without new
events. Hover over a row for its exact timestamp, or open the event to see the
timestamp and full text. Check the original Overview when the redesign is off.
