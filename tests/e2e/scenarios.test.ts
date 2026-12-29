import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScenarios } from '../../scripts/simulate';

test('all five simulation scenarios pass at scaled volume', async () => {
  const results = await runScenarios(200);
  for (const r of results) assert.equal(r.pass, true, `${r.name}: ${JSON.stringify(r.metrics)}`);
  assert.equal(results.length, 5);
});
