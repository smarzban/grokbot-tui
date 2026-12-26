# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-26

### Added

- The lobby marks bots that are waiting on you or have unread messages
- Chat shows question, approval, secret and connector cards, reactions and reply quotes
- `/answer <number>` answers a question card and `/react <emoji>` reacts to the latest reply
- The lobby shows each bot's title

### Changed

- The Grok Bot app's saved login is now the first way to connect, on macOS and Linux
- Chat checks for new messages faster while a bot is working and less often when idle

### Fixed

- Sending no longer fails with "A Sand box session is not permitted on this endpoint". Thanks @Philipp0205 for the report (#12).
- The TUI connects with current Grok Bot apps again
- Your gateway token is no longer sent to image links outside the gateway

## [0.2.0] - 2026-08-27

### Added

- Warm lobby boot from on-disk roster cache (`~/.cache/grok-tui/`)
- Separate roster poll loop (slower) from lightweight transcript polls
- Deferred image hydration after transcript-only polls
- README screenshots (lobby and chat)
- `CHANGELOG.md` and a tag-triggered npm release workflow

### Changed

- "Is answering" follows transcript pending state only, not roster `isRunning`
- Poll merge aligns transcript tails by content overlap to preserve mid-history
- Poll updates use functional `setTurns` so hydration is not clobbered
- Channel speaker colors; dropped "you" labels in channels
- Lobby groups labeled as channels with spaced sections

### Fixed

- 100-turn poll no longer truncates longer loaded history
- Image path merge is id-only (no positional mismatch)
- Host paths in `image.path` trigger hydrate
- Roster cache writes no longer delete cache-directory symlinks
- Symlink roster files unlinked safely before cache write
- Wait-timeout integer parsing and canonical missing-auth hints

## [0.1.0] - 2026-08-26

Initial public release.
