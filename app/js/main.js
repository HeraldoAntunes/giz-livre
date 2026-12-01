// Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
// Galeria de quadros + navegação (#/ = galeria, #/p/<pasta> = pasta da galeria, #/b/<id> = quadro)
import { listBoards, loadBoard, saveBoard, deleteBoard, setBoardFolder, renameBoard, listTrash, restoreTrash, moverPasta, pastaParaLixeira, listarPastasNaLixeira, restaurarPasta, newId, emptyBoard, autoTitle, download, safeName, readImageFile, initSession, serverInfo, wfetch, sessionLost, temSessao, tokenHeader, listarMarcadores, mudarMarcadores } from './api.js';
import { initEditor, openBoard, closeBoard, tabletCfg, saveTabletCfg, openBoardId, temPendente, inserirForma, flush, irParaMarcador, aplicarMudancaDaIA } from './editor.js';
import * as MK from './marcadores.js';
import * as NT from './notas.js';
import { painelAgentes } from './agente.js';
import { openTabletSettings } from './tablet.js';
import { renderToCanvas, itemValido } from './render.js';
import { boardThumb, makeLayout, SIZES, exportPdf } from './pages.js';
import { boardFromSlides, boardFromImages, uploadAsset, isPptx, isPdf, isImagem } from './importer.js';
import { embedBoard } from './editor.js';
import { ICON } from './icons.js';
import { fillIcons, toast, askText, confirmBox, choiceBox, showPop, hidePop, popOpen, aboutBox, dialog } from './ui.js';
import { VERSION } from './version.js';
import { jaEscolheu, marcarEscolhido, escolherDisciplinas, agruparPorArea, abasOcultas, amostraDaVitrine } from './disciplinas.js';
import { GROUPS as SHAPE_GROUPS, ALL_SHAPES, shapeSvg, shapeById } from './shapelib.js';
import { svgDataUrl } from './library.js';

const $ = id => document.getElementById(id);
let boards = [];
let curFolder = '';   // pasta aberta na galeria ('' = raiz). Pastas são só o campo `folder` de cada quadro, um caminho
                      // com "/" entre os níveis desde as pastas dentro de pastas (01/12/2026)
let view = 'grid';    // 'grid' (quadros e pastas) ou 'trash' (lixeira)
let trash = [];       // itens da lixeira (GET /api/lixeira)
let trashPastas = [];  // pastas inteiras na lixeira (GET /api/lixeira/pastas)
let trashGrupo = '';  // a pasta da lixeira aberta ("Ver os quadros"), '' = a lixeira toda
// Pastas vazias persistem no perfil local, separadas por pasta de dados do servidor.
const extraFolders = new Set();
const foldersKey = () => 'lousa.folders:' + (serverInfo().dados || 'default');
function loadExtraFolders() {
  try {
    const names = JSON.parse(localStorage.getItem(foldersKey()) || '[]');
    if (Array.isArray(names)) for (const name of names) if (typeof name === 'string' && cleanCaminho(name)) extraFolders.add(cleanCaminho(name));
  } catch {}
}
function saveExtraFolders() {
  try { localStorage.setItem(foldersKey(), JSON.stringify([...extraFolders])); }
  catch { toast('Não foi possível guardar as pastas vazias neste perfil.', 'grave'); }
}

// ---- aparência da galeria (pacote 1.18, P68 item 9) ----
// G1 e G2: faixa de formas no topo (mostrar/ocultar) e tamanho dos cartões (P, M, G, GG), em 'lousa.galeria'
// G3: cor e ícone de cada pasta, em 'lousa.pastas' ({ nome: { cor, icone } }). Os dois vão para preferencias.json
// pelo aviso periódico ao programa (chaves 'lousa.*') e voltam num perfil novo
const lerJson = (k, pad) => { try { const v = JSON.parse(localStorage.getItem(k) || 'null'); return v && typeof v === 'object' ? v : pad; } catch { return pad; } };
const gravarJson = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const TAMANHOS_CARTAO = [['P', 'Pequeno'], ['M', 'Médio'], ['G', 'Grande'], ['GG', 'Bem grande']];
const galCfg = () => ({ vitrine: true, tam: 'M', ...lerJson('lousa.galeria', {}) });
const mudarGal = o => { gravarJson('lousa.galeria', { ...galCfg(), ...o }); renderGrid(); };
const PASTA_CORES = ['#0f6cbd', '#c50f1f', '#107c10', '#ca5010', '#8764b8', '#038387', '#e3008c', '#605e5c'];
const sv = d => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const PASTA_ICONES = {
  livro: ['Livro', sv('<path d="M4 5.5A2.5 2.5 0 016.5 3H20v15H6.5A2.5 2.5 0 004 20.5z"/><path d="M4 20.5A2.5 2.5 0 016.5 18H20v3H6.5"/>')],
  frasco: ['Laboratório', sv('<path d="M9 3h6M10 3v6l-5 9a2 2 0 001.8 3h10.4a2 2 0 001.8-3l-5-9V3"/><path d="M7.5 15h9"/>')],
  gota: ['Água', sv('<path d="M12 3s6 6.5 6 11a6 6 0 01-12 0c0-4.5 6-11 6-11z"/>')],
  folha: ['Ambiente', sv('<path d="M5 19c0-8 5-14 15-14 0 10-6 15-14 15"/><path d="M5 19l7-7"/>')],
  calc: ['Cálculo', sv('<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 7h8M8 12h1M12 12h1M16 12h.01M8 16h1M12 16h1M16 16h.01"/>')],
  grafico: ['Gráfico', sv('<path d="M4 4v16h16"/><path d="M7 15l4-5 3 3 5-6"/>')],
  globo: ['Mundo', sv('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18"/>')],
  engrenagem: ['Técnica', sv('<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9L7 7M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/>')],
  chip: ['Eletrônica', sv('<rect x="6" y="6" width="12" height="12" rx="1.5"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>')],
  formatura: ['Turma', sv('<path d="M2 9l10-5 10 5-10 5z"/><path d="M6 11v5c3 2 9 2 12 0v-5M22 9v6"/>')],
  estrela: ['Destaque', sv('<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/>')],
};
const pastasCfg = () => lerJson('lousa.pastas', {});
const aparenciaPasta = nome => pastasCfg()[nome] || {};
function mudarPasta(nome, o) { const c = pastasCfg(); if (o) c[nome] = { ...c[nome], ...o }; else delete c[nome]; gravarJson('lousa.pastas', c); }
// renomear ou mover uma pasta leva a cor e o ícone dela e das de dentro; numa junção, fica a aparência de quem já estava lá
function renomearAparencia(de, para) {
  const c = pastasCfg();
  for (const k of Object.keys(c)) if (dentroDe(k, de)) { const novo = para + k.slice(de.length); if (!c[novo]) c[novo] = c[k]; delete c[k]; }
  gravarJson('lousa.pastas', c);
}
function renomearVazias(de, para) {
  for (const e of [...extraFolders]) if (dentroDe(e, de)) { extraFolders.delete(e); const novo = para ? para + e.slice(de.length) : e.slice(de.length + 1); if (novo) extraFolders.add(novo); }
  saveExtraFolders();
}
const rgba = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };
function iconePasta(nome) {
  const a = aparenciaPasta(nome), cor = PASTA_CORES.includes(a.cor) ? a.cor : null;
  return `<span class="ficon"${cor ? ` style="background:${rgba(cor, 0.14)};color:${cor}"` : ''}>${PASTA_ICONES[a.icone]?.[1] || ICON_FOLDER}</span>`;
}
// "Exibir": formas no topo e tamanho dos cartões
function exibirPop(anchor) {
  const c = galCfg();
  showPop(anchor, `<h4>Exibir</h4>
    <div class="row"><span>Tamanho dos cartões</span><div class="seg">${TAMANHOS_CARTAO.map(([k, n]) => `<button data-tam="${k}" class="${k === c.tam ? 'on' : ''}" title="${n}">${k}</button>`).join('')}</div></div>
    <label class="row g-chk"><input type="checkbox" data-a="vitrine" ${c.vitrine ? 'checked' : ''}> Formas técnicas no topo da galeria</label>`, p => {
    p.querySelectorAll('[data-tam]').forEach(b => b.onclick = () => { mudarGal({ tam: b.dataset.tam }); p.querySelectorAll('[data-tam]').forEach(x => x.classList.toggle('on', x === b)); });
    p.querySelector('[data-a="vitrine"]').onchange = e => mudarGal({ vitrine: e.target.checked });
  }, 'below');
}
// cor e ícone de uma pasta
function aparenciaPop(anchor, nome) {
  const a = aparenciaPasta(nome);
  showPop(anchor, `<h4>Cor e ícone de "${esc(nomeDaPasta(nome))}"</h4>
    <div class="swatches">${PASTA_CORES.map(c => `<button class="sw${c === a.cor ? ' on' : ''}" data-c="${c}" style="background:${c}" aria-label="Cor ${c}"></button>`).join('')}</div>
    <div class="g-icones">${[['', 'Pasta', ICON_FOLDER], ...Object.entries(PASTA_ICONES).map(([k, [n, s]]) => [k, n, s])].map(([k, n, s]) =>
      `<button class="ib${(a.icone || '') === k ? ' on' : ''}" data-i="${k}" title="${n}" aria-label="${n}">${s}</button>`).join('')}</div>
    <button class="btn" data-a="padrao">Voltar ao padrão</button>`, p => {
    p.querySelectorAll('[data-c]').forEach(b => b.onclick = () => { mudarPasta(nome, { cor: b.dataset.c }); hidePop(); renderGrid(); });
    p.querySelectorAll('[data-i]').forEach(b => b.onclick = () => { mudarPasta(nome, { icone: b.dataset.i || undefined }); hidePop(); renderGrid(); });
    p.querySelector('[data-a="padrao"]').onclick = () => { mudarPasta(nome, null); hidePop(); renderGrid(); };
  }, 'below');
}

const folderHash = f => f ? '#/p/' + encodeURIComponent(f) : '#/';
const byName = (a, b) => a.localeCompare(b, 'pt-BR', { numeric: true, sensitivity: 'base' });
const ICON_FOLDER = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M3 7.5A2.5 2.5 0 015.5 5h3.4l2.2 2.2h7.4A2.5 2.5 0 0121 9.7v6.8a2.5 2.5 0 01-2.5 2.5h-13A2.5 2.5 0 013 16.5z"/><path d="M3 10h18"/></svg>';
// ---- pastas dentro de pastas (01/12/2026) ----
// O caminho é o texto `folder` do quadro, com "/" entre os níveis ("Física/2026/Turma A"); as pastas de cima existem
// enquanto houver algo dentro. Até 5 níveis e 80 caracteres por nome (o servidor confere a mesma regra).
const PASTA_NIVEIS = 5;
const nivelPasta = p => p ? p.split('/').length : 0;
const maePasta = p => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
const nomeDaPasta = p => p.slice(p.lastIndexOf('/') + 1);
const dentroDe = (p, de) => !!de && (p === de || String(p).startsWith(de + '/'));
const juntarPasta = (mae, nome) => mae ? mae + '/' + nome : nome;
const mostrarCaminho = p => String(p || '').split('/').join(' › ');
// pastas existentes (as de cima de cada caminho também): [{name (o caminho), n (quadros nela), total (com as de
// dentro), sub (pastas logo abaixo), updated}], em ordem alfabética
function folderList() {
  const m = new Map();
  const pega = name => { let f = m.get(name); if (!f) m.set(name, f = { name, n: 0, total: 0, sub: 0, updated: 0 }); return f; };
  const comMaes = (p, fn) => { const partes = p.split('/'); for (let i = 1; i <= partes.length; i++) fn(pega(partes.slice(0, i).join('/')), i === partes.length); };
  for (const b of boards) {
    if (!b.folder) continue;
    comMaes(b.folder, (f, ela) => { f.total++; f.updated = Math.max(f.updated, b.updated); if (ela) f.n++; });
  }
  for (const name of extraFolders) comMaes(name, () => {});
  for (const f of m.values()) { const mae = maePasta(f.name); if (mae && m.has(mae)) m.get(mae).sub++; }
  return [...m.values()].sort((a, b) => byName(a.name, b.name));
}
const pastaExiste = p => folderList().some(f => f.name === p);
// quantos níveis a pasta ocupa, contando ela e as de dentro (para o limite de 5)
const alturaPasta = de => Math.max(1, ...folderList().filter(f => dentroDe(f.name, de)).map(f => nivelPasta(f.name) - nivelPasta(de) + 1));
// um nome de pasta (mesmo critério do servidor, nome_pasta): sem caracteres de controle, espaços simples, até 80
const cleanFolder = s => String(s || '').replace(/[\u0000-\u001f\u007f]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
// um caminho guardado (leitura tolerante, como o servidor): partes vazias, "." e ".." nunca ficam
const cleanCaminho = s => String(s || '').split('/').map(cleanFolder).filter(p => p && p !== '.' && p !== '..').join('/');
// nome novo digitado pelo professor: "/" separa níveis, então não vale dentro de um nome
function nomeNovoDePasta(t) {
  const n = cleanFolder(t);
  if (!n) return '';
  if (n.includes('/') || n === '.' || n === '..') { toast('O nome da pasta não pode ter "/" nem ser "." ou "..".', 'grave'); return ''; }
  return n;
}
// D6: o aviso diz quantos níveis sobram e não mexe em nada
function cabeNaPasta(mae, altura = 1) {
  const sobram = PASTA_NIVEIS - nivelPasta(mae);
  if (altura <= sobram) return true;
  toast(sobram <= 0 ? `Aqui já são ${PASTA_NIVEIS} níveis de pastas, o máximo: não cabe outra pasta dentro. Nada foi mudado.`
    : `Não cabe: ${altura === 1 ? 'a pasta' : `esta pasta tem ${altura} níveis com as de dentro, e`} ali só sobra${sobram === 1 ? '' : 'm'} ${sobram} nív${sobram === 1 ? 'el' : 'eis'} (o máximo são ${PASTA_NIVEIS}). Nada foi mudado.`, 'grave');
  return false;
}

const fmt = ms => {
  const d = new Date(ms), p = n => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
// pesquisa sem acento e sem caixa ("agua" acha "Água"), como a busca de formas
const plain = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function showGallery(folder = '') {
  hidePop();
  if (folder !== curFolder) selQuadros.clear();   // F3: a seleção é da pasta aberta
  curFolder = folder;
  view = 'grid';
  abas('quadros'); contarMarcadores();
  $('gSearch').placeholder = 'Pesquisar quadros';
  $('gSort').hidden = false;
  $('board').hidden = true;
  $('gallery').hidden = false;
  document.title = 'Giz Livre';
  try { boards = await listBoards(); }
  catch { boards = []; toast('Servidor local não respondeu. Abra pelo atalho "Giz Livre".', 'grave'); }
  // primeira abertura: a escolha das áreas é uma faixa no alto da galeria (P-ABERTURA E), não mais uma janela por cima
  if (!jaEscolheu()) { faixaAreas = true; marcarEscolhido(); }
  renderGrid();
  avisarGaleriaPronta();
}
// P-ABERTURA B: na janela própria, a tela de abertura nativa fica por cima até a galeria pintar; a marca no título é o
// aviso (o programa não a mostra na barra de título) e o título volta em seguida
let galeriaAvisada = false;
function avisarGaleriaPronta() {
  if (galeriaAvisada) return;
  galeriaAvisada = true;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const t = document.title;
    document.title = 'giz-livre:galeria-pronta';
    setTimeout(() => { if (document.title === 'giz-livre:galeria-pronta') document.title = t; }, 60);
  }));
}

