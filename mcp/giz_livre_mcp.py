# Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
"""Servidor MCP do Giz Livre (stdio, só biblioteca padrão).

Deixa um agente de IA compatível com MCP criar e preencher quadros no Giz Livre já instalado e aberto. Não abre o
programa nem mexe nos arquivos de quadros: tudo passa pela API local do Giz Livre (rotas /api/agente/*), que valida,
trava e versiona os quadros. Só funciona com "Permitir agentes de IA" ligado no Giz Livre.

Uso:  python mcp/giz_livre_mcp.py [--dados PASTA_DOS_QUADROS] [--porta 8765]
Protocolo: JSON-RPC 2.0, uma mensagem por linha (initialize, tools/list, tools/call, ping).
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

VERSAO = "1.22.0"
PROTOCOLOS = ["2025-06-18", "2025-03-26", "2024-11-05"]
CONGELADO = getattr(sys, "frozen", False)
RAIZ = Path(sys.executable).resolve().parent if CONGELADO else Path(__file__).resolve().parent.parent

INSTRUCOES = (
    "Ferramentas para preparar aulas no Giz Livre (lousa digital offline). O agente cria quadros novos e acrescenta "
    "textos, notas, formas, fórmulas LaTeX e gráficos; no nível 4, edita e apaga itens por id (editar_itens, "
    "apagar_itens; nunca de vez) e mexe nas páginas (mexer_paginas); organiza (mover_para_pasta, duplicar_quadro, "
    "procurar pelo conteúdo); tabela, seta entre itens, traço, Números e imagem em adicionar_itens; esconde até a aula "
    "e marca (esconder_itens, marcar); exporta PDF (exportar_pdf); importa PDF, PowerPoint e imagens deste computador como páginas "
    "(importar_arquivo), vê uma página com a imagem dela (ver_pagina), renomeia quadros e move para a lixeira da "
    "galeria (o professor restaura por lá); nunca apaga nada de vez. Posições em px (96 por polegada): com "
    "`pagina` (1, 2...), x e y contam a partir do canto da página; sem x/y, o item entra abaixo do último item da "
    "página. Para vários itens no mesmo quadro, prefira adicionar_itens (uma chamada, uma gravação, tudo ou nada) "
    "em vez de uma chamada por item. Notas são para lembretes curtos (de 120 a 600 px de largura, altura de 0,75 a 2 "
    "vezes a largura); texto longo vai em escrever_texto. Quadro aberto na tela: só no nível 4 do Giz Livre; aí a "
    "mudança aparece na hora para o professor, numa entrada do Desfazer, e pode ser recusada (o professor desenhando, "
    "apresentando ou com o agente pausado: tente de novo depois). Nos outros níveis, peça ao professor para voltar à "
    "galeria. Fórmulas e gráficos aparecem quando o professor abrir o quadro.")

# ---------------- onde estão os quadros e o token de agente ----------------


def pasta_documentos() -> Path:
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                            r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders") as k:
            return Path(os.path.expandvars(winreg.QueryValueEx(k, "Personal")[0]))
    except Exception:
        return Path.home() / "Documents"


def pastas_candidatas(dados: str | None) -> list:
    """A pasta dada (--dados ou GIZ_LIVRE_DADOS) ou, sem ela, as mesmas que o Giz Livre usa: a cópia portátil ou o
    código-fonte (quadros/ ao lado do programa) e a instalação (Documentos/Giz Livre/quadros)."""
    if dados or os.environ.get("GIZ_LIVRE_DADOS"):
        return [Path(dados or os.environ["GIZ_LIVRE_DADOS"]).resolve()]
    lista = []
    if not CONGELADO or (RAIZ / "portatil.txt").exists():
        lista.append(RAIZ / "quadros")
    lista += [pasta_documentos() / "Giz Livre" / "quadros", pasta_documentos() / "Lousa Digital" / "quadros"]
    return lista


class Falha(Exception):
    """Erro com mensagem pronta para o agente."""


def programa_do_servidor() -> tuple | None:
    """F6, parte 7: o Python e o server.py para abrir o Giz Livre escondido. Primeiro o indicado (GIZ_PYTHON e
    GIZ_SERVIDOR, como na janela própria e nos testes); depois o programa instalado (a mesma versão da janela); por fim
    o server.py ao lado deste conector (código-fonte ou cópia portátil), com o Python que roda o conector."""
    py, srv = os.environ.get("GIZ_PYTHON"), os.environ.get("GIZ_SERVIDOR")
    if py and srv and Path(py).is_file() and Path(srv).is_file():
        return Path(py), Path(srv)
    if os.name == "nt":
        prog = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "Programs" / "Giz Livre"
        if (prog / "python" / "pythonw.exe").is_file() and (prog / "servidor" / "server.py").is_file():
            return prog / "python" / "pythonw.exe", prog / "servidor" / "server.py"
    if not CONGELADO:
        for srv in (RAIZ / "server.py", RAIZ / "servidor" / "server.py"):
            if srv.is_file():
                return Path(sys.executable), srv
    return None


class Cliente:
    def __init__(self, dados: str | None, porta: int | None):
        self.pastas = pastas_candidatas(dados)
        self._dados = dados or os.environ.get("GIZ_LIVRE_DADOS")
        self._porta = porta
        self._abriu = False

    def abrir_escondido(self) -> bool:
        """F6, parte 7 (decisão D3 do professor): o Giz Livre está fechado e o agente está permitido (o token existe só
        com "Permitir agentes de IA" ligado). Abre o servidor sem janela, só para o agente; ele fecha sozinho com
        10 min parado e, se o professor abrir o Giz Livre, a janela assume no lugar dele."""
        if self._abriu:
            return False
        self._abriu = True
        alvo = programa_do_servidor()
        if not alvo:
            return False
        py, srv = alvo
        cmd = [str(py), str(srv), "--so-agente"]
        if self._dados:
            cmd += ["--dados", str(Path(self._dados).resolve())]
        if self._porta:
            cmd += ["--porta", str(self._porta)]
        env = {k: v for k, v in os.environ.items() if k not in ("PYTHONPATH", "PYTHONHOME")}
        extra = {"creationflags": 0x08000000 | 0x00000008} if os.name == "nt" else {"start_new_session": True}
        try:
            self._filho = subprocess.Popen(cmd, cwd=str(srv.parent), env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, close_fds=True, **extra)
        except OSError:
            return False
        fim = time.time() + 30
        while time.time() < fim:   # espera o servidor responder (a porta sai do conexao.json que ele grava)
            try:
                url = f"http://127.0.0.1:{self.porta}/api/agente/estado"
                req = urllib.request.Request(url, headers={"Host": f"127.0.0.1:{self.porta}", "X-Agente": self.token()})
                with urllib.request.urlopen(req, timeout=2) as r:
                    r.read()
                return True
            except urllib.error.HTTPError:
                return True   # respondeu (com recusa): está no ar
            except (urllib.error.URLError, OSError):
                # saiu logo (outro Giz Livre desta conta já assumiu, ou um server.py antigo sem --so-agente)
                if self._filho.poll() is not None and self._filho.returncode != 0:
                    return False
                time.sleep(0.3)
        return False

    @property
    def porta(self) -> int:
        # sem --porta: a que o Giz Livre desta conta anotou ao abrir (a segunda conta do Windows usa outra porta)
        if self._porta:
            return self._porta
        # a mesma pasta da conta que o server.py usa (pasta_da_conta): AppData no Windows, XDG no Linux e no macOS
        if os.name == "nt":
            conta = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "Giz Livre"
        else:
            conta = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "giz-livre"
        for arq in [p / ".agente" / "conexao.json" for p in self.pastas] + [conta / "conexao.json"]:
            try:
                porta = json.loads(arq.read_text(encoding="utf-8")).get("porta")
            except (OSError, ValueError, AttributeError):
                continue
            if isinstance(porta, int):
                return porta
        return 8765

    def token(self) -> str:
        # lido a cada chamada: o professor pode desligar e religar o interruptor (o token muda)
        for p in self.pastas:
            try:
                t = (p / ".agente" / "token").read_text(encoding="utf-8").strip()
            except OSError:
                continue
            if t:
                return t
        raise Falha("Agentes de IA desligados no Giz Livre. Peça ao professor para abrir o Giz Livre e ligar "
                    "\"Permitir agentes de IA\" (menu do quadro ou botão Agentes de IA na galeria).")

    def pedir(self, metodo: str, rota: str, corpo: dict | None = None, consulta: dict | None = None,
              bruto: bytes | None = None, prazo: int = 45) -> dict:   # o quadro aberto espera a janela até 30 s
        url = f"http://127.0.0.1:{self.porta}/api/agente/{rota}"
        if consulta:
            q = {k: v for k, v in consulta.items() if v is not None and v != ""}
            if q:
                url += "?" + urllib.parse.urlencode(q)
        dados = bruto if bruto is not None else json.dumps(corpo, ensure_ascii=False).encode("utf-8") if corpo is not None else None
        req = urllib.request.Request(url, data=dados, method=metodo, headers={
            "Host": f"127.0.0.1:{self.porta}", "X-Agente": self.token(),
            "Content-Type": "application/octet-stream" if bruto is not None else "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=prazo) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            with e:
                try:
                    erro = json.loads(e.read().decode("utf-8")).get("erro")
                except Exception:
                    erro = None
            raise Falha(erro or f"o Giz Livre recusou o pedido (HTTP {e.code})")
        except (urllib.error.URLError, OSError):
            # fechado: com o agente permitido (o token existe), abre escondido e tenta de novo uma vez (F6, parte 7)
            if self.abrir_escondido():
                return self.pedir(metodo, rota, corpo, consulta, bruto, prazo)
            raise Falha("O Giz Livre não está aberto e não deu para abri-lo escondido. Peça ao professor para abrir o "
                        "Giz Livre e ligar \"Permitir agentes de IA\".")


# ---------------- ferramentas ----------------
COR = {"type": "string", "pattern": "^#[0-9a-fA-F]{6}$", "description": "cor #rrggbb"}
QUADRO = {"type": "string", "description": "id do quadro (de criar_quadro ou listar_quadros)"}
POSICAO = {
    "pagina": {"type": "integer", "minimum": 1, "description": "página (1, 2...); x e y passam a contar do canto dela"},
    "x": {"type": "number", "description": "px a partir da esquerda (vazio: margem esquerda)"},
    "y": {"type": "number", "description": "px a partir do topo (vazio: abaixo do último item da página)"},
}


def ferramenta(nome, descricao, props, obrig=(), leitura=False):
    return {"name": nome, "description": descricao,
            "inputSchema": {"type": "object", "properties": props, "required": list(obrig), "additionalProperties": False},
            "annotations": {"readOnlyHint": leitura, "destructiveHint": False, "idempotentHint": leitura,
                            "openWorldHint": False}}


PASTA_DESC = ("pasta da galeria; pastas dentro de pastas com / entre os níveis (ex.: Física/2026/Turma A), até 5 "
              "níveis e 80 caracteres por nome; parte vazia, \".\" e \"..\" são recusados")

FERRAMENTAS = [
    ferramenta("estado_giz_livre", "Versão do Giz Livre, nível de permissão escolhido pelo professor e quadros abertos "
               "agora na tela (que não aceitam gravação).", {}, leitura=True),
    ferramenta("listar_quadros", "Lista os quadros da galeria (o editado mais recente primeiro).", {
        "pasta": {"type": "string", "description": "só os quadros desta pasta da galeria (caminho, ex.: Física/2026)"},
        "subpastas": {"type": "boolean", "description": "com pasta: também os quadros das pastas de dentro dela"},
        "busca": {"type": "string", "description": "parte do título"},
        "limite": {"type": "integer", "minimum": 1, "maximum": 200}}, leitura=True),
    ferramenta("ler_quadro", "Lê um quadro: páginas, fundo e itens. `resumo` troca pontos e imagens por contagens.", {
        "quadro": QUADRO, "detalhe": {"type": "string", "enum": ["resumo", "completo"]}}, ["quadro"], leitura=True),
    ferramenta("criar_quadro", "Cria um quadro novo na galeria. Formatos: infinito, a4 (retrato), a4l (paisagem), "
               "a3l, s169 (slide 16:9), s43 (slide 4:3).", {
        "titulo": {"type": "string", "minLength": 1, "maxLength": 200},
        "pasta": {"type": "string", "description": PASTA_DESC},
        "formato": {"type": "string", "enum": ["infinito", "a4", "a4l", "a3l", "s169", "s43"]},
        "paginas": {"type": "integer", "minimum": 1, "maximum": 200},
        "fundo": {"type": "object", "properties": {"cor": COR, "padrao": {"type": "string", "description":
                  "folha: none, grid, mm, dots, lines, notebook, cartesian, iso, music..."}}, "additionalProperties": False}},
        ["titulo"]),
    ferramenta("adicionar_pagina", "Acrescenta páginas a um quadro com páginas (no fim ou depois de uma página; "
               "o conteúdo das páginas seguintes desce junto).", {
        "quadro": QUADRO, "quantidade": {"type": "integer", "minimum": 1, "maximum": 50},
        "depois_de": {"type": "integer", "minimum": 0, "description": "0 = antes da primeira; vazio = no fim"}},
        ["quadro"]),
    ferramenta("escrever_texto", "Escreve um texto (quebra de linha com \\n).", {
        "quadro": QUADRO, "texto": {"type": "string", "maxLength": 5000}, **POSICAO,
        "tamanho": {"type": "number", "minimum": 8, "maximum": 200, "description": "px (padrão 28; título ~44)"},
        "cor": COR, "largura": {"type": "number", "description": "largura da caixa em px (padrão: largura útil da página)"},
        "fonte": {"type": "string", "enum": ["Segoe UI", "Arial", "Calibri", "Cambria", "Georgia", "Times New Roman",
                                             "Verdana", "Consolas", "Segoe Script", "Segoe Print", "Ink Free",
                                             "Lucida Handwriting", "Comic Sans MS"]},
        "alinhamento": {"type": "string", "enum": ["esquerda", "centro", "direita", "justificado"]},
        "negrito": {"type": "boolean"}, "italico": {"type": "boolean"}}, ["quadro", "texto"]),
    ferramenta("escrever_nota", "Cola uma nota adesiva com texto.", {
        "quadro": QUADRO, "texto": {"type": "string", "maxLength": 2000}, **POSICAO,
        "cor": {"type": "string", "enum": ["#fff7a8", "#ffd3a6", "#ffc8dd", "#d9c9ff", "#c4e3ff", "#c9f2c7"]},
        "largura": {"type": "number", "minimum": 120, "maximum": 600, "description": "px (padrão 220)"},
        "altura": {"type": "number", "description": "px, de 0,75 a 2 vezes a largura (padrão: igual à largura)"}},
        ["quadro", "texto"]),
    ferramenta("desenhar_forma_geometrica", "Desenha linha, seta, retângulo, elipse ou triângulo no retângulo x, y, w, h "
               "(linha e seta vão de (x, y) até (x+w, y+h)).", {
        "quadro": QUADRO, "tipo": {"type": "string", "enum": ["line", "arrow", "rect", "ellipse", "triangle"]},
        **POSICAO, "w": {"type": "number"}, "h": {"type": "number"}, "cor": COR,
        "espessura": {"type": "number", "minimum": 0.5, "maximum": 40},
        "preenchimento": {"type": ["boolean", "string"], "description": "true (tom claro da cor) ou #rrggbb"},
        "tracejado": {"type": "boolean"}, "seta_dupla": {"type": "boolean"}}, ["quadro", "tipo", "x", "y", "w", "h"]),
    ferramenta("adicionar_itens", "Acrescenta vários itens ao mesmo quadro numa chamada só (até 50), gravados numa "
               "só revisão: ou todos entram, ou nenhum (o erro diz qual item falhou). Cada item tem `tipo` e os "
               "mesmos campos da ferramenta de um item: texto (escrever_texto), nota (escrever_nota), forma "
               "(inserir_forma; `forma` = id da biblioteca), geometria (desenhar_forma_geometrica; aqui `forma` = "
               "line, arrow, rect, ellipse ou triangle), latex (inserir_latex), grafico (desenhar_grafico). Sem x/y, "
               "cada item entra abaixo do anterior. Também (F6): tabela {linhas: [[célula, ...], ...] até 30x12, "
               "cabecalho (1ª linha em negrito), largura, altura_linha, tamanho, cor}; seta {de, para: ids de dois "
               "itens; seta_dupla, espessura, cor}; traco {pontos: [[x, y], ...] de 2 a 5000, espessura, cor}; numero "
               "{x, y (o centro), tamanho P/M/G/GG, formato circulo/quadrado/losango/nenhum, preenchido, letras, cor; "
               "sem `n`, o próximo da página}; imagem {caminho de um PNG ou JPG deste computador (até 50 MB), "
               "largura}.", {
        "quadro": QUADRO,
        "itens": {"type": "array", "minItems": 1, "maxItems": 50, "items": {"type": "object", "properties": {
            "tipo": {"type": "string", "enum": ["texto", "nota", "forma", "geometria", "latex", "grafico",
                                                "tabela", "seta", "traco", "numero", "imagem"]}},
            "required": ["tipo"]}}}, ["quadro", "itens"]),
    ferramenta("listar_formas", "Procura na biblioteca de formas do Giz Livre (vidrarias, circuitos, fluxogramas, "
               "mapas...). Devolve id, nome, grupo, seção e tamanho natural.", {
        "busca": {"type": "string", "description": "palavras do nome, sem precisar de acento"},
        "grupo": {"type": "string", "description": "id do grupo (ex.: quimica, lab, eletrica)"},
        "limite": {"type": "integer", "minimum": 1, "maximum": 100}}, leitura=True),
    ferramenta("inserir_forma", "Insere uma forma da biblioteca (id de listar_formas).", {
        "quadro": QUADRO, "forma": {"type": "string"}, **POSICAO,
        "escala": {"type": "number", "minimum": 0.1, "maximum": 10}, "cor": COR}, ["quadro", "forma"]),
    ferramenta("inserir_latex", "Insere uma fórmula LaTeX (KaTeX; \\ce{} não é aceito). Aparece quando o professor "
               "abrir o quadro; fórmula inválida vira texto vermelho com o código.", {
        "quadro": QUADRO, "latex": {"type": "string", "maxLength": 2000}, **POSICAO,
        "tamanho": {"type": "number", "minimum": 8, "maximum": 200, "description": "px (padrão 40)"}, "cor": COR},
        ["quadro", "latex"]),
    ferramenta("listar_modelos", "Modelos de função prontos para desenhar_grafico (por área), com parâmetros.", {
        "area": {"type": "string"}}, leitura=True),
    ferramenta("desenhar_grafico", "Plota y = f(x) com eixos numerados, no retângulo x, y, w, h. Use `funcao` "
               "(x, + - * / ^, sen, cos, tg, raiz, abs, ln, log, exp, pi, e; vírgula decimal vale) ou `modelo` "
               "com `parametros`. Aparece quando o professor abrir o quadro.", {
        "quadro": QUADRO, "funcao": {"type": "string", "maxLength": 200},
        "modelo": {"type": "string"}, "parametros": {"type": "object", "additionalProperties": {"type": "number"}},
        "x_min": {"type": "number"}, "x_max": {"type": "number"}, "y_min": {"type": "number"}, "y_max": {"type": "number"},
        "eixos": {"type": "boolean"}, "rotulo": {"type": "boolean", "description": "escrever \"y = ...\" ao lado"},
        **POSICAO, "w": {"type": "number"}, "h": {"type": "number"}, "cor": COR}, ["quadro"]),
]
FERRAMENTAS += [
    ferramenta("importar_arquivo", "Importa um PDF, uma apresentação do PowerPoint (.pdf, .ppt, .pptx) ou uma imagem "
               "(.png, .jpg, .webp, .gif parado, .bmp; até 50 MB) deste computador como páginas: num quadro novo ou no "
               "fim de um quadro com páginas que esteja fechado. PowerPoint, PNG e JPG: as páginas entram na hora (o "
               "Giz Livre usa o PowerPoint ou o LibreOffice). PDF, WEBP, GIF e BMP: o arquivo fica guardado e vira "
               "página quando o professor abrir o quadro. Uma imagem vira uma página, inteira, sem distorcer.", {
        "caminho": {"type": "string", "description": "caminho completo do arquivo neste computador (não vale atalho "
                                                     "nem pasta de rede)"},
        "quadro": {"type": "string", "description": "acrescentar no fim deste quadro (vazio: quadro novo)"},
        "titulo": {"type": "string", "maxLength": 200, "description": "título do quadro novo (padrão: nome do arquivo)"},
        "pasta": {"type": "string", "description": "pasta da galeria do quadro novo; " + PASTA_DESC},
        "paginas": {"type": "string", "description": "só estas páginas, ex.: 1-5,8 (vazio: todas); só para PDF e "
                                                     "PowerPoint"}}, ["caminho"]),
    ferramenta("ver_pagina", "Mostra uma página de um quadro com páginas: a imagem importada (o slide ou a página do "
               "PDF) e a lista do que foi escrito por cima.", {
        "quadro": QUADRO, "pagina": {"type": "integer", "minimum": 1}}, ["quadro", "pagina"], leitura=True),
    ferramenta("mover_para_lixeira", "Move um quadro fechado para a lixeira da galeria, de onde o professor restaura. "
               "Nada é apagado de vez (não existe ferramenta para esvaziar a lixeira).", {"quadro": QUADRO}, ["quadro"]),
    ferramenta("renomear_quadro", "Muda o título de um quadro fechado, sem mexer no desenho.", {
        "quadro": QUADRO, "titulo": {"type": "string", "minLength": 1, "maxLength": 200}}, ["quadro", "titulo"]),
]
# F6, leva 2 (30/11/2026): editar o que existe (nível 4) e organizar
ID_ITEM = {"type": "string", "description": "id do item (de ler_quadro)"}
FERRAMENTAS += [
    ferramenta("editar_itens", "Muda itens que já existem, por id (de ler_quadro): posição (x e y do canto do item; com "
               "`pagina`, contando do canto da página; só `pagina` leva o item para o mesmo lugar em outra página), "
               "tamanho (largura e altura; uma só mantém a proporção), cor e texto (texto e nota). Tudo ou nada. "
               "Nível 4. Quadro fechado: a versão de antes fica guardada e o professor volta a ela pela galeria; "
               "quadro aberto: a mudança aparece na hora e o Ctrl+Z desfaz. Não mexe em item travado pelo professor "
               "(cadeado) nem no fundo de página importada.", {
        "quadro": QUADRO, "mudancas": {"type": "array", "minItems": 1, "maxItems": 200, "items": {"type": "object", "properties": {
            "id": ID_ITEM, "x": {"type": "number"}, "y": {"type": "number"}, "pagina": {"type": "integer", "minimum": 1},
            "largura": {"type": "number", "minimum": 4}, "altura": {"type": "number", "minimum": 4}, "cor": COR,
            "texto": {"type": "string", "maxLength": 20000}}, "required": ["id"]}}}, ["quadro", "mudancas"]),
    ferramenta("apagar_itens", "Tira itens por id (de ler_quadro). Nunca de vez: quadro fechado guarda a versão de antes "
               "(o professor volta a ela pela galeria); quadro aberto vai para o Desfazer. Nível 4. Não tira item travado "
               "(cadeado) nem fundo de página importada.", {
        "quadro": QUADRO, "ids": {"type": "array", "minItems": 1, "maxItems": 500, "items": ID_ITEM}}, ["quadro", "ids"]),
    ferramenta("mexer_paginas", "Apaga, duplica ou move uma página de um quadro com páginas; o que está nela vai junto e "
               "os marcadores seguem. Nível 4.", {
        "quadro": QUADRO, "acao": {"type": "string", "enum": ["apagar", "duplicar", "mover"]},
        "pagina": {"type": "integer", "minimum": 1}, "para": {"type": "integer", "minimum": 1, "description": "mover: a nova posição"}},
        ["quadro", "acao", "pagina"]),
    ferramenta("mover_para_pasta", "Põe um quadro numa pasta da galeria (a pasta e as de cima nascem ao receber o "
               "quadro); pasta vazia tira da pasta.", {"quadro": QUADRO, "pasta": {"type": "string", "maxLength": 404,
                                                                                     "description": PASTA_DESC}}, ["quadro", "pasta"]),
    ferramenta("duplicar_quadro", "Faz uma cópia de um quadro (itens com ids novos, sem os marcadores), como quadro do "
               "agente.", {"quadro": QUADRO, "titulo": {"type": "string", "maxLength": 200, "description": "padrão: o título + (cópia)"},
                           "pasta": {"type": "string", "description": "padrão: a mesma pasta; " + PASTA_DESC}}, ["quadro"]),
    ferramenta("esconder_itens", "Esconde itens até a aula: somem do quadro, ficam salvos e aparecem um de cada vez "
               "com Revelar (R na apresentação), na ordem da lista. `mostrar: true` mostra de novo. Nível 4.", {
        "quadro": QUADRO, "ids": {"type": "array", "minItems": 1, "maxItems": 500, "items": ID_ITEM},
        "mostrar": {"type": "boolean"}}, ["quadro", "ids"]),
    ferramenta("marcar", "Põe um marcador (fitinha) no quadro, para o professor ir direto ao ponto na aula: num ponto "
               "(x e y, contando da página) ou, só com `pagina`, na página inteira.", {
        "quadro": QUADRO, "nome": {"type": "string", "maxLength": 120}, **POSICAO,
        "largura": {"type": "number", "minimum": 50, "description": "a largura da vista ao ir ao marcador"}}, ["quadro", "nome"]),
    ferramenta("exportar_pdf", "Exporta um quadro em PDF, como o Exportar PDF do Giz Livre (sem os itens escondidos "
               "até a aula nem as notas do professor), para Documentos, Área de Trabalho ou Downloads (e uma subpasta). "
               "Nunca sobrescreve: se o nome existir, vira \"nome (2).pdf\". Precisa do Giz Livre aberto, que desenha o PDF.", {
        "quadro": QUADRO, "pasta": {"type": "string", "enum": ["Documentos", "Área de Trabalho", "Downloads"]},
        "subpasta": {"type": "string", "description": "ex.: Aulas/Física (nasce se não existir)"},
        "nome": {"type": "string", "maxLength": 120, "description": "padrão: o título do quadro"}}, ["quadro"]),
    ferramenta("procurar", "Procura pelo conteúdo em todos os quadros: título, textos, notas, fórmulas e nomes das formas "
               "(sem acento e sem diferença de maiúsculas). Devolve o quadro, a página, o id do item e um trecho.", {
        "texto": {"type": "string", "minLength": 2, "maxLength": 200}, "limite": {"type": "integer", "minimum": 1, "maximum": 100}},
        ["texto"], leitura=True),
]
NOMES = {f["name"] for f in FERRAMENTAS}
IMPORTAR_MAX = 300 * 1024 * 1024
IMPORTAR_EXT = {".pdf": b"%PDF-", ".pptx": b"PK\x03\x04", ".ppt": bytes.fromhex("d0cf11e0"),
                # F4 (26/11/2026): imagens, uma por página (o servidor confere o resto da assinatura)
                ".png": bytes.fromhex("89504e470d0a1a0a"), ".jpg": bytes.fromhex("ffd8ff"), ".jpeg": bytes.fromhex("ffd8ff"),
                ".webp": b"RIFF", ".gif": b"GIF8", ".bmp": b"BM"}
IMAGEM_MAX = 50 * 1024 * 1024   # o mesmo limite da janela e do servidor


def ler_para_importar(caminho) -> tuple:
    """Confere o caminho antes de ler: só arquivo local comum, com extensão e começo de PDF ou PowerPoint. Os erros
    nunca citam o conteúdo do arquivo."""
    if not isinstance(caminho, str) or not caminho.strip():
        raise Falha("caminho: obrigatório")
    c = caminho.strip().strip('"')
    if c.startswith(("\\\\", "//")) or c.lower().startswith(("http:", "https:", "file:")):
        raise Falha("caminho: só arquivos deste computador (pasta de rede e endereço da internet não valem)")
    if not os.path.isabs(c):
        raise Falha("caminho: use o caminho completo (ex.: C:\\Users\\...\\aula.pptx)")
    ext = os.path.splitext(c)[1].lower()
    if ext not in IMPORTAR_EXT:
        raise Falha("caminho: só arquivos .pdf, .ppt, .pptx ou imagens .png, .jpg, .webp, .gif e .bmp")
    if os.path.islink(c):
        raise Falha("caminho: atalhos e links não valem; use o arquivo de verdade")
    if not os.path.isfile(c):
        raise Falha("caminho: arquivo não encontrado")
    try:
        tam = os.path.getsize(c)
        if tam == 0 or tam > IMPORTAR_MAX:
            raise Falha("o arquivo está vazio ou passa de 300 MB")
        if ext not in (".pdf", ".ppt", ".pptx") and tam > IMAGEM_MAX:
            raise Falha("a imagem passa de 50 MB")
        with open(c, "rb") as f:
            dados = f.read(IMPORTAR_MAX + 1)
    except OSError:
        raise Falha("não consegui ler o arquivo (está aberto em outro programa ou sem permissão?)")
    marca = IMPORTAR_EXT[ext]
    if not (marca in dados[:1024] if ext == ".pdf" else dados.startswith(marca)):
        raise Falha(f"o conteúdo do arquivo não é de um {ext}")
    return os.path.basename(c), dados
TIPO_ITEM = {"escrever_texto": "texto", "escrever_nota": "nota", "desenhar_forma_geometrica": "geometria",
             "inserir_forma": "forma", "inserir_latex": "latex", "desenhar_grafico": "grafico"}


def executar(cli: Cliente, nome: str, a: dict) -> dict:
    if nome == "estado_giz_livre":
        return cli.pedir("GET", "estado")
    if nome == "listar_quadros":
        return cli.pedir("GET", "quadros", consulta={**{k: a.get(k) for k in ("pasta", "busca", "limite")},
                                                **({"subpastas": "1"} if a.get("subpastas") else {})})
    if nome == "listar_formas":
        return cli.pedir("GET", "formas", consulta={k: a.get(k) for k in ("busca", "grupo", "limite")})
    if nome == "listar_modelos":
        return cli.pedir("GET", "modelos", consulta={"area": a.get("area")})
    if nome == "criar_quadro":
        return cli.pedir("POST", "quadros", a)
    if nome == "importar_arquivo":
        arq, dados = ler_para_importar(a.get("caminho"))
        return cli.pedir("POST", "importar", consulta={"nome": arq, **{k: a.get(k) for k in ("quadro", "titulo", "pasta", "paginas")}},
                         bruto=dados, prazo=900)
    if nome == "procurar":
        return cli.pedir("GET", "procurar", consulta={"texto": a.get("texto"), "limite": a.get("limite")})
    q = a.get("quadro")
    if not isinstance(q, str) or not q:
        raise Falha("quadro: obrigatório (id de criar_quadro ou listar_quadros)")
    rota = {"editar_itens": "editar", "apagar_itens": "apagar_itens", "mexer_paginas": "mexer_paginas",
            "mover_para_pasta": "pasta", "duplicar_quadro": "duplicar", "esconder_itens": "esconder",
            "marcar": "marcar", "exportar_pdf": "exportar_pdf"}.get(nome)
    if rota:   # F6, leva 2: o servidor confere tudo; aqui só o quadro vai na rota
        return cli.pedir("POST", f"quadros/{urllib.parse.quote(q, safe='')}/{rota}", {k: v for k, v in a.items() if k != "quadro"})
    if nome == "mover_para_lixeira":
        return cli.pedir("POST", f"quadros/{q}/lixeira", {})
    if nome == "renomear_quadro":
        return cli.pedir("POST", f"quadros/{q}/renomear", {"titulo": a.get("titulo")})
    if nome == "ver_pagina":
        p = a.get("pagina")
        if not isinstance(p, int) or isinstance(p, bool) or p < 1:
            raise Falha("pagina: número da página, a partir de 1")
        return cli.pedir("GET", f"quadros/{q}/paginas/{p}")
    q = urllib.parse.quote(q, safe="")
    if nome == "ler_quadro":
        return cli.pedir("GET", f"quadros/{q}", consulta={"detalhe": a.get("detalhe")})
    if nome == "adicionar_itens":
        itens = a.get("itens")
        if not isinstance(itens, list) or not 1 <= len(itens) <= 50 or not all(isinstance(i, dict) for i in itens):
            raise Falha("itens: lista com 1 a 50 itens, cada um com `tipo`")
        tipos = set(TIPO_ITEM.values()) | {"tabela", "seta", "traco", "numero", "imagem"}   # F6, parte 3
        for n, i in enumerate(itens, 1):
            if not isinstance(i.get("tipo"), str) or i["tipo"] not in tipos:
                raise Falha(f"item {n}: tipo deve ser um destes: {', '.join(sorted(tipos))}")
        envio = []
        for n, i in enumerate(itens, 1):
            if i["tipo"] == "imagem" and "caminho" in i:   # o arquivo vai antes, para a pasta de imagens do Giz Livre
                arq, dados = ler_para_importar(i["caminho"])
                if os.path.splitext(arq)[1].lower() not in (".png", ".jpg", ".jpeg"):
                    raise Falha(f"item {n}: imagem aqui é PNG ou JPG; WEBP, GIF e BMP entram por importar_arquivo")
                r = cli.pedir("POST", "imagem", bruto=dados, prazo=120)
                i = {**{k: v for k, v in i.items() if k != "caminho"}, "src": r["src"]}
            envio.append(i)
        return cli.pedir("POST", f"quadros/{q}/itens", {"itens": envio})
    if nome == "adicionar_pagina":
        return cli.pedir("POST", f"quadros/{q}/paginas", {k: v for k, v in a.items() if k != "quadro"})
    spec = {k: v for k, v in a.items() if k != "quadro"}
    if nome == "desenhar_forma_geometrica":
        spec["forma"] = spec.pop("tipo", None)   # no servidor, `tipo` é o tipo do item
    spec["tipo"] = TIPO_ITEM[nome]
    return cli.pedir("POST", f"quadros/{q}/itens", {"itens": [spec]})


# ---------------- JSON-RPC por stdio ----------------
def responder(saida, msg: dict) -> None:
    saida.write(json.dumps(msg, ensure_ascii=False).encode("utf-8") + b"\n")
    saida.flush()


def tratar(cli: Cliente, msg) -> dict | None:
    if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
        return {"jsonrpc": "2.0", "id": msg.get("id") if isinstance(msg, dict) else None,
                "error": {"code": -32600, "message": "pedido JSON-RPC inválido"}}
    metodo, mid, params = msg["method"], msg.get("id"), msg.get("params") or {}
    if "id" not in msg:   # notificação (ex.: notifications/initialized): sem resposta
        return None
    ok = lambda r: {"jsonrpc": "2.0", "id": mid, "result": r}
    if metodo == "initialize":
        pedido = params.get("protocolVersion") if isinstance(params, dict) else None
        return ok({"protocolVersion": pedido if isinstance(pedido, str) and pedido in PROTOCOLOS else PROTOCOLOS[0],
                   "capabilities": {"tools": {"listChanged": False}},
                   "serverInfo": {"name": "giz-livre", "title": "Giz Livre", "version": VERSAO},
                   "instructions": INSTRUCOES})
    if metodo == "ping":
        return ok({})
    if metodo == "tools/list":
        return ok({"tools": FERRAMENTAS})
    if metodo == "tools/call":
        nome = params.get("name") if isinstance(params, dict) else None
        args = (params.get("arguments") or {}) if isinstance(params, dict) else {}
        # tipos conferidos antes de consultar conjuntos: name:[] derrubava o processo (auditoria de 29/10/2026)
        if not isinstance(nome, str) or nome not in NOMES or not isinstance(args, dict):
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": f"ferramenta desconhecida: {str(nome)[:80]}"}}
        try:
            r = executar(cli, nome, args)
            img = r.pop("imagem", None) if isinstance(r, dict) else None   # ver_pagina: a imagem vai como imagem
            conteudo = [{"type": "text", "text": json.dumps(r, ensure_ascii=False)}]
            if isinstance(img, dict) and img.get("base64"):
                conteudo.insert(0, {"type": "image", "data": img["base64"], "mimeType": img.get("tipo", "image/png")})
            return ok({"content": conteudo, "structuredContent": r, "isError": False})
        except Falha as e:
            return ok({"content": [{"type": "text", "text": str(e)}], "isError": True})
    return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"método não suportado: {metodo}"}}


def tratar_sem_cair(cli: Cliente, msg):
    """Um pedido estranho que escape das conferências vira erro JSON-RPC; o servidor continua atendendo os outros."""
    try:
        return tratar(cli, msg)
    except Exception as e:   # noqa: BLE001 (é a última rede: o processo não pode cair)
        mid = msg.get("id") if isinstance(msg, dict) else None
        return {"jsonrpc": "2.0", "id": mid if isinstance(mid, (str, int)) else None,
                "error": {"code": -32603, "message": f"erro interno: {type(e).__name__}"}}


def main():
    ap = argparse.ArgumentParser(description="Servidor MCP do Giz Livre (stdio)")
    ap.add_argument("--dados", help="pasta dos quadros do Giz Livre (padrão: a mesma do programa)")
    ap.add_argument("--porta", type=int, default=int(os.environ.get("GIZ_LIVRE_PORTA") or 0) or None,
                    help="padrão: a porta que o Giz Livre desta conta anotou (8765 se não achar)")
    args = ap.parse_args()
    cli = Cliente(args.dados, args.porta)
    entrada, saida = sys.stdin.buffer, sys.stdout.buffer
    for linha in entrada:
        if not linha.strip():
            continue
        try:
            msg = json.loads(linha.decode("utf-8"))
        except ValueError:
            responder(saida, {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "JSON inválido"}})
            continue
        if msg == []:   # lote vazio: o JSON-RPC pede o erro de pedido inválido, não o silêncio
            responder(saida, {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "lote vazio"}})
            continue
        lote = msg if isinstance(msg, list) else [msg]
        respostas = [r for r in (tratar_sem_cair(cli, m) for m in lote) if r is not None]
        if respostas:
            responder(saida, respostas if isinstance(msg, list) else respostas[0])


if __name__ == "__main__":
    main()
