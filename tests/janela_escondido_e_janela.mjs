// Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
// F6, parte 7 (30/11/2026), com janela: o conector de IA abre o Giz Livre escondido (só o servidor, sem janela) e depois
// o professor abre o Giz Livre pelo atalho. A janela tem de abrir normal, o servidor escondido sai e o da janela assume
// (o agente continua funcionando), e fechar a janela não deixa nada para trás. Só a cópia de teste do programa, com
// quadros, perfil do WebView2 e porta próprios; nada do Giz Livre instalado do professor é tocado.
//   node tests/janela_escondido_e_janela.mjs <pasta do programa montado (GizLivre.exe, python\, servidor\)>
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pastaTemporaria, apagarAoSair } from './temporario.mjs';

const PROG = process.argv[2] && resolve(process.argv[2]);
if (!PROG || !existsSync(join(PROG, 'GizLivre.exe'))) { console.log('uso: node tests/janela_escondido_e_janela.mjs <pasta com GizLivre.exe>'); process.exit(2); }
const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXE = join(PROG, 'GizLivre.exe'), PY = join(PROG, 'python', 'pythonw.exe'), SRV = join(PROG, 'servidor', 'server.py');
const tmp = pastaTemporaria('giz-escondido-'), DADOS = join(tmp, 'quadros'); mkdirSync(join(DADOS, '.agente'), { recursive: true });
const CAIXAS = join(tmp, 'caixas.txt'); process.env.GIZ_SEM_CAIXAS = CAIXAS;   // nenhuma caixa na tela do professor
const CON = join(DADOS, '.agente', 'conexao.json');
const PERFIL = apagarAoSair(join(tmpdir(), 'giz-escondido-perfil-teste'));   // perfil do WebView2 só deste teste
const PORTA = 8700 + Math.floor(Math.random() * 90), DEPURA = 9500 + Math.floor(Math.random() * 90);
const espera = ms => new Promise(r => setTimeout(r, ms));
let ok = 0, falhas = 0;
const conferir = (n, c, d = '') => { c ? ok++ : falhas++; console.log(`  ${c ? '✓' : '✗'} ${n}${!c && d ? ': ' + d : ''}`); return c; };
const ps = cmd => execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' }).trim();
const vivo = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function ate(f, ms, passo = 250) { const fim = Date.now() + ms; while (Date.now() < fim) { const v = await f(); if (v) return v; await espera(passo); } return null; }
const conexao = () => { try { return JSON.parse(readFileSync(CON, 'utf8')); } catch { return null; } };
const pai = pid => Number(ps(`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId`) || 0);
const janelasTauri = pid => Number(ps(`Add-Type -Namespace W2 -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h); public delegate bool Cb(System.IntPtr h, System.IntPtr p); [DllImport("user32.dll")] public static extern bool EnumWindows(Cb f, System.IntPtr p); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(System.IntPtr h, System.Text.StringBuilder s, int n);'; $n = 0; [W2.U]::EnumWindows({ param($h, $p) $x = 0; [void][W2.U]::GetWindowThreadProcessId($h, [ref]$x); $c = New-Object System.Text.StringBuilder 64; [void][W2.U]::GetClassName($h, $c, 64); if ($x -eq ${pid} -and $c.ToString() -eq 'Tauri Window' -and [W2.U]::IsWindowVisible($h)) { $script:n++ }; $true }, 0) | Out-Null; $n`) || 0);
// fecha como o professor fecha (o X): WM_CLOSE só nas "Tauri Window" (a janela interna do Tao, nunca)
const fecharJanelas = pid => ps(`Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l); public delegate bool Cb(System.IntPtr h, System.IntPtr p); [DllImport("user32.dll")] public static extern bool EnumWindows(Cb f, System.IntPtr p); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(System.IntPtr h, System.Text.StringBuilder s, int n);'; [W.U]::EnumWindows({ param($h, $p) $x = 0; [void][W.U]::GetWindowThreadProcessId($h, [ref]$x); $c = New-Object System.Text.StringBuilder 64; [void][W.U]::GetClassName($h, $c, 64); if ($x -eq ${pid} -and $c.ToString() -eq 'Tauri Window') { [void][W.U]::PostMessage($h, 0x10, 0, 0) }; $true }, 0) | Out-Null`);
async function avaliarEm(pag, expr) {
  const w = new WebSocket(pag.webSocketDebuggerUrl); await new Promise(r => w.onopen = r);
  const v = await new Promise(r => { w.onmessage = e => { const m = JSON.parse(e.data); if (m.id === 1) r(m.result?.result?.value); };
    w.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } })); });
  w.close(); return v;
}
const paginas = async () => { try { return (await (await fetch(`http://127.0.0.1:${DEPURA}/json/list`)).json()).filter(x => x.type === 'page'); } catch { return []; } };

