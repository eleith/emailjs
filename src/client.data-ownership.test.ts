import { Socket } from 'node:net'
import { Stream } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { SMTPClient } from './client.js'
import { SMTPErrorStates } from './error.js'
import { Message, streamPreparedMessage } from './message.js'

vi.mock('./message.js', async (importOriginal) => {
	const module = await importOriginal<typeof import('./message.js')>()
	return {
		...module,
		streamPreparedMessage: vi.fn(module.streamPreparedMessage),
	}
})

const ehlo = 'ehlo client.test\r\n'
const mail = [ehlo, 'mail FROM:<original@example.test>\r\n']
const envelope = [...mail, 'RCPT TO:<recipient@example.test>\r\n']
const data = [...envelope, 'data\r\n']
const dot = '\r\n.\r\n'
const submitted = [...data, 'original body', dot]

function peer(socket: Socket) {
	const write = vi.spyOn(socket, 'write').mockReturnValue(true)
	return {
		lines: () => write.mock.calls.map(([line]) => line),
		reply: (line: string) => socket.emit('data', `${line}\r\n`),
	}
}

function delivery(name: string) {
	const message = new Message({
		from: `${name}@example.test`,
		to: 'recipient@example.test',
		text: 'body',
	})
	const stream: Stream = Object.assign(new Stream(), { cancel() {} })
	return { message, stream, done: vi.fn() }
}

// Only the TCP dial/write and MIME producers are controlled. The client must
// open B itself, by settling A and polling its already queued second message.
function startMail(closeOn?: string) {
	const peers: ReturnType<typeof peer>[] = []
	const dial = vi
		.spyOn(Socket.prototype, 'connect')
		.mockImplementation(function (this: Socket) {
			peers.push(peer(this))
			return this
		})
	const client = new SMTPClient({
		domain: 'client.test',
		logger(entry) {
			if (
				closeOn &&
				(entry === closeOn ||
					(typeof entry === 'object' &&
						entry &&
						'message' in entry &&
						entry.message === closeOn))
			) {
				closeOn = undefined
				client.close()
			}
		},
	})
	const first = delivery('original')
	const next = delivery('next')
	const render = vi.mocked(streamPreparedMessage)
	render.mockImplementation((mime) => {
		const delivery = mime.headers.includes('From: original@example.test\r\n')
			? first
			: next
		return delivery.stream as ReturnType<Message['stream']>
	})
	onTestFinished(() => {
		client.close()
		dial.mockRestore()
		render.mockReset()
	})
	client.send(first.message, first.done)
	client.send(next.message, next.done)
	expect(peers).toHaveLength(1)
	const [a] = peers
	a.reply('220 original')
	a.reply('250 greeting')
	expect(a.lines()).toEqual(mail)

	function acceptNext(
		b: ReturnType<typeof peer>,
		wire: string[],
		whileNextPending?: () => void
	) {
		expect(first.done).toHaveBeenCalledTimes(1)
		const nextMail = [...wire, 'mail FROM:<next@example.test>\r\n']
		expect(b.lines()).toEqual(nextMail)
		whileNextPending?.()
		expect(b.lines()).toEqual(nextMail)
		b.reply('250 next sender')
		b.reply('250 next recipient')
		b.reply('354 next body')
		next.stream.emit('data', 'next body')
		next.stream.emit('end')
		expect(next.done).not.toHaveBeenCalled()
		b.reply('250 next accepted')
		expect(next.done).toHaveBeenCalledExactlyOnceWith(null, next.message)
		expect(b.lines()).toEqual([
			...nextMail,
			'RCPT TO:<recipient@example.test>\r\n',
			'data\r\n',
			'next body',
			dot,
		])
	}
	async function finishNext(
		originalWire: string[],
		whileNextPending?: () => void
	) {
		// Close settles the original command in a microtask, then B may connect.
		await Promise.resolve()
		expect(peers).toHaveLength(2)
		const b = peers[1]
		expect(b.lines()).toEqual([])
		b.reply('220 replacement')
		b.reply('250 greeting')
		acceptNext(b, [ehlo], whileNextPending)
		expect(a.lines()).toEqual(originalWire)
	}
	return { client, a, ...first, acceptNext, finishNext }
}

function startDelivery(closeOn?: string) {
	const d = startMail(closeOn)
	d.a.reply('250 sender')
	d.a.reply('250 recipient')
	expect(d.a.lines()).toEqual(data)
	d.a.reply('354 continue')
	return d
}

