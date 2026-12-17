import fs from 'node:fs';
import { IncomingMessage } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import Queue from './queue';

type KatOptions = Kat.KatOptions;
type KatFile = Kat.KatFile;
type StreamData = Kat.StreamData;
/**
 * An input queued for statting/inspection. `injected` is true for entries
 * expanded from a directory so `allowFiles: false` still permits them.
 */
interface PendingItem {
  file: string | Readable;
  injected: boolean;
}

/**
 * A resolved input ready to be opened or expanded in list order.
 */
type PreparedItem =
  | { type: 'file'; file: string; size: number }
  | { type: 'dir'; files: string[] }
  | { type: 'stream'; stream: Readable; size: number | undefined };

/**
 * Wraps the result of preparing an input so parallel failures are captured
 * and reported in input order without triggering unhandled rejections.
 */
type OpenOutcome =
  | { ok: true; value: PreparedItem }
  | { ok: false; err: Error };

/**
 * Returns true if obj is a readable stream.
 */
const isReadableStream = (obj: unknown): obj is Readable => {
  const stream = obj as Partial<Readable> | null;
  return Boolean(
    stream &&
      typeof stream === 'object' &&
      typeof stream.pipe === 'function' &&
      typeof stream.readable === 'boolean' &&
      stream.readable,
  );
};

/**
 * Infers a stream's length when that information is cheap and reliable.
 * `fs.ReadStream` lengths come from the file size, adjusted for any
 * `start`/`end` range. HTTP responses can use `Content-Length`.
 */
const inferStreamSize = async (
  stream: Readable,
): Promise<number | undefined> => {
  if (stream instanceof fs.ReadStream) {
    // A partially read stream no longer represents its full file.
    if (stream.bytesRead > 0 || !stream.path) return undefined;

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(stream.path);
    } catch {
      return undefined;
    }
    if (!stat.isFile()) return undefined;

    const range = stream as fs.ReadStream & {
      start?: number;
      end?: number;
    };
    const start = typeof range.start === 'number' ? range.start : 0;
    const end = Number.isFinite(range.end)
      ? (range.end as number)
      : stat.size - 1;
    return Math.max(0, Math.min(end, stat.size - 1) - start + 1);
  }

  if (stream instanceof IncomingMessage) {
    const header = stream.headers['content-length'];
    if (typeof header === 'string') {
      const length = Number.parseInt(header, 10);
      if (Number.isInteger(length) && length >= 0) return length;
    }
  }

  return undefined;
};

const sliceData = (data: Buffer | string, start?: number, end?: number) =>
  typeof data === 'string' ? data.slice(start, end) : data.subarray(start, end);

/**
 * Concatenates files, directories, and readable streams into a single Readable.
 *
 * Inputs are prepared in parallel, consumed in strict input order (`_pending`,
 * with directories expanded in place), and opened through a single shared
 * concurrency-limited queue (`_pool`).
 */
class Kat extends Readable {
  static Kat = Kat;
  static default = Kat;

  public override readable = true;
  public options: Required<KatOptions>;
  public bytesRead: number;
  public pos: number;
  private _sized: number;
  private _pool: Queue;
  private _pending: Array<Promise<OpenOutcome>> = [];
  private _pendingHead = 0;
  private _processing = false;
  private _generation = 0;
  private _queue: StreamData[];
  private _queueHead = 0;
  private _files: KatFile[];
  private _totalFiles: number;
  private _skip?: boolean;
  private _uncertain?: boolean;
  private _ended?: boolean;
  private _current?: StreamData;
  private _waiting?: number;

