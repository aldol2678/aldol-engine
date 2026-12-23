// ALDOL ENGINE NEXT M0.1 — RENDER BACKEND CONTRACT LAB (Gate A, research only, NON-CANONICAL)
// Error codes and the Result shape shared by every contract call.
// Contract calls never throw for expected failures: they return a frozen Result.

export const ErrorCode = Object.freeze({
  BAD_CONFIG: 'E_BAD_CONFIG',
  BAD_STATE: 'E_BAD_STATE',
  DISPOSED: 'E_DISPOSED',
  DEVICE_LOST: 'E_DEVICE_LOST',
  CAPABILITY_UNKNOWN: 'E_CAPABILITY_UNKNOWN',
  CAPABILITY_UNSUPPORTED: 'E_CAPABILITY_UNSUPPORTED',
  RECOVERY_DENIED: 'E_RECOVERY_DENIED',
  BAD_FRAME: 'E_BAD_FRAME',
  FRAME_NOT_SNAPSHOT: 'E_FRAME_NOT_SNAPSHOT',
  BAD_RESIZE: 'E_BAD_RESIZE',
  RESIZE_STORM: 'E_RESIZE_STORM',
  BUDGET_EXCEEDED: 'E_BUDGET_EXCEEDED',
  ALLOC_FAILED: 'E_ALLOC_FAILED',
  STALE_HANDLE: 'E_STALE_HANDLE',
  DOUBLE_FREE: 'E_DOUBLE_FREE',
  GENERATION_MISMATCH: 'E_GENERATION_MISMATCH',
  RELEASE_FAILED: 'E_RELEASE_FAILED', // M0.1B: the device did not confirm a release
  OWNERSHIP_UNKNOWN: 'E_OWNERSHIP_UNKNOWN', // M0.1D: the device did not say whether it holds an object
  REENTRANT: 'E_REENTRANT',
  INTERNAL: 'E_INTERNAL',
});

const KNOWN_CODES = new Set(Object.values(ErrorCode));
export const isErrorCode = (code) => KNOWN_CODES.has(code);

// Thrown only inside the lab (driver SPI, validators). The contract wrapper converts it to a Result.
export class ContractError extends Error {
  constructor(code, reason, message) {
    super(message ?? `${code}:${reason}`);
    this.name = 'ContractError';
    this.code = code;
    this.reason = reason;
  }
}

export const ok = (value) => Object.freeze({ ok: true, value });

export const fail = (code, reason, message) =>
  Object.freeze({
    ok: false,
    error: Object.freeze({ code, reason: String(reason), message: String(message ?? `${code}:${reason}`) }),
  });

// Bounded, side-effect-free description of an arbitrary thrown value (hostile values included).
export function describeThrown(e) {
  try {
    if (e instanceof ContractError) return `${e.code}:${e.reason}`;
    if (e instanceof Error) return `${e.name}: ${String(e.message).slice(0, 200)}`;
    return `non-error throw of type ${typeof e}`;
  } catch {
    return 'undescribable throw';
  }
}