function submit(closeOn?: string) {
	const d = startDelivery(closeOn)
	d.stream.emit('data', 'original body')
	d.stream.emit('end')
	expect(d.a.lines()).toEqual(submitted)
	expect(d.done).not.toHaveBeenCalled()
	return d
}

it.each([
	['250 sender', { code: SMTPErrorStates.CONNECTIONCLOSED }],
	[
		'550 sender',
		{
			code: SMTPErrorStates.BADRESPONSE,
			smtp: expect.stringContaining('550 sender'),
		},
	],
] as const)(
	'does not send RCPT or RSET after close in the MAIL reply logger (%s)',
	async (reply, error) => {
		const d = startMail('sender')
		d.a.reply(reply)
		await d.finishNext(mail)
		expect(d.done).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining(error),
			d.message
		)
	}
)

it('ignores a late MAIL reply on A while B is waiting for its sender reply', async () => {
	const d = startMail()
	d.client.close()
	await d.finishNext(mail, () => d.a.reply('250 late sender'))
	expect(d.done).toHaveBeenCalledExactlyOnceWith(expect.any(Error), d.message)
})

it('does not start DATA after the last recipient reply logger closes the socket', async () => {
	const d = startMail('recipient')
	d.a.reply('250 sender')
	d.a.reply('251 recipient')
	await d.finishNext(envelope)
	expect(d.done).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ code: SMTPErrorStates.CONNECTIONCLOSED }),
		d.message
	)
})

it('does not issue DATA after its command logger closes the socket before the write', async () => {
	const d = startMail('data\r\n')
	d.a.reply('250 sender')
	d.a.reply('250 recipient')
	await d.finishNext(envelope)
	expect(d.done).toHaveBeenCalledExactlyOnceWith(expect.any(Error), d.message)
})

it.each(['after 354', 'in the 354 logger'] as const)(
	'does not transfer a stale chunk or terminator after close %s',
	async (when) => {
		const d = startDelivery(when === 'after 354' ? undefined : 'continue')
		if (when === 'after 354') d.client.close()
		// The producer can race close notification, then emit again while B is active.
		d.stream.emit('data', 'chunk immediately after close')
		await d.finishNext(data, () => {
			d.stream.emit('data', 'old body')
			d.stream.emit('end')
		})
		expect(d.done).toHaveBeenCalledExactlyOnceWith(expect.any(Error), d.message)
	}
)

it('dot-stuffs DATA across chunks and writes the final terminator separately', () => {
	const d = startDelivery()
	const chunks = [
		'.',
		'first\r',
		'',
		'\n',
		'\n',
		'.',
		'\r\n..next',
		'\nmid',
		'.line\r',
		'.',
	]
	for (const chunk of chunks) d.stream.emit('data', chunk)
	const bodyWrites = d.a.lines().slice(data.length)
	expect(bodyWrites.join('')).toBe(
		'..first\r\n\r\n..\r\n...next\r\nmid.line\r\n..'
	)
	d.stream.emit('end')
	expect(d.a.lines()).toEqual([...data, ...bodyWrites, dot])
	expect(d.done).not.toHaveBeenCalled()
	d.a.reply('250 accepted')
	expect(d.done).toHaveBeenCalledExactlyOnceWith(null, d.message)
})

it.each([
	{ scenario: 'a complete last line', chunk: 'body\r\n', body: ['body\r\n'] },
	{ scenario: 'a normalized last line', chunk: 'body\r', body: ['body\r\n'] },
	{ scenario: 'an empty body', chunk: '', body: [] },
])('does not add a blank line after $scenario', ({ chunk, body }) => {
	const d = startDelivery()
	d.stream.emit('data', chunk)
	d.stream.emit('end')
	expect(d.a.lines()).toEqual([...data, ...body, '.\r\n'])
	d.a.reply('250 accepted')
	expect(d.done).toHaveBeenCalledExactlyOnceWith(null, d.message)
})

