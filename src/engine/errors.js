// Single error type for every business-rule rejection, so callers can rely on `instanceof`
// (class names are mangled in minified builds, so never compare constructor names).
export class DomainError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function assertDate(d, label = 'date') {
  if (typeof d !== 'string' || !DATE_RE.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`)) || new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) !== d) {
    throw new DomainError('VALIDATION', `${label} must be a valid date (YYYY-MM-DD)`);
  }
  return d;
}
