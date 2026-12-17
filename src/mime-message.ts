import {
	convertPersonToAddress,
	convertRecipientsToAddress,
} from './address.js'
import type { Message, MessageAttachment, MessageHeaders } from './message.js'
import {
	prepareMimeAttachment,
	type PreparedMimeAttachment,
} from './mime-attachment.js'
import {
	assertValidHeaderName,
	serializeHeader,
	serializeSubject,
} from './mime-header.js'

const CRLF = '\r\n'
const BCC_HEADER_FILTER = /bcc/i

export interface PreparedMimeMessage {
	headers: string
	part: MimePart
	topLevelRegularAttachments: PreparedMimeAttachment[]
}

interface MessageHeaderView {
	header: Partial<MessageHeaders>
	enumerableHeaderNames?: readonly string[]
	envelopeValues?: Partial<MessageHeaders>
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
	envelopeValues,
}: MessageHeaderView): string {
	const fields: string[] = []
	for (const name of enumerableHeaderNames) {
		assertValidHeaderName(name)
		// Preserve the legacy filter, including custom names containing "bcc".
		if (BCC_HEADER_FILTER.test(name)) continue
		let value =
			envelopeValues && Object.hasOwn(envelopeValues, name)
				? envelopeValues[name]
				: header[name]
		if (value == null) continue
		const field = name.toLowerCase()
		if (
			Array.isArray(value) &&
			value.every((item) => typeof item === 'string')
		) {
			if (field === 'to' || field === 'cc') {
				value = convertRecipientsToAddress(value)
			} else if (field === 'from') {
				value = convertPersonToAddress(value)
			}
		}
		fields.push(
			field === 'subject'
				? serializeSubject(value)
				: serializeHeader(name, value)
		)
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
	if (alternative) {
		part = multipart('alternative', [
			part,
			prepareAttachmentTree(alternative, prepared).part,
		])
	}
	const regular = Array.from(attachments, (item) =>
		prepareAttachmentTree(item, prepared)
	)
	return {
		headers,
		part: multipart('mixed', [part, ...regular.map(({ part }) => part)]),
		topLevelRegularAttachments: regular.map(({ leaf }) => leaf),
	}
}
