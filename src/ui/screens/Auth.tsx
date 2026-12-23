import { UserError, WrongBackupPinError } from '../../errors';
import { useEffect, useRef, useState } from 'preact/hooks';
import { backupAdmins, countUnsentChanges, MAX_BACKUP_BYTES, parseBackup, restoreBackup, restoreIntoLocked, type ParsedBackup } from '../../db/backup';
import { wipeAll, type Db } from '../../db/database';
import { attemptPin, lockedUntil, resetLockout } from '../../db/pin';
import { initializeVault, type Session } from '../../db/session';
import { readStoredHeader } from '../../db/vault-header';
import { activeStaff, normalizeUsername, ROLE_LABEL, usernameProblem, type StaffRecord } from '../../domain/staff';
import { buildSyncOrigin } from '../../db/sync-transport';
import { WrongPinError, type VaultKeys } from '../../crypto/vault';
import { ADMIN_PASSWORD_MIN_LENGTH, validateNewPassword } from '../../domain/password';
import { WIPE_CONFIRM_DELAY_MS } from '../../domain/countdown';
import { LIMITS } from '../../domain/packages';
import { OLD_BACKUP_WARNING, unsentChangesWarning } from '../../domain/restore-warning';
import { AsyncButton, handleError, formatDateTime, useCountdown, useNotify } from '../common';
import { tamperedInfo, type TamperedInfo } from '../tampered';
import { unlockErrorText, unlockForm } from '../../domain/unlock';
import { attemptLogin, lockForUser } from '../../db/login-index';
import { PasswordField, SAVE_PASSWORD_HINT, UsernameField } from '../components/LoginFields';
import { PinField } from '../components/PinField';
import { clearEntryNotice, readEntryNotice } from '../entry-notice';
import { Join } from './Join';

const NEW_ADMIN = '__nova__';

/** `pin` só vem do desbloqueio por PIN digitado (troca do M local pendente depois de sair da sincronização). */
type OnKey = (key: VaultKeys, pin?: string) => Promise<void>;

export function Setup({ db, onKey }: { db: Db; onKey: OnKey }) {
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [restoring, setRestoring] = useState(false);
  const [joining, setJoining] = useState(false);
  const [setupError, setSetupError] = useState('');

  if (restoring) return <Restore db={db} onKey={onKey} onCancel={() => setRestoring(false)} device="empty" />;
  if (joining) return <Join db={db} onKey={onKey} onCancel={() => setJoining(false)} />;

  const create = async () => {
    const problem = validateNewPassword(pin, { admin: false }) ?? (pin !== pin2 ? 'As senhas não conferem.' : null);
    setSetupError(problem ?? '');
    if (problem) return;
    await navigator.storage?.persist?.().catch(() => false);
    await onKey(await initializeVault(db, pin));
  };

  return (
    <main class="auth">
      <h1>Portaria Encomendas</h1>
      <p>Crie a senha da portaria: 8 caracteres ou mais (10 se for só números). Ela protege as encomendas e assinaturas guardadas neste aparelho.</p>
      <p class="warning">
        Se a senha for esquecida, os dados <strong>não podem ser recuperados</strong>. Anote em local seguro e faça
        backups.
      </p>
      <form class="stack" onSubmit={(e) => e.preventDefault()}>
        <PasswordField label="Senha da portaria" value={pin} onInput={(v) => { setPin(v); setSetupError(''); }} enterKeyHint="next" autoFocus invalid={!!setupError} describedBy={setupError ? 'setup-error' : undefined} />
        <PasswordField label="Repita a senha" value={pin2} onInput={(v) => { setPin2(v); setSetupError(''); }} invalid={!!setupError} describedBy={setupError ? 'setup-error' : undefined} />
        <p class="muted">{SAVE_PASSWORD_HINT}</p>
        {setupError && (
          <p class="error" role="alert" id="setup-error">
            {setupError}
          </p>
        )}
        <AsyncButton type="submit" class="btn btn--primary" onClick={create} disabled={!pin || !pin2}>
          Começar
        </AsyncButton>
      </form>
      <button type="button" class="btn btn--ghost" onClick={() => setRestoring(true)}>
        Já tenho um backup
      </button>
      {buildSyncOrigin() && (
        <button type="button" class="btn btn--ghost" onClick={() => setJoining(true)}>
          Entrar num condomínio
        </button>
      )}
    </main>
  );
}

