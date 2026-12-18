// ── Krachttraining rondom een wedstrijd ─────────────────────────────
// Opgebouwde kracht verdwijnt niet in twee weken, maar spierpijn of zware benen
// op de racedag kosten direct tijd. Daarom schroeft de app kracht in de laatste
// twee weken terug — hetzelfde principe als de taper voor de duurtraining: veel
// minder volume, niet alles in één keer stoppen.
//
//   dag −14 t/m −8  'taper'          max 1× kracht, ingekort tot ~25 min: de helft
//                                     van de sets, niet tot falen, geen nieuwe of
//                                     spierpijn-gevoelige oefeningen; core normaal
//   dag −7 t/m −3   'wedstrijdweek'  geen krachttraining; hooguit één lichte
//                                     activatie (~15 min) t/m dag −5; core max 2×
//   dag −2 t/m 0    'raceklaar'      geen kracht en geen core
//
// Pure logica (client én server): de schema-generatie, de dag-aanpassing en de
// oefening-generatie krijgen hier hun prompt-regels vandaan, en de Home-tab de
// hint op de krachtkaart.

import { TrainingSession, TrainingWeek } from './types';
import { daysUntilRaceOn } from './periodization';
import { pickStrengthWorkoutId } from './strength';

export type StrengthTaperStage = 'normaal' | 'taper' | 'wedstrijdweek' | 'raceklaar';

/** Wat er met één krachtsessie gebeurt, gegeven de dagen tot de wedstrijd. */
export type StrengthTreatment = 'normaal' | 'afgeschaald' | 'activatie' | 'mobiliteit' | 'rustig';

export type StrengthKind = 'kracht' | 'core' | 'activatie';

export const STRENGTH_TAPER_DAYS = 14;
/** Een lichte activatie mag tot en met dit aantal dagen vóór de wedstrijd. */
export const ACTIVATION_MIN_DAYS = 5;
export const ACTIVATION_MINUTES = 15;
export const TAPER_STRENGTH_MINUTES = 25;
export const RACE_WEEK_MAX_CORE = 2;

const DAY_NAMES = ['maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag', 'zondag'];

// Bewust lokaal i.p.v. addDaysISO uit season.ts: die trekt via schedule.ts het
// standaardschema mee in de API-routes die deze module gebruiken.
function addDaysISO(iso: string, days: number): string {
  const d = new Date(`${iso.split('T')[0]}T00:00:00Z`);
  if (isNaN(d.getTime())) return iso;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().split('T')[0];
}

export function strengthTaperStage(daysToRace: number | null | undefined): StrengthTaperStage {
  if (daysToRace == null || daysToRace < 0) return 'normaal';
  if (daysToRace <= 2) return 'raceklaar';
  if (daysToRace <= 7) return 'wedstrijdweek';
  if (daysToRace <= STRENGTH_TAPER_DAYS) return 'taper';
  return 'normaal';
}

/** Dagen van `dateISO` tot de eerstvolgende wedstrijd op of na die dag; null zonder wedstrijd. */
export function daysToNextRace(dateISO: string, raceDates: string[]): number | null {
  let best: number | null = null;
  for (const race of raceDates) {
    const days = daysUntilRaceOn(dateISO, race);
    if (days >= 0 && (best === null || days < best)) best = days;
  }
  return best;
}

/**
 * Begin van de lopende ronde van een schema. Een 2-weeks schema herhaalt zich
 * elke 14 dagen, dus bij een ouder schema ligt de opgeslagen startdatum soms
 * maanden terug. Ligt de start nog in de toekomst (nieuw schema), dan is dat
 * gewoon de start zelf.
 */
export function currentCycleStart(cycleStartDate: string, todayISO: string): string {
  const diff = -daysUntilRaceOn(todayISO, cycleStartDate); // dagen sinds de start
  if (diff <= 0) return cycleStartDate.split('T')[0];
  return addDaysISO(cycleStartDate, diff - (diff % 14));
}

/**
 * Dagen tot de eerstvolgende wedstrijd voor elke dag van een schema-blok,
 * gerekend vanaf de (maandag-uitgelijnde) cyclusstart. Per dag, omdat er twee
 * wedstrijden binnen één blok kunnen vallen.
 */
export function daysToRaceForBlock(cycleStartDate: string, raceDates: string[], length = 14): (number | null)[] {
  return Array.from({ length }, (_, i) => daysToNextRace(addDaysISO(cycleStartDate, i), raceDates));
}

export function strengthKind(session: { type?: string; description?: string; durationMinutes?: number }): StrengthKind {
  if (/activatie/i.test(`${session.type || ''} ${session.description || ''}`)) return 'activatie';
  return pickStrengthWorkoutId(session) === 'core7' ? 'core' : 'kracht';
}

