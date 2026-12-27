import { describe, it, expect } from 'vitest'
import {
	addressparser,
	convertPersonToAddress,
	convertRecipientsToAddress,
	flattenAddressGroups,
} from './address.js'
import { SMTPClient } from './client.js'
import { Message } from './message.js'

describe('addressparser', () => {
	it('should handle single address correctly', () => {
		expect(addressparser('andris@tr.ee')).toEqual([
			{ address: 'andris@tr.ee', name: '' },
		])
	})

	it.each([
		'"sales@east"@example.test',
		String.raw`"sales@east \"desk\" \\,;<>"@example.test`,
		'"sales@east"@[IPv6:2001:db8::7]',
		'"sales@east"@[zone:east;west]',
		'""@example.test',
	])('preserves the raw quoted local-part in %s', (address) => {
		const expected = { address, name: '' }
		const backup = { address: 'backup@example.test', name: '' }
		expect(addressparser(address)).toEqual([expected])
		expect(addressparser(`<${address}>`)).toEqual([expected])
		expect(addressparser([address, backup.address])).toEqual([expected, backup])
		expect(addressparser(`Dispatch: ${address}; ${backup.address}`)).toEqual([
			{ name: 'Dispatch', group: [expected] },
			backup,
		])
	})

	it.each(['example.test', 'relay', '[192.0.2.1]', '[IPv6:2001:db8::7]'])(
		'round-trips dot-strings, qtext and quoted-pairs at %s',
		(domain) => {
			const printable = Array.from({ length: 95 }, (_, i) =>
				String.fromCharCode(32 + i)
			)
			const locals = [
				"!#$%&'*+-/=?^_`{|}~.user",
				...printable
					.filter((char) => char !== '"' && char !== '\\')
					.map((char) => `"${char}@desk"`),
				...printable.map((char) => `"\\${char}@desk"`),
			]
			const backup = { address: 'backup@example.test', name: '' }
			for (const local of locals) {
				const address = `${local}@${domain}`
				const expected = { address, name: '' }
				expect(addressparser(address), address).toEqual([expected])
				expect(
					addressparser(`Desk: ${address}, ${backup.address};`),
					address
				).toEqual([{ name: 'Desk', group: [expected, backup] }])
			}
		}
	)

	it.each([
		'relay@[IPv6:2001:db8::7]',
		'relay@[zone:east;west]',
		'Équipe@exämple.test',
	])('preserves a bare unquoted mailbox span as written: %s', (address) => {
		expect(addressparser(`Desk: ${address}; backup@example.test`)).toEqual([
			{ name: 'Desk', group: [{ address, name: '' }] },
			{ address: 'backup@example.test', name: '' },
		])
	})

	it.each([
		'alice@desk+archive.test',
		String.raw`alice@[192.0.2.\1]`,
		'alice@relay.',
	])(
		'retains the legacy spelling of %s through header formatting and reparse',
		(to) => {
			const message = new Message({ from: 'sender@example.test', to })
			expect(message.header.to).toBe(to)
			expect(addressparser(message.header.to)).toEqual([
				{ address: to, name: '' },
			])
		}
	)

	it('protects a bare domain literal next to group member comments', () => {
		const address = 'relay@[zone:east;west]'
		expect(
			addressparser(`Dispatch:(West)${address}(Desk); backup@example.test`)
		).toEqual([
			{ name: 'Dispatch', group: [{ address, name: 'West Desk' }] },
			{ address: 'backup@example.test', name: '' },
		])
	})

	it.each([
		['"memo@annotation.test"', 'memo@annotation.test'],
		['(memo@annotation.test)', 'memo@annotation.test'],
		['memo@annotation.test <>', 'memo@annotation.test'],
		['a@example.test b@example.test', 'a@example.test b@example.test'],
		['broken..local@example.test', 'broken..local@example.test'],
		['local@example.test@elsewhere.test', 'local@example.test@elsewhere.test'],
	])('does not guess a mailbox from %s', (input, name) => {
		expect(addressparser(input)).toEqual([{ address: '', name }])
	})

	it('distinguishes a quoted display name containing @ from a quoted local-part', () => {
		expect(addressparser('"sales@east" <sales@example.test>')).toEqual([
			{ address: 'sales@example.test', name: 'sales@east' },
		])
		expect(addressparser('"sales@east"@example.test (Sales desk)')).toEqual([
			{ address: '"sales@east"@example.test', name: 'Sales desk' },
		])
	})

	it('should handle multiple addresses correctly', () => {
		expect(addressparser('andris@tr.ee, andris@example.com')).toEqual([
			{ address: 'andris@tr.ee', name: '' },
			{ address: 'andris@example.com', name: '' },
		])
	})

	it('should handle unquoted name correctly', () => {
		expect(addressparser('andris <andris@tr.ee>')).toEqual([
			{ name: 'andris', address: 'andris@tr.ee' },
		])
	})

	it('should handle quoted name correctly', () => {
		expect(addressparser('"reinman, andris" <andris@tr.ee>')).toEqual([
			{ name: 'reinman, andris', address: 'andris@tr.ee' },
		])
	})

	it('should handle quoted semicolons correctly', () => {
		expect(addressparser('"reinman; andris" <andris@tr.ee>')).toEqual([
			{ name: 'reinman; andris', address: 'andris@tr.ee' },
		])
	})

	it('should handle unquoted name, unquoted address correctly', () => {
		expect(addressparser('andris andris@tr.ee')).toEqual([
			{ name: 'andris', address: 'andris@tr.ee' },
		])
	})

	it('should handle empty group correctly', () => {
		expect(addressparser('Undisclosed:;')).toEqual([
			{ name: 'Undisclosed', group: [] },
		])
	})

	it('should handle address group correctly', () => {
		expect(
			addressparser('Disclosed:andris@tr.ee, andris@example.com;')
		).toEqual([
			{
				name: 'Disclosed',
				group: [
					{ address: 'andris@tr.ee', name: '' },
					{ address: 'andris@example.com', name: '' },
				],
			},
		])
	})

	it('should handle semicolon as a delimiter', () => {
		expect(addressparser('andris@tr.ee; andris@example.com;')).toEqual([
			{ address: 'andris@tr.ee', name: '' },
			{ address: 'andris@example.com', name: '' },
		])
	})

	it('should handle mixed group correctly', () => {
		expect(
			addressparser(
				'Test User <test.user@mail.ee>, Disclosed:andris@tr.ee, andris@example.com;,,,, Undisclosed:;'
			)
		).toEqual([
			{ address: 'test.user@mail.ee', name: 'Test User' },
			{
				name: 'Disclosed',
				group: [
					{ address: 'andris@tr.ee', name: '' },
					{ address: 'andris@example.com', name: '' },
				],
			},
			{ name: 'Undisclosed', group: [] },
		])
	})

	it('semicolon as delimiter should not break group parsing ', () => {
		expect(
			addressparser(
				'Test User <test.user@mail.ee>; Disclosed:andris@tr.ee, andris@example.com;,,,, Undisclosed:; bob@example.com;'
			)
		).toEqual([
			{ address: 'test.user@mail.ee', name: 'Test User' },
			{
				name: 'Disclosed',
				group: [
					{
						address: 'andris@tr.ee',
						name: '',
					},
					{
						address: 'andris@example.com',
						name: '',
					},
				],
			},
			{ name: 'Undisclosed', group: [] },
			{ address: 'bob@example.com', name: '' },
		])
	})

	it('should handle name from comment correctly', () => {
		expect(addressparser('andris@tr.ee (andris)')).toEqual([
			{ name: 'andris', address: 'andris@tr.ee' },
		])
	})

	it('should handle skip comment correctly', () => {
		expect(addressparser('andris@tr.ee (reinman) andris')).toEqual([
			{ name: 'andris', address: 'andris@tr.ee' },
		])
	})

	it('should handle missing address correctly', () => {
		expect(addressparser('andris')).toEqual([{ name: 'andris', address: '' }])
	})

	it('should handle apostrophe in name correctly', () => {
		expect(addressparser("O'Neill")).toEqual([{ name: "O'Neill", address: '' }])
	})

	it('should handle particularly bad input, unescaped colon correctly', () => {
		expect(
			addressparser(
				'FirstName Surname-WithADash :: Company <firstname@company.com>'
			)
		).toEqual([
			{
				name: 'FirstName Surname-WithADash',
				group: [
					{
						name: undefined,
						group: [{ address: 'firstname@company.com', name: 'Company' }],
					},
				],
			},
		])
	})
})

