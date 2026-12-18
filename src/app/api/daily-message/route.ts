import { NextRequest, NextResponse } from 'next/server';
import Anthropic from '@anthropic-ai/sdk';
import { CLAUDE_MODELS, createClaudeMessage, extractText } from '@/lib/claude';
import { buildVerifiedFactsBlock } from '@/lib/fact-check';
import { getAmsterdamNow, relativeDayLabel } from '@/lib/coach-dates';
import { AthleteProfilePayload, buildAthleteProfileText } from '@/lib/athlete';
import { buildHrvCoachText, buildReadinessFactorText, remainingRecoveryHours, formatRecoveryTime } from '@/lib/training-load';

export async function POST(request: NextRequest) {
  try {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: 'ANTHROPIC_API_KEY niet geconfigureerd' }, { status: 500 });
    }

    const { todayTraining, yesterdayTraining, yesterdayCheckOut, garminHealth, garminActivities, trainingLoad, readiness, daysUntilRace, weekNumber, dayInCycle, localDateTime, raceContext, goalsHistory, equipmentAttention, athleteProfile, garminHealthArchive, sportZones, racePrep } = await request.json();
    const profileText = buildAthleteProfileText((athleteProfile ?? null) as AthleteProfilePayload | null);

    // Gebruik Amsterdam tijdzone direct op de server (betrouwbaarder dan client localDateTime)
    const now = new Date();
    const ams = getAmsterdamNow(now);
    const { timeStr, dagdeel, dayName, dateStr } = ams;
    const days = ['zondag', 'maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag'];

    // Bouw de prompt op
    let prompt = `Je bent My Sport Coach AI. Genereer een kort, persoonlijk dagbericht voor de atleet (3-5 zinnen).
Spreek informeel (je/jij), wees warm en motiverend. Gebruik GEEN emojis of icoontjes — niet in de lopende tekst en ook niet aan het begin.
INTENSITEIT: hardlopen en fietsen stuur je op hartslag (bpm); ZWEMMEN stuur je altijd op tempo per 100 meter (min:sec per 100m, bijv. "2:15 per 100m") — noem bij zwemmen nooit bpm, min/km of km/u.
BELANGRIJK: Het is nu ${timeStr} (${dagdeel}). Pas je begroeting aan: gebruik "goedemorgen" alleen 's ochtends, "goedemiddag" 's middags, "goedenavond" 's avonds.

DATA-INTEGRITEIT (KRITIEK):
- Verzin NOOIT HR-waarden, snelheden, zones, watt of tempo. Gebruik alleen wat letterlijk in deze prompt staat.
- Als er een blok "GEVERIFIEERDE FEITEN" of "VERGELIJKING" staat: behandel die als waarheid en spreek deze niet tegen.
- Bij multisport-activiteiten: gebruik per onderdeel de splits, niet het totaal-gemiddelde.
- Als data ontbreekt: zeg dat eerlijk in plaats van te gokken.
- TIMING (KRITIEK): noem een activiteit alleen "gisteren" als die het label [GISTEREN] heeft, en "vandaag" alleen bij [VANDAAG]. Voor alles ouder: gebruik de WEEKDAG-naam uit het label (bijv. "woensdag"), NIET "gisteren" of "eergisteren". Verzin NOOIT wanneer iets gedaan is.

${profileText ? `${profileText}\n\n` : ''}ATLEET: ${raceContext || `Traint voor een wedstrijd (nog ${daysUntilRace} dagen).`}

VANDAAG: ${dayName} ${dateStr}, week ${weekNumber} van de cyclus (dag ${dayInCycle}/14).\n`;

    if (goalsHistory) {
      prompt += `\n${goalsHistory}\n`;
    }

    // Training van vandaag
    const isRestDay = !todayTraining || todayTraining.isRestDay;

    // Bepaal of training van vandaag al is gedaan (activiteit in Garmin van vandaag)
    const amsterdamTodayStr = ams.isoDate;
    const todayGarminActs = (garminActivities || []).filter((a: { date: string }) => a.date === amsterdamTodayStr);
    const plannedSports: string[] = !isRestDay && todayTraining?.sessions
      ? todayTraining.sessions.map((s: { sport: string }) => s.sport.toLowerCase())
      : [];
    const todayCompletedActs = todayGarminActs.filter((a: { sport: string }) =>
      plannedSports.includes((a.sport || '').toLowerCase())
    );
    const trainingAlGedaan = !isRestDay && todayCompletedActs.length > 0;

    if (!isRestDay) {
      prompt += `\nTRAINING VANDAAG (gepland):\n`;
      for (const s of todayTraining.sessions) {
        // Inclusief omschrijving: die bevat de opbouw van de sessie, precies
        // zoals de Schema- en Home-tab die tonen.
        prompt += `- ${s.sport} ${s.type}: ${s.durationMinutes}min in ${s.zone}${s.description ? ` — "${s.description}"` : ''}\n`;
      }
      if (trainingAlGedaan) {
        prompt += `\nSTATUS: TRAINING VAN VANDAAG IS AL GEDAAN. Zie de volgende Garmin-activiteit(en) van vandaag:\n`;
        for (const a of todayCompletedActs) {
          prompt += `- ${a.activityName}: ${a.durationMinutes}min, gem HR ${a.avgHR}${a.distanceKm > 0 ? `, ${a.distanceKm}km` : ''}${a.avgPace ? `, ${a.avgPace}` : ''}\n`;
        }
        prompt += `BELANGRIJK: De atleet heeft de training van vandaag AL afgerond. Spreek NIET over de training in toekomende tijd. Geef feedback op de geleverde prestatie en richt je verder op herstel voor de rest van de dag of op de volgende trainingsdag.\n`;
      } else if (todayGarminActs.length > 0) {
        prompt += `\nLET OP: er is vandaag al een activiteit geregistreerd (${todayGarminActs.map((a: { activityName: string }) => a.activityName).join(', ')}) maar die matcht niet met de geplande sport. De geplande training staat mogelijk nog open.\n`;
      }
    } else {
      prompt += `\n>>> RUSTDAG VANDAAG <<<\n`;
      prompt += `Vandaag staat er GEEN training in het schema. Het is een bewuste rustdag — herstel is de "training".\n`;
      prompt += `KRITIEK: Spoor de atleet NIET aan om te trainen. Suggereer GEEN sport-sessies. Focus op herstel, slaap, voeding en mentale rust.\n`;
      if (todayGarminActs.length > 0) {
        prompt += `NB: er is vandaag wel een activiteit geregistreerd (${todayGarminActs.map((a: { activityName: string }) => a.activityName).join(', ')}) — dat was waarschijnlijk een lichte beweging, géén reden om de rustdag te negeren.\n`;
      }
    }

    // Recap laatste check-out — met correcte datum-labeling
    if (yesterdayCheckOut) {
      const amsterdamToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(now);
      const checkOutDate = yesterdayCheckOut.date; // "2026-03-26"
      const todayDateObj = new Date(amsterdamToday);
      const checkOutDateObj = new Date(checkOutDate);
      const daysAgo = Math.round((todayDateObj.getTime() - checkOutDateObj.getTime()) / 86400000);
      const checkOutDayName = days[checkOutDateObj.getDay()];
      const checkOutDateNl = checkOutDateObj.toLocaleDateString('nl-NL', { day: 'numeric', month: 'long' });

      let checkOutLabel: string;
      if (daysAgo <= 1) {
        checkOutLabel = 'GISTEREN (recap)';
      } else {
        checkOutLabel = `LAATSTE CHECK-OUT (${checkOutDayName} ${checkOutDateNl}, ${daysAgo} dagen geleden)`;
      }

      prompt += `\n${checkOutLabel}:\n`;
      const gisterenWasRust = !yesterdayCheckOut.trainingDay || yesterdayCheckOut.trainingDay === 'Rustdag';
      prompt += `- ${gisterenWasRust ? 'Rustdag' : `Training: ${yesterdayCheckOut.trainingDay}`}\n`;
      prompt += `- Gevoel: ${yesterdayCheckOut.feeling}/5`;
      if (yesterdayCheckOut.note) prompt += ` - "${yesterdayCheckOut.note}"`;
      prompt += '\n';

      if (daysAgo > 1) {
        prompt += `BELANGRIJK: Er zaten ${daysAgo - 1} dag(en) zonder check-out. Houd rekening met de gap — de atleet heeft mogelijk ook in die periode getraind (zie Garmin-activiteiten).\n`;
      }

      const lastCoachMsg = yesterdayCheckOut.messages?.filter((m: { role: string }) => m.role === 'assistant').slice(-1)[0];
      if (lastCoachMsg) {
        prompt += `- Conclusie coach destijds: "${lastCoachMsg.content.substring(0, 200)}"\n`;
      }
    } else {
      prompt += `\nGEEN CHECK-OUT DATA beschikbaar. Baseer je bericht alleen op Garmin en het schema.\n`;
    }

    // Garmin data
    if (garminHealth) {
      prompt += `\nGEZONDHEID:\n`;
      if (garminHealth.sleepScore > 0) prompt += `- Slaap: ${garminHealth.sleepDurationHours}u (score ${garminHealth.sleepScore}/100)\n`;
      prompt += `- Rust HR: ${garminHealth.restingHR} bpm\n`;
      { const hrvText = buildHrvCoachText(garminHealth, Array.isArray(garminHealthArchive) ? garminHealthArchive : []); if (hrvText) prompt += `- ${hrvText}\n`; }
      if (garminHealth.garminReadiness) {
        const rec = remainingRecoveryHours(garminHealth);
        prompt += `- Garmin Readiness: ${garminHealth.garminReadiness}/100${rec ? `, herstel nog ~${formatRecoveryTime(rec)}` : rec === 0 ? ', hersteltijd voorbij' : ''}\n`;
      }
      { const rf = buildReadinessFactorText(garminHealth); if (rf) prompt += `- ${rf}\n`; }
      prompt += `- Body Battery: ${garminHealth.bodyBatteryChange > 0 ? '+' : ''}${garminHealth.bodyBatteryChange}\n`;
      if (garminHealth.avgRespirationRate) prompt += `- Ademhaling (slaap): ${garminHealth.avgRespirationRate}/min\n`;
      if (garminHealth.lactateThresholdHR || garminHealth.lactateThresholdPace) {
        const ltParts: string[] = [];
        if (garminHealth.lactateThresholdHR) ltParts.push(`${garminHealth.lactateThresholdHR} bpm`);
        if (garminHealth.lactateThresholdPace) ltParts.push(garminHealth.lactateThresholdPace);
        prompt += `- Lactaatdrempel: ${ltParts.join(' · ')} (gebruik voor concrete zone-advies)\n`;
      }
    }

    if (garminActivities && garminActivities.length > 0) {
      prompt += `\nRECENTE ACTIVITEITEN (let op de timing per activiteit — gebruik die exact):\n`;
      for (const a of garminActivities.slice(0, 3)) {
        // Relatief dag-label zodat de coach niet gokt ("gisteren" terwijl het 4 dagen geleden was).
        const relLabel = relativeDayLabel(a.date, amsterdamTodayStr);
        prompt += `- [${relLabel}] ${a.activityName} (${a.date}${a.startTime ? ` om ${a.startTime}` : ''}): ${a.durationMinutes}min`;
        if (a.distanceKm > 0) prompt += `, ${a.distanceKm}km`;
        if (a.avgPace) prompt += `, tempo ${a.avgPace}`;
        if (a.avgHR > 0) prompt += `, gem HR ${a.avgHR}`;
        if (a.maxHR > 0) prompt += `, max HR ${a.maxHR}`;
        if (a.trainingEffectAerobic > 0) prompt += `, TE aerobic ${a.trainingEffectAerobic}/5`;
        if (a.trainingEffectAnaerobic > 0) prompt += `, TE anaerobic ${a.trainingEffectAnaerobic}/5`;
        if (a.elevationGain > 0) prompt += `, ${a.elevationGain}m stijging`;
        if (a.avgRunCadence > 0) prompt += `, cadans ${a.avgRunCadence} spm`;
        if (a.avgBikeCadence > 0) prompt += `, cadans ${a.avgBikeCadence} rpm`;
        if ((a.avgPower || 0) > 0) prompt += `, ${a.avgPower}W${(a.normalizedPower || 0) > 0 ? ` (NP ${a.normalizedPower}W)` : ''}`;
        if ((a.trainingStressScore || 0) > 0) prompt += `, TSS ${a.trainingStressScore}`;
        prompt += `, ${a.calories} kcal\n`;
        if (a.hrZones && a.hrZones.length > 0) {
          prompt += `  HR zone verdeling: ${a.hrZones.map((z: { zone: string; minutes: number }) => `${z.zone}: ${z.minutes}min`).join(', ')}\n`;
        }
        if (a.splits && a.splits.length > 1) {
          prompt += `  Blokken: ${a.splits.map((s: { distance: number; durationSeconds: number; avgHR: number; avgPower?: number; sport?: string }, i: number) => {
            const m = Math.floor(s.durationSeconds / 60);
            const sec = s.durationSeconds % 60;
            const dist = s.distance > 0 ? (s.distance < 1 ? `${Math.round(s.distance * 1000)}m` : `${s.distance}km`) : '';
            const sportLabel = s.sport ? `${s.sport} ` : '';
            return `${i + 1}) ${sportLabel}${dist} ${m}:${sec.toString().padStart(2, '0')}${s.avgHR > 0 ? ` HR${s.avgHR}` : ''}${(s.avgPower || 0) > 0 ? ` ${s.avgPower}W` : ''}`;
          }).join(', ')}\n`;
        }
      }
      prompt += 'Gebruik deze gedetailleerde data (incl. zone-verdeling) voor specifiek, inhoudelijk advies.\n';
    }

    // Detecteer afwijking van schema
    if (garminActivities && garminActivities.length > 0) {
      const amsterdamToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(now);
      const yesterdayDate = new Date(now);
      yesterdayDate.setDate(yesterdayDate.getDate() - 1);
      const amsterdamYesterday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(yesterdayDate);

      const gisterenActiviteiten = garminActivities.filter((a: { date: string }) => a.date === amsterdamYesterday);
      const vandaagActiviteiten = garminActivities.filter((a: { date: string }) => a.date === amsterdamToday);

      // GEVERIFIEERDE FEITEN: vandaag (als training al gedaan)
      if (trainingAlGedaan && todayTraining?.sessions && todayCompletedActs.length > 0) {
        prompt += buildVerifiedFactsBlock('vandaag', todayTraining.sessions, todayCompletedActs, sportZones);
      }

      // GEVERIFIEERDE FEITEN: gisteren (om recap onderbouwd te maken)
      if (yesterdayTraining && !yesterdayTraining.isRestDay && yesterdayTraining.sessions && gisterenActiviteiten.length > 0) {
        prompt += buildVerifiedFactsBlock('gisteren', yesterdayTraining.sessions, gisterenActiviteiten, sportZones);
      }

      const deviations: string[] = [];

      // Gisteren training gepland maar geen activiteit geregistreerd?
      if (yesterdayTraining && !yesterdayTraining.isRestDay && gisterenActiviteiten.length === 0) {
        const sports = yesterdayTraining.sessions?.map((s: { sport: string }) => s.sport).join('/') ?? 'training';
        deviations.push(`Gisteren stond ${sports} gepland maar er is geen activiteit in Garmin geregistreerd.`);
      }

      // Vandaag al getraind maar nog geen check-out gedaan? (alleen als het daadwerkelijk matcht met schema)
      if (trainingAlGedaan) {
        deviations.push(`De training van vandaag is al gedaan maar er is nog geen check-out — vraag de atleet vriendelijk om in te checken.`);
      } else if (!isRestDay && vandaagActiviteiten.length > 0) {
        const names = vandaagActiviteiten.map((a: { activityName: string }) => a.activityName).join(', ');
        deviations.push(`Vandaag is al een activiteit (${names}) geregistreerd die niet matcht met de geplande sport. Vraag of het schema aangepast moet worden.`);
      }

      if (deviations.length > 0) {
        prompt += `\nSCHEMA-AFWIJKING GEDETECTEERD:\n`;
        for (const d of deviations) prompt += `- ${d}\n`;
        prompt += `Benoem dit vriendelijk. Als er trainingen zijn verschoven, stel dan voor of het schema aangepast moet worden.\n`;
      }
    }

    // Load & readiness
    if (trainingLoad) {
      prompt += `\nTRAINING LOAD: ${trainingLoad.weekLoad} TRIMP (${trainingLoad.status})\n`;
    }
    if (readiness) {
      const maxScore = readiness.maxScore ?? 9;
      prompt += `GEREEDHEID: ${readiness.score}/${maxScore} - ${readiness.label}`;
      if (readiness.dataComplete === false) {
        prompt += ` (LET OP: data incompleet — niet alle factoren konden gemeten worden, waarschijnlijk horloge 's nachts uit. Beoordeel niet streng en suggereer eventueel om vannacht weer te dragen voor betere data.)`;
      }
      prompt += '\n';
    }
    if (equipmentAttention && typeof equipmentAttention === 'string' && equipmentAttention.trim().length > 0) {
      prompt += `\nMATERIAAL-ATTENTIE:\n${equipmentAttention}\nNoem dit kort als er ruimte is — geen verplicht onderwerp.\n`;
    }
    // Praktische wedstrijdvoorbereiding: in de laatste dagen vóór een race is een
    // lege accu een echt risico, dus dit is bewust WEL een verplichte zin.
    if (racePrep && typeof racePrep === 'string' && racePrep.trim().length > 0) {
      prompt += `\n${racePrep}\nNoem dit VERPLICHT in één korte, praktische zin (geen opsomming met opsommingstekens).\n`;
    }

    // Instructies voor afwisseling
    const trainingTopics = ['techniek', 'voeding/hydratatie', 'mentale kracht', 'motivatie', 'wedstrijdvoorbereiding', 'pacing-strategie'];
    const restTopics = ['slaap en herstel', 'voeding op rustdagen', 'mobiliteit/stretching', 'mentale rust', 'hydratatie'];
    const topicIndex = now.getDate() % (isRestDay ? restTopics.length : trainingTopics.length);
    const topic = isRestDay ? restTopics[topicIndex] : trainingTopics[topicIndex];
    prompt += `\nVERPLICHT ONDERWERP VOOR TIP: ${topic}.`;

    if (isRestDay) {
      prompt += `\n\nSTRUCTUUR (RUSTDAG):
1. Erken kort dat het een rustdag is — positief framen als bewuste keuze voor herstel
2. Verwijs eventueel naar de laatste training (als er data is) met de JUISTE dag/timing: was het zwaar, is rust nu logisch?
3. Geef een concrete tip over "${topic}" die past bij een rustdag
4. Als er een schema-afwijking is: benoem het vriendelijk en stel voor of het schema aangepast moet worden
BELANGRIJK: Geef GEEN aansporing om te trainen. Rust IS de training vandaag.
Houd het bij 3-5 zinnen totaal. Niet meer.`;
    } else if (trainingAlGedaan) {
      prompt += `\n\nSTRUCTUUR (TRAINING VANDAAG AL GEDAAN):
1. Feliciteer/bevestig dat de training van vandaag gedaan is (gebruik de Garmin-data voor een concrete observatie)
2. Korte feedback op de prestatie (HR, pace, etc.) — wat ging goed of kan beter
3. Geef een concrete tip over "${topic}" gericht op herstel of de rest van de dag
4. Vermeld eventueel kort wat er morgen op het schema staat
BELANGRIJK: Spreek NOOIT over de training in toekomende tijd ("ga ervoor", "zet door", "blijf kalm in het begin"). De training is al afgerond.
Houd het bij 3-5 zinnen totaal. Niet meer.`;
    } else {
      prompt += `\n\nSTRUCTUUR (TRAININGSDAG):
1. Begin met een korte terugblik op de laatste training — gebruik de JUISTE dag (zie het dag-label per activiteit). Zeg alleen "gisteren" als het écht gisteren was; gebruik anders de weekdag-naam (bijv. "woensdag"). Was de laatste training al een paar dagen geleden, benoem dat dan eerlijk.
2. Benoem kort wat vandaag op het programma staat
3. Geef een korte, concrete tip over "${topic}"
4. Als er een schema-afwijking is: benoem het vriendelijk en stel voor of aanpassing nodig is (bijv. "wil je dat ik het schema aanpas?")
Houd het bij 3-5 zinnen totaal. Niet meer.`;
    }

    const client = new Anthropic({ apiKey });

    const response = await createClaudeMessage(client, {
      model: CLAUDE_MODELS.haiku,
      // Haiku 5.5 denkt standaard na en dat telt mee in max_tokens: 'low' + ruim budget.
      max_tokens: 2048,
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content: prompt }],
    });

    const content = extractText(response);

    return NextResponse.json({ message: content });
  } catch (error) {
    console.error('Daily message API error:', error);
    return NextResponse.json({ error: 'Kon dagbericht niet genereren' }, { status: 500 });
  }
}
