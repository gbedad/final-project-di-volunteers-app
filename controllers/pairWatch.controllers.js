// "Binômes à surveiller": what the team did about a pair (never sent to
// the tutor)
import { addWatchAction } from '../services/pairWatch.js';

export const createWatchAction = async (req, res) => {
  try {
    const result = await addWatchAction(Number(req.params.id), req.body || {}, req.user?.userid || null);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  } catch (err) {
    if (err.original?.code === '42P01') {
      return res.status(503).json({ error: 'Le suivi n’est pas encore activé (migration à faire)' });
    }
    console.log(err);
    res.status(500).json({ error: 'Le suivi n’a pas pu être enregistré' });
  }
};
