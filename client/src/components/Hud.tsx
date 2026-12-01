import { artUrl } from '../art';
import type { InputDevice } from '../game/inputDevice';
import { Icon } from './Icon';
import { ActionGlyph, hasGlyph, useInputDevice, type InputAction } from './InputGlyph';

/** A preview of the in-game display: health, magic and stamina, with healing potions beside them. */
export function HudPreview() {
  return (
    <div className="hud" role="img" aria-label="In-game display showing health, magic and stamina bars and three healing potions">
      <div className="hud__flask">
        {artUrl('icon-flask') ? <img src={artUrl('icon-flask')} alt="" /> : <Icon name="health-potion" />}
        <span className="hud__count">3</span>
      </div>
      <div className="hud__bars">
        <div className="bar-row"><span>Health</span><div className="bar bar--health"><span style={{ width: '82%' }} /></div></div>
        <div className="bar-row"><span>Magic</span><div className="bar bar--magic"><span style={{ width: '58%' }} /></div></div>
        <div className="bar-row"><span>Stamina</span><div className="bar bar--stamina"><span style={{ width: '91%' }} /></div></div>
      </div>
    </div>
  );
}

/**
 * Only what really works in the game right now. The pause menu shows this same list,
 * with the short labels so it fits on one screen.
 */
const CONTROLS: Array<{ action: InputAction; label: string; short: string; padLabel?: string; padShort?: string }> = [
  { action: 'move', label: 'Move', short: 'Move' },
  { action: 'look', label: 'Look around', short: 'Look' },
  { action: 'run', label: 'Run', short: 'Run', padLabel: 'Run (hold)', padShort: 'Run (hold)' },
  { action: 'jump', label: 'Jump', short: 'Jump' },
  { action: 'roll', label: 'Dodge roll', short: 'Dodge roll', padLabel: 'Dodge roll (tap)', padShort: 'Dodge (tap)' },
  { action: 'attack', label: 'Attack', short: 'Attack' },
  { action: 'heavy', label: 'Heavy attack (hold to charge)', short: 'Heavy attack' },
  { action: 'lock', label: 'Lock on to an enemy', short: 'Lock on' },
  { action: 'potion', label: 'Drink a healing potion', short: 'Drink potion' },
  { action: 'interact', label: 'Open a chest, or rest at a Binary Grace', short: 'Open chest / rest' },
  { action: 'map', label: 'Map and travel', short: 'Map' },
  { action: 'zoom', label: 'Camera distance', short: 'Camera zoom' },
  { action: 'pause', label: 'Pause', short: 'Pause' },
];

/** The rows for this device. Actions with no button on it are left out. */
export function controlsFor(device: InputDevice, compact = false): Array<{ action: InputAction; label: string }> {
  return CONTROLS.filter(({ action }) => hasGlyph(action, device)).map(({ action, label, short, padLabel, padShort }) => ({
    action,
    label: compact
      ? (device === 'keyboard' ? short : padShort ?? padLabel ?? short)
      : (device === 'keyboard' ? label : padLabel ?? label),
  }));
}

export function ControlsList() {
  const device = useInputDevice();
  return (
    <dl className="controls">
      {controlsFor(device).map(({ action, label }) => (
        <div key={action} className="controls__row">
          <dt>
            <ActionGlyph action={action} />
          </dt>
          <dd>{label}</dd>
        </div>
      ))}
    </dl>
  );
}
