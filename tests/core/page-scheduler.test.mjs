// The audit's page scheduler, with a fake browser: pages load ahead, checks keep their order, and nothing loads past a
// state whose recipe has not run (the recipe may change what the app's server returns).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PageScheduler } from '../../skills/ui-evaluator/scripts/lib/browser/pages.mjs';

const tick = () => new Promise((r) => { setTimeout(r, 2); });

function fakeSession(log) {
  return {
    async prepare(spec) {
      log.push(`load ${spec.key}`);
      await tick();
      const pg = { ps: spec, ok: true, async close() { log.push(`close ${spec.key}`); } };
      const finish = async () => {
        if (spec.stateCfg?.actions?.length) log.push(`recipe ${spec.key}`);
        return pg;
      };
      finish.close = pg.close;
      return finish;
    },
    async restore() {},
  };
}

async function audit(specs, stopAfter = Infinity) {
  const log = [];
  const scheduler = new PageScheduler(fakeSession(log));
  const client = scheduler.client('check');
  const run = (async () => {
    let n = 0;
    for await (const pg of scheduler.pages(client, specs)) {
      log.push(`check ${pg.ps.key}`);
      await tick();
      n += 1;
      if (n >= stopAfter) break;
    }
  })();
  await scheduler.drive(new Map([[client, run]]));
  return log;
}

const plain = (key) => ({ key });
const recipe = (key) => ({ key, stateCfg: { actions: [{ action: 'click' }] } });

test('the next pages load before the current one is checked, and every page is checked in order', async () => {
  const log = await audit(['a', 'b', 'c', 'd'].map(plain));
  assert.ok(log.indexOf('load b') < log.indexOf('check a'));
  assert.deepEqual(log.filter((x) => x.startsWith('check')), ['check a', 'check b', 'check c', 'check d']);
  assert.equal(log.filter((x) => x.startsWith('load')).length, 4, 'each page loads once');
});

test('no page loads past a recipe that has not run', async () => {
  const log = await audit([plain('a'), recipe('b'), plain('c'), plain('d')]);
  assert.ok(log.indexOf('load b') < log.indexOf('check a'), 'the state itself may load early');
  assert.ok(log.indexOf('check a') < log.indexOf('recipe b'), 'its recipe waits for its turn');
  assert.ok(log.indexOf('recipe b') < log.indexOf('load c'));
});

test('pages loaded ahead are closed when the check stops early', async () => {
  const log = await audit(['a', 'b', 'c', 'd'].map(plain), 1);
  for (const key of log.filter((x) => x.startsWith('load')).map((x) => x.slice(5))) assert.ok(log.includes(`close ${key}`), key);
});
