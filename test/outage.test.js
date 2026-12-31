// -----------------------------------------------------------------------------
// A source that stops answering: what the devices, the status line and the
// scenes do, for a short failure and for a long one.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { GladysIntegration } from '@gladysassistant/integration-sdk';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import {
  alertsFeed,
  bikeRoutes,
  lineAlert,
  PREDICTIONS_PATH,
  predictionsFeed,
} from './helpers/fixtures.js';
import { normalizeConfig } from '../src/config.js';
import { pollDevice } from '../src/devices/index.js';
import {
  clearPollSchedule,
  dueForRead,
  readFailed,
  readSucceeded,
  retryDelayMs,
} from '../src/devices/pollSchedule.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { clearPublishReports, PublishError } from '../src/devices/publish.js';
import { clearReadings } from '../src/devices/readings.js';
import { stopRefreshLoop } from '../src/devices/refreshLoop.js';
import {
  clearOutages,
  LONG_FAILURE_MS,
  OUTAGE_AFTER_MS,
  outageOf,
  recordReadFailure,
  recordReadSuccess,
  setOutageListener,
} from '../src/devices/outage.js';
import { NO_DATA_SUMMARY, NO_DEPARTURE_MINUTES } from '../src/devices/stop.js';
import { SCENE_ACTIONS } from '../src/scenes/actions.js';
import { clearSceneMemory } from '../src/scenes/triggers.js';
import { clearRealtimeCache, RealtimeApiError } from '../src/api/realtime.js';
import { clearBikeCache, GBFS_URL } from '../src/api/bikes.js';
import { fetchLineStatus } from '../src/api/lines.js';
import { clearSuggestions } from '../src/devices/suggestions.js';
import { describeStatus } from '../src/status.js';
import { WIDGETS } from '../src/widgets/index.js';
import { NETWORK } from '../src/network.js';

const ALERTS = new URL(NETWORK.realtime.lineAlerts.url).pathname;
const STOP = 'transit-stop:247';
const LINES = 'transit-lines:network';
const BIKE = 'bike-station:7033';
const START = Date.UTC(2027, 0, 3, 8);
const MINUTE = 60_000;

const RESTARTING =
  '<body>\n<Error shouldRetry="true">\n  Agency server cannot accept client while status is UNINITIALIZED\n</Error>\n</body>';
/** NextBus down: over HTTP, and in an answer that looks fine (HTTP 200). */
const DOWN = { 'HTTP 500': { status: 500, body: 'down' }, 'HTTP 200': RESTARTING };

const config = normalizeConfig({ stops: '247', language: 'fr', max_departures: 2 });

const device = (external_id) => ({ external_id, name: external_id, params: [] });
const last = (gladys, feature) => {
  const entry = gladys.published.filter((state) => state.featureExternalId === feature).at(-1);
  return entry && (entry.text ?? entry.state);
};
const board = (gladys) =>
  ['departures', 'departure_1', 'departure_1_route', 'departure_2'].map((key) =>
    last(gladys, `${STOP}:${key}`),
  );
const UNKNOWN = [NO_DATA_SUMMARY.fr, NO_DEPARTURE_MINUTES, '', NO_DEPARTURE_MINUTES];
/** The monotonic clock, which moves by a minute at each poll. */
let polls = 0;
const realNow = performance.now.bind(performance);
/** Polled a minute later, its interval elapsed: 'ok', or the error. */
const poll = (gladys, external_id, settings = config) => {
  polls += 1;
  clearPollSchedule();
  clearRealtimeCache();
  return pollDevice(gladys, { external_id }, settings).then(
    () => 'ok',
    (err) => err,
  );
};
const bus = (minutes, now = Date.now()) =>
  predictionsFeed([
    {
      stopId: '247',
      routeId: '114',
      tripId: 'T1',
      time: Math.floor(now / 1000) + minutes * 60 + 5,
    },
  ]);

