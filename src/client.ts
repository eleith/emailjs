import { addressparser, flattenAddressGroups } from './address.js'
import type { MessageAttachment, MessageHeaders } from './message.js'
import { Message, streamPreparedMessage } from './message.js'
import {
	preparedAttachmentValidationError,
	requiredAddressHeaderError,
	type EnvelopeHeaders,
} from './message-validation.js'
import { prepareMimeMessage, type PreparedMimeMessage } from './mime-message.js'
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

type DeliveryStack = Pick<
	MessageStack,
	'message' | 'callback' | 'from' | 'to' | 'returnPath'
>

function isInlineAlternative(attachment?: MessageAttachment): boolean {
	return Boolean(
		attachment?.alternative === true && (attachment.data || attachment.path)
	)
}

function canMakeMessage(msg: MessageHeaders): boolean {
	if (!msg.from || !(msg.to || msg.cc || msg.bcc)) return false
	if (msg.text !== undefined) return true
	const { attachment } = msg
	return Array.isArray(attachment)
		? attachment.some(isInlineAlternative)
		: isInlineAlternative(attachment)
}

function captureEnvelopeHeaders(header: EnvelopeHeaders): EnvelopeHeaders {
	const names = ['from', 'to', 'cc', 'bcc', 'return-path'] as const
	// Determine membership before a getter can add or remove another field.
	const present = names.filter((name) => name in header)
	return Object.fromEntries(
		present.map((name) => {
			const value = header[name]
			return [name, Array.isArray(value) ? value.slice() : value]
		})
	)
}

function parseRecipients(value?: string | string[]) {
	if (!(typeof value === 'string' || Array.isArray(value)) || !value.length) {
		return []
	}
	return flattenAddressGroups(addressparser(value))
}

function createStack(
	message: Message,
	callback: MessageCallback,
	{ from, to, cc, bcc, 'return-path': returnPath }: EnvelopeHeaders
): DeliveryStack {
	const [sender] = addressparser(from)
	if (!sender) throw new Error('No sender found in message')

	const recipients = parseRecipients(to)
	for (const list of [cc, bcc]) {
		// Deduplicate across fields, not within a single field.
		const seen = new Set(recipients.map(({ address }) => address))
		for (const recipient of parseRecipients(list)) {
			if (!seen.has(recipient.address)) recipients.push(recipient)
		}
	}

	const stack: DeliveryStack = {
		message,
		callback,
		from: sender.address as string,
		to: recipients,
	}
	if (typeof returnPath === 'string' && returnPath) {
		const [mailbox] = addressparser(returnPath)
		if (mailbox) stack.returnPath = mailbox.address
	}
	return stack
}

interface QueuedDelivery {
	stack: DeliveryStack
	mime: PreparedMimeMessage
}

type QueuedMessage = Readonly<{
	message: Message
	from: string
	returnPath?: string
	to: ReadonlyArray<Readonly<MessageStack['to'][number]>>
}>

export class SMTPClient {
	readonly #smtp: SMTPConnection
	readonly #queue: QueuedDelivery[] = []
	#sending = false
	#timer: NodeJS.Timeout | null = null
	#waitingForQuitToFinish = false

