import { Socket } from 'node:net'
import { setImmediate } from 'node:timers/promises'
import { expect, it, onTestFinished, vi } from 'vitest'
import { SMTPConnection, SMTPState } from './connection.js'
import { SMTPErrorStates } from './error.js'

// Use real SMTP dispatch. Only the socket writes and relay
// replies are scripted, so every assertion has a precise place in wire order.
class TestConnection extends SMTPConnection {
	// Subclasses may redeclare this field as well as assign it.
	protected override sock: Socket | null = null

	override command(
		...[cmd, done, codes]: Parameters<SMTPConnection['command']>
	) {
		super.command(cmd, (...args) => done(...args), codes)
	}

	override send(line: string, done: Parameters<SMTPConnection['send']>[1]) {
		super.send(line, (...args) => done(...args))
	}

	attach(socket: Socket) {
		this.sock = socket
		this._state = SMTPState.CONNECTED
	}
}

function createScriptedPeer(socket = new Socket()) {
	const write = vi.spyOn(socket, 'write').mockReturnValue(true)
	onTestFinished(() => {
		socket.destroy()
	})
	const reply = (code: string, message: string) =>
		socket.emit('response', null, {
			code,
			message,
			data: `${code} ${message}`,
		})
	return { socket, write, reply }
}

// Stub only the dial so connect() installs its real monitor and close handling.
function dialScriptedPeer(conn: SMTPConnection, done = vi.fn()) {
	const dial = vi.spyOn(Socket.prototype, 'connect').mockReturnThis()
	try {
		conn.connect(done)
		return createScriptedPeer(dial.mock.contexts[0] as Socket)
	} finally {
		dial.mockRestore()
	}
}

function connectScriptedPeer(conn: SMTPConnection) {
	const peer = dialScriptedPeer(conn)
	peer.reply('220', 'ready')
	return peer
}

const closed = expect.objectContaining({
	code: SMTPErrorStates.CONNECTIONCLOSED,
})

it('does not dial after a connecting logger closes the attempt', () => {
	const dial = vi.spyOn(Socket.prototype, 'connect').mockReturnThis()
	onTestFinished(() => {
		dial.mockRestore()
	})
	const conn = new SMTPConnection({
		logger(entry) {
			if (String(entry).startsWith('connecting:')) conn.close(true)
		},
	})
	const done = vi.fn()
	conn.connect(done)
	expect(done).toHaveBeenCalledExactlyOnceWith(closed)
	expect(dial).not.toHaveBeenCalled()
})

it('settles all pending commands on explicit close, but not response observers', async () => {
	const conn = new SMTPConnection()
	const peer = connectScriptedPeer(conn)
	const [first, second, observer, onClose] = [
		vi.fn(),
		vi.fn(),
		vi.fn(),
		vi.fn(),
	]
	conn.command('noop', first)
	peer.socket.once('response', observer)
	conn.command('rset', second)
	expect(peer.write.mock.calls).toEqual([['noop\r\n'], ['rset\r\n']])
	conn.once('close', onClose)
	conn.close()
	peer.socket.emit('data', '250 stale\r\n')
	await setImmediate()
	for (const done of [first, second]) {
		expect(done).toHaveBeenCalledExactlyOnceWith(closed)
		expect(onClose).toHaveBeenCalledBefore(done)
	}
	expect(observer).not.toHaveBeenCalled()
})

it('reports a TLS authorization failure once instead of the subsequent close', async () => {
	const conn = new SMTPConnection({ ssl: { rejectUnauthorized: true } })
	const done = vi.fn()
	const peer = dialScriptedPeer(conn, done)
	peer.socket.emit('secureConnect')
	await setImmediate()
	expect(done).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ code: SMTPErrorStates.CONNECTIONAUTH })
	)
	expect(conn.state()).toBe(SMTPState.NOTCONNECTED)
})

it('reports the rejected banner without quitting the replacement opened by its logger', async () => {
	let replacement!: ReturnType<typeof connectScriptedPeer>
	const conn = new SMTPConnection({
		logger(entry) {
			if (entry === 'response (data): 421 unavailable') {
				conn.close(true)
				replacement = connectScriptedPeer(conn)
			}
		},
	})
	const done = vi.fn()
	dialScriptedPeer(conn, done).reply('421', 'unavailable')
	await setImmediate()
	expect(done).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			code: SMTPErrorStates.BADRESPONSE,
			smtp: '421 unavailable',
		})
	)
	expect(replacement.write).not.toHaveBeenCalled()
	expect(conn.state()).toBe(SMTPState.CONNECTED)
})