const boardCard = (b, showFolder) => `
      <div class="card" data-id="${esc(b.id)}">
        <div class="thumb"${b.thumb === false ? '' : ` style="background-image:url('/thumbs/${esc(b.id)}.png?t=${+b.updated || 0}')"`}></div>
        <div class="meta"><div class="t">${esc(b.title)}</div><div class="d">${showFolder && b.folder ? `<span class="g-inf">${esc(mostrarCaminho(b.folder))}</span> · ` : ''}Editado: ${fmt(b.updated)}${b.criado_por === 'agente' ? ' · <span class="g-inf" title="Criado por um agente de IA">agente de IA</span>' : ''}</div></div>
        <button class="dots" title="Mais opções" aria-label="Mais opções">${ICON.more}</button>
      </div>`;

function openFolder(name) { $('gSearch').value = ''; location.hash = folderHash(name); }

// "← Todos os quadros" e o caminho até a pasta aberta (Início › A › B): cada nível de cima é um link e também um
// lugar para soltar um quadro ou uma pasta arrastados. `caminho`: a pasta aberta; `where`: outro rótulo (Lixeira)
const backNav = (where, note = '', caminho = '') => {
  const partes = caminho ? caminho.split('/') : [];
  const trilha = partes.map((n, i) => {
    const p = partes.slice(0, i + 1).join('/');
    return `<span class="g-path-sep">›</span>${i < partes.length - 1
      ? `<a href="${folderHash(p)}" class="g-crumb" data-folder="${esc(p)}">${esc(n)}</a>` : `<b class="g-crumb" data-folder="${esc(p)}">${esc(n)}</b>`}`;
  }).join('');
  return `<nav class="g-path" aria-label="Caminho">
      <a href="#/" class="btn g-back" data-folder="">${ICON.back}<span>Todos os quadros</span></a>${trilha}${where ? `<span class="g-path-sep">›</span><b>${esc(where)}</b>` : ''}
      ${note ? `<span class="g-path-note">${note}</span>` : ''}</nav>`;
};
function bindBack() {
  const a = $('gGrid').querySelector('.g-back');
  if (a) a.onclick = e => {
    e.preventDefault();
    $('gSearch').value = '';
    if (location.hash === '#/' || location.hash === '') showGallery(''); else location.hash = '#/';
  };
}

// vitrine da biblioteca de formas no topo da galeria: amostras das disciplinas marcadas, sorteadas a cada abertura;
// tocar numa amostra oferece pôr a forma num quadro (novo ou recente) ou ver a disciplina; "Ver todas" abre o catálogo inteiro
function vitrineFormas() {
  const amostra = amostraDaVitrine(12).map(([g, id]) => [g, shapeById(id)]).filter(([, f]) => f);
  if (!amostra.length) return '';
  return `<section class="g-vitrine" aria-label="Biblioteca de formas">
    <div class="gv-cab"><b>${ALL_SHAPES.length.toLocaleString('pt-BR')} formas técnicas para a sua aula</b>
      <span>desenhadas para o Giz Livre, prontas para pôr no quadro</span><a class="btn" href="#/formas">Ver todas</a>
      <button class="btn gv-ocultar" title="Ocultar esta faixa (volta em Exibir, no alto da galeria)">Ocultar</button></div>
    <div class="gv-lista">${amostra.map(([g, f]) => `<a class="gv-item" href="#/formas/${g.id}" data-forma="${esc(f[0])}" data-g="${esc(g.id)}" title="${esc(f[1])} (${esc(g.nome)}): toque para pôr num quadro">
      <img src="${imgForma(f[0])}" alt=""><span>${esc(f[1])}</span><small>${esc(g.nome)}</small></a>`).join('')}</div>
  </section>`;
}

// faixa "Escolha as áreas das formas" (só na abertura em que o Giz ainda não tinha a escolha; ver showGallery)
let faixaAreas = false;
function faixaDasAreas() {
  if (!faixaAreas) return '';
  return `<div class="g-areas" role="note">${ICON.shapes}
    <span class="g-areas-txt"><b>Escolha as áreas das formas</b> que aparecem no menu Formas. As outras ficam guardadas e a busca acha tudo.</span>
    <button class="btn primary" data-areas="escolher">Escolher áreas</button><button class="btn" data-areas="fechar">Agora não</button></div>`;
}

function renderGrid() {
  const q = plain($('gSearch').value.trim());
  const order = $('gSort').value;
  const folders = folderList();
  // com pesquisa: procura em todas as pastas (no título e no caminho da pasta); sem pesquisa: só o nível aberto
  const list = boards.filter(b => q ? plain(b.title).includes(q) || plain(b.folder).includes(q) : (b.folder || '') === curFolder)
    .sort((a, b) => order === 'name' ? byName(a.title, b.title) : b.updated - a.updated);
  // as pastas logo abaixo da aberta; na pesquisa, as de qualquer nível cujo nome bate
  const showFolders = q ? folders.filter(f => plain(nomeDaPasta(f.name)).includes(q)) : folders.filter(f => maePasta(f.name) === curFolder);
  const path = curFolder || q ? backNav('', q ? 'pesquisa em todas as pastas' : '', q ? '' : curFolder) : '';
  const conta = f => `${f.total} quadro${f.total === 1 ? '' : 's'}${f.sub ? ` · ${f.sub} pasta${f.sub === 1 ? '' : 's'}` : ''}`;
  const fcards = showFolders.length ? `<div class="g-folders">${showFolders.map(f => `
      <div class="fcard" data-folder="${esc(f.name)}" tabindex="0" title="Abrir a pasta">
        ${iconePasta(f.name)}
        <span class="fmeta"><span class="t">${esc(nomeDaPasta(f.name))}</span><span class="d">${q && maePasta(f.name) ? `<span class="g-inf">${esc(mostrarCaminho(maePasta(f.name)))}</span> · ` : ''}${conta(f)}</span></span>
        <button class="dots" title="Opções da pasta" aria-label="Opções da pasta">${ICON.more}</button>
      </div>`).join('')}</div>` : '';
  const fora = curFolder ? boards.filter(b => (b.folder || '') !== curFolder).length : 0;
  const empty = list.length ? '' : q ? (showFolders.length ? '' : '<div class="g-empty">Nenhum quadro com esse nome.</div>')
    : curFolder && showFolders.length ? '' : curFolder ? `<div class="g-empty">Pasta vazia. Em "Todos os quadros", arraste um quadro até o cartão desta pasta, ou use o ⋯ do quadro (Mover para pasta…)${fora ? ', ou escolha agora:' : '.'}
        ${fora ? `<div><button class="btn primary" id="gPick">${ICON_FOLDER} Escolher quadros…</button></div>` : ''}</div>` : '';
  const gal = galCfg();
  $('gGrid').dataset.tam = TAMANHOS_CARTAO.some(([k]) => k === gal.tam) ? gal.tam : 'M';
  $('gGrid').removeAttribute('aria-busy');
  $('gGrid').innerHTML = `${q || curFolder ? '' : faixaDasAreas()}${q || curFolder || !gal.vitrine ? '' : vitrineFormas()}${path}${fcards}
    ${fcards && !q ? `<div class="g-sec">${curFolder ? 'Quadros desta pasta' : 'Quadros sem pasta'}</div>` : ''}
    <div class="card new" id="gNew"><div class="plus">${ICON.plus}</div>${curFolder ? 'Criar quadro nesta pasta' : 'Criar novo quadro'}</div>
    ${list.map(b => boardCard(b, !!q)).join('')}
    ${empty}`;
  $('gNew').onclick = createBoard;
  $('gGrid').querySelectorAll('[data-areas]').forEach(b => b.onclick = async () => {
    const escolher = b.dataset.areas === 'escolher';
    faixaAreas = false;
    if (escolher) await escolherDisciplinas();
    renderGrid();
  });
  const ocultar = $('gGrid').querySelector('.gv-ocultar');
  if (ocultar) ocultar.onclick = e => { e.preventDefault(); mudarGal({ vitrine: false }); toast('Formas ocultas da galeria. Para mostrar de novo: Exibir, no alto.', 'comum'); };
  bindBack();
  if ($('gPick')) $('gPick').onclick = () => pickBoards(curFolder);
  $('gGrid').querySelectorAll('.fcard').forEach(c => {
    const name = c.dataset.folder;
    c.onclick = e => { if (!e.target.closest('.dots') && !c.dataset.semClique) openFolder(name); };
    c.onkeydown = e => { if (e.key === 'Enter' && e.target === c) openFolder(name); };
    c.setAttribute('role', 'button');
    c.querySelector('.dots').onclick = e => { e.stopPropagation(); folderMenu(e.currentTarget, name); };
  });
  ligarFormas();
  $('gGrid').querySelectorAll('.card[data-id]').forEach(c => {
    c.onclick = e => {
      if (e.target.closest('.dots') || c.dataset.semClique) return;
      // F3: Ctrl ou Shift + clique seleciona; com algo selecionado, tocar noutro quadro também
      if (e.ctrlKey || e.metaKey || e.shiftKey || selQuadros.size) return alternarSelecao(c.dataset.id);
      location.hash = '#/b/' + c.dataset.id;
    };
    c.setAttribute('role', 'button');
    c.querySelector('.dots').onclick = e => { e.stopPropagation(); cardMenu(e.currentTarget, c.dataset.id); };
    c.querySelector('.t').title = 'Toque duas vezes para renomear';
    c.querySelector('.t').ondblclick = async e => {
      e.stopPropagation();
      const b = boards.find(x => x.id === c.dataset.id), t = await askText('Renomear quadro', b.title);
      if (!t) return;
      try { await renameBoard(b.id, t); }
      catch (err) { toast('Não deu para renomear: ' + (err.message || 'erro ao salvar')); }
      refresh();
    };
    c.tabIndex = 0;
    c.onkeydown = e => { if (e.key === 'Enter' && e.target === c) location.hash = '#/b/' + c.dataset.id; };   // Enter no botão … abre o menu
  });
  ligarArrastoQuadros();
  ligarArrastoPastas();
  syncSelecao();
}
const refresh = () => view === 'trash' ? showTrash() : showGallery(curFolder);

// ---- F3 (26/11/2026): selecionar quadros e arrastá-los para uma pasta ----
// Selecionar: Ctrl ou Shift + clique; com o dedo ou a caneta, segurar parado e soltar. Com algo selecionado, tocar noutro
// quadro também seleciona (Esc ou "Limpar seleção" desfazem). Arrastar: o mouse e a caneta arrastam depois de alguns
// pixels; o dedo, depois de segurar parado (antes disso, ele rola a galeria). Solto sobre uma pasta, o quadro (ou os
// selecionados, se ele for um deles) vai para ela; sobre "Todos os quadros", sai da pasta
let selQuadros = new Set();
const LIMIAR_ARRASTO = 8, SEGURAR_MS = 450;

