const AVATAR_SRCS = [
  "./avatars/coral.png",
  "./avatars/sky.png",
  "./avatars/amber.png",
  "./avatars/violet.png",
  "./avatars/emerald.png",
  "./avatars/pink.png",
  "./avatars/cyan.png",
  "./avatars/orange.png",
] as const;

const COLOR_TO_AVATAR: Record<string, (typeof AVATAR_SRCS)[number]> = {
  "#fb7185": "./avatars/coral.png", // rose
  "#38bdf8": "./avatars/sky.png", // sky
  "#22d3ee": "./avatars/cyan.png", // cyan
  "#34d399": "./avatars/emerald.png", // emerald
  "#fbbf24": "./avatars/amber.png", // amber
  "#fb923c": "./avatars/orange.png", // orange
  "#a78bfa": "./avatars/violet.png", // violet
  "#f472b6": "./avatars/pink.png", // pink
};

function hashString(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

export function getContributorAvatarSrc(color: string, seed?: string): string {
  const mapped = COLOR_TO_AVATAR[color.trim().toLowerCase()];
  if (mapped) return mapped;
  return AVATAR_SRCS[hashString(seed || color) % AVATAR_SRCS.length];
}

interface ContributorAvatarProps {
  color: string;
  seed?: string;
  className?: string;
  isRecording?: boolean;
}

export function ContributorAvatar({
  color,
  seed,
  className = "h-9 w-9",
  isRecording = false,
}: ContributorAvatarProps) {
  const src = getContributorAvatarSrc(color, seed);
  return (
    <img
      src={src}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={`${className} shrink-0 object-contain drop-shadow-sm select-none ${
        isRecording ? "animate-avatar-head-bob" : ""
      }`}
    />
  );
}