it('does not start a managed envelope before the banner', () => {
	const conn = new SMTPConnection()
	const peer = dialScriptedPeer(conn)
	const done = vi.fn()
	conn.sendEnvelope('a@example.test', ['b@example.test'], done)
	expect(done).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ code: SMTPErrorStates.NOCONNECTION })
	)
	expect(peer.write).not.toHaveBeenCalled()
	conn.close(true)
})

it.each([
	['missing', undefined],
	['not a string', 123],
	['empty', ''],
	['with CR', 'a\r@example.test'],
	['with LF', 'a\n@example.test'],
	['with NUL', 'a\0@example.test'],
])(
	'rejects an envelope sender that is %s before writing MAIL',
	async (_label, from) => {
		const conn = new SMTPConnection()
		const peer = connectScriptedPeer(conn)
		const done = vi.fn()
		conn.sendEnvelope(from as string | undefined, ['b@example.test'], done)
		expect(done).not.toHaveBeenCalled()
		await Promise.resolve()
		expect(done).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				code: SMTPErrorStates.ERROR,
				message: 'Invalid SMTP envelope sender',
			})
		)
		expect(peer.write).not.toHaveBeenCalled()
		expect(conn.state()).toBe(SMTPState.CONNECTED)
	}
)

it('keeps the original RCPT paths after writing MAIL', () => {
	const conn = new SMTPConnection()
	const peer = connectScriptedPeer(conn)
	const done = vi.fn()
	const recipients = ['b@example.test', 'Postmaster']
	conn.sendEnvelope('a@example.test', recipients, done)
	recipients[0] = 'changed@example.test'
	peer.reply('250', 'sender ok')
	recipients.pop()
	peer.reply('250', 'first recipient ok')
	expect(peer.write.mock.calls).toEqual([
		['mail FROM:<a@example.test>\r\n'],
		['RCPT TO:<b@example.test>\r\n'],
		['RCPT TO:<Postmaster>\r\n'],
	])
	expect(done).not.toHaveBeenCalled()
	peer.reply('251', 'second recipient forwarded')
	expect(done).toHaveBeenCalledExactlyOnceWith(null)
})

it.each(['250', '550'])(
	'does not continue or reset an envelope on the successor opened by the %s MAIL reply logger',
	async (code) => {
		let successor!: ReturnType<typeof connectScriptedPeer>
		const conn = new SMTPConnection({
			logger(entry) {
				if (
					entry &&
					typeof entry === 'object' &&
					'code' in entry &&
					entry.code === code
				) {
					conn.close(true)
					successor = connectScriptedPeer(conn)
				}
			},
		})
		const original = connectScriptedPeer(conn)
		const done = vi.fn()
		conn.sendEnvelope('a@example.test', ['b@example.test'], done)
		expect(original.write).toHaveBeenCalledExactlyOnceWith(
			'mail FROM:<a@example.test>\r\n'
		)
		original.reply(code, 'sender status')
		await setImmediate()
		expect(successor.write).not.toHaveBeenCalled()
		expect(conn.state()).toBe(SMTPState.CONNECTED)
		expect(done).toHaveBeenCalledExactlyOnceWith(
			code === '250'
				? closed
				: expect.objectContaining({
						code: SMTPErrorStates.BADRESPONSE,
						smtp: '550 sender status',
					})
		)
	}
)

it('keeps the RCPT rejection when closing during its cleanup RSET', async () => {
	const conn = new SMTPConnection()
	const original = connectScriptedPeer(conn)
	const done = vi.fn()
	conn.sendEnvelope(
		'a@example.test',
		['b@example.test', 'c@example.test'],
		done
	)
	original.reply('250', 'sender ok')
	original.reply('251', 'recipient forwarded')
	expect(original.write).toHaveBeenLastCalledWith(
		'RCPT TO:<c@example.test>\r\n'
	)
	original.reply('550', 'recipient denied')
	expect(original.write).toHaveBeenLastCalledWith('rset\r\n')
	expect(done).not.toHaveBeenCalled()
	conn.close(true)
	const successor = connectScriptedPeer(conn)
	await setImmediate()
	expect(done).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			code: SMTPErrorStates.BADRESPONSE,
			smtp: '550 recipient denied',
		})
	)
	expect(successor.write).not.toHaveBeenCalled()
})

