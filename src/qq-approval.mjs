import { createHash } from 'node:crypto';

const shorten = (value, max) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/**
 * 6 位纯数字确认码：由任务 id 确定性派生（首位非 0，始终 6 位）。
 * 仅用于在已鉴权的导员 QQ 私聊会话中定位待确认任务，不是口令或安全令牌。
 */
export function approvalCodeForTask(taskId) {
  const digest = createHash('sha256').update(String(taskId), 'utf8').digest();
  return String(100000 + (digest.readUInt32BE(0) % 900000));
}

/**
 * QQ 私聊确认卡（纯文本，手机可直接阅读与回复）。不包含仅电脑可用的 127.0.0.1 链接。
 * 正式审批动作由 DSH 校验“当前 Agent 是已授权导员的 c2c 会话 + 确认码”后执行。
 */
export function formatPrivateApproval(task) {
  const code = approvalCodeForTask(task.id);
  const ex = task.extraction;
  if (task.taskKind === 'counselor-direct') {
    const lines = [
      '【辅导员工作流 · 导员定向群发待本人确认】',
      `确认码：${code}`,
      '',
      '发送来源：导员本人的授权 QQ 私聊',
      '发送方式：原文逐字发送；不经过模型抽取、改写，不追加来源行。',
      '',
    ];
    for (const d of task.deliveries) {
      lines.push(`【目标群】${d.name}（${d.adapter === 'mock' ? '模拟发送' : '真实 QQ 发送'}）`);
      lines.push(`正文字数：${d.chars}/${d.maxChars}`);
      lines.push('', '【将原样发送的正文】', d.text, '');
    }
    lines.push(
      '—————',
      '请由导员本人核对目标群与正文后，在本私聊中回复：',
      `确认发送 ${code}`,
      `取消发送 ${code}`,
      '确认前不会向任何目标群发送。回复其他内容不会触发发送；如需修改目标群或正文，可直接私聊说明，系统会生成新确认卡并让旧版本失效。',
    );
    return lines.join('\n');
  }
  const lines = [
    '【辅导员工作流 · 待导员确认】',
    `确认码：${code}`,
    '',
    `标题：${shorten(ex.title, 120)}`,
    `发文单位：${shorten(ex.issuer, 80)}`,
    `主要截止：${ex.deadline_at ? `${shorten(ex.deadline_text, 100)}（${ex.deadline_at}）` : shorten(ex.deadline_text || '未解析出确定时间', 120)}`,
    `涉及对象：${shorten(ex.audiences.join('、'), 160)}`,
    '',
    `原通知片段：“${shorten(task.source.rawText, 240)}”`,
    '',
  ];
  for (const d of task.deliveries) {
    lines.push(`【目标群】${d.name}（${d.adapter === 'mock' ? '模拟发送' : '真实 QQ 发送'}）`);
    const rules = d.basis.filter((b) => b.type === 'rule').map((b) => `${b.ruleName}〔${b.ruleId}〕`);
    if (rules.length) lines.push(`路由依据：${rules.join('；')}`);
    else lines.push('路由依据：人工指定（本地规则未命中，请重点核对）。');
    lines.push('', '【拟发送文案】', d.text, '');
  }
  if (ex.uncertainties.length) {
    lines.push('【需要留意的信息】');
    for (const item of ex.uncertainties.slice(0, 4)) lines.push(`· ${shorten(item, 180)}`);
    lines.push('');
  }
  lines.push(
    '—————',
    '请由导员本人在本私聊中回复：',
    `确认发送 ${code}`,
    `取消发送 ${code}`,
    '确认前不会向目标群发送。回复其他内容不会触发发送；如需修改文案或目标群，可直接私聊说明。',
  );
  return lines.join('\n');
}
