import { describe, expect, it } from 'vitest';
import { parseChannels, stringifyChannels } from '../string-array-codec.js';

describe('string-array codec', () => {
  it('容错解析数组与单层 JSON 字符串', () => {
    expect(parseChannels(['a', 1, 'b'])).toEqual(['a', 'b']);
    expect(parseChannels('["a","b"]')).toEqual(['a', 'b']);
    expect(parseChannels('[broken')).toEqual([]);
    expect(parseChannels(null)).toEqual([]);
  });

  it('写入端始终归一为单层 JSON', () => {
    expect(stringifyChannels(['a', 'b'])).toBe('["a","b"]');
    expect(stringifyChannels('["a","b"]')).toBe('["a","b"]');
  });
});
