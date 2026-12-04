// Booking-link proxy: reads a public booking page's open times server-side
// (the providers' APIs block cross-origin browser reads) and returns them in
// one shape: { ok, provider, durationMin, slots: [ISO start, …] }.
//
// Calendly and cal.com are supported. Only fixed provider hosts are ever
// fetched — for cal.com the pasted host is never contacted at all, only
// api.cal.com with the slugs taken from the link.
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const MAX_SLOTS = 600; // a week of 15-minute slots is ~250
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9._+-]*$/i;

export function providerFor(hostname) {
  const h = hostname.toLowerCase();
  if (h === 'calendly.com' || h === 'www.calendly.com') return 'calendly';
  if (h === 'cal.com' || h.endsWith('.cal.com')) return 'cal';
  return null;
}

async function jfetch(u, headers = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10000);
  try {
    return await fetch(u, { headers: { 'User-Agent': UA, Accept: 'application/json, text/html', ...headers }, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

// ---- Calendly: resolve the event type, then the range the booking widget uses
async function readCalendly(parsed, { start, end, timezone }) {
  const parts = parsed.pathname.split('/').filter(Boolean);
  let uuid = null;
  let duration = null;
  if (parts.length >= 2) {
    const lookup = await jfetch(
      `https://calendly.com/api/booking/event_types/lookup?event_type_slug=${encodeURIComponent(parts[1])}&profile_slug=${encodeURIComponent(parts[0])}`
    );
    if (lookup.ok) {
      const js = await lookup.json();
      uuid = js.uuid || js.event_type?.uuid || null;
      duration = js.duration || js.event_type?.duration || null;
    }
  }
  if (!uuid) {
    const page = await jfetch(`https://calendly.com${parsed.pathname}`);
    if (page.ok) {
      const html = await page.text();
      const m = html.match(/"uuid":"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/);
      if (m) uuid = m[1];
      const d = html.match(/"duration":(\d{1,3})/);
      if (d) duration = +d[1];
    }
  }
  if (!uuid) return { ok: false, reason: 'event_type_not_found' };

  const range = await jfetch(
    `https://calendly.com/api/booking/event_types/${uuid}/calendar/range?timezone=${encodeURIComponent(timezone)}&diagnostics=false&range_start=${start}&range_end=${end}`
  );
  if (!range.ok) return { ok: false, reason: `availability_${range.status}` };
  const js = await range.json();
  const slots = [];
  for (const day of js.days || []) {
    for (const spot of day.spots || []) {
      if (spot.status === 'available' && spot.start_time) slots.push(spot.start_time);
    }
  }
  return { ok: true, provider: 'calendly', durationMin: duration, slots };
}

// ---- cal.com: the public slots API, addressed by the slugs in the link
//   cal.com/<user>/<event>            a person
//   <org>.cal.com/<user>/<event>      a person inside an organisation
//   cal.com/team/<team>/<event>       a team (also under an org subdomain)
async function readCal(parsed, { start, end, timezone }) {
  const parts = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const sub = parsed.hostname.toLowerCase().replace(/\.?cal\.com$/, '');
  const org = sub && !['www', 'app'].includes(sub) ? sub : null;

  const q = new URLSearchParams({ start, end, timeZone: timezone, format: 'range' });
  if (parts[0] === 'team' && parts.length >= 3) {
    q.set('teamSlug', parts[1]);
    q.set('eventTypeSlug', parts[2]);
  } else if (parts.length >= 2) {
    q.set('username', parts[0]);
    q.set('eventTypeSlug', parts[1]);
  } else {
    // a bare profile (cal.com/<user>) lists several meeting types — no one to read
    return { ok: false, reason: 'needs_event_link' };
  }
  if (![q.get('teamSlug') || q.get('username'), q.get('eventTypeSlug'), org || 'x'].every((s) => SLUG_RE.test(s))) {
    return { ok: false, reason: 'bad_url' };
  }
  if (org) q.set('organizationSlug', org);

  const r = await jfetch(`https://api.cal.com/v2/slots?${q}`, { 'cal-api-version': '2024-09-04' });
  if (r.status === 404) return { ok: false, reason: 'event_type_not_found' };
  if (!r.ok) return { ok: false, reason: `availability_${r.status}` };
  const js = await r.json();
  const slots = [];
  let duration = null;
  for (const day of Object.values(js.data || {})) {
    for (const s of day || []) {
      if (!s.start) continue;
      slots.push(s.start);
      if (duration == null && s.end) duration = Math.round((new Date(s.end) - new Date(s.start)) / 60000);
    }
  }
  return { ok: true, provider: 'cal', durationMin: duration, slots };
}

export default async function handler(req, res) {
  const { url, tz } = req.query;
  let { start, end } = req.query;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    res.status(400).json({ ok: false, reason: 'bad_url' });
    return;
  }
  if (!DAY_RE.test(start || '') || !DAY_RE.test(end || '') || end < start) {
    res.status(400).json({ ok: false, reason: 'bad_range' });
    return;
  }

  const provider = providerFor(parsed.hostname);
  if (!provider) {
    res.status(200).json({ ok: false, reason: 'unsupported_provider' });
    return;
  }

  // Nobody is bookable in the past: a range that has gone by is simply empty,
  // and one that straddles today starts today.
  const today = new Date(Date.now() - 86400000).toISOString().slice(0, 10); // a day's slack for time zones
  if (end < today) {
    res.status(200).json({ ok: true, provider, durationMin: null, slots: [] });
    return;
  }
  if (start < today) start = today;

  const timezone = /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(tz || '') ? tz : 'America/New_York';
  try {
    const out = provider === 'calendly'
      ? await readCalendly(parsed, { start, end, timezone })
      : await readCal(parsed, { start, end, timezone });
    if (out.ok) out.slots = out.slots.slice(0, MAX_SLOTS);
    res.status(200).json(out);
  } catch {
    res.status(200).json({ ok: false, reason: 'fetch_failed' });
  }
}
