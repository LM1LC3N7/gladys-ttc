// -----------------------------------------------------------------------------
// Scene triggers (computed between two polls) and scene actions.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import {
  alertsFeed,
  lineAlert,
  PREDICTIONS_PATH,
  predictionsFeed,
  stopTimesPayload,
} from './helpers/fixtures.js';
import { normalizeConfig } from '../src/config.js';
import { pollDevice } from '../src/devices/index.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { clearReadings } from '../src/devices/readings.js';
import {
  bikeStationEvents,
  clearSceneMemory,
  departureCrossings,
  lineEvents,
  SCENE_TRIGGERS,
} from '../src/scenes/triggers.js';
import { SCENE_ACTIONS } from '../src/scenes/actions.js';
import { clearRealtimeCache } from '../src/api/realtime.js';
import { clearTransitousCache } from '../src/api/transitous.js';
import { LINE_STATUS } from '../src/api/lines.js';
import { NETWORK } from '../src/network.js';

const ALERTS_PATH = new URL(NETWORK.realtime.lineAlerts.url).pathname;

const config = normalizeConfig({ stops: '247', language: 'fr' });

beforeEach(() => {
  clearPollSchedule();
  clearStateCache();
  clearReadings();
  clearSceneMemory();
  clearRealtimeCache();
  clearTransitousCache();
});
afterEach(() => restoreFetch());

const NOW = Date.UTC(2027, 0, 5, 11) / 1000;
const bus = (run, minutes) => ({
  run,
  passage: run,
  route: 'R',
  minutes,
  time: NOW + minutes * 60,
});

/** The thresholds that fire, read after read. */
const crossed = (...boards) => {
  const passages = [];
  return boards.map((board) =>
    departureCrossings(passages, board, NOW).map(({ threshold }) => threshold),
  );
};

test('a bus is followed by its passage: every threshold it crosses fires once', () => {
  assert.deepEqual(crossed([bus('A', 11)], [bus('A', 4)]), [[], [5, 10]]);
  assert.deepEqual(crossed([bus('A', 6)], [bus('A', 5)]), [[], [5]]);
  // The next bus taking the place of the one that left is not a crossing.
  assert.deepEqual(crossed([bus('A', 1)], [bus('B', 9)]), [[], []]);
  // A bus appearing on the board did not approach; put off, then it does.
  assert.deepEqual(crossed([], [bus('A', 2)], [bus('A', 4)], [bus('A', 3)]), [[], [], [], [3]]);
  // Without a trip it cannot be followed.
  assert.deepEqual(crossed([bus(undefined, 11)], [bus(undefined, 4)]), [[], []]);
});

test('an estimate going back and forth, or missing once, is one bus', () => {
  assert.deepEqual(crossed([bus('A', 6)], [bus('A', 5)], [bus('A', 6)], [bus('A', 5)]), [
    [],
    [5],
    [],
    [],
  ]);
  assert.deepEqual(crossed([bus('A', 6)], [], [bus('A', 4)]), [[], [], [5]]);
});

test('the same trip on another day is another bus', () => {
  const at = (minutes, now) => ({ ...bus('A', minutes), time: now + minutes * 60 });
  const passages = [];
  const read = (now, ...minutes) =>
    departureCrossings(
      passages,
      minutes.map((wait) => at(wait, now)),
      now,
    ).map(({ threshold }) => threshold);
  // Today's and tomorrow's, listed together.
  assert.deepEqual(read(NOW, 6, 1446), []);
  assert.deepEqual(read(NOW + 60, 5, 1445), [5]);
  assert.deepEqual(read(NOW + 120, 4, 1444), []);
  assert.equal(passages.length, 2);
  // A day later, tomorrow's is the one that approached.
  assert.deepEqual(read(NOW + 86_400, 6), [10, 15]);
  assert.deepEqual(read(NOW + 86_460, 5), [5]);
  // The one of the day before is forgotten.
  assert.equal(passages.length, 1);
});

