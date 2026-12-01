import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { BOSS_EPITHET, VICTORY_DETAIL, VICTORY_TITLE } from '../../../shared/boss';
import { MAP } from '../../../shared/mapData';
import type { BossReplay, ReplaySummary } from '../../../shared/replay';
import { REPLAY_FILE_EXTENSION } from '../../../shared/replayCodec';
import { ReplayScene, replayHud, type ReplayHud } from '../game/ReplayScene';
import { DAMAGED_REPLAY, parseReplayFile, readReplayDiskFile, readReplayResponse } from '../game/replay/replayFile';
import { useSession } from '../session';
import '../styles/replays.css';

const time = (ms: number) => `${Math.floor(ms / 60000)}:${Math.floor(ms / 1000 % 60).toString().padStart(2, '0')}`;
const outcomes = { victory: 'Boss defeated', reset: 'Encounter reset', limit: 'Recording limit reached' };
const SPEEDS = [0.25, 0.5, 1, 2] as const;
const SKIP_MS = 5000;
/** The title card's length in pages.css (title-card-boss / title-card-victory). */
const TITLE_MS = 4100;

const REPLAY_ID = /^[1-9][0-9]{0,17}$/;
/** What the server accepts as a player filter: part of a username. */
const PLAYER_FILTER = /^[A-Za-z0-9]{1,20}$/;

async function fetchOk(url: string, signal: AbortSignal): Promise<Response> {
  const response = await fetch(url, { signal, credentials: 'same-origin' });
  if (!response.ok) throw new Error(response.status === 401 ? 'Please log in to view replays.' : 'Unable to load this replay. It may have expired; refresh the list.');
  return response;
}

/** A recording from the server, checked as strictly as a file from disk. */
async function fetchReplay(id: string, signal: AbortSignal): Promise<BossReplay> {
  const response = await fetchOk(`/api/replays/${encodeURIComponent(id)}`, signal);
  try {
    return await parseReplayFile(await readReplayResponse(response));
  } catch {
    if (signal.aborted) throw new Error('');
    throw new Error(DAMAGED_REPLAY);
  }
}

/** Only fixed fields of the expected types are kept from the list. */
function cleanSummaries(data: unknown): ReplaySummary[] {
  if (!Array.isArray(data)) return [];
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  return data.slice(0, 100).flatMap((row: unknown): ReplaySummary[] => {
    if (typeof row !== 'object' || row === null) return [];
    const r = row as Record<string, unknown>;
    const id = text(r.id);
    const outcome = r.outcome === 'victory' || r.outcome === 'reset' || r.outcome === 'limit' ? r.outcome : null;
    if (!REPLAY_ID.test(id) || !outcome) return [];
    return [{
      id, outcome,
      startedAt: text(r.startedAt),
      durationMs: typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) ? r.durationMs : 0,
      bossName: text(r.bossName).slice(0, 60),
      participants: Array.isArray(r.participants) ? r.participants.filter((n): n is string => typeof n === 'string').slice(0, 24) : [],
      deletesAt: text(r.deletesAt),
    }];
  });
}

/** "Deleted in 5h", counted up to the next hour. */
function deletesIn(deletesAt: string): string {
  const left = Date.parse(deletesAt) - Date.now();
  if (!Number.isFinite(left)) return '';
  if (left < 60 * 60 * 1000) return 'Deleted within the hour';
  return `Deleted in ${Math.ceil(left / (60 * 60 * 1000))}h`;
}

interface Title { kind: 'boss' | 'victory'; at: number }

function BossBar({ boss }: { boss: NonNullable<ReplayHud['boss']> }) {
  const stance = boss.stunned ? boss.stun : boss.stance;
  return (
    <div className={`boss-hud replay-boss${boss.phase === 2 ? ' boss-hud--phase2' : ''}`} role="group" aria-label={`${boss.name}, ${Math.round(boss.share)} percent health`}>
      <p className="boss-hud__name">
        <span>{boss.name}</span>
        {boss.fighters >= 2 && <small className="boss-hud__fighters">{boss.fighters} fighters</small>}
      </p>
      <div className="boss-hud__track">
        <span className="boss-hud__chip" style={{ width: `${boss.share}%` }} />
        <span className="boss-hud__fill" style={{ width: `${boss.share}%` }} />
      </div>
      <div className={`boss-hud__stance${boss.stunned ? ' boss-hud__stance--broken' : ''}`} title="Stance">
        <span className="boss-hud__stance-fill" style={{ width: `${stance}%` }} />
      </div>
    </div>
  );
}

