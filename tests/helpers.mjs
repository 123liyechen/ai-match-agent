import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockAdapter } from '../src/adapter-mock.mjs';
import { createLogger } from '../src/logger.mjs';
import { ReplayModel } from '../src/model-replay.mjs';
import { loadRoutes } from '../src/routes.mjs';
import { WorkflowService } from '../src/workflow.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 离线测试固定用模拟路由模板；config/routes.json 是本机激活的真实临时群路由。
export const ROUTES_FILE = join(ROOT, 'config', 'routes.mock.json');
export const FIXTURE_FILE = join(ROOT, 'config', 'demo.fixture.json');
export const NOTICE_FILE = join(ROOT, 'samples', 'notice-refresh.txt');
export const AMBIGUOUS_FILE = join(ROOT, 'samples', 'notice-ambiguous.txt');
export const CHATTER_FILE = join(ROOT, 'samples', 'chatter.txt');

export const readText = (file) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();

export function makeTempDir(prefix = 'case-') {
  const dataRoot = join(ROOT, 'data');
  mkdirSync(dataRoot, { recursive: true });
  return mkdtempSync(join(dataRoot, prefix));
}

export function removeTempDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export function makeService(options = {}) {
  const dir = options.dir ?? join(ROOT, 'data', 'unit-default');
  const routes = options.routes ?? loadRoutes(options.routesFile ?? ROUTES_FILE);
  const model = options.model ?? ReplayModel.fromFile(FIXTURE_FILE);
  const adapter = options.adapter ?? new MockAdapter({ outboxFile: join(dir, 'mock-outbox.jsonl') });
  const logger = createLogger(join(dir, 'logs', 'workflow.jsonl'));
  const workflow = new WorkflowService({
    dbPath: join(dir, 'workflow.sqlite'),
    routes,
    model,
    adapter,
    operator: '测试导员',
    reviewBaseUrl: options.reviewBaseUrl ?? 'http://127.0.0.1:43110',
    logger,
  });
  return { dir, workflow, model, adapter, logger };
}

export function rawRoutes() {
  return JSON.parse(readFileSync(ROUTES_FILE, 'utf8'));
}

export async function prepareDemo(workflow, overrides = {}) {
  return workflow.prepare({
    rawText: readText(NOTICE_FILE),
    sourceGroupId: overrides.sourceGroupId ?? 'mock:source-upper-office',
    sourceGroupName: overrides.sourceGroupName ?? '上级学工通知群（模拟源群）',
    sourceMsgId: overrides.sourceMsgId ?? 'mock-source-msg-0001',
    ...overrides,
  });
}
