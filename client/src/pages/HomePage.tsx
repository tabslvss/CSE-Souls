import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type LeaderboardEntry, type RealmStatus } from '../api';
import { artUrl } from '../art';
import { CLASSES, type ClassId } from '../../../shared/classes';
import { Avatar } from '../components/Avatar';
import { Icon } from '../components/Icon';
import { ControlsList, HudPreview } from '../components/Hud';
import { Divider, Panel, Reveal, SectionHeading } from '../components/Ornaments';
import { HeroScene } from '../scene/HeroScene';
import { Vignette, type VignetteKind } from '../scene/Vignette';
import { timeOfDayName, worldPhase } from '../scene/worldClock';
import { useSession } from '../session';
import { PadHints, type PadHint } from '../ui/PadHints';
import '../styles/map-demo.css';

const HINTS: PadHint[] = [
  { button: 'dpad', label: 'Move' },
  { button: 'confirm', label: 'Select' },
  { button: 'scroll', label: 'Scroll' },
];

/**
 * The cards that describe the game are stops for the controller's highlight, so moving down the
 * page walks through them instead of jumping past them to the next button. They are made into
 * items here because the shared Reveal wrapper takes no extra attributes.
 */
const CONTENT_STOPS = '.class-tile, .area, .boss__text, .features > li, .gameplay__panel';

const CLASS_ICONS: Record<ClassId, string> = {
  juggernaut: 'battle-axe',
  duelist: 'katana',
  arcanist: 'wizard-staff',
  ranger: 'bow-arrow',
};

/** What each class card's screenshot shows (src/art/class-*.webp, taken in the game with capture-lab.html). */
const CLASS_SHOT_ALT: Record<ClassId, string> = {
  juggernaut: 'A bearded Juggernaut raising his war hammer for a heavy attack below the stag statue, runes glowing at his feet',
  duelist: 'A Duelist slashing with his katana in a wide stance on the lantern-lit road',
  arcanist: 'A hooded Mage charging the Binary Lance, rings of glowing digits before her staff, by the obelisk',
  ranger: 'A hooded Ranger drawing her longbow, a ring of glyphs gathering at the arrow, by a ruined tower',
};

/** The demo's four places, south to north along the one road. The pictures are the closest of the site's paintings. */
const AREAS: Array<{ kind: VignetteKind; name: string; text: string; art: string }> = [
  {
    kind: 'throne',
    name: "Wanderer's Hearth",
    text: 'Every journey starts here: a ring of old columns round a Binary Grace, at the edge of the woods.',
    art: 'land-throne',
  },
  {
    kind: 'forest',
    name: 'Whispering Woods',
    text: 'A lantern-lit road through dark woods, with clearings full of dead servers, carved obelisks and hungry wolves.',
    art: 'land-forest',
  },
  {
    kind: 'citadel',
    name: 'Mistgate',
    text: 'The road ends at a wall of golden mist. Step through, and there is no way back but victory.',
    art: 'land-citadel',
  },
  {
    kind: 'graveyard',
    name: "Hartlof's Arena",
    text: 'Hartlof The Bull, Professor of the Binary Arts, waits inside. Bring friends: the more of you, the harder it fights.',
    art: 'land-graveyard',
  },
];

const ATTACKS = [
  ['Gravity Well', 'It drags everyone in close, then the ground bursts. Sprint out of the pull.'],
  ['Binary Rain', 'Glowing digits fall on every fighter. Keep moving and they miss.'],
  ['Stack Overflow', 'Late in the fight it leaps into the sky and crashes down on one player.'],
];

const FEATURES = [
  ['Binary Dust', 'Kill enemies and animals to collect Binary Dust, then spend it to raise your stats at a Binary Grace.'],
  ['Binary Graces', 'Golden lights along the road and in the clearings. Sit down at one to heal, level up or load another save. Open the map anywhere to travel to the graces you have found.'],
  ['Free sprinting', 'Run as far as you like in the woods. Only inside the boss arena does sprinting cost stamina.'],
  ['Heavy attacks', 'Every weapon has a heavy attack of binary magic. Hold the button to charge it.'],
  ['Healing potions', 'You carry three. Refill them by resting at a Binary Grace.'],
  ['Play together', 'Everyone online is in the same world, in real time.'],
];

