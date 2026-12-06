import React from 'react';
import { backdrop } from '../lib/backdrop.js';
import { GIDS, CAL_EMAILS, PERSONAL_IDS, HOOD_COLORS } from '../data/events.js';
import { calColor } from '../lib/colors.js';
import { venueOf, gmapsPlace } from '../lib/geo.js';
import { getOverride, setOverride } from '../lib/prefs.js';
import { track } from '../lib/analytics.js';
import { fmtTime, fmtDayLong } from '../lib/time.js';

function gcalLink(ev) {
  if (ev.htmlLink) return ev.htmlLink; // live-synced events carry it
  const gid = ev.gid || GIDS[ev.id];
  if (!gid) return null;
  const email = ev.calId || CAL_EMAILS[PERSONAL_IDS.has(ev.id) ? 'personal' : 'work'];
  const eid = btoa(`${gid} ${email}`).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `https://www.google.com/calendar/event?eid=${eid}`;
}

export default function EventModal({ ev, onClose, onSpotsNear }) {
  const v = venueOf(ev);
  const color = calColor(ev) || (v ? HOOD_COLORS[v.hood] || '#5a6572' : ev.virtual ? '#8C929C' : '#C0473E');
  const gcal = gcalLink(ev);
  const override = getOverride(ev.id);
  // "Not there in person" only makes sense for an event that isn't already a call.
  const inPerson = !ev.virtual || ev.override === 'remote';

  function changeOverride(value) {
    const mode = value === 'default' ? null : value;
    setOverride(ev, mode);
    track('event_override_set', { mode: mode || 'default' });
  }

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <div className="modal" {...backdrop(onClose)}>
        <div className="modal-card" style={{ width: 'min(440px, 100%)' }} role="dialog" aria-label={ev.title}>
          <div className="modal-head" style={{ borderLeft: `5px solid ${color}` }}>
            <h2>{ev.title}{ev.org ? <span style={{ color: 'var(--muted)', fontWeight: 400 }}> · {ev.org}</span> : null}</h2>
            <button className="x-btn" onClick={onClose} aria-label="Close">✕</button>
          </div>
          <div className="modal-col" style={{ paddingTop: 14 }}>
            <div className="field">
              <label>When</label>
              <div>{fmtDayLong(ev.day)} · {fmtTime(ev.start)} – {ev.endDisplay || fmtTime(ev.end)}</div>
            </div>
            <div className="field">
              <label>Where</label>
              <div>
                {ev.kind === 'flight' && v && ev.destGeo ? (
                  <>
                    {v.name} → {ev.destGeo.name}
                    <div style={{ color: 'var(--muted)', fontSize: 12.5 }}>
                      Departs {fmtTime(ev.start)} · lands {fmtTime(ev.end)}
                    </div>
                  </>
                ) : v && !ev.tbd ? (
                  <>
                    {v.name} · {v.hood}
                    <div style={{ color: 'var(--muted)', fontSize: 12.5 }}>{v.address}</div>
                  </>
                ) : ev.virtual ? (
                  'Video call — no travel'
                ) : (
                  <>
                    <span style={{ color: 'var(--alert)' }}>No location yet — use Find a time to pick a spot</span>
                    {ev.locationText && (
                      <div style={{ color: 'var(--muted)', fontSize: 12.5 }}>Calendar says: “{ev.locationText}”</div>
                    )}
                  </>
                )}
              </div>
            </div>
            {ev.note && (
              <div className="field">
                <label>Heads-up</label>
                <div style={{ color: 'var(--warn)' }}>⚑ {ev.note}</div>
              </div>
            )}
            {ev.kind !== 'flight' && (
              <div className="field">
                <label>This occurrence</label>
                <select value={override || 'default'} onChange={(e) => changeOverride(e.target.value)} aria-label="How to treat this occurrence">
                  <option value="default">As scheduled{inPerson ? ' — at the venue' : ''}</option>
                  {inPerson && <option value="remote">Not there in person — keep the time blocked</option>}
                  <option value="skip">Skipping it — ignore for travel and free time</option>
                </select>
                <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 5, lineHeight: 1.45 }}>
                  Only changes how Laze treats this date. Your Google Calendar isn't touched, and other
                  dates of a recurring event are unaffected.
                </div>
              </div>
            )}
            <div className="copy-row" style={{ marginTop: 4, flexWrap: 'wrap' }}>
              {gcal && (
                <a className="pill-btn primary" style={{ textDecoration: 'none' }} href={gcal} target="_blank" rel="noreferrer">
                  Open in Google Calendar ↗
                </a>
              )}
              {v && (
                <a className="pill-btn" style={{ textDecoration: 'none' }} href={gmapsPlace(v)} target="_blank" rel="noreferrer">
                  Venue in Maps ↗
                </a>
              )}
              {/* a real place you will be at: look for somewhere to meet around it */}
              {onSpotsNear && v && !ev.tbd && !ev.virtual && ev.kind !== 'flight' && (
                <button className="pill-btn" onClick={() => onSpotsNear(v)}>☕ Spots near here</button>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
