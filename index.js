import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockAdapter } from './src/adapter-mock.mjs';
import { QqBotAdapter, loadOfficialQqSdk } from './src/adapter-qq.mjs';
import { registerNotifyTools } from './src/dsh-tools.mjs';
import { createLogger } from './src/logger.mjs';
import { DshLlmModel } from './src/model-dsh.mjs';
import { describeQqCredentials, readQqCounselorOpenIds, readQqCredentials } from './src/qq-credentials.mjs';
import { formatPrivateApproval } from './src/qq-approval.mjs';
import { startReviewServer } from './src/review-server.mjs';
import { RouteBindingManager } from './src/route-binding.mjs';
import { loadRoutes } from './src/routes.mjs';
import { createQqGroupIngressGuard } from './src/notice-gate.mjs';
import { WorkflowService } from './src/workflow.mjs';
import { sha256 } from './src/util.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));

export const name = 'counselor-notification-workflow';
export const inject = ['tools', 'llm'];

function resolveFromRoot(base, value) {
  return isAbsolute(value) ? value : resolve(base, value);
}

/**
 * DSH Host 插件：只注册“准备/查询/修订/取消/取新链接/看路由”工具。
 * 不存在模型可调用的确认、发送或重试工具；这些动作只能来自本地确认卡片的导员操作。
 */
