export const SERVER_NAME = 'sapi-alpha.local';
export const ALPN_PROTOCOL = 'sapi-alpha/1';
export const WIRE_VERSION = 1;
export const DEFAULT_PORT = 47631;

export const ROLES = Object.freeze(['interaction', 'tactics', 'operator']);
export const NEIGHBORS = Object.freeze({
  interaction: ['tactics'],
  tactics: ['interaction', 'operator'],
  operator: ['tactics'],
});