/**
 * `tampered`: cabeçalho alterado (kind 'tampered') ou de versão desconhecida (kind 'newer'). Não pede PIN (não há o que conferir).
 * 'newer' oferece Recarregar e esconde o apagar em "Mais opções"; 'tampered' manda chamar o síndico antes de apagar. Nunca oferece
 * restaurar: restaurar sobre um cabeçalho que o app não entende poderia rebaixar o cofre.
 * Erro de cofre alterado vindo do desbloqueio vira esta tela por `handleError` (ver `setTamperedHandler`), sem "PIN incorreto".
 */
export function Unlock({
  db,
  onKey,
  onWiped,
  tampered,
}: {
  db: Db;
  onKey: OnKey;
  onWiped: () => void;
  tampered?: TamperedInfo;
}) {
  const [pin, setPin] = useState('');
  const [username, setUsername] = useState('');
  // null até o cabeçalho ser lido: sem isso não se sabe se o usuário é pedido (nenhum campo, botão travado).
  const [lockNumbers, setLockNumbers] = useState<number[] | null>(null);
  const [error, setError] = useState('');
  const [waitUntil, setWaitUntil] = useState(0);
  const [forgot, setForgot] = useState(false);
  // null até o cabeçalho ser lido: só então o "Restaurar backup" aparece (sabe qual restauração oferecer).
  const [device, setDevice] = useState<'locked' | 'locked-v4' | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [wipeText, setWipeText] = useState('');
  const [armedAt, setArmedAt] = useState<number | null>(null);
  const remaining = useCountdown(waitUntil);
  const wipeRemaining = useCountdown(armedAt === null ? 0 : armedAt + WIPE_CONFIRM_DELAY_MS);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const pinRef = useRef<HTMLInputElement>(null);
  const userRef = useRef<HTMLInputElement>(null);
  const notify = useNotify();
  // Aviso que sobrevive ao bloqueio (ex.: acesso do síndico criado); some quando a pessoa entra.
  const [entryNotice] = useState(readEntryNotice);

  useEffect(() => {
    lockedUntil(db).then(setWaitUntil);
    readStoredHeader(db).then(
      (h) => {
        setDevice(h?.version === 4 ? 'locked-v4' : 'locked');
        setLockNumbers(h?.version === 4 ? h.locks.map((l) => l.number) : []);
      },
      (e) => notify(handleError(e), 'error'),
    );
  }, []);

  const ready = lockNumbers !== null;
  const form = unlockForm(lockNumbers ?? []);
  useEffect(() => {
    if (ready && !tampered) (form.showUsername ? userRef : pinRef).current?.focus();
  }, [ready, form.showUsername, tampered]);

  useEffect(() => {
    if (tampered) alertRef.current?.focus(); // leitor de tela anuncia o aviso logo que a tela aparece
  }, [tampered]);

  if (restoring && device) return <Restore db={db} onKey={onKey} onCancel={() => setRestoring(false)} device={device} withUsername={form.showUsername} />;

  const onPinInput = (v: string) => {
    setPin(v);
    setError('');
  };

  const unlock = async () => {
    const typed = pin;
    let r;
    try {
      // Só com a fechadura 0 (como sempre): senha da portaria. Com fechaduras pessoais: usuário + senha (a fechadura é interna).
      r = form.showUsername ? await attemptLogin(db, username, typed) : await attemptPin(db, typed, undefined, undefined, { lock: 0 });
    } finally {
      setPin('');
      pinRef.current?.focus();
    }
    if (r.ok) {
      clearEntryNotice();
      return onKey(r.key, typed);
    }
    if (r.reason === 'wrong') setError(unlockErrorText(form));
    setWaitUntil(r.lockedUntil);
  };

  const doWipe = async () => {
    await wipeAll(db);
    onWiped();
  };

  const toggleLabel = tampered ? (tampered.kind === 'newer' ? 'Mais opções' : 'Apagar tudo e recomeçar…') : 'Esqueci a senha';

  return (
    <main class="auth">
      <h1>Portaria Encomendas</h1>
      {tampered ? (
        <>
          <p class="error" role="alert" tabIndex={-1} ref={alertRef}>
            {tampered.message}
          </p>
          {tampered.kind === 'newer' && (
            <button type="button" class="btn btn--primary" onClick={() => location.reload()}>
              Recarregar
            </button>
          )}
        </>
      ) : (
        <form class="stack" onSubmit={(e) => e.preventDefault()}>
          {entryNotice && (
            <p class="info" role="status" data-testid="aviso-entrada">
              {entryNotice}
            </p>
          )}
          {ready && form.showUsername && (
            <UsernameField
              label="Usuário"
              value={username}
              onInput={(v) => {
                setUsername(v);
                setError('');
              }}
              inputRef={userRef}
              invalid={!!error}
              describedBy={error ? 'unlock-error' : undefined}
              onEnter={() => pinRef.current?.focus()}
            />
          )}
          {ready &&
            (form.showUsername ? (
              <PasswordField label="Senha" value={pin} onInput={onPinInput} inputRef={pinRef} invalid={!!error} describedBy={error ? 'unlock-error' : undefined} />
            ) : (
              <PasswordField label="Senha da portaria" value={pin} onInput={onPinInput} inputRef={pinRef} invalid={!!error} describedBy={error ? 'unlock-error' : undefined} />
            ))}
          {ready && !form.showUsername && <p class="muted">Se você usava PIN de números, ele continua valendo.</p>}
          <p class="muted">{SAVE_PASSWORD_HINT}</p>
          {error && (
            <p class="error" role="alert" id="unlock-error">
              {error}
            </p>
          )}
          <AsyncButton type="submit" class="btn btn--primary" onClick={unlock} disabled={!ready || !pin || (form.showUsername && !username.trim()) || remaining > 0}>
            {remaining > 0 ? `Aguarde ${remaining}s` : 'Entrar'}
          </AsyncButton>
        </form>
      )}

      {!forgot ? (
        <button type="button" class="btn btn--ghost" onClick={() => setForgot(true)}>
          {toggleLabel}
        </button>
      ) : (
        <div class="card stack">
          {!tampered && (
            <p>
              {device === 'locked-v4'
                ? 'Sem a senha não há como abrir os dados (essa é a proteção). Para restaurar um backup aqui é preciso a senha atual do aparelho. Sem ela, apague tudo e restaure o backup no aparelho vazio.'
                : 'Sem a senha não há como abrir os dados (essa é a proteção). Você pode restaurar um backup (com a senha da época dele) ou apagar tudo e começar do zero.'}
            </p>
          )}
          {!tampered && device !== null && (
            <button type="button" class="btn" onClick={() => setRestoring(true)}>
              Restaurar backup
            </button>
          )}
          <input
            placeholder="Digite APAGAR"
            aria-label="Digite APAGAR"
            autoCapitalize="characters"
            autoComplete="off"
            value={wipeText}
            onInput={(e) => {
              setWipeText(e.currentTarget.value);
              setArmedAt(null);
            }}
          />
          {armedAt === null ? (
            <button
              type="button"
              class="btn btn--danger"
              disabled={wipeText !== 'APAGAR'}
              onClick={() => setArmedAt(Date.now())}
            >
              Apagar tudo e recomeçar
            </button>
          ) : (
            <>
              <p class="warning">
                Isso apaga todas as encomendas e assinaturas deste aparelho. Aguarde 60 s para confirmar. Sem backup, não dá para recuperar.
              </p>
              <span aria-live="off">
                <AsyncButton class="btn btn--danger" disabled={wipeRemaining > 0 || wipeText !== 'APAGAR'} onClick={doWipe}>
                  {wipeRemaining > 0 ? `Apagar tudo (${wipeRemaining}s)` : 'Confirmar e apagar tudo'}
                </AsyncButton>
              </span>
              <button
                type="button"
                class="btn"
                onClick={() => {
                  setArmedAt(null);
                  setWipeText('');
                }}
              >
                Cancelar
              </button>
            </>
          )}
        </div>
      )}
    </main>
  );
}

