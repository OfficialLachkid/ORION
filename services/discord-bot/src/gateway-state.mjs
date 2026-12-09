const API_VERSION = '10';
const ENCODING = 'json';

const TERMINAL_CLOSE_CODES = new Set([
  4004,
  4010,
  4011,
  4012,
  4013,
  4014,
]);

export function buildGatewayConnectionUrl(baseUrl) {
  const url = new URL(baseUrl);
  url.searchParams.set('v', API_VERSION);
  url.searchParams.set('encoding', ENCODING);
  return url.toString();
}

export function hasResumableSession(sessionState, sequence) {
  return Boolean(
    sessionState?.sessionId &&
    sessionState?.resumeGatewayUrl &&
    sequence !== null &&
    sequence !== undefined
  );
}

export function getReconnectPlan({ closeCode, shuttingDown, sessionState, sequence }) {
  if (shuttingDown) {
    return { shouldReconnect: false, shouldResume: false };
  }

  if (TERMINAL_CLOSE_CODES.has(closeCode)) {
    return { shouldReconnect: false, shouldResume: false };
  }

  // Close codes 1000 (normal) and 1001 (going away) can be sent by
  // Discord's gateway for session expiry or routine server rotation.
  // Prior logic treated them as "we must have shut down ourselves"
  // and stopped reconnecting — but intentional shutdowns already set
  // shuttingDown above. Treat 1000/1001 as reconnectable; because
  // the session may be invalidated, force a fresh identify (do not
  // resume) so the bot comes back online cleanly and starts receiving
  // interactions again.
  if (closeCode === 1000 || closeCode === 1001) {
    return { shouldReconnect: true, shouldResume: false };
  }

  return {
    shouldReconnect: true,
    shouldResume: hasResumableSession(sessionState, sequence),
  };
}

export function createEmptySessionState() {
  return {
    sessionId: '',
    resumeGatewayUrl: '',
  };
}
