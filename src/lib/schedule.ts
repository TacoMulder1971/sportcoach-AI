import { trainingPlan } from '@/data/training-plan';
import { TrainingDay, TrainingSession, TrainingWeek } from './types';
import { localIsoDate } from './dates';

const DEFAULT_CYCLE_START = '2026-02-23';

// Vandaag als UTC-middernacht op de Amsterdamse kalenderdag. Consistent met
// alignCycleStartToRace (storage.ts): zo glijdt de dag-diff niet weg doordat de
// ankerdatum als UTC-middernacht wordt geparsed maar `new Date()` als lokale tijd
// — dat gaf op de tweede maandag ten onrechte week 1 (diff 6d23u i.p.v. 7d).
function amsterdamTodayUTC(): Date {
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' });
  return new Date(`${todayStr}T00:00:00Z`);
}

/** Amsterdamse kalenderdag (YYYY-MM-DD) op `offset` dagen van vandaag. */
export function amsterdamDateForOffset(offset: number): string {
  const d = amsterdamTodayUTC();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().split('T')[0];
}

function parseCycleStartUTC(cycleStartDate?: string): Date {
  const s = (cycleStartDate || DEFAULT_CYCLE_START).split('T')[0];
  return new Date(`${s}T00:00:00Z`);
}

/**
 * Brick-dag: een loopsessie die als "brick" gepland staat (type of omschrijving)
 * ná een fietssessie op dezelfde dag. De loop hoort direct op het fietsen te
 * volgen (snelle wissel, geen eigen warming-up). null als de dag geen brick is.
 */
export function findBrickPair(sessions: TrainingSession[]): { bikeIndex: number; runIndex: number } | null {
  const runIndex = sessions.findIndex(
    (s) => s.sport === 'hardlopen' && (/brick/i.test(s.type) || /brick/i.test(s.description))
  );
  if (runIndex === -1) return null;
  const bikeIndex = sessions.findIndex(
    (s, i) => i < runIndex && (s.sport === 'fietsen' || s.sport === 'mountainbike')
  );
  if (bikeIndex === -1) return null;
  return { bikeIndex, runIndex };
}

export function getTodayDayIndex(): number {
  const day = new Date().getDay();
  // JS: 0=Sunday, convert to 0=Monday
  return day === 0 ? 6 : day - 1;
}

export function getCurrentWeekNumber(cycleStartDate?: string): 1 | 2 {
  const startDate = parseCycleStartUTC(cycleStartDate);
  const today = amsterdamTodayUTC();
  const diffDays = Math.floor(
    (today.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)
  );
  // Cyclus nog niet begonnen → altijd week 1
  if (diffDays < 0) return 1;
  const weeksSinceStart = Math.floor(diffDays / 7);
  return (weeksSinceStart % 2 === 0 ? 1 : 2) as 1 | 2;
}

export function getTodayTraining(
  plan?: TrainingWeek[],
  cycleStartDate?: string,
  activeFrom?: string
): TrainingDay | null {
  // Schema nog niet actief (bv. net aangemaakt, start pas morgen/maandag) → geen
  // training vandaag. Zo verschijnt er geen nieuwe training op de aanmaakdag.
  if (activeFrom && amsterdamTodayUTC().getTime() < parseCycleStartUTC(activeFrom).getTime()) return null;
  const p = plan || trainingPlan;
  const weekNum = getCurrentWeekNumber(cycleStartDate);
  const dayIndex = getTodayDayIndex();
  const week = p.find((w) => w.weekNumber === weekNum);
  return week?.days.find((d) => d.dayIndex === dayIndex) ?? null;
}

/** Maandag (UTC-middernacht, YYYY-MM-DD) van de week waarin `dateStr` valt. */
export function mondayOfWeekUTC(dateStr: string): string {
  const d = new Date(`${dateStr.split('T')[0]}T00:00:00Z`);
  if (isNaN(d.getTime())) return dateStr;
  const dow = d.getUTCDay(); // 0=zondag
  d.setUTCDate(d.getUTCDate() - (dow === 0 ? 6 : dow - 1));
  return d.toISOString().split('T')[0];
}

export function getWeekTrainings(
  weekNumber: 1 | 2,
  plan?: TrainingWeek[]
): TrainingDay[] {
  const p = plan || trainingPlan;
  const week = p.find((w) => w.weekNumber === weekNumber);
  return week?.days ?? [];
}

export function getDaysUntilRace(raceDate: string): number {
  const race = new Date(raceDate);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  race.setHours(0, 0, 0, 0);
  return Math.ceil((race.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
}

export function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hrs = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return mins > 0 ? `${hrs}u ${mins}min` : `${hrs}u`;
}

export function getDaysInCurrentCycle(cycleStartDate?: string): number {
  const startDate = parseCycleStartUTC(cycleStartDate);
  const today = amsterdamTodayUTC();
  const diffDays = Math.floor(
    (today.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)
  );
  return (((diffDays % 14) + 14) % 14) + 1; // dag 1-14 in de cyclus
}

export function getTrainingForDayOffset(
  offset: number,
  plan?: TrainingWeek[],
  cycleStartDate?: string,
  activeFrom?: string
): TrainingDay | null {
  const p = plan || trainingPlan;
  const target = amsterdamTodayUTC();
  target.setUTCDate(target.getUTCDate() + offset);
  const dow = target.getUTCDay();
  const dayIndex = dow === 0 ? 6 : dow - 1;
  const startDate = parseCycleStartUTC(cycleStartDate);
  // Doeldag ligt vóór de startdatum → dit plan was toen nog niet actief, dus
  // geen geplande sessie. Voorkomt onzinnige gepland-vs-gedaan-vergelijkingen
  // (bijv. een nieuw schema aangemaakt op zondag start pas aanstaande maandag).
  // `activeFrom` (indien gezet) wint: het schema kan maandag-uitgelijnd zijn maar
  // pas later in die week actief worden (start "morgen" midden in de week).
  const effectiveStart = parseCycleStartUTC(activeFrom || cycleStartDate);
  if (target.getTime() < effectiveStart.getTime()) return null;
  const diffDays = Math.floor((target.getTime() - startDate.getTime()) / 86400000);
  if (diffDays < 0) return null;
  const weekNum: 1 | 2 = (Math.floor(diffDays / 7) % 2 === 0 ? 1 : 2) as 1 | 2;
  const week = p.find((w) => w.weekNumber === weekNum);
  return week?.days.find((d) => d.dayIndex === dayIndex) ?? null;
}

export function getMondayOfCurrentWeek(): string {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const dayOfWeek = today.getDay(); // 0=Sun
  const daysToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
  const monday = new Date(today);
  monday.setDate(today.getDate() - daysToMonday);
  return localIsoDate(monday);
}

export function getNextMonday(): string {
  const today = new Date();
  const dayOfWeek = today.getDay(); // 0=Sun
  const daysUntilMonday = dayOfWeek === 0 ? 1 : dayOfWeek === 1 ? 7 : 8 - dayOfWeek;
  const nextMonday = new Date(today);
  nextMonday.setDate(today.getDate() + daysUntilMonday);
  return localIsoDate(nextMonday);
}