describe('address formatting', () => {
	it('preserves ordinary mailbox-list formatting for senders', () => {
		expect(convertPersonToAddress('Mira <mira@origin.test>')).toBe(
			'=?UTF-8?Q?Mira?= <mira@origin.test>'
		)
		expect(
			convertPersonToAddress(['first@origin.test', 'last@origin.test'])
		).toBe('first@origin.test, last@origin.test')
	})

	it.each([
		[
			'Dispatch: Mira <mira@delivery.test>, otis@delivery.test;',
			'=?UTF-8?Q?Dispatch?=: =?UTF-8?Q?Mira?= <mira@delivery.test>, otis@delivery.test;',
		],
		['Private:;', '=?UTF-8?Q?Private?=:;'],
		[
			'Dispatch:: Otis <otis@delivery.test>;',
			'=?UTF-8?Q?Dispatch?=: =?UTF-8?Q?Otis?= <otis@delivery.test>;',
		],
	])(
		'formats recipient groups without discarding members: %s',
		(input, expected) => {
			expect(convertRecipientsToAddress(input)).toBe(expected)
		}
	)

	it('formats mixed mailboxes and groups supplied as an array', () => {
		expect(
			convertRecipientsToAddress([
				'mira@delivery.test',
				'Dispatch: otis@delivery.test;',
			])
		).toBe('mira@delivery.test, =?UTF-8?Q?Dispatch?=: otis@delivery.test;')
	})
})

