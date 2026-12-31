// -----------------------------------------------------------------------------
// Transitous (https://transitous.org): the keyless half of the integration.
//
// Transitous is a free, community-run public transport routing service (MOTIS)
// that loads the operator's timetables — and, for some networks, its real-time
// feed — among a thousand other feeds. It needs no key, and it answers what
// the stop table (src/api/stops.js) cannot: which routes call at a stop, which
// way they go, and when the next ones leave.
//
// Its usage policy (https://transitous.org/api/) asks for a User-Agent naming
// the application and a contact (src/api/http.js sends it), for open-source,
// non-commercial use only, and to stay light: the stop descriptions are cached
// for a day, and the departures are only read when the user has no operator
// key (see src/devices/stop.js), never faster than every two minutes.
//
// Transitous ids are the GTFS ids prefixed with the feed (NETWORK.transitousPrefix).
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { request } from './http.js';
import { NETWORK } from '../network.js';
import { normalizeRoute, routeLabel, stopByCode } from './stops.js';

const logger = createLogger({ name: 'transitous' });

export const TRANSITOUS_API_URL = 'https://api.transitous.org/api';

// What a stop is (the routes calling there) only changes with the operator's
// schedule, a few times a year: a day is plenty.
const DESCRIPTION_MAX_AGE_MS = 24 * 60 * 60_000;

// How long an answer "nothing for this stop" stands before Transitous is asked
// again: a timetable missing now is still missing a minute later.
export const UNAVAILABLE_MAX_AGE_MS = 15 * 60_000;

// The first "unknown stop" stands for a minute only: a 404 may be a feed being
// reloaded. The next ones in a row stand for UNAVAILABLE_MAX_AGE_MS.
export const FIRST_UNKNOWN_MAX_AGE_MS = 60_000;

// How far around the position of the stop table a stop whose id changed is
// looked for, in degrees (about 200 m): operators move their signs a little.
const LOOKUP_BOX = { lat: 0.002, lon: 0.003 };

/** Error of the Transitous API. */
export class TransitousError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number }} [details]
   */
  constructor(message, { status } = {}) {
    super(message);
    this.name = 'TransitousError';
    this.status = status;
  }
}

/**
 * The source has no timetable to answer from: the departures of the stop are
 * UNKNOWN, which is not the same as "no departure". `userMessage` says why.
 */
export class DeparturesUnavailableError extends TransitousError {
  /**
   * @param {string} message technical message, for the logs
   * @param {{ en: string, fr: string }} userMessage
   * @param {{ en: string, fr: string }} [summary] the same in a few words, for the
   *   summary of the device
   */
  constructor(
    message,
    userMessage,
    summary = { en: 'Timetable unavailable', fr: 'Horaire indisponible' },
  ) {
    super(message);
    this.name = 'DeparturesUnavailableError';
    this.userMessage = userMessage;
    this.summary = summary;
  }
}

const unknownToTransitous = (code) =>
  new DeparturesUnavailableError(`Stop ${code} is not in Transitous`, {
    en: `Timetable unavailable: Transitous, the timetable service, does not have stop ${code} right now.`,
    fr: `Horaire indisponible : Transitous, le service des horaires, n’a pas l’arrêt ${code} pour l’instant.`,
  });

const noTimetable = (code) =>
  new DeparturesUnavailableError(`Transitous has no timetable for stop ${code} right now`, {
    en: `Timetable unavailable: Transitous, the timetable service, has no timetable for stop ${code} right now.`,
    fr: `Horaire indisponible : Transitous, le service des horaires, n’a pas d’horaire pour l’arrêt ${code} pour l’instant.`,
  });

async function getJson(path) {
  const response = await request(`${TRANSITOUS_API_URL}${path}`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    throw new TransitousError(`Transitous ${path.split('?')[0]} answered HTTP ${response.status}`, {
      status: response.status,
    });
  }
  return response.json();
}

/**
 * The GTFS id behind a Transitous id: `ca-bc-TransLink_6637` → `6637`. Trip
 * ids carry a date before the prefix (`20261011_04:31_ca-bc-TransLink_1551`).
 * @param {unknown} transitousId
 */
export function gtfsId(transitousId) {
  const value = String(transitousId ?? '');
  const at = value.lastIndexOf(NETWORK.transitousPrefix);
  return at === -1 ? value : value.slice(at + NETWORK.transitousPrefix.length);
}

/**
 * One passage of a trip at the stop: the GTFS trip id, the service day (the
 * date Transitous writes before it) and the scheduled time. The trip id alone
 * is not enough: it runs again the next days (the RTC weekday trips), and a
 * quiet stop lists several of them; a loop calls twice in one run.
 * @param {unknown} transitousTripId
 * @param {number} scheduled timestamp in milliseconds
 */