function useServerStats(): RealmStatus | null {
  const [status, setStatus] = useState<RealmStatus | null>(null);
  useEffect(() => {
    let active = true;
    const load = () =>
      api.realm().then(
        (result) => active && setStatus(result),
        () => undefined,
      );
    void load();
    const timer = window.setInterval(load, 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);
  return status;
}

function StatsStrip() {
  const status = useServerStats();
  const [timeOfDay, setTimeOfDay] = useState(() => timeOfDayName(worldPhase()));
  useEffect(() => {
    const timer = window.setInterval(() => setTimeOfDay(timeOfDayName(worldPhase())), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <dl className="stats-strip">
      <div>
        <dt>In-game time</dt>
        <dd>{timeOfDay}</dd>
      </div>
      <div>
        <dt>Players online</dt>
        <dd>{status ? status.online.toLocaleString() : '–'}</dd>
      </div>
      <div>
        <dt>Registered players</dt>
        <dd>{status ? status.registered.toLocaleString() : '–'}</dd>
      </div>
      <div>
        <dt>Boss kills</dt>
        <dd>{status ? status.bossKills.toLocaleString() : '–'}</dd>
      </div>
    </dl>
  );
}

function TopPlayers() {
  const [entries, setEntries] = useState<LeaderboardEntry[] | null>(null);
  useEffect(() => {
    api.leaderboard('boss_kills', 5, 0).then(
      (result) => setEntries(result.entries),
      () => setEntries([]),
    );
  }, []);

  if (entries === null) return <p className="muted center">Loading…</p>;
  if (entries.length === 0) {
    return <p className="muted center">No players yet. You could be the first.</p>;
  }
  return (
    <ol className="top-list">
      {entries.map((entry) => (
        <li key={entry.username}>
          <span className="top-list__rank">{entry.rank}</span>
          <Avatar url={entry.avatarUrl} name={entry.username} size={40} />
          <Link to={`/players/${entry.username}`} className="top-list__name">{entry.username}</Link>
          <span className="top-list__stat">
            {entry.bossKills.toLocaleString()} <small>boss kills</small>
          </span>
          <span className="top-list__stat top-list__stat--optional">Level {entry.level}</span>
        </li>
      ))}
    </ol>
  );
}

export function HomePage() {
  const { user } = useSession();
  const logo = artUrl('logo');
  const page = useRef<HTMLDivElement>(null);

  useEffect(() => {
    page.current?.querySelectorAll(CONTENT_STOPS).forEach((element) => element.setAttribute('data-pad-item', ''));
  }, []);

  return (
    <div ref={page} className="home">
      <section className="hero">
        <HeroScene className="hero__scene" />
        <div className="hero__veil" />
        <div className="hero__content">
          <p className="eyebrow hero__eyebrow">A co-op dark fantasy RPG you play in your browser</p>
          {logo ? (
            <h1 className="hero__logo"><img src={logo} alt="CSE Souls" /></h1>
          ) : (
            <h1 className="hero__title"><span>CSE Souls</span></h1>
          )}
          <Divider className="hero__divider" />
          <p className="hero__tagline">
            Run the dark woods, level up, and bring down Hartlof The Bull with everyone online.
          </p>
          <div className="hero__actions">
            {user ? (
              <>
                <Link className="btn btn--primary btn--large" to="/play" data-pad-default>Play Now</Link>
                <Link className="btn btn--large" to="/character">My Character</Link>
              </>
            ) : (
              <>
                <Link className="btn btn--primary btn--large" to="/register" data-pad-default>Create Account</Link>
                <Link className="btn btn--large" to="/login">Log In</Link>
              </>
            )}
          </div>
        </div>
        <StatsStrip />
      </section>

      <section className="section">
        <SectionHeading eyebrow="Classes" title="Choose how you fight">
          Four classes, each with its own weapon and starting stats. Customize how yours looks.
        </SectionHeading>
        <ul className="classes">
          {CLASSES.map((item, index) => (
            <Reveal as="li" key={item.id} delay={index * 70} className="class-tile">
              {artUrl(`class-${item.id}`) ? (
                <img
                  className="class-tile__art"
                  src={artUrl(`class-${item.id}`)}
                  alt={CLASS_SHOT_ALT[item.id]}
                  loading="lazy"
                />
              ) : (
                <span className="class-tile__icon"><Icon name={CLASS_ICONS[item.id]} /></span>
              )}
              <h3>{item.name}</h3>
              <p className="class-tile__weapon">{item.weaponType}</p>
              <p>{item.summary}</p>
            </Reveal>
          ))}
        </ul>
      </section>

      <section className="section section--world">
        <SectionHeading eyebrow="The World" title="One road. One boss.">
          A small wood with one straight road north, shared with every player online.
        </SectionHeading>
        <ol className="areas areas--four">
          {AREAS.map((area, index) => (
            <Reveal as="li" key={area.kind} delay={index * 70} className="area">
              <Vignette kind={area.kind} art={area.art} />
              <span className="area__number">{index + 1}</span>
              <div className="area__caption">
                <h3>{area.name}</h3>
                <p>{area.text}</p>
              </div>
            </Reveal>
          ))}
        </ol>
      </section>

      <section className="section section--boss">
        <div className="boss">
          <Reveal className="boss__art">
            <span className="vignette">
              {artUrl('boss-hartlof') ? (
                <img
                  className="boss__shot"
                  src={artUrl('boss-hartlof')}
                  alt="Hartlof The Bull lowering its horns to charge in its arena, crowned with glowing binary digits, towering over a player with a katana"
                  loading="lazy"
                />
              ) : null}
            </span>
          </Reveal>
          <Reveal className="boss__text">
            <p className="eyebrow">The Final Boss</p>
            <h2>Hartlof The Bull</h2>
            <p className="lede">
              Professor of the Binary Arts: a huge black bull with glowing horns and a crown of
              spinning digits. Walk through the golden mist to face it. Every player inside the
              arena fights it together, and each one makes it tougher. When it falls, it comes back
              one minute later.
            </p>
            <ul className="attacks">
              {ATTACKS.map(([name, text]) => (
                <li key={name}>
                  <strong>{name}</strong>
                  <span>{text}</span>
                </li>
              ))}
            </ul>
            <p className="boss__warning">At half health it rears up, and new attacks begin.</p>
          </Reveal>
        </div>
        <Reveal className="bossbar">
          <p className="bossbar__name">Hartlof The Bull</p>
          <div className="bossbar__track"><span /></div>
        </Reveal>
      </section>

      <section className="section">
        <SectionHeading eyebrow="Gameplay" title="How it plays">
          The game is still in development. Right now you can create a character, explore the world with
          other players, hunt its animals for Binary Dust and open chests.
        </SectionHeading>
        <div className="gameplay">
          <Reveal>
            <ul className="features">
              {FEATURES.map(([name, text]) => (
                <li key={name}>
                  <h3>{name}</h3>
                  <p>{text}</p>
                </li>
              ))}
            </ul>
          </Reveal>
          <Reveal>
            <Panel className="gameplay__panel">
              <HudPreview />
              <Divider />
              <ControlsList />
            </Panel>
          </Reveal>
        </div>
      </section>

      <section className="section section--top">
        <SectionHeading eyebrow="Leaderboard" title="Top players" />
        <Reveal className="top">
          <Panel>
            <TopPlayers />
            <div className="center top__more">
              <Link className="btn btn--small" to="/leaderboard">See Full Leaderboard</Link>
            </div>
          </Panel>
        </Reveal>
      </section>

      <section className="closing">
        <p className="closing__line">Ready to play?</p>
        <Link className="btn btn--primary btn--large" to={user ? '/play' : '/register'}>
          {user ? 'Play Now' : 'Create Account'}
        </Link>
      </section>
      <PadHints hints={HINTS} />
    </div>
  );
}
