/**
 * Terminal texts of `mailmoth login`, `logout` and `whoami`, EN and PT-BR. The `login.t.*` entries
 * are the approved mock (docs/mocks/login/screens/strings.js); the rest follow its tone. The locale
 * comes from LC_ALL, LC_MESSAGES or LANG (the first one set); anything not Portuguese is English.
 */
export type Locale = "en" | "pt-BR";

const en = {
  "login.t.name": "Connecting this machine as “{n}”.",
  "login.t.code": "Code",
  "login.t.page": "Page",
  "login.t.opening": "Opening your browser. Approve only if the code on the page matches this one.",
  "login.t.wait": "Waiting for approval (expires in {m})",
  "login.t.ok": "Approved. This machine is connected as “{n}”.",
  "login.t.stored": "Key {p} saved in the macOS Keychain.",
  "login.t.stored.in": "Key {p} saved in {w}.",
  "login.t.manage": "Revoke it any time in Settings > Devices and keys.",
  "login.t.try": "Try",
  "login.t.refused": "Refused in the browser. Nothing was saved on this machine.",
  "login.t.retry": "Run mailmoth login to try again.",
  "login.t.expired": "The code {c} expired after 10 minutes. Nothing was saved.",
  "login.t.retry2": "Run mailmoth login to get a new code.",
  "login.t.nobrowser": "Could not open a browser on this machine.",
  "login.t.nb2": "On any device where you are signed in, open this page and enter the code:",
  "login.t.ci":
    "No person at this machine (CI, server, container)? Create a manual key in Settings and set MAILMOTH_API_KEY instead.",
  "login.t.env.note": "note: using MAILMOTH_API_KEY, not the login of this machine (“{n}”).",
  "login.t.whoami.key": "Key in use",
  "login.t.whoami.src": "Source",
  "login.t.whoami.login": "Login",
  "login.t.whoami.type.manual": "manual key",
  "login.t.whoami.type.device": "device",
  "login.t.whoami.src.env": "MAILMOTH_API_KEY, overrides the login",
  "login.t.whoami.ign": "not used while the variable is set",
  "login.t.whoami.fix": "To use the login of this machine: unset MAILMOTH_API_KEY",
  "login.t.revoked": "This machine was disconnected: its key “{n}” ({p}) was revoked.",
  "login.t.reconnect": "Run mailmoth login to connect it again.",
  "login.t.whoami.src.envonly": "MAILMOTH_API_KEY",
  "login.t.whoami.src.login": "login of this machine (mailmoth login)",
  "login.t.whoami.src.secret": "mailmoth set-secret",
  "login.t.whoami.notkey": "not in the format of a Mailmoth key",
  "login.t.cancelled": "Cancelled. Nothing was saved on this machine.",
  "login.t.offline":
    "Could not reach Mailmoth. Check your connection. Nothing was saved on this machine.",
  "login.t.limit":
    "Mailmoth cannot start a login right now (too many attempts, or busy). Try again in {s} seconds.",
  "login.t.bad": "Unexpected answer from the server ({d}). Nothing was saved on this machine.",
  "login.t.nontty": "mailmoth login needs a terminal and a person to approve it in the browser.",
  "login.t.origin":
    "mailmoth login only works with https://mailmoth.dev. For another MAILMOTH_URL set MAILMOTH_API_KEY.",
  "login.t.again.login":
    "This machine is already connected as “{n}” ({p}). Connect again and replace it? [y/N] ",
  "login.t.again.key": "This machine already has the key {p} stored. Replace it? [y/N] ",
  "login.t.kept": "Nothing changed.",
  "login.t.extra":
    "Another key ({p}) was also kept on this machine. It was removed here: revoke it in Settings > Devices and keys.",
  "store.err.stale": "the OS keychain refused the new key and still holds an older one",
  "store.err.owner": "the config folder belongs to another user (run as yourself, not with sudo)",
  "store.err.symlink": "the credentials path is a link, not a plain file or folder",
  "store.err.unsafe_dir": "the config folder is writable by other users",
  "store.err.bad_env": 'MAILMOTH_SECRET_STORE must be "file" or "keychain"',
  "store.err.keychain": "the OS keychain entry could not be removed",
  "login.t.savefail":
    "Approved as “{n}”, but the key could not be saved on this machine ({r}). Revoke “{n}” in Settings > Devices and keys, then run mailmoth login again.",
  "login.t.nokey":
    "No API key. Run `mailmoth login` to connect this machine; in CI set MAILMOTH_API_KEY.",
  "login.o.done": "Disconnected: the key “{n}” ({p}) was revoked and removed from this machine.",
  "login.o.done.anon": "Disconnected: the key {p} was revoked and removed from this machine.",
  "login.o.gone":
    "The server no longer accepts the key {p} (revoked, or the account is suspended). Removed it from this machine. Check Settings > Devices and keys.",
  "login.o.none": "No login is stored on this machine.",
  "login.o.envonly":
    "No login is stored on this machine. MAILMOTH_API_KEY is set: unset it to stop using that key.",
  "login.o.manual":
    "The key {p} was created by hand: logout cannot revoke it, so it stays stored here. Revoke it in Settings > Devices and keys.",
  "login.o.offline":
    "Could not reach Mailmoth: the key {p} was NOT revoked and is still stored here. Try again, or revoke it in Settings > Devices and keys.",
  "login.o.error":
    "Mailmoth answered with an error ({s}): the key {p} was NOT revoked and is still stored here.",
  "login.o.envleft": "note: MAILMOTH_API_KEY is still set in this environment.",
  "login.o.removefail":
    "The key {p} was revoked, but it could not be removed from this machine ({r}).",
  "login.t.maybe":
    "The login may have been approved anyway. Check Settings > Devices and keys and revoke the new device if it is listed.",
  "login.t.limit.hint":
    "A full key limit can also cause this: revoke a key in Settings > Devices and keys while the code is valid, then approve.",
  "login.t.account": "Account: {a}",
  "login.t.account.warn":
    "Not your account? Someone else approved the code: run mailmoth logout now.",
  "login.t.whoami.account": "Account",
  "login.t.whoami.ro": "read-only",
  "login.o.notaccepted":
    "The server did not accept the logout, and the key {p} still works. It was kept here. Revoke it in Settings > Devices and keys.",
  "help.key":
    "Key: MAILMOTH_API_KEY (CI, servers), else the key stored by mailmoth login or set-secret\n(macOS Keychain, Linux Secret Service, else a 0600 file in the config dir; native Windows is not validated, use WSL).",
} as const;

