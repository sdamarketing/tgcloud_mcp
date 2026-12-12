import test from 'node:test';
import assert from 'node:assert/strict';
import { maskSecrets } from '../dist/utils.js';
import {
  moduleTargetSchema,
  payloadSchema,
  projectNameSchema,
  pushFilesSchema,
  runModuleSchema,
} from '../dist/schemas.js';

test('maskSecrets hides CLI, Bot API and named tokens', () => {
  assert.equal(maskSecrets('app12345:abcdefghijklmnopqrstuvwxyz123456'), '***');
  assert.equal(maskSecrets('prefix app12345:abc_-XYZ suffix'), 'prefix *** suffix');
  assert.equal(maskSecrets('123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), '***');
  assert.equal(maskSecrets('token=supersecretvalue'), 'token=***');
  assert.equal(maskSecrets('prefix app12345:abcdef suffix'), 'prefix *** suffix');
});

test('push files reject option injection and traversal', () => {
  for (const value of ['--force', '../outside', 'lib/../../outside', '/tmp/file', 'C:\\tmp\\file', './file']) {
    assert.equal(pushFilesSchema.safeParse([value]).success, false, value);
  }
  assert.equal(pushFilesSchema.safeParse(Array(129).fill('handlers/message')).success, false);
  assert.equal(pushFilesSchema.safeParse(['handlers/message', 'tgcloud/lib/cart.js', 'dist/']).success, true);
});

test('module paths enforce layout and reject traversal', () => {
  for (const value of ['lib/../../outside', 'handlers/../x', 'handlers/a/b', 'endpoints/1bad', 'lib//empty', '-x']) {
    assert.equal(moduleTargetSchema.safeParse(value).success, false, value);
  }
  for (const value of ['handlers/message', 'endpoints/getProfile', 'lib/cart', 'lib/shop/cart']) {
    assert.equal(moduleTargetSchema.safeParse(value).success, true, value);
  }
  assert.equal(runModuleSchema.safeParse('lib/cart').success, false);
  assert.equal(runModuleSchema.safeParse('handlers/message').success, true);
});

test('payloads must be bounded JSON5 objects', () => {
  assert.equal(payloadSchema.safeParse('--ctx').success, false);
  assert.equal(payloadSchema.safeParse('[]').success, false);
  assert.equal(payloadSchema.safeParse(`{ value: "${'x'.repeat(1_048_576)}` ).success, false);
  assert.equal(payloadSchema.safeParse('{ chat: { id: 1 } }').success, true);
});

test('project names remain bounded and cannot be paths', () => {
  assert.equal(projectNameSchema.safeParse('my-bot').success, true);
  assert.equal(projectNameSchema.safeParse('../bot').success, false);
  assert.equal(projectNameSchema.safeParse('a'.repeat(101)).success, false);
});