it('retains the peer end error for a pending command', async () => {
	const conn = new SMTPConnection()
	const peer = connectScriptedPeer(conn)
	const done = vi.fn()
	conn.command('noop', done)
	peer.socket.emit('end')
	await setImmediate()
	expect(done).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ code: SMTPErrorStates.CONNECTIONENDED })
	)
})

it('waits for QUIT before dialing again and calls the reconnect callback once', async () => {
	const conn = new SMTPConnection()
	const original = connectScriptedPeer(conn)
	const dial = vi.spyOn(Socket.prototype, 'connect').mockReturnThis()
	onTestFinished(() => {
		dial.mockRestore()
	})
	const done = vi.fn()
	conn.connect(done)
	expect(original.write).toHaveBeenCalledExactlyOnceWith('quit\r\n')
	expect(dial).not.toHaveBeenCalled()
	original.reply('221', 'bye')
	expect(dial).toHaveBeenCalledTimes(1)
	createScriptedPeer(dial.mock.contexts[0] as Socket).reply('220', 'ready')
	await setImmediate()
	expect(done).toHaveBeenCalledExactlyOnceWith(null, '220 ready')
})

it('does not let the old QUIT callback close a successor opened on close', async () => {
	const conn = new SMTPConnection()
	const original = connectScriptedPeer(conn)
	let successor!: ReturnType<typeof connectScriptedPeer>
	conn.once('close', () => {
		successor = connectScriptedPeer(conn)
	})
	const quit = vi.fn()
	conn.quit(quit)
	expect(original.write).toHaveBeenCalledExactlyOnceWith('quit\r\n')
	conn.close(true)
	await setImmediate()
	expect(quit).toHaveBeenCalledTimes(1)
	expect(quit.mock.calls[0][0]).toEqual(closed)
	const done = vi.fn()
	conn.command('noop', done)
	expect(successor.write).toHaveBeenCalledExactlyOnceWith('noop\r\n')
	successor.reply('250', 'ok')
	expect(done).toHaveBeenCalledExactlyOnceWith(null, '250 ok', 'ok')
})

it('allows JavaScript callers to omit the callback to public send()', () => {
	const peer = createScriptedPeer()
	const conn = new TestConnection()
	conn.attach(peer.socket)
	// Exercise the base implementation, not the fixture's callback-wrapping override.
	// @ts-expect-error The TypeScript API requires a callback; JavaScript callers can omit it.
	SMTPConnection.prototype.send.call(conn, 'NOOP\r\n')
	expect(peer.write.mock.calls).toEqual([['NOOP\r\n']])
	expect(() => peer.reply('250', 'OK')).not.toThrow()
})

function startLoginAwaitingEhloReply(
	logger: (entry: unknown) => void,
	method: 'LOGIN' | 'PLAIN' | 'CRAM-MD5' = 'LOGIN'
) {
	const original = createScriptedPeer()
	const conn = new TestConnection({
		logger,
		domain: 'client.test',
		user: 'sender',
		password: 'secret',
		authentication: [method],
	})
	conn.attach(original.socket)
	const loginDone = vi.fn()
	conn.login(loginDone)
	expect(original.write.mock.calls).toEqual([['ehlo client.test\r\n']])
	original.write.mockClear()
	return { original, conn, loginDone }
}

it.each([
	{
		method: 'CRAM-MD5',
		steps: [
			// Preserve the existing two spaces after AUTH on the wire.
			['250', 'AUTH CRAM-MD5', 'AUTH  CRAM-MD5\r\n'],
			// Fixed challenge <1234@relay.test> and response for sender / secret.
			[
				'334',
				'PDEyMzRAcmVsYXkudGVzdD4=',
				'c2VuZGVyIGQ2MzRkMmExZDk0NGE1YWM0NTdhMGYyNjIzMjA0NGU4\r\n',
			],
		],
	},
	{
		method: 'LOGIN',
		steps: [
			['250', 'AUTH LOGIN', 'AUTH LOGIN\r\n'],
			['334', 'VXNlcm5hbWU6', 'c2VuZGVy\r\n'],
			['334', 'UGFzc3dvcmQ6', 'c2VjcmV0\r\n'],
		],
	},
] as const)(
	'preserves the $method challenge transcript and final reply',
	({ method, steps }) => {
		const { original, conn, loginDone } = startLoginAwaitingEhloReply(
			() => {},
			method
		)
		for (const [code, message, line] of steps) {
			original.reply(code, message)
			expect(original.write.mock.calls).toEqual([[line]])
			original.write.mockClear()
			expect(loginDone).not.toHaveBeenCalled()
			expect(conn.authorized()).toBe(false)
		}
		original.reply('235', 'authenticated')
		expect(original.write).not.toHaveBeenCalled()
		expect(loginDone).toHaveBeenCalledExactlyOnceWith(
			null,
			'235 authenticated',
			'authenticated'
		)
		expect(conn.authorized()).toBe(true)
	}
)

