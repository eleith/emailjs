import {
	addressHeaderWords,
	flattenAddressGroups,
	parseAddressList,
	parseSingleAddress,
} from './address.js'
import { parseReturnPath, type ParsedEnvelopeHeaders } from './smtp-envelope.js'
import type { Message, MessageAttachment, MessageHeaders } from './message.js'
import {
	prepareMimeAttachment,
	type PreparedMimeAttachment,
} from './mime-attachment.js'
import {
	assertValidHeaderName,
	serializeAddressHeader,
	serializeHeader,
	serializeSubject,
} from './mime-header.js'

const CRLF = '\r\n'
const BCC_HEADER_FILTER = /bcc/i
const NON_ASCII = /[^\p{ASCII}]/u

export interface PreparedMimeMessage {
	headers: string
	part: MimePart
	alternativeBody?: PreparedMimeAttachment
	topLevelRegularAttachments: PreparedMimeAttachment[]
}

interface MessageHeaderView {
	header: Partial<MessageHeaders>
	enumerableHeaderNames?: readonly string[]
	parsed?: ParsedEnvelopeHeaders
}

interface PreparedAttachmentTree {
	leaf: PreparedMimeAttachment
	part: MimePart
}

interface TextPart {
	kind: 'text'
	headers: string
	text: string
}

export interface Multipart {
	kind: 'multipart'
	subtype: 'mixed' | 'alternative' | 'related'
	parts: MimePart[]
}

export type MimePart = TextPart | Multipart | PreparedMimeAttachment

function hasNonAsciiPartHeaders(part: MimePart): boolean {
	if (part.kind === 'multipart') return part.parts.some(hasNonAsciiPartHeaders)
	return NON_ASCII.test(part.headers)
}

export function assertAsciiHeaders(message: PreparedMimeMessage) {
	if (NON_ASCII.test(message.headers) || hasNonAsciiPartHeaders(message.part)) {
		throw new Error('SMTPUTF8 is required for non-ASCII MIME headers')
	}
}

function multipart(
	subtype: Multipart['subtype'],
	parts: MimePart[]
): Multipart {
	return { kind: 'multipart', subtype, parts }
}

function prepareAttachmentTree(
	attachment: MessageAttachment,
	prepared: Map<MessageAttachment, PreparedAttachmentTree | null>
): PreparedAttachmentTree {
	const cached = prepared.get(attachment)
	if (cached === null) throw new Error('Circular related attachments')
	if (cached) return cached

	// Mark parts still being prepared so cycles fail but shared parts can reuse a plan.
	prepared.set(attachment, null)
	const related = attachment.related
	const leaf = prepareMimeAttachment(attachment)
	let part: MimePart = leaf
	if (related) {
		part = multipart('related', [
			leaf,
			...Array.from(
				related,
				(child) => prepareAttachmentTree(child, prepared).part
			),
		])
	}
	const tree = { leaf, part }
	prepared.set(attachment, tree)
	return tree
}

function serializeMessageHeaders({
	header,
	enumerableHeaderNames = Object.keys(header),
	parsed,
}: MessageHeaderView): string {
	const fields: string[] = []
	let fromMailboxes = 0
	let hasSender = false
	for (const name of enumerableHeaderNames) {
		assertValidHeaderName(name)
		const field = name.toLowerCase()
		const visibleAddress = field === 'from' || field === 'to' || field === 'cc'
		// Managed delivery only captures canonical lowercase keys. Reject an
		// alias instead of emitting or silently dropping an uncaptured address.
		if (
			parsed &&
			name !== field &&
			(visibleAddress || field === 'bcc' || field === 'return-path')
		) {
			throw new Error('Use lowercase address keys in Message.header')
		}
		// Preserve the legacy filter, including custom names containing "bcc".
		if (BCC_HEADER_FILTER.test(name)) continue
		if (field === 'return-path') {
			const path = parsed ? parsed.returnPath : parseReturnPath(header[name])
			if (path) fields.push(serializeHeader(name, `<${path}>`))
			continue
		}
		if (visibleAddress) {
			const addresses = parsed
				? parsed.addresses[field]
				: parseAddressList(header[name])
			if (!Array.isArray(addresses))
				throw new Error('Invalid MIME address field')
			if (field === 'from')
				fromMailboxes += flattenAddressGroups(addresses).length
			fields.push(serializeAddressHeader(name, addressHeaderWords(addresses)))
			continue
		}
		const value = header[name]
		if (value == null) continue
		if (field === 'sender') {
			if (hasSender) throw new Error('Duplicate MIME Sender header')
			const sender = parseSingleAddress(value)
			if (!sender || ('group' in sender && sender.group.length > 1)) {
				throw new Error('Invalid MIME Sender header: expected a single address')
			}
			fields.push(serializeAddressHeader(name, addressHeaderWords([sender])))
			hasSender = true
			continue
		}
		fields.push(
			field === 'subject'
				? serializeSubject(value)
				: serializeHeader(name, value)
		)
	}
	// RFC 6854 counts mailboxes inside any From groups toward this requirement.
	if (fromMailboxes > 1 && !hasSender) {
		throw new Error('Multiple From mailboxes require a Sender header')
	}
	return fields.join('')
}

export function prepareMimeMessage(
	message: Pick<
		Message,
		'header' | 'content' | 'text' | 'alternative' | 'attachments'
	>,
	capturedHeaders?: MessageHeaderView
): PreparedMimeMessage {
	let headers = serializeMessageHeaders(
		capturedHeaders ?? { header: message.header }
	)
	const text = message.text ?? ''
	if (typeof text !== 'string') throw new Error('Invalid MIME text body')
	let part: MimePart = {
		kind: 'text',
		headers:
			serializeHeader('Content-Type', message.content) +
			`Content-Transfer-Encoding: 7bit${CRLF}Content-Disposition: inline${CRLF}`,
		text,
	}
	const { alternative, attachments } = message
	if (!alternative && !attachments.length) {
		return { headers, part, topLevelRegularAttachments: [] }
	}

	headers += `MIME-Version: 1.0${CRLF}`
	const prepared = new Map<MessageAttachment, PreparedAttachmentTree | null>()
	const alternativeTree = alternative
		? prepareAttachmentTree(alternative, prepared)
		: undefined
	if (alternativeTree)
		part = multipart('alternative', [part, alternativeTree.part])
	const regular = Array.from(attachments, (item) =>
		prepareAttachmentTree(item, prepared)
	)
	return {
		headers,
		part: multipart('mixed', [part, ...regular.map(({ part }) => part)]),
		alternativeBody: alternativeTree?.leaf,
		topLevelRegularAttachments: regular.map(({ leaf }) => leaf),
	}
}
