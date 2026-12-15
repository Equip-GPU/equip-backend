/**
 * Route definition helper: Zod validation for params, query, body and responses, RFC 9457 errors,
 * auth/CSRF/geo/idempotency policies, cache headers, and an OpenAPI 3.1 registry generated from the
 * same shared schemas (ADR-12; `@equip-gpu/shared/api`).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '@equip-gpu/server';
import type { Session } from './plugins/auth';

export type AuthPolicy = 'none' | 'session' | 'admin:viewer' | 'admin:operator' | 'admin:finance';

export interface RouteSpec<P extends z.ZodTypeAny, Q extends z.ZodTypeAny, B extends z.ZodTypeAny, R extends z.ZodTypeAny> {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  summary: string;
  tags: string[];
  auth: AuthPolicy;
  geo?: boolean;
  idempotent?: boolean;
  cache?: 'no-store' | 'public-60';
  /** Per-IP (or per-session) limit; routes without one get DEFAULT_RATE_LIMIT, except `/healthz` (platform probe). */
  rateLimit?: { max: number; timeWindow: string };
  params?: P;
  query?: Q;
  body?: B;
  response: R;
  status?: number;
  handler: (ctx: { req: FastifyRequest; reply: FastifyReply; params: z.infer<P>; query: z.infer<Q>; body: z.infer<B>; session: Session | null }) => Promise<z.input<R>>;
}

export interface OpenApiEntry { method: string; url: string; summary: string; tags: string[]; auth: AuthPolicy; params?: z.ZodTypeAny; query?: z.ZodTypeAny; body?: z.ZodTypeAny; response: z.ZodTypeAny; status: number; idempotent: boolean }
/** Per-app registry (decorated as `openApiEntries`). */
const registryOf = (app: FastifyInstance): OpenApiEntry[] => (app as unknown as { openApiEntries: OpenApiEntry[] }).openApiEntries;

function parseOr400<T extends z.ZodTypeAny>(schema: T | undefined, value: unknown, where: string): z.infer<T> {
  if (!schema) return undefined as z.infer<T>;
  const r = schema.safeParse(value ?? {});
  if (!r.success) {
    throw new AppError('VALIDATION_FAILED', `Invalid ${where}`, { errors: r.error.issues.slice(0, 20).map((i) => ({ path: [where, ...i.path].join('.'), message: i.message })) });
  }
  return r.data;
}

/** Fallback limit for routes without their own (M-F-08): generous for browsing, bounds DB/RPC load per client. */
export const DEFAULT_RATE_LIMIT = { max: 300, timeWindow: '1 minute' } as const;

export function route<P extends z.ZodTypeAny, Q extends z.ZodTypeAny, B extends z.ZodTypeAny, R extends z.ZodTypeAny>(app: FastifyInstance, spec: RouteSpec<P, Q, B, R>): void {
  registryOf(app).push({ method: spec.method, url: spec.url, summary: spec.summary, tags: spec.tags, auth: spec.auth, ...(spec.params ? { params: spec.params } : {}), ...(spec.query ? { query: spec.query } : {}), ...(spec.body ? { body: spec.body } : {}), response: spec.response, status: spec.status ?? 200, idempotent: spec.idempotent ?? false });
  app.route({
    method: spec.method,
    url: spec.url.replace(/\{(\w+)\}/g, ':$1'),
    ...(spec.url === '/healthz' ? {} : { config: { rateLimit: spec.rateLimit ?? DEFAULT_RATE_LIMIT } }),
    handler: async (req, reply) => {
      const session = await app.requireAuth(req, spec.auth);
      if (spec.method !== 'GET') app.assertCsrf(req, session);
      if (spec.geo) await app.assertGeo(req);
      const params = parseOr400(spec.params, req.params, 'params');
      const query = parseOr400(spec.query, req.query, 'query');
      const body = parseOr400(spec.body, req.body, 'body');
      const exec = async () => {
        const out = await spec.handler({ req, reply, params, query, body, session });
        const checked = spec.response.safeParse(out);
        if (!checked.success) {
          req.log.error({ issues: checked.error.issues.slice(0, 5), url: spec.url }, 'response failed schema validation');
          throw new AppError('INTERNAL');
        }
        return checked.data as unknown;
      };
      const result = spec.idempotent ? await app.withIdempotency(req, session, exec, spec.status ?? 200) : { status: spec.status ?? 200, body: await exec() };
      reply.header('cache-control', spec.cache === 'public-60' ? 'public, max-age=60' : 'no-store');
      // Handlers may set an explicit status (e.g. 503 from readiness); only apply the route default otherwise.
      if (reply.statusCode === 200) reply.status(result.status);
      return result.body;
    },
  });
}

/** OpenAPI 3.1 document generated from the registered Zod schemas. */
export function buildOpenApi(app: FastifyInstance, version: string) {
  const openApiRegistry = registryOf(app);
  const paths: Record<string, Record<string, unknown>> = {};
  const toSchema = (s: z.ZodTypeAny, io: 'input' | 'output') => z.toJSONSchema(s, { io, unrepresentable: 'any', target: 'draft-2020-12' });
  for (const e of openApiRegistry) {
    const parameters: unknown[] = [];
    for (const [where, schema] of [['path', e.params], ['query', e.query]] as const) {
      if (!schema) continue;
      const js = toSchema(schema, 'input') as { properties?: Record<string, unknown>; required?: string[] };
      for (const [name, sch] of Object.entries(js.properties ?? {})) parameters.push({ name, in: where, required: where === 'path' || (js.required ?? []).includes(name), schema: sch });
    }
    if (e.idempotent) parameters.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', format: 'uuid' } });
    paths[e.url] = paths[e.url] ?? {};
    paths[e.url]![e.method.toLowerCase()] = {
      summary: e.summary, tags: e.tags,
      ...(e.auth !== 'none' ? { security: [{ sessionCookie: [] }], 'x-equip-auth': e.auth } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(e.body ? { requestBody: { required: true, content: { 'application/json': { schema: toSchema(e.body, 'input') } } } } : {}),
      responses: {
        [String(e.status)]: { description: 'Success', content: { 'application/json': { schema: toSchema(e.response, 'output') } } },
        default: { description: 'RFC 9457 problem details', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } } },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: 'EQUIP API', version, description: 'Phase 2 backend API (simulated integrations; not production). Amounts are base-unit decimal strings.' },
    servers: [{ url: '/' }],
    components: { securitySchemes: { sessionCookie: { type: 'apiKey', in: 'cookie', name: '__Host-equip_session' } }, schemas: { Problem: { type: 'object' } } },
    paths,
  };
}