function syncSelecao() {
  const vivos = new Set(boards.map(b => b.id));
  for (const id of [...selQuadros]) if (!vivos.has(id)) selQuadros.delete(id);
  $('gGrid').querySelectorAll('.card[data-id]').forEach(c => {
    const s = selQuadros.has(c.dataset.id);
    c.classList.toggle('sel', s); c.setAttribute('aria-pressed', s ? 'true' : 'false');
  });
  let barra = $('gSelBar');
  if (!selQuadros.size || view !== 'grid') { barra?.remove(); return; }
  if (!barra) {
    barra = document.createElement('div'); barra.id = 'gSelBar'; barra.className = 'g-selbar'; barra.setAttribute('role', 'toolbar');
    barra.setAttribute('aria-label', 'Quadros selecionados'); $('gallery').appendChild(barra);
  }
  const n = selQuadros.size;
  barra.innerHTML = `<span class="g-selbar-n">${n} quadro${n === 1 ? '' : 's'} selecionado${n === 1 ? '' : 's'}</span>
    <button class="btn" data-a="mover">${ICON_FOLDER} Mover para a pasta…</button><button class="btn" data-a="limpar">${ICON.close} Limpar seleção</button>`;
  barra.querySelector('[data-a="mover"]').onclick = e => moveMenu(e.currentTarget, [...selQuadros]);
  barra.querySelector('[data-a="limpar"]').onclick = () => { selQuadros.clear(); syncSelecao(); };
}
function alternarSelecao(id) { if (selQuadros.has(id)) selQuadros.delete(id); else selQuadros.add(id); syncSelecao(); }
addEventListener('keydown', e => {
  if (e.key === 'Escape' && selQuadros.size && !$('gallery').hidden && !popOpen() && !document.querySelector('dialog[open]')) {
    selQuadros.clear(); syncSelecao();
  }
});
const semClique = c => { c.dataset.semClique = '1'; setTimeout(() => delete c.dataset.semClique, 0); };

