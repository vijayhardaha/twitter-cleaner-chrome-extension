# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.3] - 2026-12-18

### Fixed

- Support X's new article markup by detecting authors via profile links and handle spans.
- Update like and repost detection to use `data-engagement-action` and `aria-pressed` states.
- Support new tweet timestamp links and dialog confirmation buttons for deletion flows.
- Add detailed `[TwitterCleaner]` console diagnostics for DOM detection and action failures.

### Changed

- Redirect unrepost action to the user's `/reposts` tab before starting.

## [1.1.2] - 2026-08-21

### Changed

- Narrow popup body width from 380px to 320px for a more compact UI.

## [1.1.1] - 2026-08-21

### Changed

- Redesign popup UI with Sora font, rounded corners, and colorful gradient buttons.
- Replace Tailwind CSS CDN with custom CSS for smaller bundle and better control.
- Restructure header with app icon, title, author credit, and social media icon links.
- Remove footer section; move author info into the header.
- Add inline SVG icons for section headings.
- Fix stats section layout by using `display: flex` instead of `block` to preserve gap.

### Fixed

- Resolve all 27 ESLint errors across the codebase.
- Add `chrome` global to ESLint config for Chrome extension files.
- Remove unused `copyFileSync` import, `statsInterval` variable, and catch parameter.

### Chore

- Bump dev dependencies to latest versions (ESLint 10, Prettier 3.9, TypeScript 6).
- Replace `eslint-plugin-import` with `eslint-plugin-import-x`.

## [1.1.0] - 2026-05-21

### Added

- Add `startUnfollow` handling in `src/content.js` with observer-based confirmation support for unfollow popups.

### Changed

- Unfollow flow is now manual-assist: user clicks unfollow/following buttons; extension only confirms popup.
- Update `README.md` with explicit unfollow usage steps and non-auto-unfollow behavior.

### Version

- Bump extension/app version to `1.1.0` in `src/manifest.json` and `package.json`.

## [1.0.2] - 2026-05-21

### Docs

- Add comprehensive project documentation in `AGENTS.md` covering overview, commands, architecture, and gotchas.

### Refactor

- Extract delay constants and DOM utilities in `src/content.js`.

## [1.0.1] - 2026-05-19

### Changed

- Bumped version to 1.0.1 in `manifest.json` and `package.json`.

### Docs

- Updated `README.md` with a redesigned UI, clarified usage instructions, and improved button styling.

### CI

- Updated release workflow to use `softprops/action-gh-release@v3`.
- Enabled automatic release notes generation.
- Removed the separate artifact upload step (zip is now generated directly for release).

## [1.0.0] - 2024-05-18

### Added

- Initial release of Twitter Cleaner Chrome extension.
- Features: Delete tweets, delete replies, unlike all likes, remove reposts, live stats, stop button.
- Support for one‑click cleanup with progress display.
