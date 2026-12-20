import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function unquoteYamlScalar(raw) {
  const value = String(raw ?? '').trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value); } catch { return value.slice(1, -1); }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  return value.replace(/\s+#.*$/, '').trim();
}

/**
 * 只读取得官方插件绑定后保存到当前 profile 的 bot 凭据，用于向官方 API 发送。
 * 不写 profile、不写日志、不返回给模型；项目自身不落盘任何 AppSecret。
 * 环境变量优先（便于独立测试），否则读取官方插件的 im-qqbot 配置项。
 */
export function readQqCredentials({ env = process.env, profileDir, patchFile } = {}) {
  const envId = env.QQBOT_APPID ?? env.QQBOT_APP_ID;
  const envSecret = env.QQBOT_SECRET ?? env.QQBOT_APP_SECRET;
  if (envId && envSecret) return { appId: String(envId), appSecret: String(envSecret), source: 'env' };
  const home = env.DSH_HOME || join(homedir(), '.dsh');
  const profile = profileDir || env.DSH_PROFILE_DIR || join(home, 'profiles', env.DSH_PROFILE || 'desktop');
  const file = patchFile || join(profile, 'cordis.patch.yml');
  let lines;
  try { lines = readFileSync(file, 'utf8').split(/\r?\n/); } catch { return null; }
  let inBlock = false;
  let appId = '';
  let appSecret = '';
  for (const line of lines) {
    if (/^-\s+id:\s*['"]?im-qqbot['"]?\s*$/.test(line)) { inBlock = true; continue; }
    if (inBlock && /^-\s+id:/.test(line)) break;
    if (!inBlock) continue;
    const m = /^\s+(appId|appSecret):\s*(.*?)\s*$/.exec(line);
    if (m) {
      if (m[1] === 'appId') appId = unquoteYamlScalar(m[2]);
      if (m[1] === 'appSecret') appSecret = unquoteYamlScalar(m[2]);
    }
  }
  if (appId && appSecret) return { appId, appSecret, source: 'official-dsh-qqbot-profile' };
  return null;
}

/** 供运维/测试检查是否已绑定，不返回密钥内容。 */
export function describeQqCredentials(options = {}) {
  try {
    const creds = readQqCredentials(options);
    if (!creds) return { configured: false };
    return { configured: true, source: creds.source, appIdMasked: `${creds.appId.slice(0, 2)}…${creds.appId.slice(-2)}` };
  } catch {
    return { configured: false };
  }
}

/** 读取官方插件当前允许私聊的 OpenID；绑定扫码用户的 OpenID 会由官方插件写入这里。 */
export function readQqCounselorOpenIds({ env = process.env, profileDir, patchFile } = {}) {
  const home = env.DSH_HOME || join(homedir(), '.dsh');
  const profile = profileDir || env.DSH_PROFILE_DIR || join(home, 'profiles', env.DSH_PROFILE || 'desktop');
  const file = patchFile || join(profile, 'cordis.patch.yml');
  let lines;
  try { lines = readFileSync(file, 'utf8').split(/\r?\n/); } catch { return []; }
  let inBlock = false;
  let inAllow = false;
  let allowIndent = 0;
  const ids = [];
  for (const line of lines) {
    if (/^-\s+id:\s*['"]?im-qqbot['"]?\s*$/.test(line)) { inBlock = true; continue; }
    if (inBlock && /^-\s+id:/.test(line)) break;
    if (!inBlock) continue;
    if (!inAllow) {
      if (/^\s+c2cAllow:\s*$/.test(line)) { inAllow = true; allowIndent = line.match(/^\s*/)[0].length; }
      continue;
    }
    const indent = line.match(/^\s*/)[0].length;
    if (!line.trim()) continue;
    if (indent <= allowIndent) { inAllow = false; continue; }
    const m = /^\s*-\s*['"]?([A-Za-z0-9_-]{8,})['"]?\s*$/.exec(line);
    if (m) ids.push(m[1]);
  }
  return [...new Set(ids)];
}