/**
 * `device`: 'empty' (aparelho sem cofre: nasce v4 só com a fechadura do síndico, escolhido na equipe do backup ou novo; usuário e
 * senha novos de 12+ caracteres, diferentes da senha do backup), 'locked' (cofre v2: restaura como
 * sempre; migra para v4 no próximo desbloqueio com PIN) ou 'locked-v4' (R3: só administração restaura, com o PIN atual).
 */
function Restore({ db, onKey, onCancel, device, withUsername = false }: { db: Db; onKey: OnKey; onCancel: () => void; device: 'empty' | 'locked' | 'locked-v4'; withUsername?: boolean }) {
  const [backup, setBackup] = useState<ParsedBackup | null>(null);
  const [error, setError] = useState('');
  const [pin, setPin] = useState('');
  const [devicePin, setDevicePin] = useState('');
  const [deviceUser, setDeviceUser] = useState('');
  const [unsent, setUnsent] = useState(0);
  // Aparelho vazio: síndico que entra depois de restaurar (lista lida do backup com a senha dele).
  const [admins, setAdmins] = useState<StaffRecord[] | null>(null);
  const [adminChoice, setAdminChoice] = useState(NEW_ADMIN);
  const [adminName, setAdminName] = useState('');
  const [adminUser, setAdminUser] = useState('');
  const [adminPw, setAdminPw] = useState('');
  const [adminPw2, setAdminPw2] = useState('');
  const [adminUserTouched, setAdminUserTouched] = useState(false);
  const passRef = useRef<HTMLInputElement>(null);
  const stepRef = useRef<HTMLHeadingElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const deviceWrongText = withUsername ? 'Usuário ou senha do aparelho incorretos. Confira e tente de novo.' : 'Senha atual do aparelho incorreta. Confira e tente de novo.';
  const deviceInvalid = device === 'locked-v4' && error === deviceWrongText;
  const deviceDescribedBy = deviceInvalid ? 'restore-error' : undefined;

  useEffect(() => {
    countUnsentChanges(db).then(setUnsent, () => {});
  }, [db]);

  const resetAdmin = () => {
    setAdmins(null);
    setAdminChoice(NEW_ADMIN);
    setAdminName('');
    setAdminUser('');
    setAdminPw('');
    setAdminPw2('');
    setAdminUserTouched(false);
  };

  useEffect(() => {
    if (admins !== null) stepRef.current?.focus();
  }, [admins]);

  useEffect(() => {
    if (error) {
      errorRef.current?.scrollIntoView?.({ block: 'center' });
      errorRef.current?.focus();
    }
  }, [error]);

  const pick = async (file: File | undefined) => {
    setError('');
    resetAdmin();
    if (!file) return;
    if (file.size > MAX_BACKUP_BYTES) return setError('Arquivo grande demais.');
    try {
      setBackup(parseBackup(await file.text()));
    } catch (e) {
      setError(e instanceof UserError ? e.message : 'Arquivo inválido.');
    }
  };

  const fail = (e: unknown) => {
    // No cofre v4 o PIN do backup errado tem erro próprio; WrongPinError é o PIN atual do aparelho (já contado).
    // Cofre alterado ou rebaixado: tela de cofre alterado (via `handleError`), nunca "PIN incorreto".
    if (tamperedInfo(e)) return void handleError(e);
    if (e instanceof WrongBackupPinError) return setError('Senha do backup incorreta. Confira e tente de novo.');
    if (e instanceof WrongPinError) return setError(device === 'locked-v4' ? deviceWrongText : 'Senha incorreta para este backup.');
    if (e instanceof UserError) return setError(e.message);
    if (e instanceof DOMException && e.name === 'QuotaExceededError') {
      return setError('Sem espaço no aparelho. Libere espaço e tente de novo.');
    }
    console.error(e instanceof Error ? e.name : typeof e);
    return setError('Não foi possível restaurar. Os dados deste aparelho não foram alterados.');
  };

  /** Aparelho vazio, passo 1: confere a senha do backup e lê quem pode ser o síndico. Nada é gravado. */
  const readAdmins = async () => {
    if (!backup) return;
    setError('');
    try {
      const list = await backupAdmins(backup, pin);
      setAdmins(list);
      setAdminChoice(list[0]?.id ?? NEW_ADMIN);
    } catch (e) {
      fail(e);
    }
  };

  const chosenAdmin = admins?.find((p) => p.id === adminChoice);
  const adminNeedsUser = chosenAdmin === undefined || chosenAdmin.username === undefined;
  const adminUserProblem = adminNeedsUser ? usernameProblem(adminUser) : null;
  const adminMismatch = !!adminPw2 && adminPw !== adminPw2;
  const adminMissing: string[] = [];
  if (admins !== null) {
    if (!chosenAdmin && !adminName.trim()) adminMissing.push('o nome do síndico');
    if (adminNeedsUser && (!adminUser.trim() || adminUserProblem)) adminMissing.push('o usuário');
    if (!adminPw) adminMissing.push('a nova senha');
    if (!adminPw2) adminMissing.push('a repetição da senha');
    else if (adminMismatch) adminMissing.push('a repetição igual à senha');
  }
  const adminReady =
    admins !== null && !!adminPw && !!adminPw2 && (chosenAdmin ? !adminNeedsUser || !!adminUser.trim() : !!adminName.trim() && !!adminUser.trim()) && !adminUserProblem && !adminMismatch;

  const restore = async () => {
    if (!backup) return;
    if (device === 'empty') {
      if (adminPw !== adminPw2) return setError('As senhas do síndico não conferem.');
    }
    let key: VaultKeys;
    try {
      key =
        device === 'locked-v4'
          ? await restoreIntoLocked(db, backup, pin, { number: withUsername ? await lockForUser(db, deviceUser) : 0, pin: devicePin, ...(withUsername && { username: deviceUser }) })
          : device === 'empty'
            ? await restoreBackup(db, backup, pin, undefined, {
                v4: {
                  username: chosenAdmin?.username ?? adminUser,
                  password: adminPw,
                  ...(chosenAdmin ? { staffId: chosenAdmin.id } : { newStaffName: adminName }),
                },
              })
            : await restoreBackup(db, backup, pin);
    } catch (e) {
      return fail(e);
    }
    // Daqui em diante os dados já foram substituídos.
    try {
      if (device !== 'locked-v4') await resetLockout(db);
      await onKey(key);
    } catch (e) {
      console.error(e instanceof Error ? e.name : typeof e);
      setError('Backup restaurado, mas não foi possível entrar. Feche e abra o app e use a senha do backup.');
    }
  };

  return (
    <main class="auth">
      <h1>Restaurar backup</h1>
      <p class="warning">Restaurar substitui todos os dados deste aparelho pelos do backup.</p>
      {unsentChangesWarning(unsent) && (
        <p class="warning" role="alert">
          {unsentChangesWarning(unsent)}
        </p>
      )}
      <input type="file" accept="application/json,.json" onChange={(e) => pick(e.currentTarget.files?.[0])} />
      {backup && (
        <form class="stack" onSubmit={(e) => e.preventDefault()}>
          {device === 'empty' && (
            <p class="muted">{admins === null ? 'Passo 1 de 2: confira a senha do backup. Passo 2: escolha quem entra neste aparelho.' : 'Passo 1 de 2 feito. Passo 2: escolha quem entra neste aparelho.'}</p>
          )}
          <p>
            Backup de {formatDateTime(backup.createdAt)} com {backup.packages.length} encomendas (a confirmar).
          </p>
          {backup.header.version !== 3 && <p class="warning">{OLD_BACKUP_WARNING}</p>}
          {device === 'locked-v4' && (
            <>
              <p class="muted">
                {withUsername
                  ? 'Para restaurar aqui, digite o usuário e a senha de administração deste aparelho. Sem eles, apague tudo e restaure o backup no aparelho vazio.'
                  : 'Para restaurar aqui, digite a senha atual do aparelho. Sem ela, apague tudo e restaure o backup no aparelho vazio.'}
              </p>
              {withUsername ? (
                <>
                  <UsernameField label="Usuário do aparelho" value={deviceUser} onInput={setDeviceUser} invalid={deviceInvalid} describedBy={deviceDescribedBy} onEnter={() => passRef.current?.focus()} />
                  <PasswordField label="Senha atual do aparelho" value={devicePin} onInput={setDevicePin} inputRef={passRef} enterKeyHint="next" invalid={deviceInvalid} describedBy={deviceDescribedBy} />
                </>
              ) : (
                <PinField value={devicePin} onInput={setDevicePin} placeholder="Senha atual do aparelho" ariaLabel="Senha atual do aparelho" autoComplete="off" />
              )}
            </>
          )}
          <PinField
            value={pin}
            onInput={(v) => {
              setPin(v);
              resetAdmin();
            }}
            placeholder="Senha do backup (ou PIN antigo)"
            ariaLabel="Senha do backup (ou PIN antigo)"
            autoComplete="off"
            readOnly={device === 'empty' && admins !== null}
          />
          {device === 'empty' && admins !== null && (
            <button type="button" class="btn btn--ghost" onClick={resetAdmin}>
              Trocar senha do backup
            </button>
          )}
          {device === 'empty' && admins === null && (
            <AsyncButton type="submit" class="btn btn--primary" onClick={readAdmins} disabled={!pin}>
              Continuar
            </AsyncButton>
          )}
          {device === 'empty' && admins !== null && (
            <div class="stack" data-testid="restore-sindico">
              <h2 tabIndex={-1} ref={stepRef}>
                Passo 2: quem entra neste aparelho
              </h2>
              <p class="muted">Escolha o síndico ou subsíndico do backup, ou informe um nome novo.</p>
              <label class="field">
                Pessoa
                <select value={adminChoice} onChange={(e) => setAdminChoice(e.currentTarget.value)}>
                  {admins.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({ROLE_LABEL[p.role]})
                    </option>
                  ))}
                  <option value={NEW_ADMIN}>Outra pessoa (nome novo, como síndico)</option>
                </select>
              </label>
              {chosenAdmin === undefined && (
                <label class="field">
                  Nome do síndico
                  <input value={adminName} maxLength={LIMITS.operator} autoComplete="off" onInput={(e) => setAdminName(e.currentTarget.value)} />
                </label>
              )}
              {adminNeedsUser ? (
                <>
                  <UsernameField label="Usuário do síndico" value={adminUser} onInput={setAdminUser} onBlur={() => setAdminUserTouched(true)} invalid={adminUserTouched && !!adminUserProblem} describedBy="restore-user-error" />
                  {adminUserTouched && adminUserProblem ? (
                    <small class="error" role="alert" id="restore-user-error">
                      {adminUserProblem}
                    </small>
                  ) : (
                    adminUser.trim() && normalizeUsername(adminUser.trim()) !== adminUser.trim() && <small>Será salvo como: {normalizeUsername(adminUser.trim())}</small>
                  )}
                </>
              ) : (
                <p class="muted">
                  Usuário: <strong>{chosenAdmin?.username}</strong>
                </p>
              )}
              <p class="muted" id="restore-rule-hint">
                {ADMIN_PASSWORD_MIN_LENGTH} caracteres ou mais. Não use a senha do backup. A senha vale só neste aparelho.
              </p>
              <PasswordField label="Nova senha do síndico" value={adminPw} onInput={setAdminPw} isNew describedBy="restore-rule-hint" enterKeyHint="next" />
              <PasswordField
                label="Repita a nova senha"
                value={adminPw2}
                onInput={setAdminPw2}
                isNew
                invalid={adminMismatch}
                describedBy={adminMismatch ? 'restore-mismatch' : 'restore-rule-hint'}
                enterKeyHint="go"
              />
              {adminMismatch && (
                <small class="error" id="restore-mismatch" role="alert">
                  As senhas não conferem.
                </small>
              )}
              <p class="muted">{SAVE_PASSWORD_HINT}</p>
            </div>
          )}
          {device === 'empty' && admins !== null && (
            <p class="muted" id="restore-missing" aria-live="polite">
              {adminMissing.length > 0 ? `Falta: ${adminMissing.join(', ')}.` : ''}
            </p>
          )}
          {(device !== 'empty' || admins !== null) && (
            <AsyncButton type="submit" class="btn btn--primary" describedBy={device === 'empty' ? 'restore-missing' : undefined} onClick={restore} disabled={!pin || (device === 'empty' && !adminReady) || (device === 'locked-v4' && (!devicePin || (withUsername && !deviceUser.trim())))}>
              Restaurar
            </AsyncButton>
          )}
        </form>
      )}
      {error && (
        <p class="error" role="alert" id="restore-error" tabIndex={-1} ref={errorRef}>
          {error}
        </p>
      )}
      <button type="button" class="btn btn--ghost" onClick={onCancel}>
        Voltar
      </button>
    </main>
  );
}

