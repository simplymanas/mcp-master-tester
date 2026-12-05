// Which MCP protocol version to connect with. Shared by the command line (--protocol) and the web UI.
//   auto        ask with server/discover (2026-07-28 and later); if the server doesn't know it, connect
//               the 2025 way, with initialize. The default.
//   2026-07-28  that version only: no initialize, and an error if the server doesn't offer it.
//   2025-11-25 (or an older version)  initialize, offering that version only, and an error if the
//               server answers with another. Tests one version, and skips the server/discover probe.

export const PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const MODERN = (version) => version >= '2026';

export const PROTOCOL_HELP = `Protocol version: auto (default: server/discover, then initialize if the
                        server doesn't know it), or one version to require: ${PROTOCOL_VERSIONS.join(', ')}`;

// Client options for the v2 SDK's Client. timeout bounds the server/discover probe: on stdio a server
// that never answers it is taken to be a 2025 server once it runs out.
export function versionNegotiation(protocol = 'auto', timeout = 30000) {
  if (protocol === 'auto') return { mode: 'auto', probe: { timeoutMs: Math.max(1000, Math.round(timeout / 2)) } };
  if (!PROTOCOL_VERSIONS.includes(protocol)) {
    throw new Error(`--protocol must be auto or one of ${PROTOCOL_VERSIONS.join(', ')} (got "${protocol}")`);
  }
  return MODERN(protocol) ? { mode: { pin: protocol }, probe: { timeoutMs: timeout } } : { mode: 'legacy' };
}

// The rest of the Client options a version needs: an older version is offered on its own.
export function protocolOptions(protocol = 'auto', timeout = 30000) {
  const options = { versionNegotiation: versionNegotiation(protocol, timeout) };
  if (protocol !== 'auto' && !MODERN(protocol)) options.supportedProtocolVersions = [protocol];
  return options;
}
