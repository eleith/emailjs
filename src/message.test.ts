import { once } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { describe, it, expect, vi } from 'vitest'
import { PassThrough, Readable } from 'stream'
import { simpleParser } from 'mailparser'
import { BUFFERSIZE, Message } from './message.js'

describe('Message', () => {
	it('message validation fails without `from` header', () => {
		const msg = new Message({})
		const { isValid, validationError } = msg.checkValidity()
		expect(isValid).toBe(false)
		expect(validationError).toBe('Message must have a `from` header')
	})

	it('message validation fails without `to`, `cc`, or `bcc` header', () => {
		const { isValid, validationError } = new Message({
			from: 'piglet@gmail.com',
		}).checkValidity()

		expect(isValid).toBe(false)
		expect(validationError).toBe(
			'Message must have at least one `to`, `cc`, or `bcc` header'
		)
	})

	it('message validation succeeds with only `to` recipient header (string)', () => {
		const { isValid, validationError } = new Message({
			from: 'piglet@gmail.com',
			to: 'pooh@gmail.com',
		}).checkValidity()

		expect(isValid).toBe(true)
		expect(validationError).toBeUndefined()
	})

	it('message validation succeeds with only `to` recipient header (array)', () => {
		const { isValid, validationError } = new Message({
			from: 'piglet@gmail.com',
			to: ['pooh@gmail.com'],
		}).checkValidity()

		expect(isValid).toBe(true)
		expect(validationError).toBeUndefined()
	})

	it('message validation succeeds with only `cc` recipient header (string)', () => {
		const { isValid, validationError } = new Message({
			from: 'piglet@gmail.com',
			cc: 'pooh@gmail.com',
		}).checkValidity()

		expect(isValid).toBe(true)
		expect(validationError).toBeUndefined()
	})

	it('message validation succeeds with only `cc` recipient header (array)', () => {
		const { isValid, validationError } = new Message({
			from: 'piglet@gmail.com',
			cc: ['pooh@gmail.com'],
		}).checkValidity()

		expect(isValid).toBe(true)
		expect(validationError).toBeUndefined()
	})

	it('message validation succeeds with only `bcc` recipient header (string)', () => {
		const { isValid, validationError } = new Message({
			from: 'piglet@gmail.com',
			bcc: 'pooh@gmail.com',
		}).checkValidity()

		expect(isValid).toBe(true)
		expect(validationError).toBeUndefined()
	})

	it('message validation succeeds with only `bcc` recipient header (array)', () => {
		const { isValid, validationError } = new Message({
			from: 'piglet@gmail.com',
			bcc: ['pooh@gmail.com'],
		}).checkValidity()

		expect(isValid).toBe(true)
		expect(validationError).toBeUndefined()
	})

	it('message validation fails with non-existent file', () => {
		const msg = new Message({
			from: 'me',
			to: 'you',
			attachment: { path: 'non-existent-file.txt' },
		})
		const { isValid, validationError } = msg.checkValidity()
		expect(isValid).toBe(false)
		expect(validationError).toContain('does not exist')
	})

	it('message validation fails with unreadable stream', () => {
		const stream = new Readable()
		stream.readable = false
		const msg = new Message({
			from: 'me',
			to: 'you',
			attachment: { stream },
		})
		const { isValid, validationError } = msg.checkValidity()
		expect(isValid).toBe(false)
		expect(validationError).toContain('stream is not readable')
	})

	it('reports an attachment stream that closes before ending', async () => {
		const stream = new Readable({
			read() {
				this.destroy()
			},
		})
		const message = new Message({
			from: 'sender@example.test',
			to: 'recipient@example.test',
			attachment: { stream, name: 'closed.txt' },
		})
		await expect(message.readAsync()).rejects.toThrow(
			'attachment stream closed before end'
		)
	})

	it('does not resume an attachment that fails during listener registration', async () => {
		const read = vi.fn()
		const stream = new Readable({ read })
		const setupError = new Error('attachment setup failed')
		stream.on('newListener', (event) => {
			if (event === 'data') stream.emit('error', setupError)
		})
		const message = new Message({
			from: 'sender@example.test',
			to: 'recipient@example.test',
			attachment: { stream, name: 'not-started.txt' },
		})
		await expect(message.readAsync()).rejects.toBe(setupError)
		await setImmediate()
		expect(stream.listenerCount('data')).toBe(0)
		expect(stream.readableFlowing).not.toBe(true)
		expect(read).not.toHaveBeenCalled()
		stream.destroy()
	})

	it('requires a fresh attachment stream when retrying after cancellation', async () => {
		const stream = new PassThrough()
		const message = new Message({
			from: 'sender@example.test',
			to: 'recipient@example.test',
			attachment: { stream, name: 'one-shot.txt' },
		})
		const first = message.stream()
		await setImmediate()
		stream.write('already consumed')
		first.cancel()
		expect(stream.destroyed).toBe(false)
		await expect(message.readAsync()).rejects.toThrow('has already been used')
		stream.destroy()
	})

	it('leaves another consumer of a borrowed stream running after cancellation', async () => {
		const stream = new PassThrough()
		const caller = vi.fn()
		stream.on('data', caller)
		const producer = new Message({
			from: 'sender@example.test',
			to: 'recipient@example.test',
			attachment: { stream, name: 'borrowed.txt' },
		}).stream()
		await setImmediate()
		producer.cancel()

		expect(stream.listeners('data')).toEqual([caller])
		stream.write('for the caller')
		expect(caller).toHaveBeenCalledExactlyOnceWith(
			Buffer.from('for the caller')
		)
		stream.destroy()
	})

	it('uses prepared metadata for later MIME parts', async () => {
		const stream = new PassThrough()
		const headers = { 'X-Note': 'original' }
		const message = new Message({
			text: 'body',
			attachment: [{ stream }, { data: 'later part', headers }],
		})
		const started = once(stream, 'resume')
		const output = message.readAsync()
		await started

		headers['X-Note'] = 'changed'
		stream.end('first part')
		const raw = await output
		expect(raw).toContain('X-Note: original\r\n')
		expect(raw).not.toContain('X-Note: changed')
	})

	it('emits nothing and starts no attachment when preparation fails', async () => {
		const read = vi.fn(function (this: Readable) {
			this.push(null)
		})
		const source = new Readable({ read })
		const subscribed = vi.fn()
		source.on('newListener', (event) => {
			if (event === 'data') subscribed()
		})
		const invalidHeaders = Object.defineProperty({}, 'X-Note', {
			enumerable: true,
			value: 42,
		})
		const producer = new Message({
			// This would flush output if rendering began before preparation finished.
			text: 'x'.repeat(BUFFERSIZE * 2),
			attachment: [
				{ stream: source },
				{ data: 'note', headers: invalidHeaders },
			],
		}).stream()
		const data = vi.fn()
		const end = vi.fn()
		const error = vi.fn()
		producer.on('data', data).on('end', end).on('error', error)
		await setImmediate()

		expect(error).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ message: 'Invalid MIME header value' })
		)
		expect(data).not.toHaveBeenCalled()
		expect(end).not.toHaveBeenCalled()
		expect(subscribed).not.toHaveBeenCalled()
		expect(read).not.toHaveBeenCalled()
	})

	it('reads large message body correctly', async () => {
		const largeText = 'a'.repeat(1024 * 100) // 100KB
		const msg = new Message({
			from: 'me@example.test',
			to: 'you@example.test',
			text: largeText,
		})
		const output = await msg.readAsync()
		expect(output).toContain(largeText)
	})

	it('closes nested boundaries in order and preserves both attachments', async () => {
		const msg = new Message({
			from: 'me@example.test',
			to: 'you@example.test',
			text: 'plain text',
			attachment: [
				{
					data: '<html><img src="cid:1"></html>',
					alternative: true,
					related: [
						{
							data: 'image data',
							type: 'image/png',
							inline: true,
							headers: { 'Content-ID': '<1>' },
						},
					],
				},
				{ data: 'regular data', type: 'text/plain', name: 'regular.txt' },
			],
		})
		const output = await msg.readAsync()
		const boundaries = Array.from(
			output.matchAll(
				/^Content-Type: multipart\/(\w+); boundary="([^"]+)"\r$/gm
			)
		)
		expect(boundaries.map((match) => match[1])).toEqual([
			'mixed',
			'alternative',
			'related',
		])
		const closing = Array.from(
			output.matchAll(/^--([^\r\n]+)--\r$/gm),
			(match) => match[1]
		)
		expect(closing).toEqual(boundaries.map((match) => match[2]).reverse())
		const [mixed, alternative] = boundaries
		expect(output).toContain(
			`--${alternative[2]}--\r\n\r\n--${mixed[2]}\r\nContent-Type: text/plain\r\n`
		)
		expect(output).toContain('Content-Id: <1>\r\n')

		const mail = await simpleParser(output)
		expect(mail.attachments).toHaveLength(2)
		const [inline, regular] = mail.attachments
		expect(inline.contentType).toBe('image/png')
		expect(regular.filename).toBe('regular.txt')
		expect([inline.content, regular.content]).toEqual([
			Buffer.from('image data'),
			Buffer.from('regular data'),
		])
	})

	it('prepares a shared subtree once and renders distinct boundaries', async () => {
		const inspectHeaders = vi.fn(() => ({}))
		const shared = {
			data: 'root',
			related: [{ data: 'child' }],
			get headers() {
				return inspectHeaders()
			},
		}
		const output = await new Message({
			attachment: [shared, shared],
		}).readAsync()
		const boundaries = Array.from(
			output.matchAll(
				/^Content-Type: multipart\/related; boundary="([^"]+)"\r$/gm
			),
			(match) => match[1]
		)
		expect(inspectHeaders).toHaveBeenCalledTimes(1)
		expect(boundaries).toHaveLength(2)
		expect(new Set(boundaries).size).toBe(2)
	})

	it('excludes BCC from output headers', async () => {
		const msg = new Message({
			from: 'me@example.test',
			to: 'you@example.test',
			bcc: 'secret@example.test',
			text: 'hi',
		})
		const output = await msg.readAsync()
		// Header should not be present
		expect(output).not.toMatch(/^Bcc:/m)
	})

	it('includes standard and custom headers in output', async () => {
		const msg = new Message({
			from: 'me@example.com',
			to: 'you@example.com',
			subject: 'test subject',
			'X-Custom': 'custom value',
		})
		const output = await msg.readAsync()
		expect(output).toContain('From: me@example.com')
		expect(output).toContain('To: you@example.com')
		expect(output).toContain('Subject: =?UTF-8?Q?test_subject?=')
		expect(output).toContain('X-Custom: custom value')
	})

	describe('MIME Sender', () => {
		it('requires Sender when a single From group contains multiple authors', async () => {
			const message = new Message({
				from: 'Authors: first@origin.test, second@origin.test;',
			})
			await expect(message.readAsync()).rejects.toThrow(
				'Multiple From mailboxes require a Sender header'
			)
		})

		it.each(
			[[], ['agent@origin.test']].map((members) => ({
				members,
				count: members.length,
			}))
		)('renders a Sender group with $count mailboxes', async ({ members }) => {
			const message = new Message({
				from: ['first@origin.test', 'second@origin.test'],
				sender: `Dispatch: ${members.join(', ')};`,
			})
			const parsed = await simpleParser(await message.readAsync())
			expect(parsed.headers.get('sender')).toMatchObject({
				value: [
					{ name: 'Dispatch', group: members.map((address) => ({ address })) },
				],
			})
		})

		it('rejects duplicate visible Sender fields', async () => {
			const message = new Message({
				from: 'first@origin.test',
				sender: 'agent@origin.test',
			})
			message.header.Sender = 'other@origin.test'
			await expect(message.readAsync()).rejects.toThrow(
				'Duplicate MIME Sender header'
			)
		})
	})

	describe('recipient groups', () => {
		it.each(['to', 'cc', 'bcc'] as const)(
			'renders groups and member names in %s only when visible',
			async (field) => {
				const msg = new Message({
					from: 'Sender <sender@origin.test>',
					[field]:
						'Dispatch desk: "Mira; west" <mira@delivery.test>, Otis <otis@delivery.test>;',
				})
				const output = await msg.readAsync()
				const parsed = await simpleParser(output)
				if (field === 'bcc') {
					expect(parsed.bcc).toBeUndefined()
					expect(output).not.toContain('Dispatch_desk')
					expect(output).not.toContain('mira@delivery.test')
					expect(output).not.toContain('otis@delivery.test')
				} else {
					expect(parsed[field]).toMatchObject({
						value: [
							{
								name: 'Dispatch desk',
								group: [
									{ name: 'Mira; west', address: 'mira@delivery.test' },
									{ name: 'Otis', address: 'otis@delivery.test' },
								],
							},
						],
					})
				}
			}
		)

		it('preserves an empty group with a Unicode name', async () => {
			const msg = new Message({
				from: 'sender@origin.test',
				to: 'Réseau:;',
			})
			expect(msg.header.to).toBe('Réseau:;')
			expect((await simpleParser(await msg.readAsync())).to).toMatchObject({
				value: [{ name: 'Réseau', group: [] }],
			})
		})

		it('preserves the order of mailboxes and multiple groups supplied as an array', async () => {
			const msg = new Message({
				from: 'sender@origin.test',
				to: [
					'first@delivery.test',
					'Morning: mira@delivery.test;',
					'Evening: otis@delivery.test;',
					'last@delivery.test',
				],
			})
			expect((await simpleParser(await msg.readAsync())).to).toMatchObject({
				value: [
					{ address: 'first@delivery.test' },
					{ name: 'Morning', group: [{ address: 'mira@delivery.test' }] },
					{ name: 'Evening', group: [{ address: 'otis@delivery.test' }] },
					{ address: 'last@delivery.test' },
				],
			})
		})

		it.each([false, true])(
			'rejects a malformed address list instead of writing partial MIME (assigned: %s)',
			async (assigned) => {
				const invalid =
					'Dispatch:: Otis <otis@delivery.test>;, backup@delivery.test'
				const msg = new Message({
					from: 'sender@origin.test',
					to: assigned ? 'backup@delivery.test' : invalid,
				})
				if (assigned) msg.header.to = invalid
				await expect(msg.readAsync()).rejects.toThrow(
					'Invalid MIME address field'
				)
			}
		)
	})

	it('retains address strings and array boundaries until MIME preparation', async () => {
		const from = 'José <sender (note) @origin.test>'
		const to = ['alice@(edge)example.test', 'Desk <other@example.test>']
		const message = new Message({ from, to })
		expect(message.header.from).toBe(from)
		expect(message.header.to).toEqual(to)
		expect(message.header.to).not.toBe(to)
		to[0] = 'not-selected@example.test'

		const parsed = await simpleParser(await message.readAsync())
		expect(parsed.from).toMatchObject({
			value: [{ address: 'sender@origin.test', name: 'José' }],
		})
		expect(parsed.to).toMatchObject({
			value: [
				{ address: 'alice@example.test' },
				{ address: 'other@example.test' },
			],
		})
	})

	describe('address display names', () => {
		it('folds a long Unicode display name without changing the name or mailbox', async () => {
			const displayName = '京都の案内 Café 𝄢 '.repeat(8) + '受付'
			const mailbox = 'alice@example.test'
			const message = new Message({
				from: 'sender@origin.test',
				to: `"${displayName}" <${mailbox}>`,
			})
			const output = await message.readAsync()
			const toHeader = output.match(/^To:[^\r\n]*(?:\r\n[ \t][^\r\n]*)*/m)?.[0]
			if (!toHeader) throw new Error('Missing To header')
			const encodedLines = toHeader
				.split('\r\n')
				.filter((line) => line.includes('=?'))
			expect(encodedLines.length).toBeGreaterThan(1)
			expect(encodedLines.every((line) => line.length <= 76)).toBe(true)

			// A fold can separate encoded words, but it cannot split one.
			const words = toHeader.slice('To:'.length).trim().split(/\s+/)
			expect(words.pop()).toBe(`<${mailbox}>`)
			for (const word of words)
				expect(word).toMatch(/^=\?[^?\s]+\?[bq]\?[^?\s]+\?=$/i)
			expect((await simpleParser(output)).to).toMatchObject({
				value: [{ name: displayName, address: mailbox }],
			})
		})

		it.each([
			['José Desk', 'José Desk'],
			['=?UTF-8?B?Sm9zw6k=?= Desk', 'José Desk'],
			['Desk =?UTF-8*fr?Q?Jos=C3=A9?=', 'Desk José'],
		])(
			'renders %s without encoding an encoded word again',
			async (phrase, name) => {
				for (const assigned of [false, true]) {
					const address = 'alice@example.test'
					const to = `${phrase} <${address}>`
					const message = new Message({
						from: 'sender@origin.test',
						to: assigned ? address : to,
					})
					if (assigned) message.header.to = to
					const parsed = await simpleParser(await message.readAsync())
					expect(parsed.to).toMatchObject({ value: [{ address, name }] })
				}
			}
		)
	})

	it.each([null, undefined])(
		'omits a nullish Subject option (%s)',
		async (value) => {
			const message = new Message({ Subject: value })
			expect(await message.readAsync()).not.toMatch(/^Subject:/m)
		}
	)

	describe('Subject folding', () => {
		function subjectLines(output: string) {
			const match = output.match(/^Subject:.*(?:\r\n[ \t].*)*/m)
			if (match === null) {
				throw new Error('Missing Subject header')
			}
			return match[0].split('\r\n')
		}

		it.each([
			['ASCII', 'Deployment window confirmed '.repeat(45)],
			['multilingual', '京都の配達予定 '.repeat(24)],
			['supplementary characters', 'Signal 𝄢 ready '.repeat(30)],
		])(
			'folds long %s subjects without changing their text',
			async (_label, subject) => {
				const msg = new Message({
					from: 'sender@origin.test',
					to: 'reader@delivery.test',
					subject,
					text: 'Local regression fixture',
				})
				const encoded = msg.header.subject
				const output = await msg.readAsync()
				const lines = subjectLines(output)

				expect(lines.length).toBeGreaterThan(1)
				expect(lines.every((line) => line.length <= 76)).toBe(true)
				expect(
					lines.slice(1).every((line) => line.startsWith(' =?UTF-8?Q?'))
				).toBe(true)
				const unfoldedSubject = lines.join('').slice('Subject: '.length)
				expect(unfoldedSubject).toBe(encoded)
				expect(msg.header.subject).toBe(encoded)
				expect(encoded).not.toContain('\r\n')
				expect((await simpleParser(output)).subject).toBe(subject)
			}
		)

		it.each(['', 'Board approval', 'Résumé accepté'])(
			'preserves an unfolded short subject: %s',
			async (subject) => {
				const msg = new Message({
					from: 'sender@origin.test',
					to: 'reader@delivery.test',
					subject,
				})
				expect(subjectLines(await msg.readAsync())).toEqual([
					`Subject: ${msg.header.subject}`,
				])
			}
		)

		it.each([
			['cd', false],
			['cde', true],
		] as const)(
			'accounts for the header prefix at the folding boundary: %s',
			async (suffix, folded) => {
				const msg = new Message({
					from: 'sender@origin.test',
					to: 'reader@delivery.test',
				})
				const first = `=?UTF-8?Q?${'a'.repeat(40)}?=`
				const second = `=?UTF-8?Q?${suffix}?=`
				msg.header.subject = `${first} ${second}`

				const output = await msg.readAsync()
				const lines = subjectLines(output)
				expect(lines).toEqual(
					folded
						? [`Subject: ${first}`, ` ${second}`]
						: [`Subject: ${first} ${second}`]
				)
				expect(lines.every((line) => line.length <= 76)).toBe(true)
				expect((await simpleParser(output)).subject).toBe(
					'a'.repeat(40) + suffix
				)
			}
		)

		it.each(['\r\n', '\r', '\n'])(
			'sanitizes modified subjects before adding trusted folds: %j',
			async (newline) => {
				const msg = new Message({
					from: 'sender@origin.test',
					to: 'reader@delivery.test',
					subject: 'Routine receipt confirmation '.repeat(12),
				})
				msg.header.subject += `${newline}Bcc: hidden@injection.test`

				const output = await msg.readAsync()
				expect(subjectLines(output).length).toBeGreaterThan(1)
				expect(output).not.toMatch(/^Bcc:/m)
				expect((await simpleParser(output)).bcc).toBeUndefined()
			}
		)

		it('leaves unrelated header folding unchanged', async () => {
			const note = 'Review status '.repeat(30)
			const msg = new Message({
				from: 'sender@origin.test',
				to: 'reader@delivery.test',
				subject: 'Routine update',
				'x-note': note,
			})
			expect(await msg.readAsync()).toContain(`X-Note: ${note}\r\n`)
		})
	})

	it('accepts array of attachments in constructor', async () => {
		const msg = new Message({
			from: 'me@example.test',
			to: 'you@example.test',
			attachment: [
				{ data: 'a', name: 'a.txt' },
				{ data: 'b', name: 'b.txt' },
			],
		})
		const output = await msg.readAsync()
		expect(output).toContain('filename="=?UTF-8?Q?a=2Etxt?="')
		expect(output).toContain('filename="=?UTF-8?Q?b=2Etxt?="')
	})

	it('reads file attachment successfully', async () => {
		const msg = new Message({
			from: 'me@example.test',
			to: 'you@example.test',
			attachment: { path: 'test/attachments/smtp.txt', name: 'smtp.txt' },
		})
		const output = await msg.readAsync()
		expect(output).toContain('filename="=?UTF-8?Q?smtp=2Etxt?="')
	})

	it('message validation fails if attachment has no data', () => {
		const msg = new Message({
			from: 'me',
			to: 'you',
			attachment: [{ name: 'empty' }],
		})
		const { isValid, validationError } = msg.checkValidity()
		expect(isValid).toBe(false)
		expect(validationError).toContain(
			'attachment has no data associated with it'
		)
	})

	it('MessageStream handles pause and resume', async () => {
		const msg = new Message({
			from: 'me@example.test',
			to: 'you@example.test',
			text: 'content',
		})
		const stream = msg.stream()
		stream.pause()
		expect(stream.paused).toBe(true)
		stream.resume()
		expect(stream.paused).toBe(false)
	})

	it('outputs alternative content correctly', async () => {
		const msg = new Message({
			from: 'me@example.test',
			to: 'you@example.test',
			text: 'plain',
			attachment: {
				data: '<b>html</b>',
				alternative: true,
			},
		})
		const output = await msg.readAsync()
		expect(output).toContain('multipart/alternative')
		expect(output).toContain('text/plain')
		expect(output).toContain('text/html')
	})

	it('handles pause during output', () =>
		new Promise<void>((done) => {
			const msg = new Message({
				from: 'me@example.test',
				to: 'you@example.test',
				text: 'a'.repeat(100000),
			})
			const stream = msg.stream()
			let paused = false

			stream.on('data', () => {
				if (!paused) {
					stream.pause()
					paused = true
					setTimeout(() => {
						stream.resume()
					}, 10)
				}
			})

			stream.on('end', () => {
				done()
			})
		}))

	it('message validation succeeds with valid attachments', () => {
		const msg = new Message({
			from: 'me',
			to: 'you',
			attachment: [{ data: 'content' }, { path: 'test/attachments/smtp.txt' }],
		})
		const { isValid, validationError } = msg.checkValidity()
		expect(isValid).toBe(true)
		expect(validationError).toBeUndefined()
	})

	it('streams buffer overflow correctly', async () => {
		const hugeText = 'a'.repeat(20000)
		const msg = new Message({
			from: 'me@example.test',
			to: 'you@example.test',
			text: hugeText,
		})
		const output = await msg.readAsync()
		expect(output).toContain(hugeText)
	})

	it('outputs headers correctly excluding BCC', async () => {
		const msg = new Message({
			from: 'me@example.test',
			to: 'you@example.test',
			bcc: 'secret@example.test',
			'X-Custom': 'value',
		})
		const output = await msg.readAsync()
		expect(output).toContain('X-Custom: value')
		expect(output).not.toContain('Bcc:')
	})

	it('validates constructor field names before case folding', async () => {
		const message = new Message({ 'X-K': 'note' })
		await expect(message.readAsync()).rejects.toThrow(
			'Invalid MIME header name'
		)
	})

	it('rejects a malformed header added after construction', async () => {
		const message = new Message({})
		message.header['X-Note\n'] = 'note'
		await expect(message.readAsync()).rejects.toThrow(
			'Invalid MIME header name'
		)
	})

	it('rejects a malformed inherited header on a related attachment', async () => {
		const message = new Message({
			attachment: {
				data: 'html',
				alternative: true,
				related: [
					{
						data: 'note',
						headers: Object.setPrototypeOf({}, { 'X:Note': 'note' }),
					},
				],
			},
		})
		await expect(message.readAsync()).rejects.toThrow(
			'Invalid MIME header name'
		)
	})

	it('sanitizes the case-insensitive Content-Type option on the text part', async () => {
		const contentType = 'text/markdown;\r\n charset=utf-8'
		const message = new Message({ 'CONTENT-TYPE': contentType, text: 'body' })
		message.attach({ data: 'note', type: 'text/plain' })
		const output = await message.readAsync()
		const [outerHeaders, firstPartHeaders] = output.split('\r\n\r\n', 2)
		expect(outerHeaders).toContain('Content-Type: multipart/mixed;')
		expect(firstPartHeaders).toContain(
			'Content-Type: text/markdown; charset=utf-8'
		)
		expect(output).not.toContain(contentType)
	})

	it('sanitizes the assembled attachment Content-Type', async () => {
		const message = new Message({
			attachment: {
				data: 'note',
				type: 'text/\rplain',
				charset: 'ut\nf-8',
				method: 'PUB\r\nLISH',
			},
		})
		expect(await message.readAsync()).toContain(
			'Content-Type: text/plain; charset=utf-8; method=PUBLISH\r\n'
		)
	})

	it('keeps legal special names as data and lets own fields override defaults', async () => {
		const options = Object.setPrototypeOf(
			{ ['__proto__']: 'message field', 'x-review': 'own' },
			{ 'X-Review': 'inherited', 'X-Default': 'kept' }
		)
		const message = new Message(options).attach({
			data: 'note',
			headers: { ['__proto__']: 'attachment field' },
		})
		const output = await message.readAsync()
		expect(Object.getPrototypeOf(message.header)).toBe(Object.prototype)
		expect(output).toContain('__proto__: message field\r\n')
		expect(output).toContain('__proto__: attachment field\r\n')
		expect(output).toContain('X-Review: own\r\n')
		expect(output).not.toContain('X-Review: inherited')
		expect(output).toContain('X-Default: kept\r\n')
	})

	it('omits absent optional headers and renders typed address lists', async () => {
		const message = new Message({ 'return-path': null, attachment: undefined })
		message.header.to = ['one@example.test', 'two@example.test']
		const output = await message.readAsync()
		expect(output).toContain('To: one@example.test, two@example.test\r\n')
		expect(output).not.toMatch(/^(Return-Path|Attachment):/m)
	})

	it('does not repair an invalid Return-Path while rendering standalone MIME', async () => {
		const message = new Message({ 'return-path': 'bounce@\norigin.test' })
		expect(await message.readAsync()).not.toContain('Return-Path:')
		message.header['return-path'] = 'bounce (note) @ origin.test'
		expect(await message.readAsync()).toContain(
			'Return-Path: <bounce@origin.test>\r\n'
		)
	})

	it('does not re-encode caller-encoded attachment data', async () => {
		const message = new Message({
			attachment: {
				type: 'application/octet-stream',
				name: 'note.txt',
				data: 'hello=20world',
				encoded: true,
				headers: { 'Content-Transfer-Encoding': 'quoted-printable' },
			},
		})
		const output = await message.readAsync()
		expect(output).toContain('hello=20world\r\n')
		const mail = await simpleParser(output)
		// The legacy encoded-data renderer supplies a trailing CRLF.
		expect(mail.attachments[0].content.toString()).toBe('hello world\r\n')
	})

	it('round-trips in-memory Buffer attachment bytes', async () => {
		const bytes = Buffer.from([0, 0xe9, 0x0a, 0xff])
		// Exercise JavaScript callers without widening the declared string type.
		const attachment = Object.defineProperty(
			{ type: 'application/octet-stream', name: 'note.bin' },
			'data',
			{ enumerable: true, value: bytes }
		)
		const output = await new Message({ attachment }).readAsync()
		expect((await simpleParser(output)).attachments[0].content).toEqual(bytes)
	})

	it('strips CRLF from custom header values to prevent header injection', async () => {
		const msg = new Message({
			from: 'sender@example.com',
			to: 'recipient@example.com',
			subject: 'Test',
			text: 'Hello',
			'x-custom': 'benign\r\nBcc: injected@evil.com',
		})
		const output = await msg.readAsync()
		expect(output).toContain('X-Custom: benignBcc: injected@evil.com')
		expect(output).not.toMatch(/^Bcc:/m)
	})

	it('strips lone CR and LF from custom header values', async () => {
		const msg = new Message({
			from: 'sender@example.com',
			to: 'recipient@example.com',
			text: 'Hello',
			'x-test': 'value1\rReply-To: evil@example.com',
		})
		const output = await msg.readAsync()
		expect(output).not.toMatch(/^Reply-To:/m)
	})

	it('strips CRLF from header values set after construction', async () => {
		const msg = new Message({
			from: 'sender@example.com',
			to: 'recipient@example.com',
			text: 'Hello',
		})
		// Simulate programmatic header injection after construction
		msg.header['x-injected'] = 'safe\r\nBcc: hacker@evil.com'
		const output = await msg.readAsync()
		expect(output).not.toMatch(/^Bcc:/m)
	})
})
