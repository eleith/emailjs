import type { PathLike } from 'fs'
import { existsSync } from 'fs'
import { hostname } from 'os'
import { Stream } from 'stream'
import type { Readable } from 'stream'
import {
	createAttachmentReader,
	type AttachmentReader,
	type AttachmentSource,
} from './attachment-source.js'
import {
	convertPersonToAddress,
	convertRecipientsToAddress,
} from './address.js'
import { getRFC2822Date } from './date.js'
import { mimeWordEncode } from './mime.js'
import {
	foldSubject,
	formatHeaderName,
	sanitizeHeaderValue,
} from './mime-header.js'

const CRLF = '\r\n'

export const MIMECHUNK = 76

export const MIME64CHUNK = MIMECHUNK * 6

export const BUFFERSIZE = MIMECHUNK * 24 * 7

export interface MessageAttachmentHeaders {
	[index: string]: string | undefined
	'content-type'?: string
	'content-transfer-encoding'?: BufferEncoding | '7bit' | '8bit'
	'content-disposition'?: string
}

export interface MessageAttachment {
	[index: string]:
		| string
		| boolean
		| MessageAttachment
		| MessageAttachment[]
		| MessageAttachmentHeaders
		| Readable
		| PathLike
		| undefined
	name?: string
	headers?: MessageAttachmentHeaders
	inline?: boolean
	alternative?: MessageAttachment | boolean
	related?: MessageAttachment[]
	data?: string
	encoded?: boolean
	stream?: Readable
	path?: PathLike
	type?: string
	charset?: string
	method?: string
}

export interface MessageHeaders {
	[index: string]:
		| boolean
		| string
		| string[]
		| null
		| undefined
		| MessageAttachment
		| MessageAttachment[]
	'content-type'?: string
	'message-id'?: string
	'return-path'?: string | null
	date?: string
	from: string | string[]
	to: string | string[]
	cc?: string | string[]
	bcc?: string | string[]
	subject: string
	text?: string | null
	attachment?: MessageAttachment | MessageAttachment[]
}

let counter = 0

function generateBoundary() {
	let text = ''
	const possible =
		"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'()+_,-./:=?"

	for (let i = 0; i < 69; i++) {
		text += possible.charAt(Math.floor(Math.random() * possible.length))
	}

	return text
}

export class Message {
	public readonly attachments: MessageAttachment[] = []
	public readonly header: Partial<MessageHeaders> = {
		'message-id': `<${new Date().getTime()}.${counter++}.${
			process.pid
		}@${hostname()}>`,
		date: getRFC2822Date(),
	}
	public readonly content: string = 'text/plain; charset=utf-8'
	public readonly text?: string
	public alternative: MessageAttachment | null = null

	constructor(headers: Partial<MessageHeaders>) {
		for (const header in headers) {
			const isRecipientHeader = /^(to|cc|bcc)$/i.test(header)

			// allow user to override default content-type to override charset or send a single non-text message
			if (/^content-type$/i.test(header)) {
				this.content = headers[header] as string
			} else if (header === 'text') {
				this.text = headers[header] as string
			} else if (
				header === 'attachment' &&
				typeof headers[header] === 'object'
			) {
				const attachment = headers[header]
				if (Array.isArray(attachment)) {
					for (let i = 0; i < attachment.length; i++) {
						this.attach(attachment[i])
					}
				} else if (attachment != null) {
					this.attach(attachment as MessageAttachment)
				}
			} else if (header === 'subject') {
				this.header.subject = mimeWordEncode(headers.subject as string)
			} else if (isRecipientHeader) {
				this.header[header.toLowerCase()] = convertRecipientsToAddress(
					headers[header] as string | string[]
				)
			} else if (/^(cc|bcc|to|from)/i.test(header)) {
				this.header[header.toLowerCase()] = convertPersonToAddress(
					headers[header] as string | string[]
				)
			} else {
				// allow any headers the user wants to set??
				this.header[header.toLowerCase()] =
					typeof headers[header] === 'string'
						? sanitizeHeaderValue(headers[header] as string)
						: headers[header]
			}
		}
	}

