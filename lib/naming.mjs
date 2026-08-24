// naming.mjs — a convenção de nome/tag/status em CÓDIGO (knowledge/convencoes.md
// é a mesma regra em prosa, injetada nos agentes; aqui é a versão executável que
// organize/promote/setup-infra usam para validar e aplicar).
//
// Padrão de nome:  <emoji> [ÁREA] Cliente — O que faz
//                  <emoji> [ÁREA] O que faz
// O emoji é o ESTADO do fluxo; a consistência emoji ↔ active ↔ tags é checável.

export const STATUS = {
  prod:       { emoji: '🟢', tag: 'prod',  label: 'produção' },
  teste:      { emoji: '🟡', tag: 'teste', label: 'teste' },
  desativado: { emoji: '🔴', tag: null,    label: 'desativado' },
  construcao: { emoji: '🚧', tag: null,    label: 'em construção' },
};

const EMOJI_TO_STATUS = Object.fromEntries(
  Object.entries(STATUS).map(([k, v]) => [v.emoji, k]));

// Áreas sugeridas ([ÁREA] em caixa alta no nome; tag em minúscula).
export const AREAS = ['CS', 'VENDAS', 'CONTEUDO', 'IA', 'INFRA', 'OPS'];

// Tags de vocabulário controlado que o organize garante que existem.
export const BASE_TAGS = ['prod', 'teste', ...AREAS.map((a) => a.toLowerCase())];

// slug de cliente para a tag `cliente/<slug>`: minúsculo, sem acento, hífens.
export function clientSlug(name) {
  return String(name || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export const clientTag = (name) => `cliente/${clientSlug(name)}`;

// ─── parse/format ────────────────────────────────────────────────────────────
// O " — " (travessão COM espaços) separa Cliente do título; sem ele, é tudo título.
const NAME_RE = /^(🟢|🟡|🔴|🚧)\s*\[([^\]]+)\]\s*(?:(.+?)\s+—\s+)?(.+)$/u;

export function parseName(name) {
  const m = NAME_RE.exec(String(name || '').trim());
  if (!m) return { conforms: false, status: null, area: null, client: null, title: String(name || '').trim() };
  return {
    conforms: true,
    status: EMOJI_TO_STATUS[m[1]],
    area: m[2].trim(),
    client: m[3]?.trim() || null,
    title: m[4].trim(),
  };
}

export function formatName({ status = 'construcao', area, client, title }) {
  const st = STATUS[status];
  if (!st) throw new Error(`formatName: status desconhecido "${status}"`);
  if (!area || !title) throw new Error('formatName: area e title são obrigatórios');
  const who = client ? `${client} — ` : '';
  return `${st.emoji} [${String(area).toUpperCase()}] ${who}${title}`;
}

// Renomeia trocando SÓ o emoji de status, preservando o resto (usado no promote).
export function withStatus(name, status) {
  const p = parseName(name);
  if (!p.conforms) throw new Error(`withStatus: nome fora do padrão: "${name}"`);
  return formatName({ ...p, status });
}

// ─── consistência emoji ↔ active ↔ tags ─────────────────────────────────────
// Recebe { name, active, tags } (tags como nomes) e devolve a lista de issues —
// vazia = conforme. É o coração do inventário do organize.
export function checkConsistency({ name, active, tags = [] } = {}) {
  const issues = [];
  const p = parseName(name);
  const tagNames = tags.map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean);

  if (!p.conforms) {
    issues.push('nome fora do padrão `<emoji> [ÁREA] Cliente — Título`');
    // Sem status legível no nome, o resto das checagens não se aplica.
    return { parsed: p, issues };
  }

  const has = (t) => tagNames.includes(t);
  if (p.status === 'prod') {
    if (!active) issues.push('emoji 🟢 mas o fluxo está inativo');
    if (!has('prod')) issues.push('emoji 🟢 sem a tag `prod`');
    if (has('teste')) issues.push('emoji 🟢 com a tag `teste`');
  }
  if (p.status === 'teste') {
    if (!has('teste')) issues.push('emoji 🟡 sem a tag `teste`');
    if (has('prod')) issues.push('emoji 🟡 com a tag `prod`');
  }
  if (p.status === 'desativado' && active) issues.push('emoji 🔴 mas o fluxo está ativo');
  if (p.status === 'construcao' && active) issues.push('emoji 🚧 mas o fluxo está ativo');

  const areaTag = p.area.toLowerCase();
  if (!has(areaTag)) issues.push(`sem a tag de área \`${areaTag}\``);
  if (p.client && !tagNames.some((t) => t.startsWith('cliente/'))) {
    issues.push(`sem a tag \`${clientTag(p.client)}\``);
  }
  return { parsed: p, issues };
}

// Tags que um fluxo DEVE ter dado o nome conforme (status + área + cliente).
// Base para o documenter/organize completarem sem inventar vocabulário.
export function expectedTags(name) {
  const p = parseName(name);
  if (!p.conforms) return [];
  const st = STATUS[p.status].tag;
  return [
    ...(st ? [st] : []),
    p.area.toLowerCase(),
    ...(p.client ? [clientTag(p.client)] : []),
  ];
}

// Nome de credencial no padrão `[Cliente] Serviço` (convencoes.md).
export function credentialName(client, service) {
  if (!client || !service) throw new Error('credentialName: client e service são obrigatórios');
  return `[${client}] ${service}`;
}

export const CREDENTIAL_NAME_RE = /^\[[^\]]+\]\s+.+$/;