// o conector de IA (o mesmo mcp/giz_livre_mcp.py, como módulo), apontado para o Python e o server.py desta cópia
const CONECTOR = join(tmp, 'conector.py');
writeFileSync(CONECTOR, [
  'import importlib.util, json, sys',
  `spec = importlib.util.spec_from_file_location("conector", ${JSON.stringify(join(RAIZ, 'mcp', 'giz_livre_mcp.py'))})`,
  'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
  `cli = m.Cliente(${JSON.stringify(DADOS)}, ${PORTA})`,
  'try:',
  '    print(json.dumps(cli.pedir(sys.argv[1], sys.argv[2], json.loads(sys.argv[3]) if len(sys.argv) > 3 else None)))',
  'except m.Falha as e:',
  '    print(json.dumps({"erro": str(e)}))',
].join('\n'));
const agente = (metodo, rota, corpo) => JSON.parse(execFileSync('python', [CONECTOR, metodo, rota, ...(corpo ? [JSON.stringify(corpo)] : [])], {
  encoding: 'utf8', env: { ...process.env, GIZ_PYTHON: PY, GIZ_SERVIDOR: SRV } }).trim());

let prog, escondido;
try {
  console.log(`Giz escondido e depois a janela: ${EXE}`);
  // o professor permitiu agentes de IA no nível 4 (o mesmo que o painel grava)
  writeFileSync(join(DADOS, '.agente', 'token'), 'cd'.repeat(32));
  writeFileSync(join(DADOS, '.agente', 'ligado'), '4');

  // 1) o conector abre o Giz escondido
  const est = agente('GET', 'estado');
  conferir('o conector abre o Giz Livre escondido e o agente é atendido', est.nivel === 4, JSON.stringify(est));
  escondido = conexao()?.pid;
  conferir('o servidor escondido está no ar, sem nenhuma janela', !!escondido && vivo(escondido) && janelasTauri(escondido) === 0 && !ps(`Get-Process GizLivre -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${EXE.replace(/'/g, "''")}' } | ForEach-Object Id; exit 0`), String(escondido));
  const q = agente('POST', 'quadros', { titulo: 'Quadro da IA antes da janela' });
  conferir('a IA cria um quadro com o Giz escondido', !!q.quadro, JSON.stringify(q));

  // 2) o professor abre o Giz Livre pelo atalho (a cópia de teste)
  prog = spawn(EXE, ['--dados', DADOS, '--porta', String(PORTA)], { stdio: 'ignore', detached: true,
    env: { ...process.env, GIZ_JANELA_DADOS: PERFIL, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEPURA}` } });
  // a galeria abre em http://127.0.0.1:<porta>/ (sem nada depois da barra); confere pela galeria visível na página
  const pag = await ate(async () => (await paginas()).find(p => p.url.startsWith(`http://127.0.0.1:${PORTA}`)), 60000);
  const galeria = pag && await ate(async () => avaliarEm(pag, `!!document.getElementById('gallery') && !document.getElementById('gallery').hidden && !!document.querySelector('#gGrid .card')`).catch(() => false), 30000);
  conferir('a janela abre e mostra a galeria', !!galeria, pag?.url);
  conferir('a janela aparece na tela', await ate(async () => janelasTauri(prog.pid) > 0, 20000));
  const novo = await ate(async () => { const c = conexao(); return c && c.pid !== escondido && pai(c.pid) === prog.pid ? c : null; }, 30000);
  conferir('o servidor da janela assume (filho do GizLivre.exe)', !!novo, JSON.stringify(conexao()));
  conferir('o servidor escondido saiu sozinho', await ate(async () => !vivo(escondido), 20000), String(escondido));
  const lista = agente('GET', 'quadros');
  conferir('o agente continua funcionando, agora pela janela, e o quadro dele está lá', (lista.quadros || []).some(x => x.quadro === q.quadro), JSON.stringify(lista).slice(0, 300));
  if (existsSync(CAIXAS)) conferir('nenhuma caixa de mensagem', !readFileSync(CAIXAS, 'utf8').trim(), readFileSync(CAIXAS, 'utf8'));

  // 3) o professor fecha a janela: nada sobra
  const srvJanela = novo?.pid;
  fecharJanelas(prog.pid);
  conferir('fechar a janela fecha o programa e o servidor dela', await ate(async () => !vivo(prog.pid) && (!srvJanela || !vivo(srvJanela)), 30000));
  conferir('sem arquivo de conexão sobrando', await ate(async () => !existsSync(CON), 15000));
} catch (e) {
  falhas++; console.log('  ✗ parou:', e.message);
} finally {
  // nada da cópia de teste fica aberto, nem se o teste parar no meio (só os processos que este teste abriu)
  if (prog && vivo(prog.pid)) { try { fecharJanelas(prog.pid); } catch {} await espera(3000); if (vivo(prog.pid)) try { process.kill(prog.pid); } catch {} }
  for (const pid of [escondido, conexao()?.pid].filter(Boolean)) if (vivo(pid)) try { process.kill(pid); } catch {}
}
console.log(`\n${ok} conferências passaram, ${falhas} falharam`);
process.exit(falhas ? 1 : 0);
