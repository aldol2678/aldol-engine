// ALDOL ENGINE NEXT M0.1B — RENDER BACKEND CONTRACT LAB · public surface (Gate A, NON-CANONICAL).
export { ErrorCode, ContractError, isErrorCode } from './errors.mjs';
export { FRAME_VERSION, FRAME_LIMITS, createRenderFrame, isRenderFrame, encodeFrame, frameChecksum, fnv1a32 } from './frame.mjs';
export { RendererBackend, State, STATE_TABLE, CONTRACT_VERSION, SURFACE_LIMITS, BACKEND_DEFAULTS, validateSurface } from './backend.mjs';
export { Support, Evidence, KNOWN_FEATURES, VERIFIED_REAL_DRIVERS, REAL_GPU_STATUS, detectCapabilities, decideCapabilities } from './capabilities.mjs';
export { ResourceTable, RESOURCE_HARD_LIMITS, Scope, LEDGER_LIST_MAX, QuarantineStatus } from './resources.mjs';
export { createNullDriver, createNullRenderer } from './null-renderer.mjs';
export { createMockDevice, createMockBackend, MOCK_PROFILES, MOCK_COSTS } from './mock-device.mjs';
export { RenderHost, RECOVERY_CONFIRMATION, ABANDON_CONFIRMATION } from './host.mjs';
