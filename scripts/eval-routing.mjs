import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRoutes } from '../src/routes.mjs';
import { evaluateRouting } from '../src/routing-eval.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const routes = loadRoutes(join(ROOT, 'config', 'routes.mock.json'));
const data = JSON.parse(readFileSync(join(ROOT, 'config', 'routing-cases.json'), 'utf8'));
const result = evaluateRouting(data.cases, routes);
for (const row of result.rows) {
  console.log(`${row.exactMatch ? 'PASS' : 'FAIL'} ${row.id}  期望=[${row.expected.join(', ')}]  实际=[${row.predicted.join(', ')}]`);
}
console.log(`\n确定性路由准确率（精确集合匹配）：${result.correct}/${result.total} = ${(result.accuracy * 100).toFixed(1)}%`);
console.log('口径：20 条人工构造样例 + 预先给定的抽取字段；未评估实时模型抽取，不外推到真实通知。');
if (result.correct !== result.total) process.exitCode = 1;
