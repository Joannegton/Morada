import { condoRoutes, type CondoLimits } from './condo-routes.ts';
import { createApp, type AppOptions, type RouteDef } from './app.ts';
import { authRoutes, type AuthDeps } from './auth-routes.ts';
import { packageRoutes } from './package-routes.ts';
import { teamRoutes, type TeamDeps } from './team-routes.ts';

export interface ApiOptions extends Omit<AppOptions, 'routes'>, AuthDeps, Pick<TeamDeps, 'createPerHour' | 'resetPerHour' | 'createPerCondoHour' | 'resetPerCondoHour'> {
  /** Limites do "Avisar" (padrões de produção quando ausente). */
  condoLimits?: CondoLimits;
  /** Rotas dos próximos PRs (e rotas de teste). Entram no mesmo registro: sem `action`, a API não sobe. */
  extraRoutes?: readonly RouteDef[];
}

/** O registro de rotas da API: autenticação mais as demais. A matriz rotas x papéis (S15) sai daqui. */
export function apiRoutes(o: AuthDeps & Pick<TeamDeps, 'createPerHour' | 'resetPerHour' | 'createPerCondoHour' | 'resetPerCondoHour'> & { extraRoutes?: readonly RouteDef[]; condoLimits?: CondoLimits }): RouteDef[] {
  return [...authRoutes(o), ...packageRoutes(), ...condoRoutes(o.condoLimits), ...teamRoutes(o), ...(o.extraRoutes ?? [])];
}

/** Sobe a API; registro inválido (rota sem `action`) lança aqui, e o processo não sobe. */
export function createApi(o: ApiOptions) {
  const { extraRoutes: _extra, condoLimits: _cl, passwords: _p, loginPerMinute: _l, passwordPerWindow: _w, createPerHour: _c, resetPerHour: _r, createPerCondoHour: _cc, resetPerCondoHour: _rc, ...app } = o;
  return createApp({ ...app, routes: apiRoutes(o) });
}
