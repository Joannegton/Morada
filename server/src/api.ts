import { createApp, type AppOptions, type RouteDef } from './app.ts';
import { authRoutes, type AuthDeps } from './auth-routes.ts';
import { packageRoutes } from './package-routes.ts';

export interface ApiOptions extends Omit<AppOptions, 'routes'>, AuthDeps {
  /** Rotas dos próximos PRs (e rotas de teste). Entram no mesmo registro: sem `action`, a API não sobe. */
  extraRoutes?: readonly RouteDef[];
}

/** O registro de rotas da API: autenticação mais as demais. A matriz rotas x papéis (S15) sai daqui. */
export function apiRoutes(o: AuthDeps & { extraRoutes?: readonly RouteDef[] }): RouteDef[] {
  return [...authRoutes(o), ...packageRoutes(), ...(o.extraRoutes ?? [])];
}

/** Sobe a API; registro inválido (rota sem `action`) lança aqui, e o processo não sobe. */
export function createApi(o: ApiOptions) {
  const { extraRoutes: _extra, passwords: _p, loginPerMinute: _l, passwordPerWindow: _w, ...app } = o;
  return createApp({ ...app, routes: apiRoutes(o) });
}
