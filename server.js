// ==========================================================
// Aircraft Sonics relay server.
// Polls a public ADS-B flight-tracking API (adsb.lol) for real aircraft
// near central London, and broadcasts the results to every connected
// browser over WebSocket — so all visitors to the Aircraft Sonics page
// hear the same shared, synchronized piece, driven by the same real
// aircraft, rather than each visitor getting their own private feed.
// ==========================================================

import http from "http";
import { WebSocketServer } from "ws";

const PORT = process.env.PORT || 3000;
const POLL_INTERVAL_MS = 8000;

// central London — deliberately a general, non-identifying point, not
// the operator's real address.
const LAT = 51.5074;
const LON = -0.1278;
const RADIUS_NM = 20;

const ADSB_URL = `https://api.adsb.lol/v2/lat/${LAT}/lon/${LON}/dist/${RADIUS_NM}`;

// same shape/ranges the frontend's audio engine already expects —
// distance.max matches RADIUS_NM so the frontend's normalization
// (value - min) / (max - min) spans the full 0-1 range.
const RANGES = {
  altitude: { min: 2000, max: 35000 },
  speed: { min: 80, max: 550 },
  distance: { min: 0, max: RADIUS_NM }
};

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

// ----------------------------------------------------------
// Fallback simulator — fills any of the 4 slots that don't have a real
// aircraft in them (e.g. quiet periods with little nearby traffic), so
// the piece is always audible instead of going silent. Each fallback
// slot keeps its own persistent state and nudges it a little every poll,
// the same "bounded random walk" approach as Phase 1's browser-only
// simulator, just ported here and scaled for an 8-second tick instead
// of a 200ms one.
// ----------------------------------------------------------
const FALLBACK_DELTAS = { altitude: 600, speed: 60, distance: 2 };

const fallbackState = [0, 1, 2, 3].map(function () {
  return {
    altitude: randomInRange(RANGES.altitude),
    speed: randomInRange(RANGES.speed),
    distance: randomInRange(RANGES.distance)
  };
});

function randomInRange(range) {
  return range.min + Math.random() * (range.max - range.min);
}

function stepFallback(slot) {
  slot.altitude = clamp(slot.altitude + (Math.random() * 2 - 1) * FALLBACK_DELTAS.altitude, RANGES.altitude.min, RANGES.altitude.max);
  slot.speed = clamp(slot.speed + (Math.random() * 2 - 1) * FALLBACK_DELTAS.speed, RANGES.speed.min, RANGES.speed.max);
  slot.distance = clamp(slot.distance + (Math.random() * 2 - 1) * FALLBACK_DELTAS.distance, RANGES.distance.min, RANGES.distance.max);
  return slot;
}

// ----------------------------------------------------------
// Real data fetch + mapping
// ----------------------------------------------------------
async function fetchNearbyAircraft() {
  const response = await fetch(ADSB_URL);
  if (!response.ok) {
    throw new Error("adsb.lol request failed: " + response.status);
  }
  const data = await response.json();
  const list = Array.isArray(data.ac) ? data.ac : [];

  return list
    .filter(function (ac) {
      return typeof ac.alt_baro === "number" && typeof ac.gs === "number" && typeof ac.dst === "number";
    })
    .sort(function (a, b) {
      return a.dst - b.dst;
    })
    .slice(0, 4)
    .map(function (ac) {
      return {
        altitude: clamp(ac.alt_baro, RANGES.altitude.min, RANGES.altitude.max),
        speed: clamp(ac.gs, RANGES.speed.min, RANGES.speed.max),
        distance: clamp(ac.dst, RANGES.distance.min, RANGES.distance.max)
      };
    });
}

// combines up to 4 real aircraft with fallback slots for whatever's
// left over, always keeping the fixed "AC1".."AC4" ids the frontend
// already knows how to display — so the frontend needs no changes to
// tell real and simulated aircraft apart.
async function buildAircraftPayload() {
  var real = [];
  try {
    real = await fetchNearbyAircraft();
  } catch (err) {
    console.error("Failed to fetch adsb.lol:", err.message);
  }

  var aircraft = [];
  for (var i = 0; i < 4; i++) {
    var source = real[i] || stepFallback(fallbackState[i]);
    aircraft.push({
      id: "AC" + (i + 1),
      altitude: source.altitude,
      speed: source.speed,
      distance: source.distance
    });
  }

  console.log(
    "Broadcast — " + real.length + " real / " + (4 - real.length) + " simulated aircraft"
  );

  return { aircraft: aircraft, ranges: RANGES };
}

// ----------------------------------------------------------
// HTTP + WebSocket server
// ----------------------------------------------------------
const httpServer = http.createServer(function (req, res) {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Aircraft Sonics relay is running.");
});

const wss = new WebSocketServer({ server: httpServer });

var lastPayload = null;

wss.on("connection", function (socket) {
  if (lastPayload) {
    socket.send(JSON.stringify(lastPayload));
  }
});

async function pollAndBroadcast() {
  lastPayload = await buildAircraftPayload();
  var message = JSON.stringify(lastPayload);
  wss.clients.forEach(function (client) {
    if (client.readyState === client.OPEN) {
      client.send(message);
    }
  });
}

httpServer.listen(PORT, function () {
  console.log("Aircraft Sonics relay listening on port " + PORT);
  pollAndBroadcast();
  setInterval(pollAndBroadcast, POLL_INTERVAL_MS);
});
