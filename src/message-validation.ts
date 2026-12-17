import { existsSync } from 'node:fs'
import type { MessageAttachment, MessageHeaders } from './message.js'
import type { PreparedMimeAttachment } from './mime-attachment.js'

export type EnvelopeHeaders = Pick<
	Partial<MessageHeaders>,
	'from' | 'to' | 'cc' | 'bcc' | 'return-path'
>

type AttachmentInput = Pick<MessageAttachment, 'path' | 'stream'> & {
	data?: string | Buffer
}

function isAddressField(value: unknown): boolean {
	return typeof value === 'string' || Array.isArray(value)
}

export function requiredAddressHeaderError(
	headers: EnvelopeHeaders
): string | undefined {
	if (!isAddressField(headers.from)) return 'Message must have a `from` header'
	if (
		!isAddressField(headers.to) &&
		!isAddressField(headers.cc) &&
		!isAddressField(headers.bcc)
	) {
		return 'Message must have at least one `to`, `cc`, or `bcc` header'
	}
}

export function attachmentValidationError(
	attachments: readonly AttachmentInput[]
): string | undefined {
	const failed: string[] = []
	attachments.forEach((attachment) => {
		const path = attachment.path
		if (path) {
			if (!existsSync(path)) failed.push(`${path} does not exist`)
			return
		}
		const stream = attachment.stream
		if (stream) {
			if (!stream.readable) failed.push('attachment stream is not readable')
		} else if (!attachment.data) {
			failed.push('attachment has no data associated with it')
		}
	})
	return failed.length ? failed.join(', ') : undefined
}

export function preparedAttachmentValidationError(
	attachments: readonly PreparedMimeAttachment[]
): string | undefined {
	return attachmentValidationError(
		attachments.map((part) => (part.kind === 'source' ? part.source : part))
	)
}
