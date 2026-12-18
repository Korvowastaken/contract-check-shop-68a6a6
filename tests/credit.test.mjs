import test from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
test('credit wording regex present', () => {
  assert.match(readFileSync(new URL('../app/logic.mjs', import.meta.url), 'utf8'), /next time/);
});
