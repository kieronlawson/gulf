# Brief: Record trips

Issue: https://github.com/kieronlawson/gulf/issues/30

## Why

Every number in the comfort scoring rule (`docs/route-comfort.md`, section 3) is a guess. A phone fixed to the boat can measure what the rule tries to predict: how hard the boat moves, at what speed, on what course. One recorded trip gives data to check the rule against. Several trips give data to fit it.

## What the page does

1. A Record trip button on the Now screen, beside the heading Here, now. The first tap asks for the motion sensors, then for the position.
2. While the page records, it reads the motion sensors and the GPS, and stores one summary every 10 seconds.
3. After the trip, the owner rates it and the page stores the ratings with it.
4. Tables lists the trips under Trips, with Rate, Export and Delete. Export gives one JSON file.

## What the phone measures

| Sensor | Web API | Measurement |
|---|---|---|
| Accelerometer | `devicemotion`: `acceleration`, `accelerationIncludingGravity` | Vertical force on the boat. |
| Gyroscope | `devicemotion`: `rotationRate` | Roll and pitch. |
| GPS | `geolocation.watchPosition`, high accuracy | Position, speed, course. |

**The direction of gravity.** The page averages `accelerationIncludingGravity` slowly: the average reaches 63% of a change in 2 seconds. The direction of that average is the direction of gravity, whatever the phone's angle.

**Vertical force.** The page projects `acceleration` onto the direction of gravity and keeps the size of the result. It ignores the sign, because iOS and Android disagree on the sign of the gravity reading.

**Rate of tilt.** The page removes from `rotationRate` the part that turns about the direction of gravity. That part is the boat turning. The rest is the rate of roll and pitch.

## One summary every 10 seconds

| Field | Unit | Meaning |
|---|---|---|
| `t` | ms | Start of the 10 seconds, since 1970 UTC. |
| `lat`, `lon`, `acc` | degrees, m | The window's last GPS fix, and the radius of its accuracy. |
| `sog`, `cog` | kn, degrees true | The mean of the fixes' speeds, and the mean of their headings weighted by speed. |
| `n` | count | Motion samples received. |
| `vrms` | g | Root mean square of the vertical force. |
| `vpeak` | g | Largest vertical force. |
| `hits` | count | Peaks of vertical force over 0.5 g. |
| `tilt` | degrees/s | Root mean square of the rate of tilt. |
| `tiltPeriod` | s | Average period of the tilt, from its zero crossings. |
| `mode` | | `underway` at 4 kn and over, otherwise `rest`. Empty without a speed. |
| `wind`, `windFrom`, `chop`, `flow`, `flowToward` | kn, degrees, m, kn, degrees | The map's forecast at that place, at the middle of the 10 seconds. |
| `score`, `level`, `comfortSpeed` | m, 0 to 4, kn | What the route's rule predicts for that forecast, the GPS course and the boat speed. Empty while at rest. |

`Engine.MOTION` holds every number the summary uses. `Engine.motionMeter` computes the motion fields, `Engine.fixSummary` the GPS fields, and `Engine.tripMode` the mode. `Engine.scoreCond` scores the forecast; the route scores its legs with the same function.

## The export

One trip is one JSON file, named `gulf-trip-<date>-<time>.json`, with these fields:

| Field | Meaning |
|---|---|
| `format` | `gulf-trip-1`. |
| `version` | A hash of the page that recorded the trip. `build.mjs` writes it into `DATA.version`. |
| `start`, `end` | The trip's start, and the end of its last summary, in ms since 1970 UTC. |
| `gaps` | Each time the page paused: `from` is the start of the dropped window, `to` the return. |
| `ratings` | `underway` and `rest` as level numbers, 0 for Easy to 4 for Very rough, and `cause` as words. Each may be null. |
| `levels` | The names of the five levels, for reading the numbers. |
| `boatSpeed` | The boat speed from Limits when the trip started. |
| `windowMs`, `hitG`, `underwayKn` | The summary's constants. |
| `units` | The unit of each field of a summary. |
| `summaries` | The summaries, in time order. |

## Decisions made in the build