  /**
   * @param files List of files to add on init.
   */
  constructor(...files: (string | Readable | KatOptions)[]) {
    // Default options.
    const options: Required<KatOptions> = {
      start: 0,
      end: Infinity,
      concurrency: 250,
      allowFiles: true,
      allowDirs: true,
      allowStreams: true,
      continueOnErr: false,
      autoEnd: true,
      flags: null,
      encoding: null,
      mode: null,
    };

    // Check for options..
    const last = files.pop();

    if (last) {
      // `last` could be an options object.
      if (
        typeof last === 'object' &&
        !Array.isArray(last) &&
        !isReadableStream(last)
      ) {
        Object.assign(options, last);
        if (typeof options.start !== 'number') {
          throw new Error('start must be a number');
        }
        if (typeof options.end !== 'number') {
          throw new Error('end must be a number');
        }
        if (options.start > options.end) {
          throw new Error('start and end must be start <= end');
        }
        if (
          typeof options.concurrency !== 'number' ||
          options.concurrency <= 0
        ) {
          throw new Error('concurrency must be a number and over 0');
        }
      } else {
        files.push(last);
      }
    }

    super({
      ...options,
      encoding: options.encoding ?? undefined,
    });
    this.options = options;
    this.bytesRead = 0;
    this.pos = 0;
    this._sized = 0;
    // Single concurrency-limited queue shared by stat/readdir/length inference
    // and concurrently open streams.
    this._pool = new Queue(this.options.concurrency);
    this._queue = [];
    this._files = [];
    this._totalFiles = 0;

    // Call add with possible given files to read.
    if (files.length > 0) {
      this.add(...(files as (string | Readable)[]));
    }
  }

  // ---------------------------------------------------------------------------
  // Input preparation and ordered opening
  // ---------------------------------------------------------------------------

  /**
   * Stats a path or inspects a stream, capturing errors into an OpenOutcome
   * so they are surfaced in input order.
   */
  private async _prepareItem(item: PendingItem): Promise<OpenOutcome> {
    try {
      const { file, injected } = item;
      if (typeof file === 'string') {
        return { ok: true, value: await this._preparePath(file, injected) };
      }
      if (isReadableStream(file)) {
        const size = await this._openStream(file);
        return { ok: true, value: { type: 'stream', stream: file, size } };
      }
      throw new Error(`Invalid argument given: ${file}`);
    } catch (err) {
      return { ok: false, err: err as Error };
    }
  }

