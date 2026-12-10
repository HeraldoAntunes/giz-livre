// Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
// Utilidades de interface: ícones, aviso, diálogos e popover
import { ICON } from './icons.js';
import { wfetch } from './api.js';

export function fillIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach(el => {
    if (!el.firstChild) el.innerHTML = ICON[el.dataset.icon] || '';
  });
}

let toastTimer;
// A4 (P68 item 7): o aviso some quando o professor continua o trabalho (o próximo toque fora dele); o Ctrl+Z continua
// valendo. Os primeiros 600 ms não contam: o toque que mostrou o aviso não pode apagá-lo
let toastDesde = 0;
if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('pointerdown', e => {
  const t = document.getElementById('toast');
  if (!t || t.hidden || t.contains(e.target) || performance.now() - toastDesde < 600) return;
  t.hidden = true; clearTimeout(toastTimer);
}, true);
// D8 (18/11/2026, "as mensagens do giz livre demoram muito para sumir"): o tempo vem da categoria, nunca de um número
// solto na chamada (o teste confere). comum 3 s; botao 5 s (Desfazer, Abrir…; um aviso com botão vira botao sozinho);
// breve 1 s (o "curto" do ajuste de avisos de desfazer); grave e andamento ficam até um toque ou a próxima mensagem
// (grave: falha de gravação, operação que não aconteceu, aviso que pede ação; andamento: "Importando…", trocado no fim).
// O ajuste "Tempo dos avisos" (Curto, Normal, Longo) multiplica comum e botao por 0,6, 1 ou 2.
export const TEMPO_AVISO = { comum: 3000, botao: 5000, breve: 1000 };
export const FATOR_AVISOS = { curto: 0.6, normal: 1, longo: 2 };
const SEM_PRAZO = ['grave', 'andamento'];
export function ritmoAvisos() { try { const v = localStorage.getItem('lousa.avisos'); return v in FATOR_AVISOS ? v : 'normal'; } catch { return 'normal'; } }
export function mudarRitmoAvisos(v) { try { localStorage.setItem('lousa.avisos', v in FATOR_AVISOS ? v : 'normal'); } catch {} }
/** Quanto um aviso da categoria fica na tela (ms); 0 = até um toque ou a próxima mensagem. */
export function tempoAviso(tipo) {
  if (SEM_PRAZO.includes(tipo)) return 0;
  const base = TEMPO_AVISO[tipo] ?? TEMPO_AVISO.comum;
  return tipo === 'breve' ? base : Math.round(base * FATOR_AVISOS[ritmoAvisos()]);
}
export function toast(msg, tipo = 'comum', act = null) {
  if (typeof tipo !== 'string' || !(tipo in TEMPO_AVISO || SEM_PRAZO.includes(tipo))) tipo = 'comum';
  if (act && tipo === 'comum') tipo = 'botao';
  const t = document.getElementById('toast');
  toastDesde = typeof performance !== 'undefined' ? performance.now() : 0;
  if (t.dataset) t.dataset.tipo = tipo;
  t.textContent = msg;
  if (act) {
    const b = document.createElement('button');
    b.className = 'toast-btn'; b.textContent = act.label;
    b.onclick = () => { t.hidden = true; act.fn(); };
    t.appendChild(b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  const ms = tempoAviso(tipo);
  if (ms) toastTimer = setTimeout(() => (t.hidden = true), ms);
}

export function dialog(html, onOpen) {
  return new Promise(resolve => {
    const d = document.createElement('dialog');
    d.innerHTML = html;
    const tit = d.querySelector('h3, h4');
    if (tit) { tit.id ||= 'dlg-' + Math.random().toString(36).slice(2, 9); d.setAttribute('aria-labelledby', tit.id); }
    document.body.appendChild(d);
    const close = v => { d.close(); d.remove(); resolve(v); };
    d.addEventListener('cancel', e => { e.preventDefault(); close(null); });
    onOpen?.(d, close);
    d.showModal();
  });
}

export const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function askText(title, value = '') {
  return dialog(`<h3>${esc(title)}</h3><input type="text" value="${esc(value)}" aria-label="${esc(title)}">
    <div class="acts"><button class="btn" data-a="0">Cancelar</button><button class="btn primary" data-a="1">OK</button></div>`,
    (d, close) => {
      const inp = d.querySelector('input');
      setTimeout(() => { inp.focus(); inp.select(); });
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') close(inp.value.trim()); });
      d.querySelector('[data-a="0"]').onclick = () => close(null);
      d.querySelector('[data-a="1"]').onclick = () => close(inp.value.trim());
    });
}

export function confirmBox(title, msg, okLabel = 'OK', danger = false) {
  return dialog(`<h3>${esc(title)}</h3><div>${esc(msg)}</div>
    <div class="acts"><button class="btn" data-a="0">Cancelar</button>
    <button class="btn primary" data-a="1" ${danger ? 'style="background:#c50f1f;border-color:#c50f1f"' : ''}>${esc(okLabel)}</button></div>`,
    (d, close) => {
      d.querySelector('[data-a="0"]').onclick = () => close(false);
      d.querySelector('[data-a="1"]').onclick = () => close(true);
    });
}

// várias opções (botões empilhados); devolve o valor escolhido ou null (Cancelar/Esc)
export function choiceBox(title, msg, options) {
  return dialog(`<h3>${esc(title)}</h3><div>${esc(msg)}</div>
    <div class="choices">${options.map(([v, label, danger], i) => `<button class="btn${danger ? ' danger' : i === 0 ? ' primary' : ''}" data-v="${i}">${esc(label)}</button>`).join('')}</div>
    <div class="acts"><button class="btn" data-a="0">Cancelar</button></div>`,
    (d, close) => {
      d.querySelector('[data-a="0"]').onclick = () => close(null);
      d.querySelectorAll('[data-v]').forEach(b => b.onclick = () => close(options[+b.dataset.v][0]));
    });
}

// "Sobre": cartão organizado só com o que é útil
const RELEASES = 'https://github.com/HeraldoAntunes/giz-livre/releases/latest';
// antesDeAtualizar: grava o quadro aberto antes de o instalador fechar o programa
export function aboutBox(version, antesDeAtualizar = null, quadroAqui = null) {
  const lin = (rot, txt) => `<div class="sb-l"><dt>${rot}</dt><dd>${txt}</dd></div>`;
  const promessa = infoBox('Sobre o Giz Livre', `<div class="sobre">
    <div class="sb-cab"><img src="icon.svg" alt="" width="56" height="56"><div><b>Giz Livre <img class="sb-br" src="bandeira-brasil.svg" alt="Brasil" title="Feito no Brasil" width="20" height="14"></b><span>versão ${esc(version)}</span>
      <small>Lousa digital livre e offline, para dar aula com mesa digitalizadora.</small></div></div>
    <dl>
      ${lin('Autor', '© 2026 Heraldo Antunes')}
      ${lin('Licença', 'Software livre, licença MIT: uso, cópia, modificação e distribuição gratuitos, mantendo o aviso de licença.')}
      ${lin('Privacidade', 'Funciona sem internet e não tem conta, anúncio nem coleta de dados. Só se conecta quando você clica em Procurar versão nova: aí consulta a página do programa no GitHub. Se você clicar em Baixar e instalar, ele baixa o instalador de lá e confere se o arquivo é o original antes de abrir. Os quadros ficam só no seu computador.')}
      ${lin('Seus quadros', 'Na versão instalada, ficam em <i>Documentos\\Giz Livre\\quadros</i>; na portátil, na pasta <i>quadros</i> ao lado do programa. Para cópia de segurança ou para levar a outro computador, use <b>Levar quadros</b>, na galeria.')}
      ${lin('Código', 'github.com/HeraldoAntunes/giz-livre')}
      ${lin('Atualizações', `Esta é a versão ${esc(version)}. <button class="btn" data-atu>Procurar versão nova</button>
        <div class="sb-atu" aria-live="polite"></div><small class="sb-nota">Só consulta o GitHub quando você clica.</small>`)}
      ${lin('Registro', 'Programa de computador registrado no INPI sob o nº BR 51 2026 009384-8.')}
      ${lin('Como foi feito', 'Desenvolvido por Heraldo Antunes com apoio de assistentes de programação de inteligência artificial (Claude, da Anthropic, e Codex, da OpenAI), usados como ferramenta. A concepção, as decisões, a revisão e os testes são do autor, que responde pelo programa.')}
      ${lin('Componentes', 'pdf.js (Apache 2.0, com OpenJPEG, BSD), KaTeX (MIT) com as fontes KaTeX (SIL OFL 1.1) e ícones Fluent UI (MIT); contornos de mapas do Natural Earth (domínio público); o Python oficial embutido (PSF), com o OpenSSL (Apache 2.0) usado na atualização; a janela própria, feita com o Tauri (MIT ou Apache 2.0) sobre o WebView2 da Microsoft. Textos completos na pasta <i>licencas</i>. As fontes de texto usadas são as instaladas no computador.')}
      ${lin('Desinstalar', 'Configurações do Windows → Aplicativos → Giz Livre → Desinstalar. Os quadros são mantidos.')}
    </dl>
    <p class="sb-aviso">Fornecido "no estado em que se encontra", sem garantia de qualquer tipo. As marcas citadas pertencem aos seus donos; o Giz Livre é um projeto independente, sem vínculo com elas.</p>
  </div>`);
  const d = [...document.querySelectorAll('dialog[open]')].pop();
  if (d) ligarAtualizacao(d, antesDeAtualizar, quadroAqui);
  return promessa;
}

// "Procurar versão nova": o próprio programa responde (mais recente, mais nova que a publicada ou versão disponível)
// e, na versão instalada, baixa, confere e instala quando o professor pede
function ligarAtualizacao(d, antes, quadroAqui = null) {
  const bt = d.querySelector('[data-atu]'), saida = d.querySelector('.sb-atu');
  if (!bt || !saida) return;
  const pagina = url => `<a href="${esc(url || RELEASES)}" target="_blank" rel="noopener noreferrer">Abrir a página de downloads</a>`;
  const pede = async (rota, corpo) => {
    const r = await wfetch(rota, { method: 'POST', ...(corpo ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) } : {}) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.erro || 'Não deu para concluir agora.');
    return j;
  };
  // depois de mandar instalar: o Edge nem sempre deixa a página fechar a janela, então ela fica esperando a versão nova
  // responder; se não vier em 3 minutos, diz que não terminou e como seguir (antes ficava em "Instalando" para sempre)
  const acompanhar = async (versao, log) => {
    const fim = Date.now() + 180000;
    while (Date.now() < fim) {
      await new Promise(ok => setTimeout(ok, 4000));
      try {
        const i = await (await fetch('/api/info', { cache: 'no-store' })).json();
        if (i.versao === versao) {
          saida.innerHTML = `<b class="sb-ok">✓ Versão ${esc(versao)} instalada.</b> O Giz Livre abriu numa janela nova; esta se fecha sozinha (se não fechar, pode fechar).`;
          return;
        }
      } catch { /* programa fechado durante a instalação: espera */ }
    }
    saida.innerHTML = `<span class="sb-erro">A instalação não terminou em 3 minutos.</span> Feche esta janela, baixe o instalador
      pela página e rode à mão; os quadros ficam como estão. ${pagina()}${log ? `<br><small>O registro da tentativa ficou em ${esc(log)}.</small>` : ''}`;
  };
  bt.onclick = async () => {
    bt.hidden = true;
    saida.innerHTML = '<span class="sb-espera">Procurando no GitHub…</span>';
    let j;
    try { j = await pede('/api/atualizacao/verificar'); } catch (e) {
      saida.innerHTML = `<span class="sb-erro">${esc(e.message)}</span> ${pagina()}`; bt.hidden = false; bt.textContent = 'Tentar de novo'; return;
    }
    if (!j.nova) {
      saida.innerHTML = j.mais_nova_aqui
        ? `<b class="sb-ok">Esta versão (${esc(j.atual)}) é mais nova que a publicada (${esc(j.ultima)}).</b>`
        : `<b class="sb-ok">✓ Você está na versão mais recente (${esc(j.atual)}).</b>`;
      return;
    }
    saida.innerHTML = `<b>Versão ${esc(j.ultima)} disponível</b> (você tem a ${esc(j.atual)}).
      ${j.notas ? `<div class="sb-notas">${notasHtml(j.notas)}</div>` : ''}
      <div class="sb-acoes">${j.pode_instalar ? '<button class="btn primary" data-inst>Baixar e instalar</button>' : ''} ${pagina(j.pagina)}</div>
      ${j.pode_instalar ? '' : '<small>Na versão portátil, baixe o zip novo e troque a pasta; os quadros ficam na pasta quadros.</small>'}`;
    const bi = saida.querySelector('[data-inst]');
    if (!bi) return;
    // F8: a barra do andamento (baixar com % e MB, conferir, preparar) e o Cancelar, que vale até o instalador
    // começar. A lousa só fecha quando a janela do instalador já está na tela (etapa "instalador").
    const mb = n => (n / 1048576).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    const TEXTOS = { procurando: 'Procurando a versão nova…', conferindo: 'Conferindo o arquivo baixado…',
      abrindo: 'Abrindo o instalador…' };
    bi.onclick = async () => {
      bi.disabled = true;
      saida.querySelector('.sb-andamento')?.remove();
      saida.querySelector('.sb-erro')?.remove();
      saida.querySelector('.sb-acoes').insertAdjacentHTML('afterend', `<div class="sb-andamento">
        <p class="sb-espera" data-texto>Salvando o quadro aberto…</p>
        <div class="sb-barra" role="progressbar" aria-label="Andamento da atualização" aria-valuemin="0" aria-valuemax="100"><span></span></div>
        <button class="btn" data-cancelar hidden>Cancelar</button></div>`);
      const caixa = saida.querySelector('.sb-andamento'), txt = caixa.querySelector('[data-texto]'),
        barra = caixa.querySelector('.sb-barra'), cheio = barra.firstElementChild, bc = caixa.querySelector('[data-cancelar]');
      const desistir = msg => { caixa.remove(); bi.disabled = false; if (msg) saida.insertAdjacentHTML('beforeend', msg); };
      bc.onclick = async () => { bc.disabled = true; txt.textContent = 'Cancelando…'; try { await pede('/api/atualizacao/cancelar'); } catch { /* segue */ } };
      try {
        if (antes && (await antes()) === false) throw new Error('Não consegui salvar o quadro aberto, então a atualização não começou. Veja o aviso de salvamento no quadro e tente de novo.');
        await pede('/api/atualizacao/instalar', { quadro: quadroAqui });
        bc.hidden = false;
        for (;;) {
          await new Promise(ok => setTimeout(ok, 250));
          let a;
          try { a = await (await wfetch('/api/atualizacao/progresso', { cache: 'no-store' })).json(); } catch { continue; }
          if (a.etapa === 'instalador') {
            saida.innerHTML = `<b class="sb-ok">Instalando a versão ${esc(a.versao)}.</b> O Giz Livre vai fechar e abrir de novo sozinho; os quadros ficam como estão.`;
            setTimeout(() => window.close(), a.janela ? 300 : 2500);
            acompanhar(a.versao, a.log);
            return;
          }
          if (a.etapa === 'cancelado') return desistir('<p class="sb-espera">Atualização cancelada. Nada foi mudado.</p>');
          if (a.etapa === 'erro') return desistir(`<p class="sb-erro">${esc(a.erro || 'Não deu para atualizar agora.')}</p>`);
          const conta = (a.etapa === 'baixando' || a.etapa === 'preparando') && a.total > 0;
          const pct = conta ? Math.min(100, Math.floor(100 * a.feito / a.total)) : null;
          if (!bc.disabled) {
            txt.textContent = a.etapa === 'baixando'
              ? (conta ? `Baixando a versão ${a.versao}… ${mb(a.feito)} de ${mb(a.total)} MB (${pct}%)` : `Baixando a versão ${a.versao}… ${mb(a.feito || 0)} MB`)
              : a.etapa === 'preparando' ? `Preparando a instalação…${conta ? ` ${pct}%` : ''}` : (TEXTOS[a.etapa] || 'Aguarde…');
          }
          // a barra cheia só onde há número de verdade; no resto, ela passa sem fim conhecido
          barra.classList.toggle('sem-fim', pct === null);
          if (pct !== null) { cheio.style.width = pct + '%'; barra.setAttribute('aria-valuenow', String(pct)); } else barra.removeAttribute('aria-valuenow');
          bc.hidden = a.etapa === 'abrindo';
        }
      } catch (e) {
        desistir(`<p class="sb-erro">${esc(e.message)}</p>`);
      }
    };
  };
}

// notas da versão (Markdown simples do CHANGELOG): "- " vira item, linha recuada continua o item, **x** vira negrito
export function notasHtml(txt) {
  const neg = t => esc(t).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '$1');
  const blocos = [];
  for (const l of String(txt).split('\n')) {
    const t = l.trim();
    if (!t) continue;
    if (/^[-*] /.test(t)) blocos.push({ item: true, txt: t.slice(2) });
    else if (/^\s/.test(l) && blocos.length && blocos.at(-1).item) blocos.at(-1).txt += ' ' + t;
    else if (blocos.length && !blocos.at(-1).item) blocos.at(-1).txt += ' ' + t;
    else blocos.push({ item: false, txt: t });
  }
  let h = '', lista = false;
  for (const b of blocos) {
    if (b.item && !lista) { h += '<ul>'; lista = true; }
    if (!b.item && lista) { h += '</ul>'; lista = false; }
    h += b.item ? `<li>${neg(b.txt)}</li>` : `<p>${neg(b.txt)}</p>`;
  }
  return h + (lista ? '</ul>' : '');
}

