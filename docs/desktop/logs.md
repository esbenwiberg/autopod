# Desktop Logs

The **Logs** tab opens in Activity view for both live and saved pod events.
A tool call and its result share one row when the loaded history contains a
unique compatible pair with the same explicit call ID. Expand the row to see
the recorded command or tool parameters, output, and any reported exit
information. Empty output is shown explicitly. A call whose start or result
falls outside the loaded window remains visible on its own, as do calls whose
IDs are missing or ambiguous.

Activity uses shorter command labels for simple commands and a neutral
**Exec wrapper** label for recognizable wrappers. The wrapper's own result
stays with it, even when it runs several commands with separate IDs. Empty
control output and recognizable no-op message checks use subdued styling.
Expand those rows to inspect their details.

Use **Read / Search**, **Checks**, **Git**, or **Shell** to narrow command
activity. Mixed or unrecognized shell commands appear under **Shell**. Use
**MCP** for MCP calls, **Tool** for other tool events including standalone
results, and **File** for observed file changes. A standalone Bash result
with no recorded command appears under **Shell**. Search includes the
recorded inputs and outputs, and copy includes the details from the visible
rows.

Turn on **Raw events** to see individual event rows and expand them to inspect
their IDs, inputs, and output. Search and filters also work in Raw events.
The reasoning visibility setting applies in both modes. Use **Load All** to
expand a **Latest** window to the saved history. Both modes support
newest-follow and copying.
