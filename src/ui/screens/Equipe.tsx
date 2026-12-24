import { useEffect, useRef, useState } from 'preact/hooks';
import { can, canCreateUser, ROLES, type Role } from '../../../shared/domain/permissions.ts';
import { ROLE_LABEL, type Me } from '../../api/auth';
import { errorText } from '../../api/client';
import { createUser, editUser, listTeam, resetPassword, setActive, type Provisional, type TeamUser } from '../../api/team';
import { usernameProblem } from '../../domain/staff';
import { UsernameField } from '../components/LoginFields';

const NAME_MAX = 60;

/** Senha provisória: aparece uma vez, com aviso. Fechar descarta (nada fica guardado). */
function ProvisionalCard({ name, username, prov, onClose }: { name: string; username: string; prov: Provisional; onClose: () => void }) {
  const title = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    title.current?.focus(); // leitor de tela anuncia o título; a senha não é lida em voz alta sozinha
  }, []);
  return (
    <section class="card card--danger stack" role="status" data-testid="provisoria">
      <h2 ref={title} tabIndex={-1}>
        Senha provisória de {name}
      </h2>
      <p>
        Usuário: <strong>{username}</strong>
      </p>
      <p class="center" data-testid="provisoria-senha">
        <strong>{prov.tempPassword}</strong>
      </p>
      <p class="warning">
        Anote agora: ela aparece só desta vez e vale {prov.validHours} h. A pessoa troca no primeiro acesso. Passe pessoalmente, não por mensagem.
      </p>
      <button type="button" class="btn btn--primary" onClick={onClose}>
        Já anotei
      </button>
    </section>
  );
}

type Mode = 'idle' | 'edit' | 'reset' | 'off';

