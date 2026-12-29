import { Group, parseHeader, type Address } from '@haraka/email-address'
import { mimeWordEncode } from './mime.js'

export interface AddressObject {
	address?: string
	name?: string
	group?: AddressObject[]
}

export interface Mailbox {
	address: string
	name: string
}

export type AddressEntry = Mailbox | { name: string; group: Mailbox[] }

// With the Unicode flag this matches lone surrogates, not valid UTF-16 pairs.
const LONE_SURROGATE = /[\ud800-\udfff]/u
const ENCODED_WORD =
	/^=\?[a-z0-9_-]+(?:\*[a-z0-9-]+)?\?(?:q\?(?:[a-z0-9!*+/_-]|=[0-9a-f]{2})+|b\?([a-z0-9+/]+={0,2}))\?=$/i

function isWsp(char: string | undefined) {
	return char === ' ' || char === '\t'
}

// Validate raw framing before either Haraka or MIME can erase it.
function unfoldAddressHeader(input: string) {
	if (LONE_SURROGATE.test(input)) return undefined
	const chunks: string[] = []
	let start = 0
	let escaped = false
	let lineHasText = true // The first line includes the field name.
	for (let i = 0; i < input.length; i++) {
		const char = input[i]
		if (
			char === '\r' &&
			input[i + 1] === '\n' &&
			isWsp(input[i + 2]) &&
			!escaped &&
			lineHasText
		) {
			chunks.push(input.slice(start, i))
			start = i + 2
			i++
			lineHasText = false
		} else if (!isWsp(char)) {
			const code = input.charCodeAt(i)
			if (code < 32 || code === 127) return undefined
			lineHasText = true
		}
		escaped = char === '\\' && !escaped
	}
	if (!lineHasText) return undefined
	chunks.push(input.slice(start))

	const body = chunks.join('')
	let first = 0
	let last = body.length
	while (isWsp(body[first])) first++
	while (last > first && isWsp(body[last - 1])) last--
	const unfolded = body.slice(first, last)
	// Haraka also trims Unicode whitespace. Non-ASCII at these edges could
	// be part of an internationalized mailbox, not removable header FWS.
	if (unfolded !== unfolded.trim()) return undefined
	return unfolded
}

type AddressProduction = 'address' | 'address-list' | 'mailbox'

function parseAddressHeader(input: string, startAt: AddressProduction) {
	try {
		return parseHeader(input, { startAt, allowAtInDisplayName: false })
	} catch {
		return undefined
	}
}

function mailboxObject(mailbox: Address): Mailbox {
	return { address: mailbox.address, name: mailbox.phrase }
}

function parseField(
	input: string,
	startAt: AddressProduction
): AddressEntry[] | undefined {
	const unfolded = unfoldAddressHeader(input)
	if (unfolded === undefined) return undefined
	if (unfolded === '') return []

	const entries = parseAddressHeader(unfolded, startAt)
	if (!entries) return undefined
	const result: AddressEntry[] = entries.map((entry) =>
		entry instanceof Group
			? { name: entry.phrase, group: entry.addresses.map(mailboxObject) }
			: mailboxObject(entry)
	)
	if (result.every(hasWellFormedText)) return result
}

export function parseSingleAddress(value: unknown): AddressEntry | undefined {
	return typeof value === 'string'
		? parseField(value, 'address')?.[0]
		: undefined
}

export function parseMailbox(input: string) {
	const entry = parseField(input, 'mailbox')?.[0]
	return entry && 'address' in entry ? entry.address : undefined
}

export function parseAddressList(
	value: unknown
): AddressEntry[] | { invalid: unknown } {
	const result: AddressEntry[] = []
	if (value == null) return result
	const inputs = Array.isArray(value) ? value : [value]
	for (let i = 0, length = inputs.length; i < length; i++) {
		const input: unknown = inputs[i]
		// No array entry can complete a quote, comment, or group in another.
		const entries =
			typeof input === 'string' ? parseField(input, 'address-list') : undefined
		if (!entries) return { invalid: input }
		for (const entry of entries) result.push(entry)
	}
	return result
}

export function addressparser(value: string | string[] = ''): AddressObject[] {
	// Preserve the public helper's failure shape without using it in delivery.
	const parsed = parseAddressList(value)
	if (Array.isArray(parsed)) return parsed
	const { invalid } = parsed
	const label = typeof invalid === 'string' ? invalid.trim() : ''
	return [{ address: '', name: label || 'Invalid address field' }]
}

function hasWellFormedText(entry: AddressEntry): boolean {
	if (LONE_SURROGATE.test(entry.name)) return false
	return 'group' in entry
		? entry.group.every(hasWellFormedText)
		: Boolean(entry.address) && !LONE_SURROGATE.test(entry.address)
}

export function flattenAddressGroups(entries: AddressEntry[]): Mailbox[] {
	return entries.flatMap((entry) => ('group' in entry ? entry.group : [entry]))
}

function displayNameWords(name: string) {
	const words: string[] = []
	let start = 0
	for (const match of name.matchAll(/[^ \t]+/g)) {
		const [word] = match
		if (word.length > 75) continue
		const encoded = ENCODED_WORD.exec(word)
		if (!encoded || (encoded[1] && encoded[1].length % 4 !== 0)) continue

		// Whitespace between encoded words is ignored by RFC 2047 readers.
		// Encode plain text and its spaces, but keep safe encoded words intact.
		const plain = name.slice(start, match.index)
		if (plain.trim()) words.push(...mimeWordEncode(plain).split(' '))
		words.push(word)
		start = match.index + word.length
	}
	const tail = name.slice(start)
	if (!words.length || tail.trim())
		words.push(...mimeWordEncode(tail).split(' '))
	return words
}

function mailboxWords({ name, address }: Mailbox) {
	if (name) return [...displayNameWords(name), `<${address}>`]
	// Keep framing around quoted locals and literals. Losing it can change
	// how a receiver reads spaces and delimiters inside the mailbox.
	if (
		address.startsWith('"') ||
		address.includes('[') ||
		address !== address.trim()
	) {
		return [`<${address}>`]
	}
	return [address]
}

// Each word is indivisible when folding. In particular, a mailbox (even one
// with spaces in the local-part) and each MIME encoded word stay whole.
export function addressHeaderWords(addresses: AddressEntry[]) {
	const words: string[] = []
	function appendList<Entry>(list: Entry[], append: (entry: Entry) => void) {
		for (let i = 0; i < list.length; i++) {
			if (i > 0) words[words.length - 1] += ','
			append(list[i])
		}
	}
	function appendMailbox(entry: Mailbox) {
		for (const word of mailboxWords(entry)) words.push(word)
	}
	appendList(addresses, (entry) => {
		if (!('group' in entry)) return appendMailbox(entry)
		const name = entry.name ? displayNameWords(entry.name) : ['""']
		for (const word of name) words.push(word)
		// RFC 2047 encoded words in a phrase need whitespace before specials.
		words.push(':')
		appendList(entry.group, appendMailbox)
		words[words.length - 1] += ';'
	})
	return words
}
