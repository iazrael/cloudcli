// voiceRoutes: used by the server entrypoint to mount authenticated TTS endpoints.
export { voiceRoutes } from './voice.routes.js';
export { localAsr } from './sherpa-asr/local-asr.service.js';
export { asrModelRoutes } from './sherpa-asr/model.routes.js';

// Server composition root mounts streaming ticket/status routes and WS callback.
export { createVoiceStreamGateway } from './voice-stream.gateway.js';
// Websocket chat binds the report slot to the server-created run, never a client handle.
export {reportHub} from './sherpa-tts/report-hub.js';
