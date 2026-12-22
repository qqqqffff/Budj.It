/** Budj.It's glyph (the favicon's), on the platform's 144×144 grid (§6.2). */
export function BudjitIcon({ size = 26, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 144 144" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <g transform="scale(4.5)">
        <rect width="32" height="32" rx="8" fill="#2563eb" />
        <path d="M16 7a9 9 0 1 0 9 9h-9z" fill="#fff" />
        <path d="M19 5.5A9 9 0 0 1 26.5 13H19z" fill="#93c5fd" />
      </g>
    </svg>
  );
}
