import React, { useState } from 'react';
import { backdrop } from '../lib/backdrop.js';
import { loadSettings, saveSettings, getState, resetToSnapshot } from '../lib/store.js';
import { connect, listCalendars, isConnected, serverAuthEnabled, serverLogin, serverLogout } from '../lib/google.js';
import { resetIdentity, track } from '../lib/analytics.js';
import { testRoutesKey } from '../lib/routes.js';
import { getPlaces, setBaseGeo, setVirtualDefault, addFavoriteGeo, removeFavorite } from '../lib/prefs.js';
import AddressInput from './AddressInput.jsx';

// What this device reports about itself — one screenshot of this line answers
// "which version are you on?" and most "the layout looks wrong on my phone"
// questions (screen vs. page size, and the notch / home-indicator insets).
function Diagnostics() {
  const probe = (h) => {
    const el = document.createElement('div');
    el.style.cssText = `position:fixed;top:0;left:0;width:0;height:${h};visibility:hidden;pointer-events:none`;
    document.body.appendChild(el);
    const v = Math.round(el.getBoundingClientRect().height);
    el.remove();
    return v;
  };
  const inset = (side) => probe(`env(safe-area-inset-${side}, 0px)`);
  const installed = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  return (
    <div style={{ marginTop: 16, fontSize: 11, color: 'var(--muted)', lineHeight: 1.5, wordBreak: 'break-word' }}>
      Laze v{__APP_VERSION__} · {installed ? 'home-screen app' : 'browser tab'} · screen {window.screen.width}×{window.screen.height} · page {window.innerWidth}×{window.innerHeight} · vh {probe('100vh')} · dvh {probe('100dvh')} · insets {inset('top')}/{inset('bottom')}
    </div>
  );
}

function BaseField({ kind, label, placeholder }) {
  const [, force] = useState(0);
  const cur = getPlaces()[kind];

  return (
    <div className="field">
      <label>{label}</label>
      <AddressInput
        placeholder={placeholder}
        initial={cur ? cur.address : ''}
        onSelect={(place) => { setBaseGeo(kind, place); force((n) => n + 1); }}
        ariaLabel={label}
      />
      {cur && (
        <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 4, display: 'flex', gap: 10, alignItems: 'center' }}>
          <span>✓ {cur.name} · {cur.hood}</span>
          <button
            style={{ all: 'unset', cursor: 'pointer', color: 'var(--alert)', fontSize: 11 }}
            onClick={() => { setBaseGeo(kind, null); force((n) => n + 1); }}
          >
            clear
          </button>
        </div>
      )}
    </div>
  );
}

function fmtClock(m) {
  let h = Math.floor(m / 60);
  const min = m % 60;
  const ap = h >= 12 ? 'pm' : 'am';
  h = h % 12 === 0 ? 12 : h % 12;
  return min ? `${h}:${String(min).padStart(2, '0')}${ap}` : `${h}${ap}`;
}
function minuteRange(from, to) {
  const out = [];
  for (let m = from; m <= to; m += 30) out.push(m);
  return out;
}

const CATS = [
  ['coffee', '☕ Coffee'],
  ['lunch', '🍽 Lunch'],
  ['dinner', '🌙 Dinner'],
];

function FavoritesEditor() {
  const [, force] = useState(0);
  const [name, setName] = useState('');
  const [cat, setCat] = useState('coffee');
  const [pending, setPending] = useState(null); // resolved place awaiting Add
  const [inputKey, setInputKey] = useState(0); // remounts AddressInput to clear it
  const favs = getPlaces().favorites;

  function add() {
    if (!pending) return;
    addFavoriteGeo({ name, category: cat, place: pending });
    setName('');
    setPending(null);
    setInputKey((k) => k + 1);
    force((n) => n + 1);
  }

  return (
    <div className="field">
      <label>Favorite spots — offered first when you find a time</label>
      {favs.map((f) => (
        <div className="fav-row" key={f.id}>
          <span>{CATS.find(([c]) => c === f.category)?.[1].split(' ')[0]} <b>{f.name}</b> <span style={{ color: 'var(--muted)' }}>· {f.hood}</span></span>
          <button className="x-btn" onClick={() => { removeFavorite(f.id); force((n) => n + 1); }} aria-label={`Remove ${f.name}`}>✕</button>
        </div>
      ))}
      <div className="field-row" style={{ marginTop: 6 }}>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (optional)" style={{ flex: 1 }} />
        <select value={cat} onChange={(e) => setCat(e.target.value)} style={{ width: 110 }}>
          {CATS.map(([c, l]) => <option key={c} value={c}>{l}</option>)}
        </select>
      </div>
      <div className="field-row" style={{ marginTop: 6, alignItems: 'flex-start' }}>
        <div style={{ flex: 1 }}>
          <AddressInput key={inputKey} placeholder="Search a place or address…" onSelect={setPending} ariaLabel="Favorite spot address" />
        </div>
        <button className="pill-btn" onClick={add} disabled={!pending}>＋ Add</button>
      </div>
      {pending && <div style={{ fontSize: 11.5, color: 'var(--ok)', marginTop: 4 }}>✓ {pending.name} · {pending.hood}</div>}
    </div>
  );
}

