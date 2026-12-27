export type SettingsRole = "admin" | "operator" | "viewer";

export function canManageSettingsUsers(role: SettingsRole | undefined) {
  return role === "admin";
}

export function canAssignAdminRole(user: { totpEnabled: boolean; totpConfigured: boolean }) {
  return user.totpEnabled && user.totpConfigured;
}
