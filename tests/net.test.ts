import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Net } from '../src/lab/net.ts';
import { Rng } from './prop.ts';

test('the simulated network converges through loss, partitions and collection (60 runs)', () => {
  let collected = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const rng = new Rng(seed);
    const net = new Net(4, seed);
    net.latency = rng.int(900);
    net.loss = rng.next() * 0.5;
    for (let i = 0; i < 80; i++) {
      const { doc, undo } = net.stations[rng.int(4)];
      if (rng.chance(0.6) || doc.length < 3) doc.insert(rng.int(doc.length + 1), 'abc'.slice(rng.int(3)));
      else if (rng.chance(0.7)) doc.delete(rng.int(doc.length - 1), 1);
      else if (rng.chance(0.5)) undo.undo();
      else doc.format(rng.int(doc.length - 1), 1, 'bold', 'on');
      if (rng.chance(0.1)) net.toggle(rng.int(2), 2 + rng.int(2));
      if (rng.chance(0.05)) net.isolate([[0, 1], [2, 3]]);
      if (rng.chance(0.1)) for (const r of net.collect()) collected += r ?? 0;
      net.tick(rng.int(400));
    }
    net.cuts.clear();
    assert.ok(net.settle(), `seed ${seed} did not settle`);
    assert.deepEqual(net.loom.spans(), net.stations[0].doc.spans());
    assert.deepEqual(net.loom.checkout(net.versionAt(net.wefts.length)), net.loom.spans());
  }
  assert.ok(collected > 0);
});

test('a partition stops traffic and the two halves merge when it heals', () => {
  const net = new Net(4, 3);
  net.stations[0].doc.insert(0, 'base');
  assert.ok(net.settle());
  net.isolate([[0, 1], [2, 3]]);
  net.stations[0].doc.insert(4, ' left');
  net.stations[2].doc.insert(4, ' right');
  for (let i = 0; i < 100; i++) net.tick(50);
  assert.equal(net.stations[1].doc.text(), 'base left');
  assert.equal(net.stations[3].doc.text(), 'base right');
  net.cuts.clear();
  assert.ok(net.settle());
  assert.equal(net.stations[3].doc.text(), 'base left right');
});
