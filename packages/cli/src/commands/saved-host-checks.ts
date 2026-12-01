import type { Command } from 'commander';
import type { AutopodClient } from '../api/client.js';

export function registerSavedHostChecksCommand(program: Command, getClient: () => AutopodClient) {
  program
    .command('saved-host-checks <id>')
    .description(
      'Inspect or select the exact saved commit for first checks only; original retained, no delivery',
    )
    .option('--sequence <number>', 'Exact prospective capture sequence')
    .option('--select', 'Select this exact source for first independent checks')
    .option('--observe <request-id>', 'Read an exact saved request without resubmitting')
    .option('--request-id <id>', 'Stable ID; retain it after uncertain responses')
    .option('--binding <sha256>', 'Exact expectedBinding returned by inspection')
    .option(
      '--accept-unknown-sandbox-changes',
      'Acknowledge this selects committed host bytes, not final sandbox contents',
    )
    .option('--reason <text>', 'Reason for exact selection (10–4000 characters)')
    .action(
      async (
        id: string,
        opts: {
          sequence?: string;
          select?: boolean;
          observe?: string;
          requestId?: string;
          binding?: string;
          acceptUnknownSandboxChanges?: boolean;
          reason?: string;
        },
      ) => {
        const mutationFlags =
          opts.requestId || opts.binding || opts.acceptUnknownSandboxChanges || opts.reason;
        if (opts.observe) {
          if (
            opts.select ||
            opts.sequence ||
            mutationFlags ||
            !/^[a-zA-Z0-9-]{1,64}$/.test(opts.observe)
          )
            throw new Error('Use --observe REQUEST_ID by itself with the exact pod ID');
          console.log(
            JSON.stringify(await getClient().observeSavedHostChecks(id, opts.observe), null, 2),
          );
          return;
        }
        const sequence = Number(opts.sequence);
        if (
          !opts.sequence ||
          !/^[1-9][0-9]*$/.test(opts.sequence) ||
          !Number.isSafeInteger(sequence)
        )
          throw new Error('An exact positive --sequence is required');
        if (!opts.select) {
          if (mutationFlags) throw new Error('Selection flags require explicit --select');
          console.log(
            JSON.stringify(await getClient().inspectSavedHostChecks(id, sequence), null, 2),
          );
          return;
        }
        const reason = opts.reason?.trim();
        if (
          !opts.requestId ||
          !/^[a-zA-Z0-9-]{1,64}$/.test(opts.requestId) ||
          !opts.binding ||
          !/^[a-f0-9]{64}$/.test(opts.binding) ||
          !opts.acceptUnknownSandboxChanges ||
          !reason ||
          reason.length < 10 ||
          reason.length > 4000
        )
          throw new Error(
            'Selection requires --request-id, --binding, --accept-unknown-sandbox-changes and --reason',
          );
        console.log(
          JSON.stringify(
            await getClient().selectSavedHostChecks(id, {
              id: opts.requestId,
              sequence,
              expectedBinding: opts.binding,
              acceptUnknownSandboxChanges: true,
              reason,
            }),
            null,
            2,
          ),
        );
      },
    );
}