it('preserves Buffer bytes and shares line state with string chunks', () => {
	const d = startDelivery()
	const chunks = [
		'first\r',
		Buffer.from([0x0a, 0x2e, 0xe2]), // LF, dot, and the first byte of €
		Buffer.from([0x82, 0xac, 0xff, 0x0d]), // remaining bytes, a raw byte, and CR
		'\n.last',
	]
	for (const chunk of chunks) d.stream.emit('data', chunk)
	const bodyWrites = d.a.lines().slice(data.length)
	const bytes = Buffer.concat(
		bodyWrites.map((chunk) =>
			typeof chunk === 'string' ? Buffer.from(chunk) : chunk
		)
	)
	expect(bytes).toEqual(
		Buffer.concat([
			Buffer.from('first\r\n..'),
			Buffer.from([0xe2, 0x82, 0xac, 0xff]),
			Buffer.from('\r\n..last'),
		])
	)
	d.stream.emit('end')
	expect(d.a.lines()).toEqual([...data, ...bodyWrites, dot])
	d.a.reply('250 accepted')
	expect(d.done).toHaveBeenCalledExactlyOnceWith(null, d.message)
})

it('aborts an active delivery on an unsupported DATA chunk without throwing', async () => {
	const d = startDelivery()
	d.stream.emit('data', 'partial body')
	expect(() => d.stream.emit('data', {})).not.toThrow()
	await d.finishNext([...data, 'partial body'], () => d.stream.emit('end'))
	expect(d.done).toHaveBeenCalledExactlyOnceWith(
		expect.any(TypeError),
		d.message
	)
})

it('does not write the terminator after close between the last chunk and end', async () => {
	const d = startDelivery()
	d.stream.emit('data', 'last chunk')
	d.client.close()
	d.stream.emit('end')
	await d.finishNext([...data, 'last chunk'])
	expect(d.done).toHaveBeenCalledExactlyOnceWith(expect.any(Error), d.message)
})

it('reports the original stream failure without closing the next connection', async () => {
	const d = startDelivery()
	d.client.close()
	const error = new Error('source failed')
	d.stream.emit('error', error)
	await d.finishNext(data, () =>
		d.stream.emit('error', new Error('late error'))
	)
	expect(d.done).toHaveBeenCalledExactlyOnceWith(error, d.message)
	expect(d.done.mock.calls[0][0]).toBe(error)
})

it('fails once without replay when the socket closes after the dot but before acceptance', async () => {
	const d = submit()
	d.client.close()
	await d.finishNext(submitted, () => {
		d.stream.emit('error', new Error('late stream error'))
		d.a.reply('250 late')
	})
	expect(d.done).toHaveBeenCalledExactlyOnceWith(expect.any(Error), d.message)
})

it('preserves acceptance when the final 250 logger closes the session', async () => {
	const d = submit('accepted')
	d.a.reply('250 accepted')
	await d.finishNext(submitted)
	expect(d.done).toHaveBeenCalledExactlyOnceWith(null, d.message)
})

it.each([
	{ code: 450, body: 'body', terminator: dot },
	{ code: 451, body: 'body\r\n', terminator: '.\r\n' },
])(
	'reports a final $code greylist rejection without resending the terminator',
	({ code, body, terminator }) => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		onTestFinished(() => {
			vi.useRealTimers()
		})
		const d = startDelivery()
		d.stream.emit('data', body)
		d.stream.emit('end')
		const rejection = `${code} greylisted after DATA`
		d.a.reply(rejection)
		const reset = [...data, body, terminator, 'rset\r\n']
		expect(d.a.lines()).toEqual(reset)
		d.a.reply('250 reset')
		expect(d.done).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				code: SMTPErrorStates.BADRESPONSE,
				smtp: expect.stringContaining(rejection),
			}),
			d.message
		)
		// If a retry was also scheduled, it must not interrupt the next envelope.
		d.acceptNext(d.a, reset, () => vi.advanceTimersByTime(1000))
	}
)

it.each(['attached', 'closed', 'closed during RSET'] as const)(
	'preserves final 550 and resets only an attached original session (%s)',
	async (session) => {
		const d = submit(session === 'closed' ? 'rejected' : undefined)
		d.a.reply('550 rejected')
		if (session === 'closed') {
			await d.finishNext(submitted)
		} else {
			const reset = [...submitted, 'rset\r\n']
			expect(d.a.lines()).toEqual(reset)
			expect(d.done).not.toHaveBeenCalled()
			if (session === 'closed during RSET') {
				d.client.close()
				await d.finishNext(reset, () => d.a.reply('250 late reset'))
			} else {
				d.a.reply('250 reset')
				d.acceptNext(d.a, reset)
			}
		}
		expect(d.done).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				code: SMTPErrorStates.BADRESPONSE,
				smtp: expect.stringContaining('550 rejected'),
			}),
			d.message
		)
	}
)
