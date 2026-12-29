import { describe, it, expect } from 'vitest'
import {
	addressparser,
	addressHeaderWords,
	flattenAddressGroups,
	parseAddressList,
} from './address.js'
import { SMTPClient } from './client.js'
import { Message } from './message.js'

function formatAddressList(input: string | string[]) {
	const parsed = parseAddressList(input)
	if (!Array.isArray(parsed))
		throw new Error('Expected a complete address list')
	return addressHeaderWords(parsed).join(' ')
}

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
		expect(addressparser(`Dispatch: ${address};, ${backup.address}`)).toEqual([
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
		expect(addressparser(`Desk: ${address};, backup@example.test`)).toEqual([
			{ name: 'Desk', group: [{ address, name: '' }] },
			{ address: 'backup@example.test', name: '' },
		])
	})

	it.each([
		'alice@desk+archive.test',
		String.raw`alice@[192.0.2.\1]`,
		'alice@relay.',
	])(
		'does not rewrite the unsupported domain spelling in %s into a mailbox',
		(to) => {
			expect(addressparser(to)).toEqual([{ address: '', name: to }])
			const message = new Message({ from: 'sender@example.test', to })
			expect(message.header.to).toBe(to)
		}
	)

	it('protects a bare domain literal next to group member comments', () => {
		const address = 'relay@[zone:east;west]'
		expect(
			addressparser(`Dispatch:(West)${address}(Desk);, backup@example.test`)
		).toEqual([
			{ name: 'Dispatch', group: [{ address, name: '' }] },
			{ address: 'backup@example.test', name: '' },
		])
	})

	it.each([
		'"memo@annotation.test"',
		'(memo@annotation.test)',
		'memo@annotation.test <>',
		'a@example.test b@example.test',
		'broken..local@example.test',
		'local@example.test@elsewhere.test',
		'andris andris@tr.ee',
		'andris@tr.ee; andris@example.com;',
		'andris@tr.ee (reinman) andris',
		'FirstName Surname-WithADash :: Company <firstname@company.com>',
	])('does not guess a mailbox from %s', (input) => {
		expect(addressparser(input)).toEqual([{ address: '', name: input }])
	})

	it('distinguishes a quoted display name containing @ from a quoted local-part', () => {
		expect(addressparser('"sales@east" <sales@example.test>')).toEqual([
			{ address: 'sales@example.test', name: 'sales@east' },
		])
		expect(addressparser('"sales@east"@example.test (Sales desk)')).toEqual([
			{ address: '"sales@east"@example.test', name: '' },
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

	it('should handle mixed group correctly', () => {
		expect(
			addressparser(
				'Test User <test.user@mail.ee>, Disclosed:andris@tr.ee, andris@example.com;, Undisclosed:;'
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

	it('requires a comma after a group when another mailbox follows', () => {
		const input = 'Undisclosed:; bob@example.com'
		expect(addressparser(input)).toEqual([{ address: '', name: input }])
		expect(addressparser('Undisclosed:;, bob@example.com')).toEqual([
			{ name: 'Undisclosed', group: [] },
			{ address: 'bob@example.com', name: '' },
		])
	})

	it('does not turn a comment into a display name', () => {
		expect(addressparser('andris@tr.ee (andris)')).toEqual([
			{ name: '', address: 'andris@tr.ee' },
		])
	})

	it('prefers the explicit display name to a comment', () => {
		expect(addressparser('andris (reinman) <andris@tr.ee>')).toEqual([
			{ name: 'andris', address: 'andris@tr.ee' },
		])
	})

	it('should handle missing address correctly', () => {
		expect(addressparser('andris')).toEqual([{ name: 'andris', address: '' }])
	})

	it('should handle apostrophe in name correctly', () => {
		expect(addressparser("O'Neill")).toEqual([{ name: "O'Neill", address: '' }])
	})
})

describe('mailbox identity', () => {
	it('does not strip a non-ASCII space from a mailbox', () => {
		const address = '\u00a0alice@example.test'
		const framed = `<${address}>`
		expect(addressparser(framed)).toEqual([{ address, name: '' }])
		expect(formatAddressList(framed)).toBe(framed)
		expect(addressparser(address)[0].address).toBe('')
	})

	it('does not accept text that Haraka decodes into a lone surrogate', () => {
		const mailbox = 'alice@example.test'
		expect(addressparser(`"Desk 🙂" <${mailbox}>`)).toEqual([
			{ address: mailbox, name: 'Desk 🙂' },
		])
		expect(addressparser(String.raw`"Desk \🙂" <${mailbox}>`)[0].address).toBe(
			''
		)
	})
})

describe('address formatting', () => {
	it('preserves ordinary mailbox-list formatting for senders', () => {
		expect(formatAddressList('Mira <mira@origin.test>')).toBe(
			'=?UTF-8?Q?Mira?= <mira@origin.test>'
		)
		expect(formatAddressList(['first@origin.test', 'last@origin.test'])).toBe(
			'first@origin.test, last@origin.test'
		)
	})

	it.each([
		[
			'Dispatch: Mira <mira@delivery.test>, otis@delivery.test;',
			'=?UTF-8?Q?Dispatch?= : =?UTF-8?Q?Mira?= <mira@delivery.test>, otis@delivery.test;',
		],
		['Private:;', '=?UTF-8?Q?Private?= :;'],
	])(
		'formats recipient groups without discarding members: %s',
		(input, expected) => {
			expect(formatAddressList(input)).toBe(expected)
		}
	)

	it('formats mixed mailboxes and groups supplied as an array', () => {
		expect(
			formatAddressList(['mira@delivery.test', 'Dispatch: otis@delivery.test;'])
		).toBe('mira@delivery.test, =?UTF-8?Q?Dispatch?= : otis@delivery.test;')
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

	it('collects group members and skips empty groups without mutating them', () => {
		const first = { name: 'Mira', address: 'mira@delivery.test' }
		const second = { name: 'Otis', address: 'otis@delivery.test' }
		const group = { name: 'Workshop', group: [first, second] }
		const empty = { name: 'Private', group: [] }

		expect(flattenAddressGroups([empty, group])).toEqual([first, second])
		expect(group.group).toEqual([first, second])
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

	it('does not expose mailbox text inside deeply nested comments', () => {
		const comment = '('.repeat(4096) + annotation + ')'.repeat(4096)
		expect(addressparser(`Desk ${comment} <${destination}>`)).toEqual([
			{ name: 'Desk', address: destination },
		])
	})

	it('does not recover a later mailbox from repeated unfinished literals', () => {
		const input =
			'Review: box@[unfinished;'.repeat(2048) +
			`Last: box@[IPv6:2001:db8::7];, ${backup}`
		const result = addressparser(input)
		expect(result).toHaveLength(1)
		expect(result[0].address).toBe('')
	})

	it('keeps nested comment contents out of the recipient list', () => {
		expect(addressparser(`${nestedComment}, Backup <${backup}>`)).toEqual([
			{ name: 'Dispatch', address: destination },
			{ name: 'Backup', address: backup },
		])
	})

	it('accepts nested comments without turning them into display names', () => {
		expect(addressparser(`${destination} (region (west) desk)`)).toEqual([
			{ name: '', address: destination },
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
			addressparser(`Review: Dispatch <${destination}>;, Backup <${backup}>`)
		).toEqual([
			{
				name: 'Review',
				group: [{ name: 'Dispatch', address: destination }],
			},
			{ name: 'Backup', address: backup },
		])
	})

	it.each([
		['nested comments', '(outer (inner); tail)'],
		['escaped comment closer', String.raw`(outer \) ; tail)`],
		['escaped comment opener', String.raw`(outer \( ; tail)`],
		['quotes in a comment', '(outer "quoted; text")'],
	])('keeps group members intact with %s', (_label, comment) => {
		const following = { name: '', address: backup }
		expect(
			addressparser(`Review: ${comment} <${destination}>;, <${backup}>`)
		).toEqual([
			{ name: 'Review', group: [{ address: destination, name: '' }] },
			following,
		])
		expect(
			addressparser(`Review: <${destination}> ${comment};, <${backup}>`)
		).toEqual([
			{ name: 'Review', group: [{ address: destination, name: '' }] },
			following,
		])
	})

	it.each([
		['escaped quote', String.raw`"Desk \"; west"`, 'Desk "; west'],
		['parentheses in a quoted name', '"Desk (; west)"', 'Desk (; west)'],
		['escaped backslash', String.raw`"Desk \\"`, 'Desk \\'],
	])('decodes %s once when parsing group members', (_label, prefix, name) => {
		expect(
			addressparser(`Review: ${prefix} <${destination}>;, <${backup}>`)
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
