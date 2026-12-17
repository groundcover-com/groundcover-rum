### Fixed
- **Browser and React Native — a batch over the intake's limit is split instead of lost.** A batch with more JSON than the intake accepts (20 MiB before compression) was refused whole, losing every event in it; it is now sent as several requests that each fit. An event over that limit on its own is dropped, so the others in its batch still arrive.
