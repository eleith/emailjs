import {
	convertPersonToAddress,
	convertRecipientsToAddress,
} from './address.js'
import type { MessageAttachment, MessageHeaders } from './message.js'
import {
	headerNamesWithInheritedDefaults,
	isValidHeaderName,
	sanitizeHeaderValue,
} from './mime-header.js'
import { mimeWordEncode } from './mime.js'

type HeaderValue = MessageHeaders[string]

const RECIPIENT_FIELD = /^(to|cc|bcc)$/
const LEGACY_ADDRESS_PREFIX = /^(cc|bcc|to|from)/

function normalizeHeader(
	originalName: string,
	fieldName: string,
	value: HeaderValue
) {
	if (originalName === 'subject') return mimeWordEncode(value as string)
	if (RECIPIENT_FIELD.test(fieldName)) {
		return convertRecipientsToAddress(value as string | string[])
	}
	if (LEGACY_ADDRESS_PREFIX.test(fieldName)) {
		return convertPersonToAddress(value as string | string[])
	}
	return typeof value === 'string' ? sanitizeHeaderValue(value) : value
}

export function readMessageOptions(input: Partial<MessageHeaders>) {
	const fields = new Map<string, HeaderValue>()
	let content: string | undefined
	let text: string | undefined
	let attachments: MessageAttachment[] = []

	for (const originalName of headerNamesWithInheritedDefaults(input)) {
		const value = input[originalName]
		if (!isValidHeaderName(originalName)) {
			// Keep the spelling so preparation can report it as a stream error.
			fields.set(originalName, value)
			continue
		}
		const fieldName = originalName.toLowerCase()
		if (fieldName === 'content-type') {
			if (value != null) content = value as string
			continue
		}
		if (originalName === 'text') {
			text = value as string
			continue
		}
		if (
			originalName === 'attachment' &&
			(value == null || typeof value === 'object')
		) {
			if (Array.isArray(value)) {
				attachments = Array.from(value as MessageAttachment[])
			} else if (value != null) {
				attachments = [value]
			}
			continue
		}
		fields.set(fieldName, normalizeHeader(originalName, fieldName, value))
	}

	// fromEntries creates own data properties, even for names like __proto__.
	return { fields: Object.fromEntries(fields), content, text, attachments }
}
