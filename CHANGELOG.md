# Changelog

## clients-v3 (December 2026)

### Added
- OpenAI-compatible API (`/v1`) with per-user API keys.
- LLM provider fallback chain, manageable from Admin → AI providers.
- Safety-gated model recommendations, with on-device validation.
- Desktop: measured device profile and pre-load memory and disk checks.

### Changed
- Node.js 22+ is now required.
- Desktop 2.3.0. llama.cpp pinned to b11972.
- Android source is 3.2.1 (`versionCode` 15); the version name is lower than the earlier 7.0, but the build number is higher. The released APK is 2.4.0, the newest release-signed build.
- llama.cpp binaries are no longer stored in git (see BINARIES.md).

### Security
- No default admin password: set `ADMIN_PASSWORD` or read the generated one from the first-run log.
- Self-registration is off by default.
- `AUTH_SECRET` signs sessions; Docker generates one if unset.
