# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](http://keepachangelog.com/en/1.0.0/)
and this project adheres to [Semantic Versioning](http://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- `SMTPClient.queue` now contains only waiting messages, including during connection setup.
- `SMTPConnection.connect()` reports synchronous dial errors through its callback instead of throwing.
- Group the steps for each SMTP authentication mechanism together internally.
  Mechanism preference, wire commands, and login callbacks are unchanged.

### Security

- Keep the failure category, but omit command, reply, and transport error text
  from failed AUTH exchanges so returned errors do not expose credentials.
- Verify the SMTP relay's certificate and hostname before resuming SMTP over
  STARTTLS. Thanks to Dickson Wu for reporting the issue.

### Fixed

- Closing during a TCP dial no longer risks an unhandled connection-refused error.
- Closing an SMTP connection now completes pending callbacks so queued mail can proceed.
- Keep a message stream’s DATA bytes, terminator, and abort on its original
  SMTP socket. A replacement connection cannot receive or be closed by the old
  stream. Client subclasses that defer `super._sendmessage` should forward its
  optional transfer argument to retain the original socket. Managed DATA handles
  its own completion rather than dispatching its replies through `_sendsmtp`.
- Resume queued delivery on a fresh connection when a relay rejects both EHLO
  and fallback HELO but leaves the socket open. The failed send is not retried.
- Complete login after an explicit EHLO without sending another greeting. Refuse
  AUTH during a mail transaction or TLS upgrade, or after successful AUTH on
  the same connection. Only a `235` reply establishes authentication;
  `authorized()` recognizes successful raw AUTH as well as managed login.
- Keep automatic HELO fallback on the connection that rejected EHLO. Like
  managed AUTH, fallback no longer dispatches through public method overrides;
  direct `helo()` and `command()` calls are unchanged.
- Terminate the public `noop()` command with CRLF so the relay can reply.
- Let queued mail reconnect when the relay offers no supported AUTH method.
- Bind AUTH writes and retries to the original SMTP connection. A login
  interrupted before AUTH is sent lets the intervening command finish before
  the client opens a fresh session for queued mail.
  Internally generated AUTH lines no longer dispatch through public `command()`
  or `send()` overrides; direct public `command()` still calls `send()`.
- Report `CONNECTIONCLOSED` if the session is replaced before its EHLO reply
  is processed. If login already determined that AUTH was unsupported, preserve
  `AUTHNOTSUPPORTED` and leave the replacement connection open.
- Preserve queued mail when a connection or login failure callback retries a send.
- Consume SMTP replies before notifying listeners to prevent duplicate delivery
  when a listener processes more data synchronously.
- Keep mail queued while an idle SMTP connection closes, then resume delivery
  on a fresh connection.
- Do not start idle shutdown while a message is still sending.
- Reset SMTP connection state before calling the close logger so it can safely
  start a new connection.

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
