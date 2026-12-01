import { useEffect, useRef } from 'react';
import { MAP } from '../../../shared/mapData';
import type { MapView } from '../game/GameClient';
import '../styles/minimap.css';

const RANGE = 60;
const SIZE = 220;
const CENTER = SIZE / 2;
const RADIUS = CENTER - 9;
const SCALE = RADIUS / RANGE;

/** A read-only spectator of the same positions the 3D renderer uses; no additional network requests. */
export function Minimap({ view, lit }: { view: () => MapView; lit: readonly number[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const region = useRef<HTMLSpanElement>(null);
  const discovered = useRef(new Set(lit));
  useEffect(() => { discovered.current = new Set(lit); }, [lit]);

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext('2d');
    if (!element || !context) return;
    const image = new Image();
    image.src = `/map/world.webp?v=${MAP.version}`;
    let frame = 0, disposed = false, ratio = 0, lastRegion = '';
    const draw = () => {
      if (disposed) return;
      frame = requestAnimationFrame(draw);
      if (document.hidden) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (ratio !== dpr) {
        ratio = dpr; element.width = SIZE * ratio; element.height = SIZE * ratio;
      }
      const ctx = context;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, SIZE, SIZE);
      const { me, others, heading } = view();
      if (!me) return;
      // World +z points south. Rotate the camera's forward vector to the top of the radar.
      const rotation = (heading ?? me.yaw) - Math.PI;
      const cos = Math.cos(rotation), sin = Math.sin(rotation);
      const point = (x: number, z: number) => {
        const dx = (x - me.x) * SCALE, dz = (z - me.z) * SCALE;
        return { x: CENTER + dx * cos - dz * sin, y: CENTER + dx * sin + dz * cos };
      };
      ctx.save();
      ctx.beginPath(); ctx.arc(CENTER, CENTER, RADIUS, 0, Math.PI * 2); ctx.clip();
      ctx.fillStyle = '#131a18'; ctx.fillRect(0, 0, SIZE, SIZE);
      ctx.save();
      ctx.translate(CENTER, CENTER); ctx.rotate(rotation); ctx.scale(SCALE, SCALE); ctx.translate(-me.x, -me.z);
      const b = MAP.bounds;
      if (image.complete && image.naturalWidth > 0) {
        ctx.drawImage(image, b.minX, b.minZ, b.maxX - b.minX, b.maxZ - b.minZ);
      } else {
        // Keep the radar usable while the painting loads, or if its download fails.
        ctx.fillStyle = '#39433b'; ctx.fillRect(b.minX, b.minZ, b.maxX - b.minX, b.maxZ - b.minZ);
        ctx.strokeStyle = '#b5ad8a'; ctx.lineWidth = 1 / SCALE;
        for (const trail of MAP.trails ?? []) {
          ctx.beginPath();
          for (let i = 0; i < trail.length; i += 2) {
            if (i === 0) ctx.moveTo(trail[i], trail[i + 1]); else ctx.lineTo(trail[i], trail[i + 1]);
          }
          ctx.stroke();
        }
      }
      ctx.restore();
      ctx.fillStyle = 'rgba(5,12,14,0.28)'; ctx.fillRect(0, 0, SIZE, SIZE);
      ctx.strokeStyle = 'rgba(236,213,155,0.25)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(CENTER, CENTER, RADIUS / 2, 0, Math.PI * 2); ctx.stroke();
      // A subtle forward cone makes the radar's orientation apparent at a glance.
      ctx.fillStyle = 'rgba(231,235,185,0.12)';
      ctx.beginPath(); ctx.moveTo(CENTER, CENTER); ctx.arc(CENTER, CENTER, RADIUS, -Math.PI * 0.68, -Math.PI * 0.32); ctx.closePath(); ctx.fill();
      for (const grace of MAP.graces) {
        if (!discovered.current.has(grace.id) || Math.hypot(grace.x - me.x, grace.z - me.z) > RANGE - 3) continue;
        const p = point(grace.x, grace.z);
        ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(Math.PI / 4);
        ctx.fillStyle = '#ffdc75'; ctx.strokeStyle = '#30240b'; ctx.lineWidth = 1.5;
        ctx.fillRect(-3, -3, 6, 6); ctx.strokeRect(-3, -3, 6, 6); ctx.restore();
      }
      for (const other of others) {
        if (Math.hypot(other.x - me.x, other.z - me.z) > RANGE - 3) continue;
        const p = point(other.x, other.z);
        ctx.fillStyle = '#70dded'; ctx.strokeStyle = '#102a31'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(p.x, p.y, 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
      ctx.restore();
      ctx.strokeStyle = '#bd9c55'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(CENTER, CENTER, RADIUS + 1, 0, Math.PI * 2); ctx.stroke();
      // North moves around the rim as the view turns, while the local arrow never leaves the center.
      const north = { x: CENTER + Math.sin(rotation) * (RADIUS - 12), y: CENTER - Math.cos(rotation) * (RADIUS - 12) };
      ctx.font = 'bold 12px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.lineWidth = 3; ctx.strokeStyle = '#101715'; ctx.strokeText('N', north.x, north.y);
      ctx.fillStyle = '#ffe4a3'; ctx.fillText('N', north.x, north.y);
      ctx.save(); ctx.translate(CENTER, CENTER); ctx.rotate(Math.PI - me.yaw + rotation);
      ctx.fillStyle = '#fff6c4'; ctx.strokeStyle = '#19211d'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(0, -9); ctx.lineTo(6, 6); ctx.lineTo(0, 3); ctx.lineTo(-6, 6); ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.restore();
      const zone = MAP.zones.find((z) => me.x >= z.minX && me.x <= z.maxX && me.z >= z.minZ && me.z <= z.maxZ)?.name ?? 'Wilderness';
      if (zone !== lastRegion && region.current) { region.current.textContent = zone; lastRegion = zone; }
    };
    frame = requestAnimationFrame(draw);
    return () => { disposed = true; cancelAnimationFrame(frame); };
  }, [view]);

  return <aside className="minimap" aria-label="Minimap: you are centered, cyan dots are nearby players, gold diamonds are discovered graces.">
    <canvas ref={canvas} aria-label="Player-centered rotating radar, 60 meter radius" />
    <span className="minimap__region" ref={region}>Local area</span>
    <span className="minimap__hint">60 m · M for map</span>
  </aside>;
}
