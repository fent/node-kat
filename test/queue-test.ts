import assert from 'node:assert';
import Queue from '../src/queue';

describe('Queue', () => {
  it('Limits concurrency and resolves push/drain promises', async () => {
    const order: number[] = [];
    let maxRunning = 0;

    const q = new Queue<number, number>(async (item) => {
      maxRunning = Math.max(maxRunning, q.running());
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push(item);
      return item * 2;
    }, 2);

    assert.equal(q.length(), 0);
    assert.equal(q.running(), 0);
    await q.drain();

    const p1 = q.push(1);
    const p2 = q.push(2);
    const p3 = q.push(3);
    assert.equal(q.running(), 2);
    assert.equal(q.length(), 1);

    const drainPromise = q.drain();
    const values = await Promise.all([p1, p2, p3]);
    await drainPromise;

    assert.equal(maxRunning, 2);
    assert.deepEqual(order, [1, 2, 3]);
    assert.deepEqual(values, [2, 4, 6]);
    assert.equal(q.length(), 0);
    assert.equal(q.running(), 0);
  });

  it('Rejects push promise when worker throws', async () => {
    const q = new Queue<number, number>(async (item) => {
      if (item < 0) throw new Error('negative');
      return item;
    }, 1);

    await assert.rejects(() => q.push(-1), /negative/);
    assert.equal(await q.push(5), 5);
  });

  it('Clears queued tasks and ignores stale completions', async () => {
    let release!: () => void;
    const q = new Queue<number>(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }, 1);

    void q.push(1);
    void q.push(2);
    const drained = q.drain();
    await new Promise((resolve) => setImmediate(resolve));

    q.clear();
    await drained;
    assert.equal(q.length(), 0);
    assert.equal(q.running(), 0);

    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(q.running(), 0);
  });
});
