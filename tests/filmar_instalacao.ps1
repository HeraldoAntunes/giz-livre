# Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
# Filme da instalação (F8, 01/12/2026): prova que, do clique até a lousa, não fica instante sem nada do Giz na tela.
# A cada 50 ms anota quais janelas do teste estão visíveis (a pergunta, a janela de progresso, a tela de abertura e a
# lousa) e, a cada 250 ms, guarda a foto da área delas. Duas cenas:
#   c1-primeira   primeira instalação pelo GizLivre.exe da pasta do zip (a pergunta recebe OK sozinha, como um clique)
#   c2-atualizar  atualização com o Giz aberto, como o Sobre faz (/SILENT /reabrir=1): de uma versão antiga para esta
# Tudo numa pasta de teste, com a instalação e o registro de teste (GIZ_TESTE_INSTALACAO), perfil e quadros de teste.
# Roda por tarefa agendada interativa. Fecha só o que abriu (os processos da pasta de teste).
# ABRE JANELA: só no notebook de testes ou com o SIM do professor (no PC dele).
#
#   powershell -File tests\filmar_instalacao.ps1 -Instalador <pasta com GizLivre.exe, instalar.txt, python e servidor>
#     -Antiga  zip de instalação da versão antiga (c2), ex.: dist\release-1.21.0\Instalar-GizLivre-1.21.0.zip
#     -Rotulo  nome da saída: build\evidencia\instalacao-<rótulo>\
param([string]$Instalador, [string]$Antiga, [string]$Rotulo = 'teste', [string]$Dentro = '', [string]$Gravar = '')
$ErrorActionPreference = 'Stop'
$raiz = Split-Path -Parent $PSScriptRoot

function Gravador {
  Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System; using System.Text; using System.Drawing; using System.Drawing.Imaging; using System.IO;
using System.Diagnostics; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class FilmeInstalacao {
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint a, bool h, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, int f, StringBuilder s, ref int n);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  static Dictionary<uint, string> caminhos = new Dictionary<uint, string>();
  static string Caminho(uint pid) {
    string c; if (caminhos.TryGetValue(pid, out c)) return c;
    c = ""; IntPtr h = OpenProcess(0x1000, false, pid);
    if (h != IntPtr.Zero) { var s = new StringBuilder(1024); int n = 1024; if (QueryFullProcessImageName(h, 0, s, ref n)) c = s.ToString(); CloseHandle(h); }
    caminhos[pid] = c; return c;
  }
  static string Apelido(string classe) {
    if (classe == "GizLivreInstalacao") return "progresso";
    if (classe == "GizLivreAbertura") return "abertura";
    if (classe == "Tauri Window") return "lousa";
    if (classe == "#32770") return "pergunta";
    return null;
  }
  // grava `ms` milissegundos; `pasta` é só da cena; `raiz` é a pasta do teste (só conta o que roda de dentro dela)
  public static void Rodar(string pasta, string raiz, int ms) {
    SetProcessDPIAware();
    Directory.CreateDirectory(pasta);
    var enc = Array.Find(ImageCodecInfo.GetImageEncoders(), e => e.MimeType == "image/jpeg");
    var par = new EncoderParameters(1); par.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 70L);
    var csv = new StreamWriter(Path.Combine(pasta, "janelas.csv")); csv.WriteLine("ms;janelas");
    var rel = Stopwatch.StartNew(); int q = 0; long ultimaFoto = -1000; IntPtr clicada = IntPtr.Zero; long viuPergunta = -1;
    while (rel.ElapsedMilliseconds < ms) {
      long t = rel.ElapsedMilliseconds;
      var vistas = new List<string>(); int L = int.MaxValue, T = int.MaxValue, R = int.MinValue, B = int.MinValue; IntPtr pergunta = IntPtr.Zero;
      EnumWindows((h, l) => {
        if (!IsWindowVisible(h) || IsIconic(h)) return true;
        uint pid; GetWindowThreadProcessId(h, out pid);
        if (!Caminho(pid).StartsWith(raiz, StringComparison.OrdinalIgnoreCase)) return true;
        var c = new StringBuilder(64); GetClassName(h, c, 64);
        string a = Apelido(c.ToString()); if (a == null) return true;
        RECT r; GetWindowRect(h, out r); if (r.R - r.L < 50) return true;
        if (!vistas.Contains(a)) vistas.Add(a);
        if (a == "pergunta") pergunta = h;
        L = Math.Min(L, r.L); T = Math.Min(T, r.T); R = Math.Max(R, r.R); B = Math.Max(B, r.B);
        return true; }, IntPtr.Zero);
      vistas.Sort();
      csv.WriteLine(t + ";" + (vistas.Count == 0 ? "-" : String.Join("+", vistas)));
      // a pergunta "Instalar o Giz Livre?" recebe OK depois de 800 ms na tela (o clique da pessoa)
      if (pergunta != IntPtr.Zero && pergunta != clicada) {
        if (viuPergunta < 0) viuPergunta = t;
        if (t - viuPergunta > 800) {
          IntPtr ok = IntPtr.Zero;
          EnumChildWindows(pergunta, (h, l) => { if (GetDlgCtrlID(h) == 1) { ok = h; return false; } return true; }, IntPtr.Zero);
          if (ok != IntPtr.Zero) { SendMessage(ok, 0x00F5 /* BM_CLICK */, IntPtr.Zero, IntPtr.Zero); clicada = pergunta; csv.WriteLine(t + ";clique-ok"); }
        }
      }
      if (t - ultimaFoto >= 250) {
        ultimaFoto = t;
        string nome = String.Format("f{0:D4}_{1:D6}ms_{2}.jpg", q++, t, vistas.Count == 0 ? "nada" : String.Join("+", vistas));
        if (vistas.Count > 0 && R - L > 50 && B - T > 50) {
          try {
            using (var bmp = new Bitmap(R - L, B - T)) {
              using (var g = Graphics.FromImage(bmp)) g.CopyFromScreen(L, T, 0, 0, new Size(R - L, B - T));
              bmp.Save(Path.Combine(pasta, nome), enc, par);
            }
          } catch { }
        } else {
          File.WriteAllText(Path.Combine(pasta, nome.Replace(".jpg", ".txt")), "nada do Giz na tela");
        }
      }
      csv.Flush();
      long resta = 50 - (rel.ElapsedMilliseconds - t);
      if (resta > 0) System.Threading.Thread.Sleep((int)resta);
    }
    csv.Close();
  }
}
'@
}

