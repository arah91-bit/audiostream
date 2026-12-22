/** Fixed, listener-safe explanations for actionable acquisition failures. */
export class AcquisitionError extends Error {}

/** A different release of the same edition can still pass verification. */
export class RecordingMismatch extends AcquisitionError {}
