import { createServer, type AddressInfo } from 'node:net'
import { once } from 'node:events'
import { expect, it, onTestFinished, vi } from 'vitest'
import { SMTPClient } from './client.js'
import { SMTPErrorStates } from './error.js'

async function openRelay(
	scenario: 'rejectGreetings' | 'disconnectDuringAuthBackoff',
	credentials = true,
	logger?: (entry: unknown) => void
) {
	const sessions: string[][] = []
	const bodies: string[] = []
	const relay = createServer((socket) => {
		const commands: string[] = []
		const firstSession = sessions.length === 0
		const reject = firstSession && scenario === 'rejectGreetings'
		sessions.push(commands)
		socket.write('220 local\r\n')
		let pending = '',
			body: string | undefined
		socket.on('data', (chunk) => {
			const lines = (pending + chunk.toString()).split('\r\n')
			pending = lines.pop()!
			for (const line of lines) {
				if (body !== undefined) {
					if (line !== '.') {
						body += line + '\n'
						continue
					}
					bodies.push(body)
					body = undefined
					socket.write('250 accepted\r\n')
					continue
				}
				const verb = line.split(' ')[0].toUpperCase()
				commands.push(verb)
				switch (verb) {
					case 'EHLO':
						socket.write(
							reject ? '502 EHLO denied\r\n' : '250-local\r\n250 AUTH PLAIN\r\n'
						)
						break
					case 'HELO':
						socket.write(reject ? '550 HELO denied\r\n' : '250 ok\r\n')
						break
					case 'AUTH':
						if (firstSession && scenario === 'disconnectDuringAuthBackoff')
							socket.end('451 greylist; try again\r\n')
						else socket.write('235 ok\r\n')
						break
					case 'DATA':
						body = ''
						socket.write('354 go ahead\r\n')
						break
					case 'QUIT':
						socket.end('221 bye\r\n')
						break
					default:
						socket.write('250 ok\r\n')
				}
			}
		})
	})
	relay.listen(0, '127.0.0.1')
	await once(relay, 'listening')
	const client = new SMTPClient({
		host: '127.0.0.1',
		port: (relay.address() as AddressInfo).port,
		...(credentials && { user: 'user', password: 'secret' }),
		logger,
	})
	onTestFinished(async () => {
		client.close()
		await new Promise<void>((resolve) => relay.close(() => resolve()))
	})
	return { client, sessions, bodies }
}

const first = {
	from: 'a@example.test',
	to: 'b@example.test',
	subject: 'first',
	text: 'first body',
}

it('delivers mail enqueued by the close logger when the relay disconnects during AUTH backoff', async () => {
	const events: string[] = []
	let enqueue: (() => void) | undefined
	const { client, sessions, bodies } = await openRelay(
		'disconnectDuringAuthBackoff',
		true,
		(entry) => {
			if (typeof entry === 'string' && entry.startsWith('connecting:'))
				events.push('connect')
			if (entry === 'smtp connection destroyed!' && enqueue) {
				events.push('send from close')
				enqueue()
				enqueue = undefined
			}
		}
	)
	const failed = vi.fn(() => {
		events.push('first callback')
	})
	await new Promise<void>((resolve, reject) => {
		enqueue = () => {
			client.send({ ...first, text: 'second body' }, (err) =>
				err ? reject(err) : resolve()
			)
		}
		client.send(first, failed)
	})
	expect(events).toEqual([
		'connect',
		'send from close',
		'first callback',
		'connect',
	])
	expect(failed).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ code: SMTPErrorStates.AUTHFAILED }),
		expect.objectContaining({ text: first.text })
	)
	expect(sessions).toEqual([
		['EHLO', 'AUTH'],
		['EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA'],
	])
	expect(bodies).toEqual([expect.stringContaining('second body')])
})

it.each([true, false])(
	'continues queued delivery after rejected greetings (credentials: %s)',
	async (credentials) => {
		const closed = vi.fn()
		const { client, sessions, bodies } = await openRelay(
			'rejectGreetings',
			credentials,
			(entry) => {
				if (entry === 'smtp connection destroyed!') closed()
			}
		)
		const failed = vi.fn()
		const callbackDelivery = new Promise<void>((resolve, reject) => {
			client.send(first, (err, message) => {
				failed(err, message)
				client.send({ ...first, text: 'callback body' }, (err) =>
					err ? reject(err) : resolve()
				)
			})
		})
		await Promise.all([
			client.sendAsync({ ...first, text: 'already queued body' }),
			callbackDelivery,
		])

		expect(closed).toHaveBeenCalledBefore(failed)
		expect(failed).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				code: SMTPErrorStates.BADRESPONSE,
				smtp: expect.stringContaining('550 HELO denied'),
			}),
			expect.objectContaining({ text: first.text })
		)
		expect(sessions).toEqual([
			['EHLO', 'HELO'],
			[
				'EHLO',
				...(credentials ? ['AUTH'] : []),
				'MAIL',
				'RCPT',
				'DATA',
				'MAIL',
				'RCPT',
				'DATA',
			],
		])
		expect(bodies).toEqual([
			expect.stringContaining('already queued body'),
			expect.stringContaining('callback body'),
		])
	}
)