export async function apply(ctx, config = {}) {
  const dataDir = resolveFromRoot(ROOT, config.dataDir ?? process.env.COUNSELOR_DATA_DIR ?? 'data');
  const localRoutesFile = resolveFromRoot(ROOT, join('config', 'routes.local.json'));
  const defaultRoutes = existsSync(localRoutesFile) ? 'config/routes.local.json' : 'config/routes.json';
  const routesFile = resolveFromRoot(ROOT, config.routesFile ?? process.env.COUNSELOR_ROUTES_FILE ?? defaultRoutes);
  const routes = loadRoutes(routesFile);
  const operator = config.operator ?? process.env.COUNSELOR_OPERATOR ?? routes.operatorDefault ?? '导员';
  const port = Number(config.reviewPort ?? process.env.COUNSELOR_REVIEW_PORT ?? 43110);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('counselor-workflow: reviewPort 无效');
  const dshUrl = String(config.dshUrl ?? process.env.COUNSELOR_DSH_URL ?? 'http://127.0.0.1:3080');
  const adapterMode = String(config.adapter ?? process.env.COUNSELOR_ADAPTER ?? 'auto').toLowerCase();
  if (!['auto', 'mock', 'qq', 'both'].includes(adapterMode)) throw new Error('counselor-workflow: adapter 只能是 auto/mock/qq/both');
  const logger = createLogger(join(dataDir, 'logs', 'workflow.jsonl'), { mirrorConsole: config.debug === true });
  const llm = ctx.get?.('llm') ?? ctx.llm;
  if (!llm || typeof llm.stream !== 'function') throw new Error('counselor-workflow: DSH ctx.llm 不可用，无法使用模型抽取与文案生成');
  let selection;
  try { selection = ctx.get?.('agentDefaultModel')?.currentSelection?.(); } catch { selection = undefined; }
  const selectedProvider = typeof selection?.provider === 'string' ? selection.provider : undefined;
  const selectedModel = typeof selection?.model === 'string' ? selection.model : undefined;
  const provider = config.model?.provider ?? selectedProvider ?? 'deepseek-account';
  const modelName = config.model?.model ?? selectedModel ?? 'deepseek-flash';
  const model = new DshLlmModel({
    llm, provider, model: modelName, logger,
    timeoutMs: Number(config.model?.timeoutMs ?? 180000),
    maxAttempts: Number(config.model?.maxAttempts ?? 2),
    maxTokens: Number(config.model?.maxTokens ?? 6000),
  });
  const adapter = new MockAdapter({ outboxFile: join(dataDir, 'mock-outbox.jsonl') });
  const adapters = {};
  let qqAdapter = null;
  if (adapterMode !== 'mock') {
    try {
      const sdk = await loadOfficialQqSdk();
      qqAdapter = new QqBotAdapter({ sdk, credentialProvider: () => readQqCredentials(), logger });
      adapters.qq = qqAdapter;
    } catch (error) {
      logger.warn('qq_adapter_unavailable', { code: error.code ?? 'ERROR', message: String(error.message).slice(0, 240) });
      if (adapterMode === 'qq' || adapterMode === 'both') throw new Error(`counselor-workflow: 无法启用真实 QQ 适配器：${error.message}`);
    }
  }
  const service = new WorkflowService({
    dbPath: join(dataDir, 'workflow.sqlite'), routesFile, model, adapter, adapters, operator,
    reviewBaseUrl: `http://127.0.0.1:${port}`, logger,
  });
  const runtime = {
    handle: null, error: null, ready: null,
    getCounselorOpenId: () => config.counselorOpenId ?? process.env.COUNSELOR_OPENID ?? readQqCounselorOpenIds()[0] ?? null,
    getAuthorizedCounselorOpenIds: () => {
      if (config.counselorOpenId) return [String(config.counselorOpenId)];
      if (process.env.COUNSELOR_OPENID) return [String(process.env.COUNSELOR_OPENID)];
      return readQqCounselorOpenIds();
    },
    notifyCounselor: async (taskId) => {
      if (!qqAdapter) throw new Error('真实 QQ 适配器未加载，无法发送私聊确认消息');
      const openid = runtime.getCounselorOpenId();
      if (!openid) throw new Error('未找到已授权导员的私聊 OpenID；请确认官方 QQ 机器人已完成绑定且私聊白名单包含导员');
      const task = service.getTask(taskId);
      if (task.status !== 'pending_confirmation') throw new Error(`任务当前为 ${task.status}，不发送待确认私聊`);
      const sent = await qqAdapter.sendPrivateText(openid, formatPrivateApproval(task));
      service.recordApprovalPrompt(taskId, { openidHash: sha256(openid), msgId: sent.msgId });
      logger.info('approval_prompt_sent', { taskId, msgId: sent.msgId, channel: 'qq-c2c', openidHash: sha256(openid).slice(0, 16) });
      return sent;
    },
  };
  const routeBinding = new RouteBindingManager({
    routesFile: localRoutesFile,
    logger,
    authorizedSenderIds: () => runtime.getAuthorizedCounselorOpenIds(),
    onRoutesCommitted: (file) => { service.routesFile = file; },
  });
  runtime.routeBinding = routeBinding;
  const ingress = createQqGroupIngressGuard({ service, runtime, logger, bindingManager: routeBinding });
  runtime.ingress = ingress;
  try {
    if (typeof ctx.on !== 'function') throw new Error('counselor-workflow: DSH ctx.on 不可用，无法注册 QQ 群确定性入口守卫');
    // 在白名单源群里，普通群消息不再交给群聊 Agent/LLM：先由确定性入口决定是否进入工作流；
    // 所有 QQ 群回合都返回空 enter，不产生可被官方插件发回群里的话术。
    // 必须 prepend 成为最外层：其他内建 pre-step 监听器（time-context/tool-todo/action-cards 等）
    // 也使用 prepend，插件重载后仅注册一次仍可能被排到它们内层，从而把空消息追加成非空步骤。
    // 因此在每次实际有输入进入 Agent inbox、以及 Agent 即将 running 时，把同一个守卫重新移到队首。
    // 这只调整本项目自己的钩子顺序，不删除或覆盖其他插件；真正执行时仍由最外层空 enter 直接结束。
    let disposeInboundGuard = null;
    const armInboundGuard = () => {
      if (typeof disposeInboundGuard === 'function') disposeInboundGuard();
      disposeInboundGuard = ctx.on('agent/pre-step', ingress.handle, { global: true, prepend: true });
    };
    armInboundGuard();
    ctx.on('agent/inbox/inserted', () => { armInboundGuard(); }, { global: true });
    ctx.on('agent/status', (payload) => { if (payload?.status === 'running') armInboundGuard(); }, { global: true });
    registerNotifyTools(ctx, { service, runtime });
  } catch (error) {
    service.close();
    throw error;
  }
  if (config.startReviewServer !== false) {
    runtime.ready = startReviewServer({ workflow: service, port, host: '127.0.0.1', logger, dshUrl, instanceId: process.env.COUNSELOR_REVIEW_INSTANCE || null, bindingManager: routeBinding })
      .then((handle) => {
        runtime.handle = handle;
        logger.info('review_server_started', { url: handle.url, adapters: [...service.adapters.keys()] });
        if (typeof ctx.logger?.info === 'function') ctx.logger.info(`辅导员通知分发确认台已启动：${handle.url}`);
        return handle;
      })
      .catch((error) => {
        runtime.error = error;
        logger.error('review_server_start_failed', { code: error.code ?? 'ERROR', message: String(error.message).slice(0, 200) });
        if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(`确认台端口 ${port} 未启动（${error.code ?? error.message}）；请运行 npm run review，或释放端口后重载插件。智能体工具仍可使用。`);
        return null;
      });
    await runtime.ready;
  } else {
    logger.info('review_server_disabled_by_config', { port });
  }
  ctx.effect(() => () => {
    const handle = runtime.handle;
    runtime.handle = null;
    if (handle) {
      return handle.close().finally(() => { qqAdapter?.close(); service.close(); logger.info('plugin_disposed', {}); });
    }
    qqAdapter?.close();
    service.close();
    logger.info('plugin_disposed', {});
    return undefined;
  });
  logger.info('plugin_ready', {
    provider, model: modelName, dataDir, routesFile, port, adapters: [...service.adapters.keys()],
    qqConfigured: describeQqCredentials().configured,
    counselorPrivateTargetConfigured: Boolean(runtime.getCounselorOpenId()),
    reviewServer: Boolean(runtime.handle), requestedPort: port,
    qqGroupIngress: 'deterministic-empty-turn',
  });
}
