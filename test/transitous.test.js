// -----------------------------------------------------------------------------
// Transitous client: departures of a stop code, route labels, descriptions.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearTransitousCache,
  DeparturesUnavailableError,
  describeStop,
  FIRST_UNKNOWN_MAX_AGE_MS,
  formatRoutes,
  gtfsId,
  knownStop,
  scheduledDepartures,
  stopTimes,
  tidyHeadsign,
  TransitousError,
  UNAVAILABLE_MAX_AGE_MS,
} from '../src/api/transitous.js';
import { distanceMeters, stopByCode } from '../src/api/stops.js';
import { NETWORK } from '../src/network.js';
import { stopTimesPayload } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

const HOME = { lat: 43.6455, lon: -79.3797 };
const NOW = Date.UTC(2026, 9, 11, 16, 0, 0);

beforeEach(() => clearTransitousCache());
afterEach(() => restoreFetch());

test('Transitous ids give back the GTFS ids', () => {
  assert.equal(gtfsId('ca-on-TTC_247'), '247');
  assert.equal(gtfsId('20261011_08:46_ca-on-TTC_50862843'), '50862843');
  assert.equal(gtfsId(undefined), '');
});

test('a stop code is asked by its GTFS id, with a User-Agent', async () => {
  const calls = stubFetch({ '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 3 }]) });
  await stopTimes('247');
  assert.match(calls[0].url, /stopId=ca-on-TTC_247&n=10&radius=1&exactRadius=true/);
  assert.match(calls[0].headers['User-Agent'], /^gladys-ttc\/.*github\.com/);
  await assert.rejects(stopTimes('00000'), TransitousError);
});

test('the departures: route labels from the table, other bays and termini dropped', async () => {
  stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: 3 },
      {
        minutes: 7,
        routeId: '202',
        shortName: '202',
        headsign: 'South - 202 Cherry Beach towards Cherry Beach',
        delayMinutes: 2,
      },
      // Transitous answers for the whole station group: the other side of
      // Bay St is another sign.
      { minutes: 8, stopId: '246' },
      { minutes: 9, cancelled: true },
      { minutes: 10, pickupType: 'NOT_ALLOWED' },
      // A route the table does not know: the short name, without its zeros.
      { minutes: 11, routeId: 'new', shortName: '0R5', headsign: 'Hastings', realTime: true },
    ]),
  });
  const departures = await stopTimes('247');
  assert.deepEqual(
    departures.map(({ route, headsign, delaySeconds, realtime }) => [
      route,
      headsign,
      delaySeconds,
      realtime,
    ]),
    [
      ['114', 'Carlaw', 0, false],
      ['202', 'Cherry Beach', 120, false],
      ['R5', 'Hastings', 0, true],
    ],
  );
});

test('headsigns lose the route they repeat', () => {
  assert.equal(tidyHeadsign('3 Main/To Marine Dr Station', '3'), 'Main/To Marine Dr Station');
  assert.equal(tidyHeadsign('Canada Line To YVR-Airport', 'Canada Line'), 'YVR-Airport');
  assert.equal(tidyHeadsign('UBC', '99'), 'UBC');
  assert.equal(tidyHeadsign('99', '99'), '99');
  assert.equal(tidyHeadsign('Hospital ~ Hôpital', '45'), 'Hospital / Hôpital');
  // The TTC: the destination follows "towards".
  assert.equal(tidyHeadsign('East - 114 Queens Quay East towards Carlaw', '114'), 'Carlaw');
  assert.equal(
    tidyHeadsign('Line 1 (Yonge-University) towards Finch Station', '1'),
    'Finch Station',
  );
});

