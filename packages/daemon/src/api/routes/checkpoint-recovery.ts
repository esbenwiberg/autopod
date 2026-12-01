import { AutopodError } from '@autopod/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { PodManager } from '../../pods/pod-manager.js';
import { observeCheckpointSelection } from '../../pods/retained-checkpoint-recovery.js';
import { dirtyReviewSourceRecoveryHint } from '../../pods/validation-review-source.js';

export function checkpointRecoveryRoutes(
  app: FastifyInstance,
  manager: Pick<
    PodManager,
    | 'getCheckpointRecoveries'
    | 'getCheckpointRecoverySelection'
    | 'recoverCheckpoint'
    | 'reconcileCheckpointOutcome'
    | 'continueRetained'
    | 'recoverInfrastructure'
    | 'reconcileInfrastructure'
    | 'previewRetainedExecution'
    | 'checkRetainedCandidate'
    | 'prepareRewriteRepair'
    | 'checkRewriteRepair'
    | 'getApprovalSourceRewrite'
  > &
    Partial<
      Pick<
        PodManager,
        | 'inspectRetainedContinuation'
        | 'previewRetainedChecks'
        | 'getSession'
        | 'inspectSavedHostChecks'
        | 'selectSavedHostChecks'
        | 'observeSavedHostChecks'
      >
    >,
) {
  const params = z.object({ podId: z.string().min(1).max(128) });
  if (
    manager.inspectSavedHostChecks &&
    manager.selectSavedHostChecks &&
    manager.observeSavedHostChecks
  ) {
    const actor = (request: FastifyRequest) => {
      const user = request.user;
      if (!user?.oid || !['delegated-user', 'local-dev'].includes(user.operatorPrincipal ?? ''))
        throw new AutopodError('Authenticated delegated human required', 'FORBIDDEN', 403);
      return { type: 'human' as const, userId: user.oid };
    };
    const exactId = z.string().regex(/^[a-zA-Z0-9-]{1,64}$/);
    const sequence = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
    app.get('/pods/:podId/saved-host-checks', async (request, reply) => {
      const { podId } = params.parse(request.params);
      const human = actor(request);
      const query = z
        .object({ sequence: z.coerce.number().pipe(sequence) })
        .strict()
        .parse(request.query);
      reply.header('Cache-Control', 'no-store');
      return manager.inspectSavedHostChecks?.(podId, query.sequence, human);
    });
    app.get('/pods/:podId/saved-host-checks/:requestId', async (request, reply) => {
      const { podId, requestId } = params.extend({ requestId: exactId }).parse(request.params);
      reply.header('Cache-Control', 'no-store');
      return manager.observeSavedHostChecks?.(podId, requestId, actor(request));
    });
    app.post('/pods/:podId/saved-host-checks', async (request, reply) => {
      const { podId } = params.parse(request.params);
      const human = actor(request);
      const input = z
        .object({
          id: exactId,
          sequence,
          expectedBinding: z.string().regex(/^[a-f0-9]{64}$/),
          acceptUnknownSandboxChanges: z.literal(true),
          reason: z.string().trim().min(10).max(4000),
        })
        .strict()
        .parse(request.body);
      const output = await manager.selectSavedHostChecks?.(podId, input, human);
      return reply.header('Cache-Control', 'no-store').code(202).send(output);
    });
  }
  const buildOnlyKeys = z
    .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/))
    .min(1)
    .max(16)
    .refine((keys) => new Set(keys).size === keys.length, 'Duplicate environment keys');
  const identity = {
    rewriteId: z.string().min(1).max(128),
    failedDispatchId: z.string().min(1).max(128),
    expectedGeneration: z.number().int().min(1),
    expectedResultHash: z.string().regex(/^[a-f0-9]{64}$/),
    reason: z.string().trim().min(10).max(4000),
  };
  app.get('/pods/:podId/approval-rewrite-repair', async (request, reply) => {
    if (!request.user?.oid)
      throw new AutopodError('Authenticated human identity required', 'UNAUTHORIZED', 401);
    const { podId } = params.parse(request.params);
    reply.header('Cache-Control', 'no-store');
    return {
      rewrite: manager.getApprovalSourceRewrite(podId),
      operations: manager.getCheckpointRecoveries(podId),
    };
  });
  app.post('/pods/:podId/approval-rewrite-repair', async (request, reply) => {
    if (!request.user?.oid)
      throw new AutopodError('Authenticated human identity required', 'UNAUTHORIZED', 401);
    const { podId } = params.parse(request.params);
    const input = z
      .object({
        ...identity,
        id: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/),
        checkpointHead: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
      })
      .strict()
      .parse(request.body);
    const operation = await manager.prepareRewriteRepair(podId, input, {
      type: 'human',
      userId: request.user.oid,
    });
    reply.header('Cache-Control', 'no-store');
    return reply.code(202).send({ operation });
  });
  app.post('/pods/:podId/approval-rewrite-repair/:recoveryId/check', async (request, reply) => {
    if (!request.user?.oid)
      throw new AutopodError('Authenticated human identity required', 'UNAUTHORIZED', 401);
    const { podId, recoveryId } = params
      .extend({ recoveryId: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/) })
      .parse(request.params);
    const input = z
      .object({ ...identity, candidateHead: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) })
      .strict()
      .parse(request.body);
    const operation = await manager.checkRewriteRepair(podId, recoveryId, input, {
      type: 'human',
      userId: request.user.oid,
    });
    reply.header('Cache-Control', 'no-store');
    return reply.code(202).send({ operation });
  });

  for (const reconcile of [false, true]) {
    app.post(
      `/pods/:podId/infrastructure-recovery${reconcile ? '/reconcile' : ''}`,
      async (request, reply) => {
        if (!request.user?.oid)
          throw new AutopodError('Authenticated human identity required', 'UNAUTHORIZED', 401);
        const { podId } = params.parse(request.params);
        const input = z
          .object({
            id: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/),
            expectedGeneration: z.number().int().min(1),
            expectedResultHash: z.string().regex(/^[a-f0-9]{64}$/),
            checkpointHead: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
            mode: z.enum(['checks', 'rework']),
            qualification: z.string().min(20).max(4000),
            reason: z.string().trim().min(10).max(4000),
            instructions: z
              .object({
                content: z.string().min(10).max(65536),
                sha256: z.string().regex(/^[a-f0-9]{64}$/),
              })
              .strict()
              .optional(),
            buildOnlyEnvironmentKeys: buildOnlyKeys.optional(),
            executionProfileId: z.string().min(1).max(128).optional(),
            expectedExecutionDigest: z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .optional(),
          })
          .strict()
          .parse(request.body);
        const actor = { type: 'human' as const, userId: request.user.oid };
        const operation = await (reconcile
          ? manager.reconcileInfrastructure(podId, input, actor)
          : manager.recoverInfrastructure(podId, input, actor));
        reply.header('Cache-Control', 'no-store');
        return reply.code(202).send({ operation });
      },
    );
  }

  app.get('/pods/:podId/retained-continuation/execution', async (request, reply) => {
    if (!request.user?.oid)
      throw new AutopodError('Authenticated human identity required', 'UNAUTHORIZED', 401);
    const { podId } = params.parse(request.params);
    const { profileId, buildOnlyEnvironmentKeys } = z
      .object({
        profileId: z.string().min(1).max(128),
        buildOnlyEnvironmentKeys: z
          .string()
          .transform((value) => buildOnlyKeys.parse(value.split(',')))
          .optional(),
      })
      .strict()
      .parse(request.query);
    reply.header('Cache-Control', 'no-store');
    return manager.previewRetainedExecution(podId, profileId, buildOnlyEnvironmentKeys);
  });
  app.get('/pods/:podId/retained-continuation/checks-preview-v1', async (request, reply) => {
    if (!request.user?.oid)
      throw new AutopodError('Authenticated human identity required', 'UNAUTHORIZED', 401);
    const { podId } = params.parse(request.params);
    reply.header('Cache-Control', 'no-store');
    if (!manager.previewRetainedChecks)
      throw new AutopodError(
        'Retained checks inspection unavailable',
        'CHECKPOINT_RECOVERY_BLOCKED',
        409,
      );
    return manager.previewRetainedChecks(podId);
  });
  app.post('/pods/:podId/retained-continuation', async (request, reply) => {
    if (!request.user?.oid)
      throw new AutopodError('Authenticated human identity required', 'UNAUTHORIZED', 401);
    const { podId } = params.parse(request.params);
    const input = z
      .object({
        id: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/),
        expectedGeneration: z.number().int().min(1),
        expectedResultHash: z.string().regex(/^[a-f0-9]{64}$/),
        checkpointHead: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
        remoteHead: z
          .string()
          .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
          .optional(),
        prepareOnly: z.boolean().default(false),
        buildOnlyEnvironmentKeys: buildOnlyKeys.optional(),
        executionProfileId: z.string().min(1).max(128).optional(),
        expectedExecutionDigest: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        reason: z.string().trim().min(10).max(4000),
      })
      .strict()
      .parse(request.body);
    const operation = await manager.continueRetained(podId, input, {
      type: 'human',
      userId: request.user.oid,
    });
    reply.header('Cache-Control', 'no-store');
    return reply.code(202).send({ operation });
  });
  // Separate transport: an old daemon must 404, never ignore a requested allowance.
  for (const budgeted of [false, true]) {
    app.post(
      `/pods/:podId/retained-continuation/:recoveryId/${budgeted ? 'check-budgeted' : 'check'}`,
      async (request, reply) => {
        if (!request.user?.oid)
          throw new AutopodError('Authenticated human identity required', 'UNAUTHORIZED', 401);
        const { podId, recoveryId } = params
          .extend({ recoveryId: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/) })
          .parse(request.params);
        const input = z
          .object({
            expectedGeneration: z.number().int().min(1),
            expectedResultHash: z.string().regex(/^[a-f0-9]{64}$/),
            candidateHead: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
            testBudget: z
              .object({
                seconds: z.number().int().min(1).max(3600),
                reason: z.string().trim().min(10).max(4000),
              })
              .strict()
              .optional(),
            executionProfileId: z.string().trim().min(1).max(128).optional(),
            expectedExecutionDigest: z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .optional(),
            reason: z.string().trim().min(10).max(4000),
          })
          .strict()
          .refine(
            (value) => (budgeted ? Boolean(value.testBudget) : value.testBudget === undefined),
            'A test allowance is required on check-budgeted and refused on ordinary check',
          )
          .refine(
            (value) => Boolean(value.executionProfileId) === Boolean(value.expectedExecutionDigest),
            'Execution profile and digest must be paired',
          )
          .parse(request.body);
        const operation = await manager.checkRetainedCandidate(podId, recoveryId, input, {
          type: 'human',
          userId: request.user.oid,
        });
        reply.header('Cache-Control', 'no-store');
        return reply.code(202).send({ operation });
      },
    );
  }
  app.get('/pods/:podId/checkpoint-recovery', async (request, reply) => {
    if (!request.user?.oid)
      throw new AutopodError('Authenticated human identity required', 'UNAUTHORIZED', 401);
    const { podId } = params.parse(request.params);
    reply.header('Cache-Control', 'no-store');
    const observed = observeCheckpointSelection(() =>
      manager.getCheckpointRecoverySelection(podId),
    );
    const operations = manager.getCheckpointRecoveries(podId);
    const recoveryHint =
      !operations.length && !observed.selection
        ? dirtyReviewSourceRecoveryHint(manager.getSession?.(podId))
        : undefined;
    return {
      operations,
      selection: observed.selection,
      ...(recoveryHint ? { recoveryHint } : {}),
      ...(observed.refusal ? { selectionRefusal: observed.refusal } : {}),
      inspection: manager.inspectRetainedContinuation?.(podId) ?? null,
    };
  });
  app.post('/pods/:podId/checkpoint-recovery/:recoveryId/reconcile', async (request, reply) => {
    if (!request.user?.oid)
      throw new AutopodError('Authenticated human identity required', 'UNAUTHORIZED', 401);
    const { podId, recoveryId } = params
      .extend({
        recoveryId: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/),
      })
      .parse(request.params);
    const input = z
      .object({
        expectedGeneration: z.number().int().min(1),
        expectedResultHash: z.string().regex(/^[a-f0-9]{64}$/),
        expectedHead: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
        reason: z.string().trim().min(10).max(4000),
      })
      .strict()
      .parse(request.body);
    const operation = await manager.reconcileCheckpointOutcome(podId, recoveryId, input, {
      type: 'human',
      userId: request.user.oid,
    });
    reply.header('Cache-Control', 'no-store');
    return { operation };
  });
  app.post('/pods/:podId/checkpoint-recovery', async (request, reply) => {
    if (!request.user?.oid)
      throw new AutopodError('Authenticated human identity required', 'UNAUTHORIZED', 401);
    const { podId } = params.parse(request.params);
    const input = z
      .object({
        id: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/),
        expectedGeneration: z.number().int().min(1),
        expectedResultHash: z.string().regex(/^[a-f0-9]{64}$/),
        checkpointHead: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
        reason: z.string().trim().min(10).max(4000),
      })
      .strict()
      .parse(request.body);
    const operation = await manager.recoverCheckpoint(podId, input, {
      type: 'human',
      userId: request.user.oid,
    });
    reply.header('Cache-Control', 'no-store');
    return reply.code(202).send({ operation });
  });
}
