import { useEffect, useMemo, useRef, useState } from 'react';
import { parseMessage, rankWindows, rankSlots, fmtSlotTime, localMinutes, nearestCafe, placeEventTitle, detectBookingLink } from './suggest.js';
import { track } from './analytics.js';
import { eventsForDay, setTentative, FLIGHT_PRE_MIN, FLIGHT_POST_MIN } from './schedule.js';
import { loadSettings } from './store.js';
import { eachDay, fmtDayLong, fmtDayShort, minutesOfDay, toEpoch } from './time.js';

// PROTOTYPE — picking meeting times on the calendar itself ("ghost mode")
// instead of from a pop-up list. Everything sits on the same engine the
// pop-ups use (rankWindows / rankSlots), so working hours, buffers,
// overrides and message hints apply.
//
// One canvas, two ways in:
//   Suggest   (cfg.here = false) — the place is optional; pick any number of
//             times and send them as a reply.
//   Meet here (cfg.here = true)  — the place is already chosen (from map
//             search or a spot); pick THE time and create the event.
//
// What ends up on the calendar:
//   windows   — free stretches (a quiet wash: "you can click here")
//   suggested — the engine's best few times, never overlapping each other
//               or anything picked
//   picked    — what the user chose (Suggest: any number, never overlapping,
//               date order; Meet here: exactly one — a click moves it)
//   blocked   — time that looks empty but isn't offered (around a flight),
//               drawn so the gap in the green explains itself
//
// With their booking link (Suggest only): the green shrinks to the times that
// are open on BOTH calendars — their open starts that fit inside my free
// time. The meeting length is theirs, exactly one time is picked, and the
// action becomes "book it on their page". `theirOnly` marks when they are
// open but I am not, so an empty week still explains itself.

const MAX_SUGGESTED = 3;
// Starts snap to a quarter-hour: on a half-hour grid a gap that fits the
// meeting exactly at :15 or :45 (common once buffers are carved out) offered
// nothing at all.
const STEP_MIN = 15;
// start-of-meeting ranges, minutes from midnight
const DAYPART = { morning: [8 * 60, 12 * 60], afternoon: [12 * 60, 17 * 60], evening: [17 * 60, 21 * 60] };

function clock(min) {
  const h = Math.floor(min / 60), m = min % 60;
  const hh = h % 12 === 0 ? 12 : h % 12;
  return `${hh}${m ? `:${String(m).padStart(2, '0')}` : ''}${h >= 12 ? 'pm' : 'am'}`;
}

// On the grid a column can be ~100px wide, so say am/pm once when both ends
// share it: "3–3:45pm", but "11:30am–12:15pm".
const compactRange = (from, to) => (from.slice(-2) === to.slice(-2) ? `${from.slice(0, -2)}–${to}` : `${from}–${to}`);

// Epoch ms → the local-offset ISO form real events use.
function isoAt(ms, off) {
  const sign = off[0] === '-' ? -1 : 1;
  const [h, m] = off.slice(1).split(':').map(Number);
  return new Date(ms + sign * (h * 60 + m) * 60000).toISOString().slice(0, 19) + off;
}

// A searched address can come back named by its house number alone; call it
// by its street instead.
export function placeLabel(place) {
  return /^\d+[a-z]?$/i.test(place.name) && place.address
    ? place.address.split(',').slice(0, 2).map((part) => part.trim()).join(' ')
    : place.name;
}