export function strengthTreatment(daysToRace: number | null | undefined, kind: StrengthKind): StrengthTreatment {
  const stage = strengthTaperStage(daysToRace);
  switch (stage) {
    case 'normaal':
      return kind === 'activatie' ? 'activatie' : 'normaal';
    case 'taper':
      if (kind === 'kracht') return 'afgeschaald';
      return kind === 'activatie' ? 'activatie' : 'normaal';
    case 'wedstrijdweek':
      if (kind === 'core') return 'rustig';
      return (daysToRace ?? 0) >= ACTIVATION_MIN_DAYS ? 'activatie' : 'mobiliteit';
    case 'raceklaar':
      return 'mobiliteit';
  }
}

// Oefeningen die veel spierpijn geven (veel excentrisch werk, sprongen) — vlak
// voor een wedstrijd niet doen. Op Garmin-oefeningcode ("CATEGORIE/OEFENING"),
// zodat het een harde regel is i.p.v. een verzoek aan het model. Mobiliteit en
// stretches (WARM_UP) vallen er bewust buiten, ook al heten ze "...LUNGE".
const SORENESS_CATEGORIES = new Set(['LUNGE', 'DEADLIFT', 'LEG_CURL', 'CALF_RAISE', 'PLYO']);
const SORENESS_NAME = /LUNGE|SPLIT_SQUAT|DEADLIFT|(^|_)RDL(_|$)|CALF_RAISE|LEG_CURL|NORDIC|JUMP|BURPEE|STEP_UP|(^|_)HOPS?(_|$)|LEAP/;

export function isSorenessRiskExercise(garminCode: string | undefined): boolean {
  if (!garminCode) return false;
  const [category, name = ''] = garminCode.toUpperCase().split('/');
  if (category === 'WARM_UP') return false;
  return SORENESS_CATEGORIES.has(category) || SORENESS_NAME.test(name);
}

function racePhrase(daysToRace: number): string {
  if (daysToRace === 0) return 'vandaag';
  if (daysToRace === 1) return 'morgen';
  return `over ${daysToRace} dagen`;
}

/**
 * Korte uitleg op de krachtkaart (Home). `adapted` = de getoonde oefenlijst is al
 * voor vandaag aangepast door de generatie; anders staat de vaste workout er en
 * moet de atleet zelf afschalen.
 */
export function strengthTaperHint(daysToRace: number | null | undefined, kind: StrengthKind, adapted: boolean): string | null {
  if (daysToRace == null || strengthTaperStage(daysToRace) === 'normaal') return null;
  const when = `Wedstrijd ${racePhrase(daysToRace)}`;
  switch (strengthTreatment(daysToRace, kind)) {
    case 'afgeschaald':
      return adapted
        ? `${when} — dit is de afgeschaalde taper-versie van je krachttraining.`
        : `${when}: doe de helft van de sets, stop 2–3 herhalingen vóór falen en sla over wat spierpijn geeft (split squats, deadlifts/RDL, leg curl, kuitheffingen).`;
    case 'activatie':
      return adapted
        ? `${when} — alleen een lichte activatie. Niet vermoeien.`
        : `${when}: houd het bij ~${ACTIVATION_MINUTES} min lichte activatie — 1–2 sets, banden en lichaamsgewicht.`;
    case 'mobiliteit':
      return `${when}: geen kracht of core meer. Hooguit 5–8 min rustige mobiliteit.`;
    case 'rustig':
      return `${when}: rustig tempo, geen nieuwe oefeningen.`;
    default:
      return null;
  }
}

/**
 * Instructie voor de oefening-generatie (/api/strength-workout), of null als er
 * niets aan de sessie verandert.
 */
