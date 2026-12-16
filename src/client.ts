import { addressparser, flattenAddressGroups } from './address.js'
import type { MessageAttachment, MessageHeaders } from './message.js'
import { Message } from './message.js'
import { SMTPError, SMTPErrorStates } from './error.js'
import { getSession, type SmtpSession } from './smtp-session.js'
import type { DataTransfer } from './smtp-data.js'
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

export class SMTPClient {
	readonly #smtp: SMTPConnection
	public readonly queue: MessageStack[] = []

	protected sending = false
	protected timer: NodeJS.Timeout | null = null
	private waitingForQuitToFinish = false

	constructor(server: Partial<SMTPConnectionOptions>) {
		this.#smtp = new SMTPConnection(server)
		this.#smtp.on('close', () => {
			if (this.timer != null) {
				clearTimeout(this.timer)
				this.timer = null
			}
			if (this.waitingForQuitToFinish) this.resumeQueueAfterQuit()
		})
	}

	/** Close the current connection. A later send reconnects automatically. */
	public close(): void {
		this.#smtp.close()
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
		if (this.sending || this.waitingForQuitToFinish) return

		if (this.timer != null) {
			clearTimeout(this.timer)
		}

		// Setup owns a delivery until it succeeds or closes the connection.
		// An idle, connected client therefore already has a prepared session.
		const state = this.#smtp.state()
		if (this.queue.length) {
			const delivery = this.queue.shift()!
			this.sending = true
			if (state === SMTPState.NOTCONNECTED) this._connect(delivery)
			else this._sendmail(delivery)
		}
		// Give new mail one second to arrive before closing an idle connection.
		else if (state === SMTPState.CONNECTED) {
			this.timer = setTimeout(() => {
				this.timer = null
				this.waitingForQuitToFinish = true
				this.#smtp.quit()
			}, 1000)
		}
	}

	protected _connect(stack: MessageStack) {
		this.#smtp.connect((err) => {
			if (err) return this._senddone(err, stack)
			const session = getSession(this.#smtp)
			const done = (err?: Error | null) => this.finishSetup(stack, session, err)
			if (this.#smtp.authorized()) this.#smtp.ehlo_or_helo_if_needed(done)
			else this.#smtp.login(done)
		})
	}

	private finishSetup(
		stack: MessageStack,
		session: SmtpSession | undefined,
		err?: Error | null
	) {
		if (err) {
			// Discard failed setup before releasing this delivery to its caller.
			session?.close()
			return this._senddone(err, stack)
		}
		if (session !== getSession(this.#smtp))
			return this._senddone(
				SMTPError.create(
					'connection closed during setup',
					SMTPErrorStates.CONNECTIONCLOSED
				),
				stack
			)
		this._sendmail(stack)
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

	protected _sendmail(stack: MessageStack) {
		const from = `<${stack.returnPath || stack.from}>`
		const recipients = stack.to.map(({ address }) => `<${address}>`)
		const transfer = this.#smtp.captureDataTransfer()
		this.#smtp.sendEnvelope(from, recipients, (err) => {
			if (err) this._senddone(err, stack)
			else this._senddata(stack, transfer)
		})
	}

	protected _senddata(stack: MessageStack, transfer: DataTransfer) {
		transfer.open((err) => {
			if (err) this._senddone(err, stack)
			else this._sendmessage(stack, transfer)
		})
	}

	protected _sendmessage(
		stack: MessageStack,
		transfer = this.#smtp.captureDataTransfer()
	) {
		transfer.stream(
			() => {
				const stream = stack.message.stream()
				return {
					start(body) {
						stream.on('error', body.abort)
						stream.once('end', body.end)
						stream.on('data', body.write)
					},
					stop: () => stream.cancel?.(),
				}
			},
			(err) => this._senddone(err, stack)
		)
	}

	protected _senddone(err: Error | null | undefined, stack: MessageStack) {
		this.sending = false
		try {
			stack.callback(err || null, stack.message)
		} finally {
			this._poll()
		}
	}
}