function deviceOffset(at = new Date()) {
  const mins = -at.getTimezoneOffset();
  const a = Math.abs(mins);
  return `${mins < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

export function useGhost(range, dataVersion) {
  const [on, setOn] = useState(false);
  const [cfg, setCfg] = useState({ duration: 45, them: null, msg: '', here: false });
  const [picks, setPicks] = useState([]); // slot ids (start time, epoch ms)
  // Meet here only: a time typed in by hand, which may sit outside the green.
  const [custom, setCustom] = useState(null); // { day, startMin }
  // A time asked for on the way in (a click on empty calendar), waiting for
  // the mode to work out which starts are open.
  const [want, setWant] = useState(null); // { day, startMin }
  // Their booking link, and what their page says is open in this range.
  const [link, setLink] = useState(null); // { url, provider }
  const [their, setTheir] = useState({ status: 'idle' }); // idle | loading | ok | error
  const [retry, setRetry] = useState(0);
  const ownDuration = useRef(null); // my length setting, put back when the link goes
  const fetched = useRef(new Map()); // link+range → response, so paging back is instant
  const knownLength = useRef(new Map()); // link → their meeting length, once seen

  // A pick is a specific time of a specific length in a specific range —
  // change either and the old picks no longer mean what the user chose.
  useEffect(() => { setPicks([]); }, [cfg.duration, range.start, range.end]);
  useEffect(() => { setCustom(null); }, [range.start, range.end]);

  useEffect(() => {
    if (!on || !link) return undefined;
    const key = `${link.url}|${range.start}|${range.end}`;
    let dead = false;
    const apply = (js) => {
      if (dead) return;
      if (!js?.ok) {
        setTheir({ status: 'error', reason: js?.reason || 'fetch_failed', provider: link.provider });
        return;
      }
      if (js.durationMin) knownLength.current.set(link.url, js.durationMin);
      const durationMin = js.durationMin || knownLength.current.get(link.url) || null;
      setTheir({
        status: 'ok', provider: link.provider, durationMin,
        // realMs differs only in local dev, where a past demo week borrows a coming one
        slots: js.slots.map((iso, i) => ({ ms: Date.parse(iso), realMs: Date.parse(js.realSlots?.[i] || iso) })),
        demoShiftDays: js.demoShiftDays || 0,
      });
      // The meeting is as long as their page says it is.
      if (durationMin) {
        setCfg((c) => {
          if (ownDuration.current == null) ownDuration.current = c.duration;
          return c.duration === durationMin ? c : { ...c, duration: durationMin };
        });
      }
    };
    if (fetched.current.has(key)) {
      apply(fetched.current.get(key));
      return () => { dead = true; };
    }
    setTheir((t) => ({ status: 'loading', provider: link.provider, durationMin: t.durationMin }));
    const q = new URLSearchParams({
      url: link.url, start: range.start, end: range.end,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York',
    });
    fetch(`/api/booking?${q}`)
      .then((r) => r.json())
      .then((js) => {
        if (js?.ok) fetched.current.set(key, js);
        track('booking_link_checked', {
          provider: link.provider, result: js?.ok ? 'auto' : js?.reason || 'error',
          slots: js?.ok ? js.slots.length : 0, surface: 'ghost',
        });
        apply(js);
      })
      .catch(() => apply({ ok: false, reason: 'fetch_failed' }));
    return () => { dead = true; };
  }, [on, link, range.start, range.end, retry]);

  const model = useMemo(() => {
    if (!on) return null;
    const hints = cfg.msg.trim() ? parseMessage(cfg.msg) : null;
    const { windows, missedAsk } = rankWindows({
      start: range.start, end: range.end, them: cfg.them, durationMin: cfg.duration, hints,
    });
    const durMs = cfg.duration * 60000;

    // A start time, with where it sits on the calendar grid.
    const shape = ({ w, ms, realMs }) => {
      const startMin = localMinutes(ms, w.offset);
      const from = fmtSlotTime(ms, w.offset);
      const to = fmtSlotTime(ms + durMs, w.offset);
      return {
        id: ms, ms, w, day: w.day, realMs: realMs ?? ms,
        startMin, endMin: startMin + cfg.duration,
        short: compactRange(from, to),
        label: `${fmtDayLong(w.day)}, ${from}–${to}`,
        chip: `${fmtDayShort(w.day)} ${from}`,
        detourMin: w.detourMin,
      };
    };

    let slots;
    let theirOnly = []; // open for them, not for me
    let theirTotal = 0;
    if (!link) {
      // Every viable start, best first.
      slots = rankSlots(windows, cfg.duration, STEP_MIN).map(shape);
    } else if (their.status !== 'ok') {
      slots = []; // nothing is offered until their page has answered
    } else {
      // Their open starts that fit inside my free time. Ranked like my own:
      // each free stretch's first time before any stretch's second, so the
      // suggestions spread across the week.
      const rangeStart = new Date(`${range.start}T00:00:00`).getTime() - 14 * 3600000;
      const rangeEnd = new Date(`${range.end}T23:59:59`).getTime() + 14 * 3600000;
      const theirs = their.slots.filter((t) => t.ms >= rangeStart && t.ms <= rangeEnd).sort((a, b) => a.ms - b.ms);
      const perWindow = new Map();
      const misses = [];
      for (const t of theirs) {
        const w = windows.find((x) => t.ms >= x.s && t.ms + durMs <= x.e);
        if (!w) { misses.push(t); continue; }
        if (!perWindow.has(w)) perWindow.set(w, []);
        perWindow.get(w).push(t);
      }
      slots = windows
        .flatMap((w, wi) => (perWindow.get(w) || []).map((t, ci) => ({ w, wi, ci, ...t })))
        .sort((a, b) => a.ci - b.ci || a.wi - b.wi)
        .map(shape);

      // Where the misses sit on the grid: each needs the offset its day is shown in.
      const days = eachDay(range.start, range.end);
      const offOf = (day) => {
        const w = windows.find((x) => x.day === day);
        if (w) return w.offset;
        const ev = eventsForDay(day)[0];
        return ev && /[+-]\d{2}:\d{2}$/.test(ev.start) ? ev.start.slice(-6) : deviceOffset(new Date(`${day}T12:00:00`));
      };
      const placed = [];
      for (const t of misses) {
        const day = days.find((d) => isoAt(t.ms, offOf(d)).slice(0, 10) === d);
        if (!day) continue;
        const startMin = localMinutes(t.ms, offOf(day));
        placed.push({ day, startMin, endMin: startMin + cfg.duration });
      }
      theirTotal = slots.length + placed.length;
      placed.sort((a, b) => (a.day === b.day ? a.startMin - b.startMin : a.day < b.day ? -1 : 1));
      for (const p of placed) {
        const last = theirOnly[theirOnly.length - 1];
        if (last && last.day === p.day && p.startMin <= last.endMin) last.endMin = Math.max(last.endMin, p.endMin);
        else theirOnly.push({ key: `t${p.day}-${p.startMin}`, ...p });
      }
    }

    // "Thursday afternoon" means the meeting starts in the afternoon. The
    // engine only keeps free stretches that touch the asked part of the day,
    // which would still offer 10:30am out of a 10am–2:30pm stretch.
    if (hints?.dayparts?.length) {
      const inPart = slots.filter((s) =>
        hints.dayparts.some((p) => s.startMin >= DAYPART[p][0] && s.startMin < DAYPART[p][1])
      );
      if (inPart.length) slots = inPart;
    }

    // The wash covers exactly where a meeting can go: from the first viable
    // start to the last viable end of each free stretch — never a ragged raw
    // edge like 1:04pm, and nothing where a click couldn't place a time.
    // With their link the wash is cut down further, to each unbroken run of
    // times that work for both — a gap in their availability is a gap in it.
    const wins = windows.flatMap((w) => {
      const mine = slots.filter((s) => s.w === w).sort((a, b) => a.startMin - b.startMin);
      if (!mine.length) return [];
      const runs = [];
      for (const s of mine) {
        const run = runs[runs.length - 1];
        if (run && (!link || s.startMin <= run.endMin)) {
          run.endMin = Math.max(run.endMin, s.endMin);
          run.ids.add(s.id);
        } else {
          runs.push({ key: `${w.s}-${s.startMin}`, w, day: w.day, startMin: s.startMin, endMin: s.endMin, ids: new Set([s.id]) });
        }
      }
      return runs;
    });

    // Time a flight blocks around itself. It isn't on the calendar as an
    // event, so without this the missing green there looks like a mistake.
    const blocked = [];
    for (const day of eachDay(range.start, range.end)) {
      for (const e of eventsForDay(day)) {
        if (e.kind !== 'flight' || e.skipped) continue;
        const s = minutesOfDay(e.start), en = minutesOfDay(e.end);
        blocked.push({ key: `${e.id}-pre`, day, startMin: s - FLIGHT_PRE_MIN, endMin: s, label: 'Getting to the airport' });
        // a flight landing after midnight has no same-day "after"
        if (en > s) blocked.push({ key: `${e.id}-post`, day, startMin: en, endMin: en + FLIGHT_POST_MIN, label: 'Leaving the airport' });
      }
    }

    // The rule behind the green, in the user's own settings, for the bar.
    const st = loadSettings();
    const rule = `free between ${clock(st.workStart)} and ${clock(st.workEnd)}${
      st.bufferMin ? `, with ${st.bufferMin} min kept clear around meetings` : ''
    }`;

    const cafe = nearestCafe(cfg.them, cfg.them && cfg.them.lat > 39 ? 'NYC' : 'SF');
    return { windows: wins, slots, blocked, rule, missedAsk, hints, cafe, theirOnly, theirTotal };
    // dataVersion re-runs this after a sync or a settings/override change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, cfg, range, dataVersion, link, their]);

  const durMs = cfg.duration * 60000;
  const clash = (a, b) => a.ms < b.ms + durMs && b.ms < a.ms + durMs;
  const slots = model?.slots || [];

  // Entered by clicking a spot on the calendar: that spot is when the meeting
  // would start, so take the nearest start that is actually open — if one is
  // close. A click on busy time just opens the mode, and the green shows why.
  useEffect(() => {
    if (!on || !want || !model) return;
    const near = model.slots
      .filter((s) => s.day === want.day)
      .reduce((best, s) => (!best || Math.abs(s.startMin - want.startMin) < Math.abs(best.startMin - want.startMin) ? s : best), null);
    if (near && Math.abs(near.startMin - want.startMin) <= 45) setPicks([near.id]);
    setWant(null);
  }, [on, want, model]);

  // The UTC offset a given day is displayed in: from its free time, else any
  // event that day, else this device.
  function offsetFor(day) {
    const win = (model?.windows || []).find((x) => x.day === day);
    if (win) return win.w.offset;
    const ev = eventsForDay(day)[0];
    if (ev && /[+-]\d{2}:\d{2}$/.test(ev.start)) return ev.start.slice(-6);
    return deviceOffset();
  }

  // A hand-entered time (Meet here), shaped like a slot so it draws and reads
  // the same, plus a note of what it runs into.
  let customSlot = null;
  if (on && cfg.here && custom) {
    const off = offsetFor(custom.day);
    const p2 = (n) => String(n).padStart(2, '0');
    const ms = new Date(`${custom.day}T${p2(Math.floor(custom.startMin / 60))}:${p2(custom.startMin % 60)}:00${off}`).getTime();
    const from = fmtSlotTime(ms, off), to = fmtSlotTime(ms + durMs, off);
    const hit = eventsForDay(custom.day).find(
      (e) => !e.homeCity && !e.skipped && !e.tentative && e.kind !== 'hold' && toEpoch(e.start) < ms + durMs && ms < toEpoch(e.end)
    );
    customSlot = {
      id: 'custom', ms, w: { offset: off, day: custom.day }, day: custom.day,
      startMin: custom.startMin, endMin: custom.startMin + cfg.duration,
      short: compactRange(from, to),
      label: `${fmtDayLong(custom.day)}, ${from}–${to}`,
      chip: `${fmtDayShort(custom.day)} ${from}`,
      detourMin: 0, custom: true, clash: hit ? hit.title : null,
    };
  }

  const picked = customSlot
    ? [customSlot]
    : slots.filter((s) => picks.includes(s.id)).sort((a, b) => a.ms - b.ms);
  // Meet here: the chosen time is laid over the real events as a proposed
  // stop, so the day's route, map and itinerary show how it would fit.
  // (Set while rendering, before anything below reads the events.)
  const chosen = on && cfg.here && cfg.them ? picked[0] : null;
  setTentative(
    chosen
      ? [{
          id: 'proposed-meeting',
          tentative: true,
          kind: 'meeting',
          title: placeEventTitle({ ...cfg.them, name: placeLabel(cfg.them) }, Math.floor(chosen.startMin / 60)),
          day: chosen.day,
          start: isoAt(chosen.ms, chosen.w.offset),
          end: isoAt(chosen.ms + durMs, chosen.w.offset),
          geo: { ...cfg.them, name: placeLabel(cfg.them), hood: cfg.them.hood || placeLabel(cfg.them) },
        }]
      : []
  );

  const clashesPick = (s) => picked.some((p) => p.id !== s.id && clash(p, s));
  // Suggest: a new time can never land on an existing one. Meet here, or
  // booking on their page: there is only one time, so a click simply moves it.
  const single = cfg.here || !!link;
  const overlapsPick = single ? () => false : clashesPick;

  const suggested = [];
  for (const s of slots) {
    if (suggested.length >= MAX_SUGGESTED) break;
    if (picked.some((p) => p.id === s.id) || clashesPick(s) || suggested.some((t) => clash(t, s))) continue;
    suggested.push(s);
  }
  suggested.sort((a, b) => a.ms - b.ms); // chosen by rank, offered in date order

  function toggle(id) {
    if (single) {
      setCustom(null);
      setPicks(id === 'custom' || picks.includes(id) ? [] : [id]);
      return;
    }
    if (picks.includes(id)) {
      setPicks((p) => p.filter((x) => x !== id));
      return;
    }
    const s = slots.find((x) => x.id === id);
    if (!s || clashesPick(s)) return; // never stack one time on another
    // drop ids that no longer exist while adding
    setPicks((p) => [...p.filter((x) => slots.some((y) => y.id === x)), id]);
  }

  const reset = () => { setPicks([]); setCustom(null); };

  // ---- their booking link ----
  function clearLink() {
    setLink(null);
    setTheir({ status: 'idle' });
    setPicks([]);
    if (ownDuration.current != null) {
      const mine = ownDuration.current;
      ownDuration.current = null;
      setCfg((c) => ({ ...c, duration: mine }));
    }
  }
  // Returns whether the text held a link Laze can read.
  function loadLink(text) {
    const hit = detectBookingLink(text);
    if (!hit || !hit.supported) {
      clearLink();
      setTheir({ status: 'error', reason: hit ? 'unsupported_provider' : 'not_a_link', provider: hit?.provider });
      return false;
    }
    if (link?.url === hit.url) return true;
    setPicks([]);
    setTheir({ status: 'loading', provider: hit.provider });
    setLink({ url: hit.url, provider: hit.provider });
    return true;
  }
  // Their page, opened on the chosen time (their own form takes it from there).
  function bookUrl(slot) {
    if (!link) return null;
    try {
      const u = new URL(link.url);
      if (!slot) return u.href;
      const at = new Date(slot.realMs ?? slot.ms);
      const p2 = (n) => String(n).padStart(2, '0');
      const day = `${at.getFullYear()}-${p2(at.getMonth() + 1)}-${p2(at.getDate())}`;
      u.search = '';
      u.searchParams.set('month', day.slice(0, 7));
      u.searchParams.set('date', day);
      if (link.provider === 'cal') u.searchParams.set('slot', at.toISOString());
      else u.pathname = `${u.pathname.replace(/\/$/, '')}/${isoAt(at.getTime(), deviceOffset(at))}`;
      return u.href;
    } catch {
      return link.url;
    }
  }

  return {
    on,
    // Suggest: the place is optional and starts empty.
    enter: () => { reset(); clearLink(); setCfg((c) => ({ ...c, here: false, them: null, msg: '' })); setOn(true); },
    // Suggest, opened from a spot on the calendar: start with that time picked.
    enterAt: (day, startMin) => {
      reset();
      clearLink();
      setCfg((c) => ({ ...c, here: false, them: null, msg: '' }));
      setWant({ day, startMin });
      setOn(true);
    },
    // Meet here: the place is the point. Cafés default to 45 min, other spots to an hour.
    enterHere: (place) => {
      reset();
      clearLink();
      setCfg((c) => ({
        ...c, here: true, them: place, msg: '',
        duration: place.type === 'cafe' ? 45 : ['restaurant', 'bar'].includes(place.type) ? 60 : c.duration,
      }));
      setOn(true);
    },
    // From Meet here: keep the place, but offer several times in a reply instead.
    toSuggest: () => { reset(); setCfg((c) => ({ ...c, here: false })); },
    exit: () => { setOn(false); setWant(null); reset(); clearLink(); setCfg((c) => ({ ...c, here: false, them: null, msg: '' })); },
    cfg,
    set: (patch) => setCfg((c) => ({ ...c, ...patch })),
    picks,
    picked,
    suggested,
    overlapsPick,
    toggle,
    clearPicks: reset,
    setCustomTime: (day, startMin) => { setPicks([]); setCustom({ day, startMin }); },
    offsetFor,
    windows: model?.windows || [],
    slots,
    blocked: model?.blocked || [],
    rule: model?.rule || '',
    missedAsk: model?.missedAsk || false,
    hints: model?.hints || null,
    cafe: model?.cafe || null,
    // their booking link
    link,
    their: { ...their, total: model?.theirTotal || 0 },
    theirOnly: model?.theirOnly || [],
    single,
    loadLink,
    clearLink,
    retryLink: () => setRetry((n) => n + 1),
    bookUrl,
  };
}
