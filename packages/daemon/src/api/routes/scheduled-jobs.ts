import { savedLaunchSelectionSchema, scheduledScanPolicyInputSchema } from '@autopod/shared';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { readScheduleAnalytics } from '../../scheduled-jobs/schedule-analytics.js';
import type { ScheduledJobManager } from '../../scheduled-jobs/scheduled-job-manager.js';
import type {} from '../types.js';

const templateFieldSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  required: z.boolean(),
  defaultValue: z.string().optional(),
});

const fieldValuesSchema = z.record(z.string(), z.string());

const createSchema = z
  .object({
    templateId: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    profileName: z.string().min(1).optional(),
    launch: savedLaunchSelectionSchema.optional(),
    task: z.string().min(1).optional(),
    fieldValues: fieldValuesSchema.optional(),
    cronExpression: z.string().min(1),
    enabled: z.boolean().optional(),
    scan: scheduledScanPolicyInputSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (input) => !!input.profileName !== !!input.launch,
    'Select exactly one launch configuration',
  );

const updateSchema = z
  .object({
    templateId: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    task: z.string().min(1).optional(),
    fieldValues: fieldValuesSchema.optional(),
    profileName: z.string().min(1).optional(),
    launch: savedLaunchSelectionSchema.optional(),
    cronExpression: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
    scan: scheduledScanPolicyInputSchema.nullable().optional(),
  })
  .strict()
  .refine((input) => !(input.profileName && input.launch), 'Select one launch configuration');

const createTemplateSchema = z.object({
  name: z.string().min(1),
  prompt: z.string().min(1),
  fields: z.array(templateFieldSchema).optional(),
});

const updateTemplateSchema = z.object({
  name: z.string().min(1).optional(),
  prompt: z.string().min(1).optional(),
  fields: z.array(templateFieldSchema).optional(),
});

export function scheduledJobRoutes(
  app: FastifyInstance,
  scheduledJobManager: ScheduledJobManager,
  db?: Database.Database,
): void {
  if (db) {
    app.get('/scheduled-jobs/analytics', async (request) => {
      const { days } = z
        .object({ days: z.coerce.number().int().min(1).max(90).default(30) })
        .strict()
        .parse(request.query);
      return readScheduleAnalytics(db, days);
    });
  }

  // POST /scheduled-job-templates — create a reusable scheduled job prompt
  app.post('/scheduled-job-templates', async (request, reply) => {
    const body = createTemplateSchema.parse(request.body);
    const template = scheduledJobManager.createTemplate(body);
    reply.status(201);
    return template;
  });

  // GET /scheduled-job-templates — list reusable scheduled job prompts
  app.get('/scheduled-job-templates', async () => {
    return scheduledJobManager.listTemplates();
  });

  // GET /scheduled-job-templates/:id — get one reusable scheduled job prompt
  app.get('/scheduled-job-templates/:id', async (request) => {
    const { id } = request.params as { id: string };
    return scheduledJobManager.getTemplate(id);
  });

  // PUT /scheduled-job-templates/:id — update a reusable scheduled job prompt
  app.put('/scheduled-job-templates/:id', async (request) => {
    const { id } = request.params as { id: string };
    const body = updateTemplateSchema.parse(request.body);
    return scheduledJobManager.updateTemplate(id, body);
  });

  // DELETE /scheduled-job-templates/:id — delete if no jobs use it
  app.delete('/scheduled-job-templates/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    scheduledJobManager.deleteTemplate(id);
    reply.status(204);
  });

  // POST /scheduled-jobs — create a scheduled job
  app.post('/scheduled-jobs', async (request, reply) => {
    const body = createSchema.parse(request.body);
    const job = scheduledJobManager.create(body, request.user.oid);
    reply.status(201);
    return job;
  });

  // GET /scheduled-jobs — list all scheduled jobs
  app.get('/scheduled-jobs', async () => {
    return scheduledJobManager.list();
  });

  // GET /scheduled-jobs/:id — get a scheduled job
  app.get('/scheduled-jobs/:id', async (request) => {
    const { id } = request.params as { id: string };
    return scheduledJobManager.get(id);
  });

  // PUT /scheduled-jobs/:id — update a scheduled job
  app.put('/scheduled-jobs/:id', async (request) => {
    const { id } = request.params as { id: string };
    const body = updateSchema.parse(request.body);
    return scheduledJobManager.update(id, body, request.user.oid);
  });

  // DELETE /scheduled-jobs/:id — delete a scheduled job
  app.delete('/scheduled-jobs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    scheduledJobManager.delete(id);
    reply.status(204);
  });

  // POST /scheduled-jobs/:id/catchup — run missed job now
  app.post('/scheduled-jobs/:id/catchup', async (request, reply) => {
    const { id } = request.params as { id: string };
    const pod = await scheduledJobManager.runCatchup(id);
    reply.status(201);
    return pod;
  });

  // DELETE /scheduled-jobs/:id/catchup — skip missed job
  app.delete('/scheduled-jobs/:id/catchup', async (request, reply) => {
    const { id } = request.params as { id: string };
    scheduledJobManager.skipCatchup(id);
    reply.status(204);
  });

  // POST /scheduled-jobs/:id/trigger — fire a pod immediately (ignores schedule)
  app.post('/scheduled-jobs/:id/trigger', async (request, reply) => {
    const { id } = request.params as { id: string };
    const pod = await scheduledJobManager.trigger(id);
    reply.status(201);
    return pod;
  });
}
