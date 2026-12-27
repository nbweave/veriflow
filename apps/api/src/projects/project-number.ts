export const SPRINT500_SYSTEM_PROJECT_NUMBER = "SPRINT500-REGISTRATION";

const RESERVED_SYSTEM_PROJECT_NUMBERS = new Set([SPRINT500_SYSTEM_PROJECT_NUMBER]);

export function isReservedSystemProjectNumber(projectNumber: string) {
  return RESERVED_SYSTEM_PROJECT_NUMBERS.has(projectNumber.trim());
}
