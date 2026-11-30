import {
	describe,
	it,
	expect,
	beforeAll,
	afterAll,
	onTestFinished,
	vi,
} from 'vitest'
import { Socket, type AddressInfo } from 'net'
import { SMTPServer } from 'smtp-server'
import type { SMTPServerSession } from 'smtp-server'
import { SMTPClient, Message, SMTPErrorStates } from './index.js'
import { DEFAULT_TIMEOUT, SMTPState } from './connection.js'

const port = 5560

interface ExtendedSession extends SMTPServerSession {
	greylistChecked?: boolean
}

// Server instance
const server = new SMTPServer({
	secure: false,
	onAuth(auth, _session, callback) {
		if (auth.username === 'pooh' && auth.password === 'honey') {
			callback(null, { user: 'pooh' })
		} else {
			return callback(new Error('invalid user / pass'))
		}
	},
	onRcptTo(address, session, callback) {
		const extSession = session as ExtendedSession
		// Greylisting simulation
		if (address.address.endsWith('greylist') && !extSession.greylistChecked) {
			const err = new Error('greylist')
			// oxlint-disable-next-line typescript/no-explicit-any
			;(err as any).responseCode = 450
			extSession.greylistChecked = true // Mark as checked so next retry succeeds
			return callback(err)
		}
		callback()
	},
})

// Client instance
const client = new SMTPClient({
	port,
	user: 'pooh',
	password: 'honey',
	host: '127.0.0.1',
	tls: {
		rejectUnauthorized: false,
	},
})

