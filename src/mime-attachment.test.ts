import { Readable } from 'node:stream'
import { expect, it } from 'vitest'
import { prepareMimeAttachment } from './mime-attachment.js'

it('captures the file path and prepares its declared encoding together with its encoder', () => {
	const path = new URL('file:///attachment.txt')
	const headers = Object.setPrototypeOf(
		{ 'Content-Type': 'application/x-fixture' },
		{ 'content-transfer-encoding': '7bit' }
	)
	const prepared = prepareMimeAttachment({ path, headers })

	path.pathname = '/changed.txt'
	headers['content-transfer-encoding'] = 'base64'

	if (prepared.kind !== 'source' || !('path' in prepared.source)) {
		throw new Error('Expected file attachment')
	}
	expect(String(prepared.source.path)).toBe('file:///attachment.txt')
	expect(prepared.headers).toContain('Content-Transfer-Encoding: 7bit\r\n')
	expect(prepared.encoding).toBe('ascii')
})

it('copies a mutable Buffer path', () => {
	const path = Buffer.from('attachment.txt')
	const prepared = prepareMimeAttachment({ path })
	path.fill(0)

	if (prepared.kind !== 'source' || !('path' in prepared.source)) {
		throw new Error('Expected file attachment')
	}
	expect(prepared.source.path).toEqual(Buffer.from('attachment.txt'))
})

it.each(['stream', 'data'])(
	'rejects a conflicting transfer encoding for unencoded %s',
	(kind) => {
		const source =
			kind === 'stream' ? { stream: Readable.from(['note']) } : { data: 'note' }
		expect(() =>
			prepareMimeAttachment({
				...source,
				headers: { 'Content-Transfer-Encoding': '7bit' },
			})
		).toThrow('Stream and unencoded data attachments require Base64')
		if (source.stream) expect(source.stream.readableFlowing).toBeNull()
	}
)