function clearAll() {
  clearPollSchedule();
  clearStateCache();
  clearPublishReports();
  clearReadings();
  clearSceneMemory();
  clearRealtimeCache();
  clearBikeCache();
  clearSuggestions();
  clearOutages();
  setOutageListener(null);
}
beforeEach(() => {
  clearAll();
  mock.method(performance, 'now', () => realNow() + polls * MINUTE);
});
afterEach(() => {
  mock.restoreAll();
  restoreFetch();
  stopRefreshLoop();
  clearAll();
});

test('an outage takes three failures in a row, and three minutes since the first', () => {
  const failure = (key, now) => recordReadFailure(key, null, now);
  const no = { entered: false, inOutage: false, long: false };
  // Every 30 seconds: a hole of a minute and a half, or of three, is not one.
  for (let now = 0; now < 180_000; now += 30_000) assert.deepEqual(failure('a', now), no);
  assert.deepEqual(failure('a', 180_000), { entered: true, inOutage: true, long: false });
  assert.deepEqual(failure('a', LONG_FAILURE_MS - 1), {
    entered: false,
    inOutage: true,
    long: false,
  });
  assert.deepEqual(failure('a', LONG_FAILURE_MS), { entered: false, inOutage: true, long: true });

  // Two failures are not one, however far apart: the third is.
  failure('b', 0);
  assert.deepEqual(failure('b', LONG_FAILURE_MS), no);
  assert.deepEqual(failure('b', LONG_FAILURE_MS + 1), {
    entered: true,
    inOutage: true,
    long: true,
  });
  // A tick may be a little early, and a good read starts the count again.
  for (const now of [0, 1]) failure('c', now);
  assert.equal(failure('c', OUTAGE_AFTER_MS - 1).inOutage, false);
  assert.equal(recordReadSuccess('c'), false);
  for (const now of [0, 1]) failure('c', OUTAGE_AFTER_MS + now);
  assert.equal(failure('c', 2 * OUTAGE_AFTER_MS - 1).inOutage, false);
  assert.equal(failure('c', 2 * OUTAGE_AFTER_MS).entered, true);

  assert.deepEqual(outageOf(['a', 'b', 'c', 'd']).keys, ['a', 'b', 'c']);
  assert.equal(recordReadSuccess('a'), true);
  assert.deepEqual(outageOf(['a']).keys, []);
});

test('the wait between two failed reads grows after 5 minutes, and starts again after a good one', () => {
  const delays = (intervalMs) =>
    [0, 1, 2, 3, 50].map((late) => retryDelayMs(intervalMs, late) / 1000);
  assert.deepEqual(delays(30_000), [30, 120, 240, 300, 300]);
  assert.deepEqual(delays(MINUTE), [60, 120, 240, 300, 300]);
  assert.deepEqual(delays(10 * MINUTE), [60, 120, 240, 300, 300]);

  // The minutes at which a device ticking every minute is read.
  const reads = (intervalMs, minutes, works = () => false) => {
    clearPollSchedule();
    const at = [];
    for (let minute = 0; minute <= minutes; minute += 1) {
      const now = START + minute * MINUTE;
      if (!dueForRead('a', intervalMs, now)) continue;
      at.push(minute);
      if (works(minute)) readSucceeded('a');
      else readFailed('a', intervalMs, now);
    }
    return at;
  };
  assert.deepEqual(reads(MINUTE, 24), [0, 1, 2, 3, 4, 5, 7, 11, 16, 21]);
  assert.deepEqual(reads(10 * MINUTE, 24), [0, 1, 2, 3, 4, 5, 7, 11, 16, 21]);
  assert.deepEqual(
    reads(MINUTE, 16, (minute) => minute === 7),
    [0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 15],
  );
});

