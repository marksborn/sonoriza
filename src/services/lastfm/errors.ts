/** Stable, safe diagnostic for Last.fm API error 33. Never retain provider text. */
export const LASTFM_PRO_REQUIRED = "LASTFM_PRO_REQUIRED" as const;

export class LastFmProRequiredError extends Error {
  readonly code = LASTFM_PRO_REQUIRED;

  constructor() {
    super(LASTFM_PRO_REQUIRED);
    this.name = "LastFmProRequiredError";
  }
}

/** Last.fm may report an API error in either an HTTP 200 or an error response. */
export function isLastFmProRequiredPayload(payload: unknown): boolean {
  return payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    (payload as Record<string, unknown>).error === 33;
}

export function throwIfLastFmProRequired(payload: unknown): void {
  if (isLastFmProRequiredPayload(payload)) throw new LastFmProRequiredError();
}
