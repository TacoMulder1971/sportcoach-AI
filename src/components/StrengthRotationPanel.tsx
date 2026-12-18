'use client';

import { useState } from 'react';
import {
  getStrengthRotation,
  saveStrengthProposal,
  applyStrengthSwaps,
  getStrengthWorkouts,
  getRecentStrengthExercises,
  getProfile,
} from '@/lib/storage';
import { athleteProfilePayload } from '@/lib/athlete';
import { STRENGTH_SWAP_COUNT, StrengthSwap, StrengthWorkoutId } from '@/lib/strength';

// Vaste set met periodieke wissel (Home-tab, onder de oefenlijst).
// - Toont in welke week van de set je zit.
// - Na STRENGTH_ROTATION_DAYS (of op verzoek) een wisselvoorstel: per oefening
//   kies je "Akkoord" of "Houden". Er wisselt niets zonder dat je toepast.
export default function StrengthRotationPanel({
  workoutId,
  onChanged,
}: {
  workoutId: StrengthWorkoutId;
  /** Aangeroepen nadat de vaste set is gewijzigd, zodat de lijst ververst. */
  onChanged: () => void;
}) {
  const [, setTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Indexen in het voorstel die de atleet wil HOUDEN (standaard: alles akkoord).
  const [keep, setKeep] = useState<Set<number>>(new Set());
  const [doneMessage, setDoneMessage] = useState<string | null>(null);

  const status = getStrengthRotation(workoutId);
  const proposal = status.proposal as (StrengthSwap & { reason?: string })[] | null;

  async function requestProposal() {
    setLoading(true);
    setError(null);
    setDoneMessage(null);
    try {
      const res = await fetch('/api/strength-workout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'swap',
          workout: getStrengthWorkouts()[workoutId],
          count: STRENGTH_SWAP_COUNT[workoutId],
          athleteProfile: athleteProfilePayload(getProfile()),
          avoid: getRecentStrengthExercises(),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Mislukt');
      saveStrengthProposal(workoutId, data.swaps);
      setKeep(new Set());
      setTick((t) => t + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Kon geen voorstel maken. Probeer het later opnieuw.');
    } finally {
      setLoading(false);
    }
  }

  function toggleKeep(i: number) {
    setKeep((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  }

  function apply() {
    if (!proposal) return;
    const accepted = proposal.filter((_, i) => !keep.has(i));
    const n = applyStrengthSwaps(workoutId, accepted);
    setDoneMessage(
      n === 0
        ? `Alles blijft zoals het was. Nieuw voorstel over ${status.weeksPerSet} weken.`
        : `${n} ${n === 1 ? 'oefening' : 'oefeningen'} vervangen. Deze set loopt nu ${status.weeksPerSet} weken.`
    );
    setKeep(new Set());
    setTick((t) => t + 1);
    onChanged();
  }

  if (proposal) {
    const acceptedCount = proposal.length - keep.size;
    return (
      <div className="rounded-2xl border border-rose-500/25 bg-rose-500/[0.06] p-3 space-y-3">
        <div>
          <p className="text-sm font-semibold text-gray-100">Voorstel: een paar nieuwe oefeningen</p>
          <p className="text-xs text-gray-400 mt-0.5">Kies per oefening. De rest van je set blijft hetzelfde.</p>
        </div>
        <div className="space-y-2">
          {proposal.map((swap, i) => {
            const kept = keep.has(i);
            return (
              <div key={i} className="rounded-xl bg-black/30 border border-white/5 p-2.5">
                <p className="text-sm leading-snug">
                  <span className={kept ? 'text-gray-100' : 'text-gray-500 line-through'}>{swap.from.name}</span>
                  <span className="text-gray-500 mx-1.5">→</span>
                  <span className={kept ? 'text-gray-500 line-through' : 'text-gray-100 font-medium'}>{swap.to.name}</span>
                  <span className="text-gray-500 tabular-nums"> · {swap.to.prescription}</span>
                </p>
                {swap.reason && <p className="text-xs text-gray-500 mt-0.5">{swap.reason}</p>}
                <div className="mt-2 grid grid-cols-2 gap-1.5">
                  <button
                    onClick={() => kept && toggleKeep(i)}
                    className={`py-1.5 rounded-lg text-xs font-semibold border ${
                      !kept ? 'bg-rose-500/20 border-rose-500/40 text-rose-200' : 'bg-white/5 border-white/10 text-gray-400'
                    }`}
                  >
                    Akkoord
                  </button>
                  <button
                    onClick={() => !kept && toggleKeep(i)}
                    className={`py-1.5 rounded-lg text-xs font-semibold border ${
                      kept ? 'bg-white/15 border-white/30 text-gray-100' : 'bg-white/5 border-white/10 text-gray-400'
                    }`}
                  >
                    Houden
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        <button
          onClick={apply}
          className="w-full py-2 rounded-xl text-sm font-semibold bg-rose-600 text-white hover:bg-rose-500"
        >
          {acceptedCount === 0 ? 'Alles houden' : `Toepassen (${acceptedCount} ${acceptedCount === 1 ? 'wissel' : 'wissels'})`}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {doneMessage && <p className="text-xs text-green-400">{doneMessage}</p>}
      {status.due ? (
        <div className="rounded-2xl border border-rose-500/25 bg-rose-500/[0.06] p-3">
          <p className="text-sm font-semibold text-gray-100">Je doet deze set al {status.weeksPerSet} weken</p>
          <p className="text-xs text-gray-400 mt-0.5">
            Tijd om een paar oefeningen te wisselen? Je kiest zelf wat er verandert. Oefeningen met een slotje blijven staan.
          </p>
          <button
            onClick={requestProposal}
            disabled={loading}
            className="mt-2 w-full py-2 rounded-xl text-sm font-semibold bg-rose-600 text-white hover:bg-rose-500 disabled:opacity-60"
          >
            {loading ? 'Voorstel maken...' : 'Bekijk voorstel'}
          </button>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-gray-500">
            Vaste set · week {status.week} van {status.weeksPerSet}
          </p>
          <button
            onClick={requestProposal}
            disabled={loading}
            className="text-xs font-medium text-gray-500 hover:text-gray-300 disabled:opacity-50"
          >
            {loading ? 'Voorstel maken...' : 'Nu al wisselen'}
          </button>
        </div>
      )}
      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  );
}
