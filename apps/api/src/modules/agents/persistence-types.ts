/** Agents 域落盘数据模型；磁盘形状与 shared 迁移前实现保持一致。 */

export interface AgentProfileData {
  id: string;
  name: string;
  description: string | null;
  channels: string;        // JSON: Channel ID[] — @deprecated §9.5: channel.members 为成员关系唯一事实源；写侧已停（B4，2026-09-27），读侧兼容链随 #696 验收后退役（2026-10-11），字段仅为历史数据残留保留
  status: string;          // active | inactive
  provider: string | null; // bound CLI: claude | kimi | codex | opencode | openclaw | null
  createdAt: string;       // ISO 8601
  updatedAt: string;       // ISO 8601
  /** 决策 9: 显式职能域（阶段词表，见 domain-vocab.ts）。创建时可从 .agents/roles/*.yaml 预设带入 */
  acceptedTypes?: string[];
  /** 决策 13: 角色自述（prompt「## 你的角色」段内容）；缺省回退 description */
  persona?: string;
  /** #91: 角色 preset 带入的 skill 声明（.agents/roles/*.yaml），prompt「## 你的角色」段消费 */
  skills?: string[];
  /** #91: 角色 preset 带入的工具声明，prompt「## 你的角色」段消费 */
  tools?: string[];
  /** #91: 角色 preset 带入的约束声明（键值对），prompt「## 你的角色」段消费 */
  constraints?: Record<string, unknown>;
  /**
   * #631: 角色种类——system=系统内置角色（不可停用/删除，list 默认排除），user=用户角色。
   * additive 字段：新写入必带；历史无字段记录由 isSystemRole 按 name==='studio' 兜底一次。
   */
  kind?: 'system' | 'user';
}

export interface RuntimeStateData {
  id: string;
  roleId: string;
  sessionId: string | null;
  status: string;          // idle | active | error | terminated
  currentWorkUnitId: string | null;
  startedAt: string;       // ISO 8601
  terminatedAt: string | null;
  lastHeartbeat: string | null;
  metadata: string | null; // JSON
  pid?: number;            // process.pid for dead-instance detection
  lastError?: string | null;   // F2: last startup-fatal error (e.g. health probe failure)
  lastErrorAt?: string | null; // ISO 8601
  /** #362: 更新统一口径②——updateState 自动补（历史数据缺省）。ISO 8601 */
  updatedAt?: string;
}