export function strengthTreatmentPrompt(daysToRace: number | null | undefined, kind: StrengthKind): string | null {
  const treatment = strengthTreatment(daysToRace, kind);
  const when =
    daysToRace != null && strengthTaperStage(daysToRace) !== 'normaal'
      ? `WEDSTRIJD ${racePhrase(daysToRace).toUpperCase()} — `
      : '';
  const known =
    'Kies alleen oefeningen die de atleet kent (uit de referentie of uit RECENT AL GEDAAN): nieuwe oefeningen geven spierpijn. Variatie is nu ondergeschikt.';
  switch (treatment) {
    case 'afgeschaald':
      return `${when}TAPER-VERSIE (gaat vóór alle andere regels): ongeveer de helft van de sets (bv. 3×12 → 2×10), totaal ~${TAPER_STRENGTH_MINUTES} min (totalMinutes ${TAPER_STRENGTH_MINUTES}), zelfde of iets lichter gewicht en nooit tot falen — zet "stop 2–3 herhalingen vóór falen" in de intro. ${known} Laat oefeningen weg die veel spierpijn geven — ook als ze in de referentie staan: Bulgarian split squats en lunges, (1-benige) deadlifts/RDL, leg curl en nordics, kuitheffingen, step-ups, sprongen. Vervang ze door een lichtere oefening voor dezelfde spiergroep (bv. hamstrings: glute bridge) of laat ze weg.`;
    case 'activatie':
      return `${when}LICHTE ACTIVATIE (gaat vóór alle andere regels): ~${ACTIVATION_MINUTES} min (totalMinutes ${ACTIVATION_MINUTES}), één blok, 1–2 sets per oefening met lage weerstand — elastische banden en eigen lichaamsgewicht, geen zware machines, geen sprongen, niets excentrisch zwaars. Doel: het lichaam wakker houden, niet vermoeien. ${known}`;
    case 'mobiliteit':
      return `${when}ALLEEN MOBILITEIT (gaat vóór alle andere regels): geen kracht en geen core meer. Maak er 5–8 min rustige mobiliteit van (totalMinutes 6), één blok, oefeningen uit de categorie WARM_UP, zonder belasting.`;
    case 'rustig':
      return `${when}RUSTIG (gaat vóór alle andere regels): houd deze core-sessie licht, één ronde, rustig tempo. ${known}`;
    default:
      return null;
  }
}

function dayLabel(i: number): string {
  return `week ${Math.floor(i / 7) + 1} ${DAY_NAMES[i % 7]}`;
}

