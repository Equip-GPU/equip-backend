import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { buildOpenApi, route } from './http';
import type { AppOptions } from './app';
import { registerAdmin } from './modules/admin';
import { registerAuthRoutes } from './modules/auth';
import { registerCatalog } from './modules/catalog';
import { registerGpi } from './modules/gpi';
import { registerHealth } from './modules/health';
import { registerOrders } from './modules/orders';

export async function registerRoutes(app: FastifyInstance, opts: AppOptions): Promise<void> {
  registerHealth(app, opts);
  registerAuthRoutes(app, opts);
  registerCatalog(app, opts);
  registerGpi(app, opts);
  registerOrders(app, opts);
  registerAdmin(app, opts);
  if (opts.ctx.env.APP_ENV !== 'production') {
    route(app, { method: 'GET', url: '/v1/openapi.json', summary: 'OpenAPI 3.1 document (non-production)', tags: ['ops'], auth: 'none', response: z.record(z.string(), z.unknown()), handler: async () => buildOpenApi(app, opts.version ?? '0.1.0') });
  }
}