export function infoBox(title, html) {
  return dialog(`<h3>${esc(title)}</h3>${html}<div class="acts"><button class="btn primary">Fechar</button></div>`,
    (d, close) => { d.querySelector('.acts button').onclick = () => close(true); });
}

// popover único reaproveitado; ancorado a um elemento
const popEl = () => document.getElementById('pop');
let popOwner = null;
export function showPop(anchor, html, setup, where = 'below') {
  const p = popEl();
  if (!p.hidden && popOwner === anchor) { hidePop(); return null; }
  const r = anchor.getBoundingClientRect();   // antes de trocar o conteúdo: o botão que abriu pode estar dentro dele
  p.innerHTML = html;
  p.className = 'pop';
  p.hidden = false;
  popOwner = anchor;
  fillIcons(p);
  setup?.(p);
  const pr = p.getBoundingClientRect();
  let x, y;
  if (where === 'right') { x = r.right + 8; y = r.top + r.height / 2 - pr.height / 2; }
  else if (where === 'left') { x = r.left - pr.width - 8; y = r.top + r.height / 2 - pr.height / 2; }
  else if (where === 'above') { x = r.left + r.width / 2 - pr.width / 2; y = r.top - pr.height - 8; }
  else { x = r.left + r.width / 2 - pr.width / 2; y = r.bottom + 8; }
  x = Math.max(8, Math.min(innerWidth - pr.width - 8, x));
  y = Math.max(8, Math.min(innerHeight - pr.height - 8, y));
  p.style.left = x + 'px';
  p.style.top = y + 'px';
  return p;
}
// o foco que estava num campo do menu sai junto: num campo escondido, as teclas do quadro (Home, setas) paravam
export function hidePop() { const p = popEl(); if (p) { if (p.contains(document.activeElement)) document.activeElement.blur?.(); p.hidden = true; } popOwner = null; }
export const popOpen = () => !popEl().hidden;

document.addEventListener('pointerdown', e => {
  const p = popEl();
  if (!p || p.hidden) return;
  if (p.contains(e.target) || (popOwner && popOwner.contains(e.target))) return;
  hidePop();
}, true);
