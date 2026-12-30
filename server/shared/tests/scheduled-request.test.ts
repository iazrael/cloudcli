import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Request } from 'express';
import { readScheduledOptions, requireAuthenticatedUserId } from '@/shared/utils.js';

test('scheduled row options require a JSON object; malformed optional fields do not poison dispatch', () => {
  for (const raw of ['', 'bad', '[1]', 'null', '12', '"text"']) assert.deepEqual(readScheduledOptions(raw), {});
  assert.deepEqual(readScheduledOptions('{"x":{"y":1}}'), { x: { y: 1 } });
});

test('scheduled REST reads the authenticated id, never an id supplied in the request body', () => {
  const req = (user?: {id?: string|number}) => ({user, body:{userId:99}} as unknown as Request);
  assert.equal(requireAuthenticatedUserId(req({id:'7'})),7);
  for (const bad of [req(),req({id:'not a number'}),req({id:1.1})]) {
    assert.throws(() => requireAuthenticatedUserId(bad), {code:'USER_REQUIRED',statusCode:401});
  }
});
