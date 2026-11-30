import type { SMTPConnection } from './connection.js'

export interface SmtpSession {
	close(): void
}

// One logical login session, including the switch from plaintext to STARTTLS.
const sessions = new WeakMap<SMTPConnection, SmtpSession>()

export function startSession(connection: SMTPConnection) {
	const session: SmtpSession = {
		close() {
			if (sessions.get(connection) === session) connection.close(true)
		},
	}
	sessions.set(connection, session)
}

export function endSession(connection: SMTPConnection) {
	sessions.delete(connection)
}

export function getSession(connection: SMTPConnection) {
	return sessions.get(connection)
}
