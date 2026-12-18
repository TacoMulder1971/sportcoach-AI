/**
 * Datum-helpers voor de lokale kalenderdag.
 *
 * Valkuil die hiermee is opgelost: `date.toISOString().split('T')[0]` geeft de
 * UTC-datum. Een lokaal opgebouwde datum (bv. `setHours(0, 0, 0, 0)` of
 * `setDate(...)`) valt in Nederland dan een dag te vroeg uit — lokale middernacht
 * is in UTC nog 22:00/23:00 de dag ervóór. En `new Date()` gaf tussen 00:00 en
 * 01:00/02:00 de datum van gisteren. Gebruik daarom voor elke lokaal opgebouwde
 * datum `localIsoDate()`; datums die bewust als `...T00:00:00Z` (UTC) worden
 * opgebouwd mogen gewoon `toISOString()` blijven gebruiken.
 *
 * Bewust zonder imports, zodat elke lib-module deze helper kan gebruiken.
 */

/** Kalenderdag (YYYY-MM-DD) van een lokaal opgebouwde datum. */
export function localIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Vandaag als lokale kalenderdag (YYYY-MM-DD). */
export function todayIso(): string {
  return localIsoDate(new Date());
}