for (const [kind, down] of Object.entries(DOWN)) {
  test(`${kind}: a short failure keeps the board, a long one shows it unknown, then it is back`, async () => {
    const gladys = createFakeGladys();
    let reports = 0;
    setOutageListener(() => {
      reports += 1;
    });
    stubFetch({ [PREDICTIONS_PATH]: bus(2) });
    assert.equal(await poll(gladys, STOP), 'ok');
    const before = ['114 2 min', 2, '114', NO_DEPARTURE_MINUTES];
    assert.deepEqual(board(gladys), before);

    stubFetch({ [PREDICTIONS_PATH]: down });
    const published = gladys.published.length;
    for (let i = 0; i < 3; i += 1) {
      assert.ok((await poll(gladys, STOP)) instanceof RealtimeApiError);
    }
    assert.equal(gladys.published.length, published, 'nothing is published by a short failure');
    assert.equal(reports, 0);

    assert.ok((await poll(gladys, STOP)) instanceof RealtimeApiError);
    assert.deepEqual(board(gladys), UNKNOWN);
    assert.equal(reports, 1);
    const said = gladys.published.length;
    await poll(gladys, STOP);
    assert.equal(gladys.published.length, said, 'unchanged values are not sent again');
    // Another Gladys, or a device created again, is told too.
    clearStateCache();
    await poll(gladys, STOP);
    assert.equal(gladys.published.length, said + 5);

    stubFetch({ [PREDICTIONS_PATH]: bus(2) });
    assert.equal(await poll(gladys, STOP), 'ok');
    assert.deepEqual(board(gladys), before);
    assert.equal(reports, 2);
  });

  test(`${kind}: the scene action fails, it never answers "count = 0"`, async () => {
    stubFetch({ [PREDICTIONS_PATH]: down });
    await assert.rejects(
      SCENE_ACTIONS.get_next_departures(createFakeGladys(), { fields: { stop: STOP }, config }),
      RealtimeApiError,
    );
  });

  test(`${kind}: scenes, minute by minute, with short then long holes`, async (t) => {
    const due = START + 20 * MINUTE;
    const run = async (isDown) => {
      clearAll();
      const gladys = createFakeGladys();
      const minutesShown = [];
      for (let minute = 0; minute <= 21; minute += 1) {
        t.mock.timers.reset();
        t.mock.timers.enable({ apis: ['Date'], now: START + minute * MINUTE });
        stubFetch({
          [PREDICTIONS_PATH]: isDown(minute) ? down : bus((due - Date.now()) / MINUTE),
        });
        await poll(gladys, STOP);
        minutesShown.push(last(gladys, `${STOP}:departure_1`));
      }
      return { fired: gladys.sceneEvents.map(({ data }) => data.threshold), minutesShown };
    };
    const all = ['15', '10', '5', '3', '2', '1'];
    assert.deepEqual((await run(() => false)).fired, all);
    // Three failed reads, over a threshold: nothing lost, nothing repeated, no 999.
    const short = await run((minute) => minute >= 9 && minute <= 11);
    assert.deepEqual(short.fired, all);
    assert.ok(!short.minutesShown.slice(0, 20).includes(NO_DEPARTURE_MINUTES));
    // Up to five: the values are unknown meanwhile, and nothing is lost either.
    const longer = await run((minute) => minute >= 7 && minute <= 11);
    assert.deepEqual(longer.fired, all);
    assert.deepEqual(
      longer.minutesShown.slice(6, 13).map((value) => value === NO_DEPARTURE_MINUTES),
      [false, false, false, false, true, true, false],
    );
    // A long one: what was crossed in the hole is not announced late, nor the rest twice.
    const long = await run((minute) => minute >= 6 && minute <= 11);
    assert.deepEqual(long.fired, ['15', '5', '3', '2', '1']);
  });
}

test('a wait never exceeds the 999 of "no departure"', async () => {
  const gladys = createFakeGladys();
  stubFetch({ [PREDICTIONS_PATH]: bus(1200) });
  assert.equal(await poll(gladys, STOP), 'ok');
  assert.equal(last(gladys, `${STOP}:departure_1`), NO_DEPARTURE_MINUTES);
});

test('the widget says that the TTC does not answer properly', async () => {
  stubFetch({ [PREDICTIONS_PATH]: RESTARTING });
  const content = await WIDGETS.departures(createFakeGladys(), {
    settings: { stop: STOP },
    config,
  });
  assert.match(JSON.stringify(content), /TTC ne répond pas correctement pour l’instant/);
});

