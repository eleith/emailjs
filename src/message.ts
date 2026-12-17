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
import { getRFC2822Date } from './date.js'
import { readMessageOptions } from './message-options.js'
import { MIMECHUNK } from './mime-attachment.js'
import {
	prepareMimeMessage,
	type MimePart,
	type Multipart,
	type PreparedMimeMessage,
} from './mime-message.js'

export { MIMECHUNK, MIME64CHUNK } from './mime-attachment.js'

const CRLF = '\r\n'
const BOUNDARY_CHARACTERS =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'()+_,-./:=?"

function generateBoundary(): string {
	let boundary = ''
	for (let i = 0; i < 69; i++) {
		boundary += BOUNDARY_CHARACTERS.charAt(
			Math.floor(Math.random() * BOUNDARY_CHARACTERS.length)
		)
	}
	return boundary
}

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
		const options = readMessageOptions(headers)
		this.header = { ...this.header, ...options.fields }
		this.content = options.content ?? this.content
		this.text = options.text
		for (const attachment of options.attachments) this.attach(attachment)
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

	constructor(message: Message) {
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

		const outputAttachmentLines = (data: string | Buffer) => {
			for (let i = 0; this.readable && i < data.length; i += MIMECHUNK) {
				output(`${data.slice(i, i + MIMECHUNK)}${CRLF}`)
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

		const outputMultipart = (part: Multipart, next: () => void) => {
			// A prepared subtree can be used more than once; each occurrence
			// gets its own boundary and matching delimiters.
			const boundary = generateBoundary()
			const outputChildren = (index: number) => {
				if (!this.readable) return
				if (index === part.parts.length) {
					output(`${CRLF}--${boundary}--${CRLF}${CRLF}`)
					if (this.readable) next()
					return
				}
				output(`--${boundary}${CRLF}`)
				outputPart(part.parts[index], () => outputChildren(index + 1))
			}

			output(
				`Content-Type: multipart/${part.subtype}; boundary="${boundary}"${CRLF}${CRLF}`
			)
			outputChildren(0)
		}

		const outputPart = (part: MimePart, next: () => void) => {
			if (!this.readable) return
			if (part.kind === 'text') {
				output(part.headers + CRLF + part.text + CRLF + CRLF)
				if (this.readable) next()
				return
			}

			if (part.kind === 'multipart') {
				outputMultipart(part, next)
				return
			}

			output(part.headers + CRLF)
			if (!this.readable) return
			switch (part.kind) {
				case 'source':
					renderAttachment(part.source, part.encoding, part.blockSize, next)
					break
				case 'data': {
					let data = part.data
					if (!part.encoded) {
						const bytes = typeof data === 'string' ? Buffer.from(data) : data
						data = bytes.toString('base64')
					}
					outputAttachmentLines(data)
					if (this.readable) next()
				}
			}
		}

		this.once('destroy', (err?: Error) => {
			if (err) this.fail(err)
			else this.finish()
		})
		process.nextTick(() => {
			if (!this.readable) return
			let prepared: PreparedMimeMessage
			try {
				prepared = prepareMimeMessage(message)
			} catch (error) {
				this.fail(
					error instanceof Error
						? error
						: new Error('Could not prepare MIME message', { cause: error })
				)
				return
			}
			output(prepared.headers)
			outputPart(prepared.part, this.finish)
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