test('scheduled departures have the shape of the real-time board', async () => {
  stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: -5 },
      {
        minutes: 4,
        routeId: '202',
        shortName: '202',
        headsign: 'South - 202 Cherry Beach towards Cherry Beach',
      },
      { minutes: 2 },
    ]),
  });
  const board = await scheduledDepartures({ id: '247', routes: [] }, { now: NOW });
  assert.deepEqual(
    board.map(({ route, minutes, realtime, headsign }) => [route, minutes, realtime, headsign]),
    [
      ['114', 2, false, 'Carlaw'],
      ['202', 4, false, 'Cherry Beach'],
    ],
  );
  const filtered = await scheduledDepartures({ id: '247', routes: ['202'] }, { now: NOW });
  assert.deepEqual(
    filtered.map((departure) => departure.route),
    ['202'],
  );
});

test('a stop description is cached for a day, and survives a failed refresh', async () => {
  const calls = stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      {
        minutes: 1,
        routeId: '202',
        shortName: '202',
        headsign: 'South - 202 Cherry Beach towards Cherry Beach',
      },
      { minutes: 2 },
      { minutes: 3 },
    ]),
  });
  const description = await describeStop('247', { now: NOW });
  assert.equal(formatRoutes(description), '114 → Carlaw, 202 → Cherry Beach');
  assert.equal(description.name, 'Bay St at Front St West - Union Station');
  // The trips seen at the stop name the route of a bare real-time prediction.
  assert.deepEqual(description.trips.get('T0'), { route: '202', headsign: 'Cherry Beach' });
  await describeStop('247', { now: NOW + 3_600_000 });
  assert.equal(calls.length, 1);
  assert.equal(knownStop('247'), description);

  restoreFetch();
  stubFetch({ '/v5/stoptimes': { status: 503, body: 'down' } });
  const stale = await describeStop('247', { now: NOW + 2 * 86_400_000 });
  assert.equal(stale, description);
  assert.equal(await describeStop('00000', { now: NOW }), null);
});

test('a route serving both directions lists both', async () => {
  stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: 1, headsign: 'West' },
      { minutes: 2, headsign: 'East' },
      { minutes: 3, headsign: 'West' },
    ]),
  });
  assert.equal(formatRoutes(await describeStop('247', { now: NOW })), '114 → West/East');
});

test('distances', () => {
  assert.equal(distanceMeters(HOME, HOME), 0);
  const oneKmNorth = { lat: HOME.lat + 1 / 111.2, lon: HOME.lon };
  assert.ok(Math.abs(distanceMeters(HOME, oneKmNorth) - 1000) < 5);
});

// --- Transitous without an answer: unknown, never "no departure" ---------------

test('no timetable at all is unknown, not "no departure", and is not asked every poll', async () => {
  const calls = stubFetch({ '/v5/stoptimes': { stopTimes: [] } });
  const stop = { id: '247', routes: [] };
  await assert.rejects(scheduledDepartures(stop, { now: NOW }), (err) => {
    assert.ok(err instanceof DeparturesUnavailableError);
    assert.match(err.userMessage.fr, /^Horaire indisponible/);
    assert.match(err.userMessage.en, /^Timetable unavailable/);
    return true;
  });
  await assert.rejects(
    scheduledDepartures(stop, { now: NOW + UNAVAILABLE_MAX_AGE_MS - 1 }),
    DeparturesUnavailableError,
  );
  assert.equal(calls.length, 1);
  // A clock put back must not freeze the answer.
  await assert.rejects(
    scheduledDepartures(stop, { now: NOW - 60_000 }),
    DeparturesUnavailableError,
  );
  assert.equal(calls.length, 2);
  restoreFetch();
  stubFetch({ '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 30 }]) });
  const later = await scheduledDepartures(stop, { now: NOW + UNAVAILABLE_MAX_AGE_MS });
  assert.equal(later.length, 1);
});

test('a covered timetable without a departure stays "no departure"', async () => {
  stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: 9, cancelled: true },
      { minutes: 10, pickupType: 'NOT_ALLOWED' },
    ]),
  });
  assert.deepEqual(await scheduledDepartures({ id: '247', routes: [] }, { now: NOW }), []);
  // A route filter matching nothing is an answer too.
  restoreFetch();
  stubFetch({ '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 3 }]) });
  assert.deepEqual(await scheduledDepartures({ id: '247', routes: ['ZZ'] }, { now: NOW }), []);
});

