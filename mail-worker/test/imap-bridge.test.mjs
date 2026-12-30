import assert from 'node:assert/strict';
import test from 'node:test';
import imapBridgeService, {
	buildBridgeMessage,
	normalizeImapBridgeConfig,
	quoteImap
} from '../src/service/imap-bridge-service.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function fakeSocket({ loginFails = false } = {}) {
	let controller;
	const writes = [];
	let appendLiteralPending = false;
	const readable = new ReadableStream({
		start(c) {
			controller = c;
			controller.enqueue(encoder.encode('* OK Stalwart ready\r\n'));
		}
	});
	const writable = new WritableStream({
		write(chunk) {
			const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
			writes.push(bytes.slice());
			const text = decoder.decode(bytes);
			const tag = text.match(/^(A\d+) /)?.[1];
			if (tag && text.includes(' LOGIN ')) {
				controller.enqueue(encoder.encode(loginFails
					? '* NO Authentication failed\r\n'
					: `${tag} OK LOGIN completed\r\n`));
			} else if (tag && text.includes(' CAPABILITY')) {
				controller.enqueue(encoder.encode(`* CAPABILITY IMAP4rev2 APPEND\r\n${tag} OK CAPABILITY completed\r\n`));
			} else if (tag && text.includes(' APPEND ')) {
				appendLiteralPending = true;
				controller.enqueue(encoder.encode('+ Ready for literal data\r\n'));
			} else if (appendLiteralPending && text === '\r\n') {
				appendLiteralPending = false;
				controller.enqueue(encoder.encode('A002 OK APPEND completed\r\n'));
			} else if (tag && text.includes(' LOGOUT')) {
				controller.enqueue(encoder.encode(`* BYE Logging out\r\n${tag} OK LOGOUT completed\r\n`));
			}
		}
	});
	return {
		socket: {
			readable,
			writable,
			opened: Promise.resolve({}),
			async close() {}
		},
		writes
	};
}

const config = {
	host: 'imap.example.com',
	port: 993,
	username: 'admin@example.com',
	password: 'app_secret',
	mailbox: 'INBOX'
};

test('normalizes a valid IMAP bridge config and rejects unsafe values', () => {
	assert.deepEqual(normalizeImapBridgeConfig(config), config);
	assert.equal(normalizeImapBridgeConfig({ ...config, password: ' app_secret ' }).password, 'app_secret');
	assert.throws(() => normalizeImapBridgeConfig({ ...config, port: 143 }), /993/);
	assert.throws(() => normalizeImapBridgeConfig({ ...config, host: '127.0.0.1' }), /host/);
	assert.throws(() => normalizeImapBridgeConfig({ ...config, password: 'bad\r\npassword' }), /password/);
});

test('quotes IMAP strings and preserves the original recipient', () => {
	assert.equal(quoteImap('a"b\\c'), '"a\\"b\\\\c"');
	const message = buildBridgeMessage(encoder.encode('Subject: Hi\r\n\r\nBody'), 'random@example.com');
	assert.equal(
		decoder.decode(message),
		'Delivered-To: random@example.com\r\nX-Cloud-Mail-Recipient: random@example.com\r\nSubject: Hi\r\n\r\nBody'
	);
});

test('encrypts the app password before storage', async () => {
	const env = { jwt_secret: 'test-secret-for-imap-bridge' };
	const encrypted = await imapBridgeService.encryptPassword(env, 'app_secret');
	assert.match(encrypted, /^enc:v1:/);
	assert.equal(encrypted.includes('app_secret'), false);
	assert.equal(await imapBridgeService.decryptPassword(env, encrypted), 'app_secret');
});

test('tests login over the IMAP protocol', async () => {
	const { socket, writes } = fakeSocket();
	await imapBridgeService.test(config, () => socket);
	const commands = writes.map(bytes => decoder.decode(bytes)).join('');
	assert.match(commands, /A001 LOGIN "admin@example\.com" "app_secret"/);
	assert.doesNotMatch(commands, /CAPABILITY/);
	assert.match(commands, /A002 LOGOUT/);
});

test('reports an untagged NO as an IMAP login failure', async () => {
	const { socket } = fakeSocket({ loginFails: true });
	await assert.rejects(
		imapBridgeService.test(config, () => socket),
		/IMAP login failed: \* NO Authentication failed/
	);
});

test('appends the exact raw message literal', async () => {
	const { socket, writes } = fakeSocket();
	const raw = encoder.encode('From: sender@example.net\r\nSubject: Test\r\n\r\nHello\r\n');
	await imapBridgeService.append(config, raw, 'random@example.com', () => socket);
	const appendCommand = decoder.decode(writes[1]);
	const literal = writes[2];
	const expected = buildBridgeMessage(raw, 'random@example.com');
	assert.equal(appendCommand, `A002 APPEND "INBOX" {${expected.length}}\r\n`);
	assert.deepEqual(literal, expected);
	assert.equal(decoder.decode(writes[3]), '\r\n');
});
