### Added
- **Browser — optional slim build.** Import `@groundcover/browser/slim` to load the session recorder on the first `startReplayRecording()` call. Replay misses interactions while the recorder loads.

### Changed
- **Browser — smaller startup bundle.** The SDK uses rrweb’s recorder-only package. The default import still starts recording synchronously when you call `startReplayRecording()`.
- **Browser — less main-thread work at startup.** The SDK initializes compression for event batches and starts its Web Worker only when needed. The default build still loads replay compression at startup.
- **Browser — faster clicks and key presses on large pages.** Describing the element no longer lists every match on the page.
