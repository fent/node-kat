import assert from 'node:assert';
import Queue from '../src/queue';

describe('Queue', () => {
  it('Limits concurrency and resolves run/drain promises', async () => {
    const order: number[] = [];
    let maxRunning = 0;
    const q = new Queue(2);

    assert.equal(q.length(), 0);
    assert.equal(q.running(), 0);
    await q.drain();

    const task = (item: number) =>
      q.run(async () => {
        maxRunning = Math.max(maxRunning, q.running());
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push(item);
        return item * 2;
      });

    const p1 = task(1);
    const p2 = task(2);
    const p3 = task(3);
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

  it('Rejects run promise when task throws', async () => {
    const q = new Queue(1);

    await assert.rejects(
      () =>
        q.run(async () => {
          throw new Error('negative');
        }),
      /negative/,
    );
    assert.equal(await q.run(() => 5), 5);
  });

  it('Clears queued tasks and ignores stale completions', async () => {
    let release!: () => void;
    const q = new Queue(1);

    void q.run(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    void q.run(() => undefined);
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