it.each(['MAIL', 'NOOP'] as const)(
	'lets nested %s own its reply instead of writing the first AUTH',
	(verb) => {
		vi.useFakeTimers()
		onTestFinished(() => {
			vi.useRealTimers()
		})
		const nestedDone = vi.fn()
		const { original, conn, loginDone } = startLoginAwaitingEhloReply(
			(entry) => {
				if (entry !== 'AUTH LOGIN\r\n') return
				if (verb === 'MAIL') conn.mail(nestedDone, '<sender@example.test>')
				else conn.command('NOOP', nestedDone)
			}
		)
		const send = vi.spyOn(conn, 'send') // Forward to the public implementation.
		const observer = vi.fn()
		original.socket.on('response', observer)
		original.reply('250', 'AUTH LOGIN')

		const line =
			verb === 'MAIL' ? 'mail FROM:<sender@example.test>\r\n' : 'NOOP\r\n'
		expect(send).toHaveBeenCalledWith(line, expect.any(Function))
		expect(original.write.mock.calls).toEqual([[line]])
		expect(loginDone).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
		expect(nestedDone).not.toHaveBeenCalled()
		expect(original.socket.listenerCount('response')).toBe(2) // observer + nested command
		observer.mockClear()
		if (verb === 'MAIL') {
			original.reply('550', 'sender refused')
			expect(nestedDone).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					message: expect.stringContaining('sender refused'),
				})
			)
		} else {
			original.reply('250', 'OK')
			expect(nestedDone).toHaveBeenCalledExactlyOnceWith(null, '250 OK', 'OK')
		}
		vi.runAllTimers()
		expect(observer).toHaveBeenCalledTimes(1)
		expect(conn.state()).toBe(SMTPState.CONNECTED)
		expect(conn.authorized()).toBe(false)
		expect(original.socket.writableEnded).toBe(false)
		expect(original.write.mock.calls).toEqual([[line]])
		expect(loginDone).toHaveBeenCalledTimes(1)
	}
)

it('does not start AUTH over a NOOP issued while logging the EHLO reply', () => {
	const done = vi.fn()
	const { original, conn, loginDone } = startLoginAwaitingEhloReply((entry) => {
		if (
			typeof entry === 'object' &&
			entry &&
			'message' in entry &&
			entry.message === 'AUTH LOGIN'
		)
			conn.command('NOOP', done)
	})
	original.reply('250', 'AUTH LOGIN')
	expect(original.write.mock.calls).toEqual([['NOOP\r\n']])
	expect(loginDone).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
	original.reply('250', 'OK')
	expect(done).toHaveBeenCalledExactlyOnceWith(null, '250 OK', 'OK')
})

it('does not start AUTH after a DATA write from the logger', () => {
	const { original, conn, loginDone } = startLoginAwaitingEhloReply((entry) => {
		if (entry === 'AUTH LOGIN\r\n') conn.message('marker')
	})
	original.reply('250', 'AUTH LOGIN')
	expect(original.write.mock.calls).toEqual([['marker']])
	expect(loginDone).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
})

it('keeps a final DATA acknowledgment when the reply logger closes the socket', () => {
	const original = createScriptedPeer()
	const conn = new TestConnection({
		logger: (entry) => {
			if (typeof entry === 'object') conn.close(true)
		},
	})
	conn.attach(original.socket)
	const done = vi.fn()
	conn.data_end(done)
	original.reply('250', 'queued')
	expect(done).toHaveBeenCalledExactlyOnceWith(null, '250 queued', 'queued')
})

it.each(['250', '550'])(
	'reports CONNECTIONCLOSED if the session is replaced before its %s EHLO reply is processed',
	(code) => {
		const replacement = createScriptedPeer()
		const { original, conn, loginDone } = startLoginAwaitingEhloReply(
			(entry) => {
				if (typeof entry === 'object') {
					conn.close(true)
					conn.attach(replacement.socket)
				}
			}
		)
		original.reply(
			code,
			code === '250' ? 'relay without AUTH' : 'EHLO rejected'
		)
		expect(loginDone).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ code: SMTPErrorStates.CONNECTIONCLOSED })
		)
		expect(replacement.write).not.toHaveBeenCalled()
		expect(conn.state()).toBe(SMTPState.CONNECTED)
	}
)

