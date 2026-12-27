import { tokenizeAddress } from './address-tokenizer.js'
import type { AddressToken } from './address-tokenizer.js'
import { mimeWordEncode } from './mime.js'

export interface AddressObject {
	address?: string
	name?: string
	group?: AddressObject[]
}

export function flattenAddressGroups(
	addresses: AddressObject[]
): AddressObject[] {
	return addresses.flatMap((person) => {
		if (person.group) {
			return flattenAddressGroups(person.group)
		}
		return [person]
	})
}

function formatMailbox({ name, address }: AddressObject) {
	return name
		? `${mimeWordEncode(name).replace(/,/g, '=2C')} <${address}>`
		: address
}

export function convertPersonToAddress(person: string | string[]) {
	return addressparser(person).map(formatMailbox).join(', ')
}

export function convertRecipientsToAddress(person: string | string[]) {
	return addressparser(person)
		.map((recipient) => {
			if (!recipient.group) {
				return formatMailbox(recipient)
			}

			const name = mimeWordEncode(recipient.name || '')
			const members = flattenAddressGroups(recipient.group)
				.map(formatMailbox)
				.join(', ')
			if (members.length === 0) {
				return `${name}:;`
			}
			return `${name}: ${members};`
		})
		.join(', ')
}

// Convert one mailbox or group token sequence into a structured address.
function convertAddressTokens(tokens: AddressToken[]): AddressObject {
	const groups: string[] = []
	const angles: string[] = []
	const comments: string[] = []
	const phrase: AddressToken[] = []
	let context: 'phrase' | 'angle' | 'comment' | 'group' = 'phrase'
	let isGroup = false

	for (const token of tokens) {
		if (token.type === 'operator') {
			switch (token.value) {
				case '<':
					context = 'angle'
					angles.push('')
					break
				case '(':
					context = 'comment'
					break
				case ':':
					context = 'group'
					isGroup = true
					break
				default:
					context = 'phrase'
					break
			}
			continue
		}

		switch (context) {
			case 'angle':
				angles[angles.length - 1] = token.value
				break
			case 'comment':
				comments.push(token.value)
				break
			case 'group':
				groups.push(token.value)
				break
			case 'phrase':
				phrase.push(token)
				break
		}
	}

	const comment = comments.join(' ')
	if (isGroup) {
		return {
			name: phrase.map(({ value }) => value).join(' ') || comment || undefined,
			group: groups.length > 0 ? addressparser(groups.join(',')) : [],
		}
	}

	const explicit = angles.shift()
	let address = explicit ?? ''
	if (explicit === undefined) {
		// A bare mailbox can have legacy display text, but do not guess among
		// multiple candidates or look for addresses inside names and comments.
		const candidates = phrase.filter(({ type }) => type === 'mailbox')
		if (candidates.length === 1) {
			address = candidates[0].value
			phrase.splice(phrase.indexOf(candidates[0]), 1)
		}
	}

	const display = phrase.map(({ value }) => value).join(' ') || comment
	const name = [display, ...angles].filter(Boolean).join(' ') || address
	if (address === name) {
		return address.includes('@') ? { address, name: '' } : { address: '', name }
	}
	return { address, name }
}

// Split top-level address tokens and convert each mailbox or group.
export function addressparser(address?: string | string[]) {
	const addresses: AddressObject[] = []
	let tokens: AddressToken[] = []

	for (const token of tokenizeAddress(address)) {
		if (
			token.type === 'operator' &&
			(token.value === ',' || token.value === ';')
		) {
			if (tokens.length > 0) {
				addresses.push(convertAddressTokens(tokens))
			}
			tokens = []
		} else {
			tokens.push(token)
		}
	}

	if (tokens.length > 0) {
		addresses.push(convertAddressTokens(tokens))
	}

	return addresses
}
