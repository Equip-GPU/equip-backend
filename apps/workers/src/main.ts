/**
 * Worker entry point: one persistent process hosting all modules (ADR-39). Fails closed on invalid
 * configuration; shuts down gracefully on SIGTERM/SIGINT.
 */
import { ConfigError, configSummary, createLogger, loadConfig, loadRootEnvFile } from '@equip-gpu/server';
import { composeWorker, HANDLERS, periodicTasks } from './compose';
import { WorkerRuntime } from './runtime/worker';

loadRootEnvFile();
let env;
try {
  env = loadConfig('worker');
} catch (e) {
  process.stderr.write(`${e instanceof ConfigError ? e.message : 'Invalid configuration'}\n`);
  process.exit(78);
}
const logger = createLogger({ level: env.LOG_LEVEL, service: 'equip-worker' });
logger.info({ config: configSummary(env) }, 'worker starting');
const deps = await composeWorker(env, logger);
const runtime = new WorkerRuntime(deps, HANDLERS, periodicTasks(env));
let miner: NodeJS.Timeout | null = null;
if (deps.chainBundle.simulated) {
  const sim = deps.chainBundle.simulated;
  logger.warn('CHAIN_MODE=simulated: using the in-process SimulatedChain (local only, no network transactions)');
  miner = setInterval(() => { sim.mine(2).catch(() => undefined); }, 2000);
}
await runtime.start();
logger.info({ workerId: deps.workerId, queues: runtime.queues }, 'worker started');

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'worker shutting down');
  if (miner) clearInterval(miner);
  await runtime.stop();
  await deps.pool.end().catch(() => undefined);
  logger.info('worker stopped');
  process.exit(0);
}
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });
