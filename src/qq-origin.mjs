import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 官方 dsh-qqbot 给每个 QQ 私聊/群建立一个独立 DSH Agent 会话，并把
 * qqbot:<appId>:group:<group_openid> → sessionId 的映射持久化在
 * ~/.dsh-qqbot/model-prefs.json。这里只读反查当前工具的 exec.agent.id，
 * 让 notify_prepare 自动把真实来源群写入台账，避免模型猜/漏传来源标识。
 */
export function resolveQqSessionOrigin({ agentId, prefsFile } = {}) {
  if (typeof agentId !== 'string' || !agentId) return null;
  const file = prefsFile || join(homedir(), '.dsh-qqbot', 'model-prefs.json');
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const entries = data?.sessionIds && typeof data.sessionIds === 'object' ? Object.entries(data.sessionIds) : [];
    for (const [key, sessionId] of entries) {
      if (sessionId !== agentId) continue;
      const m = /^qqbot:[^:]+:(group|c2c):([A-Za-z0-9_-]+)$/.exec(key);
      if (m) return { scope: m[1], channelId: m[2], sessionId: agentId, prefsSource: 'official-dsh-qqbot-model-prefs' };
    }
  } catch { /* 尚未收到过 QQ 消息或官方插件版本改变：回退为手动入口 */ }
  return null;
}

export function resolveQqGroupOrigin(options = {}) {
  const origin = resolveQqSessionOrigin(options);
  return origin?.scope === 'group' ? origin : null;
}
