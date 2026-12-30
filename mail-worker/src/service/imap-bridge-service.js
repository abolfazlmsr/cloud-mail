import BizError from '../error/biz-error.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ENCRYPTED_PREFIX = 'enc:v1:';
const DEFAULT_TIMEOUT_MS = 15000;
const APPEND_TIMEOUT_MS = 30000;

function bytesToBase64Url(bytes) {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(value) {
	const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
	const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
	const binary = atob(padded);
	return Uint8Array.from(binary, char => char.charCodeAt(0));
}

async function encryptionKey(env) {
	const secret = env?.jwt_secret;
	if (!secret) {
		throw new BizError('JWT secret is not configured', 500);
	}
	const keyMaterial = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		'HKDF',
		false,
		['deriveKey']
	);
	return crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: encoder.encode('cloud-mail-imap-bridge'),
			info: encoder.encode('imap-app-password-v1')
		},
		keyMaterial,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt']
	);
}

export function quoteImap(value) {
	const text = String(value ?? '');
	if (/[\0\r\n]/.test(text)) {
		throw new BizError('Invalid IMAP value');
	}
	return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function normalizeImapBridgeConfig(input = {}, { requirePassword = true } = {}) {
	const host = String(input.imapBridgeHost ?? input.host ?? '').trim().toLowerCase();
	const port = Number(input.imapBridgePort ?? input.port ?? 993);
	const username = String(input.imapBridgeUsername ?? input.username ?? '').trim();
	const password = String(input.imapBridgePassword ?? input.password ?? '').trim();
	const mailbox = String(input.imapBridgeMailbox ?? input.mailbox ?? 'INBOX').trim() || 'INBOX';

	if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) {
		throw new BizError('Invalid IMAP host');
	}
	if (port !== 993) {
		throw new BizError('IMAP bridge port must be 993');
	}
	if (!username || username.length > 320 || /[\0\r\n]/.test(username)) {
		throw new BizError('Invalid IMAP username');
	}
	if (requirePassword && !password) {
		throw new BizError('IMAP app password is required');
	}
	if (password && /[\0\r\n]/.test(password)) {
		throw new BizError('Invalid IMAP app password');
	}
	if (!mailbox || mailbox.length > 255 || /[\0\r\n]/.test(mailbox)) {
		throw new BizError('Invalid IMAP mailbox');
	}

	return { host, port, username, password, mailbox };
}

export function buildBridgeMessage(rawBytes, recipient) {
	const raw = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
	const safeRecipient = String(recipient || '').trim();
	if (!safeRecipient || /[\0\r\n]/.test(safeRecipient)) return raw;
	const prefix = encoder.encode(`Delivered-To: ${safeRecipient}\r\nX-Cloud-Mail-Recipient: ${safeRecipient}\r\n`);
	const message = new Uint8Array(prefix.length + raw.length);
	message.set(prefix, 0);
	message.set(raw, prefix.length);
	return message;
}

class ImapConnection {
	constructor(socket) {
		this.socket = socket;
		this.reader = socket.readable.getReader();
		this.writer = socket.writable.getWriter();
		this.buffer = new Uint8Array(0);
		this.tagNumber = 0;
	}

