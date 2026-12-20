import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { SendError } from './errors.mjs';
import { sha256 } from './util.mjs';

/**
 * 模拟发送适配器：不连接 QQ、不访问网络。成功结果只写入本地内存/模拟发件箱，
 * msg_id 统一以 mock-msg- 开头，界面与日志都会标记为模拟。
 *
 * behaviors 可按 group.id 注入：ok / rate_limited / permission_denied /
 * too_long / qq_error / network_error / timeout。
 */
export class MockAdapter {
  kind = 'mock';

  constructor({ behaviors = {}, outboxFile = null, delayMs = 0, now = () => new Date(), onSend = null } = {}) {
    this.behaviors = behaviors;
    this.outboxFile = outboxFile;
    this.delayMs = delayMs;
    this.now = now;
    this.onSend = onSend;
    this.sent = [];
    this.attempts = [];
  }

  async send({ taskId, attempt, group, text, idempotencyKey }) {
    const behavior = this.behaviors[group.id] ?? 'ok';
    this.attempts.push({ taskId, attempt, groupId: group.id, behavior, at: this.now().toISOString() });
    if (this.onSend) await this.onSend({ taskId, attempt, group, behavior });
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (behavior === 'rate_limited') {
      throw new SendError('RATE_LIMITED', '模拟：目标群主动消息触发频控（可稍后仅重试失败项）。', { retryable: true, details: { simulated: true, retryAfterMs: 30000 } });
    }
    if (behavior === 'permission_denied') {
      throw new SendError('PERMISSION_DENIED', '模拟：机器人没有向该群主动发言的权限。', { retryable: false, details: { simulated: true } });
    }
    if (behavior === 'too_long') {
      throw new SendError('MESSAGE_TOO_LONG', '模拟：QQ 返回消息过长。', { retryable: false, details: { simulated: true } });
    }
    if (behavior === 'qq_error') {
      throw new SendError('QQ_API_ERROR', '模拟：QQ 接口明确返回错误（500），消息被拒绝。', { retryable: true, details: { simulated: true, status: 500 } });
    }
    if (behavior === 'network_error') {
      throw new SendError('NETWORK_UNCERTAIN', '模拟：发送请求后网络中断，无法确认 QQ 是否已接收。', { ambiguous: true, details: { simulated: true } });
    }
    if (behavior === 'timeout') {
      throw new SendError('TIMEOUT_UNCERTAIN', '模拟：等待 QQ 响应超时，无法确认是否已送达。', { ambiguous: true, details: { simulated: true } });
    }
    if (behavior !== 'ok') throw new SendError('MOCK_FAILURE', `模拟适配器未知行为：${behavior}`, { details: { simulated: true } });
    const at = this.now().toISOString();
    const msgId = `mock-msg-${sha256(idempotencyKey).slice(0, 20)}`;
    const record = { taskId, attempt, groupId: group.id, groupName: group.name, channelId: group.channelId, msgId, text, at };
    this.sent.push(record);
    if (this.outboxFile) {
      mkdirSync(dirname(this.outboxFile), { recursive: true });
      appendFileSync(this.outboxFile, `${JSON.stringify({ simulated: true, ...record })}\n`, 'utf8');
    }
    return { ok: true, msgId, providerAt: at, simulated: true };
  }
}