# ---------- o gravador, num processo à parte ----------
if ($Gravar) { Gravador; $g = $Gravar.Split('|'); [FilmeInstalacao]::Rodar($g[0], $g[1], [int]$g[2]); return }

# ---------- dentro da tarefa agendada: as duas cenas ----------
if ($Dentro) {
  $P = $Dentro
  $log = Join-Path $P 'cenarios.log'
  function Nota($m) { Add-Content -Path $log -Value ((Get-Date -Format 'HH:mm:ss.fff') + ' ' + $m) -Encoding UTF8 }
  $env:GIZ_TESTE_INSTALACAO = Join-Path $P 'inst'      # instalação e chave do registro de teste
  $env:GIZ_JANELA_DADOS = Join-Path $P 'perfil'
  $env:GIZ_TESTE_DADOS = Join-Path $P 'dados'          # a lousa reaberta pelo instalador usa os quadros de teste
  $instalado = Join-Path $P 'inst\Programs\Giz Livre\GizLivre.exe'
  function Nossos { @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($P, 'OrdinalIgnoreCase') }) }
  function FecharTudo {
    Add-Type -TypeDefinition @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class FecharGizInst {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  // WM_CLOSE só nas "Tauri Window" (na janela interna do Tao quebra o laço de eventos)
  public static void Todas(int alvo) { EnumWindows((h, l) => { uint pid; GetWindowThreadProcessId(h, out pid);
    var c = new StringBuilder(64); GetClassName(h, c, 64);
    if (pid == (uint)alvo && c.ToString() == "Tauri Window") PostMessage(h, 0x10, IntPtr.Zero, IntPtr.Zero); return true; }, IntPtr.Zero); }
}
'@ -ErrorAction SilentlyContinue
    foreach ($p in Nossos) { [FecharGizInst]::Todas($p.Id) }
    $f = (Get-Date).AddSeconds(15); while ((Nossos).Count -and (Get-Date) -lt $f) { Start-Sleep -Milliseconds 300 }
    if ((Nossos).Count) { Nota "não fechou pelo X: encerrando pelo PID $((Nossos).Id -join ',')"; Nossos | Stop-Process -Force }
    Start-Sleep -Seconds 2
  }
  function Filmar([string]$nome, [int]$ms, [scriptblock]$acao) {
    $dir = Join-Path $P "cenas\$nome"
    $g = Start-Process powershell -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"",
      '-Gravar', "`"$dir|$P|$ms`"") -WindowStyle Hidden -PassThru
    $f = (Get-Date).AddSeconds(30); while (-not (Test-Path (Join-Path $dir 'janelas.csv')) -and (Get-Date) -lt $f) { Start-Sleep -Milliseconds 100 }
    Start-Sleep -Milliseconds 300
    Nota "$nome : começa"
    Set-Content (Join-Path $dir 'inicio.txt') ([DateTime]::Now.ToString('o'))
    & $acao
    $g.WaitForExit(); Nota "$nome : filme terminou"
  }
  try {
    # um Giz Livre aberto fora do teste (o do professor): a cópia de teste falaria com ele (instância única). Para.
    $alheios = @(Get-Process -Name GizLivre -ErrorAction SilentlyContinue | Where-Object { -not ($_.Path -and $_.Path.StartsWith($P, 'OrdinalIgnoreCase')) })
    if ($alheios.Count) { Nota "PARADO: há um Giz Livre aberto fora do teste (PID $($alheios.Id -join ',')); nada foi feito"; return }
    New-Item -ItemType Directory -Force (Join-Path $P 'dados') | Out-Null
    # c1: primeira instalação, pelo exe da pasta do zip (como o duplo clique)
    Filmar 'c1-primeira' 25000 { Start-Process -FilePath (Join-Path $P 'novo\GizLivre.exe') }
    Nota "c1: instalado = $(Test-Path $instalado)"
    FecharTudo
    # c2: a versão antiga instalada e aberta; o Sobre manda instalar a nova
    $antigo = Get-ChildItem (Join-Path $P 'antigo') -Recurse -Filter GizLivre.exe | Select-Object -First 1
    $s = Start-Process -FilePath $antigo.FullName -ArgumentList '--instalar', "/LOG=$P\antiga.log" -Wait -PassThru
    Nota "c2: antiga instalada (saída $($s.ExitCode))"
    Start-Process -FilePath $instalado -ArgumentList '--dados', "`"$P\dados`""
    Start-Sleep -Seconds 10
    Nota "c2: antiga aberta: $((Nossos | Where-Object Name -eq 'GizLivre').Count) processo(s)"
    Filmar 'c2-atualizar' 40000 {
      Start-Process -FilePath (Join-Path $P 'novo\GizLivre.exe') -ArgumentList '/SILENT', '/CURRENTUSER', '/NORESTART', '/SUPPRESSMSGBOXES',
        '/FORCECLOSEAPPLICATIONS', '/reabrir=1', "/LOG=$P\c2.log"
    }
    FecharTudo
  } catch { Nota "erro: $_" }
  finally {
    if (Test-Path $instalado) { Start-Process -FilePath $instalado -ArgumentList '--desinstalar', '--silencioso' -Wait }
    & reg delete 'HKCU\Software\GizLivreTeste' /f 2>$null | Out-Null
    foreach ($s in Nossos) { Nota "sobra encerrada: $($s.Name) $($s.Id)"; Stop-Process -Id $s.Id -Force -ErrorAction SilentlyContinue }
    Nota "fim; processos do teste abertos: $((Nossos).Count)"
    Set-Content -Path (Join-Path $P 'pronto.txt') -Value 'ok'
  }
  return
}

