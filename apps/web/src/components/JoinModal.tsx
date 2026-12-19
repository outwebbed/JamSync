import { useState, type FormEvent } from "react";
import { CONTRIBUTOR_COLORS } from "@jamsync/shared";
import { Music2, Radio } from "lucide-react";

interface JoinModalProps {
  initialRoom: string;
  initialName: string;
  initialColor: string;
  onJoin: (params: { name: string; color: string; room: string }) => void;
}

export function JoinModal({
  initialRoom,
  initialName,
  initialColor,
  onJoin,
}: JoinModalProps) {
  const [name, setName] = useState(initialName);
  const [color, setColor] = useState(initialColor);
  const [room, setRoom] = useState(initialRoom);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim() || "Musician";
    const cleanRoom =
      room
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-_]/g, "-") || "friday-jam";
    onJoin({ name: cleanName, color, room: cleanRoom });
  };

  return (
    <div className="fixed inset-0 z-50 bg-zinc-950/90 backdrop-blur-sm flex items-center justify-center p-4">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 shadow-2xl p-6 space-y-5"
      >
        <div className="flex items-center gap-3">
          <div className="h-11 w-11 rounded-xl bg-gradient-to-br from-sky-400 to-violet-500 flex items-center justify-center text-zinc-950 shadow-lg">
            <Music2 className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight text-zinc-100">
              Join JamSync Room
            </h1>
            <p className="text-xs text-zinc-400">
              Loop-synced collaborative web DAW • Local-first audio transport
            </p>
          </div>
        </div>

        <div className="space-y-3">
          <label className="block">
            <span className="text-xs font-medium text-zinc-300">
              Your Display Name
            </span>
            <input
              type="text"
              required
              autoFocus
              maxLength={28}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g., Mike, Pablo, Raph"
              className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-sky-500 focus:outline-none"
            />
          </label>

          <label className="block">
            <span className="text-xs font-medium text-zinc-300">Room ID</span>
            <div className="mt-1 flex items-center rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2">
              <Radio className="h-4 w-4 text-sky-400 mr-2 shrink-0" />
              <input
                type="text"
                required
                maxLength={48}
                value={room}
                onChange={(e) => setRoom(e.target.value)}
                placeholder="friday-jam"
                className="w-full bg-transparent text-sm font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
              />
            </div>
          </label>

          <div>
            <span className="text-xs font-medium text-zinc-300 block mb-2">
              Contributor Track Color
            </span>
            <div className="flex items-center gap-2 flex-wrap">
              {CONTRIBUTOR_COLORS.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  onClick={() => setColor(swatch)}
                  style={{ backgroundColor: swatch }}
                  className={`h-7 w-7 rounded-full transition cursor-pointer ${
                    color === swatch
                      ? "ring-2 ring-white ring-offset-2 ring-offset-zinc-900 scale-110"
                      : "opacity-70 hover:opacity-100"
                  }`}
                  aria-label={`Select color ${swatch}`}
                />
              ))}
            </div>
          </div>
        </div>

        <button
          type="submit"
          className="w-full rounded-xl bg-sky-500 hover:bg-sky-400 text-zinc-950 font-semibold py-2.5 text-sm transition cursor-pointer shadow-lg shadow-sky-500/20"
        >
          Enter Session
        </button>
      </form>
    </div>
  );
}
