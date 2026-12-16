import { describe, it, expect, onTestFinished, vi } from 'vitest'
import { Socket } from 'node:net'
import { setImmediate } from 'node:timers/promises'
import { Readable } from 'stream'
import { SMTPClient } from './client.js'
import { BUFFERSIZE, Message } from './message.js'
import { SMTPErrorStates } from './error.js'

// Script just the peer: the client still opens, greets and closes its own connection.
function scriptedRelay(client: SMTPClient) {
	function peer(socket: Socket) {
		const write = vi.spyOn(socket, 'write').mockReturnValue(true)
		const reply = (line: string) => socket.emit('data', `${line}\r\n`)
		return {
			write,
			reply,
			disconnect: () => socket.emit('end'),
			greet(features = '250 hello') {
				reply('220 ready')
				reply(features)
			},
			async acceptMessage() {
				reply('250 sender')
				reply('250 recipient')
				reply('354 continue')
				await setImmediate() // Let the real message stream finish.
				expect(write).toHaveBeenLastCalledWith('.\r\n')
				reply('250 accepted')
			},
		}
	}
	const peers: ReturnType<typeof peer>[] = []
	const dial = vi
		.spyOn(Socket.prototype, 'connect')
		.mockImplementation(function (this: Socket) {
			peers.push(peer(this))
			return this
		})
	onTestFinished(() => {
		client.close()
		dial.mockRestore()
	})
	return peers
}