function fantasmaDoCartao(c, n) {
  const r = c.getBoundingClientRect(), f = c.cloneNode(true), w = Math.min(r.width, 220);
  f.classList.add('g-fantasma'); f.classList.remove('sel', 'segurado'); f.removeAttribute('id');
  f.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${w}px;z-index:2147483000;pointer-events:none`;
  if (n > 1) { const b = document.createElement('span'); b.className = 'g-conta'; b.textContent = n; f.appendChild(b); }
  document.body.appendChild(f);
  return { el: f, w };
}

// onde se solta: o cartão de uma pasta, "Todos os quadros" ou um nível do caminho no alto (data-folder = o caminho)
const alvoEm = (x, y) => document.elementFromPoint(x, y)?.closest('#gGrid .fcard[data-folder], #gGrid .g-back, #gGrid .g-crumb[data-folder]');
const limparAlvo = () => $('gGrid').querySelectorAll('.alvo').forEach(x => x.classList.remove('alvo'));

function ligarArrastoQuadros() {
  const grid = $('gGrid');
  grid.querySelectorAll('.card[data-id]').forEach(c => {
    // o menu de toque longo do navegador não aparece: segurar o dedo é selecionar ou arrastar
    c.addEventListener('contextmenu', ev => { if (ev.pointerType && ev.pointerType !== 'mouse') ev.preventDefault(); });
    c.addEventListener('pointerdown', e => {
      if (e.button > 0 || e.target.closest('.dots') || !e.isPrimary) return;
      const id = c.dataset.id, x0 = e.clientX, y0 = e.clientY, dedo = e.pointerType === 'touch';
      let fantasma = null, armado = !dedo, segurou = false, ids = null;
      const relogio = e.pointerType !== 'mouse'
        ? setTimeout(() => { segurou = true; armado = true; c.classList.add('segurado'); }, SEGURAR_MS) : 0;
      const semRolar = ev => { if (armado && dedo) ev.preventDefault(); };   // dedo que segurou: não rola mais a galeria
      c.addEventListener('touchmove', semRolar, { passive: false });
      const move = ev => {
        if (ev.pointerId !== e.pointerId) return;
        if (!fantasma) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < LIMIAR_ARRASTO) return;
          if (!armado) return fim(ev, true);   // o dedo andou antes de segurar: é rolagem, não arrasto
          clearTimeout(relogio); c.classList.remove('segurado');
          ids = selQuadros.has(id) ? [...selQuadros] : [id];
          try { c.setPointerCapture(ev.pointerId); } catch {}
          fantasma = fantasmaDoCartao(c, ids.length);
          grid.classList.add('arrastando');
        }
        ev.preventDefault();
        fantasma.el.style.left = (ev.clientX - fantasma.w / 2) + 'px'; fantasma.el.style.top = (ev.clientY - 24) + 'px';
        limparAlvo();
        alvoEm(ev.clientX, ev.clientY)?.classList.add('alvo');
      };
      const fim = (ev, cancelado = false) => {
        if (ev.pointerId !== e.pointerId) return;
        clearTimeout(relogio); c.classList.remove('segurado');
        removeEventListener('pointermove', move); removeEventListener('pointerup', fim); removeEventListener('pointercancel', fim);
        c.removeEventListener('touchmove', semRolar);
        if (!fantasma) {
          // segurou parado e soltou: seleciona (ou tira da seleção) sem abrir o quadro
          if (segurou && !cancelado && ev.type === 'pointerup') { semClique(c); alternarSelecao(id); }
          return;
        }
        fantasma.el.remove(); grid.classList.remove('arrastando'); limparAlvo();
        semClique(c);
        if (ev.type !== 'pointerup') return;
        const sob = alvoEm(ev.clientX, ev.clientY);
        if (sob) moverComDesfazer(ids, sob.dataset.folder || '').catch(err => toast(err.message, 'grave'));
      };
      addEventListener('pointermove', move, { passive: false }); addEventListener('pointerup', fim); addEventListener('pointercancel', fim);
    });
  });
}

// pastas dentro de pastas: o cartão de uma pasta também se arrasta (mouse e caneta depois de alguns pixels, o dedo depois
// de segurar parado) até outra pasta, "Todos os quadros" ou um nível do caminho, e leva tudo o que tem dentro
function ligarArrastoPastas() {
  const grid = $('gGrid');
  grid.querySelectorAll('.fcard[data-folder]').forEach(c => {
    c.addEventListener('contextmenu', ev => { if (ev.pointerType && ev.pointerType !== 'mouse') ev.preventDefault(); });
    c.addEventListener('pointerdown', e => {
      if (e.button > 0 || e.target.closest('.dots') || !e.isPrimary) return;
      const de = c.dataset.folder, x0 = e.clientX, y0 = e.clientY, dedo = e.pointerType === 'touch';
      let fantasma = null, armado = !dedo;
      const relogio = e.pointerType !== 'mouse' ? setTimeout(() => { armado = true; c.classList.add('segurado'); }, SEGURAR_MS) : 0;
      const semRolar = ev => { if (armado && dedo) ev.preventDefault(); };
      c.addEventListener('touchmove', semRolar, { passive: false });
      const move = ev => {
        if (ev.pointerId !== e.pointerId) return;
        if (!fantasma) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < LIMIAR_ARRASTO) return;
          if (!armado) return fim(ev, true);
          clearTimeout(relogio); c.classList.remove('segurado');
          try { c.setPointerCapture(ev.pointerId); } catch {}
          fantasma = fantasmaDoCartao(c, 1);
          grid.classList.add('arrastando');
        }
        ev.preventDefault();
        fantasma.el.style.left = (ev.clientX - fantasma.w / 2) + 'px'; fantasma.el.style.top = (ev.clientY - 24) + 'px';
        limparAlvo();
        const sob = alvoEm(ev.clientX, ev.clientY);
        if (sob && sob !== c && !dentroDe(sob.dataset.folder || '', de)) sob.classList.add('alvo');
      };
      const fim = (ev, cancelado = false) => {
        if (ev.pointerId !== e.pointerId) return;
        clearTimeout(relogio); c.classList.remove('segurado');
        removeEventListener('pointermove', move); removeEventListener('pointerup', fim); removeEventListener('pointercancel', fim);
        c.removeEventListener('touchmove', semRolar);
        if (!fantasma) return;
        fantasma.el.remove(); grid.classList.remove('arrastando'); limparAlvo();
        semClique(c);
        if (ev.type !== 'pointerup' || cancelado) return;
        const sob = alvoEm(ev.clientX, ev.clientY);
        if (sob && sob !== c) moverPastaComDesfazer(de, sob.dataset.folder || '').catch(err => toast(err.message, 'grave'));
      };
      addEventListener('pointermove', move, { passive: false }); addEventListener('pointerup', fim); addEventListener('pointercancel', fim);
    });
  });
}

// mover a pasta `de` para dentro de `mae` ('' = Início), com o mesmo nome; ou renomear (mesma mãe, nome novo). Leva tudo
// o que tem dentro; o nome repetido no destino junta as duas, com confirmação (D4); o aviso tem Desfazer
async function moverPastaComDesfazer(de, mae, nome = nomeDaPasta(de)) {
  const para = juntarPasta(mae, nome);
  if (para === de) return;
  if (dentroDe(mae, de)) { toast('Uma pasta não pode ir para dentro dela mesma nem de uma pasta dela.', 'grave'); return; }
  if (!cabeNaPasta(mae, alturaPasta(de))) return;
  if (pastaExiste(para) && !await confirmBox('Juntar as pastas?', `Já existe a pasta "${mostrarCaminho(para)}". O que está em "${nomeDaPasta(de)}" vai para ela.`, 'Juntar')) return;
  const vazias = [...extraFolders], aparencia = pastasCfg();
  const movidos = await moverPasta(de, para, vazias.filter(e => dentroDe(e, de)));
  renomearVazias(de, para);
  if (!movidos.length && !pastaExiste(para)) { extraFolders.add(para); saveExtraFolders(); }   // pasta vazia: continua existindo no lugar novo
  renomearAparencia(de, para);
  selQuadros.clear();
  if (dentroDe(curFolder, de)) location.hash = folderHash(para + curFolder.slice(de.length)); else await refresh();
  const renomear = maePasta(de) === mae;
  toast(renomear ? `Pasta renomeada para "${nome}"` : `Pasta "${nomeDaPasta(de)}" movida para ${mae ? `"${mostrarCaminho(mae)}"` : 'o Início'}`, 'botao', {
    label: 'Desfazer', fn: async () => {
      let erro = 0;
      for (const [id, antes] of movidos) { try { await setBoardFolder(id, antes); } catch { erro++; } }
      extraFolders.clear(); for (const v of vazias) extraFolders.add(v); saveExtraFolders();
      gravarJson('lousa.pastas', aparencia);
      toast(erro ? `${erro} quadro(s) não voltaram.` : 'Movimento desfeito', erro ? 'grave' : 'breve');
      if (dentroDe(curFolder, para)) location.hash = folderHash(de + curFolder.slice(para.length)); else refresh();
    } });
}

// "Nova pasta": pede o nome e cria dentro da pasta aberta (vazia até receber quadros)
async function newFolder() {
  if (!cabeNaPasta(curFolder)) return;
  const t = nomeNovoDePasta(await askText(curFolder ? `Nova pasta dentro de "${nomeDaPasta(curFolder)}"` : 'Nova pasta (ex.: nome da disciplina)', ''));
  if (!t) return;
  const p = juntarPasta(curFolder, t);
  if (!pastaExiste(p)) extraFolders.add(p);
  saveExtraFolders();
  openFolder(p);
}

// escolher vários quadros de uma vez para mover para a pasta. Os sem pasta vêm primeiro; os que já estão em outra
// pasta ficam agrupados por pasta e recolhidos, e tirá-los de lá pede confirmação (P68 item 8: a lista misturava todos
// e dava para tirar um quadro de outra pasta sem querer). A busca filtra pelo nome do quadro ou da pasta
function pickBoards(folder) {
  const cand = boards.filter(b => (b.folder || '') !== folder).sort((a, b) => b.updated - a.updated);
  const soltos = cand.filter(b => !b.folder), porPasta = new Map();
  for (const b of cand.filter(b => b.folder)) { if (!porPasta.has(b.folder)) porPasta.set(b.folder, []); porPasta.get(b.folder).push(b); }
  const pastas = [...porPasta.keys()].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const linha = b => `<label data-busca="${esc((b.title + ' ' + (b.folder || '')).toLocaleLowerCase('pt-BR'))}"><input type="checkbox" value="${esc(b.id)}" data-de="${esc(b.folder || '')}">
      <span class="t">${esc(b.title)}</span><small>${fmt(b.updated)}</small></label>`;
  const d = document.createElement('dialog');
  d.className = 'g-pick';
  d.innerHTML = `<h3>Mover quadros para "${esc(nomeDaPasta(folder))}"</h3>
    <input type="search" class="g-pick-busca" placeholder="Procurar quadro ou pasta" aria-label="Procurar quadro ou pasta">
    <div class="g-pick-list">
      <div class="g-pick-grupo" data-grupo=""><div class="g-pick-tit">Sem pasta <small>${soltos.length}</small></div>${soltos.map(linha).join('') || '<small class="g-pick-vazio">Nenhum quadro solto.</small>'}</div>
      ${pastas.map(p => `<details class="g-pick-grupo" data-grupo="${esc(p)}"><summary class="g-pick-tit">${ICON_FOLDER} Já na pasta "${esc(mostrarCaminho(p))}" <small>${porPasta.get(p).length}</small></summary>${porPasta.get(p).map(linha).join('')}</details>`).join('')}
    </div>
    <div class="acts"><button class="btn" data-a="0">Cancelar</button><button class="btn primary" data-a="1" disabled>Mover</button></div>`;
  document.body.appendChild(d);
  const ok = d.querySelector('[data-a="1"]');
  const marcados = () => [...d.querySelectorAll('.g-pick-list input:checked')];
  const close = () => { d.close(); d.remove(); };
  d.addEventListener('change', () => {
    const m = marcados(), fora = m.filter(x => x.dataset.de).length;
    ok.disabled = !m.length;
    ok.textContent = m.length ? `Mover ${m.length}` + (fora ? ` (${fora} sai${fora > 1 ? 'em' : ''} de outra pasta)` : '') : 'Mover';
  });
  const busca = d.querySelector('.g-pick-busca');
  busca.addEventListener('input', () => {
    const q = busca.value.trim().toLocaleLowerCase('pt-BR');
    d.querySelectorAll('.g-pick-list label').forEach(l => { l.hidden = !!q && !l.dataset.busca.includes(q); });
    d.querySelectorAll('details.g-pick-grupo').forEach(g => { const algum = [...g.querySelectorAll('label')].some(l => !l.hidden); g.hidden = !!q && !algum; if (q && algum) g.open = true; });
  });
  d.addEventListener('cancel', e => { e.preventDefault(); close(); });
  d.querySelector('[data-a="0"]').onclick = close;
  ok.onclick = async () => {
    const m = marcados(), ids = m.map(x => x.value), de = [...new Set(m.map(x => x.dataset.de).filter(Boolean))];
    if (de.length) {
      const n = m.filter(x => x.dataset.de).length;
      if (!await confirmBox('Tirar de outra pasta?', `${n === 1 ? '1 quadro vai sair' : n + ' quadros vão sair'} de ${de.map(p => '"' + p + '"').join(', ')} e ir para "${folder}".`, 'Mover mesmo assim')) return;
    }
    close();
    await moveBoards(ids, folder);
    toast(`${ids.length} quadro(s) movido(s) para "${folder}"`);
    refresh();
  };
  d.showModal();
  busca.focus();
}

// menu da pasta: abrir, renomear, mover, cor e ícone, remover (o que tem dentro sobe para a pasta de cima; nenhum
// quadro é apagado) e mandar para a lixeira com tudo o que tem dentro (volta inteira pelo "Restaurar a pasta")
function folderMenu(anchor, name) {
  const doGalho = boards.filter(b => dentroDe(b.folder || '', name));
  const mae = maePasta(name);
  showPop(anchor, `<div class="menu">
    <button data-a="open">${ICON_FOLDER} Abrir</button>
    <button data-a="rename">${ICON.edit} Renomear pasta</button>
    <button data-a="mover">${ICON_FOLDER} Mover para a pasta…</button>
    <button data-a="aparencia">${ICON.color} Cor e ícone…</button>
    <hr><button data-a="undo">${ICON.close} Remover a pasta (o que tem dentro fica)</button>
    <button data-a="lixeira">${ICON.trash || ICON.close} Mandar a pasta para a lixeira</button></div>`, p => {
    const on = (a, fn) => p.querySelector(`[data-a="${a}"]`).onclick = async () => {
      hidePop();
      try { await fn(); } catch (e) { toast(e.message); refresh(); }
    };
    on('open', () => openFolder(name));
    p.querySelector('[data-a="aparencia"]').onclick = () => { hidePop(); aparenciaPop(anchor, name); };
    on('rename', async () => {
      const t = nomeNovoDePasta(await askText('Renomear pasta', nomeDaPasta(name)));
      if (!t || t === nomeDaPasta(name)) return;
      await moverPastaComDesfazer(name, mae, t);
    });
    p.querySelector('[data-a="mover"]').onclick = () => { hidePop(); arvorePop(anchor, `Mover "${nomeDaPasta(name)}" para`, name, destino => moverPastaComDesfazer(name, destino).catch(e => { toast(e.message, 'grave'); refresh(); })); };
    on('undo', async () => {
      const ondeVai = mae ? `a pasta "${mostrarCaminho(mae)}"` : 'a lista principal';
      if (doGalho.length && !await confirmBox('Remover a pasta?', `Os ${doGalho.length} quadro(s) e as pastas de dentro de "${nomeDaPasta(name)}" sobem para ${ondeVai}. Nenhum quadro é apagado.`, 'Remover a pasta')) return;
      // o que estava em "name/..." passa para "mae/...": os quadros de name vão para a mãe, as filhas sobem um nível
      const novo = f => { const resto = f.slice(name.length + 1); return resto ? juntarPasta(mae, resto) : mae; };
      for (const e of [...extraFolders]) if (dentroDe(e, name)) { extraFolders.delete(e); const n = novo(e); if (n) extraFolders.add(n); }
      saveExtraFolders();
      const c = pastasCfg(); delete c[name];
      for (const k of Object.keys(c)) if (dentroDe(k, name)) { const n = novo(k); if (n && !c[n]) c[n] = c[k]; delete c[k]; }
      gravarJson('lousa.pastas', c);
      let falhas = 0;
      for (const b of doGalho) { try { await setBoardFolder(b.id, novo(b.folder)); } catch { falhas++; } }
      if (falhas) toast(`${falhas} quadro(s) não puderam ser movidos.`, 'grave');
      if (dentroDe(curFolder, name)) location.hash = folderHash(mae); else refresh();
    });
    on('lixeira', async () => {
      const subs = folderList().filter(f => dentroDe(f.name, name) && f.name !== name).length;
      if (!await confirmBox('Mandar a pasta para a lixeira?', `"${nomeDaPasta(name)}" vai para a lixeira com ${doGalho.length} quadro(s)${subs ? ` e ${subs} pasta(s) de dentro` : ''}. Nada é apagado de vez: na Lixeira, "Restaurar a pasta" devolve tudo ao mesmo lugar.`, 'Mandar para a lixeira')) return;
      const aparencia = Object.fromEntries(Object.entries(pastasCfg()).filter(([k]) => dentroDe(k, name)));
      const r = await pastaParaLixeira(name, [...extraFolders].filter(e => dentroDe(e, name)), aparencia);
      for (const e of [...extraFolders]) if (dentroDe(e, name)) extraFolders.delete(e);
      saveExtraFolders();
      const c = pastasCfg(); for (const k of Object.keys(c)) if (dentroDe(k, name)) delete c[k]; gravarJson('lousa.pastas', c);
      toast(`Pasta "${nomeDaPasta(name)}" na lixeira (${r.quadros} quadro${r.quadros === 1 ? '' : 's'}). Para trazer de volta: Lixeira, "Restaurar a pasta".`, 'comum');
      if (dentroDe(curFolder, name)) location.hash = folderHash(mae); else refresh();
    });
  }, 'below');
}

// a árvore das pastas para escolher um destino (Mover para a pasta…). `excluir`: a pasta que vai ser movida (ela e as de
// dentro não aparecem como destino)
function arvorePop(anchor, titulo, excluir, escolher, extra = '') {
  const lista = folderList().filter(f => !excluir || !dentroDe(f.name, excluir));
  showPop(anchor, `<h4>${esc(titulo)}</h4><div class="menu g-move g-arvore">
    ${excluir && maePasta(excluir) === '' ? '' : `<button data-f="">${ICON.back}<span>Início (sem pasta)</span></button>`}
    ${lista.map(f => `<button data-f="${esc(f.name)}" style="padding-left:${8 + 18 * (nivelPasta(f.name) - 1)}px" title="${esc(mostrarCaminho(f.name))}">${ICON_FOLDER}<span>${esc(nomeDaPasta(f.name))}</span></button>`).join('')}
    ${extra}</div>`, p => {
    p.querySelectorAll('[data-f]').forEach(x => x.onclick = () => { hidePop(); escolher(x.dataset.f); });
  }, 'above');
}

async function moveBoards(ids, folder) {
  let falhas = 0;
  for (const id of ids) { try { await setBoardFolder(id, folder); } catch { falhas++; } }
  if (falhas) toast(`${falhas} quadro(s) não puderam ser movidos.`, 'grave');
  return falhas;
}

// F3 (26/11/2026): mover um ou vários quadros (arrastando ou pelo menu), com "Desfazer" no aviso. Tirar um quadro de
// outra pasta, o que só acontece com a pesquisa (que mostra todas), pede confirmação, como no "Escolher quadros" (D5)
async function moverComDesfazer(ids, pasta) {
  const antes = ids.map(id => [id, boards.find(b => b.id === id)?.folder || '']).filter(([, de]) => de !== pasta);
  if (!antes.length) return;
  const outras = [...new Set(antes.map(([, de]) => de).filter(de => de && de !== curFolder))];
  if (outras.length) {
    const n = antes.filter(([, de]) => outras.includes(de)).length;
    if (!await confirmBox('Tirar de outra pasta?', `${n === 1 ? '1 quadro vai sair' : n + ' quadros vão sair'} de ${outras.map(p => '"' + p + '"').join(', ')} e ir ${pasta ? `para "${pasta}"` : 'para a lista principal'}.`, 'Mover mesmo assim')) return;
  }
  const falhas = await moveBoards(antes.map(([id]) => id), pasta);
  selQuadros.clear();
  await refresh();
  if (falhas) return;
  const n = antes.length;
  toast(`${n === 1 ? 'Quadro movido' : n + ' quadros movidos'} ${pasta ? `para a pasta "${pasta}"` : 'para a lista principal'}`, 'botao', {
    label: 'Desfazer', fn: async () => {
      let erro = 0;
      for (const [id, de] of antes) { try { await setBoardFolder(id, de); } catch { erro++; } }
      toast(erro ? `${erro} quadro(s) não voltaram.` : 'Movimento desfeito', erro ? 'grave' : 'breve');
      refresh();
    } });
}

// "Mover para pasta…": uma pasta existente, uma nova ou sem pasta; para um quadro ou para os selecionados (F3)
function moveMenu(anchor, idOuIds) {
  const ids = Array.isArray(idOuIds) ? idOuIds : [idOuIds];
  const deles = [...new Set(ids.map(id => boards.find(x => x.id === id)?.folder || ''))];
  const atual = deles.length === 1 ? deles[0] : null;   // null: os selecionados estão em pastas diferentes
  const outras = folderList();
  showPop(anchor, `<h4>Mover ${ids.length > 1 ? ids.length + ' quadros ' : ''}para a pasta</h4><div class="menu g-move g-arvore">
    ${outras.map(f => `<button data-f="${esc(f.name)}"${f.name === atual ? ' disabled' : ''} style="padding-left:${8 + 18 * (nivelPasta(f.name) - 1)}px" title="${esc(mostrarCaminho(f.name))}">${ICON_FOLDER}<span>${esc(nomeDaPasta(f.name))}</span></button>`).join('')}
    ${outras.length ? '<hr>' : ''}
    <button data-a="new">${ICON.plus} ${curFolder ? `Nova pasta dentro de "${esc(nomeDaPasta(curFolder))}"…` : 'Nova pasta…'}</button>
    ${atual !== '' ? `<button data-a="none">${ICON.back} Sem pasta (lista principal)</button>` : ''}</div>`, p => {
    const go = async folder => {
      hidePop();
      try { await moverComDesfazer(ids, folder); } catch (e) { toast(e.message); refresh(); }
    };
    p.querySelectorAll('[data-f]').forEach(x => x.onclick = () => go(x.dataset.f));
    p.querySelector('[data-a="new"]').onclick = async () => {
      hidePop();
      if (!cabeNaPasta(curFolder)) return;
      const t = nomeNovoDePasta(await askText('Nova pasta (ex.: nome da disciplina)', ''));
      if (t) go(juntarPasta(curFolder, t));
    };
    const none = p.querySelector('[data-a="none"]');
    if (none) none.onclick = () => go('');
  }, 'above');
}

// escolha do tipo de quadro
function createBoard() {
  const kinds = [
    ['free', ICON.grid, 'Quadro livre', 'tela infinita, sem bordas'],
    ['a4', ICON.paper, 'Caderno A4', 'folhas A4 em pé, prontas para imprimir/PDF'],
    ['a4l', ICON.paper, 'Caderno A4 deitado', 'folhas A4 em paisagem'],
    ['s169', ICON.slides, 'Slides 16:9 em branco', 'páginas no formato de apresentação'],
    ['chalk', ICON.grid, 'Lousa verde (giz)', 'fundo verde e canetas de giz; dá para trocar depois'],
    ['import', ICON.import, 'Abrir PowerPoint ou PDF…', 'cada slide/página vira uma folha para escrever por cima'],
  ];
  showPop($('gNew'), `<h4>Novo quadro</h4><div class="menu newkind">${kinds.map(([k, ic, n, d]) =>
    `<button data-k="${k}">${ic}<span><b>${n}</b><small>${d}</small></span></button>`).join('')}</div>`, p => {
    p.querySelectorAll('[data-k]').forEach(x => x.onclick = async () => {
      hidePop();
      const k = x.dataset.k;
      if (k === 'import') return $('gSlideFile').click();
      try {
        const id = newId();
        const livre = k === 'free' || k === 'chalk';
        const board = emptyBoard(autoTitle(livre ? 'Quadro' : k.startsWith('s') ? 'Slides' : 'Caderno'), livre ? null : makeLayout(k, 1));
        board.novo = true;   // o editor oferece o estojo inicial ou pergunta sobre as canetas
        if (k === 'chalk') { board.background.color = '#20402f'; board.estojo = 'quadro-negro'; }
        if (curFolder) board.folder = curFolder;   // criado dentro da pasta aberta
        await saveBoard(id, board, null, true);
        location.hash = '#/b/' + id;
      } catch (e) { toast('Não foi possível criar o quadro: o servidor local não respondeu.', 'grave'); }
    });
  }, 'right');
}

async function createFromSlides(file) {
  try {
    toast('Importando ' + file.name + '…', 'andamento');
    const board = await boardFromSlides(file, (m, a) => toast(m, 'andamento', a));
    if (curFolder) board.folder = curFolder;
    const id = newId();
    const c = await boardThumb(board);
    await saveBoard(id, board, c.toDataURL('image/png'), true);
    toast(`${board.layout.count} página(s) importada(s)`);
    location.hash = '#/b/' + id;
  } catch (e) { toast(e.message, 'grave'); }
}

// D2 do F6 (30/11/2026): antes de cada mudança da IA num quadro fechado, o programa guarda a versão anterior (as 20
// últimas). Aqui o professor escolhe uma e o quadro volta a ela; o estado de agora também fica guardado
async function versoesDaIA(id, titulo) {
  let lista = [];
  try { const r = await wfetch('/api/versoes-ia/' + id); if (r.ok) lista = await r.json(); } catch {}
  if (!lista.length) return toast('Este quadro não tem versão guardada antes da IA.', 'comum');
  const quando = ms => new Date(ms).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const v = await choiceBox('Voltar à versão antes da IA', `"${titulo}": escolha como o quadro estava. O estado de agora fica guardado também (dá para voltar de novo).`,
    lista.slice(0, 20).map(x => [x.nome, `${quando(x.quando)}: ${x.itens} item(ns)${x.paginas ? ', ' + x.paginas + ' página(s)' : ''}`]));
  if (!v) return;
  const r = await wfetch('/api/versoes-ia/' + id, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nome: v }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return toast(j.erro || 'Não deu para voltar à versão.', 'grave');
  toast('O quadro voltou à versão escolhida.', 'comum');
  refresh();
}

function cardMenu(anchor, id) {
  const b = boards.find(x => x.id === id);
  showPop(anchor, `<div class="menu">
    <button data-a="open">${ICON.expand} Abrir</button>
    <button data-a="rename">${ICON.edit} Renomear</button>
    <button data-a="dup">${ICON.duplicate} Duplicar</button>
    <button data-a="move">${ICON_FOLDER} Mover para pasta…</button>
    <button data-a="png">${ICON.image} Exportar imagem (PNG)</button>
    <button data-a="lousa">${ICON.download} Exportar arquivo .lousa</button>
    ${b?.versoes_ia ? `<button data-a="versoes">${ICON.undo} Voltar à versão antes da IA…</button>` : ''}
    <hr><button data-a="del" class="danger">${ICON.trash} Excluir</button></div>`, p => {
    const on = (a, fn) => p.querySelector(`[data-a="${a}"]`).onclick = async () => { hidePop(); try { await fn(); } catch (e) { toast(e.message); } };
    on('open', () => { location.hash = '#/b/' + id; });
    on('move', () => moveMenu(anchor, id));
    if (b?.versoes_ia) on('versoes', () => versoesDaIA(id, b.title));
    on('rename', async () => {
      const t = await askText('Renomear quadro', b.title);
      if (!t) return;
      await renameBoard(id, t);
      refresh();
    });
    on('dup', async () => {
      const data = await loadBoard(id);
      data.title = (data.title || 'Sem título') + ' (cópia)';
      delete data._rev;
      const nid = newId();
      const c = await boardThumb(data);
      await saveBoard(nid, data, c.toDataURL('image/png'), true);
      refresh();
    });
    on('png', async () => {
      const data = await loadBoard(id);
      if (!data.items?.length) return toast('O quadro está vazio');
      const c = await renderToCanvas(data, { scale: 2 });
      c.toBlob(bl => download(bl, safeName(data.title) + '.png'), 'image/png');
    });
    on('lousa', async () => {
      const data = await loadBoard(id);
      await embedBoard(data);
      delete data._rev;
      download(new Blob([JSON.stringify(data)], { type: 'application/json' }), safeName(data.title) + '.lousa');
    });
    on('del', async () => {
      if (!await confirmBox('Excluir quadro?', `"${b.title}" vai para a Lixeira da galeria; dá para restaurar depois.`, 'Excluir', true)) return;
      let nome;
      try { nome = await deleteBoard(id); } catch (e) { toast(e.message, 'grave'); return; }
      await refresh();
      if (nome) toast('Quadro excluído', 'botao', { label: 'Desfazer', fn: () => restore(nome) });
    });
  }, 'above');
}

// ---- catálogo de formas (#/formas e #/formas/<disciplina>): vitrine da biblioteca, com busca ----
const DISC_DE = new Map(SHAPE_GROUPS.flatMap(g => g.secoes.flatMap(([, l]) => l.map(f => [f[0], g.nome]))));
const imgForma = id => svgDataUrl(shapeSvg(id, '#323130').svg);
const celulaForma = (f, disc) => `<div class="cat-forma" data-forma="${esc(f[0])}" tabindex="0" title="${esc(f[1])}: toque para pôr num quadro"><img src="${imgForma(f[0])}" alt="" loading="lazy"><span>${esc(f[1])}${disc ? `<small>${esc(disc)}</small>` : ''}</span></div>`;
function showShapes(discId = '') {
  hidePop();
  view = 'formas';
  $('gSort').hidden = true;
  curFolder = '';
  $('board').hidden = true;
  $('gallery').hidden = false;
  const g = SHAPE_GROUPS.find(x => x.id === discId);
  document.title = (g ? g.nome + ' — ' : '') + 'Formas — Giz Livre';
  renderShapes(g);
}
let shapesQuery = '', shapesLimit = 600;
function renderShapes(g = SHAPE_GROUPS.find(x => location.hash === '#/formas/' + x.id)) {
  const q = plain($('gSearch').value.trim()), ocultas = abasOcultas();
  if (q !== shapesQuery) { shapesQuery = q; shapesLimit = 600; }
  const total = ALL_SHAPES.length;
  let corpo;
  if (q) {
    const achadas = ALL_SHAPES.filter(f => plain(f[1]).includes(q));
    corpo = `<div class="g-note">${achadas.length} forma${achadas.length === 1 ? '' : 's'} com "${esc($('gSearch').value.trim())}". Exibindo ${Math.min(shapesLimit, achadas.length)}.</div>
      <div class="cat-grade">${achadas.slice(0, shapesLimit).map(f => celulaForma(f, DISC_DE.get(f[0]))).join('')}</div>
      ${achadas.length > shapesLimit ? '<button class="btn" id="gMoreShapes">Mostrar mais formas</button>' : ''}`;
  } else if (g) {
    const mais = (g.destaques || []).map(shapeById).filter(Boolean);
    corpo = `<a class="btn cat-voltar" href="#/formas">${ICON.back}<span>Todas as disciplinas</span></a><div class="g-note"><b>${esc(g.nome)}</b>: ${g.secoes.reduce((a, [, l]) => a + l.length, 0)} formas. No quadro, abra <b>Formas</b> na coluna da esquerda para inserir.</div>
      ${mais.length ? `<h3 class="cat-sec">⚑ Mais usadas</h3><div class="cat-grade">${mais.map(f => celulaForma(f)).join('')}</div>` : ''}
      ${g.secoes.map(([n, l]) => `<h3 class="cat-sec">${esc(n)} <small>${l.length}</small></h3><div class="cat-grade">${l.map(f => celulaForma(f)).join('')}</div>`).join('')}`;
  } else {
    corpo = `<div class="cat-topo"><div><b>${total.toLocaleString('pt-BR')} formas técnicas</b> em ${SHAPE_GROUPS.length} disciplinas, desenhadas para o Giz Livre (licença MIT).
        Toque numa disciplina para ver todas; a pesquisa acima procura em todas.</div>
        <button class="btn" id="gDisc">${ICON.shapes} Disciplinas no menu…</button></div>
      ${agruparPorArea(SHAPE_GROUPS).map(([area, gs]) => `<h3 class="cat-area">${esc(area)}</h3><div class="cat-discs">${gs.map(d => {
        const amostra = (d.destaques?.length ? d.destaques.map(shapeById) : d.secoes.flatMap(([, l]) => l)).filter(Boolean).slice(0, 6);
        const n = d.secoes.reduce((a, [, l]) => a + l.length, 0);
        return `<a class="cat-disc${ocultas.has(d.id) ? ' oculta' : ''}" href="#/formas/${d.id}">
          <div class="cat-amostra">${amostra.map(f => `<img src="${imgForma(f[0])}" alt="" loading="lazy">`).join('')}</div>
          <div class="cat-nome">${esc(d.nome)}</div><div class="cat-n">${n} formas${ocultas.has(d.id) ? ' · oculta no menu' : ''}</div></a>`;
      }).join('')}</div>`).join('')}`;
  }
  $('gGrid').innerHTML = `${backNav(g && !q ? 'Formas › ' + g.nome : 'Formas', q ? 'pesquisa nas formas' : '')}<div class="cat">${corpo}</div>`;
  bindBack();
  $('gDisc')?.addEventListener('click', async () => { if (await escolherDisciplinas()) renderShapes(); });
  $('gMoreShapes')?.addEventListener('click', () => { shapesLimit += 600; renderShapes(g); });
  ligarFormas();
}

// forma tocada na vitrine ou no catálogo: pôr num quadro novo, num dos quadros recentes ou ver a disciplina.
// A forma entra no meio da tela, já selecionada, quando o quadro abre (formaAoAbrir, usada em route)
let formaAoAbrir = null;
function ligarFormas() {
  $('gGrid').querySelectorAll('[data-forma]').forEach(el => {
    const abrir = e => { e.preventDefault(); usarForma(el, el.dataset.forma, el.dataset.g || ''); };
    el.onclick = abrir;
    el.onkeydown = e => { if (e.key === 'Enter') abrir(e); };
  });
}
async function usarForma(anchor, fid, gid) {
  const f = shapeById(fid);
  if (!f) return;
  if (!boards.length) { try { boards = await listBoards(); } catch {} }
  const recentes = [...boards].sort((a, b) => b.updated - a.updated).slice(0, 5);
  const g = SHAPE_GROUPS.find(x => x.id === gid);
  showPop(anchor, `<h4>${esc(f[1])}</h4><div class="menu">
    <button data-a="novo">${ICON.plus} Pôr num quadro novo</button>
    ${recentes.length ? `<hr><small class="menu-sub">Pôr no quadro</small>${recentes.map(b =>
      `<button data-q="${esc(b.id)}">${ICON.expand} ${esc(b.title)}</button>`).join('')}` : ''}
    ${g ? `<hr><button data-a="disc">${ICON.shapes} Ver as formas de ${esc(g.nome)}</button>` : ''}</div>`, p => {
    p.querySelector('[data-a="novo"]').onclick = async () => {
      hidePop();
      try {
        const id = newId(), board = emptyBoard(autoTitle('Quadro'), null);
        board.novo = true;
        if (curFolder) board.folder = curFolder;
        await saveBoard(id, board, null, true);
        formaAoAbrir = { quadro: id, forma: fid };
        location.hash = '#/b/' + id;
      } catch { toast('Não foi possível criar o quadro: o servidor local não respondeu.', 'grave'); }
    };
    p.querySelectorAll('[data-q]').forEach(x => x.onclick = () => {
      hidePop();
      formaAoAbrir = { quadro: x.dataset.q, forma: fid };
      location.hash = '#/b/' + x.dataset.q;
    });
    const d = p.querySelector('[data-a="disc"]');
    if (d) d.onclick = () => { hidePop(); location.hash = '#/formas/' + gid; };
  });
}

// ---- lixeira: quadros excluídos (quadros/lixeira), com "Restaurar"; nada é apagado de vez pela interface ----
async function restore(nome) {
  try {
    const r = await restoreTrash(nome);
    await refresh();
    toast(r.renomeado ? 'Quadro restaurado (já havia um quadro com o mesmo código: entrou como quadro separado)' : 'Quadro restaurado', 'botao',
      { label: 'Abrir', fn: () => { location.hash = '#/b/' + r.id; } });
  } catch (e) { toast(e.message, 'grave'); refresh(); }
}

async function showTrash() {
  $('gSort').hidden = false;
  hidePop();
  view = 'trash';
  curFolder = '';
  $('board').hidden = true;
  $('gallery').hidden = false;
  document.title = 'Lixeira — Giz Livre';
  try { [trash, trashPastas] = await Promise.all([listTrash(), listarPastasNaLixeira()]); } catch (e) { trash = []; trashPastas = []; toast(e.message, 'grave'); }
  if (trashGrupo && !trashPastas.some(g => g.grupo === trashGrupo)) trashGrupo = '';
  renderTrash();
}

function renderTrash() {
  const q = plain($('gSearch').value.trim());
  // os quadros de uma pasta inteira na lixeira ficam no cartão dela ("Ver os quadros"); cada um volta sozinho também
  const deGrupo = new Map(trashPastas.flatMap(g => g.nomes.map(n => [n, g.grupo])));
  const grupo = trashPastas.find(g => g.grupo === trashGrupo);
  const list = trash.filter(t => (grupo ? deGrupo.get(t.nome) === grupo.grupo : !deGrupo.has(t.nome))
    && (!q || plain(t.title).includes(q) || plain(t.folder).includes(q)));
  const pastas = grupo ? [] : trashPastas.filter(g => !q || plain(g.caminho).includes(q));
  const gcards = pastas.length ? `<div class="g-folders">${pastas.map(g => `
      <div class="fcard trash-pasta" data-grupo="${esc(g.grupo)}">
        ${iconePasta(g.caminho)}
        <span class="fmeta"><span class="t">${esc(nomeDaPasta(g.caminho))}</span><span class="d">${maePasta(g.caminho) ? `<span class="g-inf">${esc(mostrarCaminho(maePasta(g.caminho)))}</span> · ` : ''}${g.nomes.length} quadro${g.nomes.length === 1 ? '' : 's'} · Excluída: ${fmt(g.quando)}</span></span>
        <span class="g-acts"><button class="btn g-restore-pasta">${ICON.restore} Restaurar a pasta</button>${g.nomes.length ? '<button class="btn g-ver-pasta">Ver os quadros</button>' : ''}</span>
      </div>`).join('')}</div>` : '';
  $('gGrid').innerHTML = `${backNav(grupo ? `Lixeira › ${mostrarCaminho(grupo.caminho)}` : 'Lixeira', q ? 'pesquisa na lixeira' : '')}
    <div class="g-note">${grupo ? `Quadros da pasta "${esc(mostrarCaminho(grupo.caminho))}", que está na lixeira. "Restaurar" devolve só um quadro; para trazer a pasta inteira, volte à Lixeira e use "Restaurar a pasta". <a href="#" class="g-lixeira-toda">Voltar à Lixeira</a>`
      : 'Os quadros excluídos ficam guardados aqui. Toque em "Restaurar" para devolver um quadro à galeria (e à pasta em que estava).'}</div>
    ${gcards}
    ${list.map(t => `
      <div class="card trash" data-nome="${esc(t.nome)}">
        <div class="thumb"${t.thumb ? ` style="background-image:url('/api/lixeira/${esc(t.nome)}.png')"` : ''}></div>
        <div class="meta"><div class="t" title="${esc(t.title)}">${esc(t.title)}</div>
          <div class="d">${t.folder ? `<span class="g-inf">${esc(t.folder)}</span> · ` : ''}Excluído: ${fmt(t.deleted)}</div></div>
        <div class="g-acts"><button class="btn g-restore">${ICON.restore} Restaurar</button></div>
      </div>`).join('')}
    ${list.length || pastas.length ? '' : `<div class="g-empty">${q ? 'Nenhum quadro excluído com esse nome.' : 'A lixeira está vazia.'}</div>`}`;
  bindBack();
  $('gGrid').querySelectorAll('.card.trash').forEach(c => {
    c.querySelector('.g-restore').onclick = () => restore(c.dataset.nome);
  });
  const toda = $('gGrid').querySelector('.g-lixeira-toda');
  if (toda) toda.onclick = e => { e.preventDefault(); trashGrupo = ''; renderTrash(); };
  $('gGrid').querySelectorAll('.trash-pasta').forEach(c => {
    const g = trashPastas.find(x => x.grupo === c.dataset.grupo);
    c.querySelector('.g-restore-pasta').onclick = () => restaurarPastaDaLixeira(g).catch(e => { toast(e.message, 'grave'); showTrash(); });
    const ver = c.querySelector('.g-ver-pasta');
    if (ver) ver.onclick = () => { trashGrupo = g.grupo; renderTrash(); };
  });
}

// D2 das pastas aninhadas: a pasta volta inteira (quadros, pastas vazias, cor e ícone) ao mesmo caminho; se esse caminho
// voltou a existir nesse meio-tempo, junta com confirmação, como no D4
async function restaurarPastaDaLixeira(g) {
  const existeAqui = [...extraFolders].some(e => dentroDe(e, g.caminho));
  let r = await restaurarPasta(g.grupo, false, existeAqui);
  if (r.existe) {
    if (!await confirmBox('Juntar as pastas?', `Já existe a pasta "${mostrarCaminho(g.caminho)}" na galeria. O que volta da lixeira vai para ela.`, 'Juntar')) return;
    r = await restaurarPasta(g.grupo, true, existeAqui);
  }
  for (const v of r.vazias || []) { const c = cleanCaminho(v); if (c) extraFolders.add(c); }
  if (!(r.quadros || []).length) extraFolders.add(g.caminho);   // pasta só com pastas vazias (ou vazia): volta mesmo assim
  saveExtraFolders();
  const c = pastasCfg();
  for (const [k, a] of Object.entries(r.aparencia || {})) if (!c[k] && a && typeof a === 'object') c[k] = a;
  gravarJson('lousa.pastas', c);
  trashGrupo = '';
  toast(r.falharam ? `${r.falharam} quadro(s) não voltaram agora; continuam na lixeira.` : `Pasta "${nomeDaPasta(g.caminho)}" restaurada (${(r.quadros || []).length} quadro${(r.quadros || []).length === 1 ? '' : 's'}).`, r.falharam ? 'grave' : 'comum');
  showTrash();
}

// Importa imagens (um quadro por imagem, ex.: quadros exportados de outra lousa) ou arquivos .lousa
async function importFiles(files) {
  let n = 0;
  // F4 (26/11/2026): várias imagens de uma vez podem ir num quadro só, uma por página
  const imagens = files.filter(f => isImagem(f) && !/\.(lousa|json)$/i.test(f.name));
  if (imagens.length > 1) {
    const como = await choiceBox(`${imagens.length} imagens`, 'Como importar as imagens escolhidas?', [
      ['paginas', `Um quadro com as ${imagens.length} imagens, uma por página`], ['cada', 'Um quadro para cada imagem']]);
    if (!como) return;
    if (como === 'paginas') {
      try {
        const board = await boardFromImages(imagens, (m, a) => toast(m, 'andamento', a), imagens[0].name.replace(/\.[^.]+$/, ''));
        if (curFolder) board.folder = curFolder;
        const c = await boardThumb(board);
        await saveBoard(newId(), board, c.toDataURL('image/png'), true);
        n++;
      } catch (e) { toast(e.message, 'grave'); }
      files = files.filter(f => !imagens.includes(f));
    }
  }
  for (const f of files) {
    try {
      let board;
      if (/\.(lousa|json)$/i.test(f.name)) {
        board = JSON.parse(await f.text());
        if (!board || !Array.isArray(board.items)) throw new Error('Arquivo .lousa inválido: ' + f.name);
        board.title = String(board.title || f.name.replace(/\.[^.]+$/, '')).slice(0, 200);
        // só imagens embutidas ou do próprio programa: nada de endereços externos (privacidade)
        const okSrc = s => typeof s === 'string' && (/^data:image\/(png|jpeg|gif|webp|svg\+xml)[;,]/.test(s) || /^\/assets\/[0-9a-f]{40}\.(png|jpg)$/.test(s));
        board.items = board.items.filter(i => itemValido(i) && (i.type !== 'image' || okSrc(i.src)) && (i.src === undefined || okSrc(i.src)))
          .map(i => ({ ...i, id: i.id || newId() }));
        // páginas: números finitos e quantidade limitada, para um arquivo malformado não travar o programa
        const L = board.layout, fin = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
        if (L != null && (typeof L !== 'object' || (L.mode === 'pages' &&
            !(fin(L.w, 1, 1e5) && fin(L.h, 1, 1e5) && fin(L.gap ?? 0, 0, 1e4) && fin(L.count, 1, 500))))) {
          throw new Error('Arquivo .lousa inválido (páginas): ' + f.name);
        }
        if (L?.mode === 'pages') L.count = Math.round(L.count);
        if (!board.background || typeof board.background !== 'object') board.background = emptyBoard().background;
        // miniaturas dos marcadores: vêm embutidas e vão para a pasta de imagens deste PC (Ordem 21)
        if (Array.isArray(board.marcadores)) board.marcadores = await MK.subirMinis(board.marcadores.slice(0, 500), uploadAsset);
      } else if (isPptx(f) || isPdf(f)) {
        board = await boardFromSlides(f, (m, a) => toast(m, 'andamento', a));
      } else {
        const im = await readImageFile(f, 3200);
        board = emptyBoard(f.name.replace(/\.[^.]+$/, ''));
        let src = im.src;
        try { src = await uploadAsset(im.src); } catch (e) { console.warn('Imagem guardada dentro do quadro (o envio para a pasta de imagens falhou):', e); }
        board.items = [{ id: newId(), type: 'image', x: 0, y: 0, w: im.w, h: im.h, src }];
        board.view = null;
      }
      board.title = board.title || f.name.replace(/\.[^.]+$/, '');
      delete board._rev; // um arquivo importado começa uma revisão própria
      if (curFolder) board.folder = curFolder; else delete board.folder;   // entra na pasta aberta
      const c = await boardThumb(board);
      await saveBoard(newId(), board, c.toDataURL('image/png'), true);
      n++;
    } catch (e) { toast(e.message, 'grave'); }
  }
  if (n) toast(`${n} quadro(s) importado(s)`);
  refresh();
}

let routeSeq = 0;
// ================= marcadores (P65): aba ao lado de Quadros, com os de todos os quadros =================
let marcadores = { grupos: [], marcadores: [] };
function abas(qual) {
  $('gAbaQuadros').classList.toggle('on', qual === 'quadros');
  $('gAbaMarcadores').classList.toggle('on', qual === 'marcadores');
}
async function contarMarcadores() {
  try { marcadores = await listarMarcadores(); } catch { marcadores = { grupos: [], marcadores: [] }; }
  $('gMkN').textContent = marcadores.marcadores.length ? String(marcadores.marcadores.length) : '';
}
async function showMarcadores() {
  hidePop();
  view = 'marcadores';
  abas('marcadores');
  $('gSearch').placeholder = 'Pesquisar marcadores, quadros ou grupos';
  $('gSort').hidden = true;
  $('board').hidden = true;
  $('gallery').hidden = false;
  document.title = 'Marcadores — Giz Livre';
  await contarMarcadores();
  renderMarcadores();
}
const gruposEmOrdem = () => [...marcadores.grupos].sort((a, b) => (a.ordem ?? 1e9) - (b.ordem ?? 1e9));
async function aplicarMarcadores(pedido, desfazer = null) {
  try {
    marcadores = await mudarMarcadores(pedido);
    $('gMkN').textContent = marcadores.marcadores.length ? String(marcadores.marcadores.length) : '';
    renderMarcadores();
    if (desfazer) toast(desfazer.msg, 'botao', { label: 'Desfazer', fn: () => aplicarMarcadores(desfazer.pedido) });
  } catch (e) { toast(e.message); }
}
function renderMarcadores() {
  if (view !== 'marcadores') return;
  const q = plain($('gSearch').value.trim());
  const acha = m => !q || [m.nome, m.titulo, m.grupoNome, m.pasta].some(t => plain(t).includes(q));
  const todos = marcadores.marcadores.filter(acha);
  const secoes = [...gruposEmOrdem().map(g => ({ g, ms: MK.doGrupo(todos, g.id, marcadores.grupos) })),
    { g: null, ms: MK.doGrupo(todos, null, marcadores.grupos) }].filter(s => s.ms.length || (s.g && !q));
  const data = t => t ? new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) : '';
  const cartao = m => `<div class="mk-card" draggable="true" data-mk="${esc(m.id)}" data-q="${esc(m.quadro)}" style="--c:${esc(m.cor || '#8a8886')}" tabindex="0"
      title="Abrir ${esc(m.titulo)} neste ponto">
    ${m.mini ? `<img class="mk-mini" src="${esc(m.mini)}" alt="" loading="lazy" draggable="false">` : `<div class="mk-mini mk-sem">${ICON.fita}</div>`}
    <div class="mk-inf"><div class="mk-nm">${esc(m.nome)}</div><div class="mk-de">${esc(m.titulo)}${m.pagina ? ` · pág. ${m.pagina}` : ''} · ${data(m.criado)}</div></div>
    <div class="mk-bar"><span class="mk-alca" title="Arraste para mudar a ordem ou o grupo (com o dedo ou a caneta, arraste por aqui)">⠿</span><button class="ib" data-a="nome" title="Renomear">${ICON.edit}</button><button class="ib" data-a="grupo" title="Mudar de grupo">${ICON.folder}</button>
      <button class="ib" data-a="apagar" title="Apagar o marcador (o quadro fica)">${ICON.trash}</button></div></div>`;
  const grid = $('gGrid');
  grid.innerHTML = `<div class="mk-topo"><span class="mk-dica">Toque num marcador para abrir o quadro naquele ponto. Arraste para mudar a ordem ou o grupo.</span>
      <button class="btn" id="mkNovoGrupo">${ICON.plus} Grupo</button></div>`
    + (secoes.length ? secoes.map(({ g, ms }) => `<section class="mk-grupo" data-g="${esc(g?.id || '')}">
      <div class="mk-ghead"><i style="background:${esc(g?.cor || '#8a8886')}"></i>${esc(g?.nome || 'Sem grupo')} <small>${ms.length} marcador${ms.length === 1 ? '' : 'es'}</small>
        ${g ? `<span class="mk-gac"><button class="ib" data-ga="nome" title="Renomear o grupo">${ICON.edit}</button><button class="ib" data-ga="cor" title="Cor do grupo"><span class="mk-bola" style="background:${esc(g.cor)}"></span></button></span>` : ''}</div>
      <div class="mk-linha">${ms.map(cartao).join('') || '<div class="mk-vazio">Arraste um marcador para cá</div>'}</div></section>`).join('')
      : `<div class="mk-nada">${q ? 'Nenhum marcador com esse nome.' : `Ainda não há marcadores. Dentro de um quadro, toque em ${ICON.fita} <b>Marcar</b> (ou Ctrl+M) para guardar o ponto de agora.`}</div>`);
  const achaMk = el => marcadores.marcadores.find(m => m.id === el.dataset.mk && m.quadro === el.dataset.q);
  const grupoDe = id => marcadores.grupos.find(g => g.id === id);
  grid.querySelector('#mkNovoGrupo').onclick = async () => {
    const nome = (await askText('Nome do grupo novo'))?.trim();
    if (!nome) return;
    aplicarMarcadores({ gruposMudar: [{ id: 'g' + newId(), nome: nome.slice(0, 60), cor: MK.CORES_GRUPO[marcadores.grupos.length % MK.CORES_GRUPO.length], ordem: marcadores.grupos.length + 1 }] });   // só o novo (D6)
  };
  grid.querySelectorAll('.mk-grupo').forEach(sec => {
    const g = grupoDe(sec.dataset.g);
    sec.querySelector('[data-ga="nome"]')?.addEventListener('click', async () => {
      const nome = (await askText('Nome do grupo', g.nome))?.trim();
      if (!nome) return;
      aplicarMarcadores({ gruposMudar: [{ ...g, nome }],
        alterar: marcadores.marcadores.filter(m => m.grupo === g.id).map(m => ({ quadro: m.quadro, id: m.id, grupoNome: nome })) });
    });
    sec.querySelector('[data-ga="cor"]')?.addEventListener('click', e => showPop(e.currentTarget, `<div class="swatches">${MK.CORES_GRUPO.map(c => `<button class="sw${c === g.cor ? ' on' : ''}" data-c="${c}" style="background:${c}"></button>`).join('')}</div>`, p => {
      p.querySelectorAll('[data-c]').forEach(b => b.onclick = () => { hidePop(); const cor = b.dataset.c;
        aplicarMarcadores({ gruposMudar: [{ ...g, cor }],
          alterar: marcadores.marcadores.filter(m => m.grupo === g.id).map(m => ({ quadro: m.quadro, id: m.id, cor })) }); });
    }));
    // arrastar: soltar sobre um cartão põe antes dele; no espaço do grupo, no fim
    sec.addEventListener('dragover', e => { e.preventDefault(); sec.classList.add('alvo'); });
    sec.addEventListener('dragleave', e => { if (!sec.contains(e.relatedTarget)) sec.classList.remove('alvo'); });
    sec.addEventListener('drop', e => {
      e.preventDefault(); sec.classList.remove('alvo');
      const [q2, id] = (e.dataTransfer.getData('text/x-marcador') || '').split('/');
      const arr = marcadores.marcadores.find(m => m.id === id && m.quadro === q2);
      if (!arr) return;
      const alvoEl = e.target.closest('.mk-card'), alvo = alvoEl && alvoEl.dataset.mk !== id ? achaMk(alvoEl) : null;
      aplicarMarcadores({ alterar: MK.soltar(marcadores.marcadores, arr, sec.dataset.g || null, alvo, marcadores.grupos) });
    });
  });
  grid.querySelectorAll('.mk-card').forEach(c => {
    const m = achaMk(c);
    c.addEventListener('dragstart', e => { e.dataTransfer.setData('text/x-marcador', `${m.quadro}/${m.id}`); e.dataTransfer.effectAllowed = 'move'; c.classList.add('arrasto'); });
    c.addEventListener('dragend', () => c.classList.remove('arrasto'));
    // caneta e dedo: o arrastar do HTML só funciona com o mouse (1.17.3, retorno da aula de 04/11/2026). Depois de 10 px,
    // o cartão segue a ponta; solto sobre um grupo, vai para ele, antes do cartão embaixo da ponta
    c.addEventListener('pointerdown', e => {
      // com o dedo ou a caneta, pela alça (D7): fora dela o toque rola a galeria, e o navegador cancelava o arraste
      if (e.pointerType === 'mouse' || e.target.closest('[data-a]') || !e.target.closest('.mk-alca')) return;
      const x0 = e.clientX, y0 = e.clientY, r = c.getBoundingClientRect();
      let fantasma = null;
      const move = ev => {
        if (!fantasma && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 10) return;
        if (!fantasma) {
          try { c.setPointerCapture(ev.pointerId); } catch {}
          fantasma = c.cloneNode(true); fantasma.classList.add('mk-fantasma');
          fantasma.style.cssText += `;position:fixed;width:${r.width}px;z-index:2147483000;pointer-events:none;opacity:.9`;
          document.body.appendChild(fantasma); c.classList.add('arrasto');
        }
        ev.preventDefault();
        fantasma.style.left = (ev.clientX - r.width / 2) + 'px'; fantasma.style.top = (ev.clientY - 20) + 'px';
        grid.querySelectorAll('.mk-grupo.alvo').forEach(s => s.classList.remove('alvo'));
        document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.mk-grupo')?.classList.add('alvo');
      };
      const fim = ev => {
        removeEventListener('pointermove', move); removeEventListener('pointerup', fim); removeEventListener('pointercancel', fim);
        if (!fantasma) return;
        fantasma.remove(); c.classList.remove('arrasto');
        grid.querySelectorAll('.mk-grupo.alvo').forEach(s => s.classList.remove('alvo'));
        c.dataset.semClique = '1'; setTimeout(() => delete c.dataset.semClique, 0);
        if (ev.type !== 'pointerup') return;
        const sob = document.elementFromPoint(ev.clientX, ev.clientY), sec = sob?.closest('.mk-grupo');
        if (!sec) return;
        const alvoEl = sob.closest('.mk-card'), alvo = alvoEl && alvoEl !== c ? achaMk(alvoEl) : null;
        aplicarMarcadores({ alterar: MK.soltar(marcadores.marcadores, m, sec.dataset.g || null, alvo, marcadores.grupos) });
      };
      addEventListener('pointermove', move, { passive: false }); addEventListener('pointerup', fim); addEventListener('pointercancel', fim);
    });
    const abrir = () => { location.hash = `#/b/${m.quadro}?m=${encodeURIComponent(m.id)}`; };
    c.onclick = e => { if (!e.target.closest('[data-a]') && !c.dataset.semClique) abrir(); };
    c.onkeydown = e => { if (e.key === 'Enter' && e.target === c) abrir(); };
    c.querySelector('[data-a="nome"]').onclick = async () => {
      const nome = (await askText('Nome do marcador', m.nome))?.trim();
      if (nome) aplicarMarcadores({ alterar: [{ quadro: m.quadro, id: m.id, nome }] });
    };
    c.querySelector('[data-a="grupo"]').onclick = e => showPop(e.currentTarget, `<div class="menu">${gruposEmOrdem().map(g => `<button data-g="${esc(g.id)}"><i class="mk-bola" style="background:${esc(g.cor)}"></i> ${esc(g.nome)}</button>`).join('')}
      <button data-g="">Sem grupo</button></div>`, p => {
      p.querySelectorAll('[data-g]').forEach(b => b.onclick = () => { hidePop(); const g = grupoDe(b.dataset.g);
        aplicarMarcadores({ alterar: [{ quadro: m.quadro, id: m.id, ...(g ? { grupo: g.id, grupoNome: g.nome, cor: g.cor } : { grupo: '', grupoNome: '', cor: '' }) }] }); });
    });
    c.querySelector('[data-a="apagar"]').onclick = () => {
      const { quadro, titulo, pasta, ...original } = m;
      aplicarMarcadores({ apagar: [{ quadro, id: m.id }] }, { msg: `Marcador apagado: ${m.nome}`, pedido: { novos: [{ quadro, marcador: original }] } });
    };
  });
}

