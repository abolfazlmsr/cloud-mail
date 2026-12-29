import test from 'node:test';
import assert from 'node:assert/strict';
import { randomPrefix, parseTelegramCommand, escapeTelegramHtml } from '../src/utils/random-address.js';

test('randomPrefix uses requested length and safe alphabet', () => {
	const value = randomPrefix(12, (array) => array.fill(0));
	assert.equal(value, 'aaaaaaaaaaaa');
	assert.match(randomPrefix(20), /^[a-z0-9]{20}$/);
});

test('parseTelegramCommand handles bot suffix and arguments', () => {
	assert.deepEqual(parseTelegramCommand('/new@CloudMailBot example.com'), {
		command: 'new',
		args: ['example.com'],
		argText: 'example.com'
	});
	assert.equal(parseTelegramCommand('hello'), null);
});

test('escapeTelegramHtml escapes markup', () => {
	assert.equal(escapeTelegramHtml('<b>&</b>'), '&lt;b&gt;&amp;&lt;/b&gt;');
});