test('alerts that are not alerts are not "Normal", and a long outage is "Unknown"', async () => {
  const gladys = createFakeGladys();
  const status = `${LINES}:line_line1_status`;
  stubFetch({ [ALERTS]: alertsFeed([lineAlert('line1')]) });
  await poll(gladys, LINES);
  assert.equal(last(gladys, status), 'Perturbé');

  for (const body of [{ error: 'down' }, '<html></html>']) {
    stubFetch({ [ALERTS]: body });
    await assert.rejects(fetchLineStatus(config), (err) => {
      assert.ok(err instanceof RealtimeApiError);
      assert.match(err.message, /Alerts feed answered something else than (alerts|JSON)/);
      assert.match(err.userMessage.en, /not answering properly/);
      return true;
    });
  }
  for (let i = 0; i < 3; i += 1) await poll(gladys, LINES);
  assert.equal(last(gladys, status), 'Perturbé');
  await poll(gladys, LINES);
  assert.equal(last(gladys, status), 'Inconnu');
  assert.equal(last(gladys, `${LINES}:line_line1_message`), '');
  assert.equal(last(gladys, `${LINES}:line_line6_status`), 'Inconnu');

  assert.deepEqual(gladys.sceneEvents, []);
});

test('a line that changes during an outage is announced once, at the first good read', async () => {
  const disrupted = alertsFeed([lineAlert('line1')]);
  const normal = alertsFeed([]);
  for (const [before, after, expected] of [
    [normal, disrupted, ['line1 disrupted']],
    [disrupted, normal, ['line1 restored']],
    [disrupted, disrupted, []],
    [normal, normal, []],
  ]) {
    for (const failures of [4, 30]) {
      clearAll();
      const gladys = createFakeGladys();
      stubFetch({ [ALERTS]: before });
      await poll(gladys, LINES);
      stubFetch({ [ALERTS]: { status: 500, body: '' } });
      for (let i = 0; i < failures; i += 1) await poll(gladys, LINES);
      assert.equal(last(gladys, `${LINES}:line_line1_status`), 'Inconnu');
      stubFetch({ [ALERTS]: after });
      for (let i = 0; i < 3; i += 1) await poll(gladys, LINES);
      assert.deepEqual(
        gladys.sceneEvents.map(({ data }) => `${data.line} ${data.event}`),
        expected,
      );
    }
  }
});

test('a bike station keeps its counts and its events through a failure', async () => {
  const gladys = createFakeGladys();
  gladys.devices = [device(BIKE)];
  const bikes = normalizeConfig({ bike_stations: '7033', watch_lines: false });
  const read = (routes) => {
    clearBikeCache();
    stubFetch(routes);
    return poll(gladys, BIKE, bikes);
  };
  assert.equal(await read(bikeRoutes()), 'ok');
  const published = gladys.published.length;
  for (let i = 0; i < 4; i += 1) {
    assert.ok((await read({ [GBFS_URL]: { status: 500, body: '' } })) instanceof Error);
  }
  assert.equal(gladys.published.length, published);
  assert.equal(describeStatus(gladys, bikes).connected, true);
  const empty = { station_id: '7033', num_bikes_available: 0, num_docks_available: 20 };
  await read({ ...bikeRoutes(), '/station_status.json': { data: { stations: [empty] } } });
  assert.deepEqual(
    gladys.sceneEvents.map(({ data }) => data.event),
    ['no_bike'],
  );
});

test('Gladys refusing the states is no outage of the TTC', async () => {
  const gladys = createFakeGladys();
  gladys.publishStates = async () => {
    throw new Error('Gladys is restarting');
  };
  stubFetch({ [PREDICTIONS_PATH]: bus(2) });
  for (let i = 0; i < 4; i += 1) {
    const err = await poll(gladys, STOP);
    assert.ok(err instanceof PublishError);
    assert.equal(err.message, 'Gladys is restarting');
  }
  assert.deepEqual(outageOf([STOP]).keys, []);
  // Refusing the unknown states does not hide why the read failed.
  stubFetch({ [PREDICTIONS_PATH]: RESTARTING });
  for (let i = 0; i < 5; i += 1) assert.ok((await poll(gladys, STOP)) instanceof RealtimeApiError);
  assert.deepEqual(outageOf([STOP]).keys, [STOP]);
  // The TTC answers again: its outage is over, whatever Gladys does.
  stubFetch({ [PREDICTIONS_PATH]: bus(2) });
  assert.ok((await poll(gladys, STOP)) instanceof PublishError);
  assert.deepEqual(outageOf([STOP]).keys, []);
  // And the failures are counted from there.
  stubFetch({ [PREDICTIONS_PATH]: RESTARTING });
  for (let i = 0; i < 3; i += 1) await poll(gladys, STOP);
  assert.deepEqual(outageOf([STOP]).keys, []);
});