function Viewer({ replay, backTo, downloadId, onBack }: { replay: BossReplay; backTo: string; downloadId?: string; onBack?: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const plates = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<ReplayScene | null>(null);
  const position = useRef(0);
  const running = useRef(false);
  const rate = useRef(1);
  const [ms, setMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [follow, setFollow] = useState(replay.participants[0]?.id ?? 0);
  const [title, setTitle] = useState<Title | null>(null);

  useEffect(() => {
    if (!host.current || !plates.current) return;
    let scene: ReplayScene;
    try {
      scene = new ReplayScene(host.current, plates.current, replay);
    } catch {
      setError('The replay viewer needs WebGL. Try turning on hardware acceleration in your browser.');
      return;
    }
    sceneRef.current = scene;
    scene.setFollow(replay.participants[0]?.id ?? 0);
    scene.onTitle = (kind, at) => setTitle({ kind, at });
    let stopped = false;
    let loaded = false;
    let frame = 0;
    let previous = performance.now();
    let lastUi = 0;
    void scene.load().then(() => {
      if (stopped) return;
      loaded = true;
      setReady(true);
      // Start playing at once: the fight is what the page is for.
      running.current = true;
      setPlaying(true);
    }).catch(() => {
      if (!stopped) setError('Some replay models could not load. Reload this page to try again.');
    });
    const draw = (now: number) => {
      if (stopped) return;
      if (loaded && running.current) {
        position.current = Math.min(replay.durationMs, position.current + Math.min(now - previous, 100) * rate.current);
        if (position.current >= replay.durationMs) {
          running.current = false;
          setPlaying(false);
          scene.pauseSound();
        }
      }
      previous = now;
      scene.draw(position.current, running.current, rate.current);
      if (now - lastUi > 100) {
        setMs(position.current);
        lastUi = now;
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
      sceneRef.current = null;
      scene.dispose();
    };
  }, [replay]);

  const seek = useCallback((to: number) => {
    position.current = Math.max(0, Math.min(replay.durationMs, to));
    setMs(position.current);
    setTitle(null);
    sceneRef.current?.pauseSound();
  }, [replay.durationMs]);

  const toggle = useCallback(() => {
    if (!ready) return;
    if (position.current >= replay.durationMs) seek(0);
    running.current = !running.current;
    setPlaying(running.current);
    if (!running.current) sceneRef.current?.pauseSound();
  }, [ready, replay.durationMs, seek]);

  const changeSpeed = (value: number) => {
    rate.current = value;
    setSpeed(value);
    sceneRef.current?.pauseSound();
  };

  // Space plays and pauses, the arrow keys skip, as in a video player.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA')) {
        if (!(target instanceof HTMLInputElement && target.type === 'range')) return;
      }
      if (event.key === ' ' || event.key === 'k') {
        event.preventDefault();
        toggle();
      } else if (event.key === 'ArrowLeft' || event.key === 'j') {
        event.preventDefault();
        seek(position.current - SKIP_MS);
      } else if (event.key === 'ArrowRight' || event.key === 'l') {
        event.preventDefault();
        seek(position.current + SKIP_MS);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [seek, toggle]);

  // A controller's left and right on the timeline skip, like the arrow keys.
  const timeline = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const element = timeline.current;
    if (!element) return;
    const onAdjust = (event: Event) => {
      event.preventDefault();
      seek(position.current + (event as CustomEvent<{ step: number }>).detail.step * SKIP_MS);
    };
    element.addEventListener('padadjust', onAdjust);
    return () => element.removeEventListener('padadjust', onAdjust);
  }, [seek]);

  const hud = useMemo(() => replayHud(replay, ms), [replay, ms]);
  const showTitle = title && ms >= title.at && ms - title.at < TITLE_MS ? title : null;
  const ended = ms >= replay.durationMs;

  return (
    <section className="replay-viewer" aria-label="Boss replay viewer">
      <header className="replay-viewer__bar">
        <Link className="btn btn--ghost btn--small" to={backTo} onClick={onBack} data-pad-back>All replays</Link>
        <div className="replay-viewer__title">
          <h1>{replay.bossName}</h1>
          <p>{outcomes[replay.outcome]} · {new Date(replay.startedAt).toLocaleString()} · {replay.participants.map((p) => p.username).join(', ')}</p>
        </div>
        <label className="replay-viewer__camera">Camera
          <select value={follow} onChange={(event) => {
            const id = Number(event.target.value);
            setFollow(id);
            sceneRef.current?.setFollow(id);
          }}>
            {replay.participants.map((p) => <option key={p.id} value={p.id}>Follow {p.username}</option>)}
            <option value={0}>Free camera</option>
          </select>
        </label>
        {downloadId && REPLAY_ID.test(downloadId) && (
          <a className="btn btn--ghost btn--small" href={`/api/replays/${downloadId}/download`} download>Download</a>
        )}
      </header>

      <div className={`replay-stage${playing ? '' : ' replay-stage--paused'}`} ref={host}>
        <div className="game__plates replay-plates" ref={plates} />
        <div className="replay-party" aria-label="Fighters">
          {hud.players.map((p) => (
            <div key={p.id} className={`replay-party__row${p.dead ? ' replay-party__row--dead' : ''}${p.present ? '' : ' replay-party__row--away'}${p.id === follow ? ' replay-party__row--followed' : ''}`}>
              <span className="replay-party__name">{p.name}{p.dead ? ' · Fallen' : ''}</span>
              <span className="replay-party__track"><span style={{ width: `${Math.min(100, (p.health / Math.max(1, p.maxHealth)) * 100)}%` }} /></span>
            </div>
          ))}
        </div>
        {hud.boss && !hud.boss.dead && <BossBar boss={hud.boss} />}
        {showTitle && (
          <div key={showTitle.at} className={`title-card title-card--${showTitle.kind}`} role="status" aria-live="polite"
            style={{ animationDelay: `${-(ms - showTitle.at) / 1000}s`, animationPlayState: 'paused' }}>
            <strong className="title-card__title">{showTitle.kind === 'boss' ? replay.bossName : VICTORY_TITLE}</strong>
            <span className="title-card__rule" aria-hidden="true" />
            <small className="title-card__subtitle">{showTitle.kind === 'boss' ? BOSS_EPITHET : `${replay.bossName} ${VICTORY_DETAIL}`}</small>
          </div>
        )}
        {(error || !ready) && (
          <div className="replay-stage__notice" role={error ? 'alert' : 'status'}>
            {error || 'Loading the arena and fighters…'}
          </div>
        )}
        {replay.mapVersion !== MAP.version && ready && <p className="replay-stage__note" role="status">This fight used an older map. The scenery may differ.</p>}
      </div>

      <div className="replay-transport">
        <button type="button" className="btn btn--primary btn--small replay-transport__play" disabled={!ready} onClick={toggle} data-pad-default>
          {playing ? 'Pause' : ended ? 'Watch again' : 'Play'}
        </button>
        <button type="button" className="btn btn--ghost btn--small" disabled={!ready} onClick={() => seek(position.current - SKIP_MS)} aria-label="Back 5 seconds">−5s</button>
        <button type="button" className="btn btn--ghost btn--small" disabled={!ready} onClick={() => seek(position.current + SKIP_MS)} aria-label="Forward 5 seconds">+5s</button>
        <output className="replay-transport__time">{time(ms)} / {time(replay.durationMs)}</output>
        <input ref={timeline} className="replay-transport__timeline" aria-label="Replay timeline" type="range" min={0} max={replay.durationMs} step={100}
          value={ms} disabled={!ready} data-pad-adjust onChange={(event) => seek(Number(event.target.value))} />
        <div className="replay-transport__speeds" role="group" aria-label="Playback speed">
          {SPEEDS.map((value) => (
            <button key={value} type="button" className={`replay-speed${speed === value ? ' replay-speed--on' : ''}`} aria-pressed={speed === value}
              onClick={() => changeSpeed(value)}>{value}×</button>
          ))}
        </div>
      </div>
      <p className="replay-viewer__hint">Drag to turn the camera, scroll to zoom. Space plays or pauses, arrow keys skip 5 seconds.</p>
    </section>
  );
}

