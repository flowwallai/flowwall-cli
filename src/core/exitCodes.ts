export const EXIT_CODES = {
  OK: 0,
  GENERAL: 1,
  USAGE: 2,
  AUTH: 3,
  CREDITS_OR_PLAN: 4,
  RATE_LIMIT: 5,
  TASK_FAILED: 6,
  TIMEOUT_OR_MANUAL: 7,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];
