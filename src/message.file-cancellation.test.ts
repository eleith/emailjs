import { setImmediate } from 'node:timers/promises'
import { simpleParser } from 'mailparser'
import { beforeEach, expect, it, vi } from 'vitest'
import { Message } from './message.js'

const fs = vi.hoisted(() => ({
	open: vi.fn(),
	read: vi.fn<(buffer: Buffer) => Promise<{ bytesRead: number }>>(),
	close: vi.fn<() => Promise<void>>(),
}))
vi.mock('node:fs/promises', () => ({ open: fs.open }))

const file = { read: fs.read, close: fs.close }

beforeEach(() => {
	vi.resetAllMocks()
	fs.open.mockResolvedValue(file)
	fs.close.mockResolvedValue(undefined)
})

function attachmentMessage() {
	return new Message({
		from: 'sender@example.test',
		to: 'recipient@example.test',
		text: 'body',
		attachment: { path: 'attachment.txt', name: 'attachment.txt' },
	})
}

function pending<T>() {
	let resolve!: (value: T) => void
	const result = new Promise<T>((done) => {
		resolve = done
	})
	return { result, resolve }
}

it('does not open a file before all MIME metadata is prepared', async () => {
	const error = new Error('Could not read attachment headers')
	const message = attachmentMessage().attach({
		data: 'later part',
		get headers(): never {
			throw error
		},
	})

	await expect(message.readAsync()).rejects.toBe(error)
	expect(fs.open).not.toHaveBeenCalled()
})

it('skips metadata preparation when cancelled before the first render tick', async () => {
	const inspect = vi.fn()
	const message = new Message({
		attachment: {
			path: 'attachment.txt',
			get headers() {
				inspect()
				return {}
			},
		},
	})

	message.stream().cancel()
	await setImmediate()
	expect(inspect).not.toHaveBeenCalled()
	expect(fs.open).not.toHaveBeenCalled()
})

it('closes a file that opens after the producer was cancelled, without reading it', async () => {
	const opening = pending<typeof file>()
	fs.open.mockReturnValueOnce(opening.result)
	const stream = attachmentMessage().stream()
	await setImmediate()
	expect(fs.open).toHaveBeenCalledTimes(1)

	stream.cancel()
	opening.resolve(file)
	await setImmediate()
	expect(fs.read).not.toHaveBeenCalled()
	expect(fs.close).toHaveBeenCalledTimes(1)
})

it('waits for an in-flight read before closing a cancelled attachment', async () => {
	const reading = pending<{ bytesRead: number }>()
	fs.read.mockReturnValueOnce(reading.result)
	const stream = attachmentMessage().stream()
	await setImmediate()
	expect(fs.read).toHaveBeenCalledTimes(1)

	stream.cancel()
	expect(fs.close).not.toHaveBeenCalled()
	const end = vi.fn()
	const fail = vi.fn()
	stream.on('end', end)
	stream.on('error', fail)
	reading.resolve({ bytesRead: fs.read.mock.calls[0][0].length })
	await setImmediate()
	expect(fs.read).toHaveBeenCalledTimes(1)
	expect(fs.close).toHaveBeenCalledTimes(1)
	expect(end).not.toHaveBeenCalled()
	expect(fail).not.toHaveBeenCalled()
})

it('reports the read error after closing the file, even if close also fails', async () => {
	const readError = new Error('file read failed')
	fs.read.mockRejectedValueOnce(readError)
	fs.close.mockRejectedValueOnce(new Error('file close failed'))
	await expect(attachmentMessage().readAsync()).rejects.toBe(readError)
	expect(fs.close).toHaveBeenCalledTimes(1)
})

it('keeps reading after a short read and encodes the complete file', async () => {
	fs.read
		.mockImplementationOnce(async (buffer) => ({
			bytesRead: buffer.write('a'),
		}))
		.mockImplementationOnce(async (buffer) => ({
			bytesRead: buffer.write('bcde'),
		}))
		.mockResolvedValueOnce({ bytesRead: 0 })
	const message = await simpleParser(await attachmentMessage().readAsync())
	expect(message.attachments[0].content.toString()).toBe('abcde')
	expect(fs.read).toHaveBeenCalledTimes(3)
	expect(fs.close).toHaveBeenCalledTimes(1)
})