test('line events: one per line whose status changed, unknown is a hole', () => {
  const lines = (statuses) =>
    Object.entries(statuses).map(([id, status]) => ({
      id,
      status,
      message: '',
      name: { en: id, fr: id },
    }));
  const { NORMAL, DISRUPTED, NOTICE, UNKNOWN } = LINE_STATUS;
  assert.deepEqual(
    lineEvents(
      { lines: lines({ 1: NORMAL, 2: DISRUPTED, 4: NORMAL, 5: DISRUPTED }) },
      { lines: lines({ 1: DISRUPTED, 2: NORMAL, 4: NOTICE, 5: UNKNOWN }) },
    ).map(({ line, event }) => [line.id, event]),
    [
      ['1', 'disrupted'],
      ['2', 'restored'],
      ['4', 'notice'],
    ],
  );
});

test('a station leaving and coming back to the feed is one event each way', () => {
  const live = { bikes: 3, docks: 4, installed: true };
  const removed = { bikes: 0, docks: 0, installed: false, absent: true };
  assert.deepEqual(bikeStationEvents(live, removed), ['out_of_service']);
  assert.deepEqual(bikeStationEvents(removed, removed), []);
  assert.deepEqual(bikeStationEvents(removed, live), ['back_in_service']);
  // Already out of service before it was removed: nothing new to announce.
  assert.deepEqual(bikeStationEvents({ ...live, installed: false }, removed), []);
});

test('bike station events', () => {
  assert.deepEqual(bikeStationEvents({ bikes: 2, docks: 0 }, { bikes: 0, docks: 2 }), [
    'no_bike',
    'docks_back',
  ]);
  assert.deepEqual(bikeStationEvents({ installed: true }, { installed: false }), [
    'out_of_service',
  ]);
  assert.deepEqual(bikeStationEvents({}, { bikes: 0 }), []);
});

test('the line trigger fires on the second poll, never on the first', async () => {
  const gladys = createFakeGladys();
  stubFetch({ [ALERTS_PATH]: alertsFeed([]) });
  await pollDevice(gladys, { external_id: 'transit-lines:network' }, config);
  assert.deepEqual(gladys.sceneEvents, []);

  restoreFetch();
  stubFetch({ [ALERTS_PATH]: alertsFeed([lineAlert('line4', 'No service.')]) });
  clearPollSchedule();
  await pollDevice(gladys, { external_id: 'transit-lines:network' }, config);
  assert.equal(gladys.sceneEvents.length, 1);
  assert.equal(gladys.sceneEvents[0].key, SCENE_TRIGGERS.LINE_STATUS_CHANGED);
  assert.deepEqual(gladys.sceneEvents[0].data, {
    line: 'line4',
    line_name: 'Ligne 4 Sheppard',
    event: 'disrupted',
    message: 'No service.',
  });
});

test('the departure trigger carries the stop device and the threshold as a string', async () => {
  const gladys = createFakeGladys();
  const now = Math.floor(Date.now() / 1000);
  const feedAt = (seconds) =>
    predictionsFeed([{ stopId: '247', routeId: '114', tripId: 'T1', time: now + seconds }]);
  stubFetch({ [PREDICTIONS_PATH]: feedAt(7 * 60 + 30) });
  await pollDevice(gladys, { external_id: 'transit-stop:247' }, config);
  restoreFetch();
  stubFetch({ [PREDICTIONS_PATH]: feedAt(4 * 60 + 30) });
  clearPollSchedule();
  clearRealtimeCache();
  await pollDevice(gladys, { external_id: 'transit-stop:247' }, config);

  assert.deepEqual(gladys.sceneEvents, [
    {
      key: SCENE_TRIGGERS.DEPARTURE_APPROACHING,
      data: {
        stop: 'transit-stop:247',
        stop_name: 'TTC – Bay St at Front St West - Union Station',
        route: '114',
        threshold: '5',
        minutes: 4,
      },
    },
  ]);
});