describe('SMTPClient', () => {
	it('does not expose its managed connection, even as the logger receiver', () => {
		const logger = vi.fn()
		const client = new SMTPClient({ logger })
		scriptedRelay(client)
		expect('smtp' in client).toBe(false)
		client.send(new Message({ from: 'me', to: 'you', text: 'hi' }), vi.fn())
		expect(logger).toHaveBeenCalled()
		for (const receiver of logger.mock.contexts)
			expect(receiver).toBeUndefined()
	})

	it('passes a DATA transfer, not its connection, to the message hook', async () => {
		class ForwardingClient extends SMTPClient {
			protected override _sendmessage(
				...[stack, transfer]: Parameters<SMTPClient['_sendmessage']>
			) {
				expect(transfer).toBeDefined()
				expect(transfer).not.toHaveProperty('smtp')
				super._sendmessage(stack, transfer)
			}
		}
		const client = new ForwardingClient({})
		const peers = scriptedRelay(client)
		const msg = new Message({ from: 'me', to: 'you', text: 'hi' })
		const delivery = client.sendAsync(msg)
		peers[0].greet()
		await peers[0].acceptMessage()
		await expect(delivery).resolves.toBe(msg)
	})

	it('client deduplicates recipients', () => {
		const msg = {
			from: 'zelda@gmail.com',
			to: 'gannon@gmail.com',
			cc: 'gannon@gmail.com',
			bcc: 'gannon@gmail.com',
		}
		const stack = new SMTPClient({ host: 'localhost' }).createMessageStack(
			new Message(msg)
		)
		expect(stack.to.length).toBe(1)
		expect(stack.to[0].address).toBe('gannon@gmail.com')
	})

	describe('recipient groups', () => {
		it.each(['to', 'cc', 'bcc'] as const)(
			'uses the members of %s groups as envelope recipients',
			(field) => {
				const client = new SMTPClient({ host: '127.0.0.1' })
				const msg = new Message({
					from: 'sender@origin.test',
					[field]:
						'Dispatch: Mira <mira@delivery.test>, Otis <otis@delivery.test>;',
				})
				const stack = client.createMessageStack(msg)
				expect(stack.to.map(({ address }) => address)).toEqual([
					'mira@delivery.test',
					'otis@delivery.test',
				])
				expect(stack.from).toBe('sender@origin.test')
			}
		)

		it.each(['to', 'cc', 'bcc'] as const)(
			'flattens groups in %s arrays assigned after construction',
			(field) => {
				const client = new SMTPClient({ host: '127.0.0.1' })
				const msg = new Message({
					from: 'sender@origin.test',
					[field]: 'initial@delivery.test',
				})
				msg.header[field] = [
					'first@delivery.test',
					'Dispatch: mira@delivery.test, otis@delivery.test;',
					'Private:;',
					'last@delivery.test',
				]
				expect(
					client.createMessageStack(msg).to.map(({ address }) => address)
				).toEqual([
					'first@delivery.test',
					'mira@delivery.test',
					'otis@delivery.test',
					'last@delivery.test',
				])
			}
		)

		it('preserves case-sensitive cross-header deduplication and duplicates within each header', () => {
			const client = new SMTPClient({ host: '127.0.0.1' })
			const msg = new Message({
				from: 'sender@origin.test',
				to: 'Dispatch: mira@delivery.test, mira@delivery.test, Mira@delivery.test;',
				cc: 'Review: mira@delivery.test, otis@delivery.test, otis@delivery.test;',
				bcc: 'Archive: otis@delivery.test, archive@delivery.test;',
			})
			expect(
				client.createMessageStack(msg).to.map(({ address }) => address)
			).toEqual([
				'mira@delivery.test',
				'mira@delivery.test',
				'Mira@delivery.test',
				'otis@delivery.test',
				'otis@delivery.test',
				'archive@delivery.test',
			])
		})

		it.each(['to', 'cc', 'bcc'] as const)(
			'rejects an empty %s group before attempting a connection',
			async (field) => {
				const client = new SMTPClient({ host: '127.0.0.1' })
				const peers = scriptedRelay(client)
				const msg = new Message({
					from: 'sender@origin.test',
					[field]: 'Private:;',
					text: 'Local regression fixture',
				})

				await expect(client.sendAsync(msg)).rejects.toThrow(
					'No recipients found in message'
				)
				expect(peers).toHaveLength(0)
				expect(client.queue).toEqual([])
			}
		)

		it('sends BCC group recipients with only empty visible groups and reports a rejected RCPT', async () => {
			const client = new SMTPClient({ host: '127.0.0.1' })
			const msg = new Message({
				from: 'sender@origin.test',
				to: 'Private:;',
				cc: 'Review:;',
				bcc: 'Archive: mira@delivery.test, otis@delivery.test;, archive@delivery.test',
			})
			const peers = scriptedRelay(client)
			const delivery = client.sendAsync(msg)
			const [relay] = peers
			relay.greet()
			relay.reply('250 sender')
			relay.reply('250 recipient')
			relay.reply('250 recipient')
			expect(relay.write.mock.calls.slice(2)).toEqual([
				['RCPT TO:<mira@delivery.test>\r\n'],
				['RCPT TO:<otis@delivery.test>\r\n'],
				['RCPT TO:<archive@delivery.test>\r\n'],
			])
			relay.reply('550 Recipient rejected')
			expect(relay.write).toHaveBeenLastCalledWith('rset\r\n')
			relay.reply('250 reset')
			await expect(delivery).rejects.toMatchObject({
				code: SMTPErrorStates.BADRESPONSE,
				smtp: expect.stringContaining('550 Recipient rejected'),
			})
		})
	})

	it('client accepts return path', () => {
		const msg = {
			from: 'zelda@gmail.com',
			to: 'gannon@gmail.com',
			'return-path': 'link@gmail.com',
		}
		const stack = new SMTPClient({ host: 'localhost' }).createMessageStack(
			new Message(msg)
		)
		expect(stack.to.length).toBe(1)
		expect(stack.to[0].address).toBe('gannon@gmail.com')
		expect(stack.returnPath).toBe('link@gmail.com')
	})

	it('client discards bad return path', () => {
		const msg = {
			from: 'zelda@gmail.com',
			to: 'gannon@gmail.com',
			'return-path': '  ',
		}
		const stack = new SMTPClient({ host: 'localhost' }).createMessageStack(
			new Message(msg)
		)
		expect(stack.to.length).toBe(1)
		expect(stack.to[0].address).toBe('gannon@gmail.com')
		expect(stack.returnPath).toBe(undefined)
	})

	it('client accepts array recipients', () => {
		const msg = new Message({
			from: 'zelda@gmail.com',
			to: ['gannon1@gmail.com'],
			cc: ['gannon2@gmail.com'],
			bcc: ['gannon3@gmail.com'],
		})

		msg.header.to = [msg.header.to as string]
		msg.header.cc = [msg.header.cc as string]
		msg.header.bcc = [msg.header.bcc as string]

		const { isValid } = msg.checkValidity()
		const stack = new SMTPClient({ host: 'localhost' }).createMessageStack(msg)

		expect(isValid).toBe(true)
		expect(stack.to.length).toBe(3)
		expect(stack.to.map((x) => x.address)).toEqual([
			'gannon1@gmail.com',
			'gannon2@gmail.com',
			'gannon3@gmail.com',
		])
	})

	it('client accepts array sender', () => {
		const msg = new Message({
			from: ['zelda@gmail.com'],
			to: ['gannon1@gmail.com'],
		})
		msg.header.from = [msg.header.from as string]

		const { isValid } = msg.checkValidity()
		expect(isValid).toBe(true)
	})

	it('client constructor throws if `password` supplied without `user`', () => {
		expect(
			() => new SMTPClient({ user: 'anything', password: 'anything' })
		).not.toThrow()
		expect(() => new SMTPClient({ password: 'anything' })).toThrow()
		expect(
			() =>
				new SMTPClient({
					username: 'anything',
					password: 'anything',
				} as Record<string, unknown>)
		).toThrow()
	})

	it('sendAsync rejects if message is invalid', async () => {
		const client = new SMTPClient({ host: 'localhost' })
		await expect(client.sendAsync({} as Message)).rejects.toThrow(
			'message is not a valid Message instance'
		)
	})

	it('client callbacks with error if no recipients found', async () => {
		const client = new SMTPClient({ host: 'localhost' })
		const msg = new Message({
			from: 'me@example.com',
			to: [],
			text: 'hello',
		})

		await expect(client.sendAsync(msg)).rejects.toThrow(
			'No recipients found in message'
		)
	})

	it('client accepts message with only alternative attachment', async () => {
		const client = new SMTPClient({ host: 'localhost' })
		const msg = {
			subject: 'subject',
			from: 'me@example.com',
			to: 'you@example.com',
			attachment: [{ data: '<b>hi</b>', alternative: true }],
			text: '',
		}

		try {
			await client.sendAsync(msg)
		} catch (err) {
			if (err instanceof Error) {
				expect(err.message).not.toBe('message is not a valid Message instance')
			}
		}
	})

	it('client accepts array attachments', () => {
		const msg = {
			from: 'zelda@gmail.com',
			to: 'gannon@gmail.com',
			subject: 'Attachments',
			attachment: [
				{ data: 'first attachment', name: 'first.txt', alternative: true },
				{ data: 'second attachment', name: 'second.txt', alternative: true },
			],
		}
		const client = new SMTPClient({ host: 'localhost' })
		client.send(msg, (cb) => {
			expect(cb).toBeDefined()
		})
	})

	it('client accepts single attachment', () => {
		const msg = {
			from: 'zelda@gmail.com',
			to: 'gannon@gmail.com',
			subject: 'Attachments',
			attachment: {
				data: 'first attachment',
				name: 'first.txt',
				alternative: true,
			},
		}
		const client = new SMTPClient({ host: 'localhost' })
		client.send(msg, (cb) => {
			expect(cb).toBeDefined()
		})
	})

	it('client callbacks with error if message fails validity check', async () => {
		const client = new SMTPClient({ host: 'localhost' })
		const msg = new Message({
			to: 'you@example.com',
			text: 'hello',
		})

		await expect(client.sendAsync(msg)).rejects.toThrow(
			'Message must have a `from` header'
		)
	})

	it('client handles stream error during sending', async () => {
		const client = new SMTPClient({ host: 'localhost' })
		const peers = scriptedRelay(client)

		const stream = new Readable({
			read() {
				this.emit('error', new Error('stream kaboom'))
			},
		})

		const msg = new Message({
			from: 'me@example.com',
			to: 'you@example.com',
			text: 'hi',
			attachment: { stream, name: 'fail.txt' },
		})

		const delivery = client.sendAsync(msg)
		const [relay] = peers
		relay.greet()
		relay.reply('250 sender')
		relay.reply('250 recipient')
		relay.reply('354 continue')
		await expect(delivery).rejects.toThrow('stream kaboom')
	})

	it('stops consuming a caller-owned attachment when the relay disconnects', async () => {
		const client = new SMTPClient({})
		const peers = scriptedRelay(client)
		const attachment = new Readable({
			read() {
				// Leave a read pending until the relay disconnects.
			},
		})
		const reportError = vi.fn()
		attachment.on('error', reportError)
		onTestFinished(() => {
			attachment.destroy()
		})
		const delivery = client.sendAsync({
			from: 'sender@example.test',
			to: 'recipient@example.test',
			subject: 'Interrupted attachment',
			text: 'body',
			attachment: { stream: attachment, name: 'paused.txt' },
		})
		const failed = expect(delivery).rejects.toMatchObject({
			code: SMTPErrorStates.CONNECTIONCLOSED,
		})
		const [relay] = peers
		relay.greet()
		relay.reply('250 sender')
		relay.reply('250 recipient')
		relay.reply('354 continue')
		await setImmediate()
		expect(attachment.readableFlowing).toBe(true)
		expect(attachment.listenerCount('data')).toBe(1)

		relay.disconnect()
		await failed
		expect(attachment.readableFlowing).toBe(false)
		expect(attachment.listenerCount('data')).toBe(0)
		expect(attachment.destroyed).toBe(false)
		// The caller can remove its temporary handler before the pending read fails.
		attachment.off('error', reportError)
		expect(() =>
			attachment.emit('error', new Error('late read error'))
		).not.toThrow()
	})

	it('does not start the next attachment when a body write closes the connection', async () => {
		const client = new SMTPClient({
			logger(entry) {
				if (typeof entry === 'string' && entry.includes('multipart/mixed')) {
					client.close()
				}
			},
		})
		const peers = scriptedRelay(client)
		const nextAttachment = new Readable({ read: vi.fn() })
		const subscribed = vi.fn()
		nextAttachment.on('newListener', (event) => {
			if (event === 'data') subscribed()
		})
		onTestFinished(() => {
			nextAttachment.destroy()
		})

		const delivery = client.sendAsync(
			new Message({
				from: 'sender@example.test',
				to: 'recipient@example.test',
				text: 'body',
				attachment: [
					// Flush the MIME buffer once before rendering the next attachment.
					{ data: 'A'.repeat(BUFFERSIZE), encoded: true, name: 'first.txt' },
					{ stream: nextAttachment, name: 'never-started.txt' },
				],
			})
		)
		const [relay] = peers
		relay.greet()
		relay.reply('250 sender')
		relay.reply('250 recipient')
		relay.reply('354 continue')
		await expect(delivery).rejects.toMatchObject({
			code: SMTPErrorStates.CONNECTIONCLOSED,
		})
		expect(subscribed).not.toHaveBeenCalled()
		expect(relay.write).toHaveBeenLastCalledWith('data\r\n')
	})

	it('client creates message stack with default callback', () => {
		const client = new SMTPClient({ host: 'localhost' })
		const msg = new Message({ from: 'me@example.com', to: 'you@example.com' })
		const stack = client.createMessageStack(msg)
		expect(typeof stack.callback).toBe('function')
		stack.callback(null, msg) // Execute it to ensure it does nothing safely
	})

	it('keeps a retry queued when the login failure callback sends again', () => {
		const client = new SMTPClient({ user: 'user', password: 'password' })
		const peers = scriptedRelay(client)
		const msg = new Message({ from: 'me', to: 'you', text: 'hi' })
		const retry = vi.fn()
		const first = vi.fn(() => client.send(msg, retry))
		client.send(msg, first)
		expect(peers).toHaveLength(1)
		for (let i = 0; i < 2; i++) {
			peers[i].greet('250 AUTH PLAIN')
			expect(peers[i].write).toHaveBeenLastCalledWith(
				expect.stringMatching(/^AUTH PLAIN /i)
			)
			expect(retry).not.toHaveBeenCalled()
			peers[i].reply('535 login failed')
		}
		const failed = expect.objectContaining({ code: SMTPErrorStates.AUTHFAILED })
		expect(first).toHaveBeenCalledExactlyOnceWith(failed, msg)
		expect(retry).toHaveBeenCalledExactlyOnceWith(failed, msg)
		expect(first).toHaveBeenCalledBefore(retry)
		expect(peers).toHaveLength(2)
	})

	it('sendAsync rejects if _canMakeMessage fails', async () => {
		const client = new SMTPClient({ host: 'localhost' })

		await expect(
			client.sendAsync({ from: 'me', text: 'hi' } as unknown as Message)
		).rejects.toThrow('message is not a valid Message instance')

		await expect(
			client.sendAsync({ from: 'me', to: 'you' } as unknown as Message)
		).rejects.toThrow('message is not a valid Message instance')
	})

	it.each(['from a callback', 'while idle'])(
		'does not send idle QUIT over another message sent %s',
		async (when) => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
			onTestFinished(() => {
				vi.useRealTimers()
			})
			const client = new SMTPClient({})
			const peers = scriptedRelay(client)
			const message = new Message({ from: 'me', to: 'you', text: 'hi' })
			const onSecond = vi.fn()
			client.send(message, () => {
				if (when === 'from a callback') client.send(message, onSecond)
			})
			const [relay] = peers
			relay.greet()
			await relay.acceptMessage()
			if (when === 'while idle') client.send(message, onSecond)
			vi.advanceTimersByTime(1000)
			expect(relay.write).not.toHaveBeenCalledWith('quit\r\n')
			await relay.acceptMessage()
			expect(onSecond).toHaveBeenCalledExactlyOnceWith(null, message)
			vi.advanceTimersByTime(999)
			expect(relay.write).not.toHaveBeenCalledWith('quit\r\n')
			vi.advanceTimersByTime(1)
			expect(relay.write).toHaveBeenLastCalledWith('quit\r\n')
		}
	)

	it.each(['relay reply', 'explicit close', 'relay disconnect'])(
		'resumes queued mail after idle QUIT ends with %s',
		async (shutdown) => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
			onTestFinished(() => {
				vi.useRealTimers()
			})
			const message = new Message({ from: 'me', to: 'you', text: 'hi' })
			const onQueued = vi.fn()
			const client = new SMTPClient({
				logger(entry) {
					if (
						shutdown === 'relay disconnect' &&
						entry === 'smtp connection destroyed!'
					)
						client.send(message, onQueued)
				},
			})
			const peers = scriptedRelay(client)
			const delivery = client.sendAsync(message)
			const [relay] = peers
			relay.greet()
			await relay.acceptMessage()
			await delivery
			vi.advanceTimersByTime(1000)
			expect(relay.write).toHaveBeenLastCalledWith('quit\r\n')
			if (shutdown !== 'relay disconnect') client.send(message, onQueued)
			if (shutdown === 'relay reply') relay.reply('221 bye')
			else if (shutdown === 'explicit close') client.close()
			else relay.disconnect()

			// Don't reconnect inside the old QUIT callback or the close logger.
			expect(peers).toHaveLength(1)
			expect(onQueued).not.toHaveBeenCalled()
			await Promise.resolve()
			expect(peers).toHaveLength(2)
			peers[1].greet()
			await peers[1].acceptMessage()
			expect(onQueued).toHaveBeenCalledExactlyOnceWith(null, message)
			client.close()
			expect(vi.getTimerCount()).toBe(0)
		}
	)
})