export type Key = keyof typeof en;

const ptBR: Record<Key, string> = {
  "login.t.name": "Conectando esta máquina como “{n}”.",
  "login.t.code": "Código",
  "login.t.page": "Página",
  "login.t.opening": "Abrindo o navegador. Aprove só se o código da página for igual a este.",
  "login.t.wait": "Aguardando aprovação (expira em {m})",
  "login.t.ok": "Aprovado. Esta máquina está conectada como “{n}”.",
  "login.t.stored": "Chave {p} guardada no Keychain do macOS.",
  "login.t.stored.in": "Chave {p} guardada em {w}.",
  "login.t.manage": "Revogue quando quiser em Configurações > Dispositivos e chaves.",
  "login.t.try": "Experimente",
  "login.t.refused": "Recusado no navegador. Nada foi guardado nesta máquina.",
  "login.t.retry": "Rode mailmoth login para tentar de novo.",
  "login.t.expired": "O código {c} expirou após 10 minutos. Nada foi guardado.",
  "login.t.retry2": "Rode mailmoth login para gerar um novo código.",
  "login.t.nobrowser": "Não foi possível abrir um navegador nesta máquina.",
  "login.t.nb2":
    "Em qualquer dispositivo onde você está conectado, abra esta página e digite o código:",
  "login.t.ci":
    "Sem ninguém nesta máquina (CI, servidor, contêiner)? Crie uma chave manual em Configurações e defina MAILMOTH_API_KEY.",
  "login.t.env.note": "aviso: usando MAILMOTH_API_KEY, não o login desta máquina (“{n}”).",
  "login.t.whoami.key": "Chave em uso",
  "login.t.whoami.src": "Origem",
  "login.t.whoami.login": "Login",
  "login.t.whoami.type.manual": "chave manual",
  "login.t.whoami.type.device": "dispositivo",
  "login.t.whoami.src.env": "MAILMOTH_API_KEY, sobrepõe o login",
  "login.t.whoami.ign": "ignorado enquanto a variável existir",
  "login.t.whoami.fix": "Para usar o login desta máquina: unset MAILMOTH_API_KEY",
  "login.t.revoked": "Esta máquina foi desconectada: a chave “{n}” ({p}) foi revogada.",
  "login.t.reconnect": "Rode mailmoth login para conectá-la de novo.",
  "login.t.whoami.src.envonly": "MAILMOTH_API_KEY",
  "login.t.whoami.src.login": "login desta máquina (mailmoth login)",
  "login.t.whoami.src.secret": "mailmoth set-secret",
  "login.t.whoami.notkey": "fora do formato de uma chave do Mailmoth",
  "login.t.cancelled": "Cancelado. Nada foi guardado nesta máquina.",
  "login.t.offline": "Não foi possível falar com o Mailmoth. Confira a conexão. Nada foi guardado.",
  "login.t.limit":
    "O Mailmoth não pode iniciar um login agora (tentativas demais, ou ocupado). Tente de novo em {s} segundos.",
  "login.t.bad": "Resposta inesperada do servidor ({d}). Nada foi guardado nesta máquina.",
  "login.t.nontty":
    "mailmoth login precisa de um terminal e de uma pessoa para aprovar no navegador.",
  "login.t.origin":
    "mailmoth login só funciona com https://mailmoth.dev. Para outro MAILMOTH_URL defina MAILMOTH_API_KEY.",
  "login.t.again.login":
    "Esta máquina já está conectada como “{n}” ({p}). Conectar de novo e substituir? [s/N] ",
  "login.t.again.key": "Esta máquina já tem a chave {p} guardada. Substituir? [s/N] ",
  "login.t.kept": "Nada mudou.",
  "login.t.extra":
    "Outra chave ({p}) também estava guardada nesta máquina. Ela foi removida aqui: revogue-a em Configurações > Dispositivos e chaves.",
  "store.err.stale": "o chaveiro do sistema recusou a nova chave e ainda guarda uma antiga",
  "store.err.owner": "a pasta de configuração pertence a outro usuário (rode como você, sem sudo)",
  "store.err.symlink": "o caminho das credenciais é um link, não um arquivo ou pasta comum",
  "store.err.unsafe_dir": "a pasta de configuração permite escrita a outros usuários",
  "store.err.bad_env": 'MAILMOTH_SECRET_STORE deve ser "file" ou "keychain"',
  "store.err.keychain": "não foi possível remover a entrada do chaveiro do sistema",
  "login.t.savefail":
    "Aprovado como “{n}”, mas a chave não pôde ser guardada nesta máquina ({r}). Revogue “{n}” em Configurações > Dispositivos e chaves e rode mailmoth login de novo.",
  "login.t.nokey":
    "Sem chave de API. Rode `mailmoth login` para conectar esta máquina; em CI defina MAILMOTH_API_KEY.",
  "login.o.done": "Desconectado: a chave “{n}” ({p}) foi revogada e removida desta máquina.",
  "login.o.done.anon": "Desconectado: a chave {p} foi revogada e removida desta máquina.",
  "login.o.gone":
    "O servidor não aceita mais a chave {p} (revogada, ou a conta está suspensa). Ela foi removida desta máquina. Confira em Configurações > Dispositivos e chaves.",
  "login.o.none": "Nenhum login guardado nesta máquina.",
  "login.o.envonly":
    "Nenhum login guardado nesta máquina. MAILMOTH_API_KEY está definida: use unset para parar de usar essa chave.",
  "login.o.manual":
    "A chave {p} foi criada à mão: o logout não consegue revogá-la, então ela continua guardada aqui. Revogue em Configurações > Dispositivos e chaves.",
  "login.o.offline":
    "Não foi possível falar com o Mailmoth: a chave {p} NÃO foi revogada e continua guardada aqui. Tente de novo, ou revogue em Configurações > Dispositivos e chaves.",
  "login.o.error":
    "O Mailmoth respondeu com erro ({s}): a chave {p} NÃO foi revogada e continua guardada aqui.",
  "login.o.envleft": "aviso: MAILMOTH_API_KEY continua definida neste ambiente.",
  "login.o.removefail": "A chave {p} foi revogada, mas não pôde ser removida desta máquina ({r}).",
  "login.t.maybe":
    "O login pode ter sido aprovado mesmo assim. Confira em Configurações > Dispositivos e chaves e revogue o novo dispositivo se ele aparecer.",
  "login.t.limit.hint":
    "O limite de chaves cheio também causa isso: revogue uma chave em Configurações > Dispositivos e chaves enquanto o código vale, depois aprove.",
  "login.t.account": "Conta: {a}",
  "login.t.account.warn":
    "Não é a sua conta? Outra pessoa aprovou o código: rode mailmoth logout agora.",
  "login.t.whoami.account": "Conta",
  "login.t.whoami.ro": "somente leitura",
  "login.o.notaccepted":
    "O servidor não aceitou o logout e a chave {p} ainda funciona. Ela foi mantida aqui. Revogue em Configurações > Dispositivos e chaves.",
  "help.key":
    "Chave: MAILMOTH_API_KEY (CI, servidores), senão a chave guardada por mailmoth login ou set-secret\n(Keychain do macOS, Secret Service do Linux, senão um arquivo 0600 na pasta de config; o Windows nativo não foi validado, use WSL).",
};

const CATALOGS: Record<Locale, Record<Key, string>> = { en, "pt-BR": ptBR };

export function localeOf(env: Record<string, string | undefined>): Locale {
  const raw = [env.LC_ALL, env.LC_MESSAGES, env.LANG].find((v) => v !== undefined && v !== "");
  return raw !== undefined && /^pt([_.@-]|$)/i.test(raw) ? "pt-BR" : "en";
}

export type Translate = (key: Key, vars?: Record<string, string>) => string;

export function translator(env: Record<string, string | undefined>): Translate {
  const catalog = CATALOGS[localeOf(env)];
  return (key, vars = {}) =>
    catalog[key].replace(/\{(\w+)\}/g, (hit, name: string) => vars[name] ?? hit);
}

export const CATALOG_KEYS: Key[] = Object.keys(en).filter((k): k is Key => k in en);
