# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](http://keepachangelog.com/en/1.0.0/)
and this project adheres to [Semantic Versioning](http://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [7.0.0] - 2026-12-29

### Breaking

- Require Node.js 22 or later.
- Parse address fields as complete lists with `@haraka/email-address`. Use
  `Name <mailbox@example.com>` for a display name and commas between list
  entries, including after a group. Each array element must be complete on its
  own. Standalone semicolon separators and recovery from malformed address lists
  are no longer supported. An invalid recipient list rejects the delivery before
  connecting rather than sending to a subset.
- Keep original address strings and array entries in `Message.header` instead
  of formatting them at construction. Comments no longer become display names.
- For managed SMTP delivery, use lowercase keys for delivery headers when
  editing `Message.header` directly. The constructor and send options still
  normalize casing.
- Check managed paths against RFC 5321. Managed SMTP does not negotiate
  `SMTPUTF8`, so non-ASCII envelope mailboxes are rejected without rewriting
  them. Reject raw non-ASCII MIME headers before connecting. Use the ASCII
  spelling of an internationalized domain.

### Fixed

- Preserve mailboxes with quoted local-parts or address literals in message
  headers and SMTP envelopes. Thanks to RXCommit for reporting the quoted
  local-part issue.
- Recognize complete bare mailboxes rather than guessing from substrings, quoted
  display names, or comments. Do not guess between multiple bare mailboxes in
  the same list entry.
- Validate raw address-field framing before normalization. Empty-looking fields
  with invalid control characters no longer disappear from the envelope check.
- Keep address groups in `From` and do not trim mailbox characters when
  rendering addresses. Render managed address headers from the same parsed
  snapshot used for SMTP, including headers edited after construction. Fold
  long address fields without splitting mailboxes or MIME encoded words.
  `return-path` must select exactly one usable mailbox; an invalid value falls
  back to `From` and is omitted from MIME.
- Require a valid MIME `Sender` when `From` contains multiple mailboxes,
  including group members, without changing SMTP envelope selection.
- Accept a streamed alternative as the only body when sending with an options
  object. Read the stream only after the SMTP server accepts `DATA`.

## [6.1.0] - 2026-12-18

### Security

- Reject invalid MIME field names and sanitize the text part's `Content-Type`.
  Thanks to Indra Setiawan for reporting the issue.
- Reject missing mailboxes and SMTP framing characters in managed envelopes
  before `MAIL FROM`.

### Changed

- Snapshot envelope and MIME metadata, including inline attachment data, before
  queueing delivery. Files and streams are still read only after DATA receives
  `354`.
- Removed internal `SMTPClient` delivery hooks. `SMTPClient.queue` is now
  inspection-only.

### Fixed

- Keep attachment transfer-encoding labels consistent with their body encoders.

## [6.0.1] - 2026-12-16

### Security

- Apply SMTP dot-stuffing to `SMTPClient` deliveries so message text cannot
  terminate DATA early. Low-level `SMTPConnection.message()` writes remain raw.
  Thanks to Tran Do Duy Quang for reporting the issue.

### Fixed

- Report final DATA greylist rejections without resending the terminator.
- Avoid adding an extra blank line when the message already ends in CRLF.
- Stop reading attachments when delivery is interrupted without destroying
  caller-owned streams. Use a fresh stream when retrying a delivery.
- Read file attachments to completion even when a read returns a partial chunk.

## [6.0.0] - 2026-11-30

### Added

- `SMTPClient.close()` closes the current connection. Later sends reconnect automatically.

### Breaking

- Removed `client.smtp`. Use `client.close()` for cleanup or create a separate `SMTPConnection` to issue SMTP commands directly.
- Failed setup now closes the connection before invoking the send callback. `SMTPClient` subclasses no longer have a `ready` flag.
- SMTP loggers receive entries without the connection bound as `this`.
- Removed the protected `_sendsmtp` and `_sendrcpt` hooks. Subclasses calling `super._senddata` must forward the supplied DATA transfer.

## [5.0.6] - 2026-11-30

### Security

- Verify the relay certificate and hostname before resuming SMTP over STARTTLS. Thanks to Dickson Wu for reporting the issue.
- Omit credential-bearing text from returned AUTH errors while preserving the error category.

### Fixed

- Queued mail can proceed after greeting or login failure, explicit close, or idle shutdown without replaying the failed message.
- Keep authentication retries and message data on the connection that started them. A replacement cannot receive credentials or body bytes from its predecessor.
- Complete login after an explicit EHLO. Only a `235` reply marks authentication successful, including for raw AUTH commands.
- Closing during a TCP dial no longer risks an unhandled connection-refused error. Explicit close completes pending callbacks once without replacing a reply already received.
- Terminate `noop()` with CRLF so the relay can reply.

### Changed

- `SMTPClient.queue` contains only waiting messages. `SMTPConnection.connect()` reports synchronous dial errors through its callback instead of throwing.
- For subclasses: managed AUTH and fallback HELO bypass command overrides; direct `command()` still calls `send()`. Managed DATA bypasses `_sendsmtp`; deferred `super._sendmessage` calls should forward the optional transfer argument.

## [5.0.5] - 2026-11-16

### Fixed

- Fold long Subject headers between encoded words to respect MIME line limits.
  Thanks to [@trackoor](https://github.com/trackoor) for reporting this in
  [#354](https://github.com/eleith/emailjs/issues/354).
- Preserve recipient groups in headers and use their member mailboxes for SMTP
  delivery, without treating empty groups as recipients. Thanks to
  [@trackoor](https://github.com/trackoor) for reporting this in
  [#354](https://github.com/eleith/emailjs/issues/354).
- Keep supplementary Unicode characters intact when splitting Base64 MIME words,
  while preserving otherwise-correct encoding output. Thanks to
  [@trackoor](https://github.com/trackoor) for reporting this in
  [#354](https://github.com/eleith/emailjs/issues/354).

## [5.0.4] - 2026-10-26

### Fixed

- Prevent addresses hidden in nested comments from becoming delivery recipients,
  and preserve semicolons inside quoted strings, comments, and angle addresses.
  Thanks to Vishal Suwalka for reporting the issue.

### Changed

- Update development dependencies and remove unused packages.
- Replace ESLint and Prettier with Oxlint and Oxfmt, preserving existing rules
  and formatting conventions.

## [5.0.0] - 2025-12-12

### Added

- Added `docker-compose.yml` to run mailpit for manual end-to-end testing.
- Added test emails in `scripts/` to be run agains mailpit.
- Increased test coverage

### Migrated

- Migrated project to latest TypeScript (v5.x) with strict typing.
- Migrated all tests from AVA to Vitest.
- Refactored project structure to `src/` for source code and co-located tests.

### Changed

- Updated core dependencies to their latest versions.
- Updated `tsconfig.json` and adopted `tsc` for builds.
- Updated ESLint and Prettier configurations.

### Removed

- AVA testing framework and its associated configurations.
- Rollup build system and its configurations.
- Removed JSDoc comments.
- Legacy source files and build artifacts (`email.js`, `email.ts`, `smtp/` directory).
- Dropped legacy dual support (CommonJS/ESM) in favor of the latest Node.js standards.

## [4.0.2] - 2023-05-12

### Fixed

- redact passwords in error messages [#339](https://github.com/eleith/emailjs/issues/339)

## [4.0.0] - 2022-04-20

### Added

- support `isolatedModules` and `preserveValueImports` compilation scenarios [#305](https://github.com/eleith/emailjs/pull/305)

### Fixed

- support `typescript@3.8.3` [#307](https://github.com/eleith/emailjs/issues/307)
  - the types change in `v3.8.0` for `Client#send` & `Client#sendAsync` unintentionally raised the minimum `typescript` requirement. fixing this involved weakening the types for those functions, which may require modifying your code. this change will be reverted for `v4.0.0`.

## [3.8.0] - 2022-03-17

### Added

- support `typescript@4.6`
- type allow `Client#send` & `Client#sendAsync` to accept message headers instead of a `Message`
  - no behavior change: this was previously allowed, but the types didn't acknowledge it

## [3.7.0] - 2021-11-19

### Added

- support `typescript@4.5`

## [3.6.0] - 2021-09-03

### Added

- support `tsc` compilation without `--esModuleInterop` or `--allowSyntheticDefaultImports` [#296](https://github.com/eleith/emailjs/pull/296)
- `Message#readAsync` API [#297](https://github.com/eleith/emailjs/pull/297)
- `Message#checkValidity` API [#298](https://github.com/eleith/emailjs/pull/298)

### Deprecated

- `Message#valid` API [#298](https://github.com/eleith/emailjs/pull/298)

## [3.5.0] - 2021-06-28

### Added

- support `tsc --noPropertyAccessFromIndexSignature` [#290](https://github.com/eleith/emailjs/pull/290)

### Fixed

- use `engines` field in `package.json` to signal node version support

## [3.4.0] - 2020-12-01

### Added

- `SMTPClient#sendAsync` API [#267](https://github.com/eleith/emailjs/issues/267)
- `isRFC2822Date` API

### Changed

- use `WeakSet` instead of `WeakMap` for greylist tracking

### Fixed

- use camelCase style for internal function names
- use correct types in jsdoc comments

## [3.3.0] - 2020-08-08

### Added

- greylist support [#202](https://github.com/eleith/emailjs/issues/202)

### Fixed

- check socket is writable before sending [#205](https://github.com/eleith/emailjs/issues/205)

## [3.2.1] - 2020-06-27

### Fixed

- use correct type for `MessageAttachment.stream` [#261](https://github.com/eleith/emailjs/issues/261)
- add missing types in mime functions [#262](https://github.com/eleith/emailjs/pull/262)

## [3.2.0] - 2020-06-19

### Added

- `addressparser` API (forked from dropped dependency) [#259](https://github.com/eleith/emailjs/issues/259)
- `mimeEncode`/`mimeWordEncode` APIs (forked from dropped dependency) [#247](https://github.com/eleith/emailjs/issues/247)

### Changed

- drop dependency on `addressparser` [#259](https://github.com/eleith/emailjs/issues/259)
- drop dependency on `emailjs-mime-codec` [#247](https://github.com/eleith/emailjs/issues/247)

### Fixed

- make `MessageAttachment` interface usable [#254](https://github.com/eleith/emailjs/issues/254)
- mend regression in address type validation [#252](https://github.com/eleith/emailjs/pull/252)

## [3.1.0] - 2020-06-19 [YANKED]

## [3.0.0] - 2020-05-28

### Added

- convert source to strict typescript, listed under the `types` field in `package.json`
- support "dual-package" ESM + CJS via [conditional exports](https://nodejs.org/docs/latest-v14.x/api/esm.html#esm_conditional_exports) & `rollup`-generated bundles
- `SMTPClient#creatMessageStack` API [#229](https://github.com/eleith/emailjs/issues/229)
- `SMTPError` API

### Changed

- simplify public API [#249](https://github.com/eleith/emailjs/issues/249)
- rename `Client` -> `SMTPClient` [#249](https://github.com/eleith/emailjs/issues/249)
- rename `SMTPResponse` -> `SMTPResponseMonitor` [#249](https://github.com/eleith/emailjs/issues/249)

### Removed

- `Message#attach_alternative` API
- `makeSMTPError` API

### Fixed

- filter duplicate message recipients [#242](https://github.com/eleith/emailjs/issues/242)
- error when passing `password` without `user` [#199](https://github.com/eleith/emailjs/issues/199)
- trim `host` before connecting [#136](https://github.com/eleith/emailjs/issues/136)

## [2.2.0] - 2018-07-06

### Added

- expose rfc2822 date module
- annotate code with typescript-compatible jsdoc tags

### Changed

- drop dependency on `moment`
- drop dependency on `starttls`

### Fixed

- ensure timeout is set to default value [#225](https://github.com/eleith/emailjs/issues/225)

## [2.1.0] - 2018-06-09

### Added

- expose error module

### Changed

- handle errors with `fs.closeSync` instead of `fs.close`
- refactor to ES2015+ constructs
- lint & format with eslint + prettier
- drop optional dependency on `bufferjs`

### Fixed

- remove `new Buffer` calls

## [2.0.1] - 2018-02-11

### Added

- a new changelog
