// -----------------------------------------------------------------------------
// The operator's real-time client: departures, the per-stop cache, the stop
// table mapping, the refusals. The TTC is read stop by stop from NextBus.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../src/config.js';
import {
  clearRealtimeCache,
  departuresFromFeed,
  fetchDepartures,
  getStopFeed,
  realtimeErrorFor,
  RealtimeApiError,
  redact,
} from '../src/api/realtime.js';
import { DeparturesUnavailableError } from '../src/api/transitous.js';
import { NETWORK, parseNextBusPredictions } from '../src/network.js';
import { PREDICTIONS_PATH, predictionsFeed } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

const NOW_MS = 1_760_100_000_000;
const NOW = NOW_MS / 1000;

// 247 is Bay St at Front St West (routes 114 and 202); 10935 the streetcar
// platform of Union Station (509, 510). The stop code is the stop_id, the
// route_id the route number, the NextBus tripTag the GTFS trip_id.
const config = normalizeConfig({ stops: '247, 247@202, 10935' });

function feed() {
  return predictionsFeed([
    {
      stopId: '247',
      routeId: '114',
      tripId: 'late',
      time: NOW + 600,
      headsign: 'West - 114 Queens Quay East towards Union Station',
    },
    { stopId: '247', routeId: '202', tripId: 'soon', time: NOW + 125 },
    { stopId: '247', routeId: '114', tripId: 'gone', time: NOW - 120 },
    { stopId: '10935', routeId: '509', tripId: 'streetcar', time: NOW + 60, departure: true },
  ]);
}

beforeEach(() => clearRealtimeCache());
afterEach(() => restoreFetch());

test('departures are read per stop, named, sorted and filtered', async () => {
  stubFetch({ [PREDICTIONS_PATH]: feed() });
  const [stop, stopRoute202, streetcar] = config.watched.stops;

  const board = await fetchDepartures(config, stop, { now: NOW_MS });
  assert.deepEqual(
    board.map((departure) => [departure.tripId, departure.route, departure.minutes]),
    [
      ['soon', '202', 2],
      ['late', '114', 10],
    ],
  );
  assert.equal(board[0].realtime, true);
  // The direction NextBus gives, without the route it repeats.
  assert.equal(board[1].headsign, 'Union Station');

  // The route filter keeps the 202 and drops the 114 calling at the same stop.
  const filtered = await fetchDepartures(config, stopRoute202, { now: NOW_MS });
  assert.deepEqual(
    filtered.map((departure) => departure.tripId),
    ['soon'],
  );

  const platform = await fetchDepartures(config, streetcar, { now: NOW_MS });
  assert.deepEqual(
    platform.map((departure) => [departure.route, departure.minutes, departure.headsign]),
    [['509', 1, 'Somewhere']],
  );
});

