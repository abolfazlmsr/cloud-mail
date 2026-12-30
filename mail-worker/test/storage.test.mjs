import assert from 'node:assert/strict';
import test from 'node:test';
import { isObjectNotFound } from '../src/utils/storage-errors.js';

test('recognizes S3 missing-object errors for KV fallback', () => {
	assert.equal(isObjectNotFound({ name: 'NoSuchKey' }), true);
	assert.equal(isObjectNotFound({ Code: 'NotFound' }), true);
	assert.equal(isObjectNotFound({ $metadata: { httpStatusCode: 404 } }), true);
	assert.equal(isObjectNotFound({ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }), false);
	assert.equal(isObjectNotFound(new Error('network failed')), false);
});
