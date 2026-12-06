const thread = 'thread-fixture';
const turn = 'turn-fixture';

/** Codex 0.171.0 rollout and stdout use independent identifiers and timing. */
export function codexPaginatedFixture(time: number) {
  const root = { turn_id: turn, root_turn_id: turn };
  const event = (type: string, payload: Record<string, unknown> = {}) => ({
    type: 'event_msg',
    payload: { type, ...root, ...payload },
  });
  const complete = (start: number, end: number, item: Record<string, unknown>) =>
    event('item_completed', {
      thread_id: thread,
      started_at_ms: time + start,
      completed_at_ms: time + end,
      item,
    });
  const read = {
    type: 'CommandExecution',
    id: 'exec-fixture-read',
    command: ['/bin/bash', '-lc', 'cat sample.txt'],
    cwd: 'file:///workspace',
    status: 'completed',
    exit_code: 0,
  };
  const edits = [
    { path: 'sample.txt', start: 30, end: 32, before: 'a', after: 'b' },
    { path: 'sample.txt', start: 40, end: 42, before: 'b', after: 'c' },
    { path: 'sample.txt', start: 70, end: 72, before: 'c', after: 'd' },
    { path: 'blind.txt', start: 80, end: 82, before: 'a', after: 'b' },
  ];
  const tokenUsage = { input_tokens: 20, cached_input_tokens: 5, output_tokens: 10 };
  const outer = {
    call_id: 'outer-fixture',
    internal_chat_message_metadata_passthrough: { turn_id: turn },
  };
  const records = [
    {
      type: 'session_meta',
      payload: { id: thread, history_mode: 'paginated', cli_version: '0.171.0' },
    },
    event('task_started'),
    { type: 'response_item', payload: { type: 'custom_tool_call', ...outer, name: 'exec' } },
    complete(20, 21, read),
    ...edits.map(({ path, start, end, before, after }, index) =>
      complete(start, end, {
        type: 'FileChange',
        id: `exec-fixture-patch-${index}`,
        status: 'completed',
        changes: {
          [`/workspace/${path}`]: {
            type: 'update',
            unified_diff: `@@ -1 +1 @@\n-${before}\n+${after}\n`,
            move_path: null,
          },
        },
      }),
    ),
    { type: 'response_item', payload: { type: 'custom_tool_call_output', ...outer } },
    {
      type: 'token_usage_record',
      payload: {
        ...root,
        thread_id: thread,
        response_id: 'response-fixture',
        usage: tokenUsage,
        turn_token_usage: tokenUsage,
      },
    },
    event('task_complete', { last_agent_message: 'Done' }),
  ].map((record, ordinal) => ({
    ...record,
    ordinal,
    timestamp: new Date(time + ordinal * 15).toISOString(),
  }));
  const publicItems = [
    {
      id: 'item_1',
      type: 'command_execution',
      command: "/bin/bash -lc 'cat sample.txt'",
      exit_code: 0,
      status: 'completed',
    },
    ...edits.map(({ path }, index) => ({
      id: `item_${index + 2}`,
      type: 'file_change',
      status: 'completed',
      changes: [{ path: `/workspace/${path}`, kind: 'update' }],
    })),
  ];
  const publicStart = [{ type: 'thread.started', thread_id: thread }, { type: 'turn.started' }];
  const publicEnd = [
    { type: 'item.completed', item: { id: 'item_final', type: 'agent_message', text: 'Done' } },
    { type: 'turn.completed', usage: tokenUsage },
  ];
  return { thread, records, publicItems, publicStart, publicEnd };
}

export function codexFixtureJsonl(rows: readonly unknown[]) {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join('');
}
