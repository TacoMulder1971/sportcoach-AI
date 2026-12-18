import { NextRequest, NextResponse } from 'next/server';
import Anthropic from '@anthropic-ai/sdk';
import { CLAUDE_MODELS, createClaudeMessage, extractText } from '@/lib/claude';
import { AthleteProfilePayload, buildAthleteProfileText, coachPersona } from '@/lib/athlete';

export async function POST(request: NextRequest) {
  try {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return NextResponse.json({ error: 'API key ontbreekt' }, { status: 500 });

    const { nutritionLog, todayTraining, garminHealth, daysUntilRace, raceContext, athleteProfile } = await request.json();
    const profile = (athleteProfile ?? null) as AthleteProfilePayload | null;
    // Zonder profiel blijft het de triatloncoach (backward-compat).
    const persona = coachPersona(profile);
    if (!nutritionLog) return NextResponse.json({ error: 'Geen voedingsdata' }, { status: 400 });

    const client = new Anthropic({ apiKey });

    let prompt = `Je bent een sportvoedingscoach die samenwerkt met een ${persona}. Geef in 2-4 zinnen concrete feedback op de voeding van vandaag.
Focus op: timing rond training, koolhydraten voor energie, eiwit voor herstel, hydratatie. Wees direct en praktisch.
Spreek informeel (je/jij). Geen opsommingen, gewone zinnen.

VOEDING VANDAAG:
- Calorieën: ${nutritionLog.calories} kcal
- Koolhydraten: ${nutritionLog.carbsG}g
- Eiwit: ${nutritionLog.proteinG}g
- Vet: ${nutritionLog.fatG}g\n`;
    // Yazio levert geen vezels (altijd 0) — dan niet noemen, anders gaat de coach erover vallen.
    if (nutritionLog.fiberG > 0) prompt += `- Vezels: ${nutritionLog.fiberG}g\n`;

    const profileText = buildAthleteProfileText(profile);
    if (profileText) prompt += `\n${profileText}\n`;

    if (todayTraining && !todayTraining.isRestDay) {
      prompt += `\nTRAINING VANDAAG:\n`;
      for (const s of todayTraining.sessions) {
        prompt += `- ${s.sport} ${s.type}: ${s.durationMinutes}min in ${s.zone}\n`;
      }
    } else {
      prompt += `\nVANDAAG: Rustdag of geen training gepland.\n`;
    }

    if (garminHealth?.sleepDurationHours) {
      prompt += `\nSLAAP: ${garminHealth.sleepDurationHours}u, HRV: ${garminHealth.avgOvernightHrv || '?'}ms\n`;
    }

    prompt += `\n${raceContext || `Nog ${daysUntilRace} dagen tot de wedstrijd.`}`;

    const response = await createClaudeMessage(client, {
      model: CLAUDE_MODELS.haiku,
      max_tokens: 1500,
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content: prompt }],
    });

    const feedback = extractText(response);
    return NextResponse.json({ feedback });
  } catch (error) {
    console.error('Nutrition feedback error:', error);
    return NextResponse.json({ error: 'Kon geen feedback genereren' }, { status: 500 });
  }
}
