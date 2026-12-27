import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SendError } from './errors.mjs';

const QQ_TARGET_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function isApiErrorLike(error) {
  return Boolean(error) && error.name === 'ApiError' && typeof error.httpStatus === 'number';
}

function apiDetails(error, extra = {}) {
  return {
    stage: extra.stage ?? 'send',
    httpStatus: error.httpStatus,
    bizCode: error.bizCode ?? null,
    path: typeof error.path === 'string' ? error.path : null,
    ...extra,
  };
}

/**
 * 仅从当前 DSH profile 已安装的官方 @tencent-connect/qqbot-nodejs 加载 SDK。
 * 本项目不复制 SDK/协议代码；缺少官方包时明确不可用，绝不退回第三方 QQ 协议。
 */
export async function loadOfficialQqSdk({ env = process.env } = {}) {
  const home = env.DSH_HOME || join(homedir(), '.dsh');
  const profileDir = env.DSH_PROFILE_DIR || join(home, 'profiles', env.DSH_PROFILE || 'desktop');
  const entry = join(profileDir, 'node_modules', '@tencent-connect', 'qqbot-nodejs', 'dist', 'index.js');
  try {
    const sdk = await import(pathToFileURL(entry).href);
    if (typeof sdk.QQBot !== 'function') throw new Error('官方 SDK 未导出 QQBot');
    return sdk;
  } catch (error) {
    throw new SendError('QQ_SDK_UNAVAILABLE', `无法加载官方 @tencent-connect/qqbot-nodejs：${errorMessage(error)}`, {
      retryable: false, details: { sdkPackage: '@tencent-connect/qqbot-nodejs' },
    });
  }
}

function classifyTokenFailure(error) {
  if (isApiErrorLike(error)) {
    const status = error.httpStatus;
    const retryable = status === 0 || status === 408 || status === 429 || status >= 500;
    return new SendError(
      status === 401 || status === 403 ? 'QQ_AUTH_FAILED' : 'QQ_TOKEN_UNAVAILABLE',
      `获取 QQ access token 失败（HTTP ${status}${error.bizCode ? ` / code ${error.bizCode}` : ''}）。消息尚未发送。`,
      { retryable, details: apiDetails(error, { stage: 'token', ambiguous: false, businessMessage: error.bizMessage ?? null }) },
    );
  }
  return new SendError('QQ_TOKEN_UNAVAILABLE', `获取 QQ access token 时网络或 SDK 异常，消息尚未发送：${errorMessage(error)}`, {
    retryable: true, details: { stage: 'token', ambiguous: false },
  });
}

function classifySendFailure(error) {
  if (!isApiErrorLike(error)) {
    // 已经进入发送调用但拿到非结构化异常，可能发生在网络读写/响应解析之后，保守视为未知。
    return new SendError('QQ_SDK_UNCERTAIN', `QQ 官方 SDK 发送阶段异常，送达结果未知：${errorMessage(error)}`, {
      ambiguous: true, details: { stage: 'send', ambiguous: true, name: error?.name ?? typeof error },
    });
  }
  const status = error.httpStatus;
  const raw = `${error.bizMessage ?? ''} ${error.message ?? ''}`;
  const details = apiDetails(error, { ambiguous: status === 0, businessMessage: error.bizMessage ?? null });
  if (status === 0) {
    return new SendError('NETWORK_UNCERTAIN', 'QQ 官方接口网络异常或等待响应超时，无法确认消息是否已送达。', { ambiguous: true, details });
  }
  if (status === 429) {
    return new SendError('RATE_LIMITED', `QQ 官方接口触发频控（HTTP 429${error.bizCode ? ` / code ${error.bizCode}` : ''}）。请冷却后仅重试失败项。`, { retryable: true, details });
  }
  if (status === 401) {
    return new SendError('QQ_AUTH_FAILED', 'QQ 官方接口认为机器人凭据无效（HTTP 401），消息未发送。请检查机器人绑定状态。', { retryable: false, details });
  }
  if (status === 403) {
    return new SendError('PERMISSION_DENIED', `QQ 官方接口拒绝发送（HTTP 403${error.bizCode ? ` / code ${error.bizCode}` : ''}）。请确认目标群群主已允许机器人主动发言。`, { retryable: false, details });
  }
  if (status === 413 || (status === 400 && /too long|too large|length|过长|长度|超出|字数/i.test(raw))) {
    return new SendError('MESSAGE_TOO_LONG', 'QQ 官方接口拒绝：消息内容超出平台长度限制。请缩短文案并重新确认。', { retryable: false, details });
  }
  return new SendError('QQ_API_ERROR', `QQ 官方接口明确返回错误（HTTP ${status}${error.bizCode ? ` / code ${error.bizCode}` : ''}）：${error.bizMessage || error.message}`, {
    retryable: status === 408 || status >= 500,
    details,
  });
}

