export const countChars = (text) => Array.from(String(text)).length;

export function sourceFooter(extraction) {
  const issuer = extraction.issuer && extraction.issuer !== '未注明' ? extraction.issuer : '原通知';
  return `来源：${issuer}《${extraction.title}》`;
}

/** 给模型文案追加确定性来源行；已带同一来源行的导员文案不重复追加。 */
export function decorateCopy(rawText, extraction) {
  const text = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
  const footer = sourceFooter(extraction);
  if (text.endsWith(footer)) return text;
  return `${text}\n\n${footer}`;
}

export function normalizedCopy(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}
