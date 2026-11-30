import { addressparser, flattenAddressGroups } from './address.js'
import type { MessageAttachment, MessageHeaders } from './message.js'
import { Message } from './message.js'
import { SMTPError, SMTPErrorStates } from './error.js'
import { getSession, type SmtpSession } from './smtp-session.js'
import type { SMTPConnectionOptions } from './connection.js'
import { SMTPConnection, SMTPState } from './connection.js'

export type MessageCallback<T = Message | MessageHeaders> = <
	U extends Error | null,
	V extends (U extends Error ? T : Message),
>(
	err: U,
	msg: V
) => void

export interface MessageStack {
	callback: MessageCallback
	message: Message
	attachment: MessageAttachment
	text: string
	returnPath?: string
	from: string
	to: ReturnType<typeof addressparser>
	cc: string[]
	bcc: string[]
}

function isUnsupportedAuthError(err: Error) {
	return (
		err instanceof SMTPError && err.code === SMTPErrorStates.AUTHNOTSUPPORTED
	)
}

function shouldCloseSetupSessionWhenIdle(err: Error) {
	return (
		err instanceof SMTPError &&
		(err.code === SMTPErrorStates.AUTHFAILED ||
			err.code === SMTPErrorStates.BADRESPONSE)
	)
}

export class SMTPClient {
	public readonly smtp: SMTPConnection
	public readonly queue: MessageStack[] = []

	protected sending = false
	protected ready = false
	protected timer: NodeJS.Timeout | null = null
	private waitingForQuitToFinish = false
	private retiringSetupSession = false

	constructor(server: Partial<SMTPConnectionOptions>) {
		this.smtp = new SMTPConnection(server)
		this.smtp.on('close', () => {
			if (this.timer != null) {
				clearTimeout(this.timer)
				this.timer = null
			}
			if (this.waitingForQuitToFinish) this.resumeQueueAfterQuit()
		})
	}

	/** Close the current connection. A later send reconnects automatically. */
	public close(): void {
		this.smtp.close()
	}

	public send<T extends Message | MessageHeaders>(
		msg: T,
		callback: MessageCallback<T>
	): void {
		const message =
			msg instanceof Message
				? msg
				: this._canMakeMessage(msg)
					? new Message(msg)
					: null

		if (message == null) {
			callback(new Error('message is not a valid Message instance'), msg)
			return
		}

		const { isValid, validationError } = message.checkValidity()

		if (isValid) {
			const stack = this.createMessageStack(message, callback)
			if (stack.to.length === 0) {
				return callback(new Error('No recipients found in message'), msg)
			}
			this.queue.push(stack)
			this._poll()
		} else {
			callback(new Error(validationError), msg)
		}
	}

	public sendAsync<T extends Message | MessageHeaders>(msg: T) {
		return new Promise<Message | MessageHeaders>((resolve, reject) => {
			this.send(msg, (err, message) => {
				if (err != null) {
					reject(err)
				} else {
					resolve(message)
				}
			})
		})
	}

	public createMessageStack(
		message: Message,
		callback: MessageCallback = function () {
			/* ø */
		}
	) {
		const [{ address: from }] = addressparser(message.header.from)
		const stack = {
			message,
			to: [] as ReturnType<typeof addressparser>,
			from,
			callback: callback.bind(this),
		} as MessageStack

		const {
			header: { to, cc, bcc, 'return-path': returnPath },
		} = message

		if ((typeof to === 'string' || Array.isArray(to)) && to.length > 0) {
			stack.to = flattenAddressGroups(addressparser(to))
		}

		if ((typeof cc === 'string' || Array.isArray(cc)) && cc.length > 0) {
			stack.to = stack.to.concat(
				flattenAddressGroups(addressparser(cc)).filter(
					(x) => stack.to.some((y) => y.address === x.address) === false
				)
			)
		}

		if ((typeof bcc === 'string' || Array.isArray(bcc)) && bcc.length > 0) {
			stack.to = stack.to.concat(
				flattenAddressGroups(addressparser(bcc)).filter(
					(x) => stack.to.some((y) => y.address === x.address) === false
				)
			)
		}

		if (typeof returnPath === 'string' && returnPath.length > 0) {
			const parsedReturnPath = addressparser(returnPath)
			if (parsedReturnPath.length > 0) {
				const [{ address: returnPathAddress }] = parsedReturnPath
				stack.returnPath = returnPathAddress
			}
		}

		return stack
	}

	private resumeQueueAfterQuit() {
		// Defer reconnecting so the old QUIT callback can't close the new connection.
		queueMicrotask(() => {
			if (!this.waitingForQuitToFinish) return
			this.waitingForQuitToFinish = false
			this._poll()
		})
	}

