import { NextRequest, NextResponse } from 'next/server';
import Anthropic from '@anthropic-ai/sdk';
import { CLAUDE_MODELS, createClaudeMessage, extractText } from '@/lib/claude';
import { TrainingWeek } from '@/lib/types';
import { AthleteProfilePayload, buildAthleteProfileText, buildSportConstraintText, wantsFullStrength } from '@/lib/athlete';
import { buildStrengthTaperText, enforceStrengthTaper } from '@/lib/strength-taper';
import { SWIM_PACE_RULE } from '@/lib/swim';

// Sonnet geeft het hele 2-weekse schema terug: met echte data 35-37s gemeten.
export const maxDuration = 60;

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

export async function POST(request: NextRequest) {
  try {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: 'ANTHROPIC_API_KEY niet geconfigureerd' }, { status: 500 });
    }

    const { currentPlan, weekNumber, dayIndex, adjustmentRequest, daysUntilRace, raceContext, hrZoneText, athleteProfile, planStrategy, recoveryContext, seasonContext, strengthTaperDays } = await request.json();

    if (!currentPlan || !adjustmentRequest) {
      return NextResponse.json({ error: 'Verplichte velden ontbreken' }, { status: 400 });
    }

    const dayName = DAY_NAMES[dayIndex] || 'onbekend';
    const currentPlanText = planToText(currentPlan);
    const profile = (athleteProfile ?? null) as AthleteProfilePayload | null;
    const profileText = buildAthleteProfileText(profile);
    // De atleet vraagt hier zelf een aanpassing — een expliciet verzoek om een
    // andere sport mag dus wél worden gehonoreerd (allowExplicitRequest).
    const sportConstraint = buildSportConstraintText(profile, true);
    // Kracht rondom een wedstrijd, per dag van het schema (null = geen race binnen twee weken).
    const strengthTaper = buildStrengthTaperText(strengthTaperDays, wantsFullStrength(profile));

    const systemPrompt = `Je bent My Sport Coach AI planmaker. De atleet wil een ad-hoc aanpassing aan zijn trainingsschema.

${profileText ? `${profileText}\n\n` : ''}ATLEET: ${hrZoneText || 'Max HR 172 bpm, Zones: Z1(86-103 Herstel), Z2(103-120 Basis), Z3(120-138 Aeroob), Z4(138-155 Drempel), Z5(155-172 VO2max)'}
DOEL: ${raceContext || 'persoonlijke wedstrijd'}
DAGEN TOT WEDSTRIJD: ${daysUntilRace}

HUIDIG SCHEMA:
${currentPlanText}
${seasonContext ? `\n${seasonContext}\n` : ''}${planStrategy ? `\nCOACHSTRATEGIE ACHTER DIT SCHEMA (bewaak deze opzet — je aanpassing mag de bedoeling van het schema niet slopen):\n${planStrategy}\n` : ''}${recoveryContext ? `\nHERSTELSTATUS VAN DE ATLEET (belangrijk): ${recoveryContext}.
INTENSITEIT-GATE: bevat de aan te passen dag een zware sessie (type interval/tempo/drempel/VO2 of zone Z4/Z5) én blijft het herstel achter (zie hierboven)? Verlaag dan proactief de intensiteit — schakel naar Z2/duurwerk, verkort de sessie, of verplaats het intensieve blok naar later in de week wanneer het herstel weer op orde is — en leg dat in één zin uit in de description. Doe dit óók als de atleet er niet expliciet om vraagt, tenzij de atleet nadrukkelijk om behoud van de intensiteit vraagt.\n` : ''}
AANPASSING GEVRAAGD VOOR: Week ${weekNumber}, ${dayName}
VERZOEK: ${adjustmentRequest}

Pas het schema aan. Als de wijziging gevolgen heeft voor andere dagen (bv. training verschuiven), pas die ook aan.
Behoud de rest van het schema zoveel mogelijk intact.

REGELS:
- Balanceer de sporten van de atleet over de week
- Maximaal 2 sessies per dag
- Behoud bestaande krachtsessies (sport:"kracht") zoveel mogelijk; kracht heeft GEEN zone${strengthTaper ? ' — behalve rondom de wedstrijd: volg op elke dag die je aanpast, en elke dag waar je kracht naartoe verschuift, de regels hieronder. Vraagt de atleet zelf om kracht, plan die dan in de vorm die daar voor die dag geldt; wijk alleen af bij een uitdrukkelijk verzoek om de volledige, zware sessie' : ''}
- ${SWIM_PACE_RULE}
${sportConstraint ? `- ${sportConstraint}\n` : ''}- Descriptions in het Nederlands
${strengthTaper ? `\n${strengthTaper}\n` : ''}
STRICT OUTPUT FORMAT:
Antwoord ALLEEN met een JSON code block. Geen andere tekst ervoor of erna.
Het JSON moet exact dit TypeScript type volgen:

type Sport = 'zwemmen' | 'fietsen' | 'hardlopen' | 'mountainbike' | 'kracht' | 'rust'
type HeartRateZone = 'Z1' | 'Z2' | 'Z3' | 'Z4' | 'Z5'

interface TrainingSession {
  sport: Sport
  type: string              // kracht: "core" (7min), "kracht" (~40min) of "activatie" (15min, alleen vlak voor een wedstrijd)
  durationMinutes?: number  // verplicht behalve bij rust
  zone?: HeartRateZone      // verplicht behalve bij rust EN kracht (kracht heeft GEEN zone)
  description: string
}

interface TrainingDay {
  day: string        // "Maandag" | "Dinsdag" | "Woensdag" | "Donderdag" | "Vrijdag" | "Zaterdag" | "Zondag"
  dayIndex: number   // 0=Maandag, 1=Dinsdag, ..., 6=Zondag
  sessions: TrainingSession[]
  isRestDay: boolean
}

interface TrainingWeek {
  weekNumber: 1 | 2
  label: string
  days: TrainingDay[] // altijd 7 dagen
}

Output: TrainingWeek[] (array van exact 2 weken)

\`\`\`json
[
  { "weekNumber": 1, "label": "...", "days": [...] },
  { "weekNumber": 2, "label": "...", "days": [...] }
]
\`\`\``;

    const client = new Anthropic({ apiKey });

    // 'low' effort: snelle aanpassing. Ruim budget — het hele 2-weekse schema komt
    // als JSON terug, en thinking telt mee in max_tokens.
    const response = await createClaudeMessage(client, {
      model: CLAUDE_MODELS.sonnet,
      max_tokens: 8000,
      output_config: { effort: 'low' },
      system: systemPrompt,
      messages: [{ role: 'user', content: 'Pas het trainingsschema aan.' }],
    });

    const text = extractText(response);

    const jsonMatch = text.match(/```json\s*([\s\S]*?)\s*```/);
    const jsonStr = jsonMatch ? jsonMatch[1] : text;

    try {
      const parsed = JSON.parse(jsonStr);
      const repaired = autoRepairPlan(parsed);
      const result = validatePlan(repaired);
      if (!result.valid || !result.plan) {
        return NextResponse.json({ error: `Validatie mislukt: ${result.errors.join(', ')}` }, { status: 422 });
      }
      // Vangnet voor de krachtregels rondom de wedstrijd. Het model past ook
      // andere dagen aan; de dag waar de atleet zelf om vroeg blijft zoals gevraagd.
      const adjustedDay = (Number(weekNumber) - 1) * 7 + Number(dayIndex);
      const enforced = enforceStrengthTaper(result.plan, strengthTaperDays, new Set([adjustedDay]));
      if (enforced.changes > 0) {
        console.log(`[adjust-day] krachtregels rondom de wedstrijd: ${enforced.changes} aanpassing(en)`);
      }
      return NextResponse.json({ plan: enforced.plan });
    } catch {
      return NextResponse.json({ error: 'Kon geen geldig JSON vinden in AI response' }, { status: 422 });
    }
  } catch (error) {
    console.error('Adjust day error:', error);
    return NextResponse.json({ error: 'Er ging iets mis bij het aanpassen' }, { status: 500 });
  }
}
