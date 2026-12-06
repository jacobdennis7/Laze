import React, { useEffect, useRef, useState } from 'react';
import { buildDraft, BOOKING_NAMES } from '../lib/suggest.js';
import { track } from '../lib/analytics.js';
import AddressInput from './AddressInput.jsx';

// PROTOTYPE — the control bar for Suggest-as-a-mode. It docks under the
// calendar/map (taking its own space, never covering the week): one row of
// controls, one status row saying what the reply will offer.
//
// With their booking link pasted in, the bar changes job: the length is
// theirs, one time is picked, and the button opens their page on that time.

const DUR = [30, 45, 60, 90];
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function linkProblem(their) {
  const name = BOOKING_NAMES[their.provider];
  switch (their.reason) {
    case 'not_a_link': return 'That doesn’t look like a booking link — paste one from Calendly or cal.com.';
    case 'unsupported_provider': return `Laze can’t read ${name || 'that kind of'} links yet — Calendly and cal.com work today.`;
    case 'needs_event_link': return 'That’s their profile page — paste the link to one meeting type (for example …/30min).';
    case 'event_type_not_found': return 'Couldn’t find that booking page — check the link.';
    default: return `Couldn’t read their ${name || 'booking'} page just now.`;
  }
}

export default function SuggestTray({ ghost, view, onClassic }) {
  const [open, setOpen] = useState(false); // message + reply panel
  const [tone, setTone] = useState('text');
  const [edited, setEdited] = useState(null); // user's own edits to the reply
  const [copied, setCopied] = useState(false);
  const [addrKey, setAddrKey] = useState(0); // remounts the address field to clear it
  const [linkText, setLinkText] = useState('');
  const [linkOpen, setLinkOpen] = useState(false); // phone: the link field takes the address field's place
  const linkInput = useRef(null);
  useEffect(() => { if (linkOpen) linkInput.current?.focus(); }, [linkOpen]);

  const { cfg, picked, suggested, hints, link, their } = ghost;
  const theirName = BOOKING_NAMES[their.provider] || 'booking';
  // their page decides the reply now — no draft to write
  const panelOpen = open && !link;

  // Until something is picked, the reply offers the dashed suggestions.
  const offered = picked.length ? picked : suggested;
  const offerSig = offered.map((s) => s.id).join(',');
  useEffect(() => setEdited(null), [offerSig, tone, cfg.them]);

  const draft = edited ?? buildDraft({ tone, slots: offered, them: cfg.them, cafe: ghost.cafe, missedAsk: ghost.missedAsk });

  async function copy() {
    try {
      await navigator.clipboard.writeText(draft);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
      track('suggest_draft_copied', { slots: offered.length, has_location: !!cfg.them, tone, surface: 'ghost' });
    } catch { /* clipboard blocked */ }
  }

  function tryLink(text) {
    if (!text.trim()) return;
    if (ghost.loadLink(text)) { setLinkText(''); setLinkOpen(false); }
  }
  // Booking on their page: step the one pick through the times that work for both.
  const inOrder = link ? [...ghost.slots].sort((a, b) => a.ms - b.ms) : [];
  const at = picked.length ? inOrder.findIndex((s) => s.id === picked[0].id) : -1;
  const step = (d) => { const s = inOrder[at + d]; if (s) ghost.toggle(s.id); };

  let status;
  if (link) {
    const demo = their.demoShiftDays && their.slots?.length
      ? ` (Local demo: these are their real times from the week of ${new Date(their.slots[0].realMs).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}.)`
      : '';
    if (their.status === 'loading') {
      status = <span className="g-status-text">Reading their open times…</span>;
    } else if (their.status === 'error') {
      status = (
        <>
          <span className="g-warn">{linkProblem(their)}</span>
          <button className="g-link" onClick={ghost.retryLink}>Try again</button>
          <a className="g-link" href={link.url} target="_blank" rel="noreferrer">Open their page ↗</a>
        </>
      );
    } else if (picked.length) {
      status = (
        <>
          <button className="g-step" onClick={() => step(-1)} disabled={at <= 0} aria-label="Earlier time" title="Earlier time">‹</button>
          <span className="g-chip" style={{ cursor: 'default' }}>✓ {picked[0].label}</span>
          <button className="g-step" onClick={() => step(1)} disabled={at < 0 || at >= inOrder.length - 1} aria-label="Later time" title="Later time">›</button>
          <span className="g-status-text g-wide">
            Open on both calendars{picked[0].detourMin > 5 ? ` · +${picked[0].detourMin}m detour` : ''} · their page takes it from here
          </span>
        </>
      );
    } else if (view === 'map') {
      status = <span className="g-status-text">Pick a time in Calendar view.</span>;
    } else if (!their.total) {
      status = <span className="g-status-text">Their page shows no open times in these days — try another week.{demo}</span>;
    } else if (!ghost.slots.length) {
      status = (
        <span className="g-status-text">
          They have {their.total} open time{their.total === 1 ? '' : 's'} here, but none fit your calendar.
          <span className="g-key" aria-hidden="true" /> marks when they’re open.{demo}
        </span>
      );
    } else {
      status = (
        <>
          <span className="g-status-text g-wide">
            Green is when you’re both free — {ghost.slots.length} of their {their.total} open times fit your calendar.
            Click one, then book it on their page. <span className="g-key" aria-hidden="true" /> = they’re open, you’re not.{demo}
          </span>
          <span className="g-status-text g-narrow">Green = you’re both free ({ghost.slots.length} of their {their.total}). Tap a time, then book.</span>
        </>
      );
    }
  } else if (their.status === 'error') {
    status = <span className="g-warn">{linkProblem(their)}</span>;
  } else if (picked.length) {
    status = (
      <>
        {picked.map((s) => (
          <button key={s.id} className="g-chip" onClick={() => ghost.toggle(s.id)} title="Remove this time">
            ✓ {s.chip}{s.detourMin > 5 ? ` · +${s.detourMin}m` : ''} <span aria-hidden="true">✕</span>
          </button>
        ))}
        <span className="g-status-text">
          {picked.length} picked
          {view === 'map' ? ' · add or change times in Calendar view' : ' · click green to add more · ✕ removes one'}
        </span>
        {picked.length > 1 && <button className="g-link" onClick={ghost.clearPicks}>Clear all</button>}
      </>
    );
  } else if (view === 'map') {
    status = (
      <>
        <span className="g-status-text g-wide">
          Times are picked in Calendar view.{' '}
          {cfg.them ? 'Picked times will show their detour here.' : 'Add where they are to see each time’s detour on this map.'}
        </span>
        <span className="g-status-text g-narrow">Pick times in Calendar view.</span>
      </>
    );
  } else if (!ghost.slots.length) {
    status = <span className="g-status-text">No open time in this range for a {cfg.duration}-minute meeting.</span>;
  } else {
    status = (
      <>
        <span className="g-status-text g-wide">
          Green is when you’re {ghost.rule}. Click it to add as many times as you like — until you do, the
          reply offers the {suggested.length} dashed suggestion{suggested.length === 1 ? '' : 's'}.
        </span>
        <span className="g-status-text g-narrow">Tap green to add times — the reply offers the dashed ones until you do.</span>
      </>
    );
  }

  return (
    <section className="g-tray suggest" aria-label="Suggest times">
      {panelOpen && (
        <div className="g-tray-panel">
          <div className="field">
            <label>Their message — optional, narrows to what they asked</label>
            <textarea
              value={cfg.msg}
              onChange={(e) => ghost.set({ msg: e.target.value })}
              placeholder={'"Why don\'t we do coffee Thursday afternoon?"'}
            />
            {hints && (hints.weekdays.length || hints.dates.length || hints.dayparts.length) ? (
              <div className="hint-chips">
                {hints.dates.map((d) => <span key={d}>asks: {d.slice(5).replace('-', '/')}</span>)}
                {hints.weekdays.map((w) => <span key={w}>asks: {WD[w]}</span>)}
                {hints.dayparts.map((p) => <span key={p}>{p}</span>)}
              </div>
            ) : null}
          </div>
          <div className="field">
            <label>
              Reply · {picked.length ? `your ${picked.length} pick${picked.length > 1 ? 's' : ''}` : 'the suggested times'}
            </label>
            <div className="tone-seg">
              <button className={tone === 'text' ? 'on' : ''} onClick={() => setTone('text')}>Text</button>
              <button className={tone === 'email' ? 'on' : ''} onClick={() => setTone('email')}>Email</button>
            </div>
            <textarea className="draft-box" value={draft} onChange={(e) => setEdited(e.target.value)} />
          </div>
        </div>
      )}

      <div className="g-tray-bar">
        <span className="g-tray-title">Find a time</span>
        {link ? (
          <span className="g-linked" title={link.url}>
            {theirName}{their.durationMin ? ` · ${their.durationMin} min` : ''}
            <button onClick={ghost.clearLink} aria-label="Remove their booking link" title="Remove their booking link">✕</button>
          </span>
        ) : (
          <>
            <div className="tone-seg g-seg" aria-label="Meeting length">
              {DUR.map((d) => (
                <button key={d} className={cfg.duration === d ? 'on' : ''} onClick={() => ghost.set({ duration: d })}>{d}m</button>
              ))}
            </div>
            <button
              className={`pill-btn g-narrow g-link-toggle${linkOpen ? ' on' : ''}`}
              onClick={() => setLinkOpen(!linkOpen)}
              aria-pressed={linkOpen}
              title="Paste their booking link"
            >Link</button>
          </>
        )}
        <div className={`g-tray-addr${linkOpen && !link ? ' g-wide' : ''}`}>
          {/* Shows a place carried over from "Meet here" (Offer several times
              instead); remounts when the place changes from outside. */}
          <AddressInput
            key={`${addrKey}-${cfg.them ? `${cfg.them.lat},${cfg.them.lng}` : ''}`}
            initial={cfg.them ? cfg.them.address || cfg.them.name : ''}
            dropUp
            placeholder="Where are they?"
            onSelect={(place) => ghost.set({ them: place })}
            ariaLabel="Their address or place (optional)"
          />
          {cfg.them && (
            <button className="g-addr-clear" onClick={() => { ghost.set({ them: null }); setAddrKey((k) => k + 1); }} aria-label="Clear their location">✕</button>
          )}
        </div>
        {!link && (
          <div className={`g-tray-link${linkOpen ? '' : ' g-wide'}`}>
            <input
              ref={linkInput}
              value={linkText}
              placeholder="Paste their booking link"
              aria-label="Their booking link (Calendly or cal.com)"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => {
                setLinkText(e.target.value);
                if (their.status === 'error') ghost.clearLink(); // the complaint was about the old text
              }}
              onPaste={(e) => {
                const text = e.clipboardData?.getData('text') || '';
                if (text.trim()) { e.preventDefault(); setLinkText(text.trim()); tryLink(text); }
              }}
              onKeyDown={(e) => { if (e.key === 'Enter') tryLink(linkText); }}
              onBlur={() => tryLink(linkText)}
            />
          </div>
        )}
        <div className="g-tray-actions">
          {!link && (
            <>
              <button className="g-link g-wide" onClick={onClassic} title="The same times as a list">List view</button>
              <button className="pill-btn" onClick={() => setOpen(!open)}>{open ? 'Hide reply' : 'Reply'}</button>
              <button className="pill-btn primary" onClick={copy}>{copied ? 'Copied ✓' : 'Copy reply'}</button>
            </>
          )}
          {link && (
            <a
              className="pill-btn primary"
              href={ghost.bookUrl(picked[0]) || link.url}
              target="_blank"
              rel="noreferrer"
              aria-disabled={!picked.length}
              title={picked.length ? `Opens their ${theirName} page on ${picked[0].label}` : 'Pick a time first'}
              onClick={() => track('booking_link_opened', { provider: their.provider, surface: 'ghost' })}
            >
              <span className="g-wide">Book on their page ↗</span><span className="g-narrow">Book ↗</span>
            </a>
          )}
          <button className="x-btn" onClick={ghost.exit} aria-label="Leave suggest mode" title="Leave suggest mode">✕</button>
        </div>
      </div>

      <div className="g-tray-status" aria-live="polite">
        {status}
        {!link && <button className="g-link g-narrow" onClick={onClassic}>List view</button>}
      </div>
    </section>
  );
}
