const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function randomPrefix(length = 12, randomValues = (array) => crypto.getRandomValues(array)) {
	const size = Math.max(1, Math.min(64, Number(length) || 12));
	const bytes = new Uint8Array(size);
	randomValues(bytes);
	return Array.from(bytes, byte => ALPHABET[byte % ALPHABET.length]).join('');
}

export function parseTelegramCommand(text = '') {
	const trimmed = String(text).trim();
	if (!trimmed.startsWith('/')) return null;
	const [rawCommand, ...args] = trimmed.split(/\s+/);
	const command = rawCommand.slice(1).split('@')[0].toLowerCase();
	return { command, args, argText: args.join(' ') };
}

export function escapeTelegramHtml(value = '') {
	return String(value)
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;');
}
