import { parseEnvelope } from '@haraka/email-address'
import {
	flattenAddressGroups,
	parseAddressList,
	parseMailbox,
} from './address.js'
import type { EnvelopeHeaders } from './message-validation.js'

function isSmtpMailbox(address: string): boolean {
	// Managed delivery does not negotiate SMTPUTF8 or rewrite the mailbox.
	if (!address || /[^ -~]/.test(address)) return false
	try {
		return parseEnvelope(`<${address}>`).address === address
	} catch {
		return false
	}
}

export function parseReturnPath(value: unknown) {
	if (typeof value !== 'string') return undefined
	const address = parseMailbox(value)
	return address && isSmtpMailbox(address) ? address : undefined
}

export function parseEnvelopeHeaders(headers: EnvelopeHeaders) {
	function parse(field: 'from' | 'to' | 'cc' | 'bcc') {
		const entries = parseAddressList(headers[field])
		if (!Array.isArray(entries)) {
			const role = field === 'from' ? 'sender' : 'recipient'
			throw new Error(`Invalid SMTP envelope ${role}`)
		}
		return entries
	}

	return {
		addresses: {
			from: parse('from'),
			to: parse('to'),
			cc: parse('cc'),
			bcc: parse('bcc'),
		},
		returnPath: parseReturnPath(headers['return-path']),
	}
}

export type ParsedEnvelopeHeaders = ReturnType<typeof parseEnvelopeHeaders>

export function projectEnvelope({
	addresses,
	returnPath,
}: ParsedEnvelopeHeaders) {
	const { from, to, cc, bcc } = addresses
	if (!from.length) throw new Error('No sender found in message')
	const first = from[0]
	const fromPath = 'address' in first ? first.address : ''
	if (
		(!fromPath && !returnPath) ||
		flattenAddressGroups(from).some(({ address }) => !isSmtpMailbox(address))
	) {
		throw new Error('Invalid SMTP envelope sender')
	}

	const recipients = flattenAddressGroups(to)
	for (const list of [cc, bcc]) {
		// Deduplicate across fields, not within a single field.
		const seen = new Set(recipients.map(({ address }) => address))
		for (const recipient of flattenAddressGroups(list)) {
			if (!seen.has(recipient.address)) recipients.push(recipient)
		}
	}
	if (!recipients.length) throw new Error('No recipients found in message')
	if (recipients.some(({ address }) => !isSmtpMailbox(address))) {
		throw new Error('Invalid SMTP envelope recipient')
	}

	return { from: fromPath, to: recipients, returnPath }
}