// janela das notas do professor (P64 i): aberta pela apresentação, na tela do professor. Recebe a página atual da
// janela do quadro por BroadcastChannel; os botões e as setas passam os slides de lá
let canalNotas = null;
function mostrarNotas(quadro) {
  $('gallery').hidden = true; $('board').hidden = true;
  document.title = 'Notas do professor — Giz Livre';
  canalNotas?.close();
  canalNotas = new BroadcastChannel(NT.CANAL);
  canalNotas.onmessage = e => {
    const d = e.data || {};
    if (d.quadro !== quadro || d.pedir || d.ir) return;
    if (d.fim) { window.close(); return; }   // saiu da apresentação; se não fechar, fica o aviso de que terminou
    $('njPagina').textContent = `Página ${d.pagina} de ${d.total}`;
    $('njTitulo').textContent = (d.titulo || '') + (d.apresentando ? '' : ' · a apresentação terminou');
    $('njTexto').textContent = d.texto || 'Sem nota nesta página.';
    $('njProx').textContent = d.proxima == null ? 'É a última página.' : (d.proxima || 'Sem nota.');
  };
  const ir = passo => canalNotas.postMessage({ quadro, ir: passo });
  $('njAnterior').onclick = () => ir(-1);
  $('njProxima').onclick = () => ir(1);
  onkeydown = e => {
    if ($('notasJanela').hidden) return;
    if (['ArrowRight', 'ArrowDown', 'PageDown', ' '].includes(e.key)) { e.preventDefault(); ir(1); }
    else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(e.key)) { e.preventDefault(); ir(-1); }
  };
  canalNotas.postMessage({ quadro, pedir: true });
}