describe('Client Integration', () => {
	beforeAll(async () => {
		return new Promise<void>((resolve) => {
			server.listen(port, '127.0.0.1', () => {
				// Prevent unhandled error events on the client socket
				client.smtp['sock']?.on('error', () => {})
				resolve()
			})
		})
	})

	afterAll(async () => {
		return new Promise<void>((resolve) => {
			client.smtp.close()
			server.close(() => resolve())
		})
	})

	it('client invokes callback exactly once for invalid connection', async () => {
		const msg = {
			from: 'foo@bar.baz',
			to: 'foo@bar.baz',
			subject: 'hello world',
			text: 'hello world',
		}

		await new Promise<void>((resolve, reject) => {
			let counter = 0
			// Connect to a closed port/invalid host
			const invalidClient = new SMTPClient({
				host: '127.0.0.1',
				port: 12345,
				timeout: 100,
			})
			const incrementCounter = () => {
				if (counter > 0) {
					reject(new Error('Callback called multiple times'))
				} else {
					counter++
				}
			}
			invalidClient.send(new Message(msg), (err) => {
				if (err == null) {
					reject(new Error('Expected error for invalid connection'))
				} else {
					incrementCounter()
				}
			})

			// Wait a bit to ensure no double callback
			setTimeout(() => {
				if (counter === 1) resolve()
				else reject(new Error('Callback not called'))
			}, 500)
		})
	})

	async function startRelayWithDelayedAuth(
		unsupportedSessions: number,
		logger?: (entry: unknown) => void
	) {
		let connections = 0
		const recipients: string[] = []
		const relay = new SMTPServer({
			disabledCommands: ['STARTTLS'],
			allowInsecureAuth: true,
			onConnect(_session, done) {
				connections++
				relay.options.authMethods =
					connections <= unsupportedSessions ? [] : ['PLAIN']
				done()
			},
			onAuth(auth, _session, done) {
				done(null, { user: auth.username })
			},
			onRcptTo(address, _session, done) {
				recipients.push(address.address)
				done()
			},
		})
		const port = await new Promise<number>((resolve) => {
			const listener = relay.listen(0, '127.0.0.1', () =>
				resolve((listener.address() as AddressInfo).port)
			)
		})
		const sender = new SMTPClient({
			host: '127.0.0.1',
			port,
			user: 'sender',
			password: 'test',
			logger,
		})
		onTestFinished(async () => {
			sender.smtp.close(true)
			await new Promise<void>((resolve) => relay.close(resolve))
		})
		return { sender, recipients, relay }
	}

	it('opens and authenticates a fresh connection on the first send after client.close()', async () => {
		const { sender, recipients, relay } = await startRelayWithDelayedAuth(0)
		const connect = vi.spyOn(relay, 'onConnect')
		const auth = vi.spyOn(relay, 'onAuth')
		const mail = {
			from: 'from@example.test',
			subject: 'reuse client',
			text: 'body',
		}

		await sender.sendAsync({ ...mail, to: 'first@example.test' })
		sender.close()
		await sender.sendAsync({ ...mail, to: 'next@example.test' })

		expect(connect).toHaveBeenCalledTimes(2)
		expect(auth).toHaveBeenCalledTimes(2)
		expect(recipients).toEqual(['first@example.test', 'next@example.test'])
	})

	it.each(['onConnect', 'onMailFrom'] as const)(
		'explicit close during %s fails only the active delivery',
		async (hook) => {
			const { sender, recipients, relay } = await startRelayWithDelayedAuth(0)
			// Close before the relay sends the banner / acknowledges MAIL FROM.
			vi.spyOn(relay, hook).mockImplementationOnce(() => sender.close())
			const headers = { from: 'from@example.test', text: 'queued mail' }
			const first = new Message({ ...headers, to: 'first@example.test' })
			const next = new Message({ ...headers, to: 'next@example.test' })
			const onFirst = vi.fn()
			sender.send(first, onFirst)
			const nextDelivery = sender.sendAsync(next)

			await vi.waitFor(() => expect(onFirst).toHaveBeenCalled())
			await expect(nextDelivery).resolves.toBe(next)
			expect(onFirst).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ code: SMTPErrorStates.CONNECTIONCLOSED }),
				first
			)
			expect(recipients).toEqual(['next@example.test'])
		}
	)

	it('preserves the next setup error after a same-turn close', async () => {
		const { sender, recipients } = await startRelayWithDelayedAuth(2)
		const headers = {
			from: 'from@example.test',
			subject: 'queued mail',
			text: 'body',
		}
		const first = new Message({ ...headers, to: 'first@example.test' })
		const onFirst = vi.fn()
		sender.send(first, onFirst)
		sender.smtp.close(true)
		const next = sender.sendAsync({ ...headers, to: 'next@example.test' })

		await expect(next).rejects.toMatchObject({
			code: SMTPErrorStates.AUTHNOTSUPPORTED,
		})
		expect(onFirst).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ code: SMTPErrorStates.CONNECTIONCLOSED }),
			first
		)
		expect(recipients).toEqual([])
	})

	it('delivers already queued mail on a fresh connection after unsupported AUTH', async () => {
		const { sender, recipients } = await startRelayWithDelayedAuth(1)
		const onFirst = vi.fn()
		const headers = { from: 'from@example.test', text: 'queued mail' }
		const first = new Message({ ...headers, to: 'first@example.test' })
		const next = new Message({ ...headers, to: 'next@example.test' })
		const waiting = () => sender.queue.map(({ message }) => message)
		const login = sender.smtp.login.bind(sender.smtp)
		let waitingAtLogin: Message[] = []
		vi.spyOn(sender.smtp, 'login').mockImplementationOnce((done) => {
			waitingAtLogin = waiting()
			login(done)
		})

		sender.send(first, (err, msg) => onFirst(err, msg, sender.smtp.state()))
		const nextDelivery = sender.sendAsync(next)
		expect(waiting()).toEqual([next])
		await expect(nextDelivery).resolves.toBe(next)

		expect(waitingAtLogin).toEqual([next])
		expect(onFirst).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ code: SMTPErrorStates.AUTHNOTSUPPORTED }),
			first,
			SMTPState.NOTCONNECTED
		)
		expect(recipients).toEqual(['next@example.test'])
	})

	it('reports a synchronous dial failure and delivers the next message', async () => {
		const { sender, recipients } = await startRelayWithDelayedAuth(0)
		const headers = { from: 'from@example.test', text: 'dial test' }
		const first = new Message({ ...headers, to: 'first@example.test' })
		const next = new Message({ ...headers, to: 'next@example.test' })
		const onFirst = vi.fn()
		const dial = vi
			.spyOn(Socket.prototype, 'connect')
			.mockImplementationOnce(() => {
				throw new Error('dial failed')
			})
		try {
			sender.send(first, onFirst)
		} finally {
			dial.mockRestore()
		}

		await expect(sender.sendAsync(next)).resolves.toBe(next)
		expect(onFirst).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				message: expect.stringContaining('dial failed'),
			}),
			first
		)
		expect(recipients).toEqual(['next@example.test'])
	})

	it('delivers mail enqueued by the close logger before close is emitted', async () => {
		const next = {
			from: 'from@example.test',
			to: 'next@example.test',
			subject: 'next',
			text: 'next',
		}
		const onSecond = vi.fn()
		let enqueued = false
		const { sender, recipients } = await startRelayWithDelayedAuth(
			2,
			(entry) => {
				if (entry === 'smtp connection destroyed!' && !enqueued) {
					enqueued = true
					sender.send(next, onSecond)
				}
			}
		)
		await expect(sender.sendAsync(next)).rejects.toMatchObject({
			code: SMTPErrorStates.AUTHNOTSUPPORTED,
		})
		await sender.sendAsync({ ...next, to: 'third@example.test' })
		expect(onSecond).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ code: SMTPErrorStates.AUTHNOTSUPPORTED }),
			expect.any(Message)
		)
		expect(recipients).toEqual(['third@example.test'])
	})

	it('does not close the replacement when the first login reports unsupported AUTH', async () => {
		let replacementReady: Promise<void> | undefined
		const { sender } = await startRelayWithDelayedAuth(1)
		const login = sender.smtp.login.bind(sender.smtp)
		// Replace the connection after login has the unsupported-AUTH result,
		// but before the client receives it and decides which session to close.
		vi.spyOn(sender.smtp, 'login').mockImplementationOnce((done) =>
			login((err) => {
				sender.smtp.close(true)
				replacementReady = new Promise<void>((resolve, reject) =>
					sender.smtp.connect((err) => (err ? reject(err) : resolve()))
				)
				done(err)
			})
		)
		await expect(
			sender.sendAsync({
				from: 'from@example.test',
				to: 'first@example.test',
				subject: 'first',
				text: 'first',
			})
		).rejects.toMatchObject({ code: SMTPErrorStates.AUTHNOTSUPPORTED })
		expect(replacementReady).toBeDefined()
		await replacementReady
		expect(sender.smtp.state()).toBe(SMTPState.CONNECTED)
	})

	it('client has a default connection timeout', () => {
		const connectionOptions = {
			user: 'username',
			password: 'password',
			host: '127.0.0.1',
			port: 1234,
			timeout: undefined as number | null | undefined,
		}
		expect(new SMTPClient(connectionOptions).smtp.timeout).toBe(DEFAULT_TIMEOUT)

		connectionOptions.timeout = null
		expect(new SMTPClient(connectionOptions).smtp.timeout).toBe(DEFAULT_TIMEOUT)

		connectionOptions.timeout = undefined
		expect(new SMTPClient(connectionOptions).smtp.timeout).toBe(DEFAULT_TIMEOUT)
	})

	it('client deduplicates recipients', () => {
		const msg = {
			from: 'zelda@gmail.com',
			to: 'gannon@gmail.com',
			cc: 'gannon@gmail.com',
			bcc: 'gannon@gmail.com',
		}
		const stack = client.createMessageStack(new Message(msg))
		expect(stack.to.length).toBe(1)
		expect(stack.to[0].address).toBe('gannon@gmail.com')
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
		const stack = client.createMessageStack(msg)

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
		// accessing private header for test
		msg.header.from = [msg.header.from as string]

		const { isValid } = msg.checkValidity()
		expect(isValid).toBe(true)
	})

	it('client allows message with only `cc` recipient header', async () => {
		const msg = {
			subject: 'this is a test TEXT message from emailjs',
			from: 'piglet@gmail.com',
			cc: 'pooh@gmail.com',
			text: "It is hard to be brave when you're only a Very Small Animal.",
		}

		const message = await client.sendAsync(new Message(msg))
		// We verify the message was accepted. Parsing verification is done in message.integration.test.ts
		expect(message).toBeDefined()
	})

	it('client allows message with only `bcc` recipient header', async () => {
		const msg = {
			subject: 'this is a test TEXT message from emailjs',
			from: 'piglet@gmail.com',
			bcc: 'pooh@gmail.com',
			text: "It is hard to be brave when you're only a Very Small Animal.",
		}

		const message = await client.sendAsync(new Message(msg))
		expect(message).toBeDefined()
	})

	it('client supports greylisting', async () => {
		const msg = {
			subject: 'greylist test',
			from: 'piglet@gmail.com',
			to: 'test@greylist', // Trigger greylist logic in mock server
			text: 'Testing greylisting',
		}

		// We use a fresh client for this to ensure no prior connection state
		const greylistClient = new SMTPClient({
			port,
			user: 'pooh',
			password: 'honey',
			host: '127.0.0.1',
			tls: { rejectUnauthorized: false },
		})

		// The mock server is configured to return 450 once, then accept.
		// SMTPClient handles this by retrying.
		// Note: The original test logic for greylisting was complex with mocking internal onRcptTo.
		// Here we simulated it via server config above.

		// However, since we share the server, we need to be careful.
		// The server logic above uses `session.greylistChecked`.

		// This might fail if the retry logic isn't triggered or server state isn't reset.
		// Let's rely on SMTPClient's built-in retry.

		await expect(
			greylistClient.sendAsync(new Message(msg))
		).resolves.toBeDefined()
		greylistClient.smtp.close()
	})
})
