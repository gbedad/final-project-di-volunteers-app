// Pairs without weekly slot: sessions fixed week by week (exceptional
// sessions in addition, set by the team or the tutor). "Créneaux à fixer"
// (page "À traiter"): those with nothing fixed for next week. For now the
// team calls the tutor: nothing is sent automatically.
import { addDays, offDayFinder, parisToday, weekOf } from './schoolCalendar.js';
import { breaksOf } from './pairBreaks.js';
import { extrasOf } from './extraSessions.js';

export const WEEK_NOTE = 'Fixée par le tuteur';
// What the team asks the tutor
export const PLAN_ASK = 'Fixez votre/vos séance(s) de la semaine prochaine';

// pairs: active pairs (demonstration ones left out). Returns
// [{ pair, week: { from, to } }] for those with nothing fixed next week,
// unless the whole week is off (holidays, unless the pair goes on, or
// "Pas de séance" said in advance)
export const toPlan = async (pairs) => {
  const flexible = pairs.filter((p) => p.status === 'actif' && p.flexible_schedule);
  if (!flexible.length) return [];
  const from = addDays(weekOf(parisToday()), 7);
  const to = addDays(from, 6);
  const ids = flexible.map((p) => p.id);
  const [extras, breaks, { off }] = await Promise.all([extrasOf(ids, from, to), breaksOf(ids, from), offDayFinder()]);
  const days = Array.from({ length: 7 }, (_, i) => addDays(from, i));
  return flexible
    .filter((p) => !(extras[p.id] || []).length)
    .filter((p) =>
      days.some((d) => {
        const holiday = off(d);
        if (holiday && (holiday === 'Jour férié' || !p.during_holidays)) return false;
        return !(breaks[p.id] || []).some((b) => d >= b.from && d <= b.to);
      })
    )
    .map((pair) => ({ pair, week: { from, to } }));
};