describe('flattenAddressGroups', () => {
	it('preserves mailbox objects, order, case, and duplicates', () => {
		const first = { name: 'Mira', address: 'mira@delivery.test' }
		const second = { name: 'Mira', address: 'Mira@delivery.test' }
		const result = flattenAddressGroups([first, second, first])

		expect(result).toEqual([first, second, first])
		expect(result[0]).toBe(first)
		expect(result[1]).toBe(second)
		expect(result[2]).toBe(first)
	})

	it('collects nested mailbox members and skips empty groups without mutating them', () => {
		const first = { address: 'mira@delivery.test' }
		const second = { address: 'otis@delivery.test' }
		const nested = { name: 'Inner', group: [second] }
		const group = { name: 'Workshop', group: [first, nested] }
		const empty = { name: 'Private', group: [] }

		expect(flattenAddressGroups([empty, group])).toEqual([first, second])
		expect(group.group).toEqual([first, nested])
		expect(nested.group).toEqual([second])
		expect(empty.group).toEqual([])
	})

	it('accepts an empty address list', () => {
		expect(flattenAddressGroups([])).toEqual([])
	})
})

// Reserved-domain fixtures verify parser composition without creating a transport.
describe('addressparser contexts', () => {
	const destination = 'route@delivery.test'
	const annotation = 'memo@annotation.test'
	const backup = 'backup@delivery.test'
	const nestedComment = `Dispatch (zone (west) note <${annotation}>) <${destination}>`

	it('keeps nested comment contents out of the recipient list', () => {
		expect(addressparser(`${nestedComment}, Backup <${backup}>`)).toEqual([
			{ name: 'Dispatch', address: destination },
			{ name: 'Backup', address: backup },
		])
	})

	it('preserves ordinary nested comment text', () => {
		expect(addressparser(`${destination} (region (west) desk)`)).toEqual([
			{ name: 'region (west) desk', address: destination },
		])
	})

	it('keeps a semicolon inside a group member comment', () => {
		const input = `Review: Lead (tag; note <${annotation}>) <${destination}>, Backup <${backup}>;`
		expect(addressparser(input)).toEqual([
			{
				name: 'Review',
				group: [
					{ name: 'Lead', address: destination },
					{ name: 'Backup', address: backup },
				],
			},
		])
	})

	it('keeps a semicolon inside a quoted group member name', () => {
		const input = `Review: "Quarterly; <${annotation}>" <${destination}>, Backup <${backup}>;`
		expect(addressparser(input)).toEqual([
			{
				name: 'Review',
				group: [
					{ name: `Quarterly; <${annotation}>`, address: destination },
					{ name: 'Backup', address: backup },
				],
			},
		])
	})

	it('still handles a quoted semicolon outside a group', () => {
		expect(addressparser(`"Dispatch; west" <${destination}>`)).toEqual([
			{ name: 'Dispatch; west', address: destination },
		])
	})

	it('still handles ordinary group members and a following mailbox', () => {
		expect(
			addressparser(`Review: Dispatch <${destination}>; Backup <${backup}>`)
		).toEqual([
			{
				name: 'Review',
				group: [{ name: 'Dispatch', address: destination }],
			},
			{ name: 'Backup', address: backup },
		])
	})

	it.each([
		['nested comments', '(outer (inner); tail)', 'outer (inner); tail'],
		['escaped comment closer', String.raw`(outer \) ; tail)`, 'outer ) ; tail'],
		['escaped comment opener', String.raw`(outer \( ; tail)`, 'outer ( ; tail'],
		['quotes in a comment', '(outer "quoted; text")', 'outer "quoted; text"'],
		['escaped quote', String.raw`"Desk \"; west"`, 'Desk "; west'],
		['parentheses in a quoted name', '"Desk (; west)"', 'Desk (; west)'],
		['escaped backslash', String.raw`"Desk \\"`, 'Desk \\'],
	])('decodes %s once when parsing group members', (_label, prefix, name) => {
		expect(
			addressparser(`Review: ${prefix} <${destination}>; <${backup}>`)
		).toEqual([
			{ name: 'Review', group: [{ name, address: destination }] },
			{ name: '', address: backup },
		])
	})

	it.each(['to', 'cc', 'bcc'] as const)(
		'preserves the intended %s recipient through Message construction',
		(field) => {
			// Bypass the constructor entirely: createMessageStack needs no socket,
			// SMTP connection, credentials, queue polling, or delivery methods.
			const client = Object.create(SMTPClient.prototype) as SMTPClient
			const message = new Message({
				from: 'sender@origin.test',
				[field]: nestedComment,
				text: 'Local regression fixture',
			})
			expect(message.checkValidity().isValid).toBe(true)
			const stack = client.createMessageStack(message)
			expect(stack.to.map(({ address }) => address)).toEqual([destination])
		}
	)
})