/**
 * Transitous after the operator renumbered its stops: 404 for the id of the
 * stop table, the pole on the map under its new id, `NEW-247`.
 */
function renumbered({ poles = ['NEW-247'] } = {}) {
  const place = (id, stopCode) => ({ stopId: `${NETWORK.transitousPrefix}${id}`, stopCode });
  return {
    '/v5/stoptimes': (href) =>
      new URL(href).searchParams.get('stopId') === `${NETWORK.transitousPrefix}NEW-247`
        ? stopTimesPayload(NOW, [
            { minutes: 4, stopId: 'NEW-247' },
            { minutes: 6, stopId: 'NEW-OTHER' },
          ])
        : { status: 404, body: '{"error":"no radius: stop_found=false, center_parsed=false"}' },
    '/v1/map/stops': [
      place('NEW-OTHER', '99999'),
      // The same number on the sign of another operator.
      { stopId: 'ca-other_247', stopCode: '247' },
      ...poles.map((id) => place(id, '247')),
    ],
  };
}

test('a stop whose id changed at Transitous is found again by the code on its sign', async () => {
  const calls = stubFetch(renumbered());
  const stop = { id: '247', routes: [] };
  const board = await scheduledDepartures(stop, { now: NOW });
  assert.deepEqual(
    board.map((departure) => departure.minutes),
    [4],
  );
  assert.equal(calls.length, 3);
  const box = new URL(calls[1].url).searchParams;
  const { lat, lon } = stopByCode('247');
  const [south, west] = box.get('min').split(',').map(Number);
  const [north, east] = box.get('max').split(',').map(Number);
  assert.ok(south < lat && lat < north && west < lon && lon < east);
  assert.ok(north - south < 0.01 && east - west < 0.01);
  // The new id is remembered: one request from then on.
  await scheduledDepartures(stop, { now: NOW });
  assert.equal(calls.length, 4);
});

test('a stop Transitous has under no id at all is unavailable, without insisting', async () => {
  const calls = stubFetch(renumbered({ poles: [] }));
  const stop = { id: '247', routes: [] };
  await assert.rejects(scheduledDepartures(stop, { now: NOW }), (err) =>
    /n’a pas l’arrêt 247/.test(err.userMessage.fr),
  );
  const askedAt = async (now, requests) => {
    await assert.rejects(scheduledDepartures(stop, { now }), DeparturesUnavailableError);
    assert.equal(calls.length, requests);
  };
  // A first 404 may be passing: asked again a minute later, then every 15.
  await askedAt(NOW + FIRST_UNKNOWN_MAX_AGE_MS - 1, 2);
  const second = NOW + FIRST_UNKNOWN_MAX_AGE_MS;
  await askedAt(second, 4);
  await askedAt(second + UNAVAILABLE_MAX_AGE_MS - 1, 4);
  await askedAt(second + UNAVAILABLE_MAX_AGE_MS, 6);
});

