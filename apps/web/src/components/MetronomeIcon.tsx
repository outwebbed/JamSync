interface MetronomeIconProps {
  enabled: boolean;
  className?: string;
}

/**
 * Classic DAW metronome icon with an optional diagonal slash when muted.
 * Matches Lucide's 24x24, 2px rounded-stroke geometry.
 */
export function MetronomeIcon({
  enabled,
  className = "h-4 w-4",
}: MetronomeIconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {/* Tapered metronome body */}
      <path d="M7.5 3.5h9L20 20.5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1l3.5-17Z" />
      {/* Base shelf */}
      <path d="M5.5 17h13" />
      {/* Pendulum arm & weight */}
      {enabled ? (
        <>
          <path d="M12 17 16.5 6.5" />
          <circle cx="15.2" cy="9.5" r="1.4" fill="currentColor" stroke="none" />
        </>
      ) : (
        <>
          <path d="M12 17V9" />
          <line x1="2.5" y1="2.5" x2="21.5" y2="21.5" />
        </>
      )}
    </svg>
  );
}
