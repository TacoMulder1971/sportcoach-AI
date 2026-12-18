'use client';

import { useEffect } from 'react';
import { todayIso } from '@/lib/dates';

/**
 * Laadt de app opnieuw zodra de kalenderdag is veranderd.
 *
 * Een PWA op de iPhone wordt vaak niet opnieuw gestart maar "hervat": de pagina
 * blijft in het geheugen staan en alles wat bij het laden over "vandaag" is
 * uitgerekend (training van vandaag, dagbericht, adherentie) hoort dan nog bij
 * gisteren. Bij terugkeren naar de app (zichtbaar/focus/pageshow) en elke minuut
 * zolang hij open staat, vergelijken we de dag met de dag van het laden.
 * Bezig met typen in een veld? Dan wachten we tot de volgende check, zodat er
 * geen invoer verloren gaat.
 */
export default function DayChangeWatcher() {
  useEffect(() => {
    const loadedDay = todayIso();
    let reloading = false;

    const isTyping = () => {
      const el = document.activeElement;
      return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || (el as HTMLElement).isContentEditable);
    };

    const check = () => {
      if (reloading || document.visibilityState !== 'visible') return;
      if (todayIso() === loadedDay || isTyping()) return;
      reloading = true;
      window.location.reload();
    };

    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    const timer = window.setInterval(check, 60_000);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
      window.clearInterval(timer);
    };
  }, []);

  return null;
}
