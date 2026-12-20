export class WorkflowError extends Error {
  constructor(code, message, { details, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'WorkflowError';
    this.code = code;
    this.details = details;
  }
}

export class SendError extends Error {
  /**
   * @param {string} code 稳定的错误分类
   * @param {string} message 给人看的说明
   * @param {{ambiguous?: boolean, retryable?: boolean, details?: unknown}} options
   *   ambiguous=true 表示无法确定 QQ 是否已接受消息，绝不能自动重发。
   */
  constructor(code, message, { ambiguous = false, retryable = false, details } = {}) {
    super(message);
    this.name = 'SendError';
    this.code = code;
    this.ambiguous = ambiguous;
    this.retryable = ambiguous ? false : retryable;
    this.details = details;
  }
}

export const ERROR_HINTS = {
  RATE_LIMITED: '主动消息触发频控，请等待冷却后仅重试失败项。',
  PERMISSION_DENIED: '目标群未允许机器人主动发言，或机器人缺少相应权限。请群主授权后重新发起。',
  PROACTIVE_NOT_ALLOWED: '本地配置标记该群未授权主动发言，已拦截，未调用发送接口。',
  MESSAGE_TOO_LONG: '文案超出该群长度上限，请缩短文案后重新确认。',
  QQ_API_ERROR: 'QQ 接口明确拒绝了本次消息，请查看错误详情。',
  NETWORK_UNCERTAIN: '网络异常导致送达结果未知。请先到目标群核实；为避免重复，系统不会自动重发。',
  TIMEOUT_UNCERTAIN: '等待 QQ 响应超时，送达结果未知。请先到目标群核实；系统不会自动重发。',
  PROCESS_INTERRUPTED: '发送过程中进程中断，无法确认对方是否收到。请先人工核实；系统不会自动重发。',
  ADAPTER_UNAVAILABLE: '当前发送适配器不可用，消息未发送。',
  MOCK_FAILURE: '模拟适配器注入了失败。',
};
