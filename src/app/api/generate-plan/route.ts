import { NextRequest, NextResponse } from 'next/server';
import Anthropic from '@anthropic-ai/sdk';
import { CLAUDE_MODELS, createClaudeMessage, extractText } from '@/lib/claude';
import { TrainingWeek, DayPreference } from '@/lib/types';
import { AthleteProfilePayload, buildAthleteProfileText, buildSportConstraintText, buildStrengthStrategyText, buildStrengthFormatRule, coachPersona, isMultiSportAthlete, wantsFullStrength } from '@/lib/athlete';
import { buildStrengthTaperText, enforceStrengthTaper } from '@/lib/strength-taper';
import { buildHrvCoachText, buildReadinessFactorText, remainingRecoveryHours, formatRecoveryTime } from '@/lib/training-load';
import { SWIM_PACE_RULE } from '@/lib/swim';

export const maxDuration = 60; // Vercel timeout: twee-traps (Opus-redenering + snelle JSON) past hierin

interface PhaseScheduleWeek {
  weekNumber: number;
  range: string;          // "10 aug – 16 aug"
  phaseLabel: string;
  phaseDescription: string;
  goals?: string[];
}

interface PhaseScheduleTransition {
  date: string;           // "16 aug"
  dayName: string;        // "zondag"
  weekNumber: number;
  from: string;
  to: string;
}

const VALID_SPORTS = ['zwemmen', 'fietsen', 'hardlopen', 'mountainbike', 'kracht', 'rust'];
const VALID_ZONES = ['Z1', 'Z2', 'Z3', 'Z4', 'Z5'];
const DAY_NAMES = ['Maandag', 'Dinsdag', 'Woensdag', 'Donderdag', 'Vrijdag', 'Zaterdag', 'Zondag'];

// Auto-repair veelvoorkomende AI-fouten vóór validatie
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function autoRepairPlan(data: any[]): any[] {
  if (!Array.isArray(data)) return data;
  for (const week of data) {
    if (!week?.days || !Array.isArray(week.days)) continue;
    for (let d = 0; d < week.days.length; d++) {
      const day = week.days[d];
      // Fix lege sessies → rustdag
      if (!Array.isArray(day.sessions) || day.sessions.length === 0) {
        day.isRestDay = true;
        day.sessions = [{
          sport: 'rust',
          type: 'rust',
          description: 'Rustdag — actief herstel of volledig rust',
        }];
      }
      // Fix ontbrekende dag-naam/index
      if (!day.day) day.day = DAY_NAMES[d];
      if (day.dayIndex === undefined) day.dayIndex = d;
    }
  }
  return data;
}

function validatePlan(data: unknown): { valid: boolean; plan?: TrainingWeek[]; errors: string[] } {
  const errors: string[] = [];
  if (!Array.isArray(data) || data.length !== 2) {
    return { valid: false, errors: ['Plan moet een array van 2 weken zijn'] };
  }
  for (let w = 0; w < 2; w++) {
    const week = data[w];
    if (week.weekNumber !== w + 1) errors.push(`Week ${w + 1}: weekNumber moet ${w + 1} zijn`);
    if (typeof week.label !== 'string' || !week.label) errors.push(`Week ${w + 1}: label ontbreekt`);
    if (!Array.isArray(week.days) || week.days.length !== 7) {
      errors.push(`Week ${w + 1}: moet 7 dagen hebben`);
      continue;
    }
    for (let d = 0; d < 7; d++) {
      const day = week.days[d];
      if (day.dayIndex !== d) errors.push(`Week ${w + 1} dag ${d}: dayIndex moet ${d} zijn`);
      if (day.day !== DAY_NAMES[d]) errors.push(`Week ${w + 1} dag ${d}: day moet "${DAY_NAMES[d]}" zijn`);
      if (typeof day.isRestDay !== 'boolean') errors.push(`Week ${w + 1} dag ${d}: isRestDay ontbreekt`);
      if (!Array.isArray(day.sessions) || day.sessions.length === 0) {
        errors.push(`Week ${w + 1} dag ${d}: minimaal 1 sessie nodig`);
        continue;
      }
      for (const s of day.sessions) {
        if (!VALID_SPORTS.includes(s.sport)) errors.push(`Ongeldige sport: ${s.sport}`);
        if (!s.type || !s.description) errors.push(`Sessie mist type of description`);
        if (s.zone && !VALID_ZONES.includes(s.zone)) errors.push(`Ongeldige zone: ${s.zone}`);
        if (s.sport !== 'rust' && (!s.durationMinutes || s.durationMinutes <= 0)) {
          errors.push(`Sessie mist durationMinutes`);
        }
      }
    }
  }
  return errors.length === 0
    ? { valid: true, plan: data as TrainingWeek[], errors: [] }
    : { valid: false, errors };
}

