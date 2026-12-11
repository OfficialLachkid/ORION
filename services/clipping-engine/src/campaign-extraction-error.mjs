export class CampaignExtractionSectionError extends Error {
  constructor({ section, attempt, code, detail, cause }) {
    super(`Campaign extraction section ${section} failed (${code}) on attempt ${attempt}.`);
    this.name = 'CampaignExtractionSectionError';
    this.section = section;
    this.attempt = attempt;
    this.code = code;
    this.detail = String(detail || '').slice(0, 1000);
    this.retryable = code !== 'validation_failed';
    if (cause) this.cause = cause;
  }
}
