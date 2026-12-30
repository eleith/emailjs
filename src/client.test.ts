import { simpleParser } from 'mailparser'
import { describe, it, expect, onTestFinished, vi } from 'vitest'
import { setImmediate } from 'node:timers/promises'
import { Readable } from 'stream'
import { SMTPClient } from './client.js'
import { BUFFERSIZE, Message } from './message.js'
import { SMTPErrorStates } from './error.js'
import { scriptedRelay } from './test/scripted-relay.js'

describe('SMTPClient', () => {
	it('does not expose its managed connection, even as the logger receiver', () => {
		const logger = vi.fn()
		const client = new SMTPClient({ logger })
		scriptedRelay(client)
		expect('smtp' in client).toBe(false)
		client.send(
			new Message({
				from: 'me@example.test',
				to: 'you@example.test',
				text: 'hi',
			}),
			vi.fn()
		)
		expect(logger).toHaveBeenCalled()
		for (const receiver of logger.mock.contexts)
			expect(receiver).toBeUndefined()
	})

	it('uses its own delivery pipeline instead of standalone public methods', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const message = new Message({
			from: 'sender@example.test',
			to: 'recipient@example.test',
			text: 'body',
		})
		const validate = vi.spyOn(message, 'checkValidity')
		const createStack = vi.spyOn(client, 'createMessageStack')
		const createStream = vi.spyOn(message, 'stream')

		const delivery = client.sendAsync(message)
		peers[0].greet()
		await peers[0].acceptMessage()
		await expect(delivery).resolves.toBe(message)
		expect(validate).not.toHaveBeenCalled()
		expect(createStack).not.toHaveBeenCalled()
		expect(createStream).not.toHaveBeenCalled()
	})

	it.each([false, true])(
		'preserves quoted local-parts in SMTP and MIME (return path: %s)',
		async (useReturnPath) => {
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const from = '"sales@east"@origin.test'
			const recipient = useReturnPath
				? 'orders@[IPv6:2001:db8::7]'
				: String.raw`"orders@west \"priority\""@delivery.test`
			const to = useReturnPath ? `Dispatch: ${recipient};` : recipient
			const returnPath = '"bounces@east"@origin.test'
			const message = new Message({
				from,
				to,
				...(useReturnPath ? { 'return-path': returnPath } : {}),
				text: 'body',
			})

			const delivery = client.sendAsync(message)
			const [relay] = peers
			relay.greet()
			const writes = await relay.acceptMessage()
			await expect(delivery).resolves.toBe(message)
			expect(writes.slice(0, 2)).toEqual([
				`mail FROM:<${useReturnPath ? returnPath : from}>\r\n`,
				`RCPT TO:<${recipient}>\r\n`,
			])
			const parsed = await simpleParser(writes.slice(3, -1).join(''))
			expect(parsed.from).toMatchObject({ value: [{ address: from }] })
			const mailbox = { address: recipient }
			expect(parsed.to).toMatchObject({
				value: [
					useReturnPath ? { name: 'Dispatch', group: [mailbox] } : mailbox,
				],
			})
		}
	)

	it('captures a separate envelope and MIME view for each send of the same message', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const recipients = ['first@example.test']
		const readRecipients = vi.fn(() => recipients)
		const headers = { 'X-Snapshot': 'first attachment' }
		const bytes = Buffer.from([0, 0xff])
		// Exercise Buffer data as accepted from JavaScript callers.
		const related = Object.defineProperty({ headers }, 'data', { value: bytes })
		const message = new Message({
			from: 'first-sender@example.test',
			'return-path': 'bounces@example.test',
			text: 'body',
			attachment: { data: 'root', related: [related] },
		})
		Object.defineProperty(message.header, 'to', {
			enumerable: true,
			get: readRecipients,
		})

		const firstDone = vi.fn()
		const secondDone = vi.fn()
		const firstBody = bytes.toString('base64')
		client.send(message, firstDone)
		expect(readRecipients).toHaveBeenCalledTimes(1)
		delete message.header['return-path']
		message.header.from = 'second-sender@example.test'
		recipients[0] = 'second@example.test'
		headers['X-Snapshot'] = 'second attachment'
		bytes[0] = 1
		const secondBody = bytes.toString('base64')
		client.send(message, secondDone)
		expect(readRecipients).toHaveBeenCalledTimes(2)
		const waiting = client.queue
		expect(waiting[0].message).toBe(message)
		expect(waiting[0]).not.toHaveProperty('callback')
		Reflect.set(waiting[0].to[0], 'address', 'changed-in-view@example.test')
		Reflect.set(waiting, 'length', 0)
		expect(client.queue).toHaveLength(1)
		message.header.from = 'changed-sender@example.test'
		recipients[0] = 'changed@example.test'
		headers['X-Snapshot'] = 'changed attachment'
		bytes[0] = 2

		const [relay] = peers
		relay.greet()
		expect(firstDone).not.toHaveBeenCalled()
		const firstWrites = await relay.acceptMessage()
		expect(firstDone).toHaveBeenCalledExactlyOnceWith(null, message)
		expect(secondDone).not.toHaveBeenCalled()

		const secondWrites = await relay.acceptMessage()
		expect(firstDone).toHaveBeenCalledTimes(1)
		expect(secondDone).toHaveBeenCalledExactlyOnceWith(null, message)

		expect(readRecipients).toHaveBeenCalledTimes(2)
		expect(firstWrites).toContain('mail FROM:<bounces@example.test>\r\n')
		expect(firstWrites).toContain('RCPT TO:<first@example.test>\r\n')
		expect(secondWrites).toContain('mail FROM:<second-sender@example.test>\r\n')
		expect(secondWrites).toContain('RCPT TO:<second@example.test>\r\n')

		const firstWire = firstWrites.join('')
		const secondWire = secondWrites.join('')
		expect(firstWire).toContain('From: first-sender@example.test\r\n')
		expect(firstWire).toContain('Return-Path: <bounces@example.test>\r\n')
		expect(firstWire).toContain('To: first@example.test\r\n')
		expect(firstWire).toContain('X-Snapshot: first attachment\r\n')
		expect(firstWire).toContain(`\r\n\r\n${firstBody}\r\n`)
		expect(secondWire).toContain('From: second-sender@example.test\r\n')
		expect(secondWire).not.toContain('Return-Path:')
		expect(secondWire).toContain('To: second@example.test\r\n')
		expect(secondWire).toContain('X-Snapshot: second attachment\r\n')
		expect(secondWire).toContain(`\r\n\r\n${secondBody}\r\n`)
	})

	it('captures header membership before invoking an address getter', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const message = new Message({ from: 'sender@example.test', text: 'body' })
		Object.defineProperty(message.header, 'to', {
			configurable: true,
			enumerable: true,
			get() {
				delete message.header.to
				message.header.cc = 'added@example.test'
				return 'recipient@example.test'
			},
		})

		const delivery = client.sendAsync(message)
		const [relay] = peers
		relay.greet()
		const writes = await relay.acceptMessage()
		await expect(delivery).resolves.toBe(message)
		expect(writes).toContain('RCPT TO:<recipient@example.test>\r\n')
		expect(writes).not.toContain('RCPT TO:<added@example.test>\r\n')
		const mime = writes.join('')
		expect(mime).toContain('To: recipient@example.test\r\n')
		expect(mime).not.toContain('Cc: added@example.test\r\n')
	})

	it.each([true, false])(
		'reads recipient list entries once (visible header: %s)',
		async (enumerable) => {
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const message = new Message({ from: 'sender@example.test', text: 'body' })
			const recipients = ['unused@example.test']
			const readEntry = vi
				.fn<() => string>(() => {
					throw new Error('address list entry was reread')
				})
				.mockReturnValueOnce('recipient@example.test')
			Object.defineProperty(recipients, '0', { get: readEntry })
			Object.defineProperty(message.header, 'to', {
				enumerable,
				value: recipients,
			})

			const delivery = client.sendAsync(message)
			const [relay] = peers
			relay.greet()
			const writes = await relay.acceptMessage()
			await expect(delivery).resolves.toBe(message)
			expect(readEntry).toHaveBeenCalledTimes(1)
			expect(writes).toContain('RCPT TO:<recipient@example.test>\r\n')
			expect(writes.join('').includes('To: recipient@example.test\r\n')).toBe(
				enumerable
			)
		}
	)

	it('rejects an empty envelope before preparing attachments', () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const inspectAttachment = vi.fn(() => {
			throw new Error('attachment metadata should not be inspected')
		})
		const message = new Message({
			from: 'sender@example.test',
			attachment: {
				data: 'note',
				get headers() {
					return inspectAttachment()
				},
			},
		})
		message.header.to = []

		const done = vi.fn()
		client.send(message, done)
		expect(done).toHaveBeenCalledTimes(1)
		const [error, returned] = done.mock.calls[0]
		expect(error).toMatchObject({ message: 'No recipients found in message' })
		expect(returned).toBe(message)
		expect(inspectAttachment).not.toHaveBeenCalled()
		expect(peers).toHaveLength(0)
	})

	it('reads an address getter on plain send options only once', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const readTo = vi
			.fn<() => string>()
			.mockReturnValueOnce('recipient@example.test')
		const options = {
			from: 'sender@example.test',
			get to() {
				return readTo()
			},
			subject: 'subject',
			text: 'body',
		}
		const delivery = client.sendAsync(options)
		const [relay] = peers
		relay.greet()
		const writes = await relay.acceptMessage()
		await expect(delivery).resolves.toBeInstanceOf(Message)
		expect(readTo).toHaveBeenCalledTimes(1)
		expect(writes[1]).toBe('RCPT TO:<recipient@example.test>\r\n')
		expect(writes.join('')).toContain('To: recipient@example.test\r\n')
	})

	it.each(['subject', 'Subject'] as const)(
		'encodes Unicode %s options before sending',
		async (key) => {
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const message = new Message({
				from: 'sender@example.test',
				to: 'recipient@example.test',
				[key]: 'Café',
				text: 'body',
			})
			const done = vi.fn()
			client.send(message, done)
			expect(done).not.toHaveBeenCalled()
			const [relay] = peers
			relay.greet()
			const writes = await relay.acceptMessage()
			expect(done).toHaveBeenCalledExactlyOnceWith(null, message)
			const mime = writes.slice(3, -1).join('')
			expect(mime).toMatch(/^Subject: [\x20-\x7e]+\r$/m)
			expect((await simpleParser(mime)).subject).toBe('Café')
		}
	)

	it('rejects a visible address list with non-string entries', () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const message = new Message({ from: 'sender@example.test', text: 'body' })
		Object.defineProperty(message.header, 'to', {
			enumerable: true,
			value: [42, 'recipient@example.test'],
		})

		const done = vi.fn()
		client.send(message, done)
		expect(done).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ message: 'Invalid SMTP envelope recipient' }),
			message
		)
		expect(peers).toHaveLength(0)
	})

	it.each([
		{ field: 'sender', from: 'Sender Name', to: 'first@example.test' },
		{
			field: 'recipient',
			from: 'sender@example.test',
			to: ['first@example.test', 'second\0@example.test'],
		},
		...[
			'(memo@annotation.test)',
			'"memo@annotation.test"',
			'first@example.test second@example.test',
		].map((input) => ({
			field: 'recipient',
			from: 'sender@example.test',
			to: ['valid@example.test', input],
		})),
	])(
		'rejects an invalid envelope $field before dialing and leaves the client usable ($to)',
		async ({ field, from, to }) => {
			const client = new SMTPClient({ domain: 'client.test' })
			const peers = scriptedRelay(client)
			const invalid = new Message({ from, to, text: 'body' })
			const next = new Message({
				from: 'next-sender@example.test',
				to: 'next-recipient@example.test',
				text: 'next body',
			})
			const rejected = vi.fn()
			const delivered = vi.fn()
			client.send(invalid, rejected)
			expect(peers).toHaveLength(0)
			expect(rejected).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ message: `Invalid SMTP envelope ${field}` }),
				invalid
			)
			client.send(next, delivered)
			const [relay] = peers
			relay.greet()
			expect(peers).toHaveLength(1)
			expect(relay.write.mock.calls).toEqual([
				['ehlo client.test\r\n'],
				['mail FROM:<next-sender@example.test>\r\n'],
			])
			const writes = await relay.acceptMessage()
			expect(writes).toContain('RCPT TO:<next-recipient@example.test>\r\n')
			expect(delivered).toHaveBeenCalledExactlyOnceWith(null, next)
			const writesBeforeRejection = relay.write.mock.calls.length
			await expect(client.sendAsync(invalid)).rejects.toThrow(
				`Invalid SMTP envelope ${field}`
			)
			expect(relay.write).toHaveBeenCalledTimes(writesBeforeRejection)
		}
	)

	it('client deduplicates recipients', () => {
		const msg = {
			from: 'zelda@gmail.com',
			to: 'gannon@gmail.com',
			cc: 'gannon@gmail.com',
			bcc: 'gannon@gmail.com',
		}
		const stack = new SMTPClient({ host: 'localhost' }).createMessageStack(
			new Message(msg)
		)
		expect(stack.to.length).toBe(1)
		expect(stack.to[0].address).toBe('gannon@gmail.com')
	})

	describe('recipient groups', () => {
		it.each(['to', 'cc', 'bcc'] as const)(
			'uses the members of %s groups as envelope recipients',
			(field) => {
				const client = new SMTPClient({ host: '127.0.0.1' })
				const msg = new Message({
					from: 'sender@origin.test',
					[field]:
						'Dispatch: Mira <mira@delivery.test>, Otis <otis@delivery.test>;',
				})
				const stack = client.createMessageStack(msg)
				expect(stack.to.map(({ address }) => address)).toEqual([
					'mira@delivery.test',
					'otis@delivery.test',
				])
				expect(stack.from).toBe('sender@origin.test')
			}
		)

		it.each(['to', 'cc', 'bcc'] as const)(
			'flattens groups in %s arrays assigned after construction',
			(field) => {
				const client = new SMTPClient({ host: '127.0.0.1' })
				const msg = new Message({
					from: 'sender@origin.test',
					[field]: 'initial@delivery.test',
				})
				msg.header[field] = [
					'first@delivery.test',
					'Dispatch: mira@delivery.test, otis@delivery.test;',
					'Private:;',
					'last@delivery.test',
				]
				expect(
					client.createMessageStack(msg).to.map(({ address }) => address)
				).toEqual([
					'first@delivery.test',
					'mira@delivery.test',
					'otis@delivery.test',
					'last@delivery.test',
				])
			}
		)

		it('preserves case-sensitive cross-header deduplication and duplicates within each header', () => {
			const client = new SMTPClient({ host: '127.0.0.1' })
			const msg = new Message({
				from: 'sender@origin.test',
				to: 'Dispatch: mira@delivery.test, mira@delivery.test, Mira@delivery.test;',
				cc: 'Review: mira@delivery.test, otis@delivery.test, otis@delivery.test;',
				bcc: 'Archive: otis@delivery.test, archive@delivery.test;',
			})
			expect(
				client.createMessageStack(msg).to.map(({ address }) => address)
			).toEqual([
				'mira@delivery.test',
				'mira@delivery.test',
				'Mira@delivery.test',
				'otis@delivery.test',
				'otis@delivery.test',
				'archive@delivery.test',
			])
		})

		it.each(['to', 'cc', 'bcc'] as const)(
			'rejects an empty %s group before attempting a connection',
			async (field) => {
				const client = new SMTPClient({ host: '127.0.0.1' })
				const peers = scriptedRelay(client)
				const msg = new Message({
					from: 'sender@origin.test',
					[field]: 'Private:;',
				})

				await expect(client.sendAsync(msg)).rejects.toThrow(
					'No recipients found in message'
				)
				expect(peers).toHaveLength(0)
				expect(client.queue).toEqual([])
			}
		)

		it('sends BCC group recipients with only empty visible groups and reports a rejected RCPT', async () => {
			const client = new SMTPClient({ host: '127.0.0.1' })
			const msg = new Message({
				from: 'sender@origin.test',
				to: 'Private:;',
				cc: 'Review:;',
				bcc: 'Archive: mira@delivery.test, otis@delivery.test;, archive@delivery.test',
			})
			const peers = scriptedRelay(client)
			const delivery = client.sendAsync(msg)
			const [relay] = peers
			relay.greet()
			relay.reply('250 sender')
			relay.reply('250 recipient')
			relay.reply('250 recipient')
			expect(relay.write.mock.calls.slice(2)).toEqual([
				['RCPT TO:<mira@delivery.test>\r\n'],
				['RCPT TO:<otis@delivery.test>\r\n'],
				['RCPT TO:<archive@delivery.test>\r\n'],
			])
			relay.reply('550 Recipient rejected')
			expect(relay.write).toHaveBeenLastCalledWith('rset\r\n')
			relay.reply('250 reset')
			await expect(delivery).rejects.toMatchObject({
				code: SMTPErrorStates.BADRESPONSE,
				smtp: expect.stringContaining('550 Recipient rejected'),
			})
		})
	})

	it('client accepts return path', () => {
		const msg = {
			from: 'zelda@gmail.com',
			to: 'gannon@gmail.com',
			'return-path': 'link@gmail.com',
		}
		const stack = new SMTPClient({ host: 'localhost' }).createMessageStack(
			new Message(msg)
		)
		expect(stack.to.length).toBe(1)
		expect(stack.to[0].address).toBe('gannon@gmail.com')
		expect(stack.returnPath).toBe('link@gmail.com')
	})

	it('client discards bad return path', () => {
		const msg = {
			from: 'zelda@gmail.com',
			to: 'gannon@gmail.com',
			'return-path': '  ',
		}
		const stack = new SMTPClient({ host: 'localhost' }).createMessageStack(
			new Message(msg)
		)
		expect(stack.to.length).toBe(1)
		expect(stack.to[0].address).toBe('gannon@gmail.com')
		expect(stack.returnPath).toBe(undefined)
	})

	it('client accepts array recipients', () => {
		const msg = new Message({
			from: 'zelda@gmail.com',
			to: ['gannon1@gmail.com'],
			cc: ['gannon2@gmail.com'],
			bcc: ['gannon3@gmail.com'],
		})

		const { isValid } = msg.checkValidity()
		const stack = new SMTPClient({ host: 'localhost' }).createMessageStack(msg)

		expect(isValid).toBe(true)
		expect(stack.to.length).toBe(3)
		expect(stack.to.map((x) => x.address)).toEqual([
			'gannon1@gmail.com',
			'gannon2@gmail.com',
			'gannon3@gmail.com',
		])
	})

	it('client accepts array sender', () => {
		const msg = new Message({
			from: ['zelda@gmail.com'],
			to: ['gannon1@gmail.com'],
		})
		const { isValid } = msg.checkValidity()
		expect(isValid).toBe(true)
	})

	it('client constructor throws if `password` supplied without `user`', () => {
		expect(
			() => new SMTPClient({ user: 'anything', password: 'anything' })
		).not.toThrow()
		expect(() => new SMTPClient({ password: 'anything' })).toThrow()
		expect(
			() =>
				new SMTPClient({
					username: 'anything',
					password: 'anything',
				} as Record<string, unknown>)
		).toThrow()
	})

	it('sendAsync rejects if message is invalid', async () => {
		const client = new SMTPClient({ host: 'localhost' })
		await expect(client.sendAsync({} as Message)).rejects.toThrow(
			'message is not a valid Message instance'
		)
	})

	it('client callbacks with error if no recipients found', async () => {
		const client = new SMTPClient({ host: 'localhost' })
		const msg = new Message({
			from: 'me@example.com',
			to: [],
			text: 'hello',
		})

		await expect(client.sendAsync(msg)).rejects.toThrow(
			'No recipients found in message'
		)
	})

	it('client accepts message with only alternative attachment', async () => {
		const client = new SMTPClient({ host: 'localhost' })
		const msg = {
			subject: 'subject',
			from: 'me@example.com',
			to: 'you@example.com',
			attachment: [{ data: '<b>hi</b>', alternative: true }],
			text: '',
		}

		try {
			await client.sendAsync(msg)
		} catch (err) {
			if (err instanceof Error) {
				expect(err.message).not.toBe('message is not a valid Message instance')
			}
		}
	})

	it('sends the stream captured from plain options without reading it before DATA', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const html = '<p>Streamed alternative</p>'
		const read = vi.fn(function (this: Readable) {
			this.push(html)
			this.push(null)
		})
		const stream = new Readable({ read })
		onTestFinished(() => {
			stream.destroy()
		})
		const getStream = vi
			.fn<() => Readable | undefined>()
			.mockReturnValueOnce(stream)
		const done = vi.fn()
		client.send(
			{
				from: 'sender@example.test',
				to: 'recipient@example.test',
				subject: 'subject',
				attachment: {
					alternative: true,
					get stream() {
						return getStream()
					},
				},
			},
			done
		)

		expect(peers).toHaveLength(1)
		const [relay] = peers
		relay.greet()
		relay.acceptEnvelope()
		await setImmediate()
		expect(read).not.toHaveBeenCalled()
		const startOfMime = relay.write.mock.calls.length
		await relay.acceptData()
		expect(done).toHaveBeenCalledExactlyOnceWith(null, expect.any(Message))
		const mime = relay.write.mock.calls
			.slice(startOfMime, -1)
			.map(([data]) => data)
			.join('')
		expect((await simpleParser(mime)).html).toBe(html)
		expect(getStream).toHaveBeenCalledTimes(1)
	})

	it('rejects a prepared alternative with no source when plain options have no text', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		await expect(
			client.sendAsync({
				from: 'sender@example.test',
				to: 'recipient@example.test',
				subject: 'subject',
				attachment: { alternative: true },
			})
		).rejects.toThrow('attachment has no data associated with it')
		expect(peers).toHaveLength(0)
	})

	it('client accepts array attachments', () => {
		const msg = {
			from: 'zelda@gmail.com',
			to: 'gannon@gmail.com',
			subject: 'Attachments',
			attachment: [
				{ data: 'first attachment', name: 'first.txt', alternative: true },
				{ data: 'second attachment', name: 'second.txt', alternative: true },
			],
		}
		const client = new SMTPClient({ host: 'localhost' })
		client.send(msg, (cb) => {
			expect(cb).toBeDefined()
		})
	})

	it('client accepts single attachment', () => {
		const msg = {
			from: 'zelda@gmail.com',
			to: 'gannon@gmail.com',
			subject: 'Attachments',
			attachment: {
				data: 'first attachment',
				name: 'first.txt',
				alternative: true,
			},
		}
		const client = new SMTPClient({ host: 'localhost' })
		client.send(msg, (cb) => {
			expect(cb).toBeDefined()
		})
	})

	it('client callbacks with error if message fails validity check', async () => {
		const client = new SMTPClient({ host: 'localhost' })
		const msg = new Message({
			to: 'you@example.com',
			text: 'hello',
		})

		await expect(client.sendAsync(msg)).rejects.toThrow(
			'Message must have a `from` header'
		)
	})

	it('rejects invalid prepared MIME before connecting or starting attachments', () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const read = vi.fn()
		const stream = new Readable({ read })
		onTestFinished(() => {
			stream.destroy()
		})
		const message = new Message({
			from: 'sender@example.test',
			to: 'recipient@example.test',
			text: 'body',
			attachment: [
				{ stream },
				{ data: 'note', headers: { 'X Note': 'invalid name' } },
			],
		})
		const done = vi.fn()
		client.send(message, done)

		expect(done).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ message: 'Invalid MIME header name' }),
			message
		)
		expect(client.queue).toEqual([])
		expect(peers).toHaveLength(0)
		expect(stream.readableFlowing).toBeNull()
		expect(read).not.toHaveBeenCalled()
	})

	it('rejects an unreadable top-level source before connecting', () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const stream = Readable.from([])
		stream.readable = false
		const message = new Message({
			from: 'sender@example.test',
			to: 'recipient@example.test',
			attachment: { stream },
		})
		const done = vi.fn()
		client.send(message, done)
		expect(done).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ message: 'attachment stream is not readable' }),
			message
		)
		expect(peers).toHaveLength(0)
	})

	it('aborts a prepared delivery on source failure and sends the next queued message', async () => {
		const client = new SMTPClient({ host: 'localhost' })
		const peers = scriptedRelay(client)

		const sourceError = new Error('stream kaboom')
		const stream = new Readable({
			read() {
				this.emit('error', sourceError)
			},
		})

		const msg = new Message({
			from: 'me@example.com',
			to: 'you@example.com',
			text: 'hi',
			attachment: { stream, name: 'fail.txt' },
		})

		const failed = expect(client.sendAsync(msg)).rejects.toBe(sourceError)
		const next = new Message({
			from: 'me@example.com',
			to: 'next@example.com',
			text: 'next',
		})
		const nextDelivery = client.sendAsync(next)
		const [relay] = peers
		relay.greet()
		relay.acceptEnvelope()
		relay.reply('354 continue')
		await failed
		const writes = relay.write.mock.calls.map(([data]) => data).join('')
		expect(writes).not.toMatch(/(?:^|\r\n)\.\r\n/)

		expect(peers).toHaveLength(2)
		peers[1].greet()
		const nextWrites = await peers[1].acceptMessage()
		expect(nextWrites).toContain('RCPT TO:<next@example.com>\r\n')
		await expect(nextDelivery).resolves.toBe(next)
	})

	it('stops consuming a caller-owned attachment when the relay disconnects', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		// Leave a read pending until the relay disconnects.
		let startRead!: () => void
		const reading = new Promise<void>((resolve) => (startRead = resolve))
		const read = vi.fn(() => startRead())
		const attachment = new Readable({ read })
		const reportError = vi.fn()
		const pickSource = vi.fn(() => attachment)
		attachment.on('error', reportError)
		onTestFinished(() => {
			attachment.destroy()
		})
		const delivery = client.sendAsync({
			from: 'sender@example.test',
			to: 'recipient@example.test',
			subject: 'Interrupted attachment',
			text: 'body',
			attachment: {
				get stream() {
					return pickSource()
				},
				name: 'paused.txt',
			},
		})
		expect(pickSource).toHaveBeenCalledTimes(1)
		const failed = expect(delivery).rejects.toMatchObject({
			code: SMTPErrorStates.CONNECTIONCLOSED,
		})
		const [relay] = peers
		relay.greet()
		relay.acceptEnvelope()
		await setImmediate()
		expect(read).not.toHaveBeenCalled()
		expect(attachment.readableFlowing).toBeNull()
		expect(attachment.listenerCount('data')).toBe(0)

		relay.reply('354 continue')
		await reading
		expect(pickSource).toHaveBeenCalledTimes(1)
		expect(attachment.readableFlowing).toBe(true)
		expect(attachment.listenerCount('data')).toBe(1)

		relay.disconnect()
		await failed
		expect(attachment.readableFlowing).toBe(false)
		expect(attachment.listenerCount('data')).toBe(0)
		expect(attachment.destroyed).toBe(false)
		// The caller can remove its temporary handler before the pending read fails.
		attachment.off('error', reportError)
		expect(() =>
			attachment.emit('error', new Error('late read error'))
		).not.toThrow()
	})

	it('does not start the next attachment when a body write closes the connection', async () => {
		const client = new SMTPClient({
			logger(entry) {
				if (typeof entry === 'string' && entry.includes('multipart/mixed')) {
					client.close()
				}
			},
		})
		const peers = scriptedRelay(client)
		const nextAttachment = new Readable({ read: vi.fn() })
		const subscribed = vi.fn()
		nextAttachment.on('newListener', (event) => {
			if (event === 'data') subscribed()
		})
		onTestFinished(() => {
			nextAttachment.destroy()
		})

		const delivery = client.sendAsync(
			new Message({
				from: 'sender@example.test',
				to: 'recipient@example.test',
				text: 'body',
				attachment: [
					// Flush the MIME buffer once before rendering the next attachment.
					{ data: 'A'.repeat(BUFFERSIZE), encoded: true, name: 'first.txt' },
					{ stream: nextAttachment, name: 'never-started.txt' },
				],
			})
		)
		const [relay] = peers
		relay.greet()
		relay.reply('250 sender')
		relay.reply('250 recipient')
		relay.reply('354 continue')
		await expect(delivery).rejects.toMatchObject({
			code: SMTPErrorStates.CONNECTIONCLOSED,
		})
		expect(subscribed).not.toHaveBeenCalled()
		expect(relay.write).toHaveBeenLastCalledWith('data\r\n')
	})

	it('client creates message stack with default callback', () => {
		const client = new SMTPClient({ host: 'localhost' })
		const msg = new Message({ from: 'me@example.com', to: 'you@example.com' })
		const stack = client.createMessageStack(msg)
		expect(typeof stack.callback).toBe('function')
		stack.callback(null, msg) // Execute it to ensure it does nothing safely
	})

	it('keeps a retry queued when the login failure callback sends again', () => {
		const client = new SMTPClient({ user: 'user', password: 'password' })
		const peers = scriptedRelay(client)
		const msg = new Message({
			from: 'me@example.test',
			to: 'you@example.test',
			text: 'hi',
		})
		const retry = vi.fn()
		const first = vi.fn(() => client.send(msg, retry))
		client.send(msg, first)
		expect(peers).toHaveLength(1)
		for (let i = 0; i < 2; i++) {
			peers[i].greet('250 AUTH PLAIN')
			expect(peers[i].write).toHaveBeenLastCalledWith(
				expect.stringMatching(/^AUTH PLAIN /i)
			)
			expect(retry).not.toHaveBeenCalled()
			peers[i].reply('535 login failed')
		}
		const failed = expect.objectContaining({ code: SMTPErrorStates.AUTHFAILED })
		expect(first).toHaveBeenCalledExactlyOnceWith(failed, msg)
		expect(retry).toHaveBeenCalledExactlyOnceWith(failed, msg)
		expect(first).toHaveBeenCalledBefore(retry)
		expect(peers).toHaveLength(2)
	})

	it('sendAsync rejects options without the required message fields', async () => {
		const client = new SMTPClient({ host: 'localhost' })

		await expect(
			client.sendAsync({ from: 'me', text: 'hi' } as unknown as Message)
		).rejects.toThrow('message is not a valid Message instance')

		await expect(
			client.sendAsync({ from: 'me', to: 'you' } as unknown as Message)
		).rejects.toThrow('message is not a valid Message instance')
	})

	it.each(['from a callback', 'while idle'])(
		'does not send idle QUIT over another message sent %s',
		async (when) => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
			onTestFinished(() => {
				vi.useRealTimers()
			})
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const message = new Message({
				from: 'me@example.test',
				to: 'you@example.test',
				text: 'hi',
			})
			const onSecond = vi.fn()
			client.send(message, () => {
				if (when === 'from a callback') client.send(message, onSecond)
			})
			const [relay] = peers
			relay.greet()
			await relay.acceptMessage()
			if (when === 'while idle') client.send(message, onSecond)
			vi.advanceTimersByTime(1000)
			expect(relay.write).not.toHaveBeenCalledWith('quit\r\n')
			await relay.acceptMessage()
			expect(onSecond).toHaveBeenCalledExactlyOnceWith(null, message)
			vi.advanceTimersByTime(999)
			expect(relay.write).not.toHaveBeenCalledWith('quit\r\n')
			vi.advanceTimersByTime(1)
			expect(relay.write).toHaveBeenLastCalledWith('quit\r\n')
		}
	)

	it.each(['relay reply', 'explicit close', 'relay disconnect'])(
		'resumes queued mail after idle QUIT ends with %s',
		async (shutdown) => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
			onTestFinished(() => {
				vi.useRealTimers()
			})
			const message = new Message({
				from: 'me@example.test',
				to: 'you@example.test',
				text: 'hi',
			})
			const onQueued = vi.fn()
			const client = new SMTPClient({
				logger(entry) {
					if (
						shutdown === 'relay disconnect' &&
						entry === 'smtp connection destroyed!'
					)
						client.send(message, onQueued)
				},
			})
			const peers = scriptedRelay(client)
			const delivery = client.sendAsync(message)
			const [relay] = peers
			relay.greet()
			await relay.acceptMessage()
			await delivery
			vi.advanceTimersByTime(1000)
			expect(relay.write).toHaveBeenLastCalledWith('quit\r\n')
			if (shutdown !== 'relay disconnect') client.send(message, onQueued)
			if (shutdown === 'relay reply') relay.reply('221 bye')
			else if (shutdown === 'explicit close') client.close()
			else relay.disconnect()

			// Don't reconnect inside the old QUIT callback or the close logger.
			expect(peers).toHaveLength(1)
			expect(onQueued).not.toHaveBeenCalled()
			await Promise.resolve()
			expect(peers).toHaveLength(2)
			peers[1].greet()
			await peers[1].acceptMessage()
			expect(onQueued).toHaveBeenCalledExactlyOnceWith(null, message)
			client.close()
			expect(vi.getTimerCount()).toBe(0)
		}
	)
})
