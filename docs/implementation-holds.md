# Answering a question without authorizing another coding turn

A blocking question can stay open while its worker does independent work. The
Desktop question card reports recorded tool/edit activity for that exact question
and worker cycle, or recorded settlement of that turn. Neither an open socket nor
silence proves whether the worker is active. Source preservation is shown separately.
A worker-reported infrastructure blocker is the worker’s claim, not a daemon-detected
outage or test result. Inspect the validation history for checks and their evidence.

## Record a hold

In **Review question & reply**, an authenticated delegated pod owner can optionally
choose **Hold implementation for this run**, select one or more required fact IDs,
and explicitly confirm. Explain the scope in the reply itself so the worker knows
what to withhold. Choosing a suggested answer or typing “hold” is just a reply.
The hold does not interrupt an attached turn, rewrite the answer, or acknowledge
that the worker received or applied it. Ordinary reply and guidance-custody gates
still apply; if the worker has already settled without collecting the answer, the
saved guidance and original resources stay held, without spawning a worker to
collect it.

The original checks still apply. A failed held fact stays failed, with every other
failure, diagnostic and proof retained in validation history. A true infrastructure
or unverified termination condition still owns its own recovery. The daemon does
not analyze reply text or convert a failure to a waiver. V1 cannot safely confine a
generic correction worker to an unrelated failure, so an unrelated failure is not
attributed to the hold but does not dispatch that worker either. Retry Checks, where
already eligible against a retained validation resource, remains checks-only.

There is no release on the old run. Start a separately scoped and normally admitted
task if new work is authorized. Saved-work export remains read-only. Independent
restart from saved bytes or the original brief carries the old brief and frozen
contract, so it cannot produce a separate scope binding for a held original. No
new compute, budget, publication, disposal or cleanup authority comes from a hold.

## HTTP clients

Read `implementationHoldOffer` on the owner’s full pod detail. POST to
`/pods/:podId/implementation-hold-v1` with version `1`, the offered `decisionId`,
`generation`, and `contractDigest`, a nonempty `factIds` selection, `confirmed: true`,
and the exact `message`. This route is not available to pod tokens, automation
principals, local dev tokens, or a different signed-in user. Absence of the offer or
route is not permission to fall back to an ordinary reply. The receipt is saved in
the same transaction as the reply and queue; identical replays observe the original
receipt without re-delivery. A changed answer or fact selection conflicts. If the POST
outcome is uncertain, observe the exact receipt via
`GET /pods/:podId/implementation-hold-v1/:decisionId`. Its `responseDigest` binds the
UTF-8 reply bytes; a receipt is not a delivery acknowledgement. Do not speculatively
resend or downgrade to `/message`.