	protected _poll() {
		if (
			this.sending ||
			this.waitingForQuitToFinish ||
			this.retiringSetupSession
		)
			return

		if (this.timer != null) {
			clearTimeout(this.timer)
		}

		const state = this.smtp.state()
		if (this.queue.length) {
			const needsConnection = state === SMTPState.NOTCONNECTED
			const canReuseConnection = state === SMTPState.CONNECTED && this.ready
			if (!needsConnection && !canReuseConnection) return

			const delivery = this.queue.shift()!
			this.sending = true
			if (needsConnection) this._connect(delivery)
			else this._sendmail(delivery)
		}
		// Give new mail one second to arrive before closing an idle connection.
		else if (state === SMTPState.CONNECTED) {
			this.timer = setTimeout(() => {
				this.timer = null
				this.waitingForQuitToFinish = true
				this.ready = false
				this.smtp.quit()
			}, 1000)
		}
	}

	protected _connect(stack: MessageStack) {
		this.ready = false
		this.smtp.connect((err) => {
			if (err) return this._senddone(err, stack)
			const session = getSession(this.smtp)
			const done = (err?: Error | null) => this.finishSetup(stack, session, err)
			if (this.smtp.authorized()) this.smtp.ehlo_or_helo_if_needed(done)
			else this.smtp.login(done)
		})
	}

	private finishSetup(
		stack: MessageStack,
		session: SmtpSession | undefined,
		err?: Error | null
	) {
		if (!err) {
			if (
				session !== getSession(this.smtp) ||
				this.smtp.state() !== SMTPState.CONNECTED
			)
				return this._senddone(
					SMTPError.create(
						'connection closed during setup',
						SMTPErrorStates.CONNECTIONCLOSED
					),
					stack
				)
			this.ready = true
			return this._sendmail(stack)
		}

		if (isUnsupportedAuthError(err)) session?.close()
		if (!session || !shouldCloseSetupSessionWhenIdle(err))
			return this._senddone(err, stack)
		this.retiringSetupSession = true
		try {
			this._senddone(err, stack)
		} finally {
			session.closeWhenIdle(() => {
				this.retiringSetupSession = false
				this._poll()
			})
		}
	}

	protected _canMakeMessage(msg: MessageHeaders) {
		return (
			msg.from &&
			(msg.to || msg.cc || msg.bcc) &&
			(msg.text !== undefined || this._containsInlinedHtml(msg.attachment))
		)
	}

	protected _containsInlinedHtml(
		attachment?: MessageAttachment | MessageAttachment[]
	) {
		if (Array.isArray(attachment)) {
			return attachment.some((att) => {
				return this._isAttachmentInlinedHtml(att)
			})
		} else {
			return this._isAttachmentInlinedHtml(attachment)
		}
	}

	protected _isAttachmentInlinedHtml(attachment?: MessageAttachment) {
		return (
			(attachment &&
				(attachment.data || attachment.path) &&
				attachment.alternative === true) ||
			false
		)
	}

	protected _sendsmtp(stack: MessageStack, next: (msg: MessageStack) => void) {
		const session = getSession(this.smtp)
		return (err?: Error | null) => {
			// Never continue or reset an envelope on a replacement connection.
			if (session !== getSession(this.smtp)) {
				return this._senddone(
					err ??
						SMTPError.create(
							'connection closed during envelope',
							SMTPErrorStates.CONNECTIONCLOSED
						),
					stack
				)
			}
			if (!err && next) {
				next.apply(this, [stack])
			} else {
				// if we snag on SMTP commands, call done, passing the error
				// but first reset SMTP state so queue can continue polling
				this.smtp.rset(() => this._senddone(err as Error, stack))
			}
		}
	}

	protected _sendmail(stack: MessageStack) {
		const from = stack.returnPath || stack.from
		this.smtp.mail(this._sendsmtp(stack, this._sendrcpt), '<' + from + '>')
	}

	protected _sendrcpt(stack: MessageStack) {
		if (stack.to == null || typeof stack.to === 'string') {
			throw new TypeError('stack.to must be array')
		}

		const to = stack.to.shift()?.address
		this.smtp.rcpt(
			this._sendsmtp(stack, stack.to.length ? this._sendrcpt : this._senddata),
			`<${to}>`
		)
	}

	protected _senddata(stack: MessageStack) {
		const transfer = this.smtp.captureDataTransfer()
		transfer.open((err) => {
			if (err) this._senddone(err, stack)
			else this._sendmessage(stack, transfer)
		})
	}

	protected _sendmessage(
		stack: MessageStack,
		transfer = this.smtp.captureDataTransfer()
	) {
		transfer.stream(
			(body) => {
				const stream = stack.message.stream()
				stream.on('data', body.write)
				stream.on('end', body.end)
				stream.on('error', body.abort)
			},
			(err) => this._senddone(err, stack)
		)
	}

	protected _senddone(err: Error | null | undefined, stack: MessageStack) {
		this.sending = false
		stack.callback(err || null, stack.message)
		this._poll()
	}
}