# ---------- fora: monta a pasta de teste, roda a tarefa, faz o relatório ----------
if (-not $Instalador -or -not $Antiga) { throw 'faltam -Instalador e -Antiga' }
$P = Join-Path $env:TEMP ("giz-filme-instalacao-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force $P | Out-Null
Copy-Item -Recurse (Resolve-Path $Instalador).Path (Join-Path $P 'novo')
Expand-Archive -Path $Antiga -DestinationPath (Join-Path $P 'antigo')
$cmd = Join-Path $P 'rodar.cmd'
Set-Content -Path $cmd -Encoding Ascii -Value "@echo off`r`npowershell -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Dentro `"$P`""
$tarefa = 'GizFilmarInstalacao'
& schtasks /create /tn $tarefa /tr $cmd /sc once /st 23:59 /it /f | Out-Null
& schtasks /run /tn $tarefa | Out-Null
$f = (Get-Date).AddMinutes(6)
while (-not (Test-Path (Join-Path $P 'pronto.txt')) -and (Get-Date) -lt $f) { Start-Sleep -Seconds 2 }
& schtasks /delete /tn $tarefa /f | Out-Null
$saida = Join-Path $raiz "build\evidencia\instalacao-$Rotulo"
if (Test-Path $saida) { Get-ChildItem $saida | Remove-Item -Recurse -Force }
New-Item -ItemType Directory -Force $saida | Out-Null
Copy-Item (Join-Path $P 'cenarios.log'), (Join-Path $P 'c2.log') $saida -ErrorAction SilentlyContinue
Copy-Item -Recurse (Join-Path $P 'cenas') (Join-Path $saida 'cenas')
& python (Join-Path $PSScriptRoot 'filmar_instalacao_relatorio.py') (Join-Path $saida 'cenas') $saida
Remove-Item -Recurse -Force $P -ErrorAction SilentlyContinue
if (Test-Path $P) { Start-Sleep -Seconds 3; Remove-Item -Recurse -Force $P -ErrorAction SilentlyContinue }
Write-Output "relatório: $saida\relatorio.txt"