	public attach(options: MessageAttachment) {
		// sender can specify an attachment as an alternative
		if (options.alternative) {
			this.alternative = options
			this.alternative.charset = options.charset || 'utf-8'
			this.alternative.type = options.type || 'text/html'
			this.alternative.inline = true
		} else {
			this.attachments.push(options)
		}

		return this
	}

	public checkValidity() {
		if (
			typeof this.header.from !== 'string' &&
			Array.isArray(this.header.from) === false
		) {
			return {
				isValid: false,
				validationError: 'Message must have a `from` header',
			}
		}

		if (
			typeof this.header.to !== 'string' &&
			Array.isArray(this.header.to) === false &&
			typeof this.header.cc !== 'string' &&
			Array.isArray(this.header.cc) === false &&
			typeof this.header.bcc !== 'string' &&
			Array.isArray(this.header.bcc) === false
		) {
			return {
				isValid: false,
				validationError:
					'Message must have at least one `to`, `cc`, or `bcc` header',
			}
		}

		if (this.attachments.length > 0) {
			const failed: string[] = []

			this.attachments.forEach((attachment) => {
				if (attachment.path) {
					if (existsSync(attachment.path) === false) {
						failed.push(`${attachment.path} does not exist`)
					}
				} else if (attachment.stream) {
					if (!attachment.stream.readable) {
						failed.push('attachment stream is not readable')
					}
				} else if (!attachment.data) {
					failed.push('attachment has no data associated with it')
				}
			})
			return {
				isValid: failed.length === 0,
				validationError: failed.length > 0 ? failed.join(', ') : undefined,
			}
		}

		return { isValid: true, validationError: undefined }
	}

	public valid(callback: (isValid: boolean, invalidReason?: string) => void) {
		const { isValid, validationError } = this.checkValidity()
		callback(isValid, validationError)
	}

	public stream() {
		return new MessageStream(this)
	}

	public read(callback: (err: Error | null, buffer: string) => void) {
		let buffer = ''
		const str = this.stream()
		str.on('data', (data) => (buffer += data))
		str.on('end', (err: Error) => callback(err, buffer))
		str.on('error', (err: Error) => callback(err, buffer))
	}

	public readAsync() {
		return new Promise<string>((resolve, reject) => {
			this.read((err, buffer) => {
				if (err != null) {
					reject(err)
				} else {
					resolve(buffer)
				}
			})
		})
	}
}

class MessageStream extends Stream {
	readable = true
	paused = false
	buffer: Buffer | null = Buffer.alloc(BUFFERSIZE)
	bufferIndex = 0
	private activeAttachment?: AttachmentReader
	private settling = false