  /**
   * Opens a prepared file or stream and holds a `_pool` slot until
   * it finishes reading.
   */
  private _openPrepared(
    item: Exclude<PreparedItem, { type: 'dir' }>,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      if (item.type === 'file') {
        this._addFile(item.file, item.size, resolve);
      } else {
        this._addStream(item.stream, item.size, resolve);
      }
    });
  }

  /**
   * Drains `_pending` in strict FIFO order, expanding directories in place and
   * scheduling ready files/streams onto `_pool`.
   */
  private async _processPending(): Promise<void> {
    if (this._processing) return;
    this._processing = true;
    const gen = this._generation;

    while (
      this._pendingHead < this._pending.length &&
      gen === this._generation
    ) {
      const nextPending = this._pending[this._pendingHead];
      this._pending[this._pendingHead++] =
        undefined as unknown as Promise<OpenOutcome>;
      if (this._pendingHead * 2 >= this._pending.length) {
        this._pending = this._pending.slice(this._pendingHead);
        this._pendingHead = 0;
      }
      const outcome = await nextPending;
      if (gen !== this._generation) return;
      if (!outcome.ok) {
        if (!this.options.continueOnErr) {
          this._cleanup();
        }
        this.emit('error', outcome.err);
        continue;
      }
      if (outcome.value.type === 'dir') {
        // Prepare directory entries in parallel and place them at the front
        // so subdirectory contents stay in place before later inputs.
        if (outcome.value.files.length > 0) {
          const expanded = outcome.value.files.map((file) =>
            this._pool.run(() => this._prepareItem({ file, injected: true })),
          );
          this._pending = expanded.concat(
            this._pending.slice(this._pendingHead),
          );
          this._pendingHead = 0;
        }
      } else {
        const prepared = outcome.value;
        void this._pool.run(() => this._openPrepared(prepared));
      }
    }

    this._processing = false;
    await this._pool.drain();
    if (gen !== this._generation) return;

    // Defer auto-ending to the next tick so callers can still `add()` more
    // inputs synchronously after the last stream finishes.
    process.nextTick(() => {
      if (
        gen === this._generation &&
        this.options.autoEnd &&
        this._pendingHead === this._pending.length &&
        !this._processing &&
        this._pool.running() === 0 &&
        this._pool.length() === 0
      ) {
        this._end();
      }
    });
  }

  /**
   * Validates stream permissions and infers length while guarding against
   * errors emitted before the stream is attached to the read pipeline.
   */
  private _openStream(file: Readable): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      process.nextTick(() => {
        if (!this.options.allowStreams) {
          reject(new Error('Cannot add streams'));
          return;
        }

        let settled = false;
        const onEarlyError = (err: Error) => {
          settled = true;
          // Keep a no-op error listener so subsequent errors on the failed
          // stream do not become uncaught exceptions.
          file.on('error', () => undefined);
          reject(err);
        };
        file.once('error', onEarlyError);

        inferStreamSize(file).then((size) => {
          if (settled) return;
          settled = true;
          file.removeListener('error', onEarlyError);
          resolve(size);
        });
      });
    });
  }

  /**
   * Stats a filesystem path, returning file metadata or sorted directory
   * entries for in-place expansion.
   */
  private async _preparePath(
    file: string,
    injected: boolean,
  ): Promise<PreparedItem> {
    const stat = await fs.promises.stat(file);

    if (stat.isFile()) {
      if (!injected && !this.options.allowFiles) {
        throw new Error('Cannot add files');
      }
      return { type: 'file', file, size: stat.size };
    }

    if (stat.isDirectory()) {
      if (!this.options.allowDirs) {
        throw new Error('Cannot add directories');
      }
      const dirFiles = await fs.promises.readdir(file);
      return {
        type: 'dir',
        files: dirFiles.sort().map((f) => path.join(file, f)),
      };
    }

    throw new Error('Path given must be either a file or directory');
  }

  /**
   * Adds a file, folder, or readable stream.
   */
  add(...args: (string | Readable)[]): void {
    if (!this.readable) {
      throw new Error('Cannot add any more files');
    }
    for (const file of args) {
      this._pending.push(
        this._pool.run(() => this._prepareItem({ file, injected: false })),
      );
    }
    void this._processPending();
  }

  /**
   * Adds a file from a given path.
   */
  private _addFile(file: string, size: number, callback: () => void): void {
    if (this._skip) {
      callback();
      return;
    }
    let start = 0;
    let end = Infinity;

    // Calculate start and end positions for this file.
    // Uncertain means that a stream was added before this file
    // which the size of is unknown.
    // Thus the position of the stream when it reaches this file
    // will be uncertain.
    if (!this._uncertain) {
      if (this.options.start > this._sized) {
        start = this.options.start - this._sized;
      }

      // If the end position is reached, make note of it.
      const newSize = this._sized + size;
      if (this.options.end <= newSize) {
        this._skip = true;
        end = this.options.end - this._sized;
      }

      this.pos += Math.min(start, size);

      // Add size to total.
      this._sized = newSize;

      // If no data will be read from this file, skip it.
      if (start >= size || (end !== Infinity && start >= end)) {
        callback();
        return;
      }
    }

    this._addStream(
      fs.createReadStream(file, {
        flags: this.options.flags || 'r',
        mode: this.options.mode || 438,
        encoding: this.options.encoding ?? undefined,
        start,
        end,
      }),
      size,
      callback,
      true,
    );
  }

  /**
   * Adds a readable stream.
   *
   * @param sized Whether or not this stream's size is known.
   */
  private _addStream(
    stream: Readable | fs.ReadStream,
    size: number | undefined,
    callback: () => void,
    alreadySized = false,
  ): void {
    let trimStart: number | undefined;
    let trimLimit: number | undefined;

    if (!alreadySized) {
      if (size == null) {
        this._uncertain = true;
      } else if (!this._uncertain) {
        if (this._skip) {
          callback();
          return;
        }

        const streamStart = this._sized;
        const streamEnd = streamStart + size - 1;
        this._sized += size;

        if (streamEnd < this.options.start) {
          callback();
          return;
        }
        if (this.options.end <= streamEnd) {
          this._skip = true;
        }

        const startOffset = Math.max(0, this.options.start - streamStart);
        if (startOffset > 0) trimStart = startOffset;
        if (this.options.end < streamEnd) {
          trimLimit = Math.max(
            0,
            this.options.end - streamStart - startOffset + 1,
          );
        }
      }
    }

    // Whether this stream is a file or not. Not set by openQueue because
    // of the possibility of directly adding a `fs.ReadStream`.
    const isFile = stream instanceof fs.ReadStream;
    const filepath: string | number = isFile
      ? String(stream.path)
      : this._totalFiles++;

    const data: StreamData = {
      // Keep track of how many bytes are read from this stream.
      bytesRead: 0,

      // Add to list of files.
      path: filepath,
      stream,

      // Stream is not yet readable until it fires
      // the `readable` event.
      readable: false,

      trimStart,
      trimLimit,
    };

    // When an error occurs, stop if `options.continueOnErr` is `false`.
    // Otherwise, treat this stream as if it ended
    // and continue to the next one.
    let hasErr = false;
    const onerr = (err: Error) => {
      hasErr = true;
      if (!this.options.continueOnErr) {
        this._cleanup();
      } else {
        onend();
      }
      this.emit('error', err);
    };
    stream.on('error', onerr);

    // Proxy `fd` and `close` events to this instance.
    const onopen = (fd: number) => {
      this.emit('open', fd, data.path);
    };

    const onclose = () => {
      this.emit('close', data.path);
    };

    // Called to signal the next stream to begin reading.
    // Check if there is another stream in the queue,
    // if there isn't then we are finished.
    const onend = () => {
      cleanup();
      callback();

      // Add to list of files.
      if (data.bytesRead) {
        this._files.push({ path: data.path, size: data.bytesRead });
      }

      // Check if Kat has ended.
      if (this._ended) {
        this._end();
      } else if (this._queueHead < this._queue.length) {
        const next = this._queue[this._queueHead];
        this._queue[this._queueHead++] = undefined as unknown as StreamData;
        if (this._queueHead * 2 >= this._queue.length) {
          this._queue = this._queue.slice(this._queueHead);
          this._queueHead = 0;
        }
        this._addCurrentStream(next);
      } else {
        delete this._current;
      }
    };

    if (isFile) {
      stream.once('open', onopen);
      stream.once('close', onclose);
    }

    data.onend = onend;
    stream.on('end', onend);

    const onreadable = () => {
      // Make note that it's readable so that `stream.read()` can be called
      // when it becomes the active stream.
      data.readable = true;
    };
    stream.on('readable', onreadable);

    // Cleanup all listeners when this stream is no longer needed.
    const cleanup = () => {
      stream.removeListener('error', onerr);
      stream.removeListener('readable', onreadable);
      if (data.onreadable) {
        stream.removeListener('readable', data.onreadable);
      }
      if (isFile && hasErr) {
        stream.removeListener('open', onopen);
        stream.removeListener('close', onclose);
      }
      stream.removeListener('end', onend);
    };
    data.cleanup = cleanup;

    if (this._current) {
      // If another stream is active, add it to the queue.
      this._queue.push(data);
    } else {
      // Otherwise make this stream the current stream.
      this._addCurrentStream(data);
    }
  }

  /**
   * Add a stream and make it the currently active one.
   */
  private _addCurrentStream(data: StreamData): void {
    this.emit('start', data.path);
    this._current = data;

    // Start reading from the stream right away.
    const size = this._waiting;
    delete this._waiting;
    this._readStream(data, size);
  }

  /**
   * Read method needed by the Readable class.
   */
  override _read(size?: number): void {
    if (this._current) {
      const current = this._current;
      if (current.readable) {
        // If the current stream has already fired the `readable` event,
        // read from it right away.
        this._readStream(current, size);
      } else {
        // If not, wait until it does.
        current.onreadable = () => {
          this._readStream(current, size);
        };
        current.stream.once('readable', current.onreadable);
      }
    } else {
      // If no stream has been added yet, note that `Kat#_read()` has
      // been called.
      this._waiting = size;
    }
  }

  /**
   * Read from the current stream. This is called when the `readable` event
   * has been fired on the current active stream.
   */
  private _readStream(current: StreamData, size?: number): void {
    const oldPos = this.pos;

    // Check if reading the `size` amount of data would go over `end`.
    let readSize = size;
    if (readSize !== undefined) {
      const newPos = this.pos + readSize;
      if (readSize && this.options.end < newPos) {
        // `end` is inclusive, so the `- 1` is needed.
        readSize -= newPos - this.options.end - 1;
      }
    }

    current.readable = false;
    let data = current.stream.read(readSize);

    if (data) {
      // Add data length to total bytes read.
      this.bytesRead += data.length;
      this.pos += data.length;

      const usesTrim = current.trimStart != null || current.trimLimit != null;

      if (usesTrim) {
        if (current.trimStart) {
          const skip = Math.min(current.trimStart, data.length);
          current.trimStart -= skip;
          data = sliceData(data, skip);
        }
        if (current.trimLimit != null) {
          const take = Math.min(current.trimLimit, data.length);
          data = sliceData(data, 0, take);
          current.trimLimit -= take;
        }
      } else if (oldPos >= this._sized) {
        // Check if there is any uncertainty if this data should be emitted
        // in case `start` and `end` options were given.
        // Check if `start` is in this data read.
        if (this.options.start > oldPos) {
          // Skip this data read if `start` is in a later one.
          if (this.options.start > this.pos) {
            this._waiting = readSize;
            this.push('');
            return;
          }

          const start = this.options.start - oldPos;
          data = data.slice(start);
        }

        // Check if end position is in this data event.
        if (this.options.end < this.pos) {
          const end = this.options.end - oldPos + 1;
          data = data.slice(0, end);
        }
      }

      // Emit data to Kat instance.
      current.bytesRead += data.length;
      this.push(data);

      // Take note if less data was retrieved than requested.
      if (readSize && data.length < readSize) {
        this._waiting = readSize - data.length;
      }

      const trimFinished = usesTrim && current.trimLimit === 0;
      if (trimFinished || (!usesTrim && this.options.end < this.pos)) {
        this._ended = true;

        if (current.stream instanceof fs.ReadStream) {
          // If this is a file stream, close the file descriptor.
          current.stream.close();
        }

        // Call its `onend()` method right away
        // so it is not read any further.
        current.onend?.();
      }
    } else {
      current.onreadable = () => {
        process.nextTick(() => {
          this._read(size);
        });
      };
      current.stream.once('readable', current.onreadable);
    }
  }

  /**
   * Cleans up all streams including the ones in queue.
   */
  private _cleanup(): void {
    this.readable = false;
    delete this._current;
    delete this._waiting;
    this._generation++;
    this._pending = [];
    this._pendingHead = 0;
    this._processing = false;
    this._pool.clear();

    for (let i = this._queueHead; i < this._queue.length; i++) {
      this._queue[i].cleanup?.();
    }
    this._queue = [];
    this._queueHead = 0;
  }

  /**
   * End stream.
   */
  private _end(): void {
    if (!this.readable) {
      return;
    }
    this._cleanup();
    this.emit('files', this._files);
    this.push(null);
  }

  /**
   * Destroys the stream and any remaining opened streams.
   */
  override destroy(): this {
    this._end();
    return this;
  }
}

namespace Kat {
  export interface KatOptions {
    start?: number;
    end?: number;
    concurrency?: number;
    allowFiles?: boolean;
    allowDirs?: boolean;
    allowStreams?: boolean;
    continueOnErr?: boolean;
    autoEnd?: boolean;
    flags?: string | null;
    encoding?: BufferEncoding | null;
    mode?: number | null;
  }

  export interface KatFile {
    path: string | number;
    size: number;
  }

  export interface StreamData {
    bytesRead: number;
    path: string | number;
    stream: Readable | fs.ReadStream;
    readable: boolean;
    trimStart?: number;
    trimLimit?: number;
    onreadable?: () => void;
    onend?: () => void;
    cleanup?: () => void;
  }
}

// Statically recognizable exports for Node.js cjs-module-lexer (ESM named import support)
module.exports = Kat;
module.exports.default = Kat;
module.exports.Kat = Kat;

export = Kat;
