const CRLF = '\r\n'
const MAX_ENCODED_HEADER_LINE_LENGTH = 76

export function isValidHeaderName(name: string): boolean {
	// RFC 5322 ftext: printable ASCII except space and colon.
	return name.length > 0 && !/[^!-9;-~]/.test(name)
}

export function assertValidHeaderName(name: string): void {
	if (!isValidHeaderName(name)) throw new Error('Invalid MIME header name')
}

// Keep enumerable inherited defaults without letting them replace own fields
// with different casing. Retain invalid spelling for the writer to reject.
export function* headerNamesWithInheritedDefaults(headers: object) {
	const own = new Set<string>()
	for (const name in headers) {
		const key = isValidHeaderName(name) ? name.toLowerCase() : name
		if (Object.hasOwn(headers, name)) own.add(key)
		else if (own.has(key)) continue
		yield name
	}
}

export function formatHeaderName(name: string): string {
	assertValidHeaderName(name)
	return name
		.toLowerCase()
		.replace(/^(.)|-(.)/g, (match) => match.toUpperCase())
}

/**
 * Sanitizes a header value to prevent CRLF header injection (CWE-93)
 */
export function sanitizeHeaderValue(value: unknown): string {
	if (typeof value !== 'string') throw new Error('Invalid MIME header value')
	return value.replace(/\r?\n|\r/g, '')
}

function headerLine(name: string, value: string): string {
	return `${formatHeaderName(name)}: ${value}${CRLF}`
}

export function serializeHeader(name: string, value: unknown): string {
	return headerLine(name, sanitizeHeaderValue(value))
}

export function serializeSubject(value: unknown): string {
	return headerLine('Subject', foldSubject(sanitizeHeaderValue(value)))
}

export function foldSubject(value: string): string {
	const words = value.split(' ')
	const lines = [words[0]]
	let lineLength = 'Subject: '.length + words[0].length

	// RFC 2047 limits lines containing encoded words to 76 characters.
	for (const word of words.slice(1)) {
		if (lineLength + 1 + word.length > MAX_ENCODED_HEADER_LINE_LENGTH) {
			lines.push(` ${word}`)
			lineLength = 1 + word.length
		} else {
			lines[lines.length - 1] += ` ${word}`
			lineLength += 1 + word.length
		}
	}

	return lines.join(CRLF)
}
