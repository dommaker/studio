/**
 * core/store.ts 单测：init 钉定 / get 惰性兜底 / env 变根新实例 / reset 恢复惰性。
 * 隔离：vitest setup 已把 STUDIO_DATA_DIR 钉到本进程临时根；本文件的 env 改动
 * 一律在 afterEach 复原并 resetStoreForTesting()。
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FileStore } from '@dommaker/studio-shared';
import { getDefaultFileIo } from '@dommaker/studio-shared/file-io';
import {
  getAgentStore,
  getChannelConfigStore,
  getChannelMessageStore,
  getEvolutionProposalStore,
  getRequirementStore,
  getStore,
  getWorkUnitEventLogReader,
  getWorkUnitStore,
  initStore,
  resetStoreForTesting,
} from '../store.js';
import { RequirementStore } from '../../modules/requirements/persistence.js';
import { EvolutionProposalStore } from '../../modules/evolution/persistence.js';
import { AgentStore } from '../../modules/agents/persistence.js';
import { ChannelConfigStore, ChannelMessageStore } from '../../modules/channels/persistence.js';
import { WorkUnitStore } from '../../modules/workunit/persistence.js';
import { FileWorkUnitEventLogReader } from '../../modules/workunit/persistence/event-log-reader.js';

const origDataDir = process.env.STUDIO_DATA_DIR;

afterEach(() => {
  resetStoreForTesting();
  if (origDataDir === undefined) delete process.env.STUDIO_DATA_DIR;
  else process.env.STUDIO_DATA_DIR = origDataDir;
});

describe('core/store', () => {
  it('getStore 未 init 时惰性兜底：返回 FileStore 且数据根 = env 解析根', () => {
    const store = getStore();
    expect(store).toBeInstanceOf(FileStore);
    expect(store.getDataDir()).toBe(process.env.STUDIO_DATA_DIR);
  });

  it('getStore 惰性面按根缓存：同根同实例，env 变根 → 新实例', () => {
    const a = getStore();
    expect(getStore()).toBe(a);

    const tmpHome = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'store-test-'));
    const newRoot = path.join(tmpHome, 'data');
    process.env.STUDIO_DATA_DIR = newRoot;
    const b = getStore();
    expect(b).not.toBe(a);
    expect(b.getDataDir()).toBe(newRoot);
  });

  it('initStore(root) 钉定后 getStore 与通用 IO 恒返回钉定实例，env 变化不影响', () => {
    const tmpHome = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'store-test-'));
    const root = path.join(tmpHome, 'data');
    const pinned = initStore(root);
    expect(pinned.getDataDir()).toBe(root);
    expect(getStore()).toBe(pinned);
    expect(getDefaultFileIo()).toBe(pinned);

    process.env.STUDIO_DATA_DIR = path.join(tmpHome, 'other-data');
    expect(getStore()).toBe(pinned);
    expect(getDefaultFileIo()).toBe(pinned);
  });

  it('initStore() 无参 = env 解析根（与历史无参构造一致）', () => {
    const pinned = initStore();
    expect(pinned.getDataDir()).toBe(process.env.STUDIO_DATA_DIR);
    expect(getStore()).toBe(pinned);
    expect(getDefaultFileIo()).toBe(pinned);
  });

  it('RequirementStore 按 core 缓存，env 变根与 reset 后均重新组合', () => {
    const first = getRequirementStore();
    expect(first).toBeInstanceOf(RequirementStore);
    expect(getRequirementStore()).toBe(first);

    process.env.STUDIO_DATA_DIR = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'store-other-'));
    const second = getRequirementStore();
    expect(second).not.toBe(first);

    resetStoreForTesting();
    const third = getRequirementStore();
    expect(third).not.toBe(second);
  });

  it('EvolutionProposalStore 与 Requirements 同属按 core 缓存的 PersistenceComposition', () => {
    const first = getEvolutionProposalStore();
    expect(first).toBeInstanceOf(EvolutionProposalStore);
    expect(getEvolutionProposalStore()).toBe(first);

    process.env.STUDIO_DATA_DIR = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'store-other-'));
    const second = getEvolutionProposalStore();
    expect(second).not.toBe(first);

    resetStoreForTesting();
    expect(getEvolutionProposalStore()).not.toBe(second);
  });

  it('AgentStore 同属按 core 缓存的 PersistenceComposition，env/reset 换根有效', () => {
    const first = getAgentStore();
    expect(first).toBeInstanceOf(AgentStore);
    expect(getAgentStore()).toBe(first);

    process.env.STUDIO_DATA_DIR = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'store-other-'));
    const second = getAgentStore();
    expect(second).not.toBe(first);

    resetStoreForTesting();
    expect(getAgentStore()).not.toBe(second);
  });

  it('ChannelConfigStore 同属按 core 缓存的 PersistenceComposition，env/reset 换根有效', () => {
    const first = getChannelConfigStore();
    expect(first).toBeInstanceOf(ChannelConfigStore);
    expect(getChannelConfigStore()).toBe(first);

    process.env.STUDIO_DATA_DIR = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'store-other-'));
    const second = getChannelConfigStore();
    expect(second).not.toBe(first);

    resetStoreForTesting();
    expect(getChannelConfigStore()).not.toBe(second);
  });

  it('ChannelMessageStore 同 core 单实例，env/reset 换根后重建', () => {
    const first = getChannelMessageStore();
    expect(first).toBeInstanceOf(ChannelMessageStore);
    expect(getChannelMessageStore()).toBe(first);

    process.env.STUDIO_DATA_DIR = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'store-other-'));
    const second = getChannelMessageStore();
    expect(second).not.toBe(first);

    resetStoreForTesting();
    expect(getChannelMessageStore()).not.toBe(second);
  });

  it('WorkUnitStore 与 event reader 同 core 单实例，env/reset 后一起重建', () => {
    const first = getWorkUnitStore();
    const firstEvents = getWorkUnitEventLogReader();
    expect(first).toBeInstanceOf(WorkUnitStore);
    expect(firstEvents).toBeInstanceOf(FileWorkUnitEventLogReader);
    expect(getWorkUnitStore()).toBe(first);
    expect(getWorkUnitEventLogReader()).toBe(firstEvents);

    process.env.STUDIO_DATA_DIR = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'store-other-'));
    const second = getWorkUnitStore();
    const secondEvents = getWorkUnitEventLogReader();
    expect(second).not.toBe(first);
    expect(secondEvents).not.toBe(firstEvents);
    expect(secondEvents.sourceId).not.toBe(firstEvents.sourceId);

    resetStoreForTesting();
    expect(getWorkUnitStore()).not.toBe(second);
    expect(getWorkUnitEventLogReader()).not.toBe(secondEvents);
  });

  it('resetStoreForTesting 清除钉定，恢复 env 惰性兜底', () => {
    const tmpHome = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'store-test-'));
    const pinned = initStore(path.join(tmpHome, 'data'));
    resetStoreForTesting();
    const lazy = getStore();
    expect(lazy).not.toBe(pinned);
    expect(lazy.getDataDir()).toBe(process.env.STUDIO_DATA_DIR);
    expect(getDefaultFileIo()).not.toBe(pinned);
  });
});
