import { describe, expect, expectTypeOf, it } from 'vitest';
import * as entry from '../entity-types.js';
import type { KnowledgeEntry, Resolution } from '../entity-types.js';
import type * as SharedTypes from '../entity-types.js';
import type * as SharedRoot from '../index.js';
import type * as FileStoreFacade from '../file-store/index.js';
import type { FileStore } from '../file-store/index.js';

// @ts-expect-error 业务 persistence 类型已归 Agents 域
type RemovedAgentProfileData = SharedTypes.AgentProfileData;
// @ts-expect-error 业务 persistence 类型已归 Agents 域
type RemovedRuntimeStateData = SharedTypes.RuntimeStateData;
// @ts-expect-error 业务 persistence 类型已归 Channels 域
type RemovedChannelData = SharedTypes.ChannelData;
// @ts-expect-error 业务 persistence 类型已归 Channels 域
type RemovedChannelMessageData = SharedTypes.ChannelMessageData;
// @ts-expect-error 业务 persistence 类型已归 Requirements 域
type RemovedRequirementData = SharedTypes.RequirementData;
// @ts-expect-error 业务 persistence 类型已归 Requirements 域
type RemovedRequirementStatus = SharedTypes.RequirementStatus;
// @ts-expect-error 业务 persistence 类型已归 Evolution 域
type RemovedEvolutionProposalData = SharedTypes.EvolutionProposalData;
// @ts-expect-error 业务 persistence 类型已归 Evolution 域
type RemovedEvolutionProposalStatus = SharedTypes.EvolutionProposalStatus;
// @ts-expect-error 业务 persistence 类型已归 Evolution 域
type RemovedEvolutionTargetType = SharedTypes.EvolutionTargetType;
// @ts-expect-error 业务 persistence 类型已归 Evolution 域
type RemovedEvolutionMetricSnapshot = SharedTypes.EvolutionMetricSnapshot;
// @ts-expect-error 业务 persistence 类型已归 Evolution 域
type RemovedEvolutionObservation = SharedTypes.EvolutionObservation;

type RemovedEntityTypes = [
  RemovedAgentProfileData, RemovedRuntimeStateData, RemovedChannelData, RemovedChannelMessageData,
  RemovedRequirementData, RemovedRequirementStatus, RemovedEvolutionProposalData,
  RemovedEvolutionProposalStatus, RemovedEvolutionTargetType, RemovedEvolutionMetricSnapshot,
  RemovedEvolutionObservation,
];