function planToText(plan: TrainingWeek[]): string {
  let text = '';
  for (const week of plan) {
    text += `\n${week.label}:\n`;
    for (const day of week.days) {
      if (day.isRestDay) {
        text += `- ${day.day}: Rust\n`;
      } else {
        for (const s of day.sessions) {
          text += `- ${day.day}: ${s.sport} ${s.type} (${s.durationMinutes}min ${s.zone || ''}) - ${s.description}\n`;
        }
      }
    }
  }
  return text;
}

function buildPreferencesText(dayPreferences: DayPreference[]): string {
  if (!dayPreferences || dayPreferences.length === 0) return '';
  let text = '\nDAGVOORKEUREN VAN DE ATLEET (respecteer deze wensen):\n';
  for (const pref of dayPreferences) {
    const dayName = DAY_NAMES[pref.dayIndex];
    text += `- Week ${pref.weekNumber}, ${dayName}: ${pref.preference}\n`;
  }
  return text;
}

const JSON_FORMAT_SPEC = `STRICT OUTPUT FORMAT:
Antwoord ALLEEN met een JSON code block. Geen andere tekst ervoor of erna.
Het JSON moet exact dit TypeScript type volgen:

type Sport = 'zwemmen' | 'fietsen' | 'hardlopen' | 'mountainbike' | 'kracht' | 'rust'
type HeartRateZone = 'Z1' | 'Z2' | 'Z3' | 'Z4' | 'Z5'

interface TrainingSession {
  sport: Sport
  type: string      // bv "interval", "duur", "tempo", "herstel", "brick", "techniek", "core", "kracht", "activatie", "rust"
  durationMinutes?: number  // verplicht behalve bij rust (kracht: 7 voor core, ~40 voor krachttraining, 15 voor activatie)
  zone?: HeartRateZone      // verplicht behalve bij rust EN kracht (kracht heeft GEEN zone)
  description: string       // max 10 woorden in het Nederlands
}

interface TrainingDay {
  day: string        // "Maandag" | "Dinsdag" | "Woensdag" | "Donderdag" | "Vrijdag" | "Zaterdag" | "Zondag"
  dayIndex: number   // 0=Maandag, 1=Dinsdag, ..., 6=Zondag
  sessions: TrainingSession[]
  isRestDay: boolean
}

interface TrainingWeek {
  weekNumber: 1 | 2
  label: string      // bv "Week 1 — Opbouw" of "Week 2 — Intensiteit"
  days: TrainingDay[] // altijd 7 dagen
}

Output: TrainingWeek[] (array van exact 2 weken)

\`\`\`json
[
  { "weekNumber": 1, "label": "...", "days": [...] },
  { "weekNumber": 2, "label": "...", "days": [...] }
]
\`\`\``;

function parseAndValidate(text: string): { valid: boolean; plan?: TrainingWeek[]; errors: string[] } {
  // Probeer meerdere manieren om JSON te extraheren
  const attempts = [
    text.match(/```json\s*([\s\S]*?)\s*```/)?.[1],  // ```json ... ```
    text.match(/```\s*(\[[\s\S]*?\])\s*```/)?.[1],  // ``` [ ... ] ```
    text.match(/(\[[\s\S]*\])/)?.[1],                // eerste [ tot laatste ]
    text,                                             // raw tekst
  ];
  for (const jsonStr of attempts) {
    if (!jsonStr) continue;
    try {
      const parsed = JSON.parse(jsonStr);
      const repaired = autoRepairPlan(parsed);
      return validatePlan(repaired);
    } catch {
      continue;
    }
  }
  return { valid: false, errors: ['Kon geen geldig JSON vinden in AI response'] };
}

