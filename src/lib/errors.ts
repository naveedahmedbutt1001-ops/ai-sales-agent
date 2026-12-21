/** An integration or key is missing. Not retryable until the owner configures it. */
export class ConfigurationRequiredError extends Error {
  constructor(public readonly integration: string, message?: string) {
    super(message ?? `${integration} requires configuration`);
    this.name = "ConfigurationRequiredError";
  }
}

/** A budget, quota or approval gate blocked the action. Not retryable automatically. */
export class BlockedError extends Error {
  constructor(message: string, public readonly reason: string) {
    super(message);
    this.name = "BlockedError";
  }
}

/** Temporary failure (rate limit, 5xx, network). Retry with backoff. */
export class RetryableError extends Error {
  constructor(message: string, public readonly retryAfterSeconds?: number) {
    super(message);
    this.name = "RetryableError";
  }
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
