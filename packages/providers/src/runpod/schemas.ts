/**
 * RunPod REST API v2 response schemas, derived from RunPod's official OpenAPI document
 * (https://api.runpod.io/v2/openapi.json, info.version 2.0.0, downloaded 2026-12-01).
 * Only the fields EQUIP uses are validated; unknown fields are ignored. Evidence level:
 * DOCUMENTED + MOCKED. No live response has been recorded (no account, no approved budget).
 */
import { z } from 'zod';

export const RunPodPodStatus = z.enum(['PROVISIONING', 'STARTING', 'RUNNING', 'EXITED', 'ERROR', 'TERMINATED']);

const SshEndpoint = z.object({ host: z.string(), port: z.number().int(), username: z.string() }).passthrough();

export const RunPodPod = z.object({
  id: z.string().min(1).max(128),
  name: z.string(),
  status: RunPodPodStatus,
  cost: z.number().nonnegative().optional(),
  createdAt: z.string().optional(),
  ssh: z.object({ direct: SshEndpoint.nullable().optional(), proxy: SshEndpoint.nullable().optional() }).passthrough().nullable().optional(),
}).passthrough();
export type RunPodPodT = z.infer<typeof RunPodPod>;

export const RunPodPodList = z.object({
  pods: z.array(RunPodPod),
  pagination: z.object({ nextCursor: z.string().nullable(), hasNextPage: z.boolean() }),
});

/** 202 response: the pod was queued; `podId` stays null until the queue resolves. */
export const RunPodQueuedPod = z.object({
  id: z.string(),
  status: z.enum(['QUEUED', 'DEPLOYED', 'FAILED', 'EXPIRED', 'CANCELLED']),
  podId: z.string().nullable(),
  name: z.string(),
}).passthrough();

export const RunPodBalance = z.object({ balanceAmount: z.number(), billingMode: z.enum(['PREPAID', 'POSTPAID']) });

/**
 * GET /v2/catalog/gpus?include=AVAILABILITY&product=POD. Shape VERIFIED against a recorded live response
 * (docs/evidence/phase-4/internal-review/runpod-readonly.json, 2026-12-05): availability is qualitative per GPU and per
 * data center; `dataCenters` is empty when nothing is available.
 */
export const RunPodAvailabilityLevel = z.enum(['HIGH', 'MEDIUM', 'LOW', 'NONE']);
export const RunPodCatalogGpu = z.object({
  id: z.string(),
  availability: RunPodAvailabilityLevel.nullable().optional(),
  dataCenters: z.array(z.object({ id: z.string(), availability: RunPodAvailabilityLevel }).passthrough()).nullable().optional(),
  maxCount: z.object({ secure: z.number().int().nonnegative(), community: z.number().int().nonnegative() }).partial().passthrough().optional(),
  price: z.object({ secure: z.number().nullable().optional(), community: z.number().nullable().optional() }).passthrough().optional(),
}).passthrough();
export const RunPodCatalog = z.object({ gpus: z.array(RunPodCatalogGpu) });

export const RunPodError = z.object({ error: z.string().optional(), message: z.string().optional() }).passthrough();
