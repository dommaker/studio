/**
 * Review Contract — 审查结论（verdict）语义的单一来源
 *
 * 生产审查链路（ReviewDispatcher → review 子 WU → agent-loop parseReviewReport）：
 * reviewer 在输出末行给出 REVIEW_RESULT: {"verdict":"pass"|"reject"|"needs-info",...}
 * verdict/issue 语义以本模块为准，勿在他处再解释 verdict。
 *
 * 2026-08-06：旧管理端点链路（POST /review/diff → review.service.reviewDiff，
 * .review-report.json / overallApproved 二态）已整体删除——端点零真实调用方
 * （web/CLI/scripts 均无），legacy 映射函数（approvedToVerdict/verdictToApproved/
 * deriveVerdictFromLegacyReport/hasBlockingIssues/isReviewVerdict）随之移除。
 *
 * 2026-12-15（M3 执行输出协议收紧）：verdict 严格词表与 REVIEW_RESULT 输出契约
 * 正本收编到本模块（review 子 WU scope 与 parseReviewReport 共用同一份，不再各写
 * 一份）；needs-info 从「解析层不落档」升级为结构化 verdict（approved=false），由
 * ReviewDispatcher 走转人工语义——它不是 reject 打回。parseAgentOutput 侧的
 * 关键词兜底已删除：行缺失/JSON 损坏/verdict 非法一律转人工。
 */

/** M3：评审 verdict 严格词表（三值）。 */
export type ReviewVerdict = 'pass' | 'reject' | 'needs-info';

export const REVIEW_VERDICTS: readonly ReviewVerdict[] = ['pass', 'reject', 'needs-info'];

/** M3：issues 元素 severity 严格词表（解析层不丢弃之外的级别，之外的整条拒收）。 */
export const REVIEW_SEVERITIES = ['error', 'warn', 'info'] as const;

/**
 * M3：REVIEW_RESULT 输出契约唯一正本（review 子 WU scope 注入与 parseReviewReport
 * 校验共用）：输出最后一行且仅此一行严格 JSON；verdict 只认三值；issues 元素
 * severity 只认 error|warn|info、message 必填。
 */
export const REVIEW_RESULT_CONTRACT =
  'REVIEW_RESULT: {"verdict":"pass"|"reject"|"needs-info","summary":"一句话结论","issues":[{"severity":"error"|"warn"|"info","message":"问题描述"}]}';

/**
 * metadata.reviewReport 落档形状 —— agent-loop parseReviewReport 的返回类型、
 * ReviewDispatcher 路径 B 的消费类型。结构上与 workunit.service 的
 * WorkUnitMetadata.reviewReport 一致（severity 严格为 error|warn|info）。
 * verdict 缺省视为旧数据 'pass'/'reject' 二态（approved 字段自证）。
 */
export interface ParsedReviewReport {
  verdict: ReviewVerdict;
  /** = verdict === 'pass'；needs-info 也是 false——转人工语义，不是 reject 打回。 */
  approved: boolean;
  reason?: string;
  issues?: Array<{ severity: 'error' | 'warn' | 'info'; message: string; leg?: string }>;
}
