/**
 * JSON 编码字符串数组的容错解析与单层写入归一化。
 * 供 AgentProfile.channels / Channel.members 等既有持久化字段复用。
 */
export function parseChannels(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string');
  }
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function stringifyChannels(raw: unknown): string {
  return JSON.stringify(parseChannels(raw));
}
