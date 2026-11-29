/** 进程级通用 FileIo holder：按 env 数据根缓存，支持显式 pin/reset。 */
import { createFileIo, type FileIo } from './file-io';
import { studioPath } from './config/studio-dir';

const iosByRoot = new Map<string, FileIo>();
let pinned: FileIo | undefined;

function resolveDefaultRoot(): string {
  return process.env.STUDIO_DATA_DIR ?? studioPath('data');
}

export function getDefaultFileIo(): FileIo {
  if (pinned) return pinned;
  const root = resolveDefaultRoot();
  let io = iosByRoot.get(root);
  if (!io) {
    io = createFileIo(root);
    iosByRoot.set(root, io);
  }
  return io;
}

export function setDefaultFileIo(io: FileIo): void {
  pinned = io;
}

export function resetDefaultFileIoForTesting(): void {
  pinned = undefined;
  iosByRoot.clear();
}