export function Operator({ session, initial, onDone }: { session: Session; initial: string; onDone: (name: string) => Promise<void> }) {
  const notify = useNotify();
  const [name, setName] = useState(initial);
  const [staff, setStaff] = useState<StaffRecord[] | null>(null);
  const [other, setOther] = useState(false);
  /** Um só estado para todos os botões: enquanto um nome está sendo gravado, nenhum outro toque dispara. */
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    session.operatorChoices().then(
      (list) => alive && setStaff(activeStaff(list)),
      (e: unknown) => {
        console.error(e instanceof Error ? e.name : 'erro'); // só o nome do erro, nunca o conteúdo
        if (alive) setStaff([]); // equipe ilegível: cai no campo livre
      },
    );
    return () => {
      alive = false;
    };
  }, [session]);

  const pick = async (chosen: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await onDone(chosen);
    } catch (e) {
      notify(handleError(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const listed = staff !== null && staff.length > 0;
  const free = staff !== null && (!listed || other);
  return (
    <main class="auth">
      <h1>Quem está no turno?</h1>
      <p class="muted">Seu nome fica registrado em cada recebimento e entrega.</p>
      {staff === null && <p class="muted">Carregando…</p>}
      {listed && !other && (
        <div class="stack" role="group" aria-label="Equipe">
          {staff.map((m) => (
            <button key={m.id} type="button" class="btn btn--primary staff-pick" disabled={busy} aria-busy={busy} onClick={() => void pick(m.name)}>
              <span>{m.name}</span>
              <small>{ROLE_LABEL[m.role]}</small>
            </button>
          ))}
          <button type="button" class="btn btn--ghost" disabled={busy} onClick={() => setOther(true)}>
            Outro nome (visitante)
          </button>
        </div>
      )}
      {free && (
        <form class="stack" onSubmit={(e) => e.preventDefault()}>
          <input
            value={name}
            onInput={(e) => setName(e.currentTarget.value)}
            maxLength={LIMITS.operator}
            autoComplete="name"
            autoFocus
          />
          <button type="submit" class="btn btn--primary" disabled={busy || !name.trim()} aria-busy={busy} onClick={() => void pick(name)}>
            Continuar
          </button>
          {listed && (
            <button type="button" class="btn btn--ghost" disabled={busy} onClick={() => setOther(false)}>
              Voltar à lista
            </button>
          )}
        </form>
      )}
    </main>
  );
}
