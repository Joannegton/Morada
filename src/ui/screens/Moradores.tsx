import { useCallback, useEffect, useState } from 'preact/hooks';
import { unitLabel } from '../../../shared/domain/packages.ts';
import { errorText } from '../../api/client';
import { createInvite, deactivateResident, listResidents, moveOut, revokeInvite, type Invite, type NewInvite, type Resident } from '../../api/residents';
import { inviteLink, inviteMessage } from '../../domain/invite-link';
import { normalizeBlock, normalizeUnit, sameUnit } from '../../domain/packages';
import { AsyncButton, useNotify } from '../kit';

const INVITE_HOURS = 72;
const when = (iso: string): string => new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/** Link do convite: aparece uma vez. Sem link do WhatsApp (o código iria na URL de um terceiro): compartilha pelo menu do celular ou copia. */
function InviteCard({ invite, onClose }: { invite: NewInvite; onClose: () => void }) {
  const notify = useNotify();
  const link = inviteLink(`${location.origin}${location.pathname}`, invite.code);
  const text = inviteMessage(link, INVITE_HOURS);
  const copy = () => {
    if (!navigator.clipboard?.writeText) return notify('Não foi possível copiar. Selecione o link acima.', 'warn');
    navigator.clipboard.writeText(link).then(
      () => notify('Link copiado.'),
      () => notify('Não foi possível copiar. Selecione o link acima.', 'warn'),
    );
  };
  return (
    <section class="card card--danger stack" role="status" data-testid="convite">
      <h2>Convite do {unitLabel(invite)}</h2>
      <p class="notice__text" data-testid="convite-link">
        {link}
      </p>
      <p class="warning">Aparece só desta vez e vale {INVITE_HOURS} h, para uma pessoa. Mande só ao morador.</p>
      {typeof navigator.share === 'function' && (
        <button type="button" class="btn btn--primary btn--block" onClick={() => void navigator.share({ text }).catch(() => {})}>
          Compartilhar
        </button>
      )}
      <button type="button" class="btn btn--block" onClick={copy}>
        Copiar link
      </button>
      <button type="button" class="btn btn--block btn--ghost" onClick={onClose}>
        Já enviei
      </button>
    </section>
  );
}

/** Moradores (administração): convite por apto, convites pendentes, moradores ativos e "Mudança do apto". */
export function Moradores({ onSecretOpen }: { onSecretOpen?: (open: boolean) => void }) {
  const notify = useNotify();
  const [residents, setResidents] = useState<Resident[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [block, setBlock] = useState('');
  const [unit, setUnit] = useState('');
  const [moBlock, setMoBlock] = useState('');
  const [moUnit, setMoUnit] = useState('');
  const [fresh, setFresh] = useState<NewInvite | null>(null);

  const reload = useCallback(async () => {
    const r = await listResidents();
    setResidents(r.residents);
    setInvites(r.invites);
    setLoaded(true);
  }, []);

  useEffect(() => {
    reload().catch((e) => setError(errorText(e)));
  }, [reload]);

  const showFresh = (v: NewInvite | null) => {
    setFresh(v);
    onSecretOpen?.(v !== null);
  };
  useEffect(() => () => onSecretOpen?.(false), [onSecretOpen]);

  const typedUnit = normalizeUnit(unit);

  const generate = async () => {
    const r = await createInvite(normalizeBlock(block), typedUnit);
    showFresh(r);
    await reload();
  };

  const act = (fn: () => Promise<void>, ok: string) => async () => {
    await fn();
    notify(ok);
    await reload();
  };

  return (
    <section class="screen" aria-labelledby="moradores-titulo">
      <h2 id="moradores-titulo">Moradores</h2>
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      {fresh && <InviteCard invite={fresh} onClose={() => showFresh(null)} />}
      <form class="card stack" onSubmit={(e) => e.preventDefault()}>
        <h3>Convidar morador</h3>
        <div class="row">
          <label class="field">
            Bloco
            <input type="text" value={block} maxLength={10} autoComplete="off" placeholder="Bloco" onInput={(e) => setBlock(e.currentTarget.value)} />
          </label>
          <label class="field">
            Apto
            <input type="text" value={unit} maxLength={10} autoComplete="off" placeholder="Apto" onInput={(e) => setUnit(e.currentTarget.value)} />
          </label>
        </div>
        <AsyncButton type="submit" class="btn btn--primary" disabled={!typedUnit} onClick={generate}>
          Gerar convite
        </AsyncButton>
      </form>

      <h3>Convites pendentes</h3>
      {loaded && invites.length === 0 && <p class="muted">Nenhum convite pendente.</p>}
      <ul class="list" data-testid="convites-pendentes">
        {invites.map((i) => (
          <li key={i.id} class="card row row--between">
            <span>
              {unitLabel(i)} · vence {when(i.expiresAt)}
            </span>
            <AsyncButton class="btn btn--small" onClick={act(() => revokeInvite(i.id), 'Convite revogado.')}>
              Revogar
            </AsyncButton>
          </li>
        ))}
      </ul>

      <h3>Moradores ativos</h3>
      {loaded && residents.length === 0 && <p class="muted">Nenhum morador cadastrado.</p>}
      <ul class="list" data-testid="moradores">
        {residents.map((r) => (
          <li key={r.id} class="card row row--between">
            <span>
              {r.name} · {unitLabel(r)} · {r.username}
            </span>
            <AsyncButton
              class="btn btn--small"
              onClick={async () => {
                if (!window.confirm(`Desativar ${r.name}? A pessoa perde o acesso agora.`)) return;
                await act(() => deactivateResident(r.id), 'Morador desativado.')();
              }}
            >
              Desativar
            </AsyncButton>
          </li>
        ))}
      </ul>

      <div class="card stack">
        <h3>Mudança do apto</h3>
        <p class="muted">Desativa todos os moradores do apto, revoga os convites e encerra as sessões.</p>
        <div class="row">
          <label class="field">
            Bloco da mudança
            <input type="text" value={moBlock} maxLength={10} autoComplete="off" placeholder="Bloco" onInput={(e) => setMoBlock(e.currentTarget.value)} />
          </label>
          <label class="field">
            Apto da mudança
            <input type="text" value={moUnit} maxLength={10} autoComplete="off" placeholder="Apto" onInput={(e) => setMoUnit(e.currentTarget.value)} />
          </label>
        </div>
        <AsyncButton
          class="btn btn--danger"
          disabled={!normalizeUnit(moUnit)}
          onClick={async () => {
            const b = normalizeBlock(moBlock);
            const u = normalizeUnit(moUnit);
            const label = unitLabel({ block: b, unit: u });
            // Conta o que será afetado com a lista fresca do servidor (a tela pode estar velha).
            const now = await listResidents();
            const nRes = now.residents.filter((x) => sameUnit(x, { block: b, unit: u })).length;
            const nInv = now.invites.filter((x) => sameUnit(x, { block: b, unit: u })).length;
            if (!window.confirm(`Mudança do ${label}: ${nRes} morador(es) perdem o acesso agora e ${nInv} convite(s) são revogados. Confirma?`)) return;
            const r = await moveOut(b, u);
            notify(`${r.residents} morador(es) desativado(s), ${r.invites} convite(s) revogado(s).`);
            await reload();
          }}
        >
          Registrar mudança do apto
        </AsyncButton>
      </div>
    </section>
  );
}
