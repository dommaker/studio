/**
 * trend-data — 趋势数据层（~/.studio/data/trends/ 目录写入）。
 *
 * 从 knowledge-service.ts 抽出（工单 29，纯搬运不改逻辑）。
 * 生产消费方是 producers/conversation-extractor。
 */

import * as fs from 'fs';
import * as path from 'path';
import { studioPath } from '@dommaker/studio-shared/studio-dir';

const DATA_TRENDS_DIR = studioPath('data', 'trends');

/**
 * 写入趋势数据到 data/trends/ 目录。
 * 生产消费方是 producers/conversation-extractor。
 */
export function writeTrendData(filename: string, content: string): void {
  fs.mkdirSync(DATA_TRENDS_DIR, { recursive: true });
  const filePath = path.join(DATA_TRENDS_DIR, filename);
  if (fs.existsSync(filePath)) {
    const existing = fs.readFileSync(filePath, 'utf-8');
    fs.writeFileSync(filePath, existing + '\n\n---\n\n' + content, 'utf-8');
  } else {
    fs.writeFileSync(filePath, content, 'utf-8');
  }
}