async function route() {
  const seq = ++routeSeq;
  document.documentElement.classList.remove('abrindo-galeria');   // P-ABERTURA C: daqui em diante a rota manda
  const m = location.hash.match(/^#\/b\/([A-Za-z0-9_-]+)/);
  const marcador = location.hash.match(/^#\/b\/[A-Za-z0-9_-]+\?m=([A-Za-z0-9_-]+)/)?.[1];   // aberto pela aba Marcadores
  const ok = await closeBoard();
  if (seq !== routeSeq) return;   // outra navegação começou enquanto fechava
  if (!ok) toast('Atenção: as últimas mudanças ainda não foram salvas. Vou continuar tentando.', 'grave');
  if (!m) ping();   // o quadro foi fechado: o servidor já pode deixar um agente gravar nele
  $('gSearch').placeholder = 'Pesquisar quadros';   // a aba Marcadores troca o texto
  abas(location.hash === '#/marcadores' ? 'marcadores' : 'quadros');
  const notas = !m && location.hash.match(/^#\/notas\/([A-Za-z0-9_-]+)/);
  $('notasJanela').hidden = !notas;
  if (notas) return mostrarNotas(notas[1]);
  if (!m && location.hash === '#/lixeira') return showTrash();
  if (!m && location.hash === '#/marcadores') return showMarcadores();
  if (!m && location.hash.startsWith('#/formas')) return showShapes(location.hash.split('/')[2] || '');
  if (!m) {
    const mp = location.hash.match(/^#\/p\/(.+)$/);
    let folder = '';
    if (mp) { try { folder = cleanCaminho(decodeURIComponent(mp[1])); } catch { folder = ''; } }
    return showGallery(folder);
  }
  try {
    const data = await loadBoard(m[1]);
    if (seq !== routeSeq) return;
    $('gallery').hidden = true;
    $('board').hidden = false;
    document.title = (data.title || 'Sem título') + ' — Giz Livre';
    openBoard(m[1], data, () => { location.hash = marcador ? '#/marcadores' : folderHash(cleanCaminho(data.folder)); });
    // depois do primeiro quadro de animação ou, com a página escondida (que não recebe quadros), por um relógio: só
    // pelo quadro de animação, o marcador não abria até a página voltar a aparecer (T3)
    if (marcador) {
      let foi = false;
      const ir = () => { if (!foi) { foi = true; irParaMarcador(marcador); } };
      requestAnimationFrame(ir); setTimeout(ir, 100);
    }
    if (formaAoAbrir?.quadro === m[1]) inserirForma(formaAoAbrir.forma);
    formaAoAbrir = null;
    ping();
  } catch (e) {
    toast(e.message);
    location.hash = '#/';
  }
}

fillIcons();
initEditor();
$('gSearch').addEventListener('input', () => view === 'trash' ? renderTrash() : view === 'formas' ? renderShapes() : view === 'marcadores' ? renderMarcadores() : renderGrid());
$('gAbaQuadros').onclick = () => { if (location.hash === '#/' || location.hash === '') showGallery(''); else location.hash = '#/'; };
$('gAbaMarcadores').onclick = () => { $('gSearch').value = ''; location.hash = '#/marcadores'; };
$('gShapes').onclick = () => { $('gSearch').value = ''; location.hash = '#/formas'; };
$('gExibir').onclick = () => exibirPop($('gExibir'));
$('gSort').addEventListener('change', () => view === 'trash' ? renderTrash() : view === 'formas' ? renderShapes() : renderGrid());
$('gImport').onclick = () => $('gImportFile').click();
$('gNewFolder').onclick = newFolder;
$('gTrash').onclick = () => { $('gSearch').value = ''; if (location.hash === '#/lixeira') showTrash(); else location.hash = '#/lixeira'; };
$('gAbout').onclick = () => aboutBox(VERSION);
$('gAgentes').onclick = () => painelAgentes(wfetch, toast);
$('gLevar').onclick = levarQuadros;

// Levar os quadros para outro computador: um .zip com tudo (o servidor monta e, na volta, junta sem apagar nem
// sobrescrever nada).
async function levarQuadros() {
  const info = serverInfo() || {};
  await dialog(`<h3>Levar quadros para outro computador</h3>
    ${info.onedrive ? '<p class="lv-aviso">Seus quadros estão dentro do OneDrive. Evite abrir o mesmo quadro em dois computadores ao mesmo tempo.</p>' : ''}
    <div class="choices">
      <button class="btn" data-a="guardar"><b>Guardar todos num arquivo</b><small>Junta todos os quadros num arquivo .zip. Salve no pen drive e leve para o outro computador.</small></button>
      <button class="btn" data-a="trazer"><b>Trazer quadros de um arquivo</b><small>Escolha o .zip feito no outro computador. Nada que já está aqui é apagado ou substituído.</small></button>
      <button class="btn" data-a="pasta"><b>Abrir a pasta dos quadros</b><small>Para quem prefere copiar e colar.</small></button>
    </div>
    <p class="lv-saida" role="status"></p>
    <div class="acts"><button class="btn primary" data-a="fechar">Fechar</button></div>`, (d, close) => {
    const saida = d.querySelector('.lv-saida'), botoes = [...d.querySelectorAll('.choices .btn')];
    const ocupado = (sim, msg = '') => { botoes.forEach(b => { b.disabled = sim; }); saida.className = 'lv-saida'; saida.textContent = msg; };
    const mostra = (html, erro = false) => { ocupado(false); saida.className = 'lv-saida' + (erro ? ' lv-erro' : ''); saida.innerHTML = html; };
    const rodar = fn => async () => { try { await fn(); } catch (e) { mostra(esc(e.message || 'Algo deu errado.'), true); } };
    // o que não foi ou não veio inteiro: quadro danificado, imagem faltando (auditoria de 29/10/2026), com o nome
    const listaFalhas = l => l.slice(0, 6).map(f => `${esc(f.titulo || f.id)}: ${esc(f.motivo)}`).join('; ')
      + (l.length > 6 ? `; e mais ${l.length - 6}` : '');
    d.querySelector('[data-a="fechar"]').onclick = () => close(true);
    d.querySelector('[data-a="guardar"]').onclick = rodar(async () => {
      const nome = `Giz Livre - quadros - ${new Date().toLocaleDateString('sv')}.zip`;
      let alvo = null;
      if (window.showSaveFilePicker) {
        try {
          alvo = await window.showSaveFilePicker({ suggestedName: nome, types: [{ description: 'Pacote de quadros do Giz Livre', accept: { 'application/zip': ['.zip'] } }] });
        } catch (e) { if (e.name === 'AbortError') return; alvo = null; }
      }
      ocupado(true, 'Preparando o arquivo… com muitos quadros pode levar um minuto.');
      const r = await wfetch('/api/pacote');
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).erro || 'Não consegui montar o arquivo.');
      const resumo = JSON.parse(r.headers.get('X-Pacote-Resumo') || '{}');
      if (alvo) await r.body.pipeTo(await alvo.createWritable());   // grava direto no arquivo, sem passar pela memória
      else download(await r.blob(), nome);
      const falhas = resumo.falhas?.length ? `<br><b>Atenção:</b> ${listaFalhas(resumo.falhas)} (se a pasta estiver no OneDrive, confira a internet).` : '';
      mostra(`<b>Pronto:</b> ${resumo.quadros} quadro(s) e ${resumo.imagens} imagem(ns) guardados em <b>${esc(alvo ? alvo.name : nome)}</b>${alvo ? '' : ' (pasta Downloads)'}.${falhas}`);
    });
    d.querySelector('[data-a="trazer"]').onclick = () => {
      const inp = $('gPacoteFile');
      inp.value = '';
      inp.onchange = rodar(async () => {
        const f = inp.files[0];
        if (!f) return;
        ocupado(true, 'Trazendo os quadros…');
        const r = await wfetch('/api/pacote', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: f });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.erro || 'Não consegui trazer os quadros.');
        const partes = [j.trazidos ? `<b>${j.trazidos}</b> quadro(s) trazido(s)` : 'Nenhum quadro novo'];
        if (j.iguais) partes.push(`${j.iguais} já estavam aqui iguais`);
        if (j.copias) partes.push(`${j.copias} vieram como cópia porque tinham mudado`);
        mostra(partes.join(', ') + '.' + (j.falhas?.length ? `<br><b>Atenção:</b> ${listaFalhas(j.falhas)}.` : ''));
        refresh();
      });
      inp.click();
    };
    d.querySelector('[data-a="pasta"]').onclick = rodar(async () => {
      const r = await wfetch('/api/abrir-pasta', { method: 'POST' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.erro || 'Não consegui abrir a pasta.');
      mostra(`Pasta aberta: <b>${esc(j.pasta)}</b>`);
    });
  });
}
$('gVer').textContent = 'versão ' + VERSION;
$('gSlideFile').addEventListener('change', async e => { const f = e.target.files[0]; e.target.value = ''; if (f) await createFromSlides(f); });
$('gTablet').onclick = () => openTabletSettings(tabletCfg(), saveTabletCfg);
$('gImportFile').addEventListener('change', async e => { const f = [...e.target.files]; e.target.value = ''; if (f.length) await importFiles(f); });
$('gallery').addEventListener('dragover', e => e.preventDefault());
$('gallery').addEventListener('drop', e => { e.preventDefault(); if (e.dataTransfer.files.length) importFiles([...e.dataTransfer.files]); });
// cópia dos ajustes (localStorage 'lousa.*') para o programa: um perfil novo de navegador recebe tudo de volta
// (ver js/prefs.js, que roda antes desta página)
function prefsLocais() {
  const p = {};
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k?.startsWith('lousa.')) p[k] = localStorage.getItem(k); } } catch {}
  return p;
}
// mantém o servidor vivo enquanto houver janela aberta; se ele tiver sido fechado, avisa em vez de "salvar" no vazio.
// Também conta qual quadro está aberto nesta janela: um agente de IA não grava em quadro aberto.
const JANELA = newId();
// F6, parte 6 (30/11/2026): a página espera comandos de um agente de IA pela fila do servidor: mudanças no quadro
// aberto (nível 4) e, desde a parte 5, gerar o PDF de um quadro (também na galeria). Sem agente, o servidor responde na
// hora "desligado" e a página só pergunta de novo 30 s depois
let ouvindoIA = false;
// parte 5 (decisão D5): o PDF de um quadro, desenhado aqui como o "Exportar PDF" de sempre; o servidor grava o arquivo
async function exportarPdfDaIA(cmd) {
  try {
    if (openBoardId() === cmd.quadro) await flush();   // o que está na tela e ainda não foi gravado entra também
    const b = await loadBoard(cmd.quadro);
    const itens = (b.items || []).filter(i => i.revelar == null && !NT.ehNota(i) && !(i.camada === 'rascunho' && b.rascunhoOculto));
    const pdf = await exportPdf({ ...b, items: itens });
    const r = await wfetch('/api/agente-vivo/arquivo?id=' + cmd.id, { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdf });
    return r.ok ? { ok: true } : { erro: 'não consegui entregar o PDF ao programa' };
  } catch (e) { return { erro: 'não consegui gerar o PDF: ' + (e?.message || e) }; }
}
async function ouvirAgenteIA() {
  if (ouvindoIA) return;
  ouvindoIA = true;
  const pausa = ms => new Promise(r => setTimeout(r, ms));
  try {
    while (!window.gizFechando) {
      let j;
      try {
        const r = await wfetch('/api/agente-vivo/fila', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ janela: JANELA }) });
        if (!r.ok) { await pausa(5000); continue; }
        j = await r.json();
      } catch { await pausa(5000); continue; }
      if (j.desligado) { await pausa(30000); continue; }
      if (!j.comando) continue;
      let resp;
      try {
        resp = j.comando.tipo === 'exportar_pdf' ? await exportarPdfDaIA(j.comando)
          : openBoardId() ? await aplicarMudancaDaIA(j.comando, j.perguntar === true) : { erro: 'o quadro não está mais aberto na tela' };
      } catch (e) { resp = { erro: 'erro na janela: ' + (e?.message || e) }; }
      try {
        await wfetch('/api/agente-vivo/resposta', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ janela: JANELA, id: j.comando.id, ok: !!resp.ok, revisao: resp.revisao, erro: resp.erro }) });
      } catch {}
    }
  } finally { ouvindoIA = false; }
}
// P67 (09/11/2026): com o Windows sem portas livres, UM aviso falhou com o programa vivo e a página dizia "o programa
// foi fechado" até o professor fechar a janela. Agora a falha é conferida de novo (3 vezes, 2 s entre elas) antes do
// aviso, o aviso some quando o programa volta a responder, e o programa registra as falhas no giz-livre.log.
let semResposta = 0;
const PING_TENTATIVAS = 3, PING_INTERVALO_MS = 2000;
async function pingUmaVez() {
  const r = await wfetch('/api/ping', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ janela: JANELA, quadro: openBoardId(), pendente: temPendente(), prefs: prefsLocais(), ...(semResposta ? { semResposta } : {}) }),
    signal: AbortSignal.timeout(10000) });
  if (!r.ok && r.status !== 409) throw 0;
}
let pingando = false;
async function ping() {
  if (!temSessao() || pingando) return;   // a página ainda está abrindo (ex.: a janela ficou visível antes do /api/info voltar)
  pingando = true;
  try {
    for (let t = 1; ; t++) {
      try {
        await pingUmaVez();
        semResposta = 0;
        const b = document.getElementById('banner');
        if (b && !b.hidden && b.dataset?.motivo === 'fechado') b.hidden = true;   // o programa voltou a responder
        return;
      } catch {
        semResposta++;
        if (t >= PING_TENTATIVAS) break;
        await new Promise(r => setTimeout(r, PING_INTERVALO_MS));
      }
    }
    sessionLost('O programa Giz Livre foi fechado. Abra o Giz Livre de novo pelo atalho: o que não foi salvo continua nesta página.', false, 'fechado');
  } finally { pingando = false; }
}
setInterval(ping, 30000);
setTimeout(ping, 3000);   // a cópia dos ajustes chega logo, sem esperar os 30 s
// ao fechar a janela, avisa o programa: sem outra janela aberta, ele se encerra uns segundos depois (keepalive: o
// pedido sai mesmo com a página fechando)
addEventListener('pagehide', () => {
  if (!temSessao()) return;
  try { fetch('/api/janela-fechou', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', ...tokenHeader() }, body: JSON.stringify({ janela: JANELA }) }).catch(() => {}); } catch {}
});
// janela própria (GizLivre.exe, P60): antes de fechar a janela, o programa chama isto e espera o quadro terminar de
// gravar; só então a janela some (no Edge, a pergunta "sair do site?" fazia esse papel)
window.gizAntesDeFechar = async () => { try { return await flush(); } catch { return false; } };
// a galeria aberta se atualiza sozinha quando outro programa (agente de IA, Giz na Tela) cria ou muda um quadro:
// confere a lista a cada 5 s e ao voltar para a janela, e só redesenha se algo mudou e não há menu nem diálogo aberto
const assinatura = l => l.map(b => `${b.id}:${b.updated}:${b.folder || ''}:${b.title}`).sort().join('|');
async function atualizarGaleria() {
  if (!temSessao() || document.hidden || $('gallery').hidden || view !== 'grid') return;
  if (popOpen() || document.querySelector('dialog[open]')) return;
  let novos;
  try { novos = await listBoards(); } catch { return; }
  if ($('gallery').hidden || view !== 'grid' || assinatura(novos) === assinatura(boards)) return;
  boards = novos;
  renderGrid();
}
setInterval(atualizarGaleria, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { ping(); atualizarGaleria(); } });
addEventListener('hashchange', route);
// D9 (19/11/2026): a janela própria recarrega a página sozinha quando o processo dela cai (STATUS_ACCESS_VIOLATION e
// afins) e marca o endereço com ?caiu=1; aqui o aviso discreto, e a marca sai do endereço
const PAGINA_CAIU = new URLSearchParams(location.search).has('caiu');
if (PAGINA_CAIU) try { history.replaceState(null, '', location.pathname + location.hash); } catch {}
initSession().then(() => { loadExtraFolders(); route(); ouvirAgenteIA(); if (serverInfo().aviso) toast(serverInfo().aviso, 'grave');
  else if (PAGINA_CAIU) toast('A página do Giz Livre caiu e foi reaberta sozinha. O que estava salvo continua no quadro.', 'botao', { label: 'Ok', fn() {} }); }, () => { route(); sessionLost('Não consegui falar com o programa Giz Livre. Abra-o pelo atalho.'); });
