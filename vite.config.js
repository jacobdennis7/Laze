import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import pkg from './package.json';

// Personal data guard: events.local.js is bundled ONLY in dev, or in builds
// explicitly marked VITE_DEMO=1. Any other build gets an empty stub, so the
// runtime conditional can never leak calendar data into a shipped bundle.
function localDataGuard(command) {
  const allow = command === 'serve' || process.env.VITE_DEMO === '1';
  return {
    name: 'local-data-guard',
    enforce: 'pre',
    load(id) {
      if (!allow && id.includes('events.local.js')) {
        return 'export const EVENTS = [];';
      }
      return null;
    },
  };
}

// Dev only: serve /api/booking from the same handler Vercel runs, so booking
// links can be tried locally (vite has no function runner of its own).
//
// The local demo calendar is a week in the past, and nobody is bookable in
// the past — so a request for a bygone range is moved forward by whole weeks
// to the first week that hasn't started, and the answer is moved back to the
// same weekday and clock time. `realSlots` keeps the true times (for the link
// to their page) and `demoShiftDays` says it happened. None of this exists in
// a deployed build.
const DAY_MS = 86400000;
function tzOffsetMs(ms, tz) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(new Date(ms)).map((x) => [x.type, +x.value])
  );
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

function devApi() {
  return {
    name: 'dev-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/api/booking', async (req, res) => {
        const query = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams);
        const send = (code, body) => {
          res.statusCode = code;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(body));
        };
        try {
          const today = new Date().toISOString().slice(0, 10);
          let shiftDays = 0;
          if (/^\d{4}-\d{2}-\d{2}$/.test(query.start || '') && /^\d{4}-\d{2}-\d{2}$/.test(query.end || '') && query.end < today) {
            const behind = (Date.parse(`${today}T12:00:00Z`) - Date.parse(`${query.start}T12:00:00Z`)) / DAY_MS;
            shiftDays = Math.ceil(behind / 7) * 7;
            query.start = addDays(query.start, shiftDays);
            query.end = addDays(query.end, shiftDays);
          }
          const { default: handler } = await server.ssrLoadModule('/api/booking.js');
          let code = 200;
          let body = null;
          await handler({ query }, { status(c) { code = c; return this; }, json(b) { body = b; } });
          if (shiftDays && body?.ok) {
            const tz = query.tz || 'America/New_York';
            body.demoShiftDays = shiftDays;
            body.realSlots = body.slots;
            body.slots = body.slots.map((iso) => {
              const ms = Date.parse(iso);
              const back = ms - shiftDays * DAY_MS;
              // same wall-clock time even when the two weeks sit either side of a DST change
              const t = back + tzOffsetMs(ms, tz) - tzOffsetMs(back, tz);
              const off = tzOffsetMs(t, tz);
              const a = Math.abs(off) / 60000;
              const p2 = (n) => String(n).padStart(2, '0');
              return `${new Date(t + off).toISOString().slice(0, 19)}${off < 0 ? '-' : '+'}${p2(Math.floor(a / 60))}:${p2(a % 60)}`;
            });
          }
          send(code, body);
        } catch (e) {
          send(500, { ok: false, reason: 'dev_proxy_error', detail: String(e?.message || e) });
        }
      });
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [localDataGuard(command), react(), devApi()],
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  base: './', // relative asset paths — works on Vercel/Netlify/GitHub Pages subpaths alike
}));