it('reports a socket retired by the send logger without leaving a reply listener', () => {
	const original = createScriptedPeer()
	const conn = new TestConnection({ logger: () => conn.close(true) })
	conn.attach(original.socket)
	const done = vi.fn()
	conn.send('NOOP\r\n', done)
	expect(original.write).not.toHaveBeenCalled()
	expect(original.socket.listenerCount('response')).toBe(0)
	expect(done).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
})

it.each(['NOOP', 'envelope'])(
	'fails a greylisted %s instead of retrying it on a replacement socket',
	(operation) => {
		vi.useFakeTimers()
		onTestFinished(() => {
			vi.useRealTimers()
		})
		const conn = new TestConnection()
		const original = createScriptedPeer()
		conn.attach(original.socket)
		const done = vi.fn()
		if (operation === 'NOOP') conn.command('noop', done)
		else conn.sendEnvelope('a@example.test', ['b@example.test'], done)
		original.reply('451', 'greylisted')
		expect(done).not.toHaveBeenCalled()
		conn.close(true)
		const replacement = createScriptedPeer()
		conn.attach(replacement.socket)
		vi.runAllTimers()
		expect(done).toHaveBeenCalledExactlyOnceWith(closed)
		expect(replacement.write).not.toHaveBeenCalled()
	}
)

it('never writes an AUTH retry to a replacement socket', () => {
	vi.useFakeTimers()
	onTestFinished(() => {
		vi.useRealTimers()
	})
	const replacement = createScriptedPeer()
	const { original, conn, loginDone } = startLoginAwaitingEhloReply(
		() => {},
		'PLAIN'
	)
	original.reply('250', 'AUTH PLAIN')
	expect(original.write.mock.calls).toEqual([
		[expect.stringMatching(/^AUTH PLAIN /)],
	])
	original.reply('451', 'greylist; try again')
	expect(loginDone).not.toHaveBeenCalled()
	conn.close(true)
	conn.attach(replacement.socket)
	const replacementLogin = vi.fn()
	conn.login(replacementLogin)
	replacement.reply('250', 'AUTH PLAIN')
	replacement.reply('235', 'authenticated')
	expect(replacementLogin).toHaveBeenCalledTimes(1)
	expect(conn.authorized()).toBe(true)
	replacement.write.mockClear()
	vi.runAllTimers()
	expect(conn.authorized()).toBe(true)
	expect(replacement.write).not.toHaveBeenCalled()
	expect(loginDone).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
	expect(conn.state()).toBe(SMTPState.CONNECTED)
})

it('does not write a continuation if listener registration replaces the socket', () => {
	const replacement = createScriptedPeer()
	const { original, conn, loginDone } = startLoginAwaitingEhloReply(() => {})
	original.reply('250', 'AUTH LOGIN')
	original.socket.once('newListener', () => {
		// Direct field assignment does not go through close() or another send().
		conn.attach(replacement.socket)
	})
	original.reply('334', 'Username')
	expect(original.socket.listenerCount('response')).toBe(0)
	expect(original.write.mock.calls).toEqual([['AUTH LOGIN\r\n']])
	expect(replacement.write).not.toHaveBeenCalled()
	expect(loginDone).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
})

it.each(['334', '235'])(
	'does not apply an AUTH %s reply to a replacement socket',
	(code) => {
		const replacement = createScriptedPeer()
		const { original, conn, loginDone } = startLoginAwaitingEhloReply(
			(entry) => {
				if (
					typeof entry === 'object' &&
					entry !== null &&
					'code' in entry &&
					entry.code === code
				) {
					conn.close(true)
					conn.attach(replacement.socket)
				}
			},
			code === '334' ? 'LOGIN' : 'PLAIN'
		)
		original.reply('250', code === '334' ? 'AUTH LOGIN' : 'AUTH PLAIN')
		expect(original.write).toHaveBeenCalledTimes(1)
		original.reply(code, code === '334' ? 'VXNlcm5hbWU6' : 'authenticated')
		expect(replacement.write).not.toHaveBeenCalled()
		expect(loginDone).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
		expect(conn.authorized()).toBe(false)
		expect(conn.state()).toBe(SMTPState.CONNECTED)
		expect(replacement.socket.writableEnded).toBe(false)
	}
)
