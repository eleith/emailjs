import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { SMTPServer } from 'smtp-server'
import { expect, it, onTestFinished, vi } from 'vitest'
import { SMTPConnection, SMTPErrorStates } from './index.js'

it('lets manual STARTTLS own the wire when it interrupts a direct login', async () => {
	const relay = new SMTPServer({
		key: readFileSync(
			new URL('../test/fixtures/starttls/localhost-key.pem', import.meta.url)
		),
		cert: readFileSync(
			new URL('../test/fixtures/starttls/localhost-cert.pem', import.meta.url)
		),
		allowInsecureAuth: true,
		authMethods: ['PLAIN'],
	})
	const listener = relay.listen(0, '127.0.0.1')
	let plaintext = ''
	// Capture even pipelined bytes the relay's SMTP parser might discard on upgrade.
	listener.once('connection', (socket) => {
		socket.on('data', (chunk) => {
			plaintext += chunk.toString('latin1')
		})
	})
	await once(listener, 'listening')
	const login = vi.fn()
	const handshake = vi.fn()
	let upgrade: Promise<void> | undefined
	const conn = new SMTPConnection({
		domain: 'client.test',
		host: '127.0.0.1',
		port: (listener.address() as AddressInfo).port,
		user: 'user',
		password: 'secret',
		logger(entry) {
			if (typeof entry === 'string' && entry.startsWith('AUTH PLAIN ')) {
				upgrade = new Promise<void>((resolve) => {
					conn.starttls((err) => {
						handshake(err)
						resolve()
					})
				})
			}
		},
	})
	onTestFinished(async () => {
		conn.close(true)
		await new Promise<void>((resolve) => relay.close(resolve))
	})
	await new Promise<void>((resolve, reject) =>
		conn.connect((err) => (err ? reject(err) : resolve()))
	)
	await new Promise<void>((resolve) =>
		conn.login((err) => {
			login(err)
			resolve()
		})
	)
	await upgrade

	expect(login).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ code: SMTPErrorStates.AUTHFAILED })
	)
	// A certificate error, unlike a socket close, proves the handshake reached the peer.
	expect(handshake).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
	)
	expect(login).toHaveBeenCalledBefore(handshake)
	expect(plaintext.toUpperCase()).toBe('EHLO CLIENT.TEST\r\nSTARTTLS\r\n')
})
