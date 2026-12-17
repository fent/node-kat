interface Task {
  fn: () => Promise<unknown> | unknown;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

/**
 * A concurrency-limited async task queue.
 */
export default class Queue {
  private _concurrency: number;
  private _workers = 0;
  private _tasks: Task[] = [];
  private _head = 0;
  private _drainWaiters: Array<() => void> = [];
  private _generation = 0;

  constructor(concurrency: number) {
    this._concurrency = concurrency;
  }

  /**
   * Queues an async task and resolves with its return value.
   */
  run<R = void>(fn: () => Promise<R> | R): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      this._tasks.push({
        fn,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this._processNext();
    });
  }

  /**
   * Resolves once all queued and running tasks have completed.
   */
  drain(): Promise<void> {
    if (this._head === this._tasks.length && this._workers === 0) {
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
    this._head = 0;
    this._workers = 0;
    const waiters = this._drainWaiters;
    this._drainWaiters = [];
    for (const resolve of waiters) resolve();
  }

  length(): number {
    return this._tasks.length - this._head;
  }

  running(): number {
    return this._workers;
  }

  private _processNext(): void {
    const gen = this._generation;
    while (
      this._workers < this._concurrency &&
      this._head < this._tasks.length
    ) {
      const task = this._tasks[this._head];
      this._tasks[this._head++] = undefined as unknown as Task;
      if (this._head * 2 >= this._tasks.length) {
        this._tasks = this._tasks.slice(this._head);
        this._head = 0;
      }
      this._workers++;
      const finish = () => {
        if (gen !== this._generation) return;
        this._workers--;
        if (this._head < this._tasks.length) {
          this._processNext();
        } else if (this._workers === 0) {
          const waiters = this._drainWaiters;
          this._drainWaiters = [];
          for (const resolve of waiters) resolve();
        }
      };
      Promise.resolve()
        .then(task.fn)
        .then(
          (value) => {
            task.resolve(value);
            finish();
          },
          (err) => {
            task.reject(err);
            finish();
          },
        );
    }
  }
}
