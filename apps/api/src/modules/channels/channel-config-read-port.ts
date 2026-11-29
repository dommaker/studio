/** Channels provider-owned 配置窄读口；holder 住 core，避免消费者与 Channels barrel 成环。 */
import type { ChannelConfigFilter, ChannelData } from './persistence-types.js';

export interface ChannelConfigReadPort {
  get(id: string): Promise<ChannelData | null>;
  list(filter?: ChannelConfigFilter): Promise<ChannelData[]>;
}

export {
  channelConfigReadPort,
  registerChannelConfigReadPort,
  registerChannelConfigReadPortLoader,
  resetChannelConfigReadPort,
} from '../../core/channel-config-read-port.js';
