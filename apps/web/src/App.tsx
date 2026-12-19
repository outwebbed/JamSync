import { DEFAULT_BPM, DEFAULT_LOOP_BARS } from "@jamsync/shared";

export default function App() {
  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex items-center justify-center p-6">
      <div className="max-w-md w-full rounded-xl border border-zinc-800 bg-zinc-900/70 p-6 text-center space-y-2">
        <h1 className="text-2xl font-bold tracking-tight">JamSync v0.1.0</h1>
        <p className="text-sm text-zinc-400">
          Monorepo scaffold ready — Default {DEFAULT_BPM} BPM / {DEFAULT_LOOP_BARS} bars.
        </p>
      </div>
    </div>
  );
}