function PersonRow({ me, user, onChanged, onProvisional }: { me: Me; user: TeamUser; onChanged: (u: TeamUser) => void; onProvisional: (u: TeamUser, p: Provisional) => void }) {
  const [mode, setMode] = useState<Mode>('idle');
  const [name, setName] = useState(user.name);
  const [role, setRole] = useState<Role>(user.role);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const roles = ROLES.filter((r) => canCreateUser(me.user.role, r));

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await fn();
      setMode('idle');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      const change: { name?: string; role?: Role } = {};
      if (name.trim() !== user.name) change.name = name;
      if (role !== user.role) change.role = role;
      if (Object.keys(change).length > 0) onChanged(await editUser(user.id, change));
    });
  const reset = () =>
    run(async () => {
      onProvisional(user, await resetPassword(user.id));
    });
  const toggle = () => run(async () => onChanged(await setActive(user.id, !user.active)));

  return (
    <li class="card stack" data-testid="pessoa" data-username={user.username}>
      <div class="row row--between">
        <span>
          <strong>{user.name}</strong>
          {user.self && <span class="tag">você</span>}
          <br />
          <small class="muted">
            {user.username} · {ROLE_LABEL[user.role]}
          </small>
        </span>
        <span>
          {!user.active && <span class="tag tag--warn">desativada</span>}
          {user.active && user.mustChangePassword && <span class="tag">senha provisória</span>}
        </span>
      </div>
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      {user.manageable && mode === 'idle' && (
        <div class="row">
          <button type="button" class="btn btn--small" onClick={() => { setName(user.name); setRole(user.role); setMode('edit'); }}>
            Editar
          </button>
          {user.active && can(me.user.role, 'redefinir-senha') && (
            <button type="button" class="btn btn--small" onClick={() => setMode('reset')}>
              Redefinir senha
            </button>
          )}
          <button type="button" class="btn btn--small" onClick={() => (user.active ? setMode('off') : void toggle())} disabled={busy}>
            {user.active ? 'Desativar' : 'Reativar'}
          </button>
        </div>
      )}
      {mode === 'edit' && (
        <form class="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <label class="field">
            Nome
            <input type="text" value={name} maxLength={NAME_MAX} disabled={busy} onInput={(e) => setName(e.currentTarget.value)} />
          </label>
          {roles.length > 0 && (
            <label class="field">
              Papel
              <select value={role} disabled={busy} onChange={(e) => setRole(e.currentTarget.value as Role)}>
                {roles.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABEL[r]}
                  </option>
                ))}
              </select>
            </label>
          )}
          {role !== user.role && <p class="muted">Mudar o papel encerra as sessões abertas da pessoa.</p>}
          <div class="row">
            <button type="submit" class="btn btn--primary btn--small" disabled={busy || !name.trim()} aria-busy={busy}>
              {busy ? 'Salvando…' : 'Salvar'}
            </button>
            <button type="button" class="btn btn--ghost btn--small" disabled={busy} onClick={() => setMode('idle')}>
              Cancelar
            </button>
          </div>
        </form>
      )}
      {mode === 'reset' && (
        <div class="stack">
          <p>Gerar uma senha provisória nova para {user.name}? A senha atual deixa de valer e as sessões abertas dela terminam.</p>
          <div class="row">
            <button type="button" class="btn btn--primary btn--small" disabled={busy} aria-busy={busy} onClick={() => void reset()}>
              {busy ? 'Gerando…' : 'Gerar senha'}
            </button>
            <button type="button" class="btn btn--ghost btn--small" disabled={busy} onClick={() => setMode('idle')}>
              Cancelar
            </button>
          </div>
        </div>
      )}
      {mode === 'off' && (
        <div class="stack">
          <p>Desativar {user.name}? A pessoa deixa de entrar e as sessões abertas terminam. O histórico fica.</p>
          <div class="row">
            <button type="button" class="btn btn--danger btn--small" disabled={busy} aria-busy={busy} onClick={() => void toggle()}>
              {busy ? 'Desativando…' : 'Desativar'}
            </button>
            <button type="button" class="btn btn--ghost btn--small" disabled={busy} onClick={() => setMode('idle')}>
              Cancelar
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

/** Equipe: lista, nova pessoa, editar, redefinir senha e desativar. O servidor decide o que cada um pode; a tela só esconde. */
export function Equipe({ me, onProvisionalOpen }: { me: Me; onProvisionalOpen?: (open: boolean) => void }) {
  const [users, setUsers] = useState<TeamUser[] | null>(null);
  const [error, setError] = useState('');
  const [prov, setProv] = useState<{ name: string; username: string; prov: Provisional } | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const creatable = ROLES.filter((r) => canCreateUser(me.user.role, r));
  const [role, setRole] = useState<Role>(creatable[creatable.length - 1] ?? 'porteiro');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState('');

  useEffect(() => {
    onProvisionalOpen?.(prov !== null);
    return () => onProvisionalOpen?.(false);
  }, [prov]);

  const load = async () => {
    try {
      setUsers(await listTeam());
      setError('');
    } catch (e) {
      setError(errorText(e));
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const changed = (u: TeamUser) => setUsers((list) => (list ?? []).map((x) => (x.id === u.id ? u : x)));
  const userProblem = usernameProblem(username);
  const ready = !!name.trim() && !!username.trim() && !userProblem;

  const submit = async () => {
    if (busy || !ready) return;
    setBusy(true);
    setFormError('');
    try {
      const r = await createUser({ username: username.trim(), name, role });
      setProv({ name: r.user.name, username: r.user.username, prov: { tempPassword: r.tempPassword, expiresAt: r.expiresAt, validHours: r.validHours } });
      setName('');
      setUsername('');
      setAdding(false);
      await load();
    } catch (e) {
      setFormError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="screen" aria-labelledby="equipe-titulo">
      <h2 id="equipe-titulo">Equipe</h2>
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      {prov && <ProvisionalCard name={prov.name} username={prov.username} prov={prov.prov} onClose={() => setProv(null)} />}
      {!adding && creatable.length > 0 && (
        <button type="button" class="btn btn--primary" onClick={() => { setAdding(true); setFormError(''); }}>
          Nova pessoa
        </button>
      )}
      {adding && (
        <form class="card stack" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <label class="field">
            Nome
            <input type="text" value={name} maxLength={NAME_MAX} disabled={busy} autoComplete="off" onInput={(e) => setName(e.currentTarget.value)} />
          </label>
          <UsernameField label="Usuário" value={username} disabled={busy} invalid={!!userProblem} onInput={setUsername} />
          {userProblem && (
            <small class="error" role="alert">
              {userProblem}
            </small>
          )}
          <label class="field">
            Papel
            <select value={role} disabled={busy} onChange={(e) => setRole(e.currentTarget.value as Role)}>
              {creatable.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
                </option>
              ))}
            </select>
          </label>
          <p class="muted">O sistema sorteia uma senha provisória e mostra uma vez. Morador entra por convite.</p>
          {formError && (
            <p class="error" role="alert">
              {formError}
            </p>
          )}
          <div class="row">
            <button type="submit" class="btn btn--primary" disabled={busy || !ready} aria-busy={busy}>
              {busy ? 'Criando…' : 'Criar'}
            </button>
            <button type="button" class="btn btn--ghost" disabled={busy} onClick={() => setAdding(false)}>
              Cancelar
            </button>
          </div>
        </form>
      )}
      {users === null && !error && <p class="muted center">Carregando…</p>}
      <ul class="list">
        {(users ?? []).map((u) => (
          <PersonRow key={u.id} me={me} user={u} onChanged={changed} onProvisional={(who, p) => {
              setProv({ name: who.name, username: who.username, prov: p });
              void load(); // mostra "senha provisória" na linha
            }} />
        ))}
      </ul>
    </section>
  );
}