- **Where the button sits.** Record trip sits at the right of the heading Here, now. While the page records, the same button reads Stop. A tap on Stop asks "Stop recording?" in the bar, with Stop and Keep recording, because a tap on a moving boat can miss.
- **The recording bar.** It sits under the position line. It shows the time since the start, a lamp for motion and one for GPS, and the vertical force over the last 10 seconds from 0 to 1 g, with 0.5 g dashed. Its note gives the mode, the speed, the number of summaries stored, and the sentence "Keep this page open. Recording stops when the screen locks."
- **Starting.** The page asks for the motion sensors first, because iOS allows that request only from a tap. It then waits up to 3 seconds for a first motion reading, and then asks for the position. A refusal of either, a device with no motion readings, or a browser with no store for trips stops the start, and the bar says what is missing. A position that is allowed but has no fix yet does not stop the start: the GPS lamp shows it.
- **Full windows only.** The page drops the window under way when it pauses or stops, so every stored summary covers a full 10 seconds. A trip shorter than one window is not kept.
- **Gaps.** The page pauses when it is hidden, and marks a gap from the start of the dropped window to the return. An event that comes more than 3 seconds after the last one also marks a gap. This catches a screen that locks before the page hears that it is hidden, so the page never stores a window that spans the time it was stopped.
- **The window's clock.** Each motion sample and each fix closes any window that has ended before it counts, and a timer does the same once a second. A sample therefore counts in the window of its arrival.
- **Hits.** A hit counts when the vertical force rises over 0.5 g. The next hit counts only after the force falls under 0.25 g, so a force that wavers near 0.5 g counts once. Only the size of the force counts, so a peak downward also counts.
- **The period of the tilt.** The boat can roll about any axis of the phone. The page takes the axis that carries most of the tilt in the window, its first principal axis, and counts the zero crossings of the tilt along it. A crossing counts when the tilt passes from under a quarter of its RMS on one side to over it on the other, so noise near zero adds none. Under 0.5 degrees a second of tilt, the period is empty.
- **Speed and course.** They come from the fixes' own speed and heading. A window whose fixes give no speed takes both from its first and last fixes, when they are 5 seconds or more apart.
- **Distance.** The trip's distance adds the run between neighboring summaries when both are underway. The drift of the GPS at rest therefore adds nothing.
- **The forecast.** It comes from the nearest water cell within 1.5 nautical miles, as on the Now screen, so a phone in a marina still gets one. Without a forecast the fields are empty: the page does not invent one.
- **Boat speed.** The trip keeps the boat speed it started with, for every score and for the export.
- **Screen awake.** The page holds a screen wake lock while it records, and asks for it again each time the page becomes visible. Where the browser refuses it, the note asks the owner to turn off Auto-Lock.
- **Ratings.** The sheet opens when the trip stops. Underway and At rest each take one of the five levels, and The worst of it takes Ride out, Ride home, Rolling or Wash. A second tap clears a choice, and a clear choice is stored as null. Skip closes the sheet without ratings, and Rate in the Trips list opens it again later.
- **Storage.** IndexedDB, database `gulf-almanac`, holds two stores: `trips`, one record for each trip, and `rows`, the summaries, keyed by trip and time. Each summary is stored as its window closes, so a page that closes keeps the trip to its last summary.
- **Export.** It uses the share sheet when the browser can share a file. Safari shares only from a tap, and reading the trip takes a moment, so when Safari refuses, the page keeps the file ready and says so; the next tap on Export shares it at once. A browser that cannot share a file saves it as a download.
- **The Now screen in the wide layout.** While the page records, the bar takes about 90 px. Where to go and Run home keep at least 140 px, and below that the right column scrolls in its part, as on an iPad mini in landscape.

## Left out on purpose

| Item | Reason |
|---|---|
| Fitting the rule to the records | A separate issue, once there are records to fit. |
| Recording with the screen off | A web page cannot. It would need a native app. |
| Sending records to a server | The page has none. |
| A wash record by place | It follows from the summaries at rest. Add it when the at-rest index is built. |

## Build order

| Step | Work | State |
|---|---|---|
| 1 | The summary math in `engine.js`, with tests on made-up samples. The recorder, the store, the ratings, the Trips list and the export. | Done. The checks on a phone are in `docs/boat-check.md`. |
