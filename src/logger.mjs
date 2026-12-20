import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * 轻量 JSONL 运行日志：只记录标识、状态和错误分类，不记录文案正文、令牌或凭据。
 */
export function createLogger(file, { mirrorConsole = false } = {}) {
  let ensured = false;
  const write = (level, event, fields = {}) => {
    const record = { at: new Date().toISOString(), level, event, ...fields };
    try {
      if (file) {
        if (!ensured) {
          mkdirSync(dirname(file), { recursive: true });
          ensured = true;
        }
        try {
          if (statSync(file).size > 5 * 1024 * 1024) renameSync(file, `${file}.1`);
        } catch { /* 文件尚不存在 */ }
        appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
      }
    } catch { /* 日志失败不能阻塞审批或发送，控制台仍有输出 */ }
    if (mirrorConsole) {
      const line = `[counselor-workflow] ${level} ${event} ${JSON.stringify(fields)}`;
      if (level === 'error' || level === 'warn') console.error(line);
      else console.log(line);
    }
  };
  return {
    file,
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}