test('Gladys refusing the first good read after a long outage is asked again a minute later', async (t) => {
  const gladys = createFakeGladys();
  const accept = gladys.publishStates;
  const slow = { ...config, departures_poll_frequency: 600 };
  let backAt;
  let publishedAt;
  for (let minute = 0; minute <= 30 && publishedAt === undefined; minute += 1) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: START + minute * MINUTE });
    const down = minute < 12;
    // Gladys refuses the first good answer only.
    gladys.publishStates = async (...args) => {
      if (!down && backAt === undefined) {
        backAt = minute;
        throw new Error('Gladys is restarting');
      }
      return accept(...args);
    };
    const calls = stubFetch({ [PREDICTIONS_PATH]: down ? RESTARTING : bus(60 - minute) });
    clearRealtimeCache();
    const read = await pollDevice(gladys, { external_id: STOP }, slow).then(
      () => 'ok',
      () => 'failed',
    );
    if (!down && calls.length > 0 && read === 'ok') publishedAt = minute;
  }
  assert.ok(backAt >= 12);
  assert.equal(publishedAt, backAt + 1);
});

test('Gladys refusing the states for long is asked again every minute, and nothing is late after', async (t) => {
  const gladys = createFakeGladys();
  const accept = gladys.publishStates;
  const refuse = async () => {
    throw new Error('Gladys is restarting');
  };
  // Every 10 minutes: only a failure brings the next read forward.
  const slow = { ...config, departures_poll_frequency: 600 };
  const readAt = [];
  for (let minute = 0; minute <= 25; minute += 1) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: START + minute * MINUTE });
    gladys.publishStates = minute < 12 ? refuse : accept;
    // Every minute, a new number to publish.
    const calls = stubFetch({ [PREDICTIONS_PATH]: bus(60 - minute) });
    clearRealtimeCache();
    await pollDevice(gladys, { external_id: STOP }, slow).catch(() => {});
    if (calls.length > 0) readAt.push(minute);
  }
  assert.deepEqual(readAt, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 21]);
});

test('the poll path waits longer and longer, and reads as usual once the TTC is back', async (t) => {
  const gladys = createFakeGladys();
  const readAt = [];
  for (let minute = 0; minute <= 21; minute += 1) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: START + minute * MINUTE });
    const calls = stubFetch({
      [PREDICTIONS_PATH]: minute < 10 || minute > 16 ? RESTARTING : bus(30),
    });
    await pollDevice(gladys, { external_id: STOP }, config).catch(() => {});
    if (calls.length > 0) readAt.push(minute);
  }
  assert.deepEqual(readAt, [0, 1, 2, 3, 4, 5, 7, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
});

