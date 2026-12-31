# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

## [0.1.9] - 2026-12-31

### Fixed

- A vehicle that left while the TTC was not answering is no longer announced when it answers again.

## [0.1.8] - 2026-12-31

### Fixed

- Stop list of the TTC timetable that starts on January 3, 2027: 49 stops added. The numbers already in
  the list all stay, your devices do not change.
- 104 stops are no longer in that timetable. "Find a stop" and the suggestions near your home do not
  propose them any more. A device on one of them reads "Stop no longer served" instead of "No upcoming
  departure" once the TTC real time does not know the stop.
- 12 of them have a new number on the same side of the street (3765, 5197, 7898, 7970, 8168, 8172, 8173,
  8183, 13916, 14523, 16092 and 16732): a device on the old number shows the departures of the new one.
- A stop the TTC real time does not know reads "Timetable unavailable", not "No upcoming departure".
- "Read the next departures" on such a stop gives that summary and empty numbers, not `count` 0.
- An error, a web page or an answer empty or cut short from the TTC real time is a failed read. It read
  "No upcoming departure", 999 and `count` 0, and could start a scene waiting for no departure. "Read the
  next departures" now fails in that case.
- The same for the subway and LRT status: an answer without the alerts no longer reads "Normal".
- When a stop or the line status cannot be read for about 3 minutes, three times in a row at least, the
  last values no longer stay on screen: the stop reads "No data right now: departures unknown." and 999,
  the lines "Unknown", and the configuration page says so. A shorter failure changes nothing.
- After a failure of more than 5 minutes, "Departure approaching" does not announce late the thresholds
  crossed meanwhile. "Line status changed" still starts, once, for a line that went down or came back
  during a failure, at the first good read.
- A source that has failed for 5 minutes is asked less and less often, down to once every 5 minutes. A
  Gladys that does not take the values (it is restarting) does not count as a failure of the TTC.
- A stop with two numbers shows one departure, not two, for a bus listed under both.

## [0.1.7] - 2026-12-31

### Fixed

- "Departure approaching" trigger: it fires once per departure and threshold. It could start a scene
  several times for one bus when the estimate went back and forth around the threshold (6, 5, 6, 5
  minutes). A changed configuration does not announce the same bus again.
- The same trigger: a bus missing from one refresh, just when it crosses the threshold, now fires at
  the next one.
- The same trigger: when a trip calls twice at the stop more than 10 minutes apart, both passages are
  announced, although the TTC feed does not number them; closer calls count as one passage.
- The same trigger: a bus missing from the board, then back on it just after its departure, is not
  announced any more.

### Security

- `ws` 8.23.4 in the lock (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr,
  GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525; dependency of the integration SDK);
  the development tools updated there too (`npm audit`: 0).

## [0.1.6] - 2026-12-30

### Fixed

- Subway and LRT platforms: "Timetable unavailable" instead of "No upcoming departure" when the timetable service does not cover today.
- Subway platforms of Union Station and of other shared stations: the trains and buses of the other operators no longer hide the subway.
- A platform whose identifier changes in the timetable service is found again by its number.
- Subway and LRT platforms: the evening before a new timetable, "Timetable unavailable" instead of the first train of the next morning (a gap over 8 hours, was 10).
- Scene action "Read the next departures": when the timetable is unavailable it succeeds, with the summary "Timetable unavailable" and empty numbers (`count` is 0 only when no departure is coming).
- A stop the timetable service does not find is looked for again at the next refresh, then every 15 minutes.
- "Departure approaching" trigger: a subway trip listed twice (today and tomorrow) can no longer fire it at every refresh.
- The status line names the routes of your stop filters that are not in the TTC route list.

## [0.1.5] - 2026-12-10

### Fixed

- Line status widget: the title showed "[object Object]".

## [0.1.4] - 2026-12-09

### Changed

- Trademark notice for the TTC (no logo: the TTC terms forbid using its trademarks and logos without written consent)

## [0.1.3] - 2026-12-04

### Security

- `ws` 8.23.1 in the lock (GHSA-37g9-w4hg-h9qr, memory exhaustion from unbounded pong replies; dependency of the integration SDK).

## [0.1.2] - 2026-11-24

### Changed

- Integration SDK 0.16 (no change for the devices).
- Declared for Canada only (`countries: ["CA"]`): the Gladys catalog of an
  instance located elsewhere no longer lists it in its browse views (the
  search still finds it). Requires Gladys 5.3.0 or later.

## [0.1.1] - 2026-10-13

### Changed

- Shared tooling of the LM1LC3N7 Gladys integrations: CI on Node 22 and 24 with `npm audit`, Release workflow driven by this changelog, GitHub Releases from its sections, grouped Dependabot updates.
- Gladys integration SDK 0.15: poll-frequency and batch validation of the discovered devices, state heartbeat, the SDK fake Gladys for the tests.

## [0.1.0] - 2026-10-11

### Added

- First version, derived from gladys-translink (TransLink Vancouver).
- Next departures of every TTC stop, without any key or account: real time
  from the TTC NextBus API for the buses and streetcars, the timetable from
  Transitous for the subway and LRT platforms.
- Status of the subway Lines 1, 2 and 4 and of the LRT Lines 5 and 6, from
  the TTC live alerts (standing slow zones and announcements are notices).
- Bike Share Toronto stations: bikes, e-bikes and free docks.
- The closest stops and Bike Share stations suggested from the house location.
- Stop search by name or number, in the stop list shipped with the image.
- Dashboard widgets, scene triggers and scene actions (Gladys 5.1.0+).

[Unreleased]: https://github.com/LM1LC3N7/gladys-ttc/compare/v0.1.9...HEAD
[0.1.9]: https://github.com/LM1LC3N7/gladys-ttc/compare/v0.1.8...v0.1.9
[0.1.8]: https://github.com/LM1LC3N7/gladys-ttc/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/LM1LC3N7/gladys-ttc/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/LM1LC3N7/gladys-ttc/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/LM1LC3N7/gladys-ttc/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/LM1LC3N7/gladys-ttc/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/LM1LC3N7/gladys-ttc/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/LM1LC3N7/gladys-ttc/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/LM1LC3N7/gladys-ttc/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/LM1LC3N7/gladys-ttc/releases/tag/v0.1.0