	constructor(private message: Message) {
		super()

		const output = (data: string) => {
			// can we buffer the data?
			if (this.buffer != null) {
				const bytes = Buffer.byteLength(data)

				if (bytes + this.bufferIndex < this.buffer.length) {
					this.buffer.write(data, this.bufferIndex)
					this.bufferIndex += bytes
				}
				// we can't buffer the data, so ship it out!
				else if (bytes > this.buffer.length) {
					if (this.bufferIndex) {
						this.emit(
							'data',
							this.buffer.toString('utf-8', 0, this.bufferIndex)
						)
						this.bufferIndex = 0
					}

					if (!this.buffer) return
					const loops = Math.ceil(data.length / this.buffer.length)
					let loop = 0
					while (this.buffer && loop < loops) {
						this.emit(
							'data',
							data.substring(
								this.buffer.length * loop,
								this.buffer.length * (loop + 1)
							)
						)
						loop++
					}
				} // we need to clean out the buffer, it is getting full
				else {
					if (!this.paused) {
						this.emit(
							'data',
							this.buffer.toString('utf-8', 0, this.bufferIndex)
						)
						if (!this.buffer) return
						this.buffer.write(data, 0)
						this.bufferIndex = bytes
					} else {
						// we can't empty out the buffer, so let's wait till we resume before adding to it
						this.once('resume', () => output(data))
					}
				}
			}
		}

		const outputAttachmentHeaders = (attachment: MessageAttachment) => {
			let data: string[] = []
			const headers: Partial<MessageHeaders> = {
				'content-type':
					attachment.type +
					(attachment.charset ? `; charset=${attachment.charset}` : '') +
					(attachment.method ? `; method=${attachment.method}` : ''),
				'content-transfer-encoding': 'base64',
				'content-disposition': attachment.inline
					? 'inline'
					: `attachment; filename="${mimeWordEncode(
							attachment.name as string
						)}"`,
			}

			// allow sender to override default headers
			if (attachment.headers != null) {
				for (const header in attachment.headers) {
					headers[header.toLowerCase()] = attachment.headers[header]
				}
			}

			for (const header in headers) {
				data = data.concat([
					formatHeaderName(header),
					': ',
					sanitizeHeaderValue(headers[header] as string),
					CRLF,
				])
			}

			output(data.concat([CRLF]).join(''))
		}

		const outputAttachmentLines = (data: string) => {
			for (let i = 0; this.readable && i < data.length; i += MIMECHUNK) {
				output(data.slice(i, i + MIMECHUNK) + CRLF)
			}
		}

		const renderAttachment = (
			source: AttachmentSource,
			encoding: BufferEncoding,
			blockSize: number,
			next: () => void
		) => {
			let remainder = Buffer.alloc(0)
			const reader = createAttachmentReader(source, {
				write: (chunk) => {
					const bytes = remainder.length
						? Buffer.concat([remainder, chunk])
						: chunk
					// Only the last block may need Base64 padding.
					const complete = bytes.length - (bytes.length % blockSize)
					remainder = Buffer.from(bytes.subarray(complete))
					outputAttachmentLines(bytes.toString(encoding, 0, complete))
				},
				end: () => {
					this.activeAttachment = undefined
					outputAttachmentLines(remainder.toString(encoding))
					if (this.readable) next()
				},
				fail: (error) => this.fail(error),
			})
			this.activeAttachment = reader
			reader.start(this.paused)
		}

		const outputAttachment = (
			attachment: MessageAttachment,
			next: () => void
		) => {
			outputAttachmentHeaders(attachment)
			if (!this.readable) return

			if (attachment.path) {
				const chunkSize = MIME64CHUNK * 16
				const inputEncoding =
					attachment.headers?.['content-transfer-encoding'] || 'base64'
				const encoding =
					inputEncoding === '7bit'
						? 'ascii'
						: inputEncoding === '8bit'
							? 'binary'
							: inputEncoding
				renderAttachment(
					{ path: attachment.path, chunkSize },
					encoding,
					chunkSize,
					next
				)
			} else if (attachment.stream) {
				renderAttachment(
					{ stream: attachment.stream },
					'base64',
					MIME64CHUNK,
					next
				)
			} else {
				outputAttachmentLines(
					attachment.encoded
						? (attachment.data ?? '')
						: Buffer.from(attachment.data ?? '').toString('base64')
				)
				if (this.readable) next()
			}
		}

		const outputMessage = (
			boundary: string,
			list: MessageAttachment[],
			index: number,
			callback: () => void
		) => {
			if (index < list.length) {
				output(`--${boundary}${CRLF}`)
				if (list[index].related) {
					outputRelated(list[index], () =>
						outputMessage(boundary, list, index + 1, callback)
					)
				} else {
					outputAttachment(list[index], () =>
						outputMessage(boundary, list, index + 1, callback)
					)
				}
			} else {
				output(`${CRLF}--${boundary}--${CRLF}${CRLF}`)
				callback()
			}
		}

		const outputMixed = () => {
			const boundary = generateBoundary()
			output(
				`Content-Type: multipart/mixed; boundary="${boundary}"${CRLF}${CRLF}--${boundary}${CRLF}`
			)

			if (this.message.alternative == null) {
				outputText(this.message)
				outputMessage(boundary, this.message.attachments, 0, this.finish)
			} else {
				outputAlternative(
					// typescript bug; should narrow to { alternative: MessageAttachment }
					this.message as Parameters<typeof outputAlternative>[0],
					() =>
						outputMessage(boundary, this.message.attachments, 0, this.finish)
				)
			}
		}

		const outputText = (message: Message) => {
			let data: string[] = []

			data = data.concat([
				'Content-Type:',
				message.content,
				CRLF,
				'Content-Transfer-Encoding: 7bit',
				CRLF,
			])
			data = data.concat(['Content-Disposition: inline', CRLF, CRLF])
			data = data.concat([message.text || '', CRLF, CRLF])

			output(data.join(''))
		}

		const outputRelated = (
			message: MessageAttachment,
			callback: () => void
		) => {
			const boundary = generateBoundary()
			output(
				`Content-Type: multipart/related; boundary="${boundary}"${CRLF}${CRLF}--${boundary}${CRLF}`
			)
			outputAttachment(message, () => {
				outputMessage(boundary, message.related ?? [], 0, () => {
					output(`${CRLF}--${boundary}--${CRLF}${CRLF}`)
					callback()
				})
			})
		}

		const outputAlternative = (
			message: Message & { alternative: MessageAttachment },
			callback: () => void
		) => {
			const boundary = generateBoundary()
			output(
				`Content-Type: multipart/alternative; boundary="${boundary}"${CRLF}${CRLF}--${boundary}${CRLF}`
			)
			outputText(message)
			output(`--${boundary}${CRLF}`)

			const finish = () => {
				output([CRLF, '--', boundary, '--', CRLF, CRLF].join(''))
				callback()
			}

			if (message.alternative.related) {
				outputRelated(message.alternative, finish)
			} else {
				outputAttachment(message.alternative, finish)
			}
		}

		const outputHeaderData = () => {
			if (this.message.attachments.length || this.message.alternative) {
				output(`MIME-Version: 1.0${CRLF}`)
				outputMixed()
			} else {
				outputText(this.message)
				this.finish()
			}
		}

		const outputHeader = () => {
			const data: string[] = []

			for (const header in this.message.header) {
				// do not output BCC in the headers (regex) nor custom Object.prototype functions...
				if (
					!/bcc/i.test(header) &&
					Object.prototype.hasOwnProperty.call(this.message.header, header)
				) {
					const value = sanitizeHeaderValue(
						this.message.header[header] as string
					)
					data.push(formatHeaderName(header), ': ')
					if (header.toLowerCase() === 'subject') {
						data.push(foldSubject(value), CRLF)
					} else {
						data.push(value, CRLF)
					}
				}
			}

			output(data.join(''))
			outputHeaderData()
		}

		this.once('destroy', (err?: Error) => {
			if (err) this.fail(err)
			else this.finish()
		})
		process.nextTick(() => {
			if (this.readable) outputHeader()
		})
	}

