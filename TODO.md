# TODO

## Next patch

- Migration review minors: see `_lots/migration-reviews/w12-gladys-ttc-r1.md`.
- Official logo (rule of Louis 2026-12-05): forbidden (no earlier brand decision was found in this TODO.md). https://www.ttc.ca/transparency-and-accountability/policies/web-site-terms-and-conditions-of-use: "You are not permitted to use or display any of these trademarks without the prior written consent of the TTC". Owner read there: Toronto Transit Commission.

Next patch: retry once an event Gladys refuses (rule 3 of _lots/lot33/regle-scenes.md); a restart forgets the thresholds already sent

- NextBus answering "stopId is not valid" for every stop while it reloads would read "Timetable
  unavailable": never seen.
- `Retry-After` is not read: a source is asked as usual for 5 minutes, then after 2, 4 and 5 minutes.
- Bike stations keep their last counts during a failure: a count has no "unknown" value.

Next patch: pollSchedule.js dates the failures on the wall clock, outage.js on the monotonic one (src/devices/pollSchedule.js:96)

Next patch: say in the docs (EN, FR) that after an outage a threshold may start late, and advise {{minutes}} in the message

## Decisions

- **"Departure approaching" (2026-12-31)**: `src/scenes/triggers.js` follows a
  passage: one run, its calls less than 10 minutes apart when the code covers
  several stops. The memory is lost at a restart. An event Gladys refuses is not
  sent again. NextBus gives no rank: the times tell the calls of a loop apart. A
  bus due, gone from the feed, then back more than 10 minutes later is taken for
  a second call.