test('a passing 404 costs a minute, each time', async () => {
  const stop = { id: '247', routes: [] };
  const down = renumbered({ poles: [] });
  const up = { '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 30 }]) };
  const read = (answers, now) => {
    restoreFetch();
    stubFetch(answers);
    return scheduledDepartures(stop, { now });
  };
  await assert.rejects(read(down, NOW), DeparturesUnavailableError);
  assert.equal((await read(up, NOW + FIRST_UNKNOWN_MAX_AGE_MS)).length, 1);
  // The answer in between makes the next 404 a first one again.
  await assert.rejects(read(down, NOW + 300_000), DeparturesUnavailableError);
  assert.equal((await read(up, NOW + 300_000 + FIRST_UNKNOWN_MAX_AGE_MS)).length, 1);
});

test('two reads failing together are one failure: still asked again a minute later', async () => {
  const calls = stubFetch(renumbered({ poles: [] }));
  const read = (now) => scheduledDepartures({ id: '247', routes: [] }, { now });
  await Promise.allSettled([read(NOW), read(NOW)]);
  const before = calls.length;
  await assert.rejects(read(NOW + FIRST_UNKNOWN_MAX_AGE_MS), DeparturesUnavailableError);
  assert.equal(calls.length, before + 2);
});

test('an outage is an outage: no search, no "unavailable"', async () => {
  const calls = stubFetch({ '/v5/stoptimes': { status: 503, body: 'down' } });
  await assert.rejects(
    scheduledDepartures({ id: '247', routes: [] }, { now: NOW }),
    (err) => err instanceof TransitousError && !(err instanceof DeparturesUnavailableError),
  );
  assert.equal(calls.length, 1);
});

const SUBWAY = {
  stopId: '13816',
  routeId: '1',
  shortName: '1',
  headsign: 'Line 1 (Yonge-University) towards Finch Station',
};

test('the GO trains of Union Station do not hide the subway', async () => {
  const go = {
    stopTimes: Array.from({ length: 30 }, (_, index) => ({
      place: {
        stopId: 'ca-on-Metrolinx-gotransit_UN',
        departure: new Date(NOW + (index + 1) * 60_000).toISOString(),
      },
      routeId: 'ca-on-Metrolinx-gotransit_LW',
      tripId: `go-${index}`,
    })),
  };
  // By default Transitous answers for everything called Union Station.
  stubFetch({
    '/v5/stoptimes': (href) => {
      const query = new URL(href).searchParams;
      return query.get('exactRadius') === 'true' && query.get('radius') === '1'
        ? stopTimesPayload(NOW, [{ minutes: 35, ...SUBWAY }])
        : go;
    },
  });
  const board = await scheduledDepartures({ id: '13816', routes: [] }, { now: NOW });
  assert.deepEqual(
    board.map(({ route, minutes }) => [route, minutes]),
    [['1', 35]],
  );
});

test('two platforms drawn at the same point: enough stop times are asked for', async () => {
  const twin = { ...SUBWAY, stopId: '13815' };
  const all = [
    ...Array.from({ length: 12 }, (_, i) => ({ minutes: i + 1, ...twin })),
    { minutes: 14, ...SUBWAY },
  ];
  stubFetch({
    '/v5/stoptimes': (href) =>
      stopTimesPayload(NOW, all.slice(0, Number(new URL(href).searchParams.get('n')))),
  });
  const board = await scheduledDepartures({ id: '13816', routes: [] }, { now: NOW });
  assert.deepEqual(
    board.map((departure) => departure.minutes),
    [14],
  );
});

test('a subway timetable that starts in days does not cover today', async () => {
  const stop = { id: '13816', routes: [] };
  // The night is not a hole: the first train is hours away.
  stubFetch({ '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 7 * 60, ...SUBWAY }]) });
  assert.equal((await scheduledDepartures(stop, { now: NOW }))[0].minutes, 420);
  restoreFetch();
  // Just over the threshold: the evening before a new timetable, its first
  // train is tomorrow morning while the subway still runs tonight.
  stubFetch({ '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 8 * 60 + 1, ...SUBWAY }]) });
  await assert.rejects(scheduledDepartures(stop, { now: NOW }), DeparturesUnavailableError);
  clearTransitousCache();
  restoreFetch();
  stubFetch({ '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 4 * 1440, ...SUBWAY }]) });
  await assert.rejects(scheduledDepartures(stop, { now: NOW }), DeparturesUnavailableError);
});

test('a pole renamed under a known station is still the sign it names', async () => {
  const payload = stopTimesPayload(NOW, [
    { minutes: 5, stopId: 'NEW-POLE' },
    { minutes: 6, stopId: 'NEW-OTHER' },
  ]);
  payload.stopTimes[0].place.stopCode = '247';
  payload.stopTimes[1].place.stopCode = '99999';
  stubFetch({ '/v5/stoptimes': payload });
  const board = await scheduledDepartures({ id: '247', routes: [] }, { now: NOW });
  assert.deepEqual(
    board.map((departure) => departure.minutes),
    [5],
  );
});