test('the same trip tomorrow, or twice in one run: one event per threshold and passage', async (t) => {
  const START = Date.UTC(2027, 0, 5, 11);
  const stops = normalizeConfig({ stops: '13816', language: 'fr' });
  const thresholds = async (days, minutes) => {
    clearSceneMemory();
    clearStateCache();
    const gladys = createFakeGladys();
    const payload = stopTimesPayload(
      START,
      minutes.map((wait) => ({ minutes: wait, stopId: '13816', routeId: '1' })),
    );
    // The trip ids as Transitous writes them.
    payload.stopTimes.forEach((entry, index) => {
      entry.tripId = `${days[index]}_06:02_ca-on-TTC_51377312`;
    });
    stubFetch({ '/v5/stoptimes': payload });
    for (let minute = 0; minute <= 17; minute += 1) {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: START + minute * 60_000 });
      clearPollSchedule();
      await pollDevice(gladys, { external_id: 'transit-stop:13816' }, stops);
    }
    restoreFetch();
    return gladys.sceneEvents.map(({ data }) => data.threshold);
  };
  const once = ['15', '10', '5', '3', '2', '1'];
  assert.deepEqual(await thresholds(['20270105', '20270106'], [17.5, 1457.5]), once);
  assert.deepEqual(await thresholds(['20270105', '20270105'], [17.5, 47.5]), once);
});

test('scene action get_next_departures reads now and filters by route', async () => {
  const now = Math.floor(Date.now() / 1000);
  stubFetch({
    [PREDICTIONS_PATH]: predictionsFeed([
      { stopId: '247', routeId: '202', tripId: 'A', time: now + 90 },
      { stopId: '247', routeId: '114', tripId: 'B', time: now + 400 },
    ]),
  });
  const outputs = await SCENE_ACTIONS.get_next_departures(createFakeGladys(), {
    // "0114" reads as the 114: the filter compares normalized routes.
    fields: { stop: 'transit-stop:247', route: '0114' },
    config,
  });
  assert.deepEqual(outputs, {
    route: '114',
    minutes: 6,
    following_minutes: null,
    summary: '114 6 min',
    count: 1,
  });
});

test('scene action get_next_departures: no timetable is said, and is not "no departure"', async () => {
  stubFetch({ '/v5/stoptimes': { stopTimes: [] } });
  const run = (language) =>
    SCENE_ACTIONS.get_next_departures(createFakeGladys(), {
      fields: { stop: 'transit-stop:13816' },
      config: normalizeConfig({ stops: '13816', language }),
    });
  assert.deepEqual(await run('fr'), {
    route: '',
    minutes: null,
    following_minutes: null,
    summary: 'Horaire indisponible',
    count: null,
  });
  assert.equal((await run('en')).summary, 'Timetable unavailable');
  // A stop the TTC removed says so.
  stubFetch({ [PREDICTIONS_PATH]: '<body><Error>stopId=339 is not valid</Error></body>' });
  const removed = await SCENE_ACTIONS.get_next_departures(createFakeGladys(), {
    fields: { stop: 'transit-stop:339' },
    config: normalizeConfig({ stops: '339', language: 'fr' }),
  });
  assert.deepEqual([removed.summary, removed.count], ['Arrêt plus desservi', null]);

  // An outage still fails the action.
  clearTransitousCache();
  restoreFetch();
  stubFetch({ '/v5/stoptimes': { status: 503, body: 'down' } });
  await assert.rejects(run('fr'), /HTTP 503/);
});

test('scene action get_line_status', async () => {
  stubFetch({ [ALERTS_PATH]: alertsFeed([lineAlert('line1')]) });
  const outputs = await SCENE_ACTIONS.get_line_status(createFakeGladys(), {
    fields: { line: 'line1' },
    config,
  });
  assert.equal(outputs.line_name, 'Ligne 1 Yonge-University');
  assert.equal(outputs.status, 'disrupted');
  assert.equal(outputs.status_label, 'Perturbé');
  assert.equal(outputs.normal, false);

  await assert.rejects(
    SCENE_ACTIONS.get_line_status(createFakeGladys(), {
      fields: { line: 'line1' },
      config: normalizeConfig({ watch_lines: false }),
    }),
    /lines are not watched/,
  );
});