function passageKey(transitousTripId, scheduled) {
  const serviceDay = /^(\d{8})_/.exec(String(transitousTripId ?? ''))?.[1] ?? '';
  return `${gtfsId(transitousTripId)}|${serviceDay}|${scheduled}`;
}

/**
 * The label of the route of a Transitous stop time: the one of the stop table
 * for its route_id, else the names Transitous gives.
 * @param {object} entry
 * @returns {string}
 */
function entryRoute(entry) {
  return String(
    routeLabel(gtfsId(entry?.routeId)) ||
      String(entry?.routeShortName ?? '').replace(/^0+(?=.)/, '') ||
      entry?.routeLongName ||
      entry?.displayName ||
      '',
  );
}

/**
 * A headsign without the route it repeats: TransLink writes "3 Main/To Marine
 * Dr Station" and "Canada Line To YVR-Airport", which a board already showing
 * the route reads as "Main/To Marine Dr Station" and "YVR-Airport"; the TTC
 * "Line 1 (Yonge-University) towards Finch Station", read as "Finch Station".
 * @param {string} headsign
 * @param {string} route
 */
export function tidyHeadsign(headsign, route) {
  let value = String(headsign ?? '').trim();
  const prefix = `${route} `;
  if (route && value.toLowerCase().startsWith(prefix.toLowerCase())) {
    value = value.slice(prefix.length);
  }
  // OC Transpo writes both languages, "Hospital ~ Hôpital": the "~" would
  // read as the scheduled-time mark of the boards.
  value = value.replace(/\s+~\s+/g, ' / ');
  // The TTC writes the direction, the route and its name before the
  // destination: "East - 114 Queens Quay East towards Carlaw".
  const towards = /\btowards\s+(.+)$/i.exec(value);
  if (towards) value = towards[1];
  // Calgary Transit writes its headsigns in capitals, "RICHMOND RD SW": they
  // read better as "Richmond Rd SW" (the city quadrants stay in capitals).
  // Opt-in: elsewhere a headsign in capitals is an acronym, "UBC".
  if (NETWORK.titleCaseHeadsigns && !/[a-z]/.test(value)) {
    value = value
      .toLowerCase()
      .replace(/(^|[\s/(-])\p{L}/gu, (letter) => letter.toUpperCase())
      .replace(/\b(Nw|Ne|Sw|Se)\b/g, (quadrant) => quadrant.toUpperCase());
  }
  return value.replace(/^to\s+/i, '').trim() || String(headsign ?? '').trim();
}

/**
 * What Transitous has at one stop id, restricted to the poles of the code.
 *
 * `radius=1&exactRadius=true` asks for this pole only: by default Transitous
 * answers for every stop of the same name or station, and the GO trains of
 * Union Station would fill the answer before the first subway. Two platforms
 * drawn at the same point still come together, hence the filter.
 *
 * @param {string} id GTFS stop_id
 * @param {number} count
 * @param {{ code: string, ids: Set<string> }} stop the sign, and the GTFS
 *   stop_ids its departures may leave from
 * @returns {Promise<{ key: string, at: number, departure: object | null }[]>}
 *   every stop time of the sign; `departure` is null when nobody boards it
 */
async function stopTimesAt(id, count, { code, ids }) {
  const payload = await getJson(
    `/v5/stoptimes?stopId=${encodeURIComponent(NETWORK.transitousPrefix + id)}&n=${count}` +
      '&radius=1&exactRadius=true',
  );
  const entries = [];
  for (const entry of Array.isArray(payload?.stopTimes) ? payload.stopTimes : []) {
    const place = entry?.place ?? {};
    if (place.stopId && !ids.has(gtfsId(place.stopId)) && !isPoleOf(place, code)) continue;
    const at = Date.parse(place.departure ?? place.arrival);
    if (!Number.isFinite(at)) continue;
    const key = `${place.stopId}|${entry.tripId}|${at}`;
    // Cancelled, or a terminus where the trip ends: nobody boards it.
    if (entry.cancelled || entry.tripCancelled || place.pickupType === 'NOT_ALLOWED') {
      entries.push({ key, at, departure: null });
      continue;
    }
    const scheduled = Date.parse(place.scheduledDeparture ?? place.scheduledArrival);
    const route = entryRoute(entry);
    entries.push({
      key,
      at,
      departure: {
        route,
        headsign: tidyHeadsign(entry.headsign, route),
        tripId: gtfsId(entry.tripId),
        run: entry.tripId,
        passage: passageKey(entry.tripId, Number.isFinite(scheduled) ? scheduled : at),
        time: Math.floor(at / 1000),
        realtime: entry.realTime === true,
        delaySeconds: Number.isFinite(scheduled) ? Math.round((at - scheduled) / 1000) : 0,
      },
    });
  }
  return entries;
}

/** Whether a Transitous place is a pole of this operator with that code on its sign. */
function isPoleOf(place, code) {
  return (
    String(place?.stopId ?? '').startsWith(NETWORK.transitousPrefix) &&
    String(place?.stopCode ?? '') === code
  );
}

/**
 * The ids Transitous uses now for the stops whose id of the stop table it no
 * longer knows, by stop code.
 * @type {Map<string, { ids: Set<string>, query: string[] }>}
 */
const renamed = new Map();
/**
 * The last time each stop could not be found and how long that stands, by stop
 * code. An answer of the stop clears it.
 * @type {Map<string, { at: number, maxAge: number }>}
 */
const unknownStops = new Map();
/** The last time each stop had no timetable, by stop code. @type {Map<string, number>} */
const withoutTimetable = new Map();

/** Whether a "nothing for this stop" is recent enough not to ask again. */
function stillStands(at, maxAge, now) {
  const age = now - (at ?? Number.NEGATIVE_INFINITY);
  return age >= 0 && age < maxAge;
}

/** Whether a stop was not found recently enough not to look for it again. */
function stillUnknown(code, now) {
  const last = unknownStops.get(code);
  return last !== undefined && stillStands(last.at, last.maxAge, now);
}

/** Remember that a stop was not found: a short pause first, then the long one. */
function rememberUnknown(code, now) {
  // Two reads at the same time (a poll and a widget) are one failure.
  if (stillUnknown(code, now)) return;
  const maxAge = unknownStops.has(code) ? UNAVAILABLE_MAX_AGE_MS : FIRST_UNKNOWN_MAX_AGE_MS;
  unknownStops.set(code, { at: now, maxAge });
}

/**
 * Find a stop again by the code on its sign, around its position. An operator
 * may renumber every stop_id overnight (the RTC went from `1-1134` to
 * `0:1134` in 2026-12), never the numbers on its signs.
 * @param {import('./stops.js').Stop} stop
 */
async function findByCode(stop) {
  const corner = (sign) =>
    `${(stop.lat + sign * LOOKUP_BOX.lat).toFixed(6)},${(stop.lon + sign * LOOKUP_BOX.lon).toFixed(6)}`;
  const places = await getJson(`/v1/map/stops?min=${corner(-1)}&max=${corner(1)}`);
  const poles = (Array.isArray(places) ? places : []).filter((place) => isPoleOf(place, stop.code));
  if (poles.length === 0) return null;
  const query = [...new Set(poles.map((place) => gtfsId(place.stopId)))];
  return { ids: new Set(query), query };
}

/**
 * Every stop time Transitous has for a stop code, soonest first.
 * @param {string} code the stop code of the sign
 * @param {{ count: number, now: number }} options
 */
async function stopEntries(code, { count, now }) {
  const stop = stopByCode(code);
  if (!stop) {
    throw new TransitousError(`Stop ${code} is not in the stop table`);
  }
  if (stillUnknown(stop.code, now)) throw unknownToTransitous(stop.code);
  const ask = async ({ ids, query }) => {
    const lists = await Promise.all(
      query.map((id) => stopTimesAt(id, count, { code: stop.code, ids })),
    );
    unknownStops.delete(stop.code);
    const entries = new Map(lists.flat().map((entry) => [entry.key, entry]));
    return [...entries.values()].sort((a, b) => a.at - b.at);
  };
  try {
    return await ask(renamed.get(stop.code) ?? { ids: new Set(stop.ids), query: stop.query });
  } catch (err) {
    // 404: the id is unknown there. Anything else is an outage.
    if (err?.status !== 404) throw err;
  }
  const found = await findByCode(stop);
  if (!found) {
    renamed.delete(stop.code);
    rememberUnknown(stop.code, now);
    throw unknownToTransitous(stop.code);
  }
  logger.info(`Stop ${stop.code} is now ${found.query.join(', ')} in Transitous`);
  renamed.set(stop.code, found);
  return ask(found);
}

/**
 * The next departures of a stop code, from Transitous: the timetable, and the
 * operator's real time where Transitous has it (`realtime: true`).
 *
 * @param {string} code the stop code of the sign
 * @param {{ count?: number, now?: number }} [options]
 * @returns {Promise<{ route: string, headsign: string, tripId: string, passage: string, time: number,
 *   realtime: boolean, delaySeconds: number }[]>}
 */
export async function stopTimes(code, { count = 10, now = Date.now() } = {}) {
  const entries = await stopEntries(code, { count, now });
  return entries.map((entry) => entry.departure).filter(Boolean);
}

/** @type {Map<string, { at: number, value: object }>} */
const descriptions = new Map();

/** Forget every stop description (tests). */
export function clearTransitousCache() {
  descriptions.clear();
  renamed.clear();
  unknownStops.clear();
  withoutTimetable.clear();
}

/**
 * The routes calling at a stop, each with its direction — what tells
 * "Davie St @ Bidwell St (6 → Downtown)" from the stop across the street —
 * and the trips seen there, which name the route and the direction of a
 * real-time prediction whose feed only carries the trip. Cached for a day;
 * `null` when Transitous cannot answer (the caller falls back on the stop
 * name).
 *
 * @param {string} code
 * @param {{ now?: number }} [options]
 * @returns {Promise<{ code: string, name: string,
 *   routes: { route: string, headsigns: string[] }[],
 *   trips: Map<string, { route: string, headsign: string }> } | null>}
 */
export async function describeStop(code, { now = Date.now() } = {}) {
  const cached = descriptions.get(code);
  if (cached && now - cached.at < DESCRIPTION_MAX_AGE_MS) {
    return cached.value;
  }
  const stop = stopByCode(code);
  if (!stop) return null;
  try {
    // Twenty departures cover every route of all but the busiest stops.
    const departures = await stopTimes(code, { count: 20, now });
    // A route may call in both directions at a terminus or on a loop: keep
    // every direction, in order of appearance.
    const byRoute = new Map();
    const trips = new Map();
    for (const departure of departures) {
      const headsigns = byRoute.get(departure.route) ?? [];
      if (departure.headsign && !headsigns.includes(departure.headsign)) {
        headsigns.push(departure.headsign);
      }
      byRoute.set(departure.route, headsigns);
      trips.set(departure.tripId, { route: departure.route, headsign: departure.headsign });
    }
    const routes = [...byRoute]
      .map(([route, headsigns]) => ({ route, headsigns }))
      .sort((a, b) => a.route.localeCompare(b.route, 'en', { numeric: true }));
    const value = { code, name: stop.name, routes, trips };
    descriptions.set(code, { at: now, value });
    return value;
  } catch (err) {
    logger.debug(`Stop ${code} could not be described: ${err.message}`);
    return cached?.value ?? null;
  }
}

/** The description already known for a stop, without any request. */
export function knownStop(code) {
  return descriptions.get(code)?.value ?? null;
}

/**
 * "6 → Downtown, 50 → Waterfront": the routes of a stop with their directions.
 * @param {{ routes: { route: string, headsigns: string[] }[] } | null} description
 */
export function formatRoutes(description) {
  return (description?.routes ?? [])
    .map(({ route, headsigns }) =>
      headsigns?.length ? `${route} → ${headsigns.join('/')}` : route,
    )
    .join(', ');
}

/**
 * The upcoming departures of a watched stop from Transitous, in the shape the
 * operator's real-time path produces (src/api/realtime.js `departuresFromFeed`),
 * so the devices, widgets and scenes do not care where the board came from.
 *
 * An empty board means "no departure" only when the timetable covers now. A
 * stop without any stop time, or a rapid transit platform whose first one is
 * further than any night (`NETWORK.longestNightHours`: the TTC publishes a new
 * timetable days before it starts), is a hole in the source: that throws
 * `DeparturesUnavailableError`.
 *
 * @param {{ id: string, routes: string[] }} stop
 * @param {{ now?: number }} [options]
 */
export async function scheduledDepartures(stop, { now = Date.now() } = {}) {
  const nowSeconds = Math.floor(now / 1000);
  if (stillStands(withoutTimetable.get(stop.id), UNAVAILABLE_MAX_AGE_MS, now)) {
    throw noTimetable(stop.id);
  }
  // Thirty: the platforms drawn at the same point share the answer.
  const entries = await stopEntries(stop.id, { count: 30, now });
  const nightHours = stopByCode(stop.id)?.scheduleOnly ? NETWORK.longestNightHours : undefined;
  const horizon = nightHours ? now + nightHours * 3_600_000 : Number.POSITIVE_INFINITY;
  if (!entries.some((entry) => entry.at <= horizon)) {
    withoutTimetable.set(stop.id, now);
    throw noTimetable(stop.id);
  }
  return entries
    .map((entry) => entry.departure)
    .filter(Boolean)
    .filter((departure) => departure.time >= nowSeconds - 30)
    .filter(
      (departure) =>
        stop.routes.length === 0 || stop.routes.includes(normalizeRoute(departure.route)),
    )
    .map((departure) => ({
      route: departure.route,
      headsign: departure.headsign,
      tripId: departure.tripId,
      run: departure.run,
      passage: departure.passage,
      time: departure.time,
      minutes: Math.max(0, Math.floor((departure.time - nowSeconds) / 60)),
      delaySeconds: departure.delaySeconds,
      realtime: departure.realtime,
    }));
}