function providerTime(timestamp, fallback) {
  if (timestamp !== undefined && timestamp !== null && timestamp !== '') {
    let date;
    if (typeof timestamp === 'number' || /^\d+$/.test(String(timestamp))) {
      let n = Number(timestamp);
      if (Number.isFinite(n)) {
        if (n < 1e12) n *= 1000; // QQ 的秒级时间戳转为毫秒
        date = new Date(n);
      }
    } else {
      date = new Date(String(timestamp));
    }
    if (date && !Number.isNaN(date.getTime())) return date.toISOString();
  }
  return fallback;
}

/**
 * 真实 QQ 目标群发送适配器（仅主动群消息）。
 *
 * - 复用机器人在本机已安装的官方 Tencent SDK；仅调用 REST 发送，不另开 WebSocket 网关。
 * - 每次尝试只发起一次发送请求；网络断开/超时/非结构化异常返回 ambiguous，由工作流标 unknown，
 *   不会自动重发，避免消息可能已到达时造成重复。
 * - 不读取/输出群成员资料；text 原样发送为官方群文本消息。
 */
export class QqBotAdapter {
  kind = 'qq';

  constructor({ sdk, credentialProvider, logger = null, timeoutMs = 120000, now = () => new Date() } = {}) {
    if (!sdk?.QQBot) throw new Error('QqBotAdapter 需要官方 SDK 的 QQBot 类');
    if (typeof credentialProvider !== 'function') throw new Error('QqBotAdapter 需要只读 credentialProvider');
    this.sdk = sdk;
    this.credentialProvider = credentialProvider;
    this.logger = logger;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this._bot = null;
    this._credentialKey = null;
    this._sdkTimeoutApplied = false;
  }

  /**
   * 只读判断当前是否有可用的绑定凭据，供健康检查/首页模式展示，不发起网络请求。
   * SDK 已安装但尚未扫码时 adapter 仍保留给后续发送；界面不能把它声称为真实 QQ 模式。
   */
  isAvailable() {
    try {
      const creds = this.credentialProvider();
      if (creds && typeof creds.then === 'function') return false;
      return Boolean(creds && typeof creds.appId === 'string' && creds.appId && typeof creds.appSecret === 'string' && creds.appSecret);
    } catch {
      return false;
    }
  }

  async _ensureBot() {
    let creds;
    try {
      creds = await this.credentialProvider();
    } catch (error) {
      throw new SendError('QQ_NOT_CONFIGURED', `读取官方 QQ 机器人凭据失败：${errorMessage(error)}`, { retryable: false });
    }
    if (!creds || typeof creds.appId !== 'string' || !creds.appId || typeof creds.appSecret !== 'string' || !creds.appSecret) {
      throw new SendError('QQ_NOT_CONFIGURED', '未找到已绑定的 QQ 机器人凭据。请先在 DSH 的“QQ 机器人”页面完成绑定，或通过本机环境提供 QQBOT_APPID/QQBOT_SECRET；不要把密钥贴到聊天里。', { retryable: false });
    }
    const key = `${creds.appId}\u0000${creds.appSecret}`;
    if (this._bot && key === this._credentialKey) return this._bot;
    if (this._bot) { try { this._bot.stop?.(); } catch { /* 旧连接清理失败不阻断重绑 */ } }
    this._bot = new this.sdk.QQBot({
      appId: creds.appId,
      appSecret: creds.appSecret,
      transport: 'websocket',
      // 仅用于该 REST 客户端自己的 token/HTTP 超时；不调用 start()，不建立第二个网关。
    });
    this._credentialKey = key;
    return this._bot;
  }