// @ts-expect-error Messages 物理写口已归 Channels 域
type RemovedAppendMessage = FileStore['appendMessage'];
// @ts-expect-error Messages 物理写口已归 Channels 域
type RemovedSoftDeleteMessage = FileStore['softDeleteMessage'];
// @ts-expect-error Messages 查询口已归 Channels 域
type RemovedGetChannelVersion = FileStore['getChannelVersion'];
// @ts-expect-error Messages 查询口已归 Channels 域
type RemovedGetMessagesSince = FileStore['getMessagesSince'];
// @ts-expect-error Messages 查询口已归 Channels 域
type RemovedReadMessagesTail = FileStore['readMessagesTail'];
// @ts-expect-error Messages 查询口已归 Channels 域
type RemovedReadChannelMessagesDelta = FileStore['readChannelMessagesDelta'];
// @ts-expect-error Messages 查询口已归 Channels 域
type RemovedListMessageChannelIds = FileStore['listMessageChannelIds'];
// @ts-expect-error Messages 查询口已归 Channels 域
type RemovedQueryMessages = FileStore['queryMessages'];
// @ts-expect-error Messages 查询口已归 Channels 域
type RemovedQueryMessagesPage = FileStore['queryMessagesPage'];
// @ts-expect-error Messages 查询口已归 Channels 域
type RemovedQueryAllMessages = FileStore['queryAllMessages'];
// @ts-expect-error Messages 查询口已归 Channels 域
type RemovedGetMessageById = FileStore['getMessageById'];
// @ts-expect-error Messages 归档口已归 Channels 域
type RemovedArchiveChannelMessages = FileStore['archiveChannelMessages'];
// @ts-expect-error Messages 解冻口已归 Channels 域
type RemovedThawWorkUnitMessages = FileStore['thawWorkUnitMessages'];
// @ts-expect-error Agent persistence 已归 Agents 域
type RemovedGetProfile = FileStore['getProfile'];
// @ts-expect-error Agent persistence 已归 Agents 域
type RemovedListProfiles = FileStore['listProfiles'];
// @ts-expect-error Agent persistence 已归 Agents 域
type RemovedCreateProfile = FileStore['createProfile'];
// @ts-expect-error Agent persistence 已归 Agents 域
type RemovedUpdateProfile = FileStore['updateProfile'];
// @ts-expect-error Agent persistence 已归 Agents 域
type RemovedDeleteProfile = FileStore['deleteProfile'];
// @ts-expect-error Agent persistence 已归 Agents 域
type RemovedGetState = FileStore['getState'];
// @ts-expect-error Agent persistence 已归 Agents 域
type RemovedListStates = FileStore['listStates'];
// @ts-expect-error Agent persistence 已归 Agents 域
type RemovedCreateState = FileStore['createState'];
// @ts-expect-error Agent persistence 已归 Agents 域
type RemovedUpdateState = FileStore['updateState'];
// @ts-expect-error Agent persistence 已归 Agents 域
type RemovedDeleteState = FileStore['deleteState'];
// @ts-expect-error Agent persistence 已归 Agents 域
type RemovedSweepEmptyAgentDirs = FileStore['sweepEmptyAgentDirs'];
// @ts-expect-error Channel config persistence 已归 Channels 域
type RemovedGetChannel = FileStore['getChannel'];
// @ts-expect-error Channel config persistence 已归 Channels 域
type RemovedListChannels = FileStore['listChannels'];
// @ts-expect-error Channel config persistence 已归 Channels 域
type RemovedCreateChannel = FileStore['createChannel'];
// @ts-expect-error Channel config persistence 已归 Channels 域
type RemovedUpdateChannel = FileStore['updateChannel'];
// @ts-expect-error Channel config persistence 已归 Channels 域
type RemovedDeleteChannel = FileStore['deleteChannel'];
// @ts-expect-error Requirement persistence 已归 Requirements 域
type RemovedAllocateRequirementSeq = FileStore['allocateRequirementSeq'];
// @ts-expect-error Requirement persistence 已归 Requirements 域
type RemovedCreateRequirement = FileStore['createRequirement'];
// @ts-expect-error Requirement persistence 已归 Requirements 域
type RemovedGetRequirement = FileStore['getRequirement'];
// @ts-expect-error Requirement persistence 已归 Requirements 域
type RemovedListRequirements = FileStore['listRequirements'];
// @ts-expect-error Requirement persistence 已归 Requirements 域
type RemovedUpdateRequirement = FileStore['updateRequirement'];
// @ts-expect-error Evolution persistence 已归 Evolution 域
type RemovedAllocateEvolutionSeq = FileStore['allocateEvolutionSeq'];
// @ts-expect-error Evolution persistence 已归 Evolution 域
type RemovedCreateEvolutionProposal = FileStore['createEvolutionProposal'];
// @ts-expect-error Evolution persistence 已归 Evolution 域
type RemovedGetEvolutionProposal = FileStore['getEvolutionProposal'];
// @ts-expect-error Evolution persistence 已归 Evolution 域
type RemovedListEvolutionProposals = FileStore['listEvolutionProposals'];
// @ts-expect-error Evolution persistence 已归 Evolution 域
type RemovedUpdateEvolutionProposal = FileStore['updateEvolutionProposal'];

type RemovedFileStoreMethods = [
  RemovedAppendMessage, RemovedSoftDeleteMessage, RemovedGetChannelVersion, RemovedGetMessagesSince,
  RemovedReadMessagesTail, RemovedReadChannelMessagesDelta, RemovedListMessageChannelIds,
  RemovedQueryMessages, RemovedQueryMessagesPage, RemovedQueryAllMessages, RemovedGetMessageById,
  RemovedArchiveChannelMessages, RemovedThawWorkUnitMessages, RemovedGetProfile, RemovedListProfiles,
  RemovedCreateProfile, RemovedUpdateProfile, RemovedDeleteProfile, RemovedGetState, RemovedListStates,
  RemovedCreateState, RemovedUpdateState, RemovedDeleteState, RemovedSweepEmptyAgentDirs,
  RemovedGetChannel, RemovedListChannels, RemovedCreateChannel, RemovedUpdateChannel, RemovedDeleteChannel,
  RemovedAllocateRequirementSeq, RemovedCreateRequirement, RemovedGetRequirement, RemovedListRequirements,
  RemovedUpdateRequirement, RemovedAllocateEvolutionSeq, RemovedCreateEvolutionProposal,
  RemovedGetEvolutionProposal, RemovedListEvolutionProposals, RemovedUpdateEvolutionProposal,
];

