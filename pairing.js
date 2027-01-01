import { Fault } from './fault.js';

// Local display lifetime, not a promise about WhatsApp's own code validity.
export const PAIRING_TTL_MS = 60000;
export const PAIRING_COOLDOWN_MS = 60000;
export const PAIRING_TIMEOUT_MS = 25000;
export function pairingPhone(value) {
  if (typeof value !== 'string' || !/^\+?[1-9][0-9]{6,14}$/.test(value)) throw new Fault(400, 'invalid_phone');
  return value.replace(/^\+/, '');
}
export const maskedPhone = phone => `***${phone.slice(-4)}`;
export const validPairingCode = code => typeof code === 'string' && /^[A-Z0-9]{8}$/.test(code);
