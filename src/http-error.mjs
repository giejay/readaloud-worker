// Shared HTTP error type with status code and optional machine-readable code.

export class HttpError extends Error {
  /** @param {string} [code] a machine-readable reason, e.g. "no-epub" */
  constructor(status, message, code) {
    super(message)
    this.status = status
    this.code = code
  }
}
