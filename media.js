import { Fault } from './fault.js';
import { fields, text, LIMITS } from './model.js';
const mime = {
  image: ['image/jpeg', 'image/png', 'image/webp'], video: ['video/mp4'],
  audio: ['audio/ogg; codecs=opus', 'audio/ogg', 'audio/mpeg', 'audio/mp4'],
  document: ['application/pdf', 'application/zip', 'application/octet-stream', 'text/plain']
};
export function mediaInput(value) {
  fields(value, ['type', 'data_base64', 'mime_type', 'filename', 'voice']);
  if (typeof value.type !== 'string' || !Object.hasOwn(mime, value.type) || !mime[value.type].includes(value.mime_type)) throw new Fault(400, 'invalid_media_type');
  const data = value.data_base64;
  if (typeof data !== 'string' || data.length > Math.ceil(LIMITS.media / 3) * 4 || data.length % 4 || /[^A-Za-z0-9+/=]/.test(data) || data.indexOf('=') !== -1 && data.indexOf('=') < data.length - (data.endsWith('==') ? 2 : 1)) throw new Fault(400, 'invalid_media_data');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) throw new Fault(400, 'invalid_media_data');
  if (!bytes.length || bytes.length > LIMITS.media) throw new Fault(413, 'media_too_large');
  if (value.voice !== undefined && typeof value.voice !== 'boolean') throw new Fault(400, 'invalid_voice');
  if (value.voice && (value.type !== 'audio' || !value.mime_type.startsWith('audio/ogg'))) throw new Fault(400, 'voice_requires_ogg_opus');
  const signature = bytes.subarray(0, 16);
  if (value.type === 'image' && !(value.mime_type === 'image/jpeg' && signature[0] === 255 && signature[1] === 216 || value.mime_type === 'image/png' && signature.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) || value.mime_type === 'image/webp' && signature.toString('ascii', 0, 4) === 'RIFF' && signature.toString('ascii', 8, 12) === 'WEBP')) throw new Fault(400, 'media_signature_mismatch');
  if (value.mime_type.startsWith('audio/ogg') && signature.toString('ascii', 0, 4) !== 'OggS') throw new Fault(400, 'media_signature_mismatch');
  if (value.voice && !bytes.subarray(0, 4096).includes(Buffer.from('OpusHead'))) throw new Fault(400, 'voice_requires_ogg_opus');
  if (['video/mp4', 'audio/mp4'].includes(value.mime_type) && signature.toString('ascii', 4, 8) !== 'ftyp') throw new Fault(400, 'media_signature_mismatch');
  if (value.mime_type === 'audio/mpeg' && !(signature.toString('ascii', 0, 3) === 'ID3' || signature[0] === 255 && (signature[1] & 224) === 224)) throw new Fault(400, 'media_signature_mismatch');
  if (value.mime_type === 'application/pdf' && signature.toString('ascii', 0, 5) !== '%PDF-') throw new Fault(400, 'media_signature_mismatch');
  if (value.mime_type === 'application/zip' && ![0x04034b50, 0x06054b50, 0x08074b50].some(v => bytes.length >= 4 && bytes.readUInt32LE(0) === v)) throw new Fault(400, 'media_signature_mismatch');
  const filename = text(value.filename ?? 'attachment', 180);
  if (/[\x00-\x1f\x7f/\\]/.test(filename)) throw new Fault(400, 'invalid_filename');
  return { ...value, filename };
}