	async readLine(timeoutMs = DEFAULT_TIMEOUT_MS) {
		const deadline = Date.now() + timeoutMs;
		while (true) {
			const newline = this.buffer.indexOf(10);
			if (newline >= 0) {
				const lineBytes = this.buffer.slice(0, newline + 1);
				this.buffer = this.buffer.slice(newline + 1);
				return decoder.decode(lineBytes).replace(/\r?\n$/, '');
			}

			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new Error('IMAP response timed out');

			let timer;
			const timeout = new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error('IMAP response timed out')), remaining);
			});
			let result;
			try {
				result = await Promise.race([this.reader.read(), timeout]);
			} finally {
				clearTimeout(timer);
			}
			if (result.done) throw new Error('IMAP connection closed');
			const next = new Uint8Array(this.buffer.length + result.value.length);
			next.set(this.buffer, 0);
			next.set(result.value, this.buffer.length);
			this.buffer = next;
		}
	}

	async write(data) {
		await this.writer.write(typeof data === 'string' ? encoder.encode(data) : data);
	}

	nextTag() {
		this.tagNumber += 1;
		return `A${String(this.tagNumber).padStart(3, '0')}`;
	}

	async readTagged(tag, timeoutMs = DEFAULT_TIMEOUT_MS, { failOnUntaggedNo = false, failureLabel = 'IMAP command failed' } = {}) {
		while (true) {
			const line = await this.readLine(timeoutMs);
			if (line.startsWith(`${tag} `)) return line;
			if (failOnUntaggedNo && /^\* NO\b/i.test(line)) {
				throw new Error(`${failureLabel}: ${line}`);
			}
			if (/^\* BYE\b/i.test(line)) throw new Error(`IMAP server closed the connection: ${line}`);
		}
	}

	async command(text, timeoutMs = DEFAULT_TIMEOUT_MS, options = {}) {
		const tag = this.nextTag();
		await this.write(`${tag} ${text}\r\n`);
		const line = await this.readTagged(tag, timeoutMs, options);
		if (!new RegExp(`^${tag} OK\\b`, 'i').test(line)) {
			throw new Error(`${options.failureLabel || 'IMAP command failed'}: ${line}`);
		}
		return line;
	}

	async login(config) {
		const greeting = await this.readLine();
		if (!/^\* (OK|PREAUTH)\b/i.test(greeting)) {
			throw new Error(`Unexpected IMAP greeting: ${greeting}`);
		}
		await this.command(
			`LOGIN ${quoteImap(config.username)} ${quoteImap(config.password)}`,
			DEFAULT_TIMEOUT_MS,
			{ failOnUntaggedNo: true, failureLabel: 'IMAP login failed' }
		);
	}

	async append(config, message) {
		const tag = this.nextTag();
		await this.write(`${tag} APPEND ${quoteImap(config.mailbox)} {${message.length}}\r\n`);
		while (true) {
			const line = await this.readLine(APPEND_TIMEOUT_MS);
			if (line.startsWith('+')) break;
			if (line.startsWith(`${tag} `)) {
				throw new Error(`IMAP APPEND was rejected: ${line}`);
			}
			if (/^\* BYE\b/i.test(line)) throw new Error(`IMAP server closed the connection: ${line}`);
		}
		await this.write(message);
		await this.write('\r\n');
		const result = await this.readTagged(tag, APPEND_TIMEOUT_MS);
		if (!new RegExp(`^${tag} OK\\b`, 'i').test(result)) {
			throw new Error(`IMAP APPEND failed: ${result}`);
		}
		return result;
	}

	async close() {
		try {
			await this.command('LOGOUT', 5000);
		} catch {
			// The useful operation has already finished or failed; closing is best effort.
		}
		try { this.reader.releaseLock(); } catch {}
		try { this.writer.releaseLock(); } catch {}
		try { await this.socket.close(); } catch {}
	}
}

async function openConnection(config, socketFactory) {
	let connect = socketFactory;
	if (!connect) {
		({ connect } = await import('cloudflare:sockets'));
	}
	const socket = connect(
		{ hostname: config.host, port: config.port },
		{ secureTransport: 'on', allowHalfOpen: false }
	);
	if (socket.opened) {
		let timer;
		try {
			await Promise.race([
				socket.opened,
				new Promise((_, reject) => {
					timer = setTimeout(() => reject(new Error('IMAP connection timed out')), DEFAULT_TIMEOUT_MS);
				})
			]);
		} catch (error) {
			try { await socket.close(); } catch {}
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}
	return new ImapConnection(socket);
}

const imapBridgeService = {
	async encryptSecret(env, password) {
		if (!password) return '';
		if (password.startsWith(ENCRYPTED_PREFIX)) return password;
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const cipher = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv },
			await encryptionKey(env),
			encoder.encode(password)
		);
		return `${ENCRYPTED_PREFIX}${bytesToBase64Url(iv)}:${bytesToBase64Url(new Uint8Array(cipher))}`;
	},

	async decryptSecret(env, storedPassword) {
		if (!storedPassword) return '';
		if (!storedPassword.startsWith(ENCRYPTED_PREFIX)) return storedPassword;
		const [ivText, cipherText] = storedPassword.slice(ENCRYPTED_PREFIX.length).split(':');
		if (!ivText || !cipherText) throw new Error('Stored secret is damaged');
		const plain = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: base64UrlToBytes(ivText) },
			await encryptionKey(env),
			base64UrlToBytes(cipherText)
		);
		return decoder.decode(plain);
	},

	async encryptPassword(env, password) {
		return this.encryptSecret(env, password);
	},

	async decryptPassword(env, storedPassword) {
		return this.decryptSecret(env, storedPassword);
	},

	async configFromSetting(env, setting) {
		return normalizeImapBridgeConfig({
			host: setting.imapBridgeHost,
			port: setting.imapBridgePort,
			username: setting.imapBridgeUsername,
			password: await this.decryptPassword(env, setting.imapBridgePassword),
			mailbox: setting.imapBridgeMailbox
		});
	},

	async test(config, socketFactory) {
		const normalized = normalizeImapBridgeConfig(config);
		const connection = await openConnection(normalized, socketFactory);
		try {
			await connection.login(normalized);
			return true;
		} finally {
			await connection.close();
		}
	},

	async append(config, rawBytes, recipient, socketFactory) {
		const normalized = normalizeImapBridgeConfig(config);
		const message = buildBridgeMessage(rawBytes, recipient);
		const connection = await openConnection(normalized, socketFactory);
		try {
			await connection.login(normalized);
			return await connection.append(normalized, message);
		} finally {
			await connection.close();
		}
	}
};

export default imapBridgeService;