	/** An inspection view of waiting messages, not a way to edit deliveries. */
	public get queue(): readonly QueuedMessage[] {
		return this.#queue.map(({ stack: { message, from, returnPath, to } }) => ({
			message,
			from,
			returnPath,
			to: to.map((recipient) => ({ ...recipient })),
		}))
	}

	constructor(server: Partial<SMTPConnectionOptions>) {
		this.#smtp = new SMTPConnection(server)
		this.#smtp.on('close', () => {
			if (this.#timer != null) {
				clearTimeout(this.#timer)
				this.#timer = null
			}
			if (this.#waitingForQuitToFinish) this.#resumeQueueAfterQuit()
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
		this.#enqueue(msg, callback)
	}

	#enqueue<T extends Message | MessageHeaders>(
		msg: T,
		callback: MessageCallback<T>
	) {
		let delivery: QueuedDelivery
		try {
			let message: Message
			if (msg instanceof Message) {
				message = msg
			} else if (canMakeMessage(msg)) {
				message = new Message(msg)
			} else {
				throw new Error('message is not a valid Message instance')
			}
			delivery = this.#prepareDelivery(message, callback)
		} catch (error) {
			callback(
				error instanceof Error
					? error
					: new Error('Could not prepare message', { cause: error }),
				msg
			)
			return
		}
		this.#queue.push(delivery)
		this.#poll()
	}

	#prepareDelivery(
		message: Message,
		callback: MessageCallback
	): QueuedDelivery {
		const header = message.header
		const enumerableHeaderNames = Object.keys(header)
		const envelope = captureEnvelopeHeaders(header)
		const addressError = requiredAddressHeaderError(envelope)
		if (addressError) throw new Error(addressError)

		const stack = createStack(message, callback.bind(this), envelope)
		if (stack.to.length === 0) throw new Error('No recipients found in message')

		const mime = prepareMimeMessage(message, {
			header,
			enumerableHeaderNames,
			envelopeValues: envelope,
		})
		const attachmentError = preparedAttachmentValidationError(
			mime.topLevelRegularAttachments
		)
		if (attachmentError) throw new Error(attachmentError)
		return { stack, mime }
	}

	public sendAsync<T extends Message | MessageHeaders>(msg: T) {
		return new Promise<Message | MessageHeaders>((resolve, reject) => {
			this.#enqueue(msg, (err, message) => {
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
	): MessageStack {
		return createStack(
			message,
			callback.bind(this),
			message.header
		) as MessageStack
	}

	#resumeQueueAfterQuit() {
		// Defer reconnecting so the old QUIT callback can't close the new connection.
		queueMicrotask(() => {
			if (!this.#waitingForQuitToFinish) return
			this.#waitingForQuitToFinish = false
			this.#poll()
		})
	}

	#poll() {
		if (this.#sending || this.#waitingForQuitToFinish) return

		if (this.#timer != null) {
			clearTimeout(this.#timer)
		}

		// Setup owns a delivery until it succeeds or closes the connection.
		// An idle, connected client therefore already has a prepared session.
		const state = this.#smtp.state()
		const delivery = this.#queue.shift()
		if (delivery) {
			this.#sending = true
			if (state === SMTPState.NOTCONNECTED) this.#connect(delivery)
			else this.#sendMail(delivery)
		}
		// Give new mail one second to arrive before closing an idle connection.
		else if (state === SMTPState.CONNECTED) {
			this.#timer = setTimeout(() => {
				this.#timer = null
				this.#waitingForQuitToFinish = true
				this.#smtp.quit()
			}, 1000)
		}
	}

	#connect(delivery: QueuedDelivery) {
		this.#smtp.connect((err) => {
			if (err) return this.#finishDelivery(delivery, err)
			const session = getSession(this.#smtp)
			const done = (err?: Error | null) =>
				this.#finishSetup(delivery, session, err)
			if (this.#smtp.authorized()) this.#smtp.ehlo_or_helo_if_needed(done)
			else this.#smtp.login(done)
		})
	}

	#finishSetup(
		delivery: QueuedDelivery,
		session: SmtpSession | undefined,
		err?: Error | null
	) {
		if (err) {
			// Discard failed setup before releasing this delivery to its caller.
			session?.close()
			return this.#finishDelivery(delivery, err)
		}
		if (session !== getSession(this.#smtp)) {
			return this.#finishDelivery(
				delivery,
				SMTPError.create(
					'connection closed during setup',
					SMTPErrorStates.CONNECTIONCLOSED
				)
			)
		}
		this.#sendMail(delivery)
	}

	#sendMail(delivery: QueuedDelivery) {
		const { stack } = delivery
		const from = `<${stack.returnPath || stack.from}>`
		const recipients = stack.to.map(({ address }) => `<${address}>`)
		const transfer = this.#smtp.captureDataTransfer()
		this.#smtp.sendEnvelope(from, recipients, (err) => {
			if (err) this.#finishDelivery(delivery, err)
			else this.#sendData(delivery, transfer)
		})
	}

	#sendData(delivery: QueuedDelivery, transfer: DataTransfer) {
		transfer.open((err) => {
			if (err) return this.#finishDelivery(delivery, err)
			transfer.stream(
				() => {
					const stream = streamPreparedMessage(delivery.mime)
					return {
						start(body) {
							stream.on('error', body.abort)
							stream.once('end', body.end)
							stream.on('data', body.write)
						},
						stop: () => stream.cancel(),
					}
				},
				(error) => this.#finishDelivery(delivery, error)
			)
		})
	}

	#finishDelivery(delivery: QueuedDelivery, err?: Error | null) {
		const { callback, message } = delivery.stack
		this.#sending = false
		try {
			callback(err || null, message)
		} finally {
			this.#poll()
		}
	}
}
