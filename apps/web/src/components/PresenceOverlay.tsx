import { formatBarBeat, type UserAwareness } from "@jamsync/shared";
import { MoveHorizontal, Radio, Users } from "lucide-react";

interface PresenceOverlayProps {
  users: UserAwareness[];
  currentUserId: string;
}

export function PresenceOverlay({
  users,
  currentUserId,
}: PresenceOverlayProps) {
  // Deduplicate by userId (in case of rapid reconnect)
  const uniqueUsers = Array.from(
    new Map(users.map((u) => [u.userId, u])).values()
  );

  return (
    <div className="border-b border-zinc-800/80 bg-zinc-900/50 px-4 py-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="inline-flex items-center gap-1.5 text-zinc-400 font-medium mr-1">
          <Users className="h-3.5 w-3.5 text-sky-400" />
          <span>{uniqueUsers.length} online</span>
        </span>

        {uniqueUsers.map((user) => {
          const isMe = user.userId === currentUserId;
          return (
            <div
              key={user.userId}
              style={{ borderColor: `${user.color}66` }}
              className="inline-flex items-center gap-1.5 rounded-full border bg-zinc-950/80 px-2.5 py-0.5 text-zinc-200"
            >
              <span
                style={{ backgroundColor: user.color }}
                className="h-2 w-2 rounded-full shrink-0"
              />
              <span className="font-medium">
                {user.name}
                {isMe ? " (You)" : ""}
              </span>

              {user.isRecording && (
                <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-rose-400">
                  <Radio className="h-3 w-3 animate-pulse" />
                  <span>REC</span>
                  <span className="w-8 h-1.5 rounded-full bg-zinc-800 overflow-hidden inline-block">
                    <span
                      style={{
                        width: `${Math.min(100, Math.max(10, user.inputLevel * 100))}%`,
                      }}
                      className="block h-full bg-rose-400 transition-[width] duration-75"
                    />
                  </span>
                </span>
              )}

              {!user.isRecording && user.draggingClip && (
                <span className="inline-flex items-center gap-1 text-[10px] font-mono text-sky-300">
                  <MoveHorizontal className="h-3 w-3" />
                  <span>{formatBarBeat(user.draggingClip.previewStartBeat)}</span>
                </span>
              )}
            </div>
          );
        })}
      </div>

      <div className="text-[11px] text-zinc-500 hidden md:block">
        Local-first transport • Drag clips to snap &amp; reschedule cleanly on
        the loop boundary
      </div>
    </div>
  );
}
