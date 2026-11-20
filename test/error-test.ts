import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import Kat from '../src';

const file1 = path.join(__dirname, 'files', 'file1.txt');

describe('Call with incorrect options', () => {
  it('Throws type error', (done) => {
    assert.throws(() => {
      new Kat({ start: 'nope' as unknown as number });
    }, /start must be a number/);
    assert.throws(() => {
      new Kat({ end: 'nope' as unknown as number });
    }, /end must be a number/);
    assert.throws(() => {
      new Kat({ start: 2, end: 1 });
    }, /start and end must be start <= end/);
    assert.throws(() => {
      new Kat({ concurrency: {} as unknown as number });
    }, /concurrency must be a number and over 0/);
    assert.throws(() => {
      new Kat({ concurrency: -4 });
    }, /concurrency must be a number and over 0/);

    const kat = new Kat();
    kat.on('error', (err: Error) => {
      assert.ok(err);
      assert.ok(/Invalid argument given/.test(err.message));
      done();
    });
    kat.add(3 as unknown as string);
  });
});

describe('Add non-file and non-directory', () => {
  it('Emits an error', (done) => {
    const kat = new Kat();
    kat.on('error', (err: Error) => {
      assert.ok(err);
      assert.ok(
        /Path given must be either a file or directory/.test(err.message),
      );
      done();
    });
    kat.add('/dev/tty');
  });
});

describe('Add a stream that emits an error', () => {
  it('Kat also emits the error and stops', (done) => {
    const kat = new Kat(fs.createReadStream('dontexist'));
    kat.on('error', (err: NodeJS.ErrnoException) => {
      assert.ok(err);
      assert.equal(err.code, 'ENOENT');
      done();
    });
    kat.resume();
  });

  it('Handles a stream error while inferring length', (done) => {
    const kat = new Kat();
    const stream = fs.createReadStream(file1);
    const originalStat = fs.promises.stat;
    let resolveStat: ((stat: fs.Stats) => void) | undefined;

    fs.promises.stat = (() =>
      new Promise<fs.Stats>((resolve) => {
        resolveStat = resolve;
      })) as unknown as typeof fs.promises.stat;

    kat.on('error', (err: Error) => {
      fs.promises.stat = originalStat;
      assert.equal(err.message, 'early');
      resolveStat?.({ isFile: () => true, size: 6 } as fs.Stats);
      stream.emit('error', new Error('again'));
      stream.destroy();
      done();
    });

    kat.add(stream);
    setTimeout(() => stream.emit('error', new Error('early')), 0);
  });

  it('Ignores resolved stream open after destroy()', async () => {
    const kat = new Kat();
    const stream = fs.createReadStream(file1);
    const originalStat = fs.promises.stat;
    let resolveStat!: (stat: fs.Stats) => void;

    fs.promises.stat = (() =>
      new Promise<fs.Stats>((resolve) => {
        resolveStat = resolve;
      })) as unknown as typeof fs.promises.stat;

    kat.add(stream);
    await new Promise((resolve) => setImmediate(resolve));
    kat.destroy();
    fs.promises.stat = originalStat;
    resolveStat({ isFile: () => true, size: 6 } as fs.Stats);
    await new Promise((resolve) => setImmediate(resolve));
    stream.destroy();
  });

  it('Kat emits an error from an already added stream', (done) => {
    const stream = fs.createReadStream(file1);
    const kat = new Kat(stream);
    kat.once('start', () => {
      stream.emit('error', new Error('late'));
    });
    kat.on('error', (err: Error) => {
      assert.equal(err.message, 'late');
      done();
    });
    kat.resume();
  });
});

describe('Try to add file after stream finishes', () => {
  it('Emits an error', (done) => {
    const kat = new Kat(file1);
    kat.on('end', () => {
      assert.throws(() => {
        kat.add('whatever');
      }, /Cannot add/);
      done();
    });
    kat.resume();
  });
});