export async function POST(request: NextRequest) {
  try {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: 'ANTHROPIC_API_KEY niet geconfigureerd' }, { status: 500 });
    }

    const body = await request.json();
    const {
      agenda,
      checkIns,
      garminData,
      trainingLoad,
      previousPlan,
      daysUntilRace,
      mode = 'generate',
      currentProposal,
      refinementFeedback,
      currentPhase,
      nextPhase,
      phaseSchedule,
      seasonContext,
      raceContext,
      goalsHistory,
      performanceSummary,
      hrZoneText,
      athleteProfile,
      previousStrategy,
      garminHealthArchive,
      strengthTaperDays,
    } = body;

    const client = new Anthropic({ apiKey });

    // Personalisatie: profieltekst, persona en kracht/sport-regels.
    // Zonder profiel (legacy) valt alles terug op het oude triatlon-gedrag.
    const profile = (athleteProfile ?? null) as AthleteProfilePayload | null;
    const profileText = buildAthleteProfileText(profile);
    const persona = coachPersona(profile);
    const sportConstraint = buildSportConstraintText(profile);
    // Bij verfijnen mag de atleet expliciet om een extra sport vragen.
    const sportConstraintSoft = buildSportConstraintText(profile, true);
    const strengthStrategy = buildStrengthStrategyText(profile);
    const strengthRule = buildStrengthFormatRule(profile);
    // Kracht rondom een wedstrijd: per dag van het blok de dagen tot de race
    // (client rekent dat uit). null als er geen race binnen twee weken valt.
    const strengthTaper = buildStrengthTaperText(strengthTaperDays, wantsFullStrength(profile));
    const multiSport = isMultiSportAthlete(profile);

    // --- REFINE MODE ---
    if (mode === 'refine' && currentProposal && refinementFeedback) {
      const currentPlanText = planToText(currentProposal);

      const refinePrompt = `Je bent My Sport Coach AI planmaker. Je hebt eerder een 2-weekse trainingsplanning gemaakt.

${profileText ? `${profileText}\n${sportConstraintSoft ? `${sportConstraintSoft}\n` : ''}\n` : ''}ATLEET: ${hrZoneText || 'Max HR 172 bpm, Zones: Z1(86-103 Herstel), Z2(103-120 Basis), Z3(120-138 Aeroob), Z4(138-155 Drempel), Z5(155-172 VO2max)'}
DOEL: ${raceContext || 'persoonlijke wedstrijd'}
DAGEN TOT WEDSTRIJD: ${daysUntilRace}

HUIDIG VOORSTEL:
${currentPlanText}

DE ATLEET WIL DEZE AANPASSINGEN:
${refinementFeedback}

Pas het schema aan op basis van de feedback. Behoud de algehele structuur maar verwerk de gevraagde wijzigingen.

REGELS:
- Geblokkeerde dagen (rustdagen) NIET wijzigen
- Balanceer de sporten van de atleet over de week
- Maximaal 2 sessies per dag
- ${SWIM_PACE_RULE}
${sportConstraintSoft ? `- ${sportConstraintSoft}\n` : ''}- Descriptions max 10 woorden, Nederlands
${strengthTaper ? `\n${strengthTaper}\nVraagt de atleet in de feedback om (meer) kracht, plan die dan in de vorm die hierboven voor die dag geldt; wijk alleen af bij een uitdrukkelijk verzoek om de volledige, zware sessie.\n` : ''}
${JSON_FORMAT_SPEC}`;

      const response = await createClaudeMessage(client, {
        model: CLAUDE_MODELS.haiku,
        max_tokens: 16000,
        output_config: { effort: 'low' },
        system: refinePrompt,
        messages: [{ role: 'user', content: 'Pas het trainingsschema aan volgens de feedback.' }],
      });

      const text = extractText(response);
      const result = parseAndValidate(text);

      if (!result.valid) {
        return NextResponse.json({ error: `Validatie mislukt: ${result.errors.join(', ')}` }, { status: 422 });
      }
      return NextResponse.json({ plan: result.plan });
    }

    // --- GENERATE MODE ---
    let previousPlanText = '';
    if (previousPlan && Array.isArray(previousPlan)) {
      previousPlanText = '\nVORIG SCHEMA (bouw hierop voort met geleidelijke progressie):\n';
      previousPlanText += planToText(previousPlan);
    }
    if (previousStrategy && typeof previousStrategy === 'string' && previousStrategy.trim().length > 0) {
      previousPlanText += `\nOVERWEGINGEN ACHTER HET VORIGE SCHEMA (jouw eerdere coachnotitie — evalueer aan de hand van de prestaties of deze aanpak werkte en bouw er logisch op voort):\n${previousStrategy}\n`;
    }

    let performanceText = '';
    if (performanceSummary && typeof performanceSummary === 'string') {
      performanceText += `\n${performanceSummary}\n`;
    }
    if (checkIns && checkIns.length > 0) {
      performanceText += '\nRECENTE CHECK-INS (gevoel na trainingen):\n';
      for (const ci of checkIns) {
        performanceText += `- ${ci.date} (${ci.trainingDay}): Gevoel ${ci.feeling}/5`;
        if (ci.note) performanceText += ` - "${ci.note}"`;
        performanceText += '\n';
      }
    }
    if (garminData?.activities?.length > 0) {
      performanceText += '\nRECENTE GARMIN ACTIVITEITEN:\n';
      for (const a of garminData.activities.slice(0, 3)) {
        performanceText += `- ${a.date}: ${a.activityName} (${a.sport}) - ${a.durationMinutes}min`;
        if (a.distanceKm > 0) performanceText += `, ${a.distanceKm}km`;
        if (a.avgHR > 0) performanceText += `, gem HR ${a.avgHR}`;
        performanceText += '\n';
      }
    }
    if (garminData?.health) {
      const h = garminData.health;
      performanceText += `\nHERSTEL: Slaap ${h.sleepDurationHours}u (score ${h.sleepScore}), rust HR ${h.restingHR}\n`;
      performanceText += `${buildHrvCoachText(h, Array.isArray(garminHealthArchive) ? garminHealthArchive : []) || `HRV ${h.avgOvernightHrv}ms (${h.hrvStatus})`}\n`;
      if (h.garminReadiness) {
        const rec = remainingRecoveryHours(h);
        performanceText += `Garmin Readiness ${h.garminReadiness}/100${rec ? `, herstel ${formatRecoveryTime(rec)}` : ''}\n`;
      }
      { const rf = buildReadinessFactorText(h); if (rf) performanceText += `${rf}\n`; }
    }
    if (trainingLoad) {
      performanceText += `\nTRAINING LOAD: ${trainingLoad.weekLoad} TRIMP (${trainingLoad.status})\n`;
    }

    let blockedText = '';
    if (agenda?.blockedDays?.length > 0) {
      blockedText = '\nGEBLOKKEERDE DAGEN (MOETEN rustdagen worden):\n';
      for (const bd of agenda.blockedDays) {
        const dayName = DAY_NAMES[bd.dayIndex];
        blockedText += `- Week ${bd.weekNumber}, ${dayName}`;
        if (bd.reason) blockedText += ` (reden: ${bd.reason})`;
        blockedText += '\n';
      }
    }
    if (agenda?.constraints) {
      blockedText += `\nEXTRA BEPERKINGEN: ${agenda.constraints}\n`;
    }

    const preferencesText = buildPreferencesText(agenda?.dayPreferences || []);

    // Fase-context. phaseSchedule beschrijft de fase per week van dít blok plus
    // eventuele fasegrenzen die er middenin vallen — currentPhase alleen is een
    // momentopname van de generatiedag en scheert beide weken over één kam.
    let phaseAdvice = '';
    if (phaseSchedule?.weeks?.length) {
      const weekLines = phaseSchedule.weeks
        .map((w: PhaseScheduleWeek) => `- Week ${w.weekNumber} (${w.range}): ${w.phaseLabel} — ${w.phaseDescription}${w.goals?.length ? `\n  Doelen: ${w.goals.join('; ')}` : ''}`)
        .join('\n');
      phaseAdvice = `FASEPLANNING VOOR DIT BLOK:\n${weekLines}`;
      if (phaseSchedule.transitions?.length) {
        const t = phaseSchedule.transitions
          .map((tr: PhaseScheduleTransition) => `op ${tr.date} (${tr.dayName}, week ${tr.weekNumber}) gaat de ${tr.from} over in de ${tr.to}`)
          .join('; ');
        phaseAdvice += `\nLET OP — FASEGRENS BINNEN DIT BLOK: ${t}. Plan de dagen ná die grens volgens de nieuwe fase; scheer de twee weken niet over één kam.`;
      } else {
        phaseAdvice += `\nDit hele blok valt binnen dezelfde fase.`;
      }
      if (phaseSchedule.nextPhaseAfterBlock) {
        phaseAdvice += `\nNa dit blok volgt: ${phaseSchedule.nextPhaseAfterBlock} (bouw hier naartoe).`;
      }
    } else if (currentPhase) {
      phaseAdvice = `HUIDIGE FASE: ${currentPhase.label} (${currentPhase.progressPercent}% voltooid)\n`;
      phaseAdvice += `Beschrijving: ${currentPhase.description}\n`;
      phaseAdvice += `Doelen deze fase:\n${currentPhase.goals.map((g: string) => `- ${g}`).join('\n')}`;
      if (nextPhase) phaseAdvice += `\nVolgende fase: ${nextPhase.label} (bouw hier naartoe)`;
    } else if (daysUntilRace > 56) {
      phaseAdvice = 'FASE: Basisfase — focus op aerobe basis, techniek, volume opbouwen.';
    } else if (daysUntilRace > 42) {
      phaseAdvice = 'FASE: Opbouwfase — intensiteit verhogen, race-specifieke sessies.';
    } else if (daysUntilRace > 21) {
      phaseAdvice = 'FASE: Piekfase — maximale belasting, brick trainingen, race-tempo.';
    } else if (daysUntilRace > 7) {
      phaseAdvice = 'FASE: Taperfase — volume verlagen, scherpte behouden.';
    } else {
      phaseAdvice = 'FASE: Wedstrijdweek — minimale belasting, rust en voorbereiding.';
    }

    // Gedeelde atleet-context voor beide traps
    const athleteContext = `${profileText ? `${profileText}\n${sportConstraint ? `${sportConstraint}\n` : ''}\n` : ''}ATLEET: ${hrZoneText || 'Max HR 172 bpm, Zones: Z1(86-103 Herstel), Z2(103-120 Basis), Z3(120-138 Aeroob), Z4(138-155 Drempel), Z5(155-172 VO2max)'}
${SWIM_PACE_RULE}
DOEL: ${raceContext || 'persoonlijke wedstrijd'}
DAGEN TOT WEDSTRIJD: ${daysUntilRace}
${phaseAdvice}
${seasonContext ? `\n${seasonContext}\n` : ''}${goalsHistory ? `\n${goalsHistory}\n` : ''}${blockedText}${preferencesText}${previousPlanText}${performanceText}`;

    // --- TRAP 1: Opus denkt na over de coachstrategie (extended thinking) ---
    const strategyPrompt = `Je bent een ervaren ${persona}. Analyseer de situatie van de atleet en bepaal de strategie voor de komende 2 trainingsweken. Schrijf GEEN schema in JSON — alleen je analyse en concrete richtlijnen.

${athleteContext}

Houd expliciet rekening met de PRESTATIES van de afgelopen weken:
- Is het volume/de intensiteit aan het stijgen, stabiel of dalend? Bouw logisch voort.
- Zijn er sporten die achterblijven of juist te zwaar belast zijn? Herbalanceer.
- Wat zeggen herstel (slaap, HRV, rust-HR) en training load over hoeveel belasting verantwoord is?
- Sluit de progressie aan op de huidige trainingsfase en de dagen tot de wedstrijd?
${seasonContext ? '- Blijf binnen het seizoensplan hierboven: dit blok is een uitwerking van dat kader, geen losse planning.\n' : ''}- Valt er een fasegrens middenin dit blok? Laat het verschil tussen week 1 en week 2 dan ook echt terugkomen in volume en intensiteit.

Geef je antwoord als beknopte coachnotitie in het Nederlands, KORT: maximaal 400 woorden in totaal:
1. KORTE ANALYSE (2-4 zinnen): hoe staat de atleet ervoor op basis van de recente prestaties en herstel.
2. STRATEGIE WEEK 1 en WEEK 2: belasting-progressie, accenten per discipline, intensiteitsverdeling, herstel.
3. CONCRETE SESSIE-RICHTLIJNEN per week: welke type sessies, ongeveer hoeveel en welke duur/zone${multiSport ? ', plus minimaal 1 brick-sessie per 2 weken' : ''}.
Wees specifiek met getallen (duur, zones) zodat een schema hier 1-op-1 op gebouwd kan worden.

${strengthStrategy}${strengthTaper ? `\n\n${strengthTaper}` : ''}`;

    // Bewust 'low' effort en een krapper token-budget: met seizoensplan, fase-
    // planning, vorige strategie en HRV-context liep trap 1 over de 60s-limiet
    // van Vercel heen (504 → niet-JSON antwoord). Zelfde keuze als /api/season-plan.
    const t0 = Date.now();
    const strategyResponse = await createClaudeMessage(client, {
      model: CLAUDE_MODELS.opus,
      max_tokens: 4000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
      system: `Je bent een ervaren, data-gedreven ${persona} die trainingsschema's afstemt op recente prestaties en herstel.`,
      messages: [{ role: 'user', content: strategyPrompt }],
    });

    const strategy = extractText(strategyResponse);
    console.log(`[generate-plan] strategie klaar in ${Math.round((Date.now() - t0) / 1000)}s`);

    // --- TRAP 2: Haiku zet de strategie snel om naar gevalideerde JSON ---
    const formatPrompt = `Je bent My Sport Coach AI planmaker. Zet de coachstrategie hieronder exact om naar een 2-weekse trainingsplanning als JSON.

${athleteContext}

COACHSTRATEGIE (volg deze exact):
${strategy}

REGELS:
- Volg de coachstrategie hierboven nauwgezet (belasting, accenten, sessietypes, zones).
- Geblokkeerde dagen MOETEN rustdagen zijn (sport:"rust", type:"rust", isRestDay:true)
- Respecteer de dagvoorkeuren van de atleet (tijdstippen, specifieke sporten)
- Maximaal 2 sessies per dag
${strengthRule}
${sportConstraint ? `- ${sportConstraint}\n` : ''}- Descriptions max 10 woorden, Nederlands
${strengthTaper ? `\n${strengthTaper}\n` : ''}
${JSON_FORMAT_SPEC}`;

    const response = await createClaudeMessage(client, {
      model: CLAUDE_MODELS.haiku,
      // Ruim budget: met kracht hebben de meeste dagen 2 sessies, dus de JSON is
      // groter. Te krap → afgekapte JSON → "Kon geen geldig JSON vinden".
      // Haiku 5.5: thinking telt mee en de tokenizer telt ~30% meer tokens.
      max_tokens: 16000,
      output_config: { effort: 'low' },
      system: formatPrompt,
      messages: [{ role: 'user', content: 'Genereer het trainingsschema als JSON volgens de strategie.' }],
    });

    const text = extractText(response);
    const result = parseAndValidate(text);
    console.log(`[generate-plan] klaar in ${Math.round((Date.now() - t0) / 1000)}s`);

    if (!result.valid || !result.plan) {
      return NextResponse.json({ error: `Validatie mislukt: ${result.errors.join(', ')}` }, { status: 422 });
    }

    // Vangnet: ook als het model de krachtregels rondom de wedstrijd negeerde,
    // haalt dit te veel kracht vlak voor de race eruit. Dagen met een expliciete
    // dagvoorkeur van de atleet blijven zoals ze zijn.
    const preferenceDays = new Set<number>(
      (agenda?.dayPreferences || []).map((p: DayPreference) => (p.weekNumber - 1) * 7 + p.dayIndex)
    );
    const enforced = enforceStrengthTaper(result.plan, strengthTaperDays, preferenceDays);
    if (enforced.changes > 0) {
      console.log(`[generate-plan] krachtregels rondom de wedstrijd: ${enforced.changes} aanpassing(en)`);
    }
    return NextResponse.json({ plan: enforced.plan, strategy });
  } catch (error) {
    console.error('Generate plan error:', error);
    return NextResponse.json({ error: 'Er ging iets mis bij het genereren van het schema' }, { status: 500 });
  }
}
