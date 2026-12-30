import { simpleParser } from 'mailparser'
import { describe, expect, it, vi } from 'vitest'
import { SMTPClient } from './client.js'
import { Message } from './message.js'
import { scriptedRelay } from './test/scripted-relay.js'

const sender = 'sender@origin.test'
const backup = 'backup@example.test'

describe('address header delivery', () => {
	it('keeps exact mailbox spelling, visible groups, and Bcc delivery separate', async () => {
		const client = new SMTPClient({ domain: 'client.test' })
		const [mailbox, hidden] = ['alice@example.test', 'hidden@example.test']
		const from = '"sales@east"@origin.test'
		const peers = scriptedRelay(client)
		const message = new Message({
			from,
			to: [
				'Private: (note); (tail)',
				'Desk <alice (desk) @ (edge) example.test>',
			],
			bcc: hidden,
			text: 'body',
		})
		const delivery = client.sendAsync(message)
		const [relay] = peers
		relay.greet()
		relay.reply('250 sender')
		relay.reply('250 visible recipient')
		relay.reply('250 hidden recipient')
		const commands = relay.write.mock.calls.map(([data]) => data)
		expect(commands).toEqual([
			'ehlo client.test\r\n',
			`mail FROM:<${from}>\r\n`,
			`RCPT TO:<${mailbox}>\r\n`,
			`RCPT TO:<${hidden}>\r\n`,
			'data\r\n',
		])
		await relay.acceptData()
		await expect(delivery).resolves.toBe(message)
		const mime = relay.write.mock.calls
			.slice(commands.length)
			.map(([data]) => data)
			.join('')
		const parsed = await simpleParser(mime)
		expect(parsed.from).toMatchObject({ value: [{ address: from }] })
		expect(parsed.to).toMatchObject({
			value: [{ group: [] }, { address: mailbox }],
		})
		expect(parsed.bcc).toBeUndefined()
		expect(mime).not.toContain(hidden)
	})

	it('unfolds legal whitespace in a quoted local-part', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const message = new Message({
			from: sender,
			to: '" desk\r\n east "@example.test',
			text: 'body',
		})
		const delivery = client.sendAsync(message)
		const [relay] = peers
		relay.greet()
		const writes = await relay.acceptMessage()
		await expect(delivery).resolves.toBe(message)
		const mailbox = '" desk east "@example.test'
		expect(writes[1]).toBe(`RCPT TO:<${mailbox}>\r\n`)
		const parsed = await simpleParser(writes.slice(3, -1).join(''))
		expect(parsed.to).toMatchObject({ value: [{ address: mailbox }] })
	})

	it('unfolds spaces in a comment without changing spaces in the mailbox', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const mailbox = '"alice  desk"@example.test'
		const message = new Message({
			from: sender,
			to: `Desk (north\r\n wing) <${mailbox}>`,
			text: 'body',
		})
		const delivery = client.sendAsync(message)
		const [relay] = peers
		relay.greet()
		const writes = await relay.acceptMessage()
		await expect(delivery).resolves.toBe(message)
		expect(writes[1]).toBe(`RCPT TO:<${mailbox}>\r\n`)
	})

	it.each([
		{ assigned: false, returnPath: undefined },
		{ assigned: true, returnPath: 'bounce@origin.test' },
	])(
		'preserves From groups without using Sender as the SMTP path (assigned: $assigned)',
		async ({ assigned, returnPath }) => {
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const from = [sender, 'Private: member@origin.test;']
			const message = new Message({
				from: assigned ? sender : from,
				sender: 'Dispatch <dispatch@origin.test>',
				'return-path': returnPath,
				to: backup,
				text: 'body',
			})
			if (assigned) message.header.from = from
			const delivery = client.sendAsync(message)
			const [relay] = peers
			relay.greet()
			const writes = await relay.acceptMessage()
			await expect(delivery).resolves.toBe(message)
			expect(writes.slice(0, 3)).toEqual([
				`mail FROM:<${returnPath ?? sender}>\r\n`,
				`RCPT TO:<${backup}>\r\n`,
				'data\r\n',
			])
			const parsed = await simpleParser(writes.slice(3, -1).join(''))
			expect(parsed.from).toMatchObject({
				value: [
					{ address: sender },
					{ group: [{ address: 'member@origin.test' }] },
				],
			})
			expect(parsed.headers.get('sender')).toMatchObject({
				value: [{ address: 'dispatch@origin.test', name: 'Dispatch' }],
			})
		}
	)

	it.each([
		{
			label: 'missing',
			value: undefined,
			error: 'Multiple From mailboxes require a Sender header',
		},
		...[
			['a list', 'dispatch@origin.test, other@origin.test'],
			[
				'a group with two mailboxes',
				'Team: dispatch@origin.test, other@origin.test;',
			],
			['invalid folding', 'dispatch@\norigin.test'],
		].map(([label, value]) => ({
			label,
			value,
			error: 'Invalid MIME Sender header',
		})),
	])(
		'rejects multiple From authors before connecting when Sender is $label',
		async ({ value, error }) => {
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const message = new Message({
				from: [sender, 'Private: member@origin.test;'],
				sender: value,
				to: backup,
				text: 'body',
			})
			await expect(client.sendAsync(message)).rejects.toThrow(error)
			expect(peers).toHaveLength(0)
		}
	)

	it('does not satisfy the Sender requirement with a header that will not be emitted', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const message = new Message({
			from: [sender, 'other@origin.test'],
			to: backup,
			text: 'body',
		})
		Object.defineProperty(message.header, 'sender', {
			value: 'dispatch@origin.test',
		})
		await expect(client.sendAsync(message)).rejects.toThrow(
			'Multiple From mailboxes require a Sender header'
		)
		expect(peers).toHaveLength(0)
	})

	it.each([
		['ali (note). ce@(edge)example.test', 'ali.ce@example.test'],
		['alice@(edge)example .(note)test', 'alice@example.test'],
	])(
		'does not truncate a dotted mailbox separated by comments: %s',
		async (to, expected) => {
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const message = new Message({ from: sender, to, text: 'body' })
			const delivery = client.sendAsync(message)
			const [relay] = peers
			relay.greet()
			const writes = await relay.acceptMessage()
			await expect(delivery).resolves.toBe(message)
			expect(writes.slice(0, 2)).toEqual([
				`mail FROM:<${sender}>\r\n`,
				`RCPT TO:<${expected}>\r\n`,
			])
		}
	)

	it.each([false, true])(
		'renders the same mailboxes that SMTP uses (assigned: %s)',
		async (assigned) => {
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const from = 'José <ali (note). ce@(edge)origin.test>'
			const to = 'alice@(edge)example .(note)test'
			const message = assigned
				? new Message({ from: sender, to: backup, text: 'body' })
				: new Message({ from, to, text: 'body' })
			if (assigned) {
				message.header.from = from
				message.header.to = to
			}
			const delivery = client.sendAsync(message)
			const [relay] = peers
			relay.greet()
			const writes = await relay.acceptMessage()
			await expect(delivery).resolves.toBe(message)
			expect(writes.slice(0, 3)).toEqual([
				'mail FROM:<ali.ce@origin.test>\r\n',
				'RCPT TO:<alice@example.test>\r\n',
				'data\r\n',
			])
			const parsed = await simpleParser(writes.slice(3, -1).join(''))
			expect(parsed.from).toMatchObject({
				value: [{ address: 'ali.ce@origin.test' }],
			})
			expect(parsed.to).toMatchObject({
				value: [{ address: 'alice@example.test' }],
			})
		}
	)

	it('preserves an unrelated Topic header through delivery', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const message = new Message({
			from: sender,
			to: backup,
			topic: 'Daily report',
			text: 'body',
		})
		const delivery = client.sendAsync(message)
		const [relay] = peers
		relay.greet()
		const writes = await relay.acceptMessage()
		await expect(delivery).resolves.toBe(message)
		const parsed = await simpleParser(writes.slice(3, -1).join(''))
		expect(parsed.headers.get('topic')).toBe('Daily report')
	})

	it('folds a long address field without changing any mailbox', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const recipients = Array.from(
			{ length: 29 },
			(_, i) => `desk${i}@example.test`
		)
		// One long mailbox must stay intact even though it exceeds the folding target.
		const quoted = `" ${'x'.repeat(40)} "@${'y'.repeat(48)}.test`
		recipients.push(quoted)
		const to = recipients
			.map((address, i) => `Desk ${i} <${address}>`)
			.join(', ')
		const message = new Message({ from: sender, to: backup, text: 'body' })
		message.header.to = to
		const delivery = client.sendAsync(message)
		const [relay] = peers
		relay.greet()
		relay.reply('250 sender')
		for (const address of recipients) {
			expect(relay.write).toHaveBeenLastCalledWith(`RCPT TO:<${address}>\r\n`)
			relay.reply('250 recipient')
		}
		expect(relay.write).toHaveBeenLastCalledWith('data\r\n')
		const startOfMime = relay.write.mock.calls.length
		await relay.acceptData()
		await expect(delivery).resolves.toBe(message)
		const mime = relay.write.mock.calls
			.slice(startOfMime, -1)
			.map(([data]) => data)
			.join('')
		const headers = mime.split('\r\n\r\n', 1)[0]
		const toLines =
			headers.match(/^To:.*(?:\r\n[ \t][^\r\n]*)*/m)?.[0].split('\r\n') ?? []
		expect(toLines.length).toBeGreaterThan(1)
		expect(toLines.some((line) => line.includes(`<${quoted}>`))).toBe(true)
		for (const line of toLines) {
			expect(Buffer.byteLength(line)).toBeLessThanOrEqual(998)
			if (line.includes('=?')) expect(line.length).toBeLessThanOrEqual(76)
		}
		const parsed = await simpleParser(mime)
		expect(parsed.to).toMatchObject({
			value: recipients.map((address, i) => ({ address, name: `Desk ${i}` })),
		})
	})

	it.each(
		[
			...[
				'ali(comment)ce@example.test',
				'Desk alice@example.test',
				'Dispatch:: alice@example.test;',
				'Dispatch: alice@example.test; second@example.test',
				'Desk <first@example.test> relay@[zone,<second@example.test>]',
				'Review: box@[unfinished; "Night] Desk" <second@example.test>',
				'alice\n @ example.test',
				'alice\r\n@example.test',
				'"desk\\\r\n east"@example.test',
				'"desk\r\n\teast"@example.test',
				'Desk (north\r\n\twing) <alice@example.test>',
				'Desk (note\r\n \r\n tail) <alice@example.test>',
				'alice@desk_archive.test',
				`${'a'.repeat(65)}@example.test`,
			].map((input) => [backup, input]),
			`\u00a0alice@example.test, ${backup}`,
			[
				'first@example.test (note',
				'middle@example.test',
				'tail), last@example.test',
			],
			['"sales', 'east"@example.test', backup],
			['Private: first@example.test', 'middle@example.test;', backup],
		].flatMap((to) => [false, true].map((assigned) => ({ to, assigned })))
	)(
		'rejects the whole delivery before connecting (assigned: $assigned): $to',
		async ({ to, assigned }) => {
			const client = new SMTPClient({ domain: 'client.test' })
			const peers = scriptedRelay(client)
			const message = new Message({
				from: sender,
				to: assigned ? backup : to,
				text: 'body',
			})
			if (assigned) message.header.to = to
			await expect(client.sendAsync(message)).rejects.toThrow(
				'Invalid SMTP envelope recipient'
			)
			expect(peers).toHaveLength(0)
		}
	)

	it.each([
		{ field: 'bcc', input: 'ali(note)ce@example.test', assigned: false },
		{ field: 'bcc', input: '\r\n', assigned: false },
		{ field: 'bcc', input: '\n', assigned: true },
		{ field: 'cc', input: '\v', assigned: false },
		{ field: 'cc', input: '\n', assigned: true },
	] as const)(
		'rejects an invalid $field without sending to To (assigned: $assigned)',
		async ({ field, input, assigned }) => {
			const client = new SMTPClient({ domain: 'client.test' })
			const peers = scriptedRelay(client)
			const message = new Message({
				from: sender,
				to: backup,
				[field]: assigned ? undefined : input,
				text: 'body',
			})
			if (assigned) message.header[field] = input
			await expect(client.sendAsync(message)).rejects.toThrow(
				'Invalid SMTP envelope recipient'
			)
			expect(peers).toHaveLength(0)
		}
	)

	it.each([
		['to', '<\u00a0alice@example.test>'],
		['bcc', 'Équipe@example.test'],
	] as const)(
		'rejects a non-ASCII %s mailbox before connecting',
		async (field, address) => {
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const message = new Message({
				from: sender,
				to: backup,
				[field]: [backup, address],
				text: 'body',
			})
			await expect(client.sendAsync(message)).rejects.toThrow(
				'Invalid SMTP envelope recipient'
			)
			expect(peers).toHaveLength(0)
		}
	)

	it.each([
		[
			'Reply-To mailbox',
			() =>
				new Message({
					from: sender,
					to: backup,
					'reply-to': 'Équipe@example.test',
					text: 'body',
				}),
		],
		[
			'nested attachment part header',
			() =>
				new Message({
					from: sender,
					to: backup,
					text: 'body',
					attachment: {
						data: 'root',
						related: [{ data: 'related', headers: { 'X-Label': 'Café' } }],
					},
				}),
		],
	] as const)(
		'rejects an unencoded non-ASCII %s before connecting',
		async (_label, createMessage) => {
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			await expect(client.sendAsync(createMessage())).rejects.toThrow(
				'SMTPUTF8 is required for non-ASCII MIME headers'
			)
			expect(peers).toHaveLength(0)
		}
	)

	it('rejects two spellings of the same recipient field in send options', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		await expect(
			client.sendAsync({
				from: sender,
				to: backup,
				To: 'other@example.test',
				subject: 'subject',
				text: 'body',
			})
		).rejects.toThrow('Duplicate address header: to')
		expect(peers).toHaveLength(0)
	})

	it.each(['To', 'Bcc', 'Return-Path'] as const)(
		'rejects a miscapitalized %s key before connecting',
		async (field) => {
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const message = new Message({ from: sender, to: backup, text: 'body' })
			message.header[field] = 'other@example.test'
			await expect(client.sendAsync(message)).rejects.toThrow(
				'Use lowercase address keys in Message.header'
			)
			expect(peers).toHaveLength(0)
		}
	)

	it.each(['non-enumerable', 'inherited'] as const)(
		'rejects a %s Bcc alias before reading address values or connecting',
		(kind) => {
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const message = new Message({ from: sender, to: backup, text: 'body' })
			const readTo = vi.fn(() => backup)
			Object.defineProperty(message.header, 'to', { get: readTo })
			const target = kind === 'inherited' ? {} : message.header
			const readBcc = vi.fn(() => 'other@example.test')
			Object.defineProperty(target, 'Bcc', {
				get: readBcc,
				enumerable: kind === 'inherited',
			})
			if (kind === 'inherited') Object.setPrototypeOf(message.header, target)

			const done = vi.fn()
			client.send(message, done)
			expect(readTo).not.toHaveBeenCalled()
			expect(readBcc).not.toHaveBeenCalled()
			expect(peers).toHaveLength(0)
			expect(done).toHaveBeenCalledTimes(1)
			expect(done.mock.calls[0][0]).toHaveProperty(
				'message',
				'Use lowercase address keys in Message.header'
			)
			expect(done.mock.calls[0][1]).toBe(message)
		}
	)

	it.each(['constructor', 'non-enumerable', 'inherited'] as const)(
		'delivers Bcc privately (%s)',
		async (kind) => {
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const message = new Message({
				from: sender,
				...(kind === 'constructor' ? { Bcc: backup } : {}),
				text: 'body',
			})
			if (kind === 'non-enumerable')
				Object.defineProperty(message.header, 'bcc', { value: backup })
			if (kind === 'inherited')
				Object.setPrototypeOf(message.header, { bcc: backup })

			const delivery = client.sendAsync(message)
			const [relay] = peers
			relay.greet()
			const writes = await relay.acceptMessage()
			await expect(delivery).resolves.toBe(message)
			expect(writes[1]).toBe(`RCPT TO:<${backup}>\r\n`)
			const mime = writes.slice(3, -1).join('')
			expect(mime).not.toMatch(/^Bcc:/im)
			expect(mime).not.toContain(backup)
		}
	)

	it('does not use Return-Path to bypass an SMTP-invalid mailbox later in From', async () => {
		const client = new SMTPClient({ domain: 'client.test' })
		const peers = scriptedRelay(client)
		const message = new Message({
			from: [sender, 'Authors: other@desk_archive.test;'],
			to: backup,
			'return-path': 'bounce@origin.test',
			text: 'body',
		})
		await expect(client.sendAsync(message)).rejects.toThrow(
			'Invalid SMTP envelope sender'
		)
		expect(peers).toHaveLength(0)
	})

	it.each(
		[
			['bounce (note) @ origin.test', 'bounce@origin.test'],
			['bounce@\norigin.test', sender],
			['bounce\n @ origin.test', sender],
			['bounce@origin.test\n', sender],
			['boun(note)ce@origin.test, other@origin.test', sender],
			['bounce@origin.test, boun(note)ce@origin.test', sender],
			['bounce@origin.test, other@origin.test', sender],
			['bounce@origin.test,', sender],
			['bounce@desk_archive.test', sender],
			['Bounces: bounce@origin.test;', sender],
		].flatMap(([returnPath, expected]) =>
			[false, true].map((assigned) => ({ returnPath, expected, assigned }))
		)
	)(
		'selects the envelope sender for Return-Path $returnPath (assigned: $assigned)',
		async ({ returnPath, expected, assigned }) => {
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const message = new Message({
				from: sender,
				to: backup,
				'return-path': assigned ? undefined : returnPath,
				text: 'body',
			})
			if (assigned) message.header['return-path'] = returnPath
			const delivery = client.sendAsync(message)
			const [relay] = peers
			relay.greet()
			const writes = await relay.acceptMessage()
			await expect(delivery).resolves.toBe(message)
			expect(writes).toContain(`mail FROM:<${expected}>\r\n`)
			const mime = writes.join('')
			expect(mime).toContain(`From: ${sender}\r\n`)
			if (expected === sender) expect(mime).not.toContain('Return-Path:')
			else expect(mime).toContain(`Return-Path: <${expected}>\r\n`)
		}
	)
})
