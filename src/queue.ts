export type WorkerFn<T, R = void> = (data: T) => Promise<R> | R;

interface Task<T, R> {
  data: T;
  resolve: (value: R) => void;
  reject: (err: unknown) => void;
}

/**
 * A concurrency-limited async queue.
 */
export default class Queue<T, R = void> {
  private _worker: WorkerFn<T, R>;
  private _concurrency: number;
  private _workers = 0;
  private _tasks: Array<Task<T, R>> = [];
  private _drainWaiters: Array<() => void> = [];
  private _generation = 0;

  constructor(worker: WorkerFn<T, R>, concurrency: number) {
    this._worker = worker;
    this._concurrency = concurrency;
  }

  /**
   * Queues a task and resolves with the worker's return value.
   */
  push(data: T): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      this._tasks.push({ data, resolve, reject });
      this._processNext();
    });
  }

  /**
   * Resolves once all queued and running tasks have completed.
   */
  drain(): Promise<void> {
    if (this._tasks.length === 0 && this._workers === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this._drainWaiters.push(resolve);
    });
  }

  /**
   * Drops queued tasks and invalidates in-flight completions so stale workers
   * do not affect subsequent work.
   */
  clear(): void {
    this._generation++;
    this._tasks = [];
    this._workers = 0;
    const waiters = this._drainWaiters;
    this._drainWaiters = [];
    for (const resolve of waiters) resolve();
  }

  length(): number {
    return this._tasks.length;
  }

  running(): number {
    return this._workers;
  }

  private _processNext(): void {
    const gen = this._generation;
    while (this._workers < this._concurrency) {
      const task = this._tasks.shift();
      if (!task) break;
      this._workers++;
      Promise.resolve()
        .then(() => this._worker(task.data))
        .then(task.resolve, task.reject)
        .finally(() => {
          if (gen !== this._generation) return;
          this._workers--;
          if (this._tasks.length > 0) {
            this._processNext();
          } else if (this._workers === 0) {
            const waiters = this._drainWaiters;
            this._drainWaiters = [];
            for (const resolve of waiters) resolve();
          }
        });
    }
  }
}