test('one read per stop and interval, without any key', async () => {
  const calls = stubFetch({ [PREDICTIONS_PATH]: feed() });
  const [stop, stopRoute202, streetcar] = config.watched.stops;
  await fetchDepartures(config, stop, { now: NOW_MS });
  // The same stop with another route filter is the same NextBus answer.
  await fetchDepartures(config, stopRoute202, { now: NOW_MS + 1_000 });
  await fetchDepartures(config, streetcar, { now: NOW_MS + 2_000 });
  assert.deepEqual(
    calls.map((call) => new URL(call.url).searchParams.get('stopId')),
    ['247', '10935'],
  );
  assert.equal(calls[0].url, NETWORK.realtime.stopFeed.url('247'));
  assert.match(calls[0].headers['User-Agent'], /^gladys-ttc\//);

  // A new interval reads again; two concurrent askers share one request.
  await Promise.all([
    getStopFeed(config, stop, { now: NOW_MS + 60_000 }),
    getStopFeed(config, stop, { now: NOW_MS + 60_000 }),
  ]);
  assert.equal(calls.length, 3);
});

test('the NextBus answer becomes stop time updates', () => {
  const xml = `<?xml version="1.0" encoding="utf-8" ?>
<body copyright="All data copyright Toronto Transit Commission 2026.">
<predictions agencyTitle="Toronto Transit Commission" routeTitle="96-Wilson" routeTag="96" stopTag="8547">
  <direction title="East - 96b Wilson towards York Mills Station via Martin Grove &amp; Westhumber">
  <prediction epochTime="1791723882231" seconds="335" minutes="5" isDeparture="false" branch="96B" tripTag="50889214" />
  <prediction epochTime="nope" tripTag="x" />
  </direction>
</predictions>
<predictions routeTag="396" stopTag="8547" dirTitleBecauseNoPredictions="East - 396 Wilson">
</predictions>
</body>`;
  assert.deepEqual(parseNextBusPredictions(xml, '1658').stopTimes, [
    {
      stopId: '1658',
      routeId: '96',
      tripId: '50889214',
      vehicle: undefined,
      headsign: 'East - 96b Wilson towards York Mills Station via Martin Grove & Westhumber',
      tripScheduleRelationship: 0,
      scheduleRelationship: 0,
      arrival: { time: 1791723882 },
    },
  ]);
  assert.equal(parseNextBusPredictions(xml, '1658').unknownStop, false);
  // A stop NextBus does not know (the subway platforms, a stop removed).
  for (const text of [
    'stopId=13816 is not valid for agency=ttc',
    'stopId "S_MGAT" is not a valid stop id integer',
  ]) {
    const error = `<body>\n<Error shouldRetry="false">\n  ${text}\n</Error>\n</body>`;
    const { stopTimes, unknownStop } = parseNextBusPredictions(error, '13816');
    assert.deepEqual([stopTimes, unknownStop], [[], true], text);
  }
});

/** NextBus knowing some stops only. */
const knowing = (codes, departures) => (href) =>
  codes.includes(new URL(href).searchParams.get('stopId'))
    ? predictionsFeed(departures)(href)
    : '<body><Error shouldRetry="false">\n  stopId=1 is not valid for agency=ttc\n</Error></body>';

test('a stop NextBus does not know has unknown departures, not none', async () => {
  const [stop, removed] = normalizeConfig({ stops: '247, 339' }).watched.stops;
  stubFetch({ [PREDICTIONS_PATH]: knowing([], []) });
  await assert.rejects(fetchDepartures(config, stop, { now: NOW_MS }), (err) => {
    assert.ok(err instanceof DeparturesUnavailableError);
    assert.match(err.userMessage.en, /does not know stop 247 right now/);
    assert.match(err.userMessage.fr, /ne connaît pas l’arrêt 247 pour l’instant/);
    assert.deepEqual(err.summary, { en: 'Timetable unavailable', fr: 'Horaire indisponible' });
    return true;
  });
  await assert.rejects(fetchDepartures(config, removed, { now: NOW_MS }), (err) => {
    assert.ok(err instanceof DeparturesUnavailableError);
    assert.match(err.userMessage.en, /^Stop 339 is no longer served: TTC removed, moved or susp/);
    assert.match(err.userMessage.fr, /^L’arrêt 339 n’est plus desservi : TTC l’a supprimé/);
    assert.deepEqual(err.summary, { en: 'Stop no longer served', fr: 'Arrêt plus desservi' });
    return true;
  });
  // Known, without any departure: that is "none", for a removed stop too.
  clearRealtimeCache();
  stubFetch({ [PREDICTIONS_PATH]: knowing(['247', '339'], []) });
  assert.deepEqual(await fetchDepartures(config, stop, { now: NOW_MS }), []);
  assert.deepEqual(await fetchDepartures(config, removed, { now: NOW_MS }), []);
});

const EMPTY = '<predictions routeTag="114" dirTitleBecauseNoPredictions="West">\n</predictions>';
/** Answers in HTTP 200 that are no reading of a stop. */
const NO_ANSWERS = {
  'a server restarting':
    '<body>\n<Error shouldRetry="true">\n  Agency server cannot accept client while status is: agency name = ttc,status = UNINITIALIZED\n</Error>\n</body>',
  'another parameter refused':
    '<body>\n<Error shouldRetry="false">\n  Agency parameter "a=ttc" is not valid.\n</Error>\n</body>',
  'an error next to an empty route': `<body>${EMPTY}<Error shouldRetry="true">busy</Error></body>`,
  'a web page': '<!DOCTYPE html><html><body><h1>Maintenance</h1></body></html>',
  'an empty answer': '',
  'a document without anything': '<?xml version="1.0" ?>\n<body copyright="TTC">\n</body>',
  'an answer cut short': `<?xml version="1.0" ?>\n<body copyright="TTC">\n${EMPTY}`,
  'vehicles without a readable time':
    '<body><predictions routeTag="114"><direction title="West"><prediction minutes="5" /></direction></predictions></body>',
};

test('an answer without the predictions is a failed read, never "no departure"', async () => {
  const [stop, removed] = normalizeConfig({ stops: '247, 339' }).watched.stops;
  for (const [what, body] of Object.entries(NO_ANSWERS)) {
    assert.equal(parseNextBusPredictions(body, '247'), null, what);
    for (const asked of [stop, removed]) {
      clearRealtimeCache();
      const calls = stubFetch({ [PREDICTIONS_PATH]: body });
      await assert.rejects(fetchDepartures(config, asked, { now: NOW_MS }), (err) => {
        assert.ok(err instanceof RealtimeApiError, what);
        assert.match(err.message, /Predictions feed answered something else than the predictions/);
        assert.match(err.userMessage.en, /^TTC is not answering properly right now/);
        assert.match(err.userMessage.fr, /^TTC ne répond pas correctement pour l’instant/);
        return true;
      });
      // Not kept: the next read asks again.
      await assert.rejects(fetchDepartures(config, asked, { now: NOW_MS + 1_000 }));
      assert.equal(calls.length, 2, what);
    }
  }
  // The real "nothing is coming", spaces after the document included.
  const none = parseNextBusPredictions(`<body>\n${EMPTY}\n</body>\n\n`, '247');
  assert.deepEqual([none.stopTimes, none.unknownStop], [[], false]);
});

test('a comment may follow the document, nothing else', () => {
  const read = (end) => parseNextBusPredictions(`<body>\n${EMPTY}\n${end}`, '247') !== null;
  for (const end of [
    '</body>',
    '</body >\n',
    '</body><!-- web-7 -->',
    '</body>\n<!-- a -->\n<!-- b\n> - c -->\n',
    '</body><!---->',
  ]) {
    assert.equal(read(end), true, end);
  }
  for (const end of ['</bod', '</body', '</body><!-- web', '</body><!-- a --> b', '</body> b']) {
    assert.equal(read(end), false, end);
  }
  // Refused at once: each comment ends in one place only.
  const started = performance.now();
  assert.equal(read(`</body>${'<!-- a -->'.repeat(28)}x`), false);
  assert.ok(performance.now() - started < 1_000);
});

test('a renumbered stop with one number unread is unread, whatever the other says', async () => {
  const [stop] = normalizeConfig({ stops: '3765' }).watched.stops;
  const down = NO_ANSWERS['a server restarting'];
  const departures = [{ stopId: '3765', routeId: '37', tripId: 'A', time: NOW + 300 }];
  const other = { departures: knowing(['3765'], departures), unknown: knowing([], []) };
  for (const [what, answer] of Object.entries(other)) {
    for (const unread of ['3765', '16961']) {
      clearRealtimeCache();
      stubFetch({
        [PREDICTIONS_PATH]: (href) => (href.endsWith(unread) ? down : answer(href)),
      });
      await assert.rejects(
        fetchDepartures(config, stop, { now: NOW_MS }),
        RealtimeApiError,
        `${what}, ${unread} unread`,
      );
    }
  }
});

test('a bus listed under both numbers of a stop with two trip ids is one bus', async () => {
  const [stop] = normalizeConfig({ stops: '3765' }).watched.stops;
  const board = async (after) => {
    clearRealtimeCache();
    const before = { stopId: '3765', routeId: '37', tripId: 'A', vehicle: '8349', time: NOW + 300 };
    stubFetch({
      [PREDICTIONS_PATH]: predictionsFeed([
        before,
        { ...before, stopId: '16961', tripId: 'B', time: NOW + 310, ...after },
      ]),
    });
    return (await fetchDepartures(config, stop, { now: NOW_MS })).map(({ tripId }) => tripId);
  };
  assert.deepEqual(await board({}), ['A']);
  assert.deepEqual(await board({ time: NOW + 240, departure: true }), ['A']);
  // Another bus, another route, the next round of the same bus, a bus without a number.
  assert.deepEqual(await board({ vehicle: '8350' }), ['A', 'B']);
  assert.deepEqual(await board({ routeId: '937' }), ['A', 'B']);
  assert.deepEqual(await board({ time: NOW + 390 }), ['A', 'B']);
  assert.deepEqual(await board({ time: NOW + 210 }), ['B', 'A']);
  clearRealtimeCache();
  stubFetch({
    [PREDICTIONS_PATH]: predictionsFeed([
      { stopId: '3765', routeId: '37', tripId: 'A', time: NOW + 300 },
      { stopId: '16961', routeId: '37', tripId: 'B', time: NOW + 310 },
    ]),
  });
  assert.equal((await fetchDepartures(config, stop, { now: NOW_MS })).length, 2);
  // One number listing a vehicle twice is believed.
  clearRealtimeCache();
  stubFetch({
    [PREDICTIONS_PATH]: predictionsFeed([
      { stopId: '3765', routeId: '37', tripId: 'A', vehicle: '1', time: NOW + 300 },
      { stopId: '3765', routeId: '37', tripId: 'B', vehicle: '1', time: NOW + 310 },
    ]),
  });
  assert.equal((await fetchDepartures(config, stop, { now: NOW_MS })).length, 2);
});

test('a renumbered stop is read by its two numbers, one of them unknown or not', async () => {
  const [stop] = normalizeConfig({ stops: '3765' }).watched.stops;
  const departures = [
    { stopId: '3765', routeId: '37', tripId: 'before', time: NOW + 300 },
    { stopId: '16961', routeId: '37', tripId: 'after', time: NOW + 600 },
  ];
  for (const [codes, expected] of [
    [['3765'], ['before']],
    [['16961'], ['after']],
    [
      ['3765', '16961'],
      ['before', 'after'],
    ],
  ]) {
    clearRealtimeCache();
    const calls = stubFetch({ [PREDICTIONS_PATH]: knowing(codes, departures) });
    const board = await fetchDepartures(config, stop, { now: NOW_MS });
    assert.deepEqual(
      board.map(({ tripId }) => tripId),
      expected,
    );
    assert.deepEqual(
      calls.map(({ url }) => new URL(url).searchParams.get('stopId')),
      ['3765', '16961'],
    );
  }
  clearRealtimeCache();
  stubFetch({ [PREDICTIONS_PATH]: knowing([], []) });
  await assert.rejects(fetchDepartures(config, stop, { now: NOW_MS }), DeparturesUnavailableError);
});

test('a departure just past its time stays on the board for a few seconds', () => {
  const board = departuresFromFeed(
    {
      stopTimes: [
        {
          stopId: '247',
          routeId: '114',
          tripScheduleRelationship: 0,
          scheduleRelationship: 0,
          arrival: { time: NOW - 20 },
        },
      ],
    },
    { id: '247', routes: [] },
    NOW,
  );
  assert.equal(board[0].minutes, 0);
  assert.equal(board[0].headsign, '');
});

test('a refusal of the open feed is no key problem, and is not cached', async () => {
  const calls = stubFetch({ [PREDICTIONS_PATH]: { status: 403, body: '' } });
  const [stop] = config.watched.stops;
  await assert.rejects(fetchDepartures(config, stop, { now: NOW_MS }), (err) => {
    assert.ok(err instanceof RealtimeApiError);
    assert.equal(err.status, 403);
    assert.equal(err.userMessage, undefined);
    return true;
  });
  await assert.rejects(fetchDepartures(config, stop, { now: NOW_MS + 1_000 }));
  assert.equal(calls.length, 2);
  assert.equal(realtimeErrorFor(403, 'Quota exceeded', 'x').userMessage, undefined);
  assert.match(realtimeErrorFor(429, '', 'x').userMessage.en, /rate limiting/);
  assert.equal(realtimeErrorFor(503, 'Service Unavailable', 'x').userMessage, undefined);
});

test('a network error is reported, and a key would be masked', async () => {
  globalThis.fetch = async (url) => {
    throw new Error(`connect ECONNREFUSED ${url}`);
  };
  await assert.rejects(
    fetchDepartures(config, config.watched.stops[0], { now: NOW_MS }),
    /Predictions feed unreachable/,
  );
  assert.equal(redact('a k3y b k3y', 'k3y'), 'a *** b ***');
  assert.equal(redact('text', ''), 'text');
});