// When the deployed build ships app-level credentials, users never see or touch
// them — the panel is purely "connect your calendar + your places". The raw
// credential fields and GCP setup notes only render for self-hosters/dev.
const HAS_APP_CREDS = !!import.meta.env.VITE_GOOGLE_CLIENT_ID;

export default function SettingsModal({ onClose, onSync }) {
  const [s, setS] = useState(loadSettings);
  const [cals, setCals] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [keyTest, setKeyTest] = useState(null);
  const st = getState();

  async function doTestKey() {
    setKeyTest('testing');
    setKeyTest(await testRoutesKey(s.mapsKey.trim()));
  }

  function upd(patch) {
    const next = { ...s, ...patch };
    setS(next);
    saveSettings(next);
  }

  // Ends the saved sign-in (the session cookie), not just the synced copy:
  // "Clear synced data" alone leaves the session, so the next sync signs
  // straight back in. Reloading returns the app to its not-connected start.
  async function signOut() {
    setBusy(true);
    track('signed_out');
    await serverLogout();
    resetIdentity();
    resetToSnapshot();
    window.location.assign('/');
  }

  async function doConnect() {
    setErr(null);
    setBusy(true);
    try {
      if (serverAuthEnabled) {
        if (!isConnected()) {
          serverLogin(); // full-page redirect; we never return here
          return;
        }
      } else {
        await connect(s.clientId.trim());
      }
      const list = await listCalendars();
      setCals(list);
      if (!s.calendars) {
        // default: primary + the personal gmail if present
        upd({ calendars: list.filter((c) => c.primary || /gmail\.com$/.test(c.id)).map((c) => c.id) });
      }
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  function toggleCal(id) {
    const cur = new Set(s.calendars || []);
    cur.has(id) ? cur.delete(id) : cur.add(id);
    upd({ calendars: [...cur] });
  }

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <div className="modal" {...backdrop(onClose)}>
        <div className="modal-card" style={{ width: 'min(560px, 100%)' }} role="dialog" aria-label="Connections">
          <div className="modal-head">
            <h2>Connections</h2>
            <button className="x-btn" onClick={onClose} aria-label="Close">✕</button>
          </div>
          <div className="modal-col">
            {HAS_APP_CREDS && (
              <p style={{ margin: '0 0 14px', fontSize: 13.5, color: 'var(--ink-2)', lineHeight: 1.55 }}>
                Laze reads your Google Calendar (read-only) to map your week. Nothing is stored on a
                server — your events and places stay in this browser.
              </p>
            )}
            {!HAS_APP_CREDS && (
              <>
                <div className="field">
                  <label>Google OAuth Client ID — for live calendar</label>
                  <input
                    value={s.clientId}
                    onChange={(e) => upd({ clientId: e.target.value })}
                    placeholder="1234567890-xxxx.apps.googleusercontent.com"
                    autoComplete="off"
                  />
                </div>
                <div className="field">
                  <label>Google Maps Platform API key — for live drive times (optional)</label>
                  <div className="field-row" style={{ alignItems: 'center' }}>
                    <input
                      value={s.mapsKey}
                      onChange={(e) => { upd({ mapsKey: e.target.value }); setKeyTest(null); }}
                      placeholder="AIza…"
                      autoComplete="off"
                      style={{ flex: 1 }}
                    />
                    <button className="pill-btn" onClick={doTestKey} disabled={!s.mapsKey.trim() || keyTest === 'testing'}>
                      {keyTest === 'testing' ? 'Testing…' : 'Test key'}
                    </button>
                  </div>
                  {keyTest && keyTest !== 'testing' && (
                    <div style={{ fontSize: 12.5, marginTop: 6, color: keyTest.ok ? 'var(--ok)' : 'var(--alert)' }}>
                      {keyTest.ok ? `✓ Routes API working — ${keyTest.detail}` : `✕ ${keyTest.detail}`}
                    </div>
                  )}
                </div>
              </>
            )}
            <div style={{ borderTop: '1px solid var(--hairline)', margin: '4px 0 14px', paddingTop: 14 }}>
              <BaseField kind="home" label="Home base — routing anchor + where virtual calls default" placeholder="905 California St, San Francisco" />
              <BaseField kind="office" label="Office" placeholder="Your office address" />
              <div className="field">
                <label>Show virtual meetings on the map by default at</label>
                <select
                  defaultValue={getPlaces().virtualDefault}
                  onChange={(e) => setVirtualDefault(e.target.value)}
                >
                  <option value="none">Don't place them (per-event only)</option>
                  <option value="home" disabled={!getPlaces().home}>Home</option>
                  <option value="office" disabled={!getPlaces().office}>Office</option>
                </select>
              </div>
              <FavoritesEditor />
            </div>

            <div className="field">
              <label>Working hours — only times inside these are offered</label>
              <div className="field-row" style={{ alignItems: 'center', gap: 8 }}>
                <select value={s.workStart} onChange={(e) => upd({ workStart: +e.target.value })} style={{ flex: 1 }}>
                  {minuteRange(5 * 60, 12 * 60).map((m) => <option key={m} value={m}>{fmtClock(m)}</option>)}
                </select>
                <span style={{ color: 'var(--muted)', fontSize: 13 }}>to</span>
                <select value={s.workEnd} onChange={(e) => upd({ workEnd: +e.target.value })} style={{ flex: 1 }}>
                  {minuteRange(12 * 60, 23 * 60 + 30).map((m) => <option key={m} value={m}>{fmtClock(m)}</option>)}
                </select>
              </div>
            </div>

            <div className="field">
              <label>Buffer between meetings — kept free on both sides</label>
              <select value={s.bufferMin} onChange={(e) => upd({ bufferMin: +e.target.value })}>
                {[0, 10, 15, 20, 30, 45, 60].map((m) => (
                  <option key={m} value={m}>{m === 0 ? 'No buffer' : `${m} min`}</option>
                ))}
              </select>
            </div>

            <div className="field">
              <label>Display timezone</label>
              <select value={s.tz} onChange={(e) => upd({ tz: e.target.value })}>
                {!['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles'].includes(s.tz) && (
                  <option value={s.tz}>{s.tz.split('/').pop().replace(/_/g, ' ')} (device)</option>
                )}
                <option value="America/New_York">Eastern</option>
                <option value="America/Chicago">Central</option>
                <option value="America/Denver">Mountain</option>
                <option value="America/Los_Angeles">Pacific</option>
              </select>
            </div>

            <div className="copy-row" style={{ flexWrap: 'wrap' }}>
              <button className="pill-btn primary" onClick={doConnect} disabled={busy || !s.clientId.trim()}>
                {busy ? 'Connecting…' : isConnected() ? 'Reconnect Google' : 'Connect Google'}
              </button>
              <button
                className="pill-btn"
                onClick={() => onSync(s)}
                disabled={!isConnected() || st.syncing}
              >
                {st.syncing ? 'Syncing…' : 'Sync now'}
              </button>
              {st.source === 'live' && (
                <button className="pill-btn" onClick={resetToSnapshot}>
                  {HAS_APP_CREDS ? 'Clear synced data' : 'Back to snapshot'}
                </button>
              )}
              {serverAuthEnabled && (isConnected() || st.source === 'live') && (
                <button className="pill-btn" onClick={signOut} disabled={busy} title="Disconnects Google on this device and clears the synced calendar">
                  Sign out
                </button>
              )}
            </div>
            {err && (
              <div style={{ color: 'var(--alert)', fontSize: 13, marginTop: 10 }}>
                {err}
                {/popup/i.test(err) && (
                  <div style={{ color: 'var(--muted)', marginTop: 4 }}>
                    This embedded preview blocks sign-in popups — open <b>http://localhost:5174</b> in your regular
                    browser (Chrome/Safari) and connect there. Everything else works in both.
                  </div>
                )}
              </div>
            )}
            {st.error && <div style={{ color: 'var(--alert)', fontSize: 13, marginTop: 10 }}>{st.error}</div>}

            {cals && (
              <div className="field" style={{ marginTop: 14 }}>
                <label>Calendars to include</label>
                {cals.map((c) => (
                  <div key={c.id} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '3px 0', fontSize: 13 }}>
                    <input
                      type="checkbox"
                      id={`cal-${c.id}`}
                      checked={(s.calendars || []).includes(c.id)}
                      onChange={() => toggleCal(c.id)}
                    />
                    <label htmlFor={`cal-${c.id}`} style={{ all: 'unset', cursor: 'pointer' }}>{c.label}</label>
                  </div>
                ))}
              </div>
            )}

            {!HAS_APP_CREDS && (
              <div style={{ borderTop: '1px solid var(--hairline)', marginTop: 16, paddingTop: 12, fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.6 }}>
                <b style={{ color: 'var(--ink)' }}>One-time setup</b> (≈5 min, see README for detail):
                <ol style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                  <li>console.cloud.google.com → new project → enable <b>Google Calendar API</b> (+ <b>Routes API</b> for drive times)</li>
                  <li>OAuth consent screen → External → add yourself as a test user</li>
                  <li>Credentials → OAuth Client ID → Web app → authorized JS origin <code>http://localhost:5174</code></li>
                  <li>Paste the Client ID (and an API key) above, Connect, then Sync</li>
                </ol>
                Tokens stay in this browser; scope is read-only.
              </div>
            )}
            <Diagnostics />
          </div>
        </div>
      </div>
    </>
  );
}
