import type { PathLike } from 'node:fs'
import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'

export type AttachmentSource =
	| { path: PathLike; chunkSize: number }
	| { stream: Readable }

interface AttachmentReceiver {
	write(chunk: Buffer): void
	end(): void
	fail(error: Error): void
}

export interface AttachmentReader {
	start(paused: boolean): void
	pause(): void
	resume(): void
	stop(): void
}

async function* readFileChunks(
	path: PathLike,
	chunkSize: number,
	keepReading: () => boolean
) {
	const file = await open(path, 'r')
	let readFailed = false
	try {
		// An iterator return cannot interrupt a pending open or read.
		while (keepReading()) {
			const buffer = Buffer.alloc(chunkSize)
			const { bytesRead } = await file.read(buffer, 0, buffer.length, null)
			if (!bytesRead || !keepReading()) return
			yield buffer.subarray(0, bytesRead)
		}
	} catch (error) {
		readFailed = true
		throw error
	} finally {
		await file.close().catch((error: unknown) => {
			if (!readFailed) throw error
		})
	}
}

// A partially consumed stream cannot be reused to serialize a whole attachment.
const usedStreams = new WeakSet<Readable>()
const guardedStreams = new WeakSet<Readable>()

// A detached stream can still report the result of a read it already started.
// Keep this independent of the receiver: the message may already be gone.
function guardLateError(stream: Readable) {
	if (guardedStreams.has(stream)) return
	guardedStreams.add(stream)
	const removeGuard = () => {
		guardedStreams.delete(stream)
		stream.off('error', removeGuard)
		stream.off('close', removeGuard)
	}
	stream.once('error', removeGuard)
	stream.once('close', removeGuard)
}

// Preparing a reader does no I/O. The renderer keeps its stop handle before
// start(), since subscribing to a caller's stream can run caller code.
export function createAttachmentReader(
	source: AttachmentSource,
	receiver: AttachmentReceiver
): AttachmentReader {
	let state: 'idle' | 'reading' | 'stopped' = 'idle'
	let input: Readable | undefined
	let wasFlowing = false

	const onData = (chunk: Buffer | string) => {
		if (state === 'reading') {
			receiver.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
		}
	}
	const onEnd = () => finish()
	const onError = (error: Error) => {
		if (stopReading()) receiver.fail(error)
	}
	const onClose = () => finish(new Error('attachment stream closed before end'))
	const listeners = [
		['error', onError],
		['close', onClose],
		['end', onEnd],
		['data', onData],
	] as const

	function takeInput() {
		const stream = input
		input = undefined
		state = 'stopped'
		return stream
	}

	function unsubscribe(stream: Readable) {
		for (const [event, listener] of listeners) stream.off(event, listener)
	}

	function finish(error?: Error) {
		const stream = takeInput()
		if (!stream) return
		unsubscribe(stream)
		if (error) receiver.fail(error)
		else receiver.end()
	}

	function stopReading() {
		const stream = takeInput()
		if (!stream) return false
		guardLateError(stream)
		unsubscribe(stream)
		if ('path' in source) stream.destroy()
		else if (!wasFlowing && stream.listenerCount('data') === 0) stream.pause()
		return true
	}

	return {
		start(paused) {
			if (state !== 'idle') return
			let stream: Readable
			if ('path' in source) {
				const chunks = readFileChunks(
					source.path,
					source.chunkSize,
					() => state === 'reading'
				)
				stream = Readable.from(chunks, {
					objectMode: false,
					highWaterMark: source.chunkSize,
				})
			} else {
				stream = source.stream
				if (usedStreams.has(stream) || !stream.readable) {
					state = 'stopped'
					return receiver.fail(
						new Error(
							'attachment stream is not readable or has already been used'
						)
					)
				}
				usedStreams.add(stream)
			}
			input = stream
			state = 'reading'
			wasFlowing = stream.readableFlowing === true
			for (const [event, listener] of listeners) {
				stream.on(event, listener)
				// Node inserts the listener after running any newListener hook.
				if (input !== stream) {
					stream.off(event, listener)
					return
				}
			}
			if (paused) stream.pause()
			else stream.resume()
		},
		pause() {
			input?.pause()
		},
		resume() {
			input?.resume()
		},
		stop: stopReading,
	}
}