  async send({ group, text }) {
    if (!group || !QQ_TARGET_PATTERN.test(String(group.channelId ?? '')) || String(group.channelId).startsWith('mock:')) {
      throw new SendError('INVALID_QQ_TARGET', '目标渠道不是有效的 QQ group_openid；真实发送只接受已收到的官方群 openid，不接受群号或 mock 占位符。', { retryable: false });
    }
    if (typeof text !== 'string' || !text.trim()) {
      throw new SendError('INVALID_QQ_TEXT', '待发送文本为空。', { retryable: false });
    }
    const bot = await this._ensureBot();
    // 先确认 token 可用：此阶段失败一定还没有发消息，可与“已进入发送但结果未知”区分。
    try {
      await bot.api.getToken();
    } catch (error) {
      throw classifyTokenFailure(error);
    }
    let response;
    try {
      response = await bot.send({
        target: { scope: 'group', targetId: group.channelId },
        msgType: 0,
        content: text,
      });
    } catch (error) {
      throw classifySendFailure(error);
    }
    if (!response || typeof response.id !== 'string' || !response.id.trim()) {
      throw new SendError('INVALID_QQ_RESPONSE', 'QQ 官方接口返回了响应但缺少有效消息 id，无法确认送达。', {
        ambiguous: true, details: { stage: 'send', responseKeys: response && typeof response === 'object' ? Object.keys(response).slice(0, 20) : [] },
      });
    }
    return {
      ok: true,
      msgId: response.id.trim(),
      providerAt: providerTime(response.timestamp, this.now().toISOString()),
      simulated: false,
    };
  }

  /**
   * 向已获官方插件白名单授权的导员私聊发送纯文本确认卡。
   * 只在客户主动发起确认流程时使用；同样不启动第二个网关，不自动重试。
   */
  async sendPrivateText(targetOpenid, text) {
    if (!QQ_TARGET_PATTERN.test(String(targetOpenid ?? '')) || String(targetOpenid).startsWith('mock:')) {
      throw new SendError('INVALID_COUNSELOR_OPENID', '导员私聊 OpenID 无效，无法发送确认消息。', { retryable: false });
    }
    if (typeof text !== 'string' || !text.trim()) throw new SendError('INVALID_QQ_TEXT', '待发送确认消息为空。', { retryable: false });
    const bot = await this._ensureBot();
    try { await bot.api.getToken(); } catch (error) { throw classifyTokenFailure(error); }
    let response;
    try {
      response = await bot.send({ target: { scope: 'c2c', targetId: targetOpenid }, msgType: 0, content: text });
    } catch (error) { throw classifySendFailure(error); }
    if (!response || typeof response.id !== 'string' || !response.id.trim()) {
      throw new SendError('INVALID_QQ_RESPONSE', 'QQ 官方接口返回了私聊响应但缺少有效消息 id，无法确认确认消息是否送达。', { ambiguous: true, details: { stage: 'private-prompt' } });
    }
    return { ok: true, msgId: response.id.trim(), providerAt: providerTime(response.timestamp, this.now().toISOString()), simulated: false, scope: 'c2c' };
  }

  close() {
    if (this._bot) {
      try { this._bot.stop?.(); } catch { /* 已停止 */ }
      this._bot = null;
      this._credentialKey = null;
    }
  }
}