export default function ReplaysPage() {
  const [params, setParams] = useSearchParams();
  const { user } = useSession();
  const rawId = params.get('id');
  const id = rawId && REPLAY_ID.test(rawId) ? rawId : null;
  const scope = params.get('scope') === 'all' ? 'all' : 'mine';
  const player = (params.get('player') ?? '').slice(0, 20);
  const filter = scope === 'all' && PLAYER_FILTER.test(player.trim()) ? player.trim() : '';
  const listParams = new URLSearchParams();
  if (scope === 'all') listParams.set('scope', 'all');
  if (scope === 'all' && player) listParams.set('player', player);
  const listUrl = `/replays${listParams.size ? `?${listParams}` : ''}`;
  const [list, setList] = useState<ReplaySummary[]>([]);
  const [replay, setReplay] = useState<BossReplay | null>(null);
  const [local, setLocal] = useState<{ replay: BossReplay; key: number } | null>(null);
  const [fileError, setFileError] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(''); setReplay(null);
    const load = async () => {
      if (rawId && !id) throw new Error('Invalid replay id.');
      if (id) {
        const data = await fetchReplay(id, controller.signal);
        if (!controller.signal.aborted) setReplay(data);
      } else {
        const query = new URLSearchParams({ scope });
        if (filter) query.set('player', filter);
        const response = await fetchOk(`/api/replays?${query}`, controller.signal);
        const data = cleanSummaries(await response.json());
        if (!controller.signal.aborted) setList(data);
      }
    };
    void load().catch((e: Error) => { if (!controller.signal.aborted) setError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [id, rawId, refresh, scope, filter, user?.username]);
  const badFilter = scope === 'all' && player.trim() !== '' && !filter;

  // A replay file from this computer. It is read here and never uploaded.
  const openFile = async (file: File | undefined) => {
    setFileError('');
    if (!file) return;
    try {
      const opened = await readReplayDiskFile(file);
      setLocal({ replay: opened, key: Date.now() });
    } catch {
      setFileError(DAMAGED_REPLAY);
    }
  };

  if (local) {
    return <div className="page replays-page replays-page--viewer">
      <Viewer key={local.key} replay={local.replay} backTo={listUrl} onBack={() => setLocal(null)} />
    </div>;
  }

  if (rawId) {
    return <div className="page replays-page replays-page--viewer">
      {loading && <p className="replay-viewer__status" role="status">Loading the replay…</p>}
      {error && <div className="replay-viewer__status" role="alert">
        <p>{error}</p>
        <Link className="btn btn--ghost btn--small" to={listUrl}>Back to replays</Link>
      </div>}
      {replay && id && <Viewer key={id} replay={replay} backTo={listUrl} downloadId={id} />}
    </div>;
  }

  return <div className="page replays-page">
    <h1>Boss Replays</h1>
    <p>Watch recent fights with Hartlof The Bull. A fight is saved when the boss falls or the fight resets. Replays are deleted after 24 hours, so download any you want to keep.</p>
    <div className="replay-controls">
      <label>Show fights <select value={scope} onChange={(e) => {
        setParams(e.target.value === 'all' ? { scope: 'all' } : {});
      }}><option value="mine">My fights</option><option value="all">All players</option></select></label>
      {scope === 'all' && <label>Filter by player <input type="search" maxLength={20} placeholder="Enter a username"
        value={player} onChange={(e) => {
          const next = new URLSearchParams({ scope: 'all' });
          if (e.target.value) next.set('player', e.target.value.slice(0, 20));
          setParams(next, { replace: true });
        }} /></label>}
      <button className="btn btn--ghost btn--small" onClick={() => setRefresh((n) => n + 1)}>Refresh</button>
      <label className="btn btn--ghost btn--small replay-open">Open replay file
        <input type="file" accept={REPLAY_FILE_EXTENSION} onChange={(e) => {
          const input = e.currentTarget;
          void openFile(input.files?.[0]).finally(() => { input.value = ''; });
        }} />
      </label>
      <Link className="btn btn--ghost btn--small" to="/play">Return to game</Link>
    </div>
    {fileError && <p role="alert">{fileError}</p>}
    {badFilter && <p role="alert">Usernames use only letters and numbers.</p>}
    {loading && <p role="status">Loading replays…</p>}
    {error && <p role="alert">{error}</p>}
    {!loading && !error && !badFilter && (list.length ? <div className="replay-list">{list.map((item) =>
      <div className="replay-card" key={item.id}>
        <Link className="replay-card__watch" to={`${listUrl}${listParams.size ? '&' : '?'}id=${item.id}`}>
          <strong>{item.bossName} · {outcomes[item.outcome]}</strong>
          <span>{new Date(item.startedAt).toLocaleString()} · {time(item.durationMs)}</span>
          <span>{item.participants.join(', ')}</span>
        </Link>
        <div className="replay-card__foot">
          <small>{deletesIn(item.deletesAt)}</small>
          <a className="replay-card__download" href={`/api/replays/${item.id}/download`} download>Download</a>
        </div>
      </div>)}</div> : <p>{scope === 'mine'
        ? 'No saved fights include you yet. Challenge Hartlof The Bull, or choose All players to watch other fights.'
        : filter ? 'No saved fights match that player. Try another username or clear the search.'
        : 'No boss fights have been recorded yet. Challenge Hartlof The Bull, then come back once the fight ends.'}</p>)}
  </div>;
}
