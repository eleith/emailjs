import type { PathLike } from 'node:fs'
import type { AttachmentSource } from './attachment-source.js'
import type { MessageAttachment } from './message.js'
import {
	assertValidHeaderName,
	headerNamesWithInheritedDefaults,
	sanitizeHeaderValue,
	serializeHeader,
} from './mime-header.js'
import { mimeWordEncode } from './mime.js'

export const MIMECHUNK = 76
export const MIME64CHUNK = MIMECHUNK * 6

const TRANSFER_ENCODING = 'content-transfer-encoding'

interface DataAttachmentBody {
	kind: 'data'
	data: string | Buffer
	encoded: boolean
}

interface SourceAttachmentBody {
	kind: 'source'
	source: AttachmentSource
	encoding: BufferEncoding
	blockSize: number
}

type AttachmentBody = DataAttachmentBody | SourceAttachmentBody

export type PreparedMimeAttachment = { headers: string } & AttachmentBody

function fileEncoding(transferEncoding: string): BufferEncoding {
	if (transferEncoding === '7bit') return 'ascii'
	if (transferEncoding === '8bit') return 'binary'
	if (!Buffer.isEncoding(transferEncoding)) {
		throw new Error('Unsupported file attachment transfer encoding')
	}
	return transferEncoding
}

function snapshotPath(path: PathLike): PathLike {
	if (typeof path === 'string') return path
	if (Buffer.isBuffer(path)) return Buffer.from(path)
	return new URL(path.href)
}

function attachmentBody(
	attachment: MessageAttachment,
	path: PathLike | undefined,
	transferEncoding: string
): AttachmentBody {
	if (path) {
		const chunkSize = MIME64CHUNK * 16
		return {
			kind: 'source',
			source: { path: snapshotPath(path), chunkSize },
			encoding: fileEncoding(transferEncoding),
			blockSize: chunkSize,
		}
	}
	const stream = attachment.stream
	const encoded = !stream && !!attachment.encoded
	if (!encoded && transferEncoding !== 'base64') {
		throw new Error('Stream and unencoded data attachments require Base64')
	}
	if (stream) {
		return {
			kind: 'source',
			source: { stream },
			encoding: 'base64',
			blockSize: MIME64CHUNK,
		}
	}
	const data: unknown = attachment.data ?? ''
	if (Buffer.isBuffer(data)) {
		// Unlike files and streams, inline bytes are part of the captured body.
		return { kind: 'data', data: Buffer.from(data), encoded }
	}
	if (typeof data !== 'string') throw new Error('Invalid MIME attachment data')
	return { kind: 'data', data, encoded }
}

export function prepareMimeAttachment(
	attachment: MessageAttachment
): PreparedMimeAttachment {
	const { type, charset, method, inline, path, headers: overrides } = attachment
	const contentType =
		type +
		(charset ? `; charset=${charset}` : '') +
		(method ? `; method=${method}` : '')
	const disposition = inline
		? 'inline'
		: `attachment; filename="${mimeWordEncode(attachment.name as string)}"`
	const headers = new Map([
		['content-type', contentType],
		[TRANSFER_ENCODING, 'base64'],
		['content-disposition', disposition],
	])
	if (overrides) {
		for (const name of headerNamesWithInheritedDefaults(overrides)) {
			assertValidHeaderName(name)
			const fieldName = name.toLowerCase()
			if (path && fieldName === TRANSFER_ENCODING) continue
			const value = overrides[name]
			if (value != null) headers.set(fieldName, value)
		}
	}
	// Files only used the exact lowercase key to select an encoder. Keep that
	// selection and use it for the label too, without widening legacy raw modes.
	const transferEncoding = path
		? overrides?.[TRANSFER_ENCODING] || 'base64'
		: sanitizeHeaderValue(headers.get(TRANSFER_ENCODING)).trim().toLowerCase()
	if (!transferEncoding) throw new Error('Empty attachment transfer encoding')
	const body = attachmentBody(attachment, path, transferEncoding)
	headers.set(TRANSFER_ENCODING, transferEncoding)
	const serializedHeaders = Array.from(headers, ([name, value]) =>
		serializeHeader(name, value)
	).join('')
	return { headers: serializedHeaders, ...body }
}
