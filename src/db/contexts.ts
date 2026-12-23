/** Contextos AAD: amarram cada registro cifrado ao seu lugar (impedem trocar um por outro). */
export const pkgContext = (id: string) => `pkg:${id}`;
export const sigContext = (id: string) => `sig:${id}`;
export const contactContext = (id: string) => `contact:${id}`;
export const staffContext = (id: string) => `staff:${id}`;
export const SETTINGS_CONTEXT = 'settings';
export const auditContext = (id: string) => `audit:${id}`;
