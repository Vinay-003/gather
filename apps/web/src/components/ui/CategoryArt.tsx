import type { EventCategory } from "@gather/contracts";

/**
 * Original local SVG artwork per category. Abstract motifs drawn for
 * Gather: stage lights, conference geometry, a sports pitch, a theatre
 * curtain, and a ticket stub for everything else.
 */
export function CategoryArt({ category, className }: { category: EventCategory; className?: string }) {
  return (
    <svg
      viewBox="0 0 400 225"
      className={className}
      role="img"
      aria-label={`${category} artwork`}
      preserveAspectRatio="xMidYMid slice"
    >
      {category === "CONCERT" && <ConcertArt />}
      {category === "CONFERENCE" && <ConferenceArt />}
      {category === "SPORTS" && <SportsArt />}
      {category === "THEATRE" && <TheatreArt />}
      {category === "OTHER" && <OtherArt />}
    </svg>
  );
}

function ConcertArt() {
  return (
    <g>
      <rect width="400" height="225" fill="#17483B" />
      <circle cx="200" cy="235" r="150" fill="#0F352B" />
      <path d="M70 0 L165 150 L40 150 Z" fill="#D8E86A" opacity="0.85" />
      <path d="M330 0 L235 150 L360 150 Z" fill="#D8E86A" opacity="0.6" />
      <path d="M200 0 L215 140 L185 140 Z" fill="#F7F5F0" opacity="0.75" />
      <rect x="30" y="150" width="340" height="8" fill="#F7F5F0" opacity="0.9" />
      <circle cx="120" cy="185" r="5" fill="#D8E86A" />
      <circle cx="170" cy="195" r="5" fill="#F7F5F0" />
      <circle cx="220" cy="190" r="5" fill="#D8E86A" />
      <circle cx="270" cy="198" r="5" fill="#F7F5F0" />
      <rect x="60" y="205" width="280" height="4" fill="#F7F5F0" opacity="0.35" />
    </g>
  );
}

function ConferenceArt() {
  return (
    <g>
      <rect width="400" height="225" fill="#F7F5F0" />
      <rect x="40" y="30" width="150" height="165" fill="#17483B" />
      <rect x="215" y="30" width="150" height="80" fill="#D8E86A" />
      <rect x="215" y="125" width="70" height="70" fill="#182421" />
      <rect x="300" y="125" width="65" height="70" fill="#17483B" opacity="0.55" />
      <circle cx="115" cy="85" r="26" fill="none" stroke="#D8E86A" strokeWidth="7" />
      <path d="M60 165 H170 M60 180 H145" stroke="#F7F5F0" strokeWidth="6" />
      <path d="M235 88 H345" stroke="#182421" strokeWidth="6" />
      <path d="M235 70 H310" stroke="#182421" strokeWidth="6" opacity="0.6" />
    </g>
  );
}

function SportsArt() {
  return (
    <g>
      <rect width="400" height="225" fill="#17483B" />
      <rect x="25" y="25" width="350" height="175" fill="none" stroke="#F7F5F0" strokeWidth="5" />
      <line x1="200" y1="25" x2="200" y2="200" stroke="#F7F5F0" strokeWidth="5" />
      <circle cx="200" cy="112" r="38" fill="none" stroke="#F7F5F0" strokeWidth="5" />
      <rect x="25" y="70" width="55" height="85" fill="none" stroke="#F7F5F0" strokeWidth="5" />
      <rect x="320" y="70" width="55" height="85" fill="none" stroke="#F7F5F0" strokeWidth="5" />
      <circle cx="200" cy="112" r="6" fill="#D8E86A" />
    </g>
  );
}

function TheatreArt() {
  return (
    <g>
      <rect width="400" height="225" fill="#182421" />
      <path d="M0 0 H120 C95 70 105 150 75 225 H0 Z" fill="#17483B" />
      <path d="M400 0 H280 C305 70 295 150 325 225 H400 Z" fill="#17483B" />
      <path d="M0 0 H150 C125 60 135 140 110 0 Z" fill="#0F352B" opacity="0.7" />
      <path d="M400 0 H250 C275 60 265 140 290 0 Z" fill="#0F352B" opacity="0.7" />
      <rect x="0" y="0" width="400" height="18" fill="#D8E86A" />
      <ellipse cx="200" cy="215" rx="110" ry="12" fill="#F7F5F0" opacity="0.25" />
      <path d="M185 120 L200 92 L215 120 L200 132 Z" fill="#F7F5F0" />
    </g>
  );
}

function OtherArt() {
  return (
    <g>
      <rect width="400" height="225" fill="#D8E86A" />
      <g transform="rotate(-6 200 112)">
        <rect
          x="60"
          y="62"
          width="280"
          height="100"
          rx="10"
          fill="#FFFFFF"
          stroke="#182421"
          strokeWidth="4"
        />
        <line x1="255" y1="62" x2="255" y2="162" stroke="#182421" strokeWidth="3" strokeDasharray="8 7" />
        <rect x="85" y="88" width="120" height="12" fill="#17483B" />
        <rect x="85" y="112" width="85" height="12" fill="#182421" opacity="0.45" />
        <circle cx="282" cy="112" r="16" fill="none" stroke="#17483B" strokeWidth="5" />
      </g>
    </g>
  );
}