	private finish = () => {
		this.settle(() => {
			this.emit(
				'data',
				this.buffer?.toString('utf-8', 0, this.bufferIndex) ?? ''
			)
			if (this.readable) this.emit('end')
		})
	}

	private fail(error: Error) {
		this.settle(() => this.emit('error', error))
	}

	/** @internal Stop producing MIME without completing a partial message. */
	cancel() {
		this.releaseMessageResources()
	}

	private settle(notify: () => void) {
		if (!this.readable || this.settling) return
		this.settling = true
		try {
			notify()
		} finally {
			this.releaseMessageResources()
		}
	}

	private releaseMessageResources() {
		if (!this.readable) return
		this.readable = false
		this.buffer = null
		this.bufferIndex = 0
		const attachment = this.activeAttachment
		this.activeAttachment = undefined
		this.removeAllListeners('resume')
		this.removeAllListeners('pause')
		this.removeAllListeners('error')
		this.removeAllListeners('data')
		this.removeAllListeners('end')
		attachment?.stop()
	}

	public pause() {
		this.paused = true
		this.emit('pause')
		if (this.paused) this.activeAttachment?.pause()
	}

	public resume() {
		this.paused = false
		this.emit('resume')
		if (!this.paused) this.activeAttachment?.resume()
	}

	public destroy() {
		this.emit(
			'destroy',
			this.bufferIndex > 0 ? { message: 'message stream destroyed' } : null
		)
	}

	public destroySoon() {
		this.emit('destroy')
	}
}
