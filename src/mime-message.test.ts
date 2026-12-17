import { expect, it } from 'vitest'
import type { MessageAttachment } from './message.js'
import { prepareMimeMessage } from './mime-message.js'

it('rejects circular related metadata', () => {
	const attachment: MessageAttachment = { data: 'note' }
	attachment.related = [attachment]

	expect(() =>
		prepareMimeMessage({
			header: {},
			content: 'text/plain',
			alternative: null,
			attachments: [attachment],
		})
	).toThrow('Circular related attachments')
})
