import { Router } from 'express';
import { requireAuth } from '../middleware/auth';

const router = Router();
let avisoTurn = false;

// STUN siempre; TURN solo si están sus tres variables.
router.get('/rtc/ice-servers', requireAuth, (_req, res) => {
  const { STUN_URLS, TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL } = process.env;
  const lista = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);
  const iceServers: object[] = [{ urls: lista(STUN_URLS || 'stun:stun.l.google.com:19302') }];
  const turn = [TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL];
  if (!avisoTurn && turn.some(Boolean) && !turn.every(Boolean)) {
    avisoTurn = true;
    console.warn('TURN incompleto: faltan TURN_URLS, TURN_USERNAME o TURN_CREDENTIAL; se omite TURN.');
  }
  if (TURN_URLS && TURN_USERNAME && TURN_CREDENTIAL) {
    iceServers.push({ urls: lista(TURN_URLS), username: TURN_USERNAME, credential: TURN_CREDENTIAL });
  }
  res.set('Cache-Control', 'no-store').json({ iceServers });
});

export default router;
