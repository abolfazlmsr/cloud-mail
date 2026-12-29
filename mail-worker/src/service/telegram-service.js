import orm from '../entity/orm';
import email from '../entity/email';
import settingService from './setting-service';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
dayjs.extend(utc);
dayjs.extend(timezone);
import { and, desc, eq, ne } from 'drizzle-orm';
import jwtUtils from '../utils/jwt-utils';
import emailMsgTemplate from '../template/email-msg';
import emailTextTemplate from '../template/email-text';
import emailHtmlTemplate from '../template/email-html';
import domainUtils from "../utils/domain-uitls";
import proxyService from './proxy-service';
import { parseTelegramCommand, escapeTelegramHtml } from '../utils/random-address';
import { emailConst, isDel, settingConst } from '../const/entity-const';

const telegramService = {

	async getEmailContent(c, params, nonce) {

		const { token } = params

		const result = await jwtUtils.verifyToken(c, token);

		if (!result) {
			return emailTextTemplate('Access denied')
		}

		const emailRow = await orm(c).select().from(email).where(eq(email.emailId, result.emailId)).get();

		if (emailRow) {

			if (emailRow.content) {
				// Telegram 网页预览：外链图改成 /proxy?url=，避免暴露打开者 IP。
				const html = await proxyService.rewriteHtml(c, emailRow.content, emailRow.emailId);
				return emailHtmlTemplate(html || '', nonce)
			} else {
				return emailTextTemplate(emailRow.text || '')
			}

		} else {
			return emailTextTemplate('The email does not exist')
		}

	},

	async sendEmailToBot(c, email) {

		const { tgBotToken, tgChatId, customDomain, tgMsgTo, tgMsgFrom, tgMsgText } = await settingService.query(c);

		const tgChatIds = tgChatId.split(',');

		const jwtToken = await jwtUtils.generateToken(c, { emailId: email.emailId })

		const webAppUrl = customDomain ? `${domainUtils.toOssDomain(customDomain)}/api/telegram/getEmail/${jwtToken}` : 'https://www.cloudflare.com/404'
		const inlineKeyboard = [
			[
				{
					text: 'View',
					web_app: { url: webAppUrl }
				}
			]
		];

		if (email.code) {
			inlineKeyboard.push([
				{
					text: email.code,
					copy_text: { text: email.code }
				}
			]);
		}

		await Promise.all(tgChatIds.map(async chatId => {
			try {
				const res = await fetch(`https://api.telegram.org/bot${tgBotToken}/sendMessage`, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json'
					},
					body: JSON.stringify({
						chat_id: chatId,
						parse_mode: 'HTML',
						text: emailMsgTemplate(email, tgMsgTo, tgMsgFrom, tgMsgText),
						reply_markup: {
							inline_keyboard: inlineKeyboard
						}
					})
				});
				if (!res.ok) {
					console.error(`转发 Telegram 失败 status: ${res.status} response: ${await res.text()}`);
				}
			} catch (e) {
				console.error(`转发 Telegram 失败:`, e.message);
			}
		}));

	}

	,

	async sendText(c, chatId, text) {
		const { tgBotToken } = await settingService.query(c);
		const res = await fetch(`https://api.telegram.org/bot${tgBotToken}/sendMessage`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ chat_id: chatId, parse_mode: 'HTML', text })
		});
		if (!res.ok) throw new Error(`Telegram sendMessage failed: ${res.status}`);
	},

	async handleUpdate(c, update, secretHeader) {
		const setting = await settingService.query(c);
		if (setting.tgBotStatus !== settingConst.tgBotStatus.OPEN || !setting.tgBotToken || !setting.tgWebhookSecret) {
			return false;
		}
		if (!secretHeader || secretHeader !== setting.tgWebhookSecret) return false;
		const message = update?.message;
		const chatId = String(message?.chat?.id || '');
		const allowed = String(setting.tgChatId || '').split(',').map(id => id.trim()).filter(Boolean);
		if (!chatId || !allowed.includes(chatId)) return false;
		const parsed = parseTelegramCommand(message?.text || '');
		if (!parsed) return true;

		const { default: accountService } = await import('./account-service');
		const { default: userService } = await import('./user-service');
		const admin = await userService.selectByEmail(c, c.env.admin);
		if (!admin) throw new Error('Admin user not found');

		try {
			if (['start', 'help'].includes(parsed.command)) {
				await this.sendText(c, chatId, [
					'<b>Cloud Mail bot</b>',
					'/new [domain] — create a random address',
					'/list — list addresses',
					'/delete email@example.com — delete an address',
					'/recent [count] — recent received emails',
					'/codes [count] — recent verification codes'
				].join('\n'));
			} else if (parsed.command === 'new') {
				const account = await accountService.addRandom(c, { domain: parsed.args[0] }, admin.userId, true);
				await this.sendText(c, chatId, `✅ <code>${escapeTelegramHtml(account.email)}</code>`);
			} else if (parsed.command === 'list') {
				const accounts = await accountService.listByUser(c, admin.userId, 100);
				await this.sendText(c, chatId, accounts.length
					? accounts.map((item, index) => `${index + 1}. <code>${escapeTelegramHtml(item.email)}</code>`).join('\n')
					: 'No addresses found.');
			} else if (parsed.command === 'delete') {
				if (!parsed.args[0]) throw new Error('Usage: /delete email@example.com');
				const account = await accountService.deleteByEmail(c, parsed.args[0], admin.userId);
				await this.sendText(c, chatId, `🗑 Deleted <code>${escapeTelegramHtml(account.email)}</code>`);
			} else if (['recent', 'codes'].includes(parsed.command)) {
				const size = Math.min(20, Math.max(1, Number(parsed.args[0]) || 10));
				const conditions = [
					eq(email.userId, admin.userId),
					eq(email.isDel, isDel.NORMAL),
					eq(email.type, emailConst.type.RECEIVE)
				];
				if (parsed.command === 'codes') conditions.push(ne(email.code, ''));
				const rows = await orm(c).select().from(email).where(and(...conditions))
					.orderBy(desc(email.emailId)).limit(size).all();
				await this.sendText(c, chatId, rows.length ? rows.map(row => {
					const code = row.code ? `\nCode: <code>${escapeTelegramHtml(row.code)}</code>` : '';
					return `<b>${escapeTelegramHtml(row.subject || '(no subject)')}</b>\nFrom: ${escapeTelegramHtml(row.senderEmail || row.sendEmail || '')}\nTo: ${escapeTelegramHtml(row.toEmail || '')}${code}`;
				}).join('\n\n') : 'No emails found.');
			} else {
				await this.sendText(c, chatId, 'Unknown command. Send /help');
			}
		} catch (error) {
			await this.sendText(c, chatId, `⚠️ ${escapeTelegramHtml(error.message || 'Command failed')}`);
		}
		return true;
	}

}

export default telegramService
