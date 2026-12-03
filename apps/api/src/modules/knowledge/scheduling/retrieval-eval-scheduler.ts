import { logger } from '@dommaker/studio-shared/node';
import { runRetrievalEval } from '../retrieval-eval/index.js';
import type {
  RetrievalEvalReport,
  RunRetrievalEvalOptions,
} from '../retrieval-eval/index.js';

export interface RetrievalEvalSchedulerOptions {
  rootDir?: string;
  beforeRun?: (rootDir: string | undefined) => void | Promise<void>;
  runEval?: (options: RunRetrievalEvalOptions) => Promise<RetrievalEvalReport>;
}

export class RetrievalEvalScheduler {
  private readonly rootDir: string | undefined;
  private readonly beforeRun: RetrievalEvalSchedulerOptions['beforeRun'];
  private readonly runEval: NonNullable<RetrievalEvalSchedulerOptions['runEval']>;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: RetrievalEvalSchedulerOptions = {}) {
    this.rootDir = options.rootDir;
    this.beforeRun = options.beforeRun;
    this.runEval = options.runEval ?? runRetrievalEval;
  }

  async run(): Promise<RetrievalEvalReport> {
    await this.beforeRun?.(this.rootDir);
    return this.runEval(this.rootDir === undefined ? {} : { rootDir: this.rootDir });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.run().catch(error => {
        logger.error('Scheduled retrieval eval failed', { error: String(error) });
      });
    }, 7 * 24 * 60 * 60 * 1000);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}
