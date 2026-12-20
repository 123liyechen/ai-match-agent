import { routeNotice } from './routes.mjs';

/**
 * 只评确定性本地路由：输入是预先标注的抽取字段，不是实时模型输出。
 * 空期望表示该通知不应自动命中任何本地目标群（交人工处理）。
 */
export function evaluateRouting(cases, routes) {
  const rows = cases.map((item) => {
    const predicted = routeNotice(item.extraction, item.text, routes).filter((c) => c.suggested).map((c) => c.groupId);
    const expected = [...item.expected].sort();
    const actual = [...predicted].sort();
    return {
      id: item.id,
      expected,
      predicted: actual,
      exactMatch: JSON.stringify(expected) === JSON.stringify(actual),
    };
  });
  const correct = rows.filter((r) => r.exactMatch).length;
  return { total: rows.length, correct, accuracy: rows.length ? correct / rows.length : 0, rows };
}
