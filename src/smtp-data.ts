import type { SMTPConnection } from './connection.js'
import { SMTPError, SMTPErrorStates } from './error.js'

type Result = (err?: Error | null) => void
interface DataBody {
	write(chunk: unknown): void
	end(): void
	abort(err: Error): void
}

interface DataProducer {
	start(body: DataBody): void
	stop(): void
}

// Normalize line endings and apply RFC 5321 transparency to managed DATA.
class DataBodyEncoder {
	private atLineStart = true
	private skipLeadingLF = false

	get isAtLineStart() {
		return this.atLineStart
	}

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

	private runWithCloseFallback(
		start: (finish: Result) => void,
		done: Result,
		stopOnClose?: () => void
	) {
		let finished = false
		const finish: Result = (err) => {
			if (finished) return
			finished = true
			this.#smtp.off('close', onClose)
			done(err)
		}
		const onClose = () => {
			if (this.stillAttached()) return
			// Stop producing now, but let a reply or error already being dispatched
			// settle the transfer before the fallback reports a disconnect.
			queueMicrotask(() => finish(this.disconnected()))
			stopOnClose?.()
		}
		this.#smtp.on('close', onClose)
		if (this.stillAttached()) start(finish)
		else finish(this.disconnected())
	}

	private runDataCommand(send: (reply: Result) => void, done: Result) {
		this.runWithCloseFallback(send, (err) => {
			if (!err || !this.stillAttached()) return done(err)
			this.resetAfterDataFailure(err, done)
		})
	}

	private resetAfterDataFailure(dataError: Error, done: Result) {
		// RSET is only cleanup. Always report the original DATA failure.
		this.runWithCloseFallback(
			(reply) => this.#smtp.rset(reply),
			() => done(dataError)
		)
	}

	open(done: Result) {
		this.runDataCommand(
			(reply) => this.#smtp.data(reply),
			(err) => {
				if (err) return done(err)
				// Unlike final acceptance, a 354 needs the socket to stay open.
				if (!this.stillAttached()) return done(this.disconnected())
				done(null)
			}
		)
	}

	stream(createProducer: () => DataProducer, done: Result) {
		const encoder = new DataBodyEncoder()
		let bodyIsActive = true
		let producer: DataProducer | undefined

		const stopProducer = () => {
			const active = producer
			producer = undefined
			try {
				active?.stop()
			} catch {
				// Producer cleanup must not replace the original delivery failure.
			}
		}

		const startBody = (finish: Result) => {
			producer = createProducer()
			if (!this.stillAttached()) return finish(this.disconnected())
			const abort = (err: Error) => {
				if (!bodyIsActive) return
				bodyIsActive = false
				if (this.stillAttached()) this.#smtp.close()
				finish(err)
			}
			producer.start({
				write: (chunk) => {
					if (!bodyIsActive || !producer) return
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
					if (bodyIsActive && producer) finish(null)
				},
				abort,
			})
		}

		const finishBody: Result = (err) => {
			bodyIsActive = false
			if (err) {
				stopProducer()
				return done(err)
			}
			producer = undefined
			this.runDataCommand(
				(reply) => this.#smtp.finishData(reply, encoder.isAtLineStart),
				done
			)
		}

		this.runWithCloseFallback(startBody, finishBody, stopProducer)
	}
}