// @ts-expect-error channels codec 已迁出 shared
type RemovedParseChannels = SharedRoot.parseChannels;
// @ts-expect-error channels codec 已迁出 shared
type RemovedStringifyChannels = SharedRoot.stringifyChannels;
// @ts-expect-error formatter 已归 Requirements 域
type RemovedFormatRequirementId = SharedRoot.formatRequirementId;
// @ts-expect-error formatter 已归 Evolution 域
type RemovedFormatEvolutionId = SharedRoot.formatEvolutionId;
// @ts-expect-error 旧默认 FileStore holder 已删除
type RemovedGetDefaultFileStore = SharedRoot.getDefaultFileStore;
// @ts-expect-error 旧默认 FileStore holder 已删除
type RemovedSetDefaultFileStore = SharedRoot.setDefaultFileStore;
// @ts-expect-error 旧默认 FileStore holder 已删除
type RemovedResetDefaultFileStore = SharedRoot.resetDefaultFileStoreForTesting;
// @ts-expect-error 消息配置类型已归 Channels 域
type RemovedFileStoreOptions = SharedRoot.FileStoreOptions;
// @ts-expect-error facade 不再导出消息配置类型
type RemovedFacadeFileStoreOptions = FileStoreFacade.FileStoreOptions;
// @ts-expect-error facade 不再导出消息归档类型
type RemovedMessageArchiveOptions = FileStoreFacade.MessageArchiveOptions;
// @ts-expect-error root 不再导出 Agent persistence 类型
type RemovedRootAgentProfileData = SharedRoot.AgentProfileData;
// @ts-expect-error root 不再导出 Agent persistence 类型
type RemovedRootRuntimeStateData = SharedRoot.RuntimeStateData;
// @ts-expect-error root 不再导出 Channel persistence 类型
type RemovedRootChannelData = SharedRoot.ChannelData;
// @ts-expect-error root 不再导出 Message persistence 类型
type RemovedRootChannelMessageData = SharedRoot.ChannelMessageData;
// @ts-expect-error root 不再导出 Message persistence 类型
type RemovedRootChannelMessageRow = SharedRoot.ChannelMessageRow;
// @ts-expect-error root 不再导出 Message persistence 类型
type RemovedRootQueryOpts = SharedRoot.QueryOpts;
// @ts-expect-error root 不再导出 Message persistence 类型
type RemovedRootMessagePageOpts = SharedRoot.MessagePageOpts;
// @ts-expect-error root 不再导出 Message persistence 类型
type RemovedRootMessagePage = SharedRoot.MessagePage;
// @ts-expect-error root 不再导出 Message persistence 类型
type RemovedRootMessageCompactionOptions = SharedRoot.MessageCompactionOptions;
// @ts-expect-error root 不再导出 Requirement persistence 类型
type RemovedRootRequirementData = SharedRoot.RequirementData;
// @ts-expect-error root 不再导出 Requirement persistence 类型
type RemovedRootRequirementStatus = SharedRoot.RequirementStatus;
// @ts-expect-error root 不再导出 Requirement persistence 类型
type RemovedRootRequirementFilter = SharedRoot.RequirementFilter;
// @ts-expect-error root 不再导出 Evolution persistence 类型
type RemovedRootEvolutionProposalData = SharedRoot.EvolutionProposalData;
// @ts-expect-error root 不再导出 Evolution persistence 类型
type RemovedRootEvolutionProposalStatus = SharedRoot.EvolutionProposalStatus;
// @ts-expect-error root 不再导出 Evolution persistence 类型
type RemovedRootEvolutionProposalFilter = SharedRoot.EvolutionProposalFilter;
// @ts-expect-error root 不再导出 Evolution persistence 类型
type RemovedRootEvolutionTargetType = SharedRoot.EvolutionTargetType;
// @ts-expect-error root 不再导出 Evolution persistence 类型
type RemovedRootEvolutionMetricSnapshot = SharedRoot.EvolutionMetricSnapshot;
// @ts-expect-error root 不再导出 Evolution persistence 类型
type RemovedRootEvolutionObservation = SharedRoot.EvolutionObservation;

type RemovedPublicSurface = [
  RemovedParseChannels, RemovedStringifyChannels, RemovedFormatRequirementId, RemovedFormatEvolutionId,
  RemovedGetDefaultFileStore, RemovedSetDefaultFileStore, RemovedResetDefaultFileStore,
  RemovedFileStoreOptions, RemovedFacadeFileStoreOptions, RemovedMessageArchiveOptions,
  RemovedRootAgentProfileData, RemovedRootRuntimeStateData, RemovedRootChannelData,
  RemovedRootChannelMessageData, RemovedRootChannelMessageRow, RemovedRootQueryOpts,
  RemovedRootMessagePageOpts, RemovedRootMessagePage, RemovedRootMessageCompactionOptions,
  RemovedRootRequirementData, RemovedRootRequirementStatus, RemovedRootRequirementFilter,
  RemovedRootEvolutionProposalData, RemovedRootEvolutionProposalStatus, RemovedRootEvolutionProposalFilter,
  RemovedRootEvolutionTargetType, RemovedRootEvolutionMetricSnapshot, RemovedRootEvolutionObservation,
];

describe('entity-types 最终公共面（#773）', () => {
  it('运行时零导出，只保留 Resolution/Knowledge/harness 通用类型', () => {
    expect(Object.keys(entry)).toEqual([]);
    expectTypeOf<Resolution>().toMatchTypeOf<{ id: string }>();
    expectTypeOf<KnowledgeEntry>().toMatchTypeOf<{ id: string }>();
    expectTypeOf<RemovedEntityTypes>();
    expectTypeOf<RemovedFileStoreMethods>();
    expectTypeOf<RemovedPublicSurface>();
  });
});
