import { useEffect, useRef, useState } from 'react';

export interface Series {
  label: string;
  color: string;
  values: number[];
}

const HEIGHT = 200;
const PAD = { top: 16, right: 16, bottom: 26, left: 64 };

function niceTicks(min: number, max: number): number[] {
  const span = max - min || Math.abs(max) || 1;
  const power = 10 ** Math.floor(Math.log10(span / 3));
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => span / s <= 4)!;
  const ticks = [];
  for (let t = Math.floor(min / step) * step; t < max + step; t += step) ticks.push(t);
  return ticks;
}

/** One y-axis, a crosshair with every series' value, and the same data as a table. */
export function LineChart({ title, series, x, format, fromZero = false }: {
  title: string;
  series: Series[];
  x: (index: number) => string;
  format: (value: number, compact: boolean) => string;
  fromZero?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);

  const count = Math.max(...series.map((s) => s.values.length));
  const all = series.flatMap((s) => s.values);
  const ticks = niceTicks(fromZero ? 0 : Math.min(...all), Math.max(...all));
  const [low, high] = [ticks[0]!, ticks.at(-1)!];
  const plotWidth = width - PAD.left - PAD.right;
  const px = (i: number) => PAD.left + (count > 1 ? (i / (count - 1)) * plotWidth : 0);
  const py = (v: number) => PAD.top + (1 - (v - low) / (high - low || 1)) * (HEIGHT - PAD.top - PAD.bottom);
  const labels = [...new Set([0, Math.floor((count - 1) / 2), count - 1])];
  // Long schedules are sampled for the table; the ends are always kept.
  const every = Math.max(1, Math.ceil(count / 60));
  const rows = Array.from({ length: count }, (_, i) => i).filter((i) => i % every === 0 || i === count - 1);

  return (
    <figure ref={box}>
      <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-600">
        <span className="font-medium text-gray-900">{title}</span>
        {series.length > 1 && series.map((s) => (
          <span key={s.label} className="flex items-center gap-1.5">
            <span className="h-0.5 w-4 rounded" style={{ background: s.color }} aria-hidden />
            {s.label}
          </span>
        ))}
      </figcaption>
      <div className="relative">
        <svg
          width={width} height={HEIGHT} role="img" aria-label={`${title}. The data is in the table below.`}
          onPointerMove={(e) => {
            const at = e.clientX - e.currentTarget.getBoundingClientRect().left - PAD.left;
            setHover(Math.min(count - 1, Math.max(0, Math.round((at / plotWidth) * (count - 1)))));
          }}
          onPointerLeave={() => setHover(null)}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={width - PAD.right} y1={py(t)} y2={py(t)} stroke="#e5e7eb" />
              <text x={PAD.left - 8} y={py(t)} dy="0.32em" textAnchor="end" fontSize="11" fill="#6b7280">{format(t, true)}</text>
            </g>
          ))}
          {labels.map((i) => (
            <text key={i} x={px(i)} y={HEIGHT - 8} fontSize="11" fill="#6b7280"
              textAnchor={i === 0 ? 'start' : i === count - 1 ? 'end' : 'middle'}>{x(i)}</text>
          ))}
          {hover !== null && <line x1={px(hover)} x2={px(hover)} y1={PAD.top} y2={HEIGHT - PAD.bottom} stroke="#9ca3af" />}
          {series.map((s) => {
            const end = hover === null ? s.values.length - 1 : Math.min(hover, s.values.length - 1);
            return (
              <g key={s.label}>
                <polyline fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round"
                  points={s.values.map((v, i) => `${px(i)},${py(v)}`).join(' ')} />
                <circle cx={px(end)} cy={py(s.values[end]!)} r="4" fill={s.color} stroke="#fff" strokeWidth="2" />
              </g>
            );
          })}
        </svg>
        {hover !== null && (
          <div className="pointer-events-none absolute top-2 z-10 rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs whitespace-nowrap shadow-md"
            style={px(hover) > width / 2 ? { right: width - px(hover) + 10 } : { left: px(hover) + 10 }}>
            <p className="mb-1 text-gray-500">{x(hover)}</p>
            {series.map((s) => (
              <p key={s.label} className="flex items-center gap-2">
                <span className="h-0.5 w-3 rounded" style={{ background: s.color }} aria-hidden />
                <span className="amount">{format(s.values[hover] ?? s.values.at(-1)!, false)}</span>
                {series.length > 1 && <span className="text-gray-500">{s.label}</span>}
              </p>
            ))}
          </div>
        )}
      </div>
      <details className="text-xs text-gray-600">
        <summary className="w-fit cursor-pointer select-none hover:text-gray-900">Show as table</summary>
        <div className="mt-2 max-h-56 overflow-auto rounded-lg border border-gray-200">
          <table className="w-full text-left tabular-nums">
            <thead className="sticky top-0 bg-gray-50"><tr>
              <th className="px-3 py-1.5 font-medium">When</th>
              {series.map((s) => <th key={s.label} className="px-3 py-1.5 text-right font-medium">{s.label}</th>)}
            </tr></thead>
            <tbody>{rows.map((i) => (
              <tr key={i} className="border-t border-gray-100">
                <td className="px-3 py-1">{x(i)}</td>
                {series.map((s) => <td key={s.label} className="px-3 py-1 text-right">{format(s.values[i] ?? s.values.at(-1)!, false)}</td>)}
              </tr>
            ))}</tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
