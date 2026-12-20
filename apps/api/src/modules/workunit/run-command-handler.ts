import type { WorkUnitStore } from './persistence.js';

export type RunCommandType =
  | 'create'
  | 'update'
  | 'delete'
  | 'claim'
  | 'transition'
  | 'recordStepResult'
  | 'attempt'
  | 'waiting'
  | 'resume'
  | 'approval'
  | 'delivery'
  | 'effect'
  | 'receipt'
  | 'metadata'
  | 'derivation'
  | 'trace'
  | 'trigger-extensions'
  | 'mandate'
  | 'maintenance'
  | 'recovery';

export interface RunCommand<T, TStore extends object = WorkUnitStore> {
  readonly type: RunCommandType;
  readonly runId: string;
  readonly commit: (store: TStore) => Promise<T> | T;
}

export class RunCommandHandler<TStore extends object = WorkUnitStore> {
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly store: TStore) {}

  execute<T>(command: RunCommand<T, TStore>): Promise<T> {
    const result = this.tail.then(() => command.commit(this.store));
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

const handlers = new WeakMap<object, RunCommandHandler<object>>();

export function getRunCommandHandler<TStore extends object>(store: TStore): RunCommandHandler<TStore> {
  let handler = handlers.get(store);
  if (!handler) {
    handler = new RunCommandHandler<object>(store);
    handlers.set(store, handler);
  }
  return handler as RunCommandHandler<TStore>;
}
