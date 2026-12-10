export class AppError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const notFound = (what: string) => new AppError(`${what} not found`, 'NOT_FOUND', 404);
export const conflict = (msg: string, details?: Record<string, unknown>) => new AppError(msg, 'CONFLICT', 409, details);
export const badRequest = (msg: string, details?: Record<string, unknown>) => new AppError(msg, 'BAD_REQUEST', 400, details);

export function newId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}${rand}`;
}
