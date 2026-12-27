import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockAdapter } from '../src/adapter-mock.mjs';
import { createLogger } from '../src/logger.mjs';
import { loadRoutes } from '../src/routes.mjs';
import { startReviewServer } from '../src/review-server.mjs';
import { WorkflowService } from '../src/workflow.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
function argValue(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}
const port = Number(argValue('--port') ?? process.env.COUNSELOR_REVIEW_PORT ?? 43110);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('端口无效；用法：npm run review -- --port 43110');
  process.exit(2);
}
const dataDir = resolve(argValue('--data-dir') ?? process.env.COUNSELOR_DATA_DIR ?? join(ROOT, 'data'));
const routesFile = resolve(argValue('--routes') ?? process.env.COUNSELOR_ROUTES_FILE ?? join(ROOT, 'config', 'routes.json'));
const routes = loadRoutes(routesFile);
const dshUrl = process.env.COUNSELOR_DSH_URL || 'http://127.0.0.1:3080';
const logger = createLogger(join(dataDir, 'logs', 'workflow.jsonl'), { mirrorConsole: true });
const adapter = new MockAdapter({ outboxFile: join(dataDir, 'mock-outbox.jsonl') });
const reviewBaseUrl = `http://127.0.0.1:${port}`;
const workflow = new WorkflowService({
  dbPath: join(dataDir, 'workflow.sqlite'),
  routes,
  adapter,
  operator: process.env.COUNSELOR_OPERATOR || routes.operatorDefault || '导员',
  reviewBaseUrl,
  logger,
});
try {
  const running = await startReviewServer({ workflow, port, dshUrl });
  console.log(`辅导员通知分发 · 本地确认台已启动：${running.url}`);
  console.log(`适配器：${adapter.kind}（模拟，不连接 QQ） 数据：${dataDir}`);
  const stop = async () => {
    await running.close();
    workflow.close();
    process.exit(0);
  };
  process.on('SIGINT', () => { void stop(); });
  process.on('SIGTERM', () => { void stop(); });
} catch (error) {
  console.error(`确认台启动失败：${error.message}`);
  workflow.close();
  process.exit(1);
}
