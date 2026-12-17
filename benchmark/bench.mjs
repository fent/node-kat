import { createRequire } from 'node:module';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { withCodSpeed } from '@codspeed/tinybench-plugin';
import { Bench } from 'tinybench';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const Kat = require(path.resolve(__dirname, '..'));
const Queue = require(path.resolve(__dirname, '../dist/queue.js')).default;

const buf16k = Buffer.alloc(16 * 1024, 0x61);
const buf4k = Buffer.alloc(4 * 1024, 0x62);
const buf1k = Buffer.alloc(1024, 0x63);

const makeStream = (buf) => Readable.from([buf]);

const concatStreams = (count, buf, options) =>
  new Promise((resolve, reject) => {
    const streams = new Array(count);
    for (let i = 0; i < count; i++) {
      streams[i] = makeStream(buf);
    }
    const kat = options ? new Kat(...streams, options) : new Kat(...streams);
    let total = 0;
    kat.on('data', (chunk) => {
      total += chunk.length;
    });
    kat.on('error', reject);
    kat.on('end', () => resolve(total));
  });

const runQueue = async (count, concurrency) => {
  const queue = new Queue(concurrency);
  let done = 0;
  for (let i = 0; i < count; i++) {
    queue.run(() => {
      done++;
    });
  }
  await queue.drain();
  return done;
};

const useCodSpeed = process.argv.includes('--codspeed');
const bench = useCodSpeed
  ? withCodSpeed(new Bench())
  : new Bench({ time: 200 });

bench.add('concat 20 streams (16KB each)', () => concatStreams(20, buf16k));
bench.add('concat 200 streams (4KB each)', () => concatStreams(200, buf4k));
bench.add('concat 500 streams (1KB each)', () => concatStreams(500, buf1k));
bench.add('concat 20 streams with start/end slice', () =>
  concatStreams(20, buf16k, { start: 40000, end: 280000 }),
);
bench.add('Queue: 1000 tasks (concurrency 16)', () => runQueue(1000, 16));

await bench.run();
console.table(bench.table());