test('the status line: which devices are down, why, and what is left to add', async () => {
  const gladys = createFakeGladys();
  gladys.devices = [device(STOP), device(LINES)];
  stubFetch({ [PREDICTIONS_PATH]: RESTARTING, [ALERTS]: { status: 500, body: '' } });
  const fail = async (external_id) => {
    for (let i = 0; i < 4; i += 1) await poll(gladys, external_id);
    return describeStatus(gladys, config);
  };
  assert.match(describeStatus(gladys, config).message.fr, /^Connecté\./);
  assert.deepEqual(await fail(STOP), {
    connected: true,
    message: {
      en: 'TTC is not answering properly right now: the next refresh will try again. 1 device shows “Unknown” or 999 until the next good read.',
      fr: 'TTC ne répond pas correctement pour l’instant : le prochain rafraîchissement réessaiera. 1 appareil affiche « Inconnu » ou 999 jusqu’à la prochaine bonne lecture.',
    },
  });
  const all = await fail(LINES);
  assert.equal(all.connected, false);
  assert.match(all.message.en, /again\. Every device shows “Unknown”/);
  assert.match(all.message.fr, /réessaiera\. Tous les appareils affichent « Inconnu »/);

  // A stop still to add is still said; the reason is unknown for an HTTP error.
  recordReadSuccess(STOP);
  gladys.devices = [device(LINES)];
  const waiting = describeStatus(gladys, config);
  assert.equal(waiting.connected, false);
  assert.match(
    waiting.message.en,
    /^Some data cannot be read right now\. Every device shows .* read\. Ready: 1 stop to add/,
  );
  assert.match(
    waiting.message.fr,
    /^Des données ne peuvent pas être lues pour l’instant\. Tous .* lecture\. Prêt : 1 arrêt à/,
  );
  // Two of three down.
  const more = normalizeConfig({ stops: '247, 10935', language: 'fr' });
  gladys.devices = [device(STOP), device('transit-stop:10935'), device(LINES)];
  for (let i = 0; i < 4; i += 1) await poll(gladys, STOP, more);
  const two = describeStatus(gladys, more);
  assert.equal(two.connected, true);
  assert.match(two.message.en, /again\. 2 devices show “/);
  assert.match(two.message.fr, /réessaiera\. 2 appareils affichent «/);
});

test('the entry point reports an outage, and a new configuration forgets it', async (t) => {
  const reports = [];
  const handlers = {};
  const env = {
    GLADYS_HOST_API_URL: 'http://127.0.0.1:9',
    GLADYS_INTEGRATION_TOKEN: 'test',
    GLADYS_INTEGRATION_SELECTOR: 'test',
  };
  const stub = (name, fn) => t.mock.method(GladysIntegration.prototype, name, fn);
  stub('connect', async () => {});
  stub('handleShutdown', () => {});
  stub('getHouses', async () => []);
  stub('publishDiscoveredDevices', async () => {});
  stub('onConfigUpdated', (handler) => {
    handlers.config = handler;
  });
  stub('setConnectionStatus', async (connected, message) => {
    reports.push(message);
  });
  // Never reached: `connect` is replaced.
  t.after(() => {
    for (const name of Object.keys(env)) delete process.env[name];
  });
  Object.assign(process.env, env);
  await import('../index.js');
  for (let i = 0; i < 3; i += 1) recordReadFailure(STOP, null, i * 2 * MINUTE);
  assert.equal(reports.length, 1);
  await handlers.config({ stops: '247' });
  assert.deepEqual(outageOf([STOP]).keys, []);
});

test('a bus gone during a failure is not announced when the TTC is back', async () => {
  const thresholdsOf = (gladys) => gladys.sceneEvents.map(({ data }) => data.threshold);
  const read = (gladys, answer) => {
    stubFetch({ [PREDICTIONS_PATH]: answer });
    return poll(gladys, STOP);
  };
  const unknownStop =
    '<body><Error shouldRetry="false">stopId "247" is not valid for agency "ttc"</Error></body>';
  // The TTC down, or without the stop for a while.
  for (const failures of [[DOWN['HTTP 500']], Array(3).fill(DOWN['HTTP 200']), [unknownStop]]) {
    clearSceneMemory();
    clearOutages();
    const gladys = createFakeGladys();
    await read(gladys, bus(3));
    for (const answer of failures) await read(gladys, answer);
    assert.equal(await read(gladys, bus(-0.2)), 'ok');
    assert.equal(await read(gladys, bus(-0.3)), 'ok');
    assert.deepEqual(thresholdsOf(gladys), []);
    // A new estimate: it has not left after all.
    await read(gladys, bus(0.5));
    assert.deepEqual(thresholdsOf(gladys), ['1', '2']);
  }

  // Gladys refusing the states meanwhile.
  clearSceneMemory();
  const gladys = createFakeGladys();
  const accept = gladys.publishStates;
  await read(gladys, bus(3));
  gladys.publishStates = async () => {
    throw new Error('Gladys is restarting');
  };
  assert.ok((await read(gladys, bus(2))) instanceof PublishError);
  gladys.publishStates = accept;
  assert.equal(await read(gladys, bus(-0.2)), 'ok');
  assert.deepEqual(thresholdsOf(gladys), []);
});