function rangeLabel(from: number, to: number): string {
  if (from === to) return dayLabel(from);
  const sameWeek = Math.floor(from / 7) === Math.floor(to / 7);
  return sameWeek
    ? `${dayLabel(from)} t/m ${DAY_NAMES[to % 7]}`
    : `${dayLabel(from)} t/m ${dayLabel(to)}`;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Prompt-blok met de krachtregels voor de dagen van een schema-blok die binnen
 * twee weken van een wedstrijd vallen. null als er geen enkele dag in valt — dan
 * blijven de prompts precies zoals ze waren.
 *
 * `fullStrength` = de atleet doet de 40-min krachttraining (anders alleen core).
 */
export function buildStrengthTaperText(
  daysToRaceByDay: (number | null)[] | null | undefined,
  fullStrength: boolean
): string | null {
  if (!Array.isArray(daysToRaceByDay) || daysToRaceByDay.length === 0) return null;
  const days = daysToRaceByDay.map((d) => (typeof d === 'number' && Number.isFinite(d) ? Math.round(d) : null));

  // Aaneengesloten dagen met dezelfde fase (en dezelfde wedstrijd) samennemen.
  const groups: { stage: StrengthTaperStage; from: number; to: number }[] = [];
  days.forEach((d, i) => {
    const stage = strengthTaperStage(d);
    if (stage === 'normaal') return;
    const last = groups[groups.length - 1];
    const sameRace = last && days[last.to] !== null && d !== null && last.to + days[last.to]! === i + d;
    if (last && last.stage === stage && last.to === i - 1 && sameRace) last.to = i;
    else groups.push({ stage, from: i, to: i });
  });

  const lines: string[] = [];
  for (const g of groups) {
    const range = capitalize(rangeLabel(g.from, g.to));
    const dFrom = days[g.from]!;
    const dTo = days[g.to]!;
    const distance =
      dTo === 0
        ? dFrom === 0
          ? 'de wedstrijddag'
          : `${dFrom} dagen vóór de wedstrijd t/m de wedstrijddag`
        : dFrom === dTo
          ? `${dFrom} dagen vóór de wedstrijd`
          : `${dFrom} t/m ${dTo} dagen vóór de wedstrijd`;
    const where = `${range} (${distance})`;

    if (g.stage === 'taper') {
      if (!fullStrength) continue; // core-only: in de taper verandert er niets
      lines.push(
        `- ${where}: TAPER — maximaal 1 krachttraining (sport "kracht", type "kracht") in deze periode, ingekort tot ${TAPER_STRENGTH_MINUTES} min (durationMinutes ${TAPER_STRENGTH_MINUTES}): de helft van de sets, niet tot falen, geen nieuwe oefeningen. Niet op de dag vóór een sleutelsessie. Core (7 min) mag zoals normaal.`
      );
    } else if (g.stage === 'wedstrijdweek') {
      const activationDays: number[] = [];
      for (let i = g.from; i <= g.to; i++) if ((days[i] ?? 0) >= ACTIVATION_MIN_DAYS) activationDays.push(i);
      const activation = !fullStrength
        ? ''
        : activationDays.length > 0
          ? ` Hooguit één lichte activatie (sport "kracht", type "activatie", durationMinutes ${ACTIVATION_MINUTES}, banden en lichaamsgewicht), en alleen op ${activationDays.map((i) => dayLabel(i)).join(', ')}.`
          : ' Ook geen activatie meer: daarvoor zit de wedstrijd te dichtbij.';
      lines.push(
        `- ${where}: WEDSTRIJDWEEK — ${fullStrength ? 'GEEN krachttraining van ~40 min.' : 'geen extra kracht.'}${activation} Core (7 min) maximaal ${RACE_WEEK_MAX_CORE}× in deze periode.`
      );
    } else {
      lines.push(`- ${where}: LAATSTE DAGEN — geen kracht en geen core (geen enkele sessie met sport "kracht").`);
    }
  }

  if (lines.length === 0) return null;
  return `KRACHT RONDOM DE WEDSTRIJD (gaat vóór de algemene krachtregels — een frisse wedstrijd is belangrijker dan de krachtprikkel; opgebouwde kracht verdwijnt niet in twee weken, spierpijn op de racedag kost wél tijd):
${lines.join('\n')}${fullStrength ? '\nDe algemene "2× kracht per week" geldt alleen voor de dagen buiten deze periodes; een krachttraining hierbinnen telt mee in dat weektotaal.' : ''}`;
}

function isStrengthSession(s: TrainingSession): boolean {
  return s.sport === 'kracht';
}

/**
 * Vangnet na de schema-generatie: dwingt de regels hierboven af op het plan, ook
 * als het model ze negeerde. Dagen in `skipDays` (index 0..13, bv. een expliciete
 * dagvoorkeur van de atleet) worden niet aangepast maar tellen wel mee.
 *
 * Geeft een nieuw plan terug plus het aantal aanpassingen (voor de log).
 */
export function enforceStrengthTaper(
  plan: TrainingWeek[],
  daysToRaceByDay: (number | null)[] | null | undefined,
  skipDays: Set<number> = new Set()
): { plan: TrainingWeek[]; changes: number } {
  if (!Array.isArray(daysToRaceByDay) || daysToRaceByDay.every((d) => strengthTaperStage(d) === 'normaal')) {
    return { plan, changes: 0 };
  }
  const copy: TrainingWeek[] = JSON.parse(JSON.stringify(plan));
  // Tellers per periode van één wedstrijd: sleutel = fase + dag-index van de race.
  const used = new Map<string, number>();
  const bump = (key: string) => used.set(key, (used.get(key) ?? 0) + 1);
  let changes = 0;

  for (const week of copy) {
    for (const day of week.days) {
      const i = (week.weekNumber - 1) * 7 + day.dayIndex;
      const d = daysToRaceByDay[i] ?? null;
      const stage = strengthTaperStage(d);
      if (stage === 'normaal' || d === null) continue;
      const raceKey = `${stage}:${i + d}`;
      const skip = skipDays.has(i);

      const kept: TrainingSession[] = [];
      for (const s of day.sessions) {
        if (!isStrengthSession(s)) {
          kept.push(s);
          continue;
        }
        const kind = strengthKind(s);
        const coreKey = `core:${raceKey}`;
        const strengthKey = `kracht:${raceKey}`;

        if (skip) {
          bump(kind === 'core' ? coreKey : strengthKey);
          kept.push(s);
          continue;
        }

        if (stage === 'raceklaar') {
          changes++;
          continue;
        }

        if (kind === 'core') {
          if (stage === 'wedstrijdweek' && (used.get(coreKey) ?? 0) >= RACE_WEEK_MAX_CORE) {
            changes++;
            continue;
          }
          bump(coreKey);
          kept.push(s);
          continue;
        }

        // Kracht of activatie: maximaal één per periode.
        if ((used.get(strengthKey) ?? 0) >= 1) {
          changes++;
          continue;
        }
        if (stage === 'taper') {
          bump(strengthKey);
          if ((s.durationMinutes ?? 0) > TAPER_STRENGTH_MINUTES) {
            kept.push({ ...s, durationMinutes: TAPER_STRENGTH_MINUTES });
            changes++;
          } else {
            kept.push(s);
          }
          continue;
        }
        // Wedstrijdweek: alleen een lichte activatie, en alleen tot dag −5.
        if (d < ACTIVATION_MIN_DAYS) {
          changes++;
          continue;
        }
        bump(strengthKey);
        if (kind === 'activatie' && (s.durationMinutes ?? 0) <= ACTIVATION_MINUTES) {
          kept.push(s);
        } else {
          kept.push({
            ...s,
            type: 'activatie',
            durationMinutes: ACTIVATION_MINUTES,
            description: 'Lichte activatie: banden en lichaamsgewicht',
          });
          changes++;
        }
      }

      if (kept.length === 0) {
        day.isRestDay = true;
        day.sessions = [{ sport: 'rust', type: 'rust', description: 'Rustdag — fris naar de wedstrijd' }];
      } else {
        day.sessions = kept;
      }
    }
  }

  return { plan: copy, changes };
}
