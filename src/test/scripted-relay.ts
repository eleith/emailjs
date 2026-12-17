import { Socket } from 'node:net'
import { setImmediate } from 'node:timers/promises'
import { expect, onTestFinished, vi } from 'vitest'
import type { SMTPClient } from '../client.js'

// Script just the peer: the client still opens, greets and closes its own connection.
export function scriptedRelay(client: SMTPClient) {
	function peer(socket: Socket) {
		let onTerminator: (() => void) | undefined
		const write = vi.spyOn(socket, 'write').mockImplementation((data) => {
			if (data === '.\r\n') onTerminator?.()
			return true
		})
		const reply = (line: string) => socket.emit('data', `${line}\r\n`)
		function acceptEnvelope() {
			expect(write.mock.lastCall?.[0]).toMatch(/^mail FROM:/)
			reply('250 sender')
			expect(write.mock.lastCall?.[0]).toMatch(/^RCPT TO:/)
			reply('250 recipient')
			expect(write).toHaveBeenLastCalledWith('data\r\n')
		}
		async function acceptData() {
			expect(write).toHaveBeenLastCalledWith('data\r\n')
			const terminated = new Promise<void>((resolve) => {
				onTerminator = resolve
			})
			reply('354 continue')
			await terminated
			onTerminator = undefined
			reply('250 accepted')
		}
		return {
			write,
			reply,
			acceptEnvelope,
			acceptData,
			disconnect: () => socket.emit('end'),
			greet(features = '250 hello') {
				reply('220 ready')
				reply(features)
			},
			async acceptMessage() {
				const start = write.mock.calls.length - 1
				acceptEnvelope()
				await acceptData()
				// Acceptance may immediately start the next transaction.
				const writes = write.mock.calls.slice(start).map(([data]) => data)
				return writes.slice(0, writes.indexOf('.\r\n') + 1)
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
	onTestFinished(async () => {
		try {
			let opened: number
			do {
				opened = peers.length
				client.close()
				// A close can settle the active send and start another queued send.
				await setImmediate()
			} while (peers.length > opened)
		} finally {
			dial.mockRestore()
		}
	})
	return peers
}
