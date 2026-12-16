import type { SMTPConnection } from './connection.js'
import { SMTPError, SMTPErrorStates } from './error.js'

type Result = (err?: Error | null) => void
interface DataBody {
	write(chunk: unknown): void
	end(): void
	abort(err: Error): void
}

// Normalize line endings and apply RFC 5321 transparency to managed DATA.
class DataBodyEncoder {
	private atLineStart = true
	private skipLeadingLF = false

	encode(chunk: string | Buffer) {
		if (typeof chunk === 'string') return this.encodeText(chunk)

		// Latin-1 maps bytes one-to-one, so ASCII framing can be escaped
		// without decoding or changing non-ASCII bytes across chunks.
		return Buffer.from(this.encodeText(chunk.toString('latin1')), 'latin1')
	}

	private encodeText(chunk: string) {
		// A CR at the end of the previous chunk already emitted a CRLF.
		if (this.skipLeadingLF && chunk.startsWith('\n')) {
			chunk = chunk.slice(1)
			this.skipLeadingLF = false
		}
		if (!chunk) return ''

		const extraLeadingDot = this.atLineStart && chunk.startsWith('.') ? '.' : ''
		this.skipLeadingLF = chunk.endsWith('\r')
		this.atLineStart = this.skipLeadingLF || chunk.endsWith('\n')
		const escapedLines = chunk.replace(
			/(?:\r\n?|\n)(\.?)/g,
			(_match, leadingDot: string) => (leadingDot ? '\r\n..' : '\r\n')
		)
		return extraLeadingDot + escapedLines
	}
}

export class DataTransfer {
	readonly #smtp: SMTPConnection

	constructor(
		smtp: SMTPConnection,
		private readonly stillAttached: () => boolean
	) {
		this.#smtp = smtp
	}

	private disconnected() {
		return SMTPError.create(
			'connection closed during DATA transfer',
			SMTPErrorStates.CONNECTIONCLOSED
		)
	}

	private untilClose(done: Result, start: (finish: Result) => void) {
		let finished = false
		const finish: Result = (err) => {
			if (finished) return
			finished = true
			this.#smtp.off('close', onClose)
			done(err)
		}
		const onClose = () => {
			// A final reply may already be in its logger. Let it settle first.
			if (!this.stillAttached())
				queueMicrotask(() => finish(this.disconnected()))
		}
		this.#smtp.on('close', onClose)
		if (this.stillAttached()) start(finish)
		else finish(this.disconnected())
	}

	// DATA and its terminator determine the delivery result. RSET is only
	// cleanup: whether it replies or the socket closes, report the original error.
	private runDataCommand(send: (reply: Result) => void, done: Result) {
		this.untilClose((err) => {
			if (!err || !this.stillAttached()) return done(err)
			this.untilClose(
				() => done(err),
				(reply) => this.#smtp.rset(reply)
			)
		}, send)
	}

	open(done: Result) {
		this.runDataCommand(
			(reply) => this.#smtp.data(reply),
			(err) => done(err || (this.stillAttached() ? null : this.disconnected()))
		)
	}

	stream(produce: (body: DataBody) => void, done: Result) {
		const encoder = new DataBodyEncoder()
		let acceptingChunks = true
		this.untilClose(
			(err) => {
				acceptingChunks = false
				if (err) return done(err)
				this.runDataCommand((reply) => this.#smtp.data_end(reply), done)
			},
			(finish) => {
				const abort = (err: Error) => {
					if (!acceptingChunks) return
					acceptingChunks = false
					if (this.stillAttached()) this.#smtp.close()
					finish(err)
				}
				produce({
					write: (chunk) => {
						if (!acceptingChunks) return
						if (!this.stillAttached()) return finish(this.disconnected())
						if (typeof chunk !== 'string' && !Buffer.isBuffer(chunk)) {
							return abort(
								new TypeError('SMTP DATA chunks must be strings or Buffers')
							)
						}
						const encoded = encoder.encode(chunk)
						if (encoded.length) this.#smtp.message(encoded)
					},
					end: () => {
						if (acceptingChunks) finish(null)
					},
					abort,
				})
			}
		)
	}
}
