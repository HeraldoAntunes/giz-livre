# Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
"""Regressões HTTP e proteção do exportador, somente com stdlib e dados temporários."""
import contextlib
import http.client
import importlib.util
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from unittest.mock import patch

os.environ["GIZ_SEM_DIARIO"] = "1"   # o diário (giz-livre.log) não vai para a pasta real de quadros


def sem_marca(png: bytes) -> bytes:
    """A miniatura sem o pedaço com a impressão do conteúdo que o servidor põe nela (para comparar a imagem)."""
    import re
    return re.sub(rb"[\x00-\xff]{4}tEXtgiz-conteudo\x00[0-9a-f]{64}[\x00-\xff]{4}", b"", png)
ROOT = Path(__file__).resolve().parent.parent
# a rodada usa uma %TEMP% própria, herdada pelos servidores que os testes abrem: o script do reconhecedor de escrita,
# deixado quando o teste mata o servidor, e o resto saem no fim (antes, cada rodada deixava pastas lousa-ocr-*)
RODADA = tempfile.mkdtemp(prefix="giz-rodada-py-")
os.environ["TEMP"] = os.environ["TMP"] = tempfile.tempdir = RODADA
__import__("atexit").register(shutil.rmtree, RODADA, ignore_errors=True)
sys.dont_write_bytecode = True


class ApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix="giz-api-")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        cls.base = f"http://127.0.0.1:{port}"
        cls.proc = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--sem-janela",
                                     "--porta", str(port), "--dados", cls.temp.name],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                cls.token = json.loads((Path(cls.temp.name) / ".agente" / "conexao.json").read_text(encoding="utf-8"))["token"]
                urllib.request.urlopen(cls.base + "/api/info", timeout=1).read()
                return
            except (OSError, ValueError):
                time.sleep(.1)
        cls.proc.terminate(); cls.proc.wait(); cls.temp.cleanup()
        raise RuntimeError("Servidor temporário não abriu")

    @classmethod
    def tearDownClass(cls):
        try:
            cls.request("/api/sair", "POST", {})
            cls.proc.wait(timeout=10)
        finally:
            if cls.proc.poll() is None:
                cls.proc.terminate(); cls.proc.wait()
            cls.temp.cleanup()

    @classmethod
    def request(cls, path, method="GET", data=None, headers=None):
        h = {"X-Lousa": cls.token, "Content-Type": "application/json"}
        if headers: h.update(headers)
        body = json.dumps(data).encode() if data is not None else None
        req = urllib.request.Request(cls.base + path, data=body, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                raw = e.read()
                try: body = json.loads(raw)
                except ValueError: body = raw.decode("utf-8", errors="replace")
                return e.code, body

    def create(self, bid):
        code, data = self.request("/api/boards/" + bid, "PUT", {"board": {"title": "Original", "items": []}})
        self.assertEqual(code, 200)
        self.assertEqual(data["revision"], 1)
        return self.request("/api/boards/" + bid)[1]

    def test_stale_window_cannot_overwrite(self):
        first = self.create("conflict")
        stale = dict(first)
        first["title"] = "Primeira janela"
        self.assertEqual(self.request("/api/boards/conflict", "PUT", {"board": first})[0], 200)
        stale["title"] = "Segunda janela antiga"
        self.assertEqual(self.request("/api/boards/conflict", "PUT", {"board": stale})[0], 412)
        self.assertEqual(self.request("/api/boards/conflict")[1]["title"], "Primeira janela")

    def test_current_revision_can_save_again(self):
        board = self.create("current")
        board["title"] = "Nova edição"
        code, saved = self.request("/api/boards/current", "PUT", {"board": board})
        self.assertEqual((code, saved["revision"]), (200, 2))

    def test_mover_pela_galeria_nao_da_conflito_no_quadro_aberto(self):
        aberto = self.create("folder")   # o quadro aberto numa janela, antes de ser movido em outra
        self.assertEqual(self.request("/api/folder/folder", "PUT", {"folder": "Disciplina"})[0], 200)
        aberto["items"] = [{"type": "text", "id": "t1"}]
        code, r = self.request("/api/boards/folder", "PUT", {"board": aberto})
        self.assertEqual(code, 200)
        self.assertEqual((r["folder"], r["meta"]), ("Disciplina", 1))
        salvo = self.request("/api/boards/folder")[1]
        self.assertEqual((salvo["folder"], len(salvo["items"])), ("Disciplina", 1))

    def test_renomear_pela_galeria_nao_da_conflito_e_o_nome_fica(self):
        aberto = self.create("renomear")
        code, r = self.request("/api/folder/renomear", "PUT", {"title": "  Aula de MHS  "})
        self.assertEqual((code, r["title"]), (200, "Aula de MHS"))
        self.assertEqual(self.request("/api/boards/renomear")[1]["_rev"], aberto["_rev"])   # revisão não muda
        code, r = self.request("/api/boards/renomear", "PUT", {"board": aberto, "title": aberto.get("title")})
        self.assertEqual((code, r["title"]), (200, "Aula de MHS"))
        aberto["_rev"], aberto["_meta"], aberto["title"] = r["revision"], r["meta"], "Nome dado no quadro"
        code, r = self.request("/api/boards/renomear", "PUT", {"board": aberto, "title": aberto["title"]})
        self.assertEqual((code, r["title"]), (200, "Nome dado no quadro"))   # depois de sincronizar, vale o do quadro
        self.assertEqual(self.request("/api/folder/renomear", "PUT", {"title": "   "})[0], 400)

    def test_edicao_de_verdade_em_outra_janela_ainda_da_conflito(self):
        stale = self.create("edita")
        outra = dict(stale, items=[{"type": "text", "id": "x"}])
        self.assertEqual(self.request("/api/boards/edita", "PUT", {"board": outra})[0], 200)
        self.assertEqual(self.request("/api/folder/edita", "PUT", {"folder": "Disciplina"})[0], 200)
        self.assertEqual(self.request("/api/boards/edita", "PUT", {"board": stale})[0], 412)

    def test_invalid_revision(self):
        for rev in [-1, True, "1", 1.5, None]:
            with self.subTest(rev=rev):
                self.assertEqual(self.request("/api/boards/bad", "PUT", {"board": {"items": []}, "revision": rev})[0], 400)

    def test_missing_revision_cannot_overwrite_new_format(self):
        self.create("legacy-write")
        self.assertEqual(self.request("/api/boards/legacy-write", "PUT", {"board": {"items": []}})[0], 412)

    def test_legacy_file_migrates_on_first_save(self):
        (Path(self.temp.name) / "legacy.json").write_text('{"items":[],"title":"Antigo"}', encoding="utf-8")
        b = self.request("/api/boards/legacy")[1]
        self.assertEqual(self.request("/api/boards/legacy", "PUT", {"board": b})[1]["revision"], 1)

    def test_pdf_recusa_dimensoes_invalidas_antes_de_montar(self):
        import base64
        jpeg = base64.b64encode(bytes.fromhex("ffd8ffe000104a46494600010100000100010000ffd9")).decode()
        pagina = {"w": 72, "h": 72, "pw": 1, "ph": 1, "jpeg": "data:image/jpeg;base64," + jpeg}
        def enviar(pg):
            conn = http.client.HTTPConnection("127.0.0.1", int(self.base.rsplit(":", 1)[1]), timeout=5)
            try:
                conn.request("POST", "/api/pdf", json.dumps({"pages": [pg]}),
                             {"X-Lousa": self.token, "Content-Type": "application/json"})
                resposta = conn.getresponse()
                return resposta.status, resposta.headers["Content-Type"], resposta.read()
            finally:
                conn.close()
        code, tipo, pdf = enviar(pagina)
        self.assertEqual(code, 200)
        self.assertEqual(tipo, "application/pdf")
        self.assertTrue(pdf.startswith(b"%PDF-1.4"))
        self.assertIn(b"/MediaBox [0 0 72.00 72.00]", pdf)
        for campo in ("w", "h", "pw", "ph"):
            for valor in ("NaN", "Infinity", "-Infinity", float("nan"), float("inf"), -1, 0, 100001, True, None):
                with self.subTest(campo=campo, valor=valor):
                    code, _, erro = enviar({**pagina, campo: valor})
                    self.assertEqual(code, 400, "dimensões inválidas não podem produzir PDF")
                    self.assertIn("dimens", json.loads(erro)["erro"])
        for campo in ("pw", "ph"):
            with self.subTest(campo=campo, valor=1.5):
                self.assertEqual(enviar({**pagina, campo: 1.5})[0], 400)

    def test_delete_and_restore(self):
        self.create("trash")
        code, deleted = self.request("/api/boards/trash", "DELETE")
        self.assertEqual(code, 200)
        self.assertEqual(self.request("/api/boards/trash")[0], 404)
        self.assertEqual(self.request("/api/lixeira/restaurar", "POST", {"nome": deleted["lixeira"]})[0], 200)
        self.assertEqual(self.request("/api/boards/trash")[0], 200)

    def test_envio_http_curto_nao_grava_mesmo_com_json_completo(self):
        self.create("controleEnvio")
        corpo = json.dumps({"board": {"title": "Envio interrompido", "items": []}, "revision": 0}).encode()
        porta = int(self.base.rsplit(":", 1)[1])
        conn = http.client.HTTPConnection("127.0.0.1", porta, timeout=5)
        try:
            conn.request("PUT", "/api/boards/interrompido", corpo,
                         {"X-Lousa": self.token, "Content-Length": str(len(corpo) + 8)})
            conn.sock.shutdown(socket.SHUT_WR)
            resposta = conn.getresponse()
            status, erro = resposta.status, resposta.read()
        finally:
            conn.close()
        self.assertIn(status, (400, 408, None), "envio incompleto deve ser recusado")
        self.assertFalse((Path(self.temp.name) / "interrompido.json").exists())
        self.assertEqual(status, 400)
        self.assertIn("interrompido", json.loads(erro)["erro"])
        self.assertEqual(self.request("/api/ping")[0], 200)

    def test_token_nao_ascii_devolve_erro_http_sem_gravar(self):
        self.create("controleToken")
        code, _ = self.request("/api/boards/negado", "PUT",
                               {"board": {"title": "Negado", "items": []}, "revision": 0},
                               {"X-Lousa": "errado"})
        self.assertEqual(code, 409)
        for token in ("é", "ÿ"):
            with self.subTest(token=token):
                code, _ = self.request("/api/boards/negado", "PUT",
                                       {"board": {"title": "Negado", "items": []}, "revision": 0},
                                       {"X-Lousa": token})
                self.assertIn(code, (400, 401, 403, 409))
                self.assertFalse((Path(self.temp.name) / "negado.json").exists())
                self.assertEqual(self.request("/api/ping")[0], 200)
        porta = int(self.base.rsplit(":", 1)[1])
        for headers in ({"X-Lousa": "é"}, {"X-Lousa": "", "Cookie": f'giz{porta}="é"'}):
            with self.subTest(headers=headers):
                self.assertEqual(self.request("/api/boards", headers=headers)[0], 401)

    def test_security_guards(self):
        self.assertEqual(self.request("/api/info", headers={"Host": "externo.invalid"})[0], 403)
        self.assertEqual(self.request("/api/boards/a", "PUT", {"board": {"items": []}}, {"X-Lousa": ""})[0], 409)
        self.assertEqual(self.request("/api/boards/a", "PUT", {"board": {"items": []}}, {"Origin": "https://externo.invalid"})[0], 403)
        self.assertEqual(self.request("/api/boards/..%2Fserver")[0], 400)
        self.assertEqual(self.request("/api/boards/nan", "PUT", {"board": {"items": [], "value": float("nan")}})[0], 400)

    def test_ids_nunca_saem_da_pasta_de_dados(self):
        # ataques de caminho em todas as rotas que montam nome de arquivo com o que vem do pedido
        dados = Path(self.temp.name)
        antes = {p.name for p in dados.iterdir()}
        maus = ["..%2Fserver", "../server", "..%5Cserver", "..\\server", "C:server", "C:%5Cfora", "%2E%2E", "..",
                "nul", "CON", "a/b", "%00x", "x%0A", "a.json"]
        for bid in maus:
            with self.subTest(rota="boards", bid=bid):
                self.assertEqual(self.request("/api/boards/" + bid)[0], 400)
                self.assertEqual(self.request("/api/boards/" + bid, "PUT", {"board": {"items": []}})[0], 400)
                self.assertEqual(self.request("/api/boards/" + bid, "DELETE")[0], 400)
                self.assertEqual(self.request("/api/thumbs/" + bid, "PUT", {"thumb": "data:image/png;base64,AA=="})[0], 400)
                self.assertEqual(self.request("/api/folder/" + bid, "PUT", {"folder": "x"})[0], 400)
        for rota in ["/thumbs/..%2Fserver.png", "/thumbs/nul.png", "/assets/../server.py", "/assets/..%2Fserver.py",
                     "/api/lixeira/..%2Fx_20260101-000000.png", "/../server.py", "/%2E%2E/server.py",
                     "/thumbs/con.png", "/thumbs/C:%5Cfora.png", "/api/lixeira/con.png",
                     "/api/pdf-pendente/..%2F..%2Fserver", "/api/pdf-pendente/" + "a" * 40 + "%2F..%2Fx",
                     "/api/pdf-pendente/C:%5Cfora"]:
            with self.subTest(rota=rota):
                self.assertEqual(self.request(rota)[0], 404)
        for rota in ["/api/pdf-pendente/..%2F..%2Fserver.py", "/api/pdf-pendente/C:%5Cfora"]:   # apagar: nunca
            with self.subTest(apagar=rota):
                self.assertEqual(self.request(rota, "DELETE"), (200, {"apagado": False}))
        # arquivos da página: a biblioteca padrão descarta o pedaço com ".." ou "\" e cai na própria pasta app/
        porta = int(self.base.rsplit(":", 1)[1])
        for rota in ["/..%5Cserver.py", "/js%5C..%5C..%5Cserver.py", "/C:%5Cwindows%5Cwin.ini", "/C:/windows/win.ini"]:
            with self.subTest(rota=rota):
                c = http.client.HTTPConnection("127.0.0.1", porta, timeout=10)
                c.request("GET", rota)
                r = c.getresponse()
                corpo = r.read()
                c.close()
                self.assertIn(r.status, (301, 404))   # 301 = "pasta app/, acrescente a barra"
                self.assertNotIn(b"SimpleHTTPRequestHandler", corpo)
        for nome in ["../x_20260101-000000", "..\\x_20260101-000000", "C:x_20260101-000000", "x_20260101-000000\n",
                     "x_20260101-000000/../../y", 7, None]:
            with self.subTest(restaurar=nome):
                self.assertEqual(self.request("/api/lixeira/restaurar", "POST", {"nome": nome})[0], 400)
        self.assertEqual({p.name for p in dados.iterdir()}, antes)   # nada gravado nem movido
        for fora in ["server.json", "server.png", "fora.json", "y.json"]:   # nem ao lado da pasta de dados
            self.assertFalse((dados.parent / fora).exists(), fora)

    def test_restaurar_nome_reservado_volta_com_outro_id(self):
        # um "con_..." só chega à lixeira posto à mão; restaurar não grava "con.json" (dispositivo no Windows 10)
        lixeira = Path(self.temp.name) / "lixeira"
        lixeira.mkdir(exist_ok=True)
        (lixeira / "con_20261125-101010.json").write_text('{"title": "Reservado", "items": []}', encoding="utf-8")
        code, r = self.request("/api/lixeira/restaurar", "POST", {"nome": "con_20261125-101010"})
        self.assertEqual(code, 200, r)
        self.assertTrue(r["renomeado"])
        self.assertRegex(r["id"], r"^con-[0-9a-f]{8}\Z")
        self.assertTrue((Path(self.temp.name) / f"{r['id']}.json").is_file())
        self.request("/api/boards/" + r["id"], "DELETE")

    def test_corrupt_existing_file_is_not_overwritten(self):
        path = Path(self.temp.name) / "corrupt.json"
        path.write_text("{incompleto", encoding="utf-8")
        self.assertEqual(self.request("/api/boards/corrupt", "PUT", {"board": {"items": []}})[0], 500)
        self.assertEqual(path.read_text(encoding="utf-8"), "{incompleto")

    def test_many_simultaneous_requests_are_all_answered(self):
        # a galeria carrega um arquivo por disciplina ao mesmo tempo: nenhum pedido pode ser recusado
        spec = importlib.util.spec_from_file_location("servidor_fila", ROOT / "server.py")
        srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(srv)
        self.assertGreaterEqual(srv.Servidor.request_queue_size, 64)
        nomes = sorted(p.name for p in (ROOT / "app/js/especiais").glob("*.js"))
        self.assertGreaterEqual(len(nomes), 20)
        socks = []
        try:
            host, port = self.base.rsplit("/", 1)[1].split(":")
            for nome in nomes * 2:
                s = socket.create_connection((host, int(port)), timeout=10)
                s.sendall(f"GET /js/especiais/{nome} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n".encode())
                socks.append(s)
            for s in socks:
                linha = s.makefile("rb").readline()
                self.assertIn(b" 200 ", linha)
        finally:
            for s in socks: s.close()


# canal dos agentes de IA (rotas /api/agente/*) e o servidor MCP por stdio, num servidor temporário próprio

    # ---- acesso por conta do Windows (29/10/2026) ----
    def _cru(self, path, method="GET", data=None, headers=None):
        req = urllib.request.Request(self.base + path, method=method, headers=headers or {},
                                     data=json.dumps(data).encode() if data is not None else None)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, r.read(), r.headers
        except urllib.error.HTTPError as e:
            with e:
                return e.code, e.read(), e.headers

    def test_sem_codigo_nenhum_quadro_sai(self):
        self.request("/api/boards/privado1", "PUT", {"board": {"title": "Diário de classe", "items": []}, "revision": 0})
        for rota in ["/api/boards", "/api/boards/privado1", "/api/prefs", "/api/lixeira", "/thumbs/privado1.png",
                     "/assets/" + "a" * 40 + ".png", "/api/pacote"]:
            with self.subTest(rota=rota):
                status, corpo, _ = self._cru(rota)
                self.assertEqual(status, 401)
                self.assertNotIn("Diário".encode(), corpo)

    def test_imagem_guardada_vem_com_os_cabecalhos_de_protecao(self):
        # auditoria de 29/10/2026: /assets/ saía sem os cabeçalhos das outras respostas (só o cache longo é diferente)
        png = bytes.fromhex("89504e470d0a1a0a") + os.urandom(64)
        req = urllib.request.Request(self.base + "/api/assets", data=png, method="POST",
                                     headers={"X-Lousa": self.token, "Content-Type": "image/png"})
        with urllib.request.urlopen(req, timeout=5) as r:
            url = json.loads(r.read())["url"]
        with urllib.request.urlopen(urllib.request.Request(self.base + url, headers={"X-Lousa": self.token}), timeout=5) as r:
            self.assertEqual(r.read(), png)
            h = r.headers
        self.assertEqual(h["X-Content-Type-Options"], "nosniff")
        self.assertEqual(h["X-Frame-Options"], "DENY")
        self.assertEqual(h["Cross-Origin-Resource-Policy"], "same-origin")
        self.assertIn("default-src 'self'", h["Content-Security-Policy"])
        self.assertEqual(h.get_all("Cache-Control"), ["max-age=31536000, immutable"])   # um só, o da imagem

    def test_info_publica_nao_entrega_codigo_nem_pasta(self):
        status, corpo, _ = self._cru("/api/info")
        info = json.loads(corpo)
        self.assertEqual((status, info["app"]), (200, "giz-livre"))
        self.assertNotIn("token", info); self.assertNotIn("dados", info)
        self.assertEqual(self.request("/api/info")[1]["token"], self.token)   # com o código: completo

    def test_chave_de_abertura_vira_cookie_e_vale_uma_vez(self):
        k = self.request("/api/chave", "POST", {})[1]["k"]
        status, corpo, cab = self._cru("/api/sessao", "POST", {"k": k}, {"Content-Type": "application/json"})
        self.assertEqual((status, json.loads(corpo)["token"]), (200, self.token))
        biscoito = cab["Set-Cookie"]
        self.assertIn("HttpOnly", biscoito); self.assertIn("SameSite=Strict", biscoito)
        par = biscoito.split(";")[0]
        self.assertEqual(self._cru("/api/boards", headers={"Cookie": par})[0], 200)   # imagens e listas com o cookie
        self.assertEqual(self._cru("/api/sessao", "POST", {"k": k}, {"Content-Type": "application/json"})[0], 401)
        self.assertEqual(self._cru("/api/sessao", "POST", {"k": "inventada"}, {"Content-Type": "application/json"})[0], 401)
        k2 = self.request("/api/chave", "POST", {})[1]["k"]
        self.assertEqual(self._cru("/api/sessao", "POST", {"k": k2}, {"Origin": "https://exemplo.com",
                                                                        "Content-Type": "application/json"})[0], 403)
        self.assertEqual(self._cru("/api/boards", headers={"Cookie": "giz1=" + self.token})[0], 401)   # cookie de outra porta
        self.assertEqual(self._cru("/api/chave", "POST", {})[0], 409)   # chave nova só com o código

    def test_arquivo_de_conexao_tem_porta_e_codigo(self):
        con = json.loads((Path(self.temp.name) / ".agente" / "conexao.json").read_text(encoding="utf-8"))
        self.assertEqual((con["porta"], con["token"]), (int(self.base.rsplit(":", 1)[1]), self.token))

    def test_pacote_pede_token_e_vai_e_volta(self):
        status, _ = self.request("/api/boards/levar1", "PUT", {"board": {"title": "Levar", "items": []}, "revision": 0})
        self.assertEqual(status, 200)
        req = urllib.request.Request(self.base + "/api/pacote")
        with self.assertRaises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(req, timeout=10)
        self.assertEqual(e.exception.code, 401)   # sem o código desta conta, nada sai
        req = urllib.request.Request(self.base + "/api/pacote", headers={"X-Lousa": self.token})
        with urllib.request.urlopen(req, timeout=30) as r:
            zipado = r.read()
            total = json.loads(r.headers["X-Pacote-Resumo"])["quadros"]
            self.assertGreaterEqual(total, 1)
        req = urllib.request.Request(self.base + "/api/pacote", data=zipado, method="POST",
                                     headers={"X-Lousa": self.token, "Content-Type": "application/zip"})
        with urllib.request.urlopen(req, timeout=30) as r:
            self.assertEqual(json.loads(r.read())["iguais"], total)   # tudo já existe: nada se repete
        status, info = self.request("/api/info")
        self.assertIn("onedrive", info)


class AgenteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix="giz-agente-")
        cls.dados = Path(cls.temp.name)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            cls.port = sock.getsockname()[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        # F6, parte 5: o PDF exportado vai para dentro da pasta do teste, nunca para os Documentos de verdade
        cls.proc = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--sem-janela",
                                     "--porta", str(cls.port), "--dados", cls.temp.name],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                    env={**os.environ, "GIZ_EXPORTAR_BASE": str(Path(cls.temp.name) / "exportados")})
        for _ in range(100):
            try:
                cls.token = json.loads((Path(cls.temp.name) / ".agente" / "conexao.json").read_text(encoding="utf-8"))["token"]
                urllib.request.urlopen(cls.base + "/api/info", timeout=1).read()
                return
            except (OSError, ValueError):
                time.sleep(.1)
        cls.proc.terminate(); cls.proc.wait(); cls.temp.cleanup()
        raise RuntimeError("Servidor temporário não abriu")

    @classmethod
    def tearDownClass(cls):
        try:
            cls.http("/api/sair", "POST", {}, {"X-Lousa": cls.token})
            cls.proc.wait(timeout=10)
        finally:
            if cls.proc.poll() is None:
                cls.proc.terminate(); cls.proc.wait()
            cls.temp.cleanup()

    @classmethod
    def http(cls, path, method="GET", data=None, headers=None):
        h = {"Content-Type": "application/json", **(headers or {})}
        body = json.dumps(data).encode() if data is not None else None
        req = urllib.request.Request(cls.base + path, data=body, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                raw = e.read()
                try: return e.code, json.loads(raw)
                except ValueError: return e.code, raw.decode("utf-8", errors="replace")

    def pagina(self, path, method="GET", data=None, headers=None):
        return self.http(path, method, data, {"X-Lousa": self.token, **(headers or {})})

    def token_agente(self):
        return (self.dados / ".agente" / "token").read_text(encoding="utf-8").strip()

    def agente(self, path, method="GET", data=None, headers=None):
        return self.http("/api/agente/" + path, method, data, {"X-Agente": self.token_agente(), **(headers or {})})

    def ligar(self, nivel=None):
        corpo = {"ligado": True} if nivel is None else {"ligado": True, "nivel": nivel}
        code, r = self.pagina("/api/agentes", "PUT", corpo)
        self.assertEqual(code, 200, r)
        return r

    def desligar(self):
        self.assertEqual(self.pagina("/api/agentes", "PUT", {"ligado": False})[0], 200)

    def ping(self, quadro, janela="janelaTeste"):
        self.assertEqual(self.pagina("/api/ping", "POST", {"janela": janela, "quadro": quadro})[0], 200)

    def novo_quadro(self, **extra):
        code, r = self.agente("quadros", "POST", {"titulo": "Aula do agente", **extra})
        self.assertEqual(code, 200, r)
        return r["quadro"]

    def itens(self, bid, *pedidos):
        return self.agente(f"quadros/{bid}/itens", "POST", {"itens": list(pedidos)})

    def ler_arquivo(self, bid):
        return json.loads((self.dados / f"{bid}.json").read_text(encoding="utf-8"))

    def tearDown(self):
        self.ping(None)
        self.desligar()

    def test_campo_com_tipo_errado_recusa_sem_derrubar_a_conexao(self):
        self.ligar(2)
        bid = self.novo_quadro()
        for pedido in ({"tipo": "texto", "texto": "Oi", "alinhamento": ["x"]}, {"tipo": "forma", "forma": ["x"]}):
            with self.subTest(pedido=pedido):
                code, r = self.itens(bid, pedido)
                self.assertEqual(code, 400, r)
        code, r = self.agente("quadros", "POST", {"titulo": "x", "formato": ["a4"]})
        self.assertEqual(code, 400, r)
        self.assertEqual(self.itens(bid, {"tipo": "texto", "texto": "Oi"})[0], 200)   # o servidor segue no ar

    def test_andamento_da_atualizacao_e_cancelar_sem_nada_em_curso(self):
        # F8: a barra do Sobre lê o andamento; sem atualização em curso, ele diz "parado" e o Cancelar não faz nada
        code, r = self.pagina("/api/atualizacao/progresso")
        self.assertEqual((code, r.get("etapa")), (200, "parado"), r)
        code, r = self.pagina("/api/atualizacao/cancelar", "POST", {})
        self.assertEqual(code, 200, r)
        self.assertFalse(r["ok"])

    def test_atualizar_recusa_com_quadro_aberto_em_outra_janela(self):
        self.ping("quadroDeOutraJanela", janela="outraJanela")
        try:
            code, r = self.pagina("/api/atualizacao/instalar", "POST", {"quadro": "quadroDaqui"})
            self.assertEqual(code, 409, r)
            self.assertIn("outra janela", r["erro"])
        finally:
            self.ping(None, janela="outraJanela")

    def test_desligado_recusa_tudo(self):
        self.desligar()
        self.assertFalse((self.dados / ".agente" / "token").exists())
        for metodo, rota in [("GET", "estado"), ("GET", "quadros"), ("POST", "quadros"), ("GET", "formas")]:
            with self.subTest(rota=rota):
                code, r = self.http("/api/agente/" + rota, metodo, {} if metodo == "POST" else None, {"X-Agente": "0" * 64})
                self.assertEqual(code, 403)
                self.assertIn("desligados", r["erro"])

    def test_ligar_usa_nivel_2_e_desligar_invalida_o_token(self):
        self.assertEqual(self.ligar()["nivel"], 2)
        antigo = self.token_agente()
        self.assertEqual(self.agente("estado")[1]["nivel"], 2)
        self.desligar()
        self.assertEqual(self.http("/api/agente/estado", headers={"X-Agente": antigo})[0], 403)
        self.ligar()
        self.assertNotEqual(self.token_agente(), antigo)
        self.assertEqual(self.http("/api/agente/estado", headers={"X-Agente": antigo})[0], 401)

    def test_token_de_agente_nao_ascii_e_recusado_sem_fechar_conexao(self):
        self.ligar()
        code, _ = self.agente("estado", headers={"X-Agente": "é"})
        self.assertEqual(code, 401)
        self.assertEqual(self.agente("estado")[0], 200)

    def test_tokens_separados_origem_e_host(self):
        self.ligar()
        self.assertEqual(self.http("/api/agente/estado", headers={"X-Agente": "f" * 64})[0], 401)
        self.assertEqual(self.http("/api/agente/estado")[0], 401)
        # o token da página não vale nas rotas do agente, nem o do agente nas da página
        self.assertEqual(self.agente("estado", headers={"X-Lousa": self.token})[0], 403)
        self.assertEqual(self.http("/api/agente/estado", headers={"X-Lousa": self.token})[0], 403)
        self.assertEqual(self.http("/api/boards", headers={"X-Agente": self.token_agente()})[0], 403)
        self.assertEqual(self.http("/api/boards/x", "PUT", {"board": {"items": []}}, {"X-Agente": self.token_agente()})[0], 403)
        self.assertEqual(self.http("/api/agentes", headers={"X-Agente": self.token_agente()})[0], 403)
        # o painel da página exige o token da página
        self.assertEqual(self.http("/api/agentes")[0], 401)
        self.assertEqual(self.http("/api/agentes", "PUT", {"ligado": True})[0], 409)
        # pedido de navegador (Origin / Sec-Fetch-Site) e Host estranho
        self.assertEqual(self.agente("estado", headers={"Origin": f"http://127.0.0.1:{self.port}"})[0], 403)
        self.assertEqual(self.agente("estado", headers={"Sec-Fetch-Site": "cross-site"})[0], 403)
        self.assertEqual(self.agente("estado", headers={"Host": "externo.invalid"})[0], 403)

    def test_niveis(self):
        self.ligar(1)
        self.assertEqual(self.agente("quadros")[0], 200)
        self.assertEqual(self.agente("formas?busca=bequer")[0], 200)
        self.assertEqual(self.agente("quadros", "POST", {"titulo": "x"})[0], 403)
        self.ligar(2)
        bid = self.novo_quadro()
        self.assertEqual(self.itens(bid, {"tipo": "texto", "texto": "Oi"})[0], 200)
        # quadro do professor: nível 2 recusa, nível 3 aceita
        self.assertEqual(self.pagina("/api/boards/prof", "PUT", {"board": {"title": "Professor", "items": []}})[0], 200)
        code, r = self.itens("prof", {"tipo": "texto", "texto": "Oi"})
        self.assertEqual(code, 403)
        self.assertIn("nível 3", r["erro"])
        self.ligar(3)
        self.assertEqual(self.itens("prof", {"tipo": "texto", "texto": "Oi"})[0], 200)
        # F6 (30/11/2026): o nível 4 existe (editar, apagar e trabalhar no quadro aberto); um 5 continua inválido
        self.assertEqual(self.pagina("/api/agentes", "PUT", {"ligado": True, "nivel": 4})[0], 200)
        self.assertEqual(self.agente("estado")[1]["nivel"], 4)
        self.assertEqual(self.pagina("/api/agentes", "PUT", {"ligado": True, "nivel": 5})[0], 400)

    # ---- F6, parte 6 (30/11/2026): o agente no quadro aberto ----
    def pagina_ouvindo(self, responder, janela="janelaTeste"):
        """Faz o papel da página: pergunta na fila uma vez e responde com `responder(comando)`. Devolve a thread e a
        lista onde o comando recebido fica guardado."""
        recebidos = []

        def rodar():
            code, r = self.pagina("/api/agente-vivo/fila", "POST", {"janela": janela})
            cmd = r.get("comando") if isinstance(r, dict) else None
            if not cmd:
                return
            recebidos.append(cmd)
            self.pagina("/api/agente-vivo/resposta", "POST", {"janela": janela, "id": cmd["id"], **responder(cmd)})
        t = threading.Thread(target=rodar, daemon=True)
        t.start()
        for _ in range(50):   # a fila marca a janela como ouvindo assim que ela pergunta
            time.sleep(0.05)
        return t, recebidos

    def test_quadro_aberto_no_nivel_4_vai_para_a_janela(self):
        self.ligar(4)
        bid = self.novo_quadro()
        antes = self.ler_arquivo(bid)
        self.ping(bid)
        # sem a página ouvindo (versão antiga da página): recusa clara
        code, r = self.itens(bid, {"tipo": "texto", "texto": "Oi"})
        self.assertEqual(code, 409)
        self.assertIn("versão antiga da página", r["erro"])
        # a página ouvindo: recebe a diferença, aplica (aqui, só responde) e o agente recebe a revisão dela
        t, recebidos = self.pagina_ouvindo(lambda c: {"ok": True, "revisao": 7})
        code, r = self.itens(bid, {"tipo": "texto", "texto": "Equação da reta"})
        t.join(5)
        self.assertEqual(code, 200, r)
        self.assertTrue(r.get("ao_vivo"))
        self.assertEqual(r["revisao"], 7)
        [cmd] = recebidos
        self.assertEqual(cmd["quadro"], bid)
        m = cmd["mudanca"]
        self.assertEqual((len(m["novos"]), m["mudados"], m["tirados"]), (1, [], []))
        self.assertEqual(m["novos"][0]["text"], "Equação da reta")
        self.assertEqual(self.ler_arquivo(bid)["items"], antes["items"])   # o servidor não gravou: quem grava é a página
        # a página recusa (o professor apresentando, desenhando ou com a IA pausada): o agente recebe o motivo
        t, _ = self.pagina_ouvindo(lambda c: {"ok": False, "erro": "o professor está apresentando"})
        code, r = self.itens(bid, {"tipo": "texto", "texto": "Outro"})
        t.join(5)
        self.assertEqual(code, 409)
        self.assertIn("apresentando", r["erro"])
        # no nível 3, quadro aberto continua recusado, e a mensagem cita o nível 4
        self.ligar(3)
        code, r = self.itens(bid, {"tipo": "texto", "texto": "Oi"})
        self.assertEqual(code, 409)
        self.assertIn("nível 4", r["erro"])
        # só no nível 1 (só ler) a fila da página responde na hora que não há nada para ela; do 2 em diante ela espera
        # comandos, como o PDF da parte 5
        self.ligar(1)
        self.assertEqual(self.pagina("/api/agente-vivo/fila", "POST", {"janela": "janelaTeste"}), (200, {"desligado": True}))
        self.ping(None)

    def test_fila_e_resposta_conferem_o_pedido(self):
        self.ligar(4)
        for corpo in [{}, {"janela": "../x"}, {"janela": 7}]:
            with self.subTest(corpo=corpo):
                self.assertEqual(self.pagina("/api/agente-vivo/fila", "POST", corpo)[0], 400)
        for cid in ["", "zz", "a" * 17, None]:
            with self.subTest(id=cid):
                self.assertEqual(self.pagina("/api/agente-vivo/resposta", "POST", {"janela": "j1", "id": cid, "ok": True})[0], 400)
        # a fila não aceita o token de agente nem pedido sem o token da página
        self.assertEqual(self.http("/api/agente-vivo/fila", "POST", {"janela": "j1"}, {"X-Agente": self.token_agente()})[0], 403)

    # ---- F6, leva 2 (30/11/2026): editar, apagar, páginas, versões (D2) e organizar ----
    def quadro_de_aula(self):
        self.ligar(4)
        bid = self.novo_quadro(formato="s169", paginas=3, pasta="Física")
        code, r = self.itens(bid, {"tipo": "texto", "texto": "Velocidade média", "pagina": 1, "x": 100, "y": 100},
                             {"tipo": "nota", "texto": "Lembrar das unidades", "pagina": 2, "x": 100, "y": 100, "largura": 200},
                             {"tipo": "texto", "texto": "Aceleração", "pagina": 3, "x": 100, "y": 100})
        self.assertEqual(code, 200, r)
        return bid, r["itens_criados"]

    def agente_post(self, bid, rota, corpo):
        return self.agente(f"quadros/{bid}/{rota}", "POST", corpo)

    def test_editar_itens(self):
        bid, (t1, n2, t3) = self.quadro_de_aula()
        passo = 720 + 48
        nota0 = {i["id"]: i for i in self.ler_arquivo(bid)["items"]}[n2]
        code, r = self.agente_post(bid, "editar", {"mudancas": [
            {"id": t1, "pagina": 2, "x": 300, "y": 40, "cor": "#C50F1F"},
            {"id": n2, "largura": 400},
            {"id": t3, "texto": "Aceleração média"}]})
        self.assertEqual(code, 200, r)
        b = {i["id"]: i for i in self.ler_arquivo(bid)["items"]}
        self.assertAlmostEqual(b[t1]["x"], 300); self.assertAlmostEqual(b[t1]["y"], passo + 40)
        self.assertEqual(b[t1]["color"], "#c50f1f")
        self.assertAlmostEqual(b[n2]["w"], 400)   # só a largura: a altura acompanha (a mesma proporção)
        self.assertAlmostEqual(b[n2]["h"] / b[n2]["w"], nota0["h"] / nota0["w"])
        self.assertEqual(b[t3]["text"], "Aceleração média")
        # só a página: o mesmo lugar, na outra página
        self.assertEqual(self.agente_post(bid, "editar", {"mudancas": [{"id": t3, "pagina": 1}]})[0], 200)
        self.assertAlmostEqual({i["id"]: i for i in self.ler_arquivo(bid)["items"]}[t3]["y"], 100)
        # recusas: tudo ou nada
        antes = self.ler_arquivo(bid)["items"]
        for corpo, msg in [({"mudancas": [{"id": t1, "x": 10}, {"id": "naoexiste", "x": 1}]}, "não existe"),
                           ({"mudancas": [{"id": t1, "cor": "vermelho"}]}, "#rrggbb"),
                           ({"mudancas": [{"id": n2, "zoom": 2}]}, "use x, y"),
                           ({"mudancas": []}, "mudancas"),
                           ({"mudancas": [{"id": t1, "x": 1e9}]}, "entre")]:
            with self.subTest(msg=msg):
                code, r = self.agente_post(bid, "editar", corpo)
                self.assertIn(code, (400, 404))
                self.assertIn(msg, r["erro"])
        self.assertEqual(self.ler_arquivo(bid)["items"], antes)
        # o que o professor travou (cadeado) e o fundo de página importada ficam de fora
        b = self.ler_arquivo(bid)
        b["items"][0]["travado"] = True
        b["items"].append({"id": "fundo1", "type": "image", "locked": True, "src": "/assets/" + "a" * 40 + ".png", "x": 0, "y": 0, "w": 1280, "h": 720})
        (self.dados / f"{bid}.json").write_text(json.dumps(b), encoding="utf-8")
        for mid, msg in [(b["items"][0]["id"], "travado"), ("fundo1", "fundo de uma página")]:
            with self.subTest(item=mid):
                code, r = self.agente_post(bid, "editar", {"mudancas": [{"id": mid, "x": 5}]})
                self.assertEqual(code, 400)
                self.assertIn(msg, r["erro"])
        # no nível 3, editar não vale (D1)
        self.ligar(3)
        code, r = self.agente_post(bid, "editar", {"mudancas": [{"id": n2, "x": 5}]})
        self.assertEqual(code, 403)
        self.assertIn("nível 4", r["erro"])

    def test_apagar_itens_e_versoes(self):
        bid, (t1, n2, t3) = self.quadro_de_aula()
        code, r = self.agente_post(bid, "apagar_itens", {"ids": [t1, "naoexiste"]})
        self.assertEqual(code, 404)
        self.assertEqual(len(self.ler_arquivo(bid)["items"]), 3)   # nada saiu
        code, r = self.agente_post(bid, "apagar_itens", {"ids": [t1, n2]})
        self.assertEqual((code, r.get("itens_apagados")), (200, 2), r)
        self.assertEqual([i["id"] for i in self.ler_arquivo(bid)["items"]], [t3])
        # D2: as versões de antes estão guardadas e a galeria vê
        code, vs = self.pagina(f"/api/versoes-ia/{bid}")
        self.assertEqual(code, 200)
        self.assertGreaterEqual(len(vs), 2)   # antes dos itens e antes de apagar
        self.assertEqual(vs[0]["itens"], 3)   # a mais nova: logo antes de apagar
        self.assertEqual(self.pagina("/api/boards")[1][0].get("versoes_ia") if self.pagina("/api/boards")[1][0]["id"] == bid else
                         next(b for b in self.pagina("/api/boards")[1] if b["id"] == bid).get("versoes_ia"), len(vs))
        # voltar à versão de antes de apagar: os 3 voltam; o estado de agora vira versão também
        code, r = self.pagina(f"/api/versoes-ia/{bid}", "POST", {"nome": vs[0]["nome"]})
        self.assertEqual(code, 200, r)
        self.assertEqual(len(self.ler_arquivo(bid)["items"]), 3)
        self.assertEqual(len(self.pagina(f"/api/versoes-ia/{bid}")[1]), len(vs) + 1)
        for nome in ["../x", "123", None, "1" * 13 + ".json"]:
            with self.subTest(nome=nome):
                self.assertIn(self.pagina(f"/api/versoes-ia/{bid}", "POST", {"nome": nome})[0], (400, 404))
        # quadro aberto: não volta (feche primeiro)
        self.ping(bid)
        self.assertEqual(self.pagina(f"/api/versoes-ia/{bid}", "POST", {"nome": vs[0]["nome"]})[0], 409)
        self.ping(None)
        self.assertEqual(self.pagina("/api/versoes-ia/..%2Fx")[0], 400)

    def test_versoes_guardam_so_as_20_mais_novas(self):
        bid, (t1, n2, t3) = self.quadro_de_aula()
        for k in range(23):
            self.assertEqual(self.agente_post(bid, "editar", {"mudancas": [{"id": t1, "x": 100 + k}]})[0], 200)
        self.assertEqual(len(self.pagina(f"/api/versoes-ia/{bid}")[1]), 20)

    def test_mexer_paginas_e_marcadores_seguem(self):
        bid, (t1, n2, t3) = self.quadro_de_aula()
        passo = 720 + 48
        b = self.ler_arquivo(bid)
        b["marcadores"] = [{"id": "m3", "nome": "Página 3", "cx": 640, "cy": 2 * passo + 100, "w": 800, "pagina": 3}]
        (self.dados / f"{bid}.json").write_text(json.dumps(b), encoding="utf-8")
        pg = lambda: {i.get("text"): int((i["y"] + 1) // passo) + 1 for i in self.ler_arquivo(bid)["items"] if i.get("type") in ("text", "note")}
        # duplicar a página 1: a cópia na 2, o resto desce
        code, r = self.agente_post(bid, "mexer_paginas", {"acao": "duplicar", "pagina": 1})
        self.assertEqual((code, r["paginas"]), (200, 4), r)
        itens = self.ler_arquivo(bid)["items"]
        copias = [i for i in itens if i.get("text") == "Velocidade média"]
        self.assertEqual(len(copias), 2)
        self.assertEqual(len({i["id"] for i in itens}), len(itens))   # ids novos
        self.assertEqual(pg()["Aceleração"], 4)
        self.assertEqual(self.ler_arquivo(bid)["marcadores"][0]["pagina"], 4)
        # mover a 4 (Aceleração) para a 1
        self.assertEqual(self.agente_post(bid, "mexer_paginas", {"acao": "mover", "pagina": 4, "para": 1})[0], 200)
        self.assertEqual(pg()["Aceleração"], 1)
        self.assertEqual(self.ler_arquivo(bid)["marcadores"][0]["pagina"], 1)
        # apagar a 1: a Aceleração e o marcador dela saem; o resto sobe
        code, r = self.agente_post(bid, "mexer_paginas", {"acao": "apagar", "pagina": 1})
        self.assertEqual((code, r["paginas"]), (200, 3), r)
        self.assertNotIn("Aceleração", pg())
        self.assertNotIn("marcadores", self.ler_arquivo(bid))
        for corpo in [{"acao": "pular", "pagina": 1}, {"acao": "apagar", "pagina": 9}, {"acao": "mover", "pagina": 1}]:
            with self.subTest(corpo=corpo):
                self.assertEqual(self.agente_post(bid, "mexer_paginas", corpo)[0], 400)

    def test_organizar_pasta_duplicar_e_procurar(self):
        bid, (t1, n2, t3) = self.quadro_de_aula()
        self.ligar(2)   # organizar vale no nível 2, nos quadros do agente
        code, r = self.agente_post(bid, "pasta", {"pasta": "Cinemática"})
        self.assertEqual((code, r.get("pasta")), (200, "Cinemática"), r)
        self.assertEqual(self.ler_arquivo(bid)["folder"], "Cinemática")
        self.assertEqual(self.agente_post(bid, "pasta", {"pasta": ""})[1]["pasta"], "")
        self.assertNotIn("folder", self.ler_arquivo(bid))
        code, r = self.agente_post(bid, "duplicar", {})
        self.assertEqual(code, 200, r)
        id_copia = r["quadro"]
        copia = self.ler_arquivo(id_copia)
        self.assertTrue(copia["title"].endswith("(cópia)"))
        self.assertEqual(copia["criado_por"], "agente")
        self.assertFalse({i["id"] for i in copia["items"]} & {t1, n2, t3})
        self.assertEqual(len(copia["items"]), 3)
        code, r = self.agente("procurar?texto=aceleracao")   # sem acento acha "Aceleração"
        self.assertEqual(code, 200, r)
        self.assertLessEqual({bid, id_copia}, {a["quadro"] for a in r["achados"]})   # o quadro e a cópia dele (outros testes também têm)
        self.assertTrue(any(a["quadro"] == bid and a["pagina"] == 3 and "Aceleração" in a["trecho"] for a in r["achados"]), r)
        self.assertEqual(self.agente("procurar?texto=a")[0], 400)

    # ---- F6, leva 3 (30/11/2026): tipos novos, esconder, marcar e exportar PDF ----
    def cru(self, caminho, dados, cabecalho):
        req = urllib.request.Request(self.base + caminho, data=dados, method="POST", headers={**cabecalho, "Content-Type": "application/octet-stream"})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.loads(e.read() or b"{}")

    def test_tipos_novos_de_item(self):
        self.ligar(2)
        bid = self.novo_quadro(formato="s169", paginas=2)
        passo = 720 + 48
        code, r = self.itens(bid, {"tipo": "tabela", "linhas": [["Grandeza", "Símbolo", "Unidade"], ["Força", "F", "N"]],
                                   "cabecalho": True, "pagina": 1, "x": 100, "y": 100, "largura": 600})
        self.assertEqual(code, 200, r)
        tab = [i for i in self.ler_arquivo(bid)["items"] if i["id"] in r["itens_criados"]]
        self.assertEqual(len({i["grp"] for i in tab}), 1)   # tudo agrupado
        self.assertEqual(sum(1 for i in tab if i["type"] == "shape" and i["kind"] == "rect"), 1)
        self.assertEqual(sum(1 for i in tab if i["type"] == "shape" and i["kind"] == "line"), 1 + 2)   # 1 horizontal, 2 verticais
        textos = [i for i in tab if i["type"] == "text"]
        self.assertEqual([t["text"] for t in textos], ["Grandeza", "Símbolo", "Unidade", "Força", "F", "N"])
        self.assertTrue(all(t.get("b") for t in textos[:3]) and not any(t.get("b") for t in textos[3:]))
        # seta ligando dois itens: sai da borda de um e chega na borda do outro
        code, r = self.itens(bid, {"tipo": "texto", "texto": "Causa", "pagina": 2, "x": 100, "y": 100, "largura": 200},
                             {"tipo": "texto", "texto": "Efeito", "pagina": 2, "x": 700, "y": 100, "largura": 200})
        a, b = r["itens_criados"]
        code, r = self.itens(bid, {"tipo": "seta", "de": a, "para": b})
        self.assertEqual(code, 200, r)
        seta = next(i for i in self.ler_arquivo(bid)["items"] if i["id"] == r["itens_criados"][0])
        self.assertEqual((seta["type"], seta["kind"]), ("shape", "arrow"))
        self.assertGreaterEqual(seta["x1"], 300); self.assertLessEqual(seta["x2"], 700)
        self.assertEqual(self.itens(bid, {"tipo": "seta", "de": a, "para": "naoexiste"})[0], 404)
        # traço livre, contando da página 2
        code, r = self.itens(bid, {"tipo": "traco", "pagina": 2, "pontos": [[10, 10], [50, 60], [90, 10]], "cor": "#107c10"})
        tr = next(i for i in self.ler_arquivo(bid)["items"] if i["id"] == r["itens_criados"][0])
        self.assertEqual((tr["type"], tr["pts"][:3]), ("stroke", [10, passo + 10, 0.5]))
        # números: o próximo da página (regra do D13), letras contam à parte, n escolhido vale
        code, r = self.itens(bid, {"tipo": "numero", "pagina": 1, "x": 50, "y": 50}, {"tipo": "numero", "pagina": 1, "x": 100, "y": 50},
                             {"tipo": "numero", "pagina": 1, "x": 150, "y": 50, "letras": True}, {"tipo": "numero", "pagina": 1, "x": 200, "y": 50, "n": 7, "tamanho": "GG"})
        self.assertEqual(code, 200, r)
        nums = [i for i in self.ler_arquivo(bid)["items"] if i.get("gera") == "numero"]
        self.assertEqual([(i["carimbo"]["n"], i["carimbo"]["letras"]) for i in nums], [(1, False), (2, False), (1, True), (7, False)])
        self.assertEqual((nums[3]["w"], nums[3]["x"] + nums[3]["w"] / 2), (92, 200))   # GG, centrado no x pedido
        code, r = self.itens(bid, {"tipo": "numero", "pagina": 1, "x": 1, "y": 1})
        self.assertEqual(next(i for i in self.ler_arquivo(bid)["items"] if i["id"] == r["itens_criados"][0])["carimbo"]["n"], 8)
        self.assertEqual(self.itens(bid, {"tipo": "numero", "tamanho": "XL"})[0], 400)
        # imagem: o arquivo vai antes (rota imagem) e o item usa o endereço devolvido
        png = ImportarAgenteTests.PNG[:16] + (40).to_bytes(4, "big") + (20).to_bytes(4, "big") + ImportarAgenteTests.PNG[24:]
        code, im = self.cru("/api/agente/imagem", png, {"X-Agente": self.token_agente()})
        self.assertEqual(code, 200, im)
        self.assertEqual((im["largura"], im["altura"]), (40, 20))
        code, r = self.itens(bid, {"tipo": "imagem", "src": im["src"], "pagina": 2, "x": 10, "y": 300, "largura": 200})
        img = next(i for i in self.ler_arquivo(bid)["items"] if i["id"] == r["itens_criados"][0])
        self.assertEqual((img["src"], img["w"], img["h"]), (im["src"], 200, 100))
        self.assertEqual(self.cru("/api/agente/imagem", b"GIF89a....", {"X-Agente": self.token_agente()})[0], 400)
        for src in ["/assets/../server.py", "/assets/" + "0" * 40 + ".png", "C:/x.png"]:
            with self.subTest(src=src):
                self.assertIn(self.itens(bid, {"tipo": "imagem", "src": src})[0], (400, 404))

    def test_esconder_e_marcar(self):
        bid, (t1, n2, t3) = self.quadro_de_aula()
        code, r = self.agente_post(bid, "esconder", {"ids": [t3, t1]})
        self.assertEqual((code, r.get("escondidos")), (200, 2), r)
        b = {i["id"]: i for i in self.ler_arquivo(bid)["items"]}
        self.assertEqual((b[t3]["revelar"], b[t1]["revelar"]), (1, 2))   # a ordem da lista é a ordem da aula
        self.assertNotIn("revelar", b[n2])
        code, r = self.agente_post(bid, "esconder", {"ids": [t1], "mostrar": True})
        self.assertEqual(code, 200, r)
        self.assertNotIn("revelar", {i["id"]: i for i in self.ler_arquivo(bid)["items"]}[t1])
        code, r = self.agente_post(bid, "marcar", {"nome": "Exercício da página 2", "pagina": 2})
        self.assertEqual(code, 200, r)
        [mk] = self.ler_arquivo(bid)["marcadores"]
        self.assertEqual((mk["nome"], mk["pagina"]), ("Exercício da página 2", 2))
        self.ligar(3)
        self.assertEqual(self.agente_post(bid, "esconder", {"ids": [t1]})[0], 403)   # mudar o que existe: nível 4

    def test_exportar_pdf(self):
        bid, _ = self.quadro_de_aula()
        code, r = self.agente_post(bid, "exportar_pdf", {"pasta": "Documentos", "subpasta": "Aulas/Física"})
        self.assertEqual(code, 409)   # sem janela do Giz aberta (D5)
        self.assertIn("Abra o Giz Livre", r["erro"])
        def janela_que_exporta(janela="jpdf"):
            def rodar():
                code, r = self.pagina("/api/agente-vivo/fila", "POST", {"janela": janela})
                cmd = (r or {}).get("comando")
                if not cmd:
                    return
                self.assertEqual((cmd["tipo"], cmd["quadro"]), ("exportar_pdf", bid))
                self.cru(f"/api/agente-vivo/arquivo?id={cmd['id']}", b"%PDF-1.4 teste\n%%EOF", {"X-Lousa": self.token})
                self.pagina("/api/agente-vivo/resposta", "POST", {"janela": janela, "id": cmd["id"], "ok": True})
            t = threading.Thread(target=rodar, daemon=True); t.start(); time.sleep(0.5)
            return t
        destino = self.dados / "exportados" / "Documentos" / "Aulas" / "Física"
        for esperado in ("Aula do agente.pdf", "Aula do agente (2).pdf"):   # nunca sobrescreve
            t = janela_que_exporta()
            code, r = self.agente_post(bid, "exportar_pdf", {"pasta": "Documentos", "subpasta": "Aulas/Física"})
            t.join(5)
            self.assertEqual(code, 200, r)
            self.assertEqual(Path(r["arquivo"]), destino / esperado)
            self.assertTrue((destino / esperado).read_bytes().startswith(b"%PDF-"))
        for corpo, msg in [({"pasta": "Sistema"}, "pasta"), ({"pasta": "Downloads", "subpasta": "../fora"}, "subpasta"),
                           ({"pasta": "Downloads", "subpasta": "C:/Windows"}, "subpasta"), ({"pasta": "Downloads", "subpasta": "con"}, "subpasta")]:
            with self.subTest(corpo=corpo):
                code, r = self.agente_post(bid, "exportar_pdf", corpo)
                self.assertEqual(code, 400)
                self.assertIn(msg, r["erro"])
        self.assertFalse((self.dados / "fora").exists())

    def test_pergunta_na_apresentacao_fica_gravada(self):
        self.ligar(4)
        self.assertFalse(self.pagina("/api/agentes")[1]["apresentacao"])   # desligada de fábrica (D4)
        self.assertEqual(self.pagina("/api/agentes", "PUT", {"ligado": True, "nivel": 4, "apresentacao": True})[0], 200)
        self.assertTrue(self.pagina("/api/agentes")[1]["apresentacao"])
        self.assertEqual(self.pagina("/api/agentes", "PUT", {"ligado": True, "nivel": 4, "apresentacao": "sim"})[0], 400)
        self.assertEqual(self.pagina("/api/agentes", "PUT", {"ligado": True, "nivel": 4, "apresentacao": False})[0], 200)
        self.assertFalse(self.pagina("/api/agentes")[1]["apresentacao"])

    def test_quadro_completo_e_fluxo_de_caderno(self):
        self.ligar()
        bid = self.novo_quadro(formato="a4", paginas=2, pasta="Química", fundo={"padrao": "lines"})
        b = self.ler_arquivo(bid)
        self.assertEqual((b["layout"]["count"], b["layout"]["w"], b["folder"], b["background"]["pattern"]), (2, 794, "Química", "lines"))
        self.assertEqual((b["criado_por"], b["_rev"]), ("agente", 1))
        code, r = self.itens(bid, {"tipo": "texto", "texto": "Equilíbrio químico", "tamanho": 44, "negrito": True},
                             {"tipo": "texto", "texto": "Constante de equilíbrio\nem função das concentrações"},
                             {"tipo": "latex", "latex": "K_c = \\frac{[C]^c[D]^d}{[A]^a[B]^b}"},
                             {"tipo": "forma", "forma": "lb-bequer-anotado", "pagina": 2, "x": 100, "y": 100, "cor": "#0078d4"},
                             {"tipo": "geometria", "forma": "rect", "pagina": 2, "x": 50, "y": 300, "w": 200, "h": 100, "preenchimento": True},
                             {"tipo": "nota", "texto": "Lembrar do Le Chatelier", "pagina": 2},
                             {"tipo": "grafico", "funcao": "x^2 - 4", "pagina": 1, "x_min": -3, "x_max": 3})
        self.assertEqual(code, 200, r)
        self.assertEqual(len(r["itens_criados"]), 7)
        self.assertIn("observacao", r)
        b = self.ler_arquivo(bid)
        it = {i["id"]: i for i in b["items"]}
        t1, t2, fx, forma, ret, nota, graf = (it[i] for i in r["itens_criados"])
        self.assertEqual((t1["x"], t1["y"], t1["w"], t1.get("b")), (48, 48, 794 - 96, True))
        self.assertGreater(t2["y"], t1["y"] + 44)                       # o segundo texto entra abaixo do primeiro
        self.assertGreater(fx["y"], t2["y"] + 2 * 28)
        self.assertEqual((fx["type"], fx["gera"]), ("pendente", "latex"))
        passo = 1123 + 48
        self.assertEqual((forma["type"], forma["lib"], forma["tint"], forma["x"], forma["y"]), ("image", "lb-bequer-anotado", "#0078d4", 100, passo + 100))
        self.assertEqual((ret["x1"], ret["y1"], ret["x2"], ret["y2"], ret["fill"]), (50, passo + 300, 250, passo + 400, "#bfbfbf"))
        self.assertGreater(nota["y"], passo + 400)                      # abaixo do retângulo, na página 2
        self.assertEqual((graf["type"], graf["gera"], graf["funcao"], graf["faixa"]), ("pendente", "plot", "x^2 - 4", [-3, 3]))
        self.assertEqual(b["_rev"], 2)
        # leitura resumida: sem src nem pts, com a página de cada item
        code, q = self.agente(f"quadros/{bid}")
        self.assertEqual(code, 200)
        self.assertEqual(q["paginas"], 2)
        resumo = {i["id"]: i for i in q["itens"]}
        self.assertNotIn("src", resumo[forma["id"]])
        self.assertEqual((resumo[forma["id"]]["imagem"], resumo[forma["id"]]["pagina"]), ("reserva", 2))
        # a lista mostra o quadro e de onde veio
        lista = self.agente("quadros?pasta=Qu%C3%ADmica")[1]["quadros"]
        self.assertEqual([(x["quadro"], x["criado_por"]) for x in lista], [(bid, "agente")])

    def test_adicionar_pagina_no_meio_desloca_o_conteudo(self):
        self.ligar()
        bid = self.novo_quadro(formato="s169", paginas=2)
        _, r = self.itens(bid, {"tipo": "texto", "texto": "Página 2", "pagina": 2, "x": 10, "y": 10})
        code, p = self.agente(f"quadros/{bid}/paginas", "POST", {"quantidade": 2, "depois_de": 1})
        self.assertEqual(code, 200, p)
        self.assertEqual((p["paginas"], p["paginas_novas"]), (4, [2, 3]))
        b = self.ler_arquivo(bid)
        self.assertEqual(b["layout"]["count"], 4)
        self.assertEqual(b["items"][0]["y"], 3 * (720 + 48) + 10)       # foi para a página 4
        self.assertEqual(self.agente(f"quadros/{bid}/paginas", "POST", {"quantidade": 51})[0], 400)
        infinito = self.novo_quadro()
        self.assertEqual(self.agente(f"quadros/{infinito}/paginas", "POST", {})[0], 400)

    def test_item_que_nao_cabe_vai_para_a_pagina_seguinte(self):
        self.ligar()
        bid = self.novo_quadro(formato="a4", paginas=1)
        code, r = self.itens(bid, *[{"tipo": "texto", "texto": f"Linha {n}", "tamanho": 60} for n in range(1, 31)])
        self.assertEqual(code, 200, r)
        self.assertIn("criada agora", r.get("aviso", ""))
        b = self.ler_arquivo(bid)
        L = b["layout"]
        self.assertGreater(L["count"], 1)                       # páginas novas no fim, sem pedir
        passo = L["h"] + L["gap"]
        for it in b["items"]:                                   # nenhum item atravessa o fim da página
            pg = int(it["y"] // passo)
            self.assertLessEqual(it["y"] + it.get("h", 0) - pg * passo, L["h"], it["text"])
        # posição explícita (x e y) não é mexida: só avisa
        code, r = self.itens(bid, {"tipo": "texto", "texto": "fim", "pagina": 1, "x": 48, "y": L["h"] - 10})
        self.assertIn("passou do fim", r.get("aviso", ""))

    def test_quadro_aberto_recusa_gravacao(self):
        self.ligar()
        bid = self.novo_quadro()
        self.ping(bid)
        self.assertEqual(self.agente("estado")[1]["quadros_abertos"], [bid])
        code, r = self.itens(bid, {"tipo": "texto", "texto": "Oi"})
        self.assertEqual(code, 409)
        self.assertIn("aberto no Giz Livre", r["erro"])
        self.assertTrue(self.agente(f"quadros/{bid}")[1]["aberto"])      # ler continua livre
        self.ping(None)
        self.assertEqual(self.itens(bid, {"tipo": "texto", "texto": "Oi"})[0], 200)

    def test_revisao_vale_para_a_janela_antiga(self):
        self.ligar(3)
        self.assertEqual(self.pagina("/api/boards/rev", "PUT", {"board": {"title": "R", "items": []}})[0], 200)
        antigo = self.pagina("/api/boards/rev")[1]
        self.assertEqual(self.itens("rev", {"tipo": "texto", "texto": "do agente"})[0], 200)
        self.assertEqual(self.pagina("/api/boards/rev", "PUT", {"board": antigo})[0], 412)
        self.assertEqual(self.pagina("/api/boards/rev")[1]["items"][0]["text"], "do agente")

    def test_validacao(self):
        self.ligar()
        bid = self.novo_quadro(formato="a4")
        casos = [
            ({"tipo": "texto", "texto": "x", "cor": "vermelho"}, "cor"),
            ({"tipo": "texto", "texto": "x", "pagina": 3}, "página inexistente"),
            ({"tipo": "texto", "texto": "x" * 5001}, "5000"),
            ({"tipo": "texto", "texto": "x", "fonte": "Wingdings"}, "fonte"),
            ({"tipo": "texto", "texto": "x", "tamanho": 500}, "tamanho"),
            ({"tipo": "nota", "texto": "x", "cor": "#000000"}, "notas"),
            ({"tipo": "forma", "forma": "nao-existe"}, "listar_formas"),
            ({"tipo": "geometria", "forma": "hexagono", "x": 0, "y": 0, "w": 1, "h": 1}, "tipo"),
            ({"tipo": "geometria", "forma": "rect", "x": 0, "y": 0, "w": -5, "h": 10}, "w"),
            ({"tipo": "grafico", "funcao": "alert(1);"}, "funcao"),
            ({"tipo": "grafico", "modelo": "nao-existe"}, "modelo"),
            ({"tipo": "grafico", "funcao": "x", "x_min": 2, "x_max": 1}, "x_max"),
            ({"tipo": "latex", "latex": ""}, "latex"),
            ({"tipo": "script"}, "desconhecido"),
        ]
        for pedido, trecho in casos:
            with self.subTest(pedido=str(pedido)[:60]):
                code, r = self.itens(bid, pedido)
                self.assertEqual(code, 400, r)
                self.assertIn(trecho, r["erro"])
        # um pedido ruim no meio da lista: nada é gravado
        self.assertEqual(self.itens(bid, {"tipo": "texto", "texto": "ok"}, {"tipo": "texto", "texto": "x", "cor": "?"})[0], 400)
        self.assertEqual(self.ler_arquivo(bid)["items"], [])
        self.assertEqual(self.agente("quadros", "POST", {"titulo": "x", "formato": "a5"})[0], 400)
        self.assertEqual(self.agente("quadros", "POST", {"titulo": "x", "fundo": {"padrao": "../x"}})[0], 400)
        self.assertEqual(self.agente("quadros", "POST", {"titulo": "\u0000\u0007"})[0], 400)
        self.assertEqual(self.agente("quadros/..%2Fserver")[0], 400)
        self.assertEqual(self.agente("quadros/nao-existe")[0], 404)
        # controle de caracteres: some, mas a quebra de linha fica
        _, r = self.itens(bid, {"tipo": "texto", "texto": "a\u0000b\nc"})
        self.assertEqual(self.ler_arquivo(bid)["items"][0]["text"], "ab\nc")

    def test_nota_larga_e_baixa_e_corrigida(self):
        self.ligar()
        bid = self.novo_quadro(formato="a4")
        # o caso do teste real: notas de 1000x150 deixavam a letra com 8 px
        code, r = self.itens(bid, {"tipo": "nota", "texto": "Só entram gases e solutos", "largura": 1000, "altura": 150})
        self.assertEqual(code, 200, r)
        self.assertIn("ajustada", r["aviso"])
        nota = self.ler_arquivo(bid)["items"][0]
        self.assertLessEqual(nota["w"], 600)
        self.assertGreaterEqual(nota["h"], nota["w"] * 0.75)
        # texto longo numa nota pequena: a nota cresce até a letra ficar legível
        self.itens(bid, {"tipo": "nota", "texto": "palavra " * 60})
        grande = self.ler_arquivo(bid)["items"][1]
        self.assertGreater(grande["h"], 220)
        self.assertLessEqual(grande["h"], grande["w"] * 2)
        # nota normal fica como pedida, sem aviso
        code, r = self.itens(bid, {"tipo": "nota", "texto": "Oi", "largura": 240, "altura": 200})
        self.assertNotIn("ajustada", r.get("aviso", ""))
        n = self.ler_arquivo(bid)["items"][2]
        self.assertEqual((n["w"], n["h"]), (240, 200))

    def test_lote_numa_revisao_e_tudo_ou_nada(self):
        self.ligar()
        bid = self.novo_quadro(formato="a4", paginas=2)
        log = self.dados / ".agente" / "registro.log"
        linhas = len(log.read_text(encoding="utf-8").splitlines())
        code, r = self.itens(bid, {"tipo": "texto", "texto": "Título", "tamanho": 44},
                             {"tipo": "nota", "texto": "Lembrete"},
                             {"tipo": "forma", "forma": "lb-bequer-anotado"},
                             {"tipo": "geometria", "forma": "arrow", "x": 48, "y": 600, "w": 200, "h": 0},
                             {"tipo": "latex", "latex": "x^2"},
                             {"tipo": "grafico", "funcao": "x", "pagina": 2})
        self.assertEqual(code, 200, r)
        self.assertEqual((len(r["itens_criados"]), r["revisao"]), (6, 2))
        self.assertEqual(len(log.read_text(encoding="utf-8").splitlines()), linhas + 1)
        # um item ruim no meio: erro diz qual, nada é gravado, a revisão não muda
        code, r = self.itens(bid, {"tipo": "texto", "texto": "ok"}, {"tipo": "forma", "forma": "nao-existe"},
                             {"tipo": "texto", "texto": "ok"})
        self.assertEqual(code, 400)
        self.assertIn("item 2 (forma)", r["erro"])
        b = self.ler_arquivo(bid)
        self.assertEqual((len(b["items"]), b["_rev"]), (6, 2))
        # limite por chamada
        self.assertEqual(self.itens(bid, *[{"tipo": "texto", "texto": "x"}] * 51)[0], 400)

    def test_formas_e_modelos(self):
        self.ligar(1)
        code, r = self.agente("formas?busca=bequer&limite=5")
        self.assertEqual(code, 200)
        self.assertTrue(r["formas"] and len(r["formas"]) <= 5)
        self.assertTrue(all({"id", "nome", "grupo", "secao", "w", "h"} <= set(f) for f in r["formas"]))
        self.assertEqual(self.agente("formas?limite=500")[0], 400)
        modelos = self.agente("modelos")[1]["modelos"]
        self.assertTrue(modelos and all("params" in m for m in modelos))

    def test_agente_nunca_apaga(self):
        self.ligar(3)
        bid = self.novo_quadro()
        antes = sorted(p.name for p in self.dados.iterdir())
        for metodo in ("DELETE", "PUT"):
            with self.subTest(metodo=metodo):
                self.assertIn(self.agente(f"quadros/{bid}", metodo)[0], (404, 405))
        self.assertEqual(sorted(p.name for p in self.dados.iterdir()), antes)
        self.assertEqual(list((self.dados / "lixeira").iterdir()), [])
        log = (self.dados / ".agente" / "registro.log").read_text(encoding="utf-8")
        self.assertIn(f"criar_quadro\t{bid}", log)
        self.assertNotIn("Aula do agente", log)                          # o registro não guarda conteúdo

    def test_pptx_que_descompacta_demais_e_recusado(self):
        # auditoria de 29/10/2026: a conferência do .pptx não limitava a soma dos tamanhos descompactados (zip-bomba)
        import io, zipfile
        b = io.BytesIO()
        with zipfile.ZipFile(b, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("[Content_Types].xml", '<Types><Override ContentType="presentationml.presentation.main"/></Types>')
            with z.open("ppt/media/zeros.bin", "w") as f:
                bloco = bytes(1 << 20)
                for _ in range(150):                      # 150 MB de zeros: viram poucos KB comprimidos
                    f.write(bloco)
        with self.assertRaisesRegex(ValueError, "descompactad"):
            server_mod().checar_pptx(b.getvalue())
        b = io.BytesIO()                                   # uma apresentação comum continua passando
        with zipfile.ZipFile(b, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("[Content_Types].xml", '<Types><Override ContentType="presentationml.presentation.main"/></Types>')
            z.writestr("ppt/media/foto.png", os.urandom(2 << 20))
        self.assertEqual(server_mod().checar_pptx(b.getvalue()), ".pptx")

    def test_mcp_pedido_malformado_vira_erro_e_o_processo_segue(self):
        # auditoria de 29/10/2026: name:[] ou tipo:[] (lista onde se espera texto) encerravam o servidor MCP
        proc = subprocess.Popen([sys.executable, str(ROOT / "mcp" / "giz_livre_mcp.py"), "--dados", self.temp.name,
                                 "--porta", "1"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            pedidos = [{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": [], "arguments": {}}},
                       {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "adicionar_itens",
                        "arguments": {"quadro": "q", "itens": [{"tipo": []}]}}},
                       {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "escrever_texto",
                        "arguments": {"quadro": {"x": 1}}}},
                       {"jsonrpc": "2.0", "id": 4, "method": "initialize", "params": {"protocolVersion": []}},
                       {"jsonrpc": "2.0", "id": 5, "method": "ping"}]
            respostas = []
            for p in pedidos:
                proc.stdin.write(json.dumps(p).encode() + b"\n"); proc.stdin.flush()
                linha = proc.stdout.readline()
                self.assertTrue(linha, f"o processo caiu no pedido {p['id']}")
                respostas.append(json.loads(linha))
            self.assertIn("error", respostas[0])                           # ferramenta desconhecida
            self.assertTrue(respostas[1]["result"]["isError"])             # tipo inválido: erro que o agente lê
            self.assertTrue(respostas[2]["result"]["isError"])
            self.assertEqual(respostas[3]["result"]["serverInfo"]["name"], "giz-livre")
            self.assertEqual(respostas[4]["result"], {})                    # e o processo continua respondendo
        finally:
            proc.stdin.close(); proc.wait(timeout=10)

    def test_mcp_lote_vazio_vira_erro_de_pedido_invalido(self):
        # auditoria de 30/10/2026 (GL-X04): [] era ignorado em silêncio; o JSON-RPC pede o erro -32600
        proc = subprocess.Popen([sys.executable, str(ROOT / "mcp" / "giz_livre_mcp.py"), "--dados", self.temp.name,
                                 "--porta", "1"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            proc.stdin.write(b"[]\n" + json.dumps({"jsonrpc": "2.0", "id": 9, "method": "ping"}).encode() + b"\n")
            proc.stdin.flush()
            vazio, ping = json.loads(proc.stdout.readline()), json.loads(proc.stdout.readline())
            self.assertEqual((vazio["id"], vazio["error"]["code"]), (None, -32600))
            self.assertEqual((ping["id"], ping["result"]), (9, {}))   # e o processo continua respondendo
        finally:
            proc.stdin.close(); proc.wait(timeout=10)

    def test_mcp_por_stdio(self):
        self.ligar()
        proc = subprocess.Popen([sys.executable, str(ROOT / "mcp" / "giz_livre_mcp.py"), "--dados", self.temp.name,
                                 "--porta", str(self.port)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL)
        n = 0

        def rpc(metodo, params=None, notificacao=False):
            nonlocal n
            n += 1
            msg = {"jsonrpc": "2.0", "method": metodo, **({} if notificacao else {"id": n}),
                   **({"params": params} if params is not None else {})}
            proc.stdin.write(json.dumps(msg).encode() + b"\n"); proc.stdin.flush()
            if notificacao:
                return None
            r = json.loads(proc.stdout.readline())
            self.assertEqual(r["id"], n)
            return r

        def chamar(nome, **args):
            r = rpc("tools/call", {"name": nome, "arguments": args})["result"]
            return r, (json.loads(r["content"][0]["text"]) if not r["isError"] else r["content"][0]["text"])

        try:
            init = rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "teste"}})
            self.assertEqual(init["result"]["serverInfo"]["name"], "giz-livre")
            self.assertEqual(init["result"]["protocolVersion"], "2025-06-18")
            rpc("notifications/initialized", notificacao=True)
            self.assertEqual(rpc("ping")["result"], {})
            nomes = {t["name"] for t in rpc("tools/list")["result"]["tools"]}
            self.assertTrue({"listar_quadros", "ler_quadro", "criar_quadro", "adicionar_pagina", "escrever_texto",
                             "escrever_nota", "desenhar_forma_geometrica", "listar_formas", "inserir_forma",
                             "inserir_latex", "desenhar_grafico"} <= nomes)
            r, q = chamar("criar_quadro", titulo="Equilíbrio químico", formato="a4", paginas=3)
            bid = q["quadro"]
            self.assertEqual(chamar("escrever_texto", quadro=bid, texto="Equilíbrio químico", tamanho=44)[0]["isError"], False)
            self.assertEqual(chamar("desenhar_forma_geometrica", quadro=bid, tipo="arrow", x=48, y=200, w=300, h=0)[0]["isError"], False)
            forma = chamar("listar_formas", busca="bequer", limite=1)[1]["formas"][0]["id"]
            self.assertFalse(chamar("inserir_forma", quadro=bid, forma=forma, pagina=2)[0]["isError"])
            self.assertFalse(chamar("inserir_latex", quadro=bid, latex="K_c = \\frac{[C]}{[A]}")[0]["isError"])
            self.assertFalse(chamar("desenhar_grafico", quadro=bid, funcao="2x + 1", pagina=3)[0]["isError"])
            self.assertFalse(chamar("adicionar_pagina", quadro=bid)[0]["isError"])
            antes = self.ler_arquivo(bid)["_rev"]
            r, lote = chamar("adicionar_itens", quadro=bid, itens=[
                {"tipo": "texto", "texto": "Página 4", "pagina": 4},
                {"tipo": "nota", "texto": "Lembrete", "largura": 1000, "altura": 150, "pagina": 4},
                {"tipo": "geometria", "forma": "rect", "pagina": 4, "x": 48, "y": 600, "w": 100, "h": 80}])
            self.assertFalse(r["isError"], lote)
            self.assertEqual((len(lote["itens_criados"]), lote["revisao"]), (3, antes + 1))
            self.assertIn("ajustada", lote["aviso"])
            r, erro = chamar("adicionar_itens", quadro=bid, itens=[{"tipo": "apagar"}])
            self.assertTrue(r["isError"])
            self.assertIn("item 1", erro)
            self.assertEqual(self.ler_arquivo(bid)["_rev"], antes + 1)
            r, erro = chamar("escrever_texto", quadro=bid, texto="x", cor="azul")
            self.assertTrue(r["isError"])
            self.assertIn("#rrggbb", erro)
            self.assertEqual(rpc("tools/call", {"name": "apagar_quadro", "arguments": {}})["error"]["code"], -32602)
            self.assertEqual(rpc("metodo/inexistente")["error"]["code"], -32601)
            b = self.ler_arquivo(bid)
            self.assertEqual(b["layout"]["count"], 4)
            self.assertEqual([i["type"] for i in b["items"]], ["text", "shape", "image", "pendente", "pendente",
                                                         "text", "note", "shape"])
            lido = chamar("ler_quadro", quadro=bid)[1]
            self.assertEqual(lido["n_itens"], 8)
            # desligado no meio da conversa: mensagem clara, sem travar o MCP
            self.desligar()
            r, erro = chamar("listar_quadros")
            self.assertTrue(r["isError"])
            self.assertIn("Permitir agentes de IA", erro)
        finally:
            proc.stdin.close()
            proc.wait(timeout=10)


# funções puras do servidor (sem abrir porta): validação de apresentações e de nomes
class GuardTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("servidor", ROOT / "server.py")
        cls.srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.srv)

    def test_coleta_de_imagens_nao_apaga_nada_se_um_quadro_nao_se_le(self):
        with tempfile.TemporaryDirectory() as tmp:
            dados = Path(tmp); (dados / "assets").mkdir(); (dados / "lixeira").mkdir()
            img = dados / "assets" / ("a" * 40 + ".png"); img.write_bytes(b"x")
            velho = time.time() - 30 * 86400
            import os; os.utime(img, (velho, velho))
            (dados / "aula.json").write_text('{"items": [{"src": "/assets/' + "a" * 40 + '.png"}]}', encoding="utf-8")
            ler = Path.read_text
            def falha(caminho, *a, **k):
                if caminho.name == "aula.json":
                    raise OSError("arquivo só na nuvem")
                return ler(caminho, *a, **k)
            with patch.object(self.srv, "DADOS", dados), patch.object(self.srv, "LIXEIRA", dados / "lixeira"),                     patch.object(Path, "read_text", falha):
                self.srv.coletar_assets_orfaos()
            self.assertTrue(img.exists(), "a imagem do quadro que não se leu foi apagada")
            (dados / "aula.json").write_text("{}", encoding="utf-8")   # agora ninguém usa a imagem: ela sai
            with patch.object(self.srv, "DADOS", dados), patch.object(self.srv, "LIXEIRA", dados / "lixeira"):
                self.srv.coletar_assets_orfaos()
            self.assertFalse(img.exists())

    def test_presentation_bomb_is_refused(self):
        import io, zipfile
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("[Content_Types].xml", b" " * (3 * 1024 * 1024))   # 3 MB que comprimem para poucos KB
            z.writestr("ppt/presentation.xml", b"<p/>")
        with self.assertRaises(ValueError):
            self.srv.checar_pptx(buf.getvalue())

    def test_normal_presentation_and_odp_scripts(self):
        import io, zipfile
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("[Content_Types].xml", b"<Types>presentationml.presentation.main</Types>")
        self.assertEqual(self.srv.checar_pptx(buf.getvalue()), ".pptx")
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("mimetype", b"application/vnd.oasis.opendocument.presentation")
            z.writestr("Scripts/python/x.py", b"print(1)")
        with self.assertRaises(ValueError):
            self.srv.checar_pptx(buf.getvalue())

    def test_slides_ocultos_e_com_video(self):
        import io, zipfile
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("[Content_Types].xml", b"<Types/>")
            # ordem da apresentação diferente da numeração dos arquivos: vale a ordem do sldIdLst
            z.writestr("ppt/presentation.xml", '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId3"/>'
                       '<p:sldId id="257" r:id="rId2"/><p:sldId id="258" r:id="rId4"/></p:sldIdLst></p:presentation>')
            z.writestr("ppt/_rels/presentation.xml.rels", '<Relationships>'
                       '<Relationship Id="rId2" Type="x/slide" Target="slides/slide1.xml"/>'
                       '<Relationship Target="/ppt/slides/slide2.xml" Type="x/slide" Id="rId3"/>'
                       '<Relationship Id="rId4" Type="x/slide" Target="slides/slide3.xml"/></Relationships>')
            z.writestr("ppt/slides/slide1.xml", '<p:sld show="0"><p:cSld/></p:sld>')
            z.writestr("ppt/slides/slide2.xml", '<p:sld><p:cSld/></p:sld>')
            z.writestr("ppt/slides/slide3.xml", '<p:sld><p:cSld/></p:sld>')
            z.writestr("ppt/slides/_rels/slide3.xml.rels", '<Relationships><Relationship Id="rId2" '
                       'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/video" '
                       'Target="../media/media1.mp4"/></Relationships>')
        dados = buf.getvalue()
        self.assertEqual(self.srv.info_slides(dados, ".pptx"), {"total": 3, "ocultos": [2], "videos": [3]})
        self.assertEqual(self.srv.info_slides(dados, ".odp"), {})          # formato sem essa leitura
        self.assertEqual(self.srv.info_slides(b"PK\x03\x04lixo", ".pptx"), {})   # arquivo estranho não quebra
        # tempo da conversão proporcional ao deck, entre 3 e 30 minutos
        self.assertEqual(self.srv.limite_conversao(b"", 0), 180)
        self.assertEqual(self.srv.limite_conversao(b"x" * (100 * 1024 * 1024), 230), 180 + 690 + 200)
        self.assertEqual(self.srv.limite_conversao(b"", 5000), 1800)

    def test_reserved_windows_names_are_not_ids(self):
        for nome in ["CON", "nul", "Com1", "LPT9", "aux"]:
            with self.subTest(nome=nome):
                self.assertIsNone(self.srv.ID_OK.match(nome))
        for nome in ["console", "com10x", "quadro-1", "a_b"]:
            with self.subTest(nome=nome):
                self.assertIsNotNone(self.srv.ID_OK.match(nome))

    def test_nomes_de_arquivo_nao_aceitam_quebra_de_linha_no_fim(self):
        # o "$" do Python aceita um "\n" no fim; o nome do quadro, da lixeira e da imagem vira nome de arquivo
        self.assertIsNone(self.srv.ID_OK.match("quadro\n"))
        self.assertIsNone(self.srv.ID_OK.match("nul\n"))
        self.assertIsNone(self.srv.LIXO_OK.match("x_20260101-000000\n"))
        self.assertIsNone(self.srv.ASSET_OK.match("0" * 40 + ".png\n"))
        self.assertIsNotNone(self.srv.LIXO_OK.match("x_20260101-000000-2"))
        self.assertIsNotNone(self.srv.ASSET_OK.match("0" * 40 + ".jpg"))

    def test_updated_must_be_a_number(self):
        self.assertEqual(self.srv.numero("1') onmouseover=x"), 0)
        self.assertEqual(self.srv.numero(True), 0)
        self.assertEqual(self.srv.numero(float("nan")), 0)
        self.assertEqual(self.srv.numero(1792154741000), 1792154741000)


# o exportador só existe no repositório de desenvolvimento; no público, o teste é pulado
class AtualizacaoTests(unittest.TestCase):
    """Atualização pelo próprio programa: sem rede nos testes (a resposta do GitHub é simulada)."""

    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("servidor_atu", ROOT / "server.py")
        cls.srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.srv)

    def setUp(self):
        # instalar_atualizacao baixa para uma pasta nova da %TEMP% (gizlivre-atualizacao-*): nos testes ela fica dentro
        # de uma temporária do próprio teste, que sai no fim (antes, cada rodada deixava duas na %TEMP%)
        pasta = tempfile.TemporaryDirectory(prefix="giz-atu-teste-", ignore_cleanup_errors=True)
        self.addCleanup(pasta.cleanup)
        tempdir = patch.object(tempfile, "tempdir", pasta.name)
        tempdir.start()
        self.addCleanup(tempdir.stop)

    @unittest.skipUnless(sys.platform == "win32", "janelas do Windows")
    def test_depois_de_atualizar_fecha_so_as_janelas_antigas(self):
        import ctypes
        vistas = [[11, 12], [11, 12], [11, 12, 99]]   # a janela nova (99) aparece na terceira olhada
        janelas = lambda: vistas.pop(0) if len(vistas) > 1 else vistas[0]
        with patch.object(self.srv, "_com_aumid", return_value=(None, None, janelas)), \
                patch.object(ctypes.windll.user32, "PostMessageW") as post, patch.object(self.srv.time, "sleep"):
            self.srv.fechar_janelas_antigas([11, 12])
        self.assertEqual([c.args[:2] for c in post.call_args_list], [(11, 0x0010), (12, 0x0010)])

    @unittest.skipUnless(sys.platform == "win32", "janelas do Windows")
    def test_depois_de_atualizar_sem_janela_nova_nao_fecha_nada(self):
        import ctypes
        with patch.object(self.srv, "_com_aumid", return_value=(None, None, lambda: [11])), \
                patch.object(ctypes.windll.user32, "PostMessageW") as post:
            self.srv.fechar_janelas_antigas([11], espera_s=0.6)
        post.assert_not_called()

    def release(self, tag, com_anexos=True):
        base = "https://github.com/HeraldoAntunes/giz-livre/releases/download/" + tag
        anexos = [{"name": f"Instalar-GizLivre-{tag.lstrip('v')}.exe", "browser_download_url": f"{base}/Instalar-GizLivre-{tag.lstrip('v')}.exe"},
                  {"name": "SHA256SUMS.txt", "browser_download_url": f"{base}/SHA256SUMS.txt"}] if com_anexos else []
        return {"tag_name": tag, "body": "- novidade", "html_url": "https://github.com/HeraldoAntunes/giz-livre/releases/tag/" + tag,
                "assets": anexos}

    def test_compara_versoes_por_numero(self):
        v = self.srv.versao_tupla
        self.assertGreater(v("1.10.0"), v("1.9.0"))   # 10 > 9, não "1" < "9"
        self.assertEqual(v("v2.0.1"), (2, 0, 1))
        self.assertIsNone(v("1.9"))
        self.assertIsNone(v("../1.0.0"))

    def test_notas_sem_a_tabela_de_download(self):
        corpo = "## Qual arquivo baixar?\n\n| a | b |\n\n---\n\n## O que mudou\nCorreções.\n- item"
        self.assertEqual(self.srv.notas_da_release(corpo), "Correções.\n- item")
        self.assertEqual(self.srv.notas_da_release("Só o texto antigo"), "Só o texto antigo")
        self.assertEqual(self.srv.notas_da_release(None), "")

    def test_so_aceita_github_por_https(self):
        ok = self.srv.endereco_permitido
        self.assertTrue(ok("https://github.com/HeraldoAntunes/giz-livre/releases/download/v1.0.0/x.exe"))
        self.assertTrue(ok("https://objects.githubusercontent.com/abc"))
        self.assertFalse(ok("http://github.com/x"))
        self.assertFalse(ok("https://github.com.exemplo.com/x"))
        self.assertFalse(ok("https://usuario@github.com/x"))
        self.assertFalse(ok("https://github.com:8443/x"))
        self.assertFalse(ok(None))
        with self.assertRaises(ValueError):
            self.srv.baixar_https("https://exemplo.com/instalador.exe", 10)

    def test_versao_nova_mais_recente_e_mais_nova_aqui(self):
        s = self.srv
        with patch.object(s, "VERSAO", "1.10.0"), patch.object(s, "pode_instalar_sozinho", return_value=True):
            nova = s.info_atualizacao(self.release("v1.11.0"))
            self.assertTrue(nova["nova"]); self.assertTrue(nova["pode_instalar"]); self.assertEqual(nova["ultima"], "1.11.0")
            igual = s.info_atualizacao(self.release("v1.10.0"))
            self.assertFalse(igual["nova"]); self.assertFalse(igual["pode_instalar"]); self.assertFalse(igual["mais_nova_aqui"])
            antiga = s.info_atualizacao(self.release("v1.9.0"))
            self.assertFalse(antiga["nova"]); self.assertTrue(antiga["mais_nova_aqui"])
            sem = s.info_atualizacao(self.release("v1.11.0", com_anexos=False))
            self.assertTrue(sem["nova"]); self.assertFalse(sem["pode_instalar"])   # sem instalador e somas, só a página
            publico = s.resposta_publica(nova)
            self.assertFalse(any(k.startswith("_") for k in publico))
        with patch.object(s, "VERSAO", "1.10.0"), patch.object(s, "pode_instalar_sozinho", return_value=False):
            self.assertFalse(s.info_atualizacao(self.release("v1.11.0"))["pode_instalar"])   # portátil e código-fonte
        with self.assertRaises(ValueError):
            s.info_atualizacao({"tag_name": "ultima", "assets": []})

    def test_soma_esperada_vem_do_sha256sums(self):
        somas = "a" * 64 + "  GizLivre-1.11.0-portatil.zip\n" + "B" * 64 + "  Instalar-GizLivre-1.11.0.exe\n# comentário\n"
        self.assertEqual(self.srv.soma_esperada(somas, "Instalar-GizLivre-1.11.0.exe"), "b" * 64)
        with self.assertRaises(ValueError):
            self.srv.soma_esperada(somas, "Instalar-GizLivre-9.9.9.exe")

    def test_instalar_recusa_arquivo_que_nao_confere(self):
        s = self.srv
        rel = self.release("v1.11.0")

        def falso(url, limite, timeout=30, aceita="", **_):
            if url.endswith("SHA256SUMS.txt"):
                return ("0" * 64 + "  Instalar-GizLivre-1.11.0.exe\n").encode()
            return b"instalador adulterado"

        real = s.info_atualizacao
        with patch.object(s, "VERSAO", "1.10.0"), patch.object(s, "pode_instalar_sozinho", return_value=True), \
                patch.object(s, "info_atualizacao", side_effect=lambda: real(rel)), \
                patch.object(s, "baixar_https", side_effect=falso), patch.object(s.subprocess, "Popen") as roda:
            with self.assertRaises(ValueError) as erro:
                s.instalar_atualizacao()
            self.assertIn("não confere", str(erro.exception))
            roda.assert_not_called()

    def test_instalador_conferido_roda_com_registro(self):
        import hashlib
        s = self.srv
        rel = self.release("v1.11.0")
        exe = b"instalador de verdade"

        def falso(url, limite, timeout=30, aceita="", **_):
            if url.endswith("SHA256SUMS.txt"):
                return (hashlib.sha256(exe).hexdigest() + "  Instalar-GizLivre-1.11.0.exe\n").encode()
            return exe

        real = s.info_atualizacao
        with tempfile.TemporaryDirectory() as tmp, patch.object(s, "DADOS", Path(tmp) / "Giz Livre" / "quadros"), \
                patch.object(s, "VERSAO", "1.10.0"), patch.object(s, "pode_instalar_sozinho", return_value=True), \
                patch.object(s, "info_atualizacao", side_effect=lambda: real(rel)), \
                patch.object(s, "baixar_https", side_effect=falso), patch.object(s.subprocess, "Popen") as roda:
            r = s.instalar_atualizacao()
            args = roda.call_args[0][0]
            self.assertEqual(Path(args[0]).read_bytes(), exe)
            self.assertIn("/CURRENTUSER", args)
            self.assertIn("/FORCECLOSEAPPLICATIONS", args)   # o programa ainda está aberto quando o instalador começa
            iss = (ROOT / "installer" / "lousa.iss").read_text(encoding="utf-8-sig")
            self.assertIn("\nCloseApplications=force", iss)   # vale também para quem atualiza a partir da 1.11.0
            self.assertIn("/LOG=" + str(Path(tmp) / "Giz Livre" / "atualizacao.log"), args)   # rastro se não terminar
            self.assertEqual((r["versao"], r["log"]), ("1.11.0", str(Path(tmp) / "Giz Livre" / "atualizacao.log")))


    def test_janela_propria_atualiza_pelo_zip_de_instalacao(self):
        # P60 (29/10/2026): a versão com janela própria é distribuída no zip de instalação (o exe com o programa dentro
        # levava alerta no VirusTotal); o Sobre baixa o zip, confere o SHA-256, extrai e roda o GizLivre.exe de dentro
        import hashlib, io, zipfile
        s = self.srv
        b = io.BytesIO()
        with zipfile.ZipFile(b, "w") as z:
            z.writestr("GizLivre-1.17.0/GizLivre.exe", b"exe da janela")
            z.writestr("GizLivre-1.17.0/instalar.txt", "marca")
            z.writestr("GizLivre-1.17.0/python/pythonw.exe", b"py")
        pacote = b.getvalue()
        base = "https://github.com/HeraldoAntunes/giz-livre/releases/download/v1.17.0/"
        rel = {"tag_name": "v1.17.0", "body": "", "html_url": "https://github.com/HeraldoAntunes/giz-livre/releases/tag/v1.17.0",
               "assets": [{"name": n, "browser_download_url": base + n} for n in ("Instalar-GizLivre-1.17.0.zip", "SHA256SUMS.txt")]}

        def falso(url, limite, timeout=30, aceita="", **_):
            if url.endswith("SHA256SUMS.txt"):
                return (hashlib.sha256(pacote).hexdigest() + "  Instalar-GizLivre-1.17.0.zip\n").encode()
            return pacote

        real = s.info_atualizacao
        with tempfile.TemporaryDirectory() as tmp, patch.object(s, "DADOS", Path(tmp) / "Giz Livre" / "quadros"), \
                patch.object(s, "VERSAO", "1.16.0"), patch.object(s, "JANELA_PROPRIA", True), \
                patch.object(s, "pode_instalar_sozinho", return_value=True), \
                patch.object(s, "info_atualizacao", side_effect=lambda: real(rel)), \
                patch.object(s, "baixar_https", side_effect=falso), patch.object(s.subprocess, "Popen") as roda:
            self.assertTrue(real(rel)["pode_instalar"])
            s.instalar_atualizacao()
            args = roda.call_args[0][0]
            self.assertEqual(Path(args[0]).name, "GizLivre.exe")
            self.assertEqual(Path(args[0]).read_bytes(), b"exe da janela")          # o exe extraído do zip conferido
            self.assertTrue((Path(args[0]).parent / "python" / "pythonw.exe").exists())   # com a pasta inteira
            self.assertIn("/SILENT", args); self.assertIn("/reabrir=1", args)

    def test_zip_de_instalacao_com_caminho_para_fora_e_recusado(self):
        import io, zipfile
        b = io.BytesIO()
        with zipfile.ZipFile(b, "w") as z:
            z.writestr("../fora.exe", b"x")
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):
                self.srv.extrair_instalador(b.getvalue(), Path(tmp) / "x")
            self.assertFalse((Path(tmp) / "fora.exe").exists())


class ReconhecedorEscritaTests(unittest.TestCase):
    """/api/info diz se a escrita→texto vai funcionar e em que idioma (detecção simulada, sem depender do Windows real)."""

    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("servidor_ocr", ROOT / "server.py")
        cls.srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.srv)

    def test_powershell_roda_sem_script_em_arquivo(self):
        # o script ia numa pasta lousa-ocr-* da %TEMP%, que ficava para trás quando o programa era fechado no meio
        # da detecção (uma por abertura); agora vai no próprio comando, e os traços pela entrada padrão
        import base64
        s, vistos = self.srv, []

        def roda(cmd, **kw):
            vistos.append((cmd, kw.get("input")))
            saida = '{"nomes":["Microsoft"]}' if len(vistos) == 1 else '{"palavras":[["oi"]]}'
            return subprocess.CompletedProcess(cmd, 0, saida.encode(), b"")
        with patch.object(s, "WINDOWS", True), patch.object(s.subprocess, "run", side_effect=roda), \
                patch.object(s.tempfile, "TemporaryDirectory", side_effect=AssertionError("pasta temporária")):
            self.assertEqual(s.listar_reconhecedores(), ["Microsoft"])
            self.assertEqual(s.reconhecer_escrita([[1, 2, 3, 4]]), [["oi"]])
        for (cmd, _), script in zip(vistos, (s.SCRIPT_RECONHECEDORES, s.SCRIPT_OCR)):
            self.assertNotIn("-File", cmd)
            self.assertEqual(base64.b64decode(cmd[cmd.index("-EncodedCommand") + 1]).decode("utf-16-le"), script)
        self.assertEqual(json.loads(vistos[1][1]), {"strokes": [[1.0, 2.0, 3.0, 4.0]]})

    @unittest.skipUnless(sys.platform == "win32", "reconhecedor do Windows")
    def test_reconhecedores_de_verdade_sem_sobra_na_temp(self):
        s = self.srv
        antes = set(os.listdir(tempfile.gettempdir()))
        nomes = s.listar_reconhecedores()
        self.assertIsInstance(nomes, list)
        self.assertEqual({n for n in set(os.listdir(tempfile.gettempdir())) - antes if n.startswith("lousa-ocr-")}, set())

    def _info(self, windows, nomes=None, falha=None):
        s = self.srv
        lista = patch.object(s, "listar_reconhecedores", side_effect=falha) if falha else \
            patch.object(s, "listar_reconhecedores", return_value=nomes)
        with patch.object(s, "WINDOWS", windows), patch.dict(s.OCR_ESTADO, {"conferido": not windows, "nomes": None}), \
                lista as chamada, patch.object(s, "registrar"):
            s.detectar_reconhecedor()
            s.detectar_reconhecedor()   # uma vez por execução: a segunda não chama o PowerShell de novo
            if windows:
                self.assertEqual(chamada.call_count, 1)
            return s.info_ocr()

    def test_pt_br_instalado(self):
        self.assertEqual(self._info(True, ["Outro para Inglês (Estados Unidos)", "Reconhecedor de Manuscrito da Microsoft para Português (Brasil)"]),
                         {"ocr": True, "ocr_idioma": "pt-BR", "ocr_conferido": True})

    def test_so_outro_idioma(self):
        self.assertEqual(self._info(True, ["Microsoft English (US) Handwriting Recognizer"]),
                         {"ocr": True, "ocr_idioma": "English (US)", "ocr_conferido": True})
        self.assertEqual(self._info(True, ["Reconhecedor de Manuscrito da Microsoft para Português (Portugal)"])["ocr_idioma"],
                         "Português (Portugal)")

    def test_nenhum_reconhecedor_esconde_o_botao(self):
        self.assertEqual(self._info(True, []), {"ocr": False, "ocr_idioma": None, "ocr_conferido": True})

    def test_demora_demais_mantem_o_botao(self):
        info = self._info(True, falha=subprocess.TimeoutExpired("powershell", 30))
        self.assertEqual(info, {"ocr": True, "ocr_idioma": None, "ocr_conferido": True})

    def test_fora_do_windows(self):
        self.assertEqual(self._info(False), {"ocr": False, "ocr_idioma": None, "ocr_conferido": True})

    def test_enquanto_confere_nao_atrasa_e_mantem_o_botao(self):
        s = self.srv
        with patch.object(s, "WINDOWS", True), patch.dict(s.OCR_ESTADO, {"conferido": False, "nomes": None}), \
                patch.object(s.threading, "Thread") as fio:
            self.assertEqual(s.info_ocr(), {"ocr": True, "ocr_idioma": None, "ocr_conferido": False})
            fio.assert_called_once()   # a conferência vai para segundo plano

    def test_api_info_traz_os_campos(self):
        s = self.srv
        srv = s.Servidor(("127.0.0.1", 0), s.Handler)
        porta = srv.server_address[1]
        fio = __import__("threading").Thread(target=srv.serve_forever, daemon=True); fio.start()
        try:
            with patch.object(s, "PORTA", porta), patch.object(s, "WINDOWS", True), \
                    patch.dict(s.OCR_ESTADO, {"conferido": True, "nomes": ["Microsoft English (US) Handwriting Recognizer"]}):
                info = json.load(urllib.request.urlopen(urllib.request.Request(
                    f"http://127.0.0.1:{porta}/api/info", headers={"X-Lousa": s.TOKEN}), timeout=5))
            self.assertEqual((info["ocr"], info["ocr_idioma"], info["ocr_conferido"]), (True, "English (US)", True))
        finally:
            srv.shutdown(); srv.server_close()


class FecharJanelaTests(unittest.TestCase):
    """Fechar a última janela encerra o programa; recarregar ou outra janela aberta não encerram."""

    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("servidor_fechar", ROOT / "server.py")
        cls.srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.srv)

    def setUp(self):
        self.srv.ABERTOS.clear()
        self.srv.PERFIL_PROPRIO, self.srv.NAVEGADOR_PERFIL, self.srv.TRABALHO_NA_TELA = False, None, False
        self.parou = []
        self.falso = type("Srv", (), {"shutdown": lambda _s: self.parou.append(True)})()

    def test_ultima_janela_fechada_encerra(self):
        marco = time.time()
        self.srv.CONTATO_JANELA = marco - 5
        self.assertTrue(self.srv.encerrar_se_ninguem_voltou(self.falso, marco))
        time.sleep(0.2)
        self.assertEqual(self.parou, [True])

    def test_recarregar_a_pagina_nao_encerra(self):
        marco = time.time() - 3
        self.srv.marcar_contato()   # a página recarregada pediu /api/info depois do aviso de fechar
        self.assertFalse(self.srv.encerrar_se_ninguem_voltou(self.falso, marco))

    def _vigia(self, saltos, limite=60):
        # relógio falso: cada volta avança `saltos[i]` segundos; para quando encerra ou quando os saltos acabam
        s, tempos = self.srv, iter(saltos)
        agora = [1000.0]
        s.ULTIMA_ATIVIDADE = 1000.0

        class Fim(Exception):
            pass

        def dormir(_):
            try:
                agora[0] += next(tempos)
            except StopIteration:
                raise Fim

        try:
            s.vigiar_inatividade(self.falso, limite, passo=15, dormir=dormir, relogio=lambda: agora[0])
        except Fim:
            pass
        return bool(self.parou)

    def test_sem_sinal_da_pagina_encerra(self):
        self.assertTrue(self._vigia([15] * 6))   # 90 s sem sinal, limite de 60 s

    def test_temporarios_de_queda_brusca_sao_apagados_na_abertura(self):
        with tempfile.TemporaryDirectory() as d:
            q = Path(d) / "quadros"; q.mkdir()
            velho, novo, outro = q / "a.json.x1y2.tmp", q / "b.json.z9.tmp", q / "meu.tmp"
            for f in (velho, novo, outro):
                f.write_text("x")
            os.utime(velho, (time.time() - 600, time.time() - 600))
            os.utime(outro, (time.time() - 600, time.time() - 600))
            self.assertEqual(self.srv.limpar_temporarios(q), 1)
            self.assertEqual((velho.exists(), novo.exists(), outro.exists()), (False, True, True))   # gravação recente e arquivo alheio ficam

    def test_temporarios_na_pasta_de_cima_so_os_do_giz(self):
        # auditoria de 29/10/2026: com --dados, a pasta de cima pode ser de outro programa (Documentos, Área de
        # Trabalho); lá só o temporário do preferencias.json é do Giz Livre
        with tempfile.TemporaryDirectory() as d:
            q = Path(d) / "quadros"; q.mkdir()
            alheio, nosso = Path(d) / "relatorio.json.k3j2.tmp", Path(d) / "preferencias.json.a1b2.tmp"
            for f in (alheio, nosso):
                f.write_text("x")
                os.utime(f, (time.time() - 600, time.time() - 600))
            self.srv.limpar_temporarios(q)
            self.assertTrue(alheio.exists())                       # arquivo de outro programa fica
            self.assertFalse(nosso.exists())

    def test_encerramento_fica_anotado_no_diario(self):
        with tempfile.TemporaryDirectory() as d:
            antes, self.srv.DADOS = self.srv.DADOS, Path(d) / "quadros"
            os.environ.pop("GIZ_SEM_DIARIO")
            try:
                self.assertTrue(self._vigia([15] * 6))
                for i in range(self.srv.DIARIO_MAX + 5):
                    self.srv.diario(f"linha {i}")
                self.srv.diario("fim")
                linhas = (Path(d) / "giz-livre.log").read_text(encoding="utf-8").splitlines()
            finally:
                os.environ["GIZ_SEM_DIARIO"] = "1"; self.srv.DADOS = antes
            self.assertEqual(len(linhas), self.srv.DIARIO_MAX)        # guarda só as mais recentes
            self.assertTrue(linhas[-1].endswith("  fim"))
        with tempfile.TemporaryDirectory() as d:
            self.srv.DADOS, antes = Path(d) / "q", self.srv.DADOS
            os.environ.pop("GIZ_SEM_DIARIO")
            try:
                self._vigia([15] * 6)
                txt = (Path(d) / "giz-livre.log").read_text(encoding="utf-8")
            finally:
                os.environ["GIZ_SEM_DIARIO"] = "1"; self.srv.DADOS = antes
            self.assertIn("sem sinal de nenhuma janela", txt)

    def _vigia_reabrindo(self, falhas, voltas=14):
        # relógio falso com passo de 15 s; `falhas`: hora do relatório de falha do navegador (0 = sem falha)
        s, agora, abertos = self.srv, [1000.0], []
        s.ULTIMA_ATIVIDADE = s.CONTATO_JANELA = 1000.0
        s.NAVEGADOR, s.NAVEGADOR_PERFIL, s.PERFIL_PROPRIO = "edge", None, False

        def abrir(url, evitar=(), proprio=None):
            abertos.append((evitar, proprio)); s.NAVEGADOR_PERFIL = "perfil-proprio"
            s.CONTATO_JANELA = agora[0]          # a janela nova manda sinal

        reab = s.Reabridor("http://x", falha=lambda nav: falhas, abrir=abrir)
        tempos = iter([15] * voltas)

        class Fim(Exception):
            pass

        def dormir(_):
            try:
                agora[0] += next(tempos)
            except StopIteration:
                raise Fim
        try:
            s.vigiar_inatividade(self.falso, 180, passo=15, dormir=dormir, relogio=lambda: agora[0], reabrir=reab)
        except Fim:
            pass
        return abertos

    # o Edge e o perfil próprio dele só existem no Windows (no Linux, falhava; validação de 30/10/2026)
    @unittest.skipUnless(sys.platform == "win32", "Edge do Windows")
    def test_edge_caiu_reabre_no_edge_com_perfil_proprio(self):
        # plataforma explícita (auditoria de 29/10/2026, GL-T1): no Linux o ramo era outro e o teste falhava sem defeito
        with patch.object(self.srv, "WINDOWS", True):
            abertos = self._vigia_reabrindo(falhas=1010.0)   # relatório de falha 10 s depois do último sinal
        self.assertEqual(abertos, [((), True)])
        self.assertTrue(self.srv.PERFIL_PROPRIO)          # as próximas janelas também usam o perfil próprio
        self.assertFalse(self.parou)                      # o programa continua

    def test_caiu_ate_no_perfil_proprio_vai_para_outro_navegador(self):
        s, abertos = self.srv, []
        s.NAVEGADOR, s.NAVEGADOR_PERFIL = "edge", "perfil-proprio"
        r = s.Reabridor("http://x", falha=lambda nav: 1010.0, abrir=lambda u, evitar=(), proprio=None: abertos.append((evitar, proprio)))
        self.assertTrue(r(1000.0, 1120.0))
        self.assertEqual(abertos, [(("edge",), True)])

    def test_fechar_a_janela_sem_falha_encerra_como_antes(self):
        abertos = self._vigia_reabrindo(falhas=0.0)
        self.assertEqual(abertos, [])
        self.assertTrue(self.parou)

    def test_falha_antiga_do_navegador_nao_reabre(self):
        abertos = self._vigia_reabrindo(falhas=500.0)    # relatório de antes de a janela ficar muda
        self.assertEqual((abertos, bool(self.parou)), ([], True))

    def test_reabre_no_maximo_algumas_vezes(self):
        s, abertos = self.srv, []
        s.NAVEGADOR, s.NAVEGADOR_PERFIL = "edge", None
        hora = [100.0]
        r = s.Reabridor("http://x", max_vezes=2, falha=lambda nav: hora[0], abrir=lambda u, evitar=(), proprio=None: abertos.append(1))
        for _ in range(4):
            hora[0] += 50
            r(hora[0] - 10, hora[0])
        self.assertEqual(len(abertos), 2)

    def test_ajustes_da_pagina_guardados_no_programa(self):
        s = self.srv
        with tempfile.TemporaryDirectory() as d:
            antes, s.DADOS = s.DADOS, Path(d) / "quadros"
            try:
                self.assertEqual(s.ler_prefs(), {})
                self.assertTrue(s.guardar_prefs({"lousa.cfg": '{"tool":"pen"}', "outra.coisa": "x", "lousa.n": 3}))
                self.assertEqual(s.ler_prefs(), {"lousa.cfg": '{"tool":"pen"}'})   # só 'lousa.*' com texto
                self.assertFalse(s.guardar_prefs({"lousa.cfg": '{"tool":"pen"}'}))  # igual: não regrava
                self.assertFalse(s.guardar_prefs({"lousa.x": "a" * (s.PREFS_MAX + 1)}))   # grande demais
                self.assertFalse(s.guardar_prefs("lixo"))
                s.PERFIL_PROPRIO = False
                with patch.object(s, "WINDOWS", True):
                    chamadas = []
                    with patch.object(s.subprocess, "Popen", side_effect=lambda a, **k: chamadas.append(a)), \
                         patch.object(s.os.path, "exists", return_value=True):
                        s.abrir_janela("http://127.0.0.1:1/")
                    self.assertTrue(any(a.startswith("--user-data-dir=") for a in chamadas[0]))   # já há cópia: perfil próprio
            finally:
                s.DADOS = antes; s.NAVEGADOR_PERFIL = None

    def test_com_quadro_aberto_o_vigia_nao_encerra(self):
        self.srv.marcar_aberto("j1", "quadro1")            # último sinal: quadro aberto
        self.assertFalse(self._vigia([15] * 20))          # 300 s mudo, limite de 60 s: continua
        self.srv.marcar_aberto("j1", None, pendente=True)  # galeria, mas com edição não salva
        self.assertFalse(self._vigia([15] * 20))
        self.srv.marcar_aberto("j1", None)                 # só a galeria, tudo salvo: encerra como antes
        self.assertTrue(self._vigia([15] * 20))

    def test_suspensao_do_computador_nao_encerra_na_hora(self):
        self.assertFalse(self._vigia([15, 3600, 15, 15]))   # acordou depois de 1 h: a contagem recomeça

    def test_outra_janela_aberta_nao_encerra(self):
        marco = time.time()
        self.srv.CONTATO_JANELA = marco - 5
        self.srv.ABERTOS["outra"] = (None, time.time() - 20)
        self.assertFalse(self.srv.encerrar_se_ninguem_voltou(self.falso, marco))


@unittest.skipUnless((ROOT / "scripts/exportar_publico.py").exists(), "sem scripts/exportar_publico.py")
class ExportTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("git") and (ROOT / ".git").exists(), "precisa do Git e desta pasta como repositório")
    def test_giz_livre_sh_sai_executavel_na_copia_publica(self):
        # auditoria de 29/10/2026: na cópia pública o giz-livre.sh saía 100644 (a cópia no Windows perde o modo)
        spec = importlib.util.spec_from_file_location("exportar_x", ROOT / "scripts/exportar_publico.py")
        module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
        self.assertIn("giz-livre.sh", module.executaveis())
        with tempfile.TemporaryDirectory(prefix="giz-export-x-") as d:
            subprocess.run(["git", "init", "-q", d], check=True)
            shutil.copy2(ROOT / "giz-livre.sh", Path(d) / "giz-livre.sh")
            self.assertEqual(module.marcar_executaveis(Path(d), ["giz-livre.sh"]), ["giz-livre.sh"])
            modo = subprocess.run(["git", "-C", d, "ls-files", "-s", "giz-livre.sh"], capture_output=True, text=True).stdout
            self.assertTrue(modo.startswith("100755 "), modo)

    def test_only_safe_destinations_accepted(self):
        spec = importlib.util.spec_from_file_location("exportar", ROOT / "scripts/exportar_publico.py")
        module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory(prefix="giz-export-") as temp:
            parent = Path(temp).resolve(); source = parent / "dev"; source.mkdir()
            unknown = parent / "documentos"; unknown.mkdir()
            sentinel = unknown / "nao-apagar.txt"; sentinel.write_text("preservado", encoding="utf-8")
            marked = parent / "publico"; marked.mkdir()
            (marked / module.MARCADOR).write_text(module.MARCA, encoding="utf-8")
            with patch.object(module, "RAIZ", source):
                for target in [source, parent, source / "sub", source / "quadros", parent / "quadros", unknown]:
                    with self.subTest(target=target):
                        with self.assertRaises(ValueError): module.validar_destino(target)
                module.validar_destino(parent / "novo")
                module.validar_destino(marked)
                self.assertEqual(sentinel.read_text(encoding="utf-8"), "preservado")


class CaminhoDentroDaPastaTests(unittest.TestCase):
    """Triagem do CodeQL (25/11/2026): a validação central que todo caminho montado com dado do pedido atravessa."""

    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("servidor_caminho", ROOT / "server.py")
        cls.srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.srv)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="giz-caminho-")
        self.raiz = Path(self.temp.name) / "quadros"
        self.raiz.mkdir()
        self.antes = self.srv.DADOS, self.srv.LIXEIRA
        self.srv.DADOS, self.srv.LIXEIRA = self.raiz, self.raiz / "lixeira"

    def tearDown(self):
        self.srv.DADOS, self.srv.LIXEIRA = self.antes
        self.temp.cleanup()

    def test_nomes_bons_ficam_na_pasta(self):
        for nome in ["aula1.json", "a-b_c.png", "x" * 40 + ".pdf", "contorno.json", "console.png", "nula.json"]:
            with self.subTest(nome=nome):
                self.assertEqual(self.srv.dentro_da_pasta(self.raiz, nome), self.raiz / nome)
        self.assertEqual(self.srv.arq_quadro("aula1"), self.raiz / "aula1.json")
        self.assertEqual(self.srv.arq_quadro("aula1", ".png"), self.raiz / "aula1.png")
        self.assertEqual(self.srv.arq_lixeira("aula1_20261125-101010-2", ".png"),
                         self.raiz / "lixeira" / "aula1_20261125-101010-2.png")

    def test_tentativas_de_escapar_sao_recusadas(self):
        fora = str(Path(self.temp.name) / "fora.json")
        maus = ["../fora.json", "..\\fora.json", "..", ".", "", "a/../../fora.json", "a\\..\\fora.json", fora,
                "C:fora.json", "C:\\Windows\\win.ini", "/etc/passwd", "\\\\servidor\\c$\\x.json", "x.json:fluxo",
                "con", "CON.json", "nul.png", "com1.json", "LPT9.txt", "conin$", "aux.tar.gz", "x.json.",
                "x.json ", ".oculto", "a\x00.json", "a\n.json", "a" * 121, 7, None]
        for nome in maus:
            with self.subTest(nome=nome):
                with self.assertRaises(self.srv.CaminhoRecusado):
                    self.srv.dentro_da_pasta(self.raiz, nome)
        for bid in ["../fora", "con", "a.b", "a/b", "", "x" * 65, None]:
            with self.subTest(bid=bid):
                with self.assertRaises(self.srv.CaminhoRecusado):
                    self.srv.arq_quadro(bid)
        with self.assertRaises(self.srv.CaminhoRecusado):
            self.srv.arq_quadro("aula1", ".exe")
        for nome in ["../x_20260101-000000", "x_20260101-000000/../y", "x", "con"]:
            with self.subTest(lixeira=nome):
                with self.assertRaises(self.srv.CaminhoRecusado):
                    self.srv.arq_lixeira(nome)
        self.assertIsNone(self.srv.arquivo_pdf_pendente("../" + "a" * 37))
        self.assertEqual(list(Path(self.temp.name).iterdir()), [self.raiz])   # nada criado fora



class PacoteTests(unittest.TestCase):
    """Levar os quadros para outro computador: pacote .zip, sem apagar nem sobrescrever nada ao trazer."""
    PNG = bytes.fromhex("89504e470d0a1a0a") + b"imagem de teste"

    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("servidor_pacote", ROOT / "server.py")
        cls.srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.srv)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="giz-pacote-")
        self.usar(Path(self.temp.name) / "pc1")

    def tearDown(self):
        self.temp.cleanup()

    def usar(self, pasta):   # troca o "computador": a pasta de quadros do módulo
        pasta.mkdir(parents=True, exist_ok=True)
        self.srv.DADOS, self.srv.LIXEIRA = pasta, pasta / "lixeira"
        self.srv.RESUMOS.clear()

    def quadro(self, bid, titulo, itens=None, **extra):
        # itens como o programa grava (com posição): desde a auditoria de 29/10/2026, item sem geometria não entra
        b = {"title": titulo, "items": itens if itens is not None else [{"id": "t1", "type": "text", "text": titulo,
                                                                          "x": 10, "y": 10, "w": 300}],
             "background": {"color": "#ffffff", "pattern": "none"}, "_rev": 3, "updated": 1000, **extra}
        (self.srv.DADOS / f"{bid}.json").write_text(json.dumps(b), encoding="utf-8")
        (self.srv.DADOS / f"{bid}.png").write_bytes(self.PNG)
        return b

    def pacote(self):
        import io
        f = io.BytesIO()
        resumo = self.srv.montar_pacote(f)
        f.seek(0)
        return f, resumo

    def titulos(self):
        return sorted(json.loads(p.read_text(encoding="utf-8"))["title"] for p in self.srv.DADOS.glob("*.json"))

    def test_ida_e_volta_leva_quadros_miniaturas_e_imagens(self):
        import hashlib, zipfile
        nome = hashlib.sha1(self.PNG).hexdigest() + ".png"
        (self.srv.DADOS / "assets").mkdir()
        (self.srv.DADOS / "assets" / nome).write_bytes(self.PNG)
        (self.srv.DADOS / "assets" / ("0" * 40 + ".png")).write_bytes(self.PNG)   # sem uso: não vai
        self.quadro("aula1", "Aula 1", [{"id": "i", "type": "image", "src": "/assets/" + nome, "x": 0, "y": 0, "w": 1, "h": 1}], folder="Hidráulica")
        self.quadro("aula2", "Aula 2")
        f, resumo = self.pacote()
        self.assertEqual((resumo["quadros"], resumo["imagens"], resumo["falhas"]), (2, 1, []))
        nomes = set(zipfile.ZipFile(f).namelist()); f.seek(0)
        self.assertEqual(nomes, {"manifesto.json", "quadros/aula1.json", "quadros/aula1.png", "quadros/aula2.json",
                                 "quadros/aula2.png", "assets/" + nome})
        self.usar(Path(self.temp.name) / "pc2")
        r = self.srv.trazer_pacote(f)
        self.assertEqual((r["trazidos"], r["iguais"], r["copias"], r["imagens"], r["falhas"]), (2, 0, 0, 1, []))
        b = json.loads((self.srv.DADOS / "aula1.json").read_text(encoding="utf-8"))
        # revisão 1, como um quadro criado aqui: na 0, um PUT de criação no mesmo id gravava por cima
        self.assertEqual((b["title"], b["folder"], b["_rev"], b["updated"]), ("Aula 1", "Hidráulica", 1, 1000))
        self.assertEqual((self.srv.DADOS / "assets" / nome).read_bytes(), self.PNG)
        self.assertEqual(sem_marca((self.srv.DADOS / "aula1.png").read_bytes()), self.PNG)

    def pacote_com_imagem(self):
        import hashlib
        nome = hashlib.sha1(self.PNG).hexdigest() + ".png"
        (self.srv.DADOS / "assets").mkdir(exist_ok=True)
        (self.srv.DADOS / "assets" / nome).write_bytes(self.PNG)
        self.quadro("aulaImagem", "Aula com imagem",
                    [{"id": "i", "type": "image", "x": 0, "y": 0, "w": 1, "h": 1, "src": "/assets/" + nome}])
        f, resumo = self.pacote()
        self.assertEqual(resumo["falhas"], [])
        self.usar(Path(self.temp.name) / "pc2")
        primeiro = self.srv.trazer_pacote(f)
        self.assertEqual((primeiro["imagens"], primeiro["falhas"]), (1, []))
        arq = self.srv.DADOS / "assets" / nome
        self.assertEqual(arq.read_bytes(), self.PNG)
        return f, arq

    def test_reimportar_repara_imagem_existente_corrompida(self):
        f, arq = self.pacote_com_imagem()
        arq.write_bytes(b"IMAGEM LOCAL CORROMPIDA")
        f.seek(0)
        r = self.srv.trazer_pacote(f)
        self.assertTrue(arq.read_bytes() == self.PNG or r["falhas"],
                        "a imagem deve ser reparada ou a falha precisa aparecer")
        self.assertEqual(arq.read_bytes(), self.PNG)
        self.assertEqual((r["iguais"], r["falhas"]), (1, []))

    def test_reparo_de_imagem_que_falha_avisa_e_preserva_o_arquivo(self):
        f, arq = self.pacote_com_imagem()
        antigo = b"IMAGEM LOCAL CORROMPIDA"
        arq.write_bytes(antigo)
        f.seek(0)
        with patch.object(self.srv.os, "replace", side_effect=OSError("falha simulada de disco")):
            r = self.srv.trazer_pacote(f)
        self.assertTrue(r["falhas"], "reparo que falhou nao pode anunciar integridade")
        self.assertIn("imagem", r["falhas"][0]["motivo"])
        self.assertEqual(arq.read_bytes(), antigo)
        self.assertEqual(list(arq.parent.glob("*.tmp")), [])

    def test_imagem_faltando_aparece_nas_falhas_ao_levar_e_ao_trazer(self):
        # auditoria de 29/10/2026: o quadro apontava para uma imagem que não estava na pasta, e o resumo dizia sucesso
        import io, zipfile
        falta = "f" * 40 + ".png"
        self.quadro("aula1", "Aula 1", [{"id": "i", "type": "image", "src": "/assets/" + falta, "x": 0, "y": 0, "w": 1, "h": 1}])
        self.quadro("aula2", "Aula 2")
        f, resumo = self.pacote()
        self.assertEqual((resumo["quadros"], resumo["imagens"]), (2, 0))          # os quadros vão assim mesmo
        self.assertEqual([x["id"] for x in resumo["falhas"]], ["aula1"])        # e a falta é avisada, com o quadro
        self.assertIn("imagem", resumo["falhas"][0]["motivo"])
        self.usar(Path(self.temp.name) / "pc2")
        r = self.srv.trazer_pacote(f)
        self.assertEqual(r["trazidos"], 2)                                        # nada do que é válido se perde
        self.assertEqual([x["id"] for x in r["falhas"]], ["aula1"])
        self.assertIn("imagem", r["falhas"][0]["motivo"])

    def test_item_com_geometria_invalida_fica_de_fora_ao_trazer(self):
        # auditoria de 29/10/2026: um traço com pts=null entrava e derrubava o desenho do quadro
        bom = {"id": "s1", "type": "stroke", "pts": [1, 2, 0.5, 4, 5, 0.5], "width": 3}
        self.quadro("aula1", "Aula 1", [bom, {"id": "s2", "type": "stroke", "pts": None, "width": 3},
                                         {"id": "r1", "type": "shape", "kind": "rect", "x1": 0, "y1": "x", "x2": 1, "y2": 1, "width": 2}])
        f, _ = self.pacote()
        self.usar(Path(self.temp.name) / "pc2")
        r = self.srv.trazer_pacote(f)
        b = json.loads((self.srv.DADOS / "aula1.json").read_text(encoding="utf-8"))
        self.assertEqual([i["id"] for i in b["items"]], ["s1"])     # o quadro vem com o que é válido
        self.assertEqual(r["trazidos"], 1)
        self.assertIn("2 item(ns)", r["falhas"][0]["motivo"])      # e o que ficou de fora é avisado

    def test_notas_do_professor_vao_e_voltam_no_pacote(self):
        # P64 i: a nota do professor é um item invisível ('notaprof'); com texto que não é texto, fica de fora
        nota = {"id": "n1", "type": "notaprof", "x": 0, "y": 1, "w": 1, "h": 1, "texto": "Lembrar do exemplo"}
        self.quadro("aula1", "Aula 1", [nota, {"id": "n2", "type": "notaprof", "x": 0, "y": 1, "w": 1, "h": 1, "texto": ["x"]},
                                         {"id": "n3", "type": "notaprof", "x": 0, "y": 1, "w": 1, "h": 1, "texto": "x" * 20001}])
        f, _ = self.pacote()
        self.usar(Path(self.temp.name) / "pc2")
        self.srv.trazer_pacote(f)
        b = json.loads((self.srv.DADOS / "aula1.json").read_text(encoding="utf-8"))
        self.assertEqual(b["items"], [nota])

    def test_metadado_de_origem_invalido_nao_contamina_importacoes(self):
        import io, zipfile
        def pacote(bid, **extra):
            f = io.BytesIO()
            with zipfile.ZipFile(f, "w") as z:
                z.writestr("manifesto.json", '{"formato":1}')
                z.writestr(f"quadros/{bid}.json", json.dumps({"title": bid, "items": [], **extra}))
            f.seek(0)
            return f
        controle = self.srv.trazer_pacote(pacote("controle", trazido_de={"id": "anterior", "impressao": "abc"}))
        self.assertEqual(controle["trazidos"], 1)
        for n, origem in enumerate(({"id": [], "impressao": []}, {"id": 7, "impressao": 9}, [], 42)):
            with self.subTest(origem=origem):
                # o quadro vem sem o metadado inválido (a aula não se perde por causa dele)
                primeiro = self.srv.trazer_pacote(pacote(f"hostil{n}", trazido_de=origem))
                self.assertEqual(primeiro["trazidos"], 1)
                gravado = json.loads((self.srv.DADOS / f"hostil{n}.json").read_text(encoding="utf-8"))
                self.assertNotIn("trazido_de", gravado)
                segundo = self.srv.trazer_pacote(pacote(f"proximo{n}"))
                self.assertEqual(segundo["trazidos"], 1)
                self.assertTrue((self.srv.DADOS / f"proximo{n}.json").exists())

    def test_origens_antigas_contaminadas_nao_derrubam_novo_pacote(self):
        self.quadro("novo", "Importação legítima")
        f, _ = self.pacote()
        self.usar(Path(self.temp.name) / "pc2")
        for n, origem in enumerate(({"id": [], "impressao": []}, {"id": 3, "impressao": []}, [], 7)):
            self.quadro(f"antigo{n}", "Quadro antigo", trazido_de=origem)
        antes = {p: p.read_bytes() for p in self.srv.DADOS.glob("antigo*.json")}
        r = self.srv.trazer_pacote(f)
        self.assertEqual(r["trazidos"], 1)
        self.assertTrue((self.srv.DADOS / "novo.json").exists())
        self.assertEqual({p: p.read_bytes() for p in antes}, antes)

    def test_trazer_de_novo_nao_repete_e_quadro_mexido_vira_copia(self):
        self.quadro("aula1", "Aula 1")
        self.quadro("aula2", "Aula 2")
        f, _ = self.pacote()
        # no outro PC: aula1 igual (só revisão, data e posição da tela diferentes), aula2 mexida
        self.usar(Path(self.temp.name) / "pc2")
        self.quadro("aula1", "Aula 1", _rev=9, updated=5000, view={"x": 5, "y": 5, "zoom": 2})
        self.quadro("aula2", "Aula 2", [{"id": "t1", "type": "text", "text": "mudou"}])
        r = self.srv.trazer_pacote(f)
        self.assertEqual((r["trazidos"], r["iguais"], r["copias"]), (0, 1, 1))
        self.assertEqual(json.loads((self.srv.DADOS / "aula2.json").read_text(encoding="utf-8"))["items"][0]["text"], "mudou")
        self.assertEqual(len(self.titulos()), 3)
        self.assertTrue(any(t.startswith("Aula 2 (trazido em ") for t in self.titulos()))
        f.seek(0)
        r = self.srv.trazer_pacote(f)   # a cópia de antes é reconhecida: trazer de novo não multiplica cópias
        self.assertEqual((r["iguais"], r["copias"]), (2, 0))
        self.assertEqual(len(self.titulos()), 3)

    def test_quadro_antigo_sem_id_nem_fundo_nao_multiplica_copias(self):
        # quadro feito fora da página: itens sem id e sem fundo; a limpeza ao trazer não pode virar "diferença"
        antigo = {"title": "Antigo", "items": [{"type": "text", "text": "a", "x": 0, "y": 0, "w": 50},
                                               {"type": "text", "text": "b", "x": 0, "y": 60, "w": 50}]}
        (self.srv.DADOS / "velho1.json").write_text(json.dumps(antigo), encoding="utf-8")
        f, _ = self.pacote()
        self.usar(Path(self.temp.name) / "pc2")
        r = self.srv.trazer_pacote(f)
        self.assertEqual(r["trazidos"], 1)
        ids = [i["id"] for i in json.loads((self.srv.DADOS / "velho1.json").read_text(encoding="utf-8"))["items"]]
        self.assertEqual(len(set(ids)), 2)
        f.seek(0)
        r = self.srv.trazer_pacote(f)   # o mesmo pacote de novo
        self.assertEqual((r["iguais"], r["copias"]), (1, 0))
        g, _ = self.pacote()             # e a volta para o primeiro PC, onde o quadro ainda não tem id nem fundo
        self.usar(Path(self.temp.name) / "pc1")
        r = self.srv.trazer_pacote(g)
        self.assertEqual((r["iguais"], r["copias"]), (1, 0))
        self.assertEqual(self.titulos(), ["Antigo"])

    def test_titulo_repetido_ganha_marca_so_quando_ja_existe(self):
        self.quadro("x1", "Bombas")
        f, _ = self.pacote()
        self.usar(Path(self.temp.name) / "pc2")
        self.quadro("y1", "Bombas")
        r = self.srv.trazer_pacote(f)
        self.assertEqual(r["trazidos"], 1)
        self.assertEqual(self.titulos(), ["Bombas", "Bombas (trazido)"])

    def zip_feito(self, arquivos):
        import io, zipfile
        f = io.BytesIO()
        with zipfile.ZipFile(f, "w") as z:
            for nome, dados in arquivos.items():
                z.writestr(nome, dados)
        f.seek(0)
        return f

    def test_pacote_malicioso_nao_grava_fora_e_tira_imagem_externa(self):
        man = json.dumps({"formato": 1})
        ruim = {"title": "x", "items": [{"id": "a", "type": "image", "src": "https://exemplo.com/espiao.png", "x": 0, "y": 0, "w": 9, "h": 9},
                                        {"id": "b", "type": "text", "text": "fica", "x": 0, "y": 0, "w": 90}]}
        f = self.zip_feito({"manifesto.json": man, "../../fora.json": json.dumps(ruim), "quadros/../fora2.json": "{}",
                            "quadros/con.json": json.dumps(ruim), "quadros/bom.json": json.dumps(ruim),
                            "assets/" + "1" * 40 + ".png": self.PNG})   # sha1 não confere
        r = self.srv.trazer_pacote(f)
        self.assertEqual(r["trazidos"], 1)
        # desde a auditoria de 29/10/2026, a imagem externa tirada do quadro também é avisada (antes, saía calada)
        self.assertEqual([x["motivo"][:28] for x in r["falhas"]], ["imagem danificada", "1 item(ns) danificado(s) ou "])
        self.assertFalse((Path(self.temp.name) / "fora.json").exists())
        self.assertEqual(sorted(p.name for p in self.srv.DADOS.iterdir() if p.is_file()), ["bom.json"])
        itens = json.loads((self.srv.DADOS / "bom.json").read_text(encoding="utf-8"))["items"]
        self.assertEqual([i["id"] for i in itens], ["b"])

    def test_recusa_o_que_nao_e_pacote_ou_e_de_versao_nova(self):
        import io
        with self.assertRaisesRegex(ValueError, "não é um pacote"):
            self.srv.trazer_pacote(io.BytesIO(b"isto nao e zip"))
        with self.assertRaisesRegex(ValueError, "não é um pacote"):
            self.srv.trazer_pacote(self.zip_feito({"quadros/a.json": "{}"}))
        with self.assertRaisesRegex(ValueError, "versão mais nova"):
            self.srv.trazer_pacote(self.zip_feito({"manifesto.json": json.dumps({"formato": 99})}))

    def test_quadro_danificado_e_contado_e_o_resto_entra(self):
        f = self.zip_feito({"manifesto.json": json.dumps({"formato": 1}), "quadros/a.json": "{nao e json",
                            "quadros/b.json": json.dumps({"title": "B", "items": [], "layout": {"mode": "pages", "w": 1, "h": 1, "count": 1e9}}),
                            "quadros/c.json": json.dumps({"title": "C", "items": []})})
        r = self.srv.trazer_pacote(f)
        self.assertEqual((r["trazidos"], len(r["falhas"])), (1, 2))

    def test_zip_com_nomes_duplicados_e_recusado_antes_de_gravar(self):
        import io, warnings, zipfile
        self.quadro("controle", "Controle preservado")
        antes = {p.name: p.read_bytes() for p in self.srv.DADOS.iterdir()}
        quadro = json.dumps({"title": "Novo", "items": []})
        for duplicado in ("manifesto.json", "quadros/ambiguo.json", "assets/" + "a" * 40 + ".png"):
            with self.subTest(duplicado=duplicado):
                f = io.BytesIO()
                with warnings.catch_warnings():
                    warnings.simplefilter("ignore", UserWarning)
                    with zipfile.ZipFile(f, "w") as z:
                        z.writestr("manifesto.json", '{"formato":1}')
                        z.writestr("quadros/novo.json", quadro)
                        if duplicado != "manifesto.json":
                            z.writestr(duplicado, quadro)
                        z.writestr(duplicado, quadro)
                f.seek(0)
                with self.assertRaisesRegex(ValueError, "duplicad"):
                    self.srv.trazer_pacote(f)
                self.assertEqual({p.name: p.read_bytes() for p in self.srv.DADOS.iterdir()}, antes)

    def test_zip_que_incha_e_recusado_sem_extrair(self):
        f = self.zip_feito({"manifesto.json": json.dumps({"formato": 1}), "quadros/a.json": "{}"})
        with patch.object(self.srv, "LIMITE_DESCOMPRIMIDO", 10):   # o que o zip declara passa do limite
            with self.assertRaisesRegex(ValueError, "grande demais"):
                self.srv.trazer_pacote(f)
        self.assertEqual(list(self.srv.DADOS.glob("*.json")), [])

    def test_onedrive(self):
        with patch.dict("os.environ", {"OneDrive": self.temp.name}):
            self.assertTrue(self.srv.em_onedrive(Path(self.temp.name) / "Documentos" / "Giz Livre" / "quadros"))
        with patch.dict("os.environ", {"OneDrive": "", "OneDriveCommercial": "", "OneDriveConsumer": ""}):
            self.assertFalse(self.srv.em_onedrive(Path(self.temp.name) / "quadros"))



class DuasContasTests(unittest.TestCase):
    """Duas contas do Windows no mesmo PC (troca rápida de usuário): cada uma com seus dados e seu arquivo de conexão.
    A segunda não derruba a primeira e usa a próxima porta; uma não lê os quadros da outra."""

    def test_segunda_conta_usa_outra_porta_sem_derrubar_a_primeira(self):
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0)); porta = sock.getsockname()[1]
            procs = []
            try:
                def subir(pasta):
                    p = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--sem-janela", "--porta", str(porta),
                                          "--dados", pasta], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    procs.append(p)
                    arq = Path(pasta) / ".agente" / "conexao.json"
                    for _ in range(100):
                        if arq.exists():
                            return json.loads(arq.read_text(encoding="utf-8"))
                        time.sleep(.1)
                    raise RuntimeError("não abriu")
                ca = subir(a)
                urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{porta}/api/boards/daconta1", method="PUT",
                    data=json.dumps({"board": {"title": "Só da conta A", "items": []}, "revision": 0}).encode(),
                    headers={"X-Lousa": ca["token"], "Content-Type": "application/json"}), timeout=5).read()
                cb = subir(b)
                self.assertEqual(ca["porta"], porta)
                self.assertNotEqual(cb["porta"], porta)            # a segunda conta foi para a próxima porta
                self.assertIsNone(procs[0].poll())                  # e a primeira continua aberta
                # abrir de novo na mesma conta e pasta: não sobe outro servidor (só pediria outra janela ao que está aberto)
                c = subprocess.run([sys.executable, str(ROOT / "server.py"), "--sem-janela", "--porta", str(porta),
                                    "--dados", a], capture_output=True, timeout=30)
                self.assertEqual(c.returncode, 0)
                self.assertEqual(json.loads((Path(a) / ".agente" / "conexao.json").read_text(encoding="utf-8"))["pid"], procs[0].pid)
                for token in (cb["token"], ""):                     # a conta B não lê os quadros da conta A
                    req = urllib.request.Request(f"http://127.0.0.1:{porta}/api/boards", headers={"X-Lousa": token})
                    with self.assertRaises(urllib.error.HTTPError) as e:
                        urllib.request.urlopen(req, timeout=5)
                    self.assertEqual(e.exception.code, 401)
            finally:
                for p in procs:
                    p.terminate(); p.wait()


def server_mod():
    """O server.py como módulo, para testar funções soltas (carregado uma vez)."""
    global _SERVER_MOD
    if _SERVER_MOD is None:
        spec = importlib.util.spec_from_file_location("servidor_solto", ROOT / "server.py")
        _SERVER_MOD = importlib.util.module_from_spec(spec); spec.loader.exec_module(_SERVER_MOD)
    return _SERVER_MOD


_SERVER_MOD = None


class AuditorTests(unittest.TestCase):
    """Testes independentes do auditor externo (29/10/2026) que ainda não estavam na suíte, adaptados ao código atual."""

    def test_gravacao_atomica_que_falha_preserva_o_arquivo_anterior(self):
        s = server_mod()
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "quadro.json"; p.write_bytes(b"ANTIGO")
            with patch.object(s.os, "replace", side_effect=OSError("falha de disco simulada")):
                with self.assertRaises(OSError):
                    s.gravar_atomico(p, b"NOVO")
            self.assertEqual(p.read_bytes(), b"ANTIGO")
            self.assertEqual(list(Path(d).glob("*.tmp")), [])

    def test_pptx_com_tamanho_declarado_de_3_gb_e_recusado(self):
        # só os metadados do zip são adulterados (o conteúdo é minúsculo): a guarda vale antes de descompactar
        import io, struct, zipfile
        b = io.BytesIO()
        with zipfile.ZipFile(b, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("[Content_Types].xml", "<Types>presentationml.presentation.main</Types>")
            z.writestr("ppt/media/image1.png", b"x")
        raw = bytearray(b.getvalue()); ini = 0
        while (p := raw.find(b"PK\x01\x02", ini)) >= 0:
            n = struct.unpack_from("<H", raw, p + 28)[0]
            if bytes(raw[p + 46:p + 46 + n]) == b"ppt/media/image1.png":
                struct.pack_into("<I", raw, p + 24, 3_000_000_000)
            ini = p + 46 + n
        with self.assertRaises(ValueError):
            server_mod().checar_pptx(bytes(raw))


class JanelaPropriaTests(unittest.TestCase):
    """Janela própria (P60): o GizLivre.exe (Tauri) roda o server.py como processo filho, com --pai."""

    def test_servidor_sai_quando_a_janela_morre(self):
        with tempfile.TemporaryDirectory() as d:
            pai = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
            srv = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--sem-janela", "--porta", "0", "--dados", d,
                                    "--pai", str(pai.pid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   env={**os.environ, "GIZ_SEM_DIARIO": "1"})
            try:
                arq = Path(d) / ".agente" / "conexao.json"
                for _ in range(100):
                    if arq.exists():
                        break
                    time.sleep(.1)
                self.assertTrue(arq.exists())
                self.assertIsNone(srv.poll())                       # com a janela viva, o servidor fica
                pai.kill(); pai.wait()                              # a janela morre de repente (Gerenciador de Tarefas)
                self.assertEqual(srv.wait(timeout=15), 0)           # o servidor sai sozinho, sem ficar órfão
                self.assertFalse(arq.exists())                      # e apaga o arquivo de conexão
            finally:
                for p in (pai, srv):
                    if p.poll() is None:
                        p.kill(); p.wait()

    def test_quadro_corrompido_nao_derruba_a_galeria(self):
        # auditoria de 29/10/2026 (rodada 2): um arquivo corrompido não pode derrubar os quadros bons
        s = server_mod()
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "bom.json").write_text(json.dumps({"title": "Bom", "items": [], "updated": 1}), encoding="utf-8")
            (Path(d) / "ruim.json").write_text('{"title": "Ru', encoding="utf-8")
            with patch.object(s, "DADOS", Path(d)):
                s.RESUMOS.clear()
                self.assertEqual([q["id"] for q in s.listar_quadros()], ["bom"])

    def test_aviso_quando_ha_versao_antiga_para_todos_os_usuarios(self):
        # auditoria de 29/10/2026: o Inno permitia instalar para todos; a janela própria só instala na conta
        s = server_mod()
        self.assertIn("1.15.2", s.aviso_instalacao_para_todos(lambda: "1.15.2"))
        self.assertIn("administrador", s.aviso_instalacao_para_todos(lambda: "1.15.2"))

        def nada():
            raise FileNotFoundError
        self.assertEqual(s.aviso_instalacao_para_todos(nada), "")

    def test_gravacao_que_ja_chegou_termina_mesmo_com_a_janela_saindo(self):
        # auditoria de 29/10/2026 (rodada 2): ao fechar, esperar a gravação que já saiu. A janela sai logo depois de a
        # página mandar o quadro; o servidor (que sai junto com a janela) tem de terminar a gravação que já recebeu
        with tempfile.TemporaryDirectory() as d:
            pai = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0)); porta = sock.getsockname()[1]
            srv = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--sem-janela", "--porta", str(porta),
                                    "--dados", d, "--pai", str(pai.pid)], stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, env={**os.environ, "GIZ_SEM_DIARIO": "1"})
            try:
                arq = Path(d) / ".agente" / "conexao.json"
                for _ in range(100):
                    if arq.exists():
                        break
                    time.sleep(.1)
                token = json.loads(arq.read_text(encoding="utf-8"))["token"]
                corpo = json.dumps({"board": {"title": "Última", "items": []}, "revision": 0}).encode()
                c = socket.create_connection(("127.0.0.1", porta))
                c.sendall((f"PUT /api/boards/ultima HTTP/1.1\r\nHost: 127.0.0.1:{porta}\r\nX-Lousa: {token}\r\n"
                           f"Content-Type: application/json\r\nContent-Length: {len(corpo)}\r\n\r\n").encode())
                time.sleep(.3)
                pai.kill(); pai.wait()                  # a janela sai com a gravação a caminho
                time.sleep(1)
                c.sendall(corpo)                        # o resto da gravação chega depois
                c.settimeout(10)
                resposta = c.recv(200)
                c.close()
                self.assertIn(b" 200 ", resposta.split(b"\r\n")[0])
                self.assertEqual(srv.wait(timeout=20), 0)
                self.assertEqual(json.loads((Path(d) / "ultima.json").read_text(encoding="utf-8"))["title"], "Última")
            finally:
                for p in (pai, srv):
                    if p.poll() is None:
                        p.kill(); p.wait()

    def test_pasta_do_programa_e_dados_na_janela_propria(self):
        with tempfile.TemporaryDirectory() as raiz:
            codigo = ("import server, json; print(json.dumps([server.JANELA_PROPRIA, server.INSTALADO, str(server.RAIZ), "
                      "str(server.pasta_dados_padrao()), server.pode_instalar_sozinho()]))")
            env = {**os.environ, "GIZ_LIVRE_JANELA": "1", "GIZ_LIVRE_PASTA": raiz, "GIZ_SEM_DIARIO": "1"}
            r = json.loads(subprocess.run([sys.executable, "-c", codigo], cwd=ROOT, env=env, capture_output=True,
                                          text=True, timeout=30).stdout)
            self.assertEqual(r[:3], [True, True, str(Path(raiz).resolve())])
            self.assertNotEqual(Path(r[3]), Path(raiz).resolve() / "quadros")   # instalado: quadros em Documentos
            self.assertEqual(r[4], sys.platform == "win32")        # instalada: atualiza pelo Sobre
            (Path(raiz) / "portatil.txt").write_text("x", encoding="utf-8")
            r = json.loads(subprocess.run([sys.executable, "-c", codigo], cwd=ROOT, env=env, capture_output=True,
                                          text=True, timeout=30).stdout)
            self.assertEqual(Path(r[3]), Path(raiz).resolve() / "quadros")      # portátil: quadros ao lado do programa
            self.assertFalse(r[4])                                  # e não se atualiza sozinha (página de downloads)


class RestauracaoConcorrenteTests(unittest.TestCase):
    def test_duas_restauracoes_da_mesma_origem_respondem_sem_perder_dados(self):
        import threading
        from concurrent.futures import ThreadPoolExecutor
        spec = importlib.util.spec_from_file_location("servidor_restauracao", ROOT / "server.py")
        s = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(s)
        with tempfile.TemporaryDirectory(prefix="giz-restauracao-") as pasta:
            s.DADOS = Path(pasta)
            s.LIXEIRA = s.DADOS / "lixeira"
            s.LIXEIRA.mkdir()
            original = b'{"title":"Original preservado","items":[]}'
            (s.DADOS / "aula.json").write_bytes(original)
            nome = "aula_20261029-120001"
            origem = s.LIXEIRA / (nome + ".json")
            restaurado = b'{"title":"Restaurar uma unica copia","items":[]}'
            origem.write_bytes(restaurado)
            srv = s.Servidor(("127.0.0.1", 0), s.Handler)
            s.PORTA = srv.server_address[1]
            thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": .02}, daemon=True)
            thread.start()
            def restaurar():
                conn = http.client.HTTPConnection("127.0.0.1", s.PORTA, timeout=5)
                try:
                    conn.request("POST", "/api/lixeira/restaurar", json.dumps({"nome": nome}),
                                 {"X-Lousa": s.TOKEN, "Content-Type": "application/json"})
                    r = conn.getresponse()
                    return r.status, json.loads(r.read())
                except (http.client.RemoteDisconnected, ConnectionResetError):
                    return None, None
                finally:
                    conn.close()
            mover = s.os.replace
            tentativas = []
            def mover_devagar(src, dst, *args, **kwargs):
                if Path(src) == origem:
                    tentativas.append(dst)
                    time.sleep(.12)
                return mover(src, dst, *args, **kwargs)
            try:
                with patch.object(s.os, "replace", side_effect=mover_devagar):
                    with ThreadPoolExecutor(max_workers=2) as pool:
                        respostas = list(pool.map(lambda _: restaurar(), range(2)))
                self.assertGreaterEqual(len(tentativas), 1)
                self.assertEqual((s.DADOS / "aula.json").read_bytes(), original)
                self.assertEqual(len([p for p in s.DADOS.glob("*.json") if p.read_bytes() == restaurado]), 1)
                statuses = [r[0] for r in respostas]
                self.assertEqual(statuses.count(200), 1)
                self.assertTrue(all(code in (200, 404, 409) for code in statuses), respostas)
            finally:
                srv.shutdown()
                srv.server_close()
                thread.join(timeout=5)
                self.assertFalse(thread.is_alive())

    def test_duas_versoes_do_mesmo_quadro_restauradas_juntas_ganham_ids_diferentes(self):
        # validação no Linux da rc.2: as duas escolhiam o mesmo id e a segunda voltava 409 (que a página tomava por
        # sessão perdida)
        import threading
        from concurrent.futures import ThreadPoolExecutor
        spec = importlib.util.spec_from_file_location("servidor_restauracao2", ROOT / "server.py")
        s = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(s)
        with tempfile.TemporaryDirectory(prefix="giz-restauracao-") as pasta:
            s.DADOS = Path(pasta)
            s.LIXEIRA = s.DADOS / "lixeira"
            s.LIXEIRA.mkdir()
            nomes = ["aula_20261029-120001", "aula_20261029-120002"]
            for n, nome in enumerate(nomes):
                (s.LIXEIRA / (nome + ".json")).write_text(json.dumps({"title": f"Versão {n}", "items": []}))
            srv = s.Servidor(("127.0.0.1", 0), s.Handler)
            s.PORTA = srv.server_address[1]
            thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": .02}, daemon=True)
            thread.start()
            def restaurar(nome):
                conn = http.client.HTTPConnection("127.0.0.1", s.PORTA, timeout=5)
                try:
                    conn.request("POST", "/api/lixeira/restaurar", json.dumps({"nome": nome}),
                                 {"X-Lousa": s.TOKEN, "Content-Type": "application/json"})
                    r = conn.getresponse()
                    return r.status, json.loads(r.read())
                finally:
                    conn.close()
            mover = s.os.replace
            def mover_devagar(src, dst, *args, **kwargs):
                time.sleep(.12)
                return mover(src, dst, *args, **kwargs)
            try:
                with patch.object(s.os, "replace", side_effect=mover_devagar):
                    with ThreadPoolExecutor(max_workers=2) as pool:
                        respostas = list(pool.map(restaurar, nomes))
                self.assertEqual([r[0] for r in respostas], [200, 200], respostas)
                ids = {r[1]["id"] for r in respostas}
                self.assertEqual(len(ids), 2)
                self.assertEqual(sorted(json.loads((s.DADOS / f"{i}.json").read_text())["title"] for i in ids),
                                 ["Versão 0", "Versão 1"])
                self.assertEqual(s.ID_RESERVADOS, set())
            finally:
                srv.shutdown()
                srv.server_close()
                thread.join(timeout=5)

    def test_409_de_sessao_diz_que_e_de_sessao(self):
        spec = importlib.util.spec_from_file_location("servidor_sessao", ROOT / "server.py")
        s = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(s)
        import threading
        with tempfile.TemporaryDirectory(prefix="giz-sessao-") as pasta:
            s.DADOS = Path(pasta)
            srv = s.Servidor(("127.0.0.1", 0), s.Handler)
            s.PORTA = srv.server_address[1]
            thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": .02}, daemon=True)
            thread.start()
            try:
                conn = http.client.HTTPConnection("127.0.0.1", s.PORTA, timeout=5)
                conn.request("PUT", "/api/boards/q1", json.dumps({"board": {"title": "q", "items": []}, "revision": 0}),
                             {"X-Lousa": "codigo-velho", "Content-Type": "application/json"})
                r = conn.getresponse()
                self.assertEqual((r.status, json.loads(r.read()).get("sessao")), (409, True))
                conn.close()
            finally:
                srv.shutdown()
                srv.server_close()
                thread.join(timeout=5)

    def test_quadro_que_nao_sai_da_lixeira_devolve_a_miniatura_e_a_nova_tentativa_traz_os_dois(self):
        # auditoria da rc.3: com o quadro movido e a miniatura falhando, ela ficava na lixeira e a nova tentativa
        # dava 404; agora a miniatura vai antes e volta se o quadro não sair
        import threading
        spec = importlib.util.spec_from_file_location("servidor_miniatura", ROOT / "server.py")
        s = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(s)
        with tempfile.TemporaryDirectory(prefix="giz-miniatura-") as pasta:
            s.DADOS = Path(pasta)
            s.LIXEIRA = s.DADOS / "lixeira"
            s.LIXEIRA.mkdir()
            nome = "aula_20261030-120000"
            (s.LIXEIRA / f"{nome}.json").write_text('{"title":"Aula","items":[]}')
            (s.LIXEIRA / f"{nome}.png").write_bytes(b"miniatura")
            srv = s.Servidor(("127.0.0.1", 0), s.Handler)
            s.PORTA = srv.server_address[1]
            thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": .02}, daemon=True)
            thread.start()
            def restaurar():
                conn = http.client.HTTPConnection("127.0.0.1", s.PORTA, timeout=5)
                try:
                    conn.request("POST", "/api/lixeira/restaurar", json.dumps({"nome": nome}),
                                 {"X-Lousa": s.TOKEN, "Content-Type": "application/json"})
                    r = conn.getresponse()
                    return r.status, json.loads(r.read())
                finally:
                    conn.close()
            mover = s.os.replace
            def quadro_preso(src, dst, *args, **kwargs):
                if str(src).endswith(".json"):
                    raise OSError("arquivo em uso")
                return mover(src, dst, *args, **kwargs)
            try:
                with patch.object(s.os, "replace", side_effect=quadro_preso), patch.object(s, "registrar"):
                    status, corpo = restaurar()
                self.assertEqual(status, 500)
                self.assertIn("continua na lixeira", corpo["erro"])
                self.assertEqual((s.LIXEIRA / f"{nome}.png").read_bytes(), b"miniatura")
                self.assertFalse((s.DADOS / "aula.png").exists())
                status, corpo = restaurar()
                self.assertEqual((status, corpo["id"]), (200, "aula"))
                self.assertEqual((s.DADOS / "aula.png").read_bytes(), b"miniatura")
                self.assertTrue((s.DADOS / "aula.json").exists())
                self.assertFalse(any(s.LIXEIRA.iterdir()))
            finally:
                srv.shutdown()
                srv.server_close()
                thread.join(timeout=5)

    def test_fora_do_windows_a_pasta_da_conta_segue_o_xdg(self):
        spec = importlib.util.spec_from_file_location("servidor_xdg", ROOT / "server.py")
        s = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(s)
        from pathlib import PurePosixPath   # no Windows não se cria PosixPath: o caminho é só comparado
        with patch.object(s.os, "name", "posix"), patch.object(s, "Path", PurePosixPath),                 patch.dict(s.os.environ, {"XDG_DATA_HOME": "/dados/xdg"}):
            self.assertEqual(s.pasta_da_conta(), PurePosixPath("/dados/xdg/giz-livre"))
            s.DADOS_ESCOLHIDOS = False
            self.assertEqual(s.arquivo_conexao(), PurePosixPath("/dados/xdg/giz-livre/conexao.json"))


class RestauracaoPublicacaoTests(unittest.TestCase):
    """HTTP real, dados isolados e pausa antes da trava do destino, sem modificar o servidor."""

    def setUp(self):
        import threading
        self.temp = tempfile.TemporaryDirectory(prefix="giz-restauracao-publicacao-")
        self.addCleanup(self.temp.cleanup)
        spec = importlib.util.spec_from_file_location("servidor_publicacao_concorrente", ROOT / "server.py")
        self.s = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.s)
        self.s.DADOS = Path(self.temp.name)
        self.s.LIXEIRA = self.s.DADOS / "lixeira"
        self.s.LIXEIRA.mkdir()
        (self.s.DADOS / "assets").mkdir()
        self.bid = "same"
        self.nome = self.bid + "_20261030-120001"
        self.original = {"title": "Conteúdo da lixeira",
                         "items": [{"id": "texto-antigo", "type": "text", "text": "Não perder a origem",
                                    "x": 10, "y": 10, "w": 200}],
                         "background": {"color": "#ffffff", "pattern": "none"}}
        self.origem = self.s.LIXEIRA / (self.nome + ".json")
        self.bytes_origem = json.dumps(self.original, ensure_ascii=False).encode("utf-8")
        self.origem.write_bytes(self.bytes_origem)
        self.mini_origem = self.s.LIXEIRA / (self.nome + ".png")
        self.png_origem = bytes.fromhex("89504e470d0a1a0a") + b"miniatura da lixeira"
        self.mini_origem.write_bytes(self.png_origem)
        self.pausar = False
        self.escolheu = threading.Event()
        self.liberar = threading.Event()
        self.segunda_iniciou = threading.Event()
        self.contexto = threading.local()
        contador = threading.Lock()
        self.iniciadas = 0
        teste = self

        class HandlerTeste(self.s.Handler):
            def _restaurar(handler):
                with contador:
                    teste.iniciadas += 1
                    if teste.iniciadas == 2:
                        teste.segunda_iniciou.set()
                teste.contexto.restaurando = True
                teste.contexto.pausou = False
                try:
                    return super()._restaurar()
                finally:
                    teste.contexto.restaurando = False

        trava_original = self.s.trava

        def trava_com_pausa(bid):
            if (self.pausar and bid == self.bid and getattr(self.contexto, "restaurando", False)
                    and not self.contexto.pausou):
                self.contexto.pausou = True
                self.id_escolhido = bid
                self.escolheu.set()
                if not self.liberar.wait(timeout=10):
                    raise TimeoutError("o teste não liberou a restauração antes da trava do destino")
            return trava_original(bid)

        interceptacao = patch.object(self.s, "trava", side_effect=trava_com_pausa)
        interceptacao.start()
        self.addCleanup(interceptacao.stop)
        self.http = self.s.Servidor(("127.0.0.1", 0), HandlerTeste)
        self.s.PORTA = self.http.server_address[1]
        self.thread = threading.Thread(target=self.http.serve_forever, kwargs={"poll_interval": .02}, daemon=True)
        self.addCleanup(self.encerrar)
        self.thread.start()

    def encerrar(self):
        self.liberar.set()
        self.http.shutdown()
        self.http.server_close()
        self.thread.join(timeout=5)
        self.assertFalse(self.thread.is_alive(), "servidor temporário não terminou")

    def pedido(self, rota, metodo="POST", dados=None, tipo="application/json"):
        corpo = dados if isinstance(dados, bytes) else json.dumps(dados).encode("utf-8") if dados is not None else None
        conn = http.client.HTTPConnection("127.0.0.1", self.s.PORTA, timeout=15)
        try:
            conn.request(metodo, rota, corpo, {"X-Lousa": self.s.TOKEN, "Content-Type": tipo})
            resposta = conn.getresponse()
            return resposta.status, json.loads(resposta.read())
        finally:
            conn.close()

    def restaurar(self):
        return self.pedido("/api/lixeira/restaurar", dados={"nome": self.nome})

    def conferir_restaurado(self, resposta):
        status, corpo = resposta
        self.assertEqual(status, 200, resposta)
        bid = corpo.get("id")
        self.assertTrue(isinstance(bid, str) and self.s.ID_OK.fullmatch(bid), resposta)
        self.assertEqual(json.loads((self.s.DADOS / (bid + ".json")).read_text(encoding="utf-8")), self.original)
        self.assertEqual((self.s.DADOS / (bid + ".png")).read_bytes(), self.png_origem)
        self.assertFalse(self.origem.exists())
        self.assertFalse(self.mini_origem.exists())
        self.assertEqual(self.s.ID_RESERVADOS, set())
        return bid

    def disputar_publicacao(self, operacao):
        import base64
        import io
        import zipfile
        from concurrent.futures import ThreadPoolExecutor
        publicado = {"title": "Conteúdo recém-publicado por " + operacao,
                     "items": [{"id": "texto-novo", "type": "text", "text": "Não sobrescrever este quadro",
                                "x": 20, "y": 20, "w": 250}],
                     "background": {"color": "#abcdef", "pattern": "none"}}
        png_publicado = bytes.fromhex("89504e470d0a1a0a") + b"miniatura recem-publicada"
        self.pausar = True
        with ThreadPoolExecutor(max_workers=1) as pool:
            futuro = pool.submit(self.restaurar)
            try:
                self.assertTrue(self.escolheu.wait(timeout=10), "a restauração não chegou à barreira")
                self.assertEqual(self.id_escolhido, self.bid)
                self.assertFalse((self.s.DADOS / (self.bid + ".json")).exists())
                self.assertEqual(self.origem.read_bytes(), self.bytes_origem)
                if operacao == "criacao":
                    publicacao = self.pedido("/api/boards/" + self.bid, "PUT", {
                        "board": publicado, "revision": 0,
                        "thumb": "data:image/png;base64," + base64.b64encode(png_publicado).decode("ascii")})
                    self.assertEqual(publicacao[0], 200, publicacao)
                    self.assertEqual(publicacao[1]["revision"], 1)
                else:
                    pacote = io.BytesIO()
                    with zipfile.ZipFile(pacote, "w", zipfile.ZIP_DEFLATED) as z:
                        z.writestr("manifesto.json", json.dumps({"formato": self.s.FORMATO_PACOTE}))
                        z.writestr("quadros/" + self.bid + ".json", json.dumps(publicado))
                        z.writestr("quadros/" + self.bid + ".png", png_publicado)
                    publicacao = self.pedido("/api/pacote", dados=pacote.getvalue(), tipo="application/zip")
                    self.assertEqual(publicacao[0], 200, publicacao)
                    self.assertEqual((publicacao[1]["trazidos"], publicacao[1]["copias"], publicacao[1]["falhas"]),
                                     (1, 0, []))
                destino = self.s.DADOS / (self.bid + ".json")
                bytes_publicados = destino.read_bytes()
                self.assertEqual(json.loads(bytes_publicados)["items"], publicado["items"])
                self.assertEqual(sem_marca((self.s.DADOS / (self.bid + ".png")).read_bytes()), png_publicado)
            finally:
                self.liberar.set()
            resposta = futuro.result(timeout=20)

        self.assertEqual(destino.read_bytes(), bytes_publicados,
                         "a restauração sobrescreveu o quadro publicado enquanto aguardava a trava; "
                         f"publicacao={publicacao[0]}, restauracao={resposta[0]}, "
                         f"origem_na_lixeira={self.origem.exists()}")
        self.assertEqual(sem_marca((self.s.DADOS / (self.bid + ".png")).read_bytes()), png_publicado,
                         "a miniatura recém-publicada deve ficar intacta")
        if resposta[0] == 200:
            self.assertNotEqual(resposta[1].get("id"), self.bid, "sucesso precisa usar outro id")
            self.conferir_restaurado(resposta)
        else:
            self.assertIn(resposta[0], (409, 412, 423), resposta)
            self.assertTrue(resposta[1].get("erro"), "conflito deve explicar o motivo")
            self.assertEqual(self.origem.read_bytes(), self.bytes_origem,
                             "conflito não pode consumir nem alterar a origem na lixeira")
            self.assertEqual(self.mini_origem.read_bytes(), self.png_origem)
            self.assertEqual(self.s.ID_RESERVADOS, set())
            # O conflito é recuperável: uma nova tentativa conserva os dois conteúdos.
            self.assertNotEqual(self.conferir_restaurado(self.restaurar()), self.bid)
        self.assertEqual(destino.read_bytes(), bytes_publicados)
        self.assertEqual(sem_marca((self.s.DADOS / (self.bid + ".png")).read_bytes()), png_publicado)
        self.assertEqual(len(list(self.s.DADOS.glob("*.json"))), 2)

    def test_restauracao_nao_sobrescreve_criacao_publicada_durante_a_pausa(self):
        self.disputar_publicacao("criacao")

    def test_restauracao_nao_sobrescreve_pacote_publicado_durante_a_pausa(self):
        self.disputar_publicacao("pacote")

    def test_controle_restauracao_sem_concorrencia_preserva_quadro_e_miniatura(self):
        self.assertEqual(self.conferir_restaurado(self.restaurar()), self.bid)
        self.assertEqual(len(list(self.s.DADOS.glob("*.json"))), 1)

    def test_controle_duas_restauracoes_da_mesma_origem_tem_um_sucesso_e_uma_recusa(self):
        from concurrent.futures import ThreadPoolExecutor
        self.pausar = True
        with ThreadPoolExecutor(max_workers=2) as pool:
            primeira = pool.submit(self.restaurar)
            try:
                self.assertTrue(self.escolheu.wait(timeout=10), "primeiro pedido não chegou à barreira")
                segunda = pool.submit(self.restaurar)
                self.assertTrue(self.segunda_iniciou.wait(timeout=10), "segundo pedido não começou")
            finally:
                self.liberar.set()
            respostas = [primeira.result(timeout=20), segunda.result(timeout=20)]
        statuses = [r[0] for r in respostas]
        self.assertEqual(statuses.count(200), 1, respostas)
        self.assertTrue(all(code in (200, 404, 409, 412, 423) for code in statuses), respostas)
        self.conferir_restaurado(next(r for r in respostas if r[0] == 200))
        self.assertTrue(next(r for r in respostas if r[0] != 200)[1].get("erro"))
        self.assertEqual(len(list(self.s.DADOS.glob("*.json"))), 1)


class IdPublicavelTests(unittest.TestCase):
    """Contrato único de quem publica um quadro com id novo (auditoria da rc.4: o agente de IA e a cópia na
    importação escolhiam o id sem conferir de novo sob a trava)."""

    def setUp(self):
        spec = importlib.util.spec_from_file_location("servidor_id", ROOT / "server.py")
        self.s = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.s)
        self.temp = tempfile.TemporaryDirectory(prefix="giz-id-")
        self.s.DADOS = Path(self.temp.name)
        self.s.LIXEIRA = self.s.DADOS / "lixeira"

    def tearDown(self):
        self.temp.cleanup()

    def test_id_publicado_por_outro_no_meio_passa_ao_candidato_seguinte(self):
        import threading
        s = self.s
        escolheu, liberar, resultado = threading.Event(), threading.Event(), {}
        original = s.trava

        def trava_com_pausa(bid):
            # pausa só o publicador, entre reservar "x" e pegar a trava dele
            if bid == "x" and threading.current_thread().name == "publicador":
                escolheu.set()
                liberar.wait(5)
            return original(bid)

        def publicar():
            with s.id_publicavel(iter(["x", "y", "z"])) as bid:
                (s.DADOS / f"{bid}.json").write_text("do publicador")
                resultado["id"] = bid

        with patch.object(s, "trava", side_effect=trava_com_pausa):
            t = threading.Thread(target=publicar, name="publicador")
            t.start()
            self.assertTrue(escolheu.wait(5))
            with original("x"):   # outro escritor (criação na revisão 0, importação) publica "x" no meio
                (s.DADOS / "x.json").write_text("do outro")
            liberar.set()
            t.join(5)
        self.assertEqual(resultado.get("id"), "y")
        self.assertEqual((s.DADOS / "x.json").read_text(), "do outro")
        self.assertEqual((s.DADOS / "y.json").read_text(), "do publicador")
        self.assertEqual(s.ID_RESERVADOS, set())

    def test_agente_e_copia_na_importacao_passam_pelo_contrato(self):
        import io, zipfile
        s = self.s
        chamadas = []
        real = s.id_publicavel

        def espia(candidatos):
            chamadas.append(1)
            return real(candidatos)

        with patch.object(s, "id_publicavel", side_effect=espia):
            r = s.criar_quadro_agente({"titulo": "Do agente"})
            self.assertTrue((s.DADOS / f"{r['quadro']}.json").exists())
            self.assertEqual(len(chamadas), 1)
            # um quadro com o mesmo id e conteúdo diferente: a importação traz como cópia
            (s.DADOS / "aula.json").write_text(json.dumps({"title": "Aula daqui", "items": []}), encoding="utf-8")
            f = io.BytesIO()
            with zipfile.ZipFile(f, "w") as z:
                z.writestr("manifesto.json", '{"formato":1}')
                z.writestr("quadros/aula.json", json.dumps({"title": "Aula de lá", "items": []}))
            f.seek(0)
            self.assertEqual(s.trazer_pacote(f)["copias"], 1)
            self.assertEqual(len(chamadas), 2)
        self.assertEqual(json.loads((s.DADOS / "aula.json").read_text(encoding="utf-8"))["title"], "Aula daqui")


@unittest.skipUnless((ROOT / "scripts/montar_janela.py").exists(), "sem scripts/montar_janela.py")
class MontagemTests(unittest.TestCase):
    def test_compilar_passa_as_features_ao_cargo(self):
        # auditoria da rc.2 (GL-D02): o --features tinha ido parar dentro de um comentário e sumia do comando
        sys.path.insert(0, str(ROOT / "scripts"))
        import montar_janela
        from unittest import mock
        with mock.patch.object(montar_janela.subprocess, "run") as run, mock.patch.object(montar_janela.shutil, "copy2"):
            montar_janela.compilar(None, ["so-janela", "sem-filho"], "teste")
            montar_janela.compilar(None, [], "teste")
        com, sem = run.call_args_list[0].args[0], run.call_args_list[1].args[0]
        self.assertEqual(com[-2:], ["--features", "so-janela,sem-filho"])
        self.assertIn("--locked", com)
        self.assertNotIn("--features", sem)

    def test_textos_dos_zips_nao_tem_link_local_quebrado(self):
        # auditoria da rc.4 (GL-D05): o README dos zips apontava para 15 arquivos que só existem no repositório
        import re
        sys.path.insert(0, str(ROOT / "scripts"))
        import montar_janela
        no_zip = set(montar_janela.TEXTOS)
        for destino, origem in montar_janela.TEXTOS.items():
            if not origem.endswith(".md"):
                continue
            texto = montar_janela.links_do_pacote((ROOT / origem).read_text(encoding="utf-8"), origem, "9.9.9")
            for _, alvo in montar_janela.LINK.findall(texto):
                if re.match(r"[a-z][a-z0-9+.-]*:", alvo, re.I) or alvo.startswith("#"):
                    continue
                with self.subTest(texto=destino, link=alvo):
                    self.assertIn(alvo.partition("#")[0], no_zip)
        readme = montar_janela.links_do_pacote("[a](docs/img/capa.png) [b](LICENSE)", "README.md", "9.9.9")
        self.assertEqual(readme, "[a](https://github.com/HeraldoAntunes/giz-livre/blob/v9.9.9/docs/img/capa.png) [b](LICENSE)")


class FalhaDeDisco:
    """Faz falhar a n-ésima operação de disco do servidor (criar o temporário, fsync, trocar ou mover arquivo) e, com
    `seguintes`, todas as depois dela, como um disco que enche ou some no meio. Apagar arquivo continua funcionando."""

    def __init__(self, n, seguintes):
        self.n, self.seguintes, self.chamadas, self.falhas = n, seguintes, 0, 0

    def _talvez(self, real):
        def f(*a, **kw):
            self.chamadas += 1
            if self.chamadas == self.n or (self.seguintes and self.chamadas > self.n):
                self.falhas += 1
                raise OSError(28, "disco cheio (simulado)")
            return real(*a, **kw)
        return f

    def __enter__(self):
        self._p = [patch.object(os, "replace", self._talvez(os.replace)), patch.object(os, "rename", self._talvez(os.rename)),
                   patch.object(os, "fsync", self._talvez(os.fsync)),
                   patch.object(tempfile, "mkstemp", self._talvez(tempfile.mkstemp))]
        for p in self._p:
            p.start()
        return self

    def __exit__(self, *exc):
        for p in reversed(self._p):
            p.stop()


def sha(caminho: Path):
    import hashlib
    if not caminho.is_file():
        return None
    dados = caminho.read_bytes()
    return hashlib.sha256(sem_marca(dados) if caminho.suffix == ".png" else dados).hexdigest()


class GravacaoComFalhaDeDiscoTests(unittest.TestCase):
    """Quadro e miniatura com falha em cada operação de disco (auditoria da rc.5). Contrato conferido pelos bytes:
    o quadro fica inteiro com o conteúdo de antes ou com o novo, nunca pela metade; a resposta diz a verdade (200 só
    se o novo ficou, senão 500, nunca a conexão cortada nem um falso conflito); a miniatura é a do próprio quadro ou
    nenhuma (a página faz outra ao fechar o quadro), nunca solta na galeria ou na lixeira; nenhum temporário fica; e,
    com o disco de volta, a nova tentativa chega ao estado completo."""
    J0, P0 = b'{"title":"Antes","items":[],"_rev":0}', b"\x89PNG\r\n\x1a\nminiatura-antes"
    P1 = b"\x89PNG\r\n\x1a\nminiatura-nova"
    casos_com_falha = 0   # contado para o relatório de tests/prova_gravacao.py

    @classmethod
    def setUpClass(cls):
        import threading
        spec = importlib.util.spec_from_file_location("servidor_falha_disco", ROOT / "server.py")
        cls.s = s = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(s)
        s.registrar = s.diario = lambda *a, **kw: None
        cls.pasta = tempfile.TemporaryDirectory(prefix="giz-falha-disco-")
        s.DADOS = Path(cls.pasta.name)
        cls.srv = s.Servidor(("127.0.0.1", 0), s.Handler)
        s.PORTA = cls.srv.server_address[1]
        cls.thread = threading.Thread(target=cls.srv.serve_forever, kwargs={"poll_interval": .02}, daemon=True)
        cls.thread.start()
        cls.n = 0

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        cls.thread.join(timeout=5)
        cls.pasta.cleanup()

    def novo_lugar(self):
        type(self).n += 1
        d = Path(self.pasta.name) / f"caso{self.n}"
        (d / "lixeira").mkdir(parents=True)
        self.s.DADOS, self.s.LIXEIRA = d, d / "lixeira"
        return d

    def pedir(self, metodo, rota, corpo):
        conn = http.client.HTTPConnection("127.0.0.1", self.s.PORTA, timeout=10)
        try:
            conn.request(metodo, rota, json.dumps(corpo) if corpo is not None else None,
                         {"X-Lousa": self.s.TOKEN, "Content-Type": "application/json"})
            r = conn.getresponse()
            return r.status, json.loads(r.read() or b"{}")
        except (http.client.RemoteDisconnected, ConnectionResetError):
            return "conexão cortada", {}
        finally:
            conn.close()

    def sem_temporarios(self, d):
        self.assertEqual([p.name for p in d.rglob("*.tmp")], [])

    def casos(self, rodar):
        """Roda `rodar(falha)` com a 1ª, 2ª... operação falhando, nos dois modos, até sobrar uma rodada sem falha."""
        vistos = 0
        for seguintes in (False, True):
            for n in range(1, 40):
                with self.subTest(falha=n, seguintes=seguintes):
                    d = self.novo_lugar()
                    falha = FalhaDeDisco(n, seguintes)
                    rodar(d, falha)
                    self.sem_temporarios(d)
                    self.assertEqual(self.s.ID_RESERVADOS, set())
                if not falha.falhas:
                    break
                vistos += 1
                GravacaoComFalhaDeDiscoTests.casos_com_falha += 1
        self.assertGreater(vistos, 2)   # o cenário passou mesmo por várias operações de disco

    def test_salvar_quadro_com_miniatura(self):
        dados = lambda: {"board": {"title": "Depois", "items": [{"id": "a", "type": "text", "x": 1, "y": 2, "text": "x"}]},
                         "revision": 0, "thumb": "data:image/png;base64," + __import__("base64").b64encode(self.P1).decode()}

        def rodar(d, falha):
            (d / "q.json").write_bytes(self.J0)
            (d / "q.png").write_bytes(self.P0)
            with falha:
                status, corpo = self.pedir("PUT", "/api/boards/q", dados())
            atual = json.loads((d / "q.json").read_bytes())
            if status == 200:
                self.assertEqual((atual["_rev"], atual["items"][0]["text"]), (1, "x"))
                self.assertIn(sha(d / "q.png"), (sha_p1, None))
                pacote = dados()
                pacote["revision"] = 1
            else:
                self.assertEqual(status, 500, corpo)
                self.assertEqual((d / "q.json").read_bytes(), self.J0)
                self.assertEqual((d / "q.png").read_bytes(), self.P0)
                pacote = dados()
            self.assertEqual(self.pedir("PUT", "/api/boards/q", pacote)[0], 200)   # disco de volta
            self.assertEqual(json.loads((d / "q.json").read_bytes())["items"][0]["text"], "x")
            self.assertEqual(sha(d / "q.png"), sha_p1)
        sha_p1 = __import__("hashlib").sha256(self.P1).hexdigest()
        self.casos(rodar)

    def test_salvar_so_a_miniatura(self):
        corpo = {"thumb": "data:image/png;base64," + __import__("base64").b64encode(self.P1).decode()}

        def rodar(d, falha):
            (d / "q.json").write_bytes(self.J0)
            (d / "q.png").write_bytes(self.P0)
            with falha:
                status, _ = self.pedir("PUT", "/api/thumbs/q", corpo)
            esperado = self.P1 if status == 200 else self.P0
            if status != 200:
                self.assertEqual(status, 500)
            self.assertEqual(sem_marca((d / "q.png").read_bytes()), esperado)
            self.assertEqual((d / "q.json").read_bytes(), self.J0)
            self.assertEqual(self.pedir("PUT", "/api/thumbs/q", corpo)[0], 200)
            self.assertEqual(sem_marca((d / "q.png").read_bytes()), self.P1)
        self.casos(rodar)

    def test_excluir_quadro_com_miniatura(self):
        def rodar(d, falha):
            (d / "q.json").write_bytes(self.J0)
            (d / "q.png").write_bytes(self.P0)
            with falha:
                status, corpo = self.pedir("DELETE", "/api/boards/q", None)
            if status == 200:
                nome = corpo["lixeira"]
                self.assertEqual((d / "lixeira" / f"{nome}.json").read_bytes(), self.J0)
                self.assertIn(sha(d / "lixeira" / f"{nome}.png"), (__import__("hashlib").sha256(self.P0).hexdigest(), None))
                self.assertFalse((d / "q.png").exists())   # nada solto na galeria ocupando o id
            else:
                self.assertEqual(status, 500, corpo)
                self.assertEqual(((d / "q.json").read_bytes(), (d / "q.png").read_bytes()), (self.J0, self.P0))
                self.assertEqual(list((d / "lixeira").iterdir()), [])
                status, corpo = self.pedir("DELETE", "/api/boards/q", None)
                self.assertEqual(status, 200)
                self.assertEqual((d / "lixeira" / f"{corpo['lixeira']}.png").read_bytes(), self.P0)
            self.assertEqual(sorted(p.name for p in d.iterdir()), ["lixeira"])
            soltas = [p for p in (d / "lixeira").glob("*.png") if not p.with_suffix(".json").is_file()]
            self.assertEqual(soltas, [])
        self.casos(rodar)

    def test_restaurar_quadro_com_miniatura(self):
        nome = "q_20261030-120000"

        def rodar(d, falha, ocupado=False):
            (d / "lixeira" / f"{nome}.json").write_bytes(self.J0)
            (d / "lixeira" / f"{nome}.png").write_bytes(self.P0)
            if ocupado:
                (d / "q.json").write_bytes(b'{"title":"Outro","items":[]}')
            with falha:
                status, corpo = self.pedir("POST", "/api/lixeira/restaurar", {"nome": nome})
            if status != 200:
                self.assertEqual(status, 500, corpo)
                self.assertEqual(((d / "lixeira" / f"{nome}.json").read_bytes(),
                                  (d / "lixeira" / f"{nome}.png").read_bytes()), (self.J0, self.P0))
                status, corpo = self.pedir("POST", "/api/lixeira/restaurar", {"nome": nome})
                self.assertEqual(status, 200)
                self.assertEqual((d / f"{corpo['id']}.png").read_bytes(), self.P0)
            novo = corpo["id"]
            self.assertEqual((d / f"{novo}.json").read_bytes(), self.J0)
            self.assertIn((d / f"{novo}.png").read_bytes() if (d / f"{novo}.png").exists() else None, (self.P0, None))
            self.assertEqual(list((d / "lixeira").iterdir()), [])
            if ocupado:
                self.assertNotEqual(novo, "q")
                self.assertEqual((d / "q.json").read_bytes(), b'{"title":"Outro","items":[]}')
                self.assertFalse((d / "q.png").exists())
            soltas = [p for p in d.glob("*.png") if not p.with_suffix(".json").is_file()]
            self.assertEqual(soltas, [])
        self.casos(rodar)
        self.casos(lambda d, falha: rodar(d, falha, ocupado=True))

    def test_restaurar_nunca_deixa_o_quadro_nos_dois_lugares(self):
        # mover entre pastas com shutil.move, se a troca falha, vira copiar e apagar: com o apagar falhando, o quadro
        # ficava na galeria e na lixeira, e a nova tentativa fazia outra cópia
        nome = "q_20261030-120000"
        d = self.novo_lugar()
        (d / "lixeira" / f"{nome}.json").write_bytes(self.J0)
        with FalhaDeDisco(1, False), patch.object(os, "unlink", side_effect=OSError(13, "em uso (simulado)")), \
                patch.object(os, "remove", side_effect=OSError(13, "em uso (simulado)")):
            status, _ = self.pedir("POST", "/api/lixeira/restaurar", {"nome": nome})
        self.assertEqual(status, 500)
        self.assertEqual(list(d.glob("*.json")), [])
        self.assertEqual(self.pedir("POST", "/api/lixeira/restaurar", {"nome": nome})[0], 200)
        self.assertEqual([p.read_bytes() for p in d.glob("*.json")], [self.J0])

    def test_morte_entre_mover_o_quadro_e_a_miniatura_nao_deixa_miniatura_solta(self):
        # sem diário do par: o programa morto entre os dois movimentos (excluir e restaurar) deixa só a miniatura para
        # trás; ao abrir, ela sai, e o id volta a ficar livre
        d = self.novo_lugar()
        lix = d / "lixeira"
        for p, b in ((d / "solta.png", self.P0), (d / "q.json", self.J0), (d / "q.png", self.P0),
                     (lix / "r_20261030-120000.png", self.P0), (lix / "s_20261030-120000.json", self.J0),
                     (lix / "s_20261030-120000.png", self.P1), (d / "reservada.png", self.P1)):
            p.write_bytes(b)
        self.s.ID_RESERVADOS.add("reservada")   # uma publicação em andamento com esse id
        try:
            self.assertEqual(self.s.limpar_miniaturas_soltas(), 2)
        finally:
            self.s.ID_RESERVADOS.discard("reservada")
        self.assertEqual(sorted(p.name for p in d.glob("*.png")), ["q.png", "reservada.png"])
        self.assertEqual([p.name for p in lix.glob("*.png")], ["s_20261030-120000.png"])
        self.assertEqual(((d / "q.png").read_bytes(), (lix / "s_20261030-120000.png").read_bytes()), (self.P0, self.P1))
        with self.s.id_publicavel(iter(["solta", "outro"])) as novo:
            self.assertEqual(novo, "solta")

    def test_miniatura_que_chega_depois_de_excluir_nao_fica_solta(self):
        # a existência do quadro era conferida antes da trava: um excluir no meio deixava a miniatura na galeria
        d = self.novo_lugar()
        (d / "q.json").write_bytes(self.J0)
        real = self.s.trava

        def excluir_antes(bid):
            if bid == "q" and (d / "q.json").exists():
                os.replace(d / "q.json", d / "lixeira" / "q_20261030-120000.json")
            return real(bid)
        corpo = {"thumb": "data:image/png;base64," + __import__("base64").b64encode(self.P1).decode()}
        with patch.object(self.s, "trava", side_effect=excluir_antes):
            status, _ = self.pedir("PUT", "/api/thumbs/q", corpo)
        self.assertEqual(status, 404)
        self.assertEqual(list(d.glob("*.png")), [])

    def test_trazer_quadro_sem_miniatura_nao_herda_uma_avulsa(self):
        import io
        import zipfile
        d = self.novo_lugar()
        (d / "q.png").write_bytes(self.P0)   # avulsa, de outro conteúdo
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("manifesto.json", json.dumps({"formato": 1}))
            z.writestr("quadros/q.json", json.dumps({"title": "Do outro PC", "items": []}))
        buf.seek(0)
        self.assertEqual(self.s.trazer_pacote(buf)["trazidos"], 1)
        self.assertTrue((d / "q.json").exists())
        self.assertFalse((d / "q.png").exists())

    # provas independentes da 1.16.0 (ramo provas-1.16.0), defeito A: o quadro trazido por pacote fica com _rev 0, e um
    # PUT de criação com revision 0 no mesmo id o sobrescrevia sem 412 e sem lixeira
    def trazer(self, d, bid="q", titulo="Do outro PC"):
        import io
        import zipfile
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("manifesto.json", json.dumps({"formato": 1}))
            z.writestr(f"quadros/{bid}.json", json.dumps({"title": titulo, "items": []}))
        buf.seek(0)
        self.assertEqual(self.s.trazer_pacote(buf)["trazidos"], 1)
        return (d / f"{bid}.json").read_bytes()

    def test_criar_por_cima_de_quadro_trazido_da_412(self):
        d = self.novo_lugar()
        antes = self.trazer(d)
        status, _ = self.pedir("PUT", "/api/boards/q", {"board": {"title": "Novo", "items": []}, "revision": 0,
                                                        "criar": True})
        self.assertEqual(status, 412)
        self.assertEqual((d / "q.json").read_bytes(), antes)
        # excluído e restaurado, continua protegido
        nome = self.pedir("DELETE", "/api/boards/q", None)[1]["lixeira"]
        self.assertEqual(self.pedir("POST", "/api/lixeira/restaurar", {"nome": nome})[1]["id"], "q")
        status, _ = self.pedir("PUT", "/api/boards/q", {"board": {"title": "Novo", "items": []}, "revision": 0,
                                                        "criar": True})
        self.assertEqual(status, 412)
        self.assertEqual((d / "q.json").read_bytes(), antes)

    def test_criar_sem_o_pedido_explicito_tambem_nao_sobrescreve_quadro_trazido(self):
        # o repro da nuvem (tests/provas/repro_revisao_zero.py): PUT com revision 0 e sem "criar"
        d = self.novo_lugar()
        antes = self.trazer(d)
        self.assertEqual(self.pedir("PUT", "/api/boards/q", {"board": {"title": "Outro", "items": []}, "revision": 0})[0],
                         412)
        self.assertEqual((d / "q.json").read_bytes(), antes)

    def test_abrir_quadro_trazido_e_salvar_continua_valendo(self):
        d = self.novo_lugar()
        self.trazer(d)
        rev = json.loads((d / "q.json").read_bytes())["_rev"]   # a página salva com a revisão que leu
        status, corpo = self.pedir("PUT", "/api/boards/q", {"board": {"title": "Editado", "items": []}, "revision": rev})
        self.assertEqual((status, corpo.get("revision")), (200, rev + 1))
        self.assertEqual(json.loads((d / "q.json").read_bytes())["title"], "Editado")
        # trazido por uma versão anterior (revisão 0): abrir e salvar a primeira edição segue valendo
        (d / "velho.json").write_text(json.dumps({"title": "Velho", "items": [], "_rev": 0}))
        self.assertEqual(self.pedir("PUT", "/api/boards/velho", {"board": {"title": "V2", "items": []}, "revision": 0})[0],
                         200)
        status, _ = self.pedir("PUT", "/api/boards/novo1", {"board": {"title": "N", "items": []}, "revision": 0,
                                                            "criar": True})
        self.assertEqual(status, 200)   # criar num id livre segue valendo

    # defeito B: a página grava o quadro e só uns segundos depois a miniatura; uma queda no meio deixava a miniatura
    # velha na galeria, com o quadro novo
    def envelhecer(self, png: Path, segundos: float):
        t = time.time() - segundos
        os.utime(png, (t, t))

    def test_miniatura_mais_velha_que_o_quadro_nao_aparece(self):
        d = self.novo_lugar()
        self.assertEqual(self.pedir("PUT", "/api/boards/q", {"board": {"title": "Q", "items": []}, "revision": 0})[0], 200)
        (d / "q.png").write_bytes(self.P0)
        self.envelhecer(d / "q.png", 30)   # a miniatura de antes; o quadro acabou de mudar e o servidor caiu
        self.assertFalse(next(b for b in self.s.listar_quadros() if b["id"] == "q")["thumb"])
        self.assertEqual(self.pedir("GET", "/thumbs/q.png", None)[0], 404)
        corpo = {"thumb": "data:image/png;base64," + __import__("base64").b64encode(self.P1).decode()}
        self.assertEqual(self.pedir("PUT", "/api/thumbs/q", corpo)[0], 200)   # a página fez outra ao fechar
        self.assertTrue(next(b for b in self.s.listar_quadros() if b["id"] == "q")["thumb"])

    def test_miniatura_de_pendrive_com_hora_arredondada_vale(self):
        # FAT32 guarda a hora do arquivo de 2 em 2 s: a miniatura gravada logo depois pode parecer um pouco mais velha
        d = self.novo_lugar()
        self.assertEqual(self.pedir("PUT", "/api/boards/q", {"board": {"title": "Q", "items": []}, "revision": 0})[0], 200)
        (d / "q.png").write_bytes(self.P0)
        self.envelhecer(d / "q.png", 1.5)
        self.assertTrue(next(b for b in self.s.listar_quadros() if b["id"] == "q")["thumb"])

    # defeito C: o erro do apagar era engolido sem registro, e uma miniatura que não saía prendia o id
    def test_apagar_que_falha_vai_para_o_registro(self):
        d = self.novo_lugar()
        (d / "q.json").write_bytes(self.J0)
        (d / "q.png").write_bytes(self.P0)
        (d / "solta.png").write_bytes(self.P0)
        erro = OSError(13, "em uso (simulado)")
        with patch.object(self.s, "registrar") as reg, patch.object(Path, "unlink", side_effect=erro), \
                FalhaDeDisco(1, True):
            self.assertFalse(self.s.gravar_miniatura("q", self.P1, {"items": []}))
            self.assertEqual(self.s.limpar_miniaturas_soltas(), 0)
        registrados = [c.args[0] for c in reg.call_args_list]
        self.assertGreaterEqual(sum(e is erro for e in registrados), 2, registrados)

    def test_miniatura_que_nao_saiu_nao_prende_o_id(self):
        # excluir com a troca e o apagar da miniatura falhando deixava q.png na galeria, e restaurar voltava com outro id
        d = self.novo_lugar()
        (d / "lixeira" / "q_20261030-120000.json").write_bytes(self.J0)
        (d / "q.png").write_bytes(self.P0)   # a que ficou para trás
        status, corpo = self.pedir("POST", "/api/lixeira/restaurar", {"nome": "q_20261030-120000"})
        self.assertEqual((status, corpo["id"], corpo["renomeado"]), (200, "q", False))
        self.assertEqual((d / "q.json").read_bytes(), self.J0)
        self.assertFalse((d / "q.png").exists())   # a avulsa não vira a prévia do quadro restaurado

    @staticmethod
    def png_de_verdade(texto: str) -> bytes:
        """PNG inteira de 1x1 (com IEND), diferente para cada texto: só as inteiras ganham a marca do conteúdo."""
        import zlib

        def pedaco(tipo, dados):
            return len(dados).to_bytes(4, "big") + tipo + dados + zlib.crc32(tipo + dados).to_bytes(4, "big")
        return (bytes.fromhex("89504e470d0a1a0a") + pedaco(b"IHDR", bytes.fromhex("00000001000000010802000000"))
                + pedaco(b"tEXt", b"Comment" + bytes(1) + texto.encode()) + pedaco(b"IDAT", zlib.compress(bytes(4)))
                + pedaco(b"IEND", b""))

    R0, R1 = png_de_verdade.__func__("antes"), png_de_verdade.__func__("depois")

    # provas da 1.16.1 (ramo provas-1.16.1), B2 e C2: a regra pela hora do arquivo, com 2 s de folga, deixava passar a
    # miniatura velha gravada menos de 2 s antes do quadro novo e a órfã de outro quadro no mesmo id (P62)
    def thumb_da_galeria(self, bid="q"):
        return next(b for b in self.s.listar_quadros() if b["id"] == bid)["thumb"]

    def mandar_miniatura(self, png, bid="q"):
        corpo = {"thumb": "data:image/png;base64," + __import__("base64").b64encode(png).decode()}
        self.assertEqual(self.pedir("PUT", f"/api/thumbs/{bid}", corpo)[0], 200)

    def salvar(self, texto, rev, criar=False, png=None, bid="q"):
        pacote = {"board": {"title": "Q", "items": [{"id": "a", "type": "text", "x": 1, "y": 2, "text": texto}]},
                  "revision": rev}
        if criar:
            pacote["criar"] = True
        if png:
            pacote["thumb"] = "data:image/png;base64," + __import__("base64").b64encode(png).decode()
        status, corpo = self.pedir("PUT", f"/api/boards/{bid}", pacote)
        self.assertEqual(status, 200, corpo)
        return corpo["revision"]

    def test_miniatura_de_um_segundo_antes_nao_aparece_depois_da_queda(self):
        # caminho da página: o quadro salvo logo depois da miniatura, e o programa cai antes da miniatura seguinte
        self.novo_lugar()
        rev = self.salvar("antes", 0, criar=True)
        self.mandar_miniatura(self.R0)
        self.assertTrue(self.thumb_da_galeria())
        self.salvar("depois", rev)
        self.assertFalse(self.thumb_da_galeria())
        self.assertEqual(self.pedir("GET", "/thumbs/q.png", None)[0], 404)
        self.mandar_miniatura(self.R1)   # a página fez outra ao fechar o quadro
        self.assertTrue(self.thumb_da_galeria())

    def test_miniatura_velha_no_mesmo_pedido_nao_aparece_depois_da_queda(self):
        self.novo_lugar()
        rev = self.salvar("antes", 0, criar=True, png=self.R0)
        with patch.object(self.s, "gravar_miniatura"):   # o programa morre entre gravar o quadro e a miniatura
            self.salvar("depois", rev, png=self.R1)
        self.assertFalse(self.thumb_da_galeria())

    def test_orfa_de_outro_quadro_nao_vira_a_previa_do_restaurado(self):
        d = self.novo_lugar()
        self.salvar("o quadro que foi excluído", 0, criar=True)
        self.mandar_miniatura(self.R1)
        orfa = (d / "q.png").read_bytes()
        nome = "q_20261102-090000"
        (d / "lixeira" / f"{nome}.json").write_text(json.dumps(
            {"title": "Antigo", "items": [], "_rev": 3, "updated": int(time.time() * 1000) - 3600_000}))
        (d / "q.json").unlink()   # a órfã: o quadro saiu, a miniatura não (o apagar falhou)
        with patch.object(Path, "unlink", side_effect=OSError(13, "em uso (simulado)")):
            status, corpo = self.pedir("POST", "/api/lixeira/restaurar", {"nome": nome})
        self.assertEqual((status, corpo["id"]), (200, "q"))
        self.assertEqual((d / "q.png").read_bytes(), orfa)   # ficou no disco, mas não é deste quadro
        self.assertFalse(self.thumb_da_galeria())

    def test_trazido_sem_miniatura_nao_herda_orfa_que_nao_sai(self):
        d = self.novo_lugar()
        self.salvar("outro conteúdo", 0, criar=True)
        self.mandar_miniatura(self.R1)
        (d / "q.json").unlink()
        with patch.object(Path, "unlink", side_effect=OSError(13, "em uso (simulado)")):
            self.trazer(d)
        self.assertFalse(self.thumb_da_galeria())

    def test_orfa_sem_marca_que_nao_sai_desvia_a_restauracao_para_outro_id(self):
        # a P6 da nuvem: órfã de antes da 1.16.2 (sem a marca), que a regra da hora deixaria passar
        d = self.novo_lugar()
        (d / "q.png").write_bytes(self.R1)
        nome = "q_20261102-090000"
        (d / "lixeira" / f"{nome}.json").write_text(json.dumps(
            {"title": "Antigo", "items": [], "_rev": 3, "updated": int(time.time() * 1000) - 3600_000}))
        with patch.object(Path, "unlink", side_effect=OSError(13, "em uso (simulado)")):
            status, corpo = self.pedir("POST", "/api/lixeira/restaurar", {"nome": nome})
        self.assertEqual((status, corpo["renomeado"]), (200, True))
        self.assertFalse(self.thumb_da_galeria(corpo["id"]))
        self.assertFalse((d / "q.json").exists())   # a órfã continua sem quadro: a limpeza da abertura a tira depois

    def test_orfa_sem_marca_que_nao_sai_faz_o_trazido_ir_como_copia(self):
        d = self.novo_lugar()
        (d / "q.png").write_bytes(self.R1)
        with patch.object(Path, "unlink", side_effect=OSError(13, "em uso (simulado)")):
            import io
            import zipfile
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w") as z:
                z.writestr("manifesto.json", json.dumps({"formato": 1}))
                z.writestr("quadros/q.json", json.dumps({"title": "Do outro PC", "items": []}))
            buf.seek(0)
            r = self.s.trazer_pacote(buf)
        self.assertEqual((r["trazidos"], r["copias"]), (0, 1))
        self.assertFalse((d / "q.json").exists())
        copia = next(b for b in self.s.listar_quadros() if b["title"].startswith("Do outro PC"))
        self.assertFalse(copia["thumb"])

    def test_renomear_e_mudar_de_pasta_nao_escondem_a_miniatura(self):
        self.novo_lugar()
        self.salvar("x", 0, criar=True)
        self.mandar_miniatura(self.R0)
        self.assertEqual(self.pedir("PUT", "/api/folder/q", {"title": "Outro nome", "folder": "Aulas"})[0], 200)
        self.assertTrue(self.thumb_da_galeria())

    # provas da 1.16.2 (ramo provas-1.16.2), B3: o servidor marca a PNG com o conteúdo gravado na hora em que ela
    # chega; a miniatura desenhada do conteúdo 1 que chega depois do salvamento do conteúdo 2 vira a prévia do 2.
    # ---- marcadores (P65) ----
    MK = {"id": "mk1", "nome": "Lei de Hess", "cx": 640.0, "cy": 360.0, "w": 1280.0, "grupo": "g1", "grupoNome": "Termoquímica",
          "cor": "#C50F1F", "pagina": 2, "criado": 1793880000000}

    def marcadores(self):
        status, corpo = self.pedir("GET", "/api/marcadores", None)
        self.assertEqual(status, 200, corpo)
        return corpo

    def test_marcador_criado_aparece_na_lista_com_o_quadro(self):
        self.novo_lugar()
        self.salvar("x", 0, criar=True)
        status, corpo = self.pedir("POST", "/api/marcadores", {"novos": [{"quadro": "q", "marcador": self.MK}]})
        self.assertEqual(status, 200, corpo)
        m = self.marcadores()["marcadores"]
        self.assertEqual([(x["id"], x["quadro"], x["titulo"], x["cor"]) for x in m], [("mk1", "q", "Q", "#c50f1f")])
        self.assertEqual(self.marcadores()["grupos"], [{"id": "g1", "nome": "Termoquímica", "cor": "#c50f1f"}])   # de outro PC

    def test_salvar_o_quadro_aberto_nao_desfaz_o_que_a_galeria_mudou(self):
        # o editor abriu o quadro com o marcador antigo; a galeria renomeia; o editor salva a cópia que tinha
        self.novo_lugar()
        rev = self.salvar("x", 0, criar=True)
        self.pedir("POST", "/api/marcadores", {"novos": [{"quadro": "q", "marcador": self.MK}]})
        self.pedir("POST", "/api/marcadores", {"alterar": [{"quadro": "q", "id": "mk1", "nome": "Nome novo", "grupo": "g2", "grupoNome": "Prova"}]})
        pacote = {"board": {"title": "Q", "items": [{"id": "a", "type": "text", "x": 1, "y": 2, "text": "y"}], "marcadores": [self.MK]},
                  "revision": rev}
        status, corpo = self.pedir("PUT", "/api/boards/q", pacote)
        self.assertEqual(status, 200, corpo)
        self.assertEqual([(m["nome"], m["grupo"]) for m in corpo["marcadores"]], [("Nome novo", "g2")])   # o editor recebe de volta
        self.assertEqual(self.marcadores()["marcadores"][0]["nome"], "Nome novo")
        # e apagar pela galeria também não volta com o salvamento seguinte
        self.pedir("POST", "/api/marcadores", {"apagar": [{"quadro": "q", "id": "mk1"}]})
        pacote["revision"] = corpo["revision"]
        status, corpo = self.pedir("PUT", "/api/boards/q", pacote)
        self.assertEqual((status, self.marcadores()["marcadores"]), (200, []))

    def test_marcador_alem_do_limite_e_recusado_com_aviso(self):
        # Ordem 21 do Codex, achado 2: o 501º era confirmado (200) e descartado em silêncio
        self.novo_lugar()
        self.salvar("x", 0, criar=True)
        for k in range(0, 500, 100):   # em lotes: um pedido só passaria do tamanho que o servidor aceita
            lote = [{"quadro": "q", "marcador": {**self.MK, "id": f"m{i}"}} for i in range(k, k + 100)]
            self.assertEqual(self.pedir("POST", "/api/marcadores", {"novos": lote})[0], 200)
        status, corpo = self.pedir("POST", "/api/marcadores", {"novos": [{"quadro": "q", "marcador": {**self.MK, "id": "mais1"}}]})
        self.assertEqual(status, 400, corpo)
        self.assertIn("500", corpo.get("erro", ""))
        ids = [x["id"] for x in self.marcadores()["marcadores"]]
        self.assertEqual((len(ids), "mais1" in ids), (500, False))
        # apagar um abre lugar de novo
        self.pedir("POST", "/api/marcadores", {"apagar": [{"quadro": "q", "id": "m0"}]})
        self.assertEqual(self.pedir("POST", "/api/marcadores", {"novos": [{"quadro": "q", "marcador": {**self.MK, "id": "mais1"}}]})[0], 200)

    def test_versao_dos_marcadores_sobe_so_por_api_marcadores(self):
        # Ordem 25: a janela compara a versão da gravação do quadro com a da última resposta de /api/marcadores
        self.novo_lugar()
        self.salvar("x", 0, criar=True)
        _, r1 = self.pedir("POST", "/api/marcadores", {"novos": [{"quadro": "q", "marcador": {**self.MK, "id": "v1"}}]})
        _, r2 = self.pedir("POST", "/api/marcadores", {"apagar": [{"quadro": "q", "id": "v1"}]})
        self.assertEqual((r1["versoes"], r2["versoes"]), ({"q": 1}, {"q": 2}))
        # a gravação do editor não muda a versão, mesmo mandando outra, e a devolve
        status, corpo = self.pedir("PUT", "/api/boards/q", {"board": {"title": "Q", "items": [], "_mkv": 99}, "revision": 1})
        self.assertEqual((status, corpo.get("mkv")), (200, 2), corpo)

    def test_renomear_grupo_grande_passa_de_64_kb(self):
        # provas da 1.17.0, D4: renomear um grupo manda um "alterar" por marcador; com uns 1.100 passava de 64 KB (413)
        self.novo_lugar()
        alterar = []
        for q in ("qa", "qb", "qc"):
            self.salvar("x", 0, criar=True, bid=q)
            for k in range(0, 400, 100):
                lote = [{"quadro": q, "marcador": {**self.MK, "id": f"{q}x{i}"}} for i in range(k, k + 100)]
                self.assertEqual(self.pedir("POST", "/api/marcadores", {"novos": lote})[0], 200)
            alterar += [{"quadro": q, "id": f"{q}x{i}", "grupoNome": "Revisão final do ano"} for i in range(400)]
        pedido = {"grupos": [{"id": "g1", "nome": "Revisão final do ano", "cor": "#c50f1f"}], "alterar": alterar}
        self.assertGreater(len(json.dumps(pedido)), 64 * 1024)
        status, corpo = self.pedir("POST", "/api/marcadores", pedido)
        self.assertEqual(status, 200, str(corpo)[:200])
        self.assertTrue(all(m["grupoNome"] == "Revisão final do ano" for m in self.marcadores()["marcadores"]))

    def test_marcador_danificado_fica_de_fora(self):
        self.novo_lugar()
        self.salvar("x", 0, criar=True)
        ruins = [{"id": "../x", "cx": 1, "cy": 1, "w": 1}, {"id": "ok2", "cx": "1", "cy": 1, "w": 1}, {"id": "ok3", "cx": 1, "cy": 1, "w": 0},
                 {**self.MK, "id": "mk2", "mini": "https://exemplo.com/x.png", "cor": "red"}]
        self.pedir("POST", "/api/marcadores", {"novos": [{"quadro": "q", "marcador": m} for m in ruins]})
        m = self.marcadores()["marcadores"]
        self.assertEqual([x["id"] for x in m], ["mk2"])
        self.assertNotIn("mini", m[0]); self.assertNotIn("cor", m[0])   # imagem de fora e cor estranha não entram

    def test_marcador_vai_junto_para_a_lixeira_e_volta(self):
        self.novo_lugar()
        self.salvar("x", 0, criar=True)
        self.pedir("POST", "/api/marcadores", {"novos": [{"quadro": "q", "marcador": self.MK}]})
        status, corpo = self.pedir("DELETE", "/api/boards/q", None)
        self.assertEqual(status, 200, corpo)
        self.assertEqual(self.marcadores()["marcadores"], [])
        self.assertEqual(self.pedir("POST", "/api/lixeira/restaurar", {"nome": corpo["lixeira"]})[0], 200)
        self.assertEqual([m["id"] for m in self.marcadores()["marcadores"]], ["mk1"])

    def test_marcar_nao_esconde_a_miniatura_nem_muda_a_revisao(self):
        self.novo_lugar()
        rev = self.salvar("x", 0, criar=True)
        self.mandar_miniatura(self.R0)
        self.pedir("POST", "/api/marcadores", {"novos": [{"quadro": "q", "marcador": self.MK}]})
        self.assertTrue(self.thumb_da_galeria())
        self.assertEqual(self.salvar("y", rev), rev + 1)   # a janela aberta salva sem conflito

    def test_grupos_gravados_e_ordem(self):
        self.novo_lugar()
        g = [{"id": "g1", "nome": "Termoquímica", "cor": "#C50F1F", "ordem": 2}, {"id": "g2", "nome": "Prova", "ordem": 1},
             {"id": "../x", "nome": "ruim"}]
        self.assertEqual(self.pedir("POST", "/api/marcadores", {"grupos": g})[0], 200)
        self.assertEqual(self.marcadores()["grupos"], [{"id": "g1", "nome": "Termoquímica", "cor": "#c50f1f", "ordem": 2},
                                                       {"id": "g2", "nome": "Prova", "cor": "#0f6cbd", "ordem": 1}])
        self.assertNotIn("marcadores", [q["id"] for q in self.s.listar_quadros()])   # o arquivo dos grupos não vira quadro

    # Pacote 1.18 (D6): "Grupo novo" manda só o grupo novo; um grupo criado noutra janela nesse meio-tempo fica
    def test_grupos_mudar_acrescenta_e_muda_sem_apagar_os_outros(self):
        self.novo_lugar()
        self.pedir("POST", "/api/marcadores", {"grupos": [{"id": "g1", "nome": "Aula 1", "ordem": 1}]})
        self.pedir("POST", "/api/marcadores", {"gruposMudar": [{"id": "g2", "nome": "Da outra janela", "ordem": 2}]})
        self.assertEqual(self.pedir("POST", "/api/marcadores", {"gruposMudar": [{"id": "g1", "nome": "Aula 1 (revisada)", "cor": "#107C10"},
                                                                                  {"id": "../x", "nome": "ruim"}]})[0], 200)
        self.assertEqual(self.marcadores()["grupos"], [{"id": "g1", "nome": "Aula 1 (revisada)", "cor": "#107c10", "ordem": 1},
                                                       {"id": "g2", "nome": "Da outra janela", "cor": "#0f6cbd", "ordem": 2}])

    def test_pacote_de_outro_pc_traz_so_marcadores_validos(self):
        b = self.s.quadro_do_pacote(json.dumps({"title": "Q", "items": [], "marcadores": [self.MK, {"id": "x"}, "lixo"]}).encode(), "q")
        self.assertEqual([m["id"] for m in b["marcadores"]], ["mk1"])

    # Na 1.17 (P63): a página manda a revisão que desenhou e o servidor só marca se bater (412 se não).
    def test_miniatura_de_revisao_anterior_nao_vira_previa_da_seguinte(self):
        self.novo_lugar()
        rev1 = self.salvar("conteúdo 1", 0, criar=True)
        self.salvar("conteúdo 2", rev1)
        corpo = {"thumb": "data:image/png;base64," + __import__("base64").b64encode(self.R0).decode(), "revision": rev1}
        self.assertEqual(self.pedir("PUT", "/api/thumbs/q", corpo)[0], 412)   # a do conteúdo 1, atrasada
        self.assertFalse(self.thumb_da_galeria())
        corpo["revision"] = rev1 + 1   # a do conteúdo 2 vale
        self.assertEqual(self.pedir("PUT", "/api/thumbs/q", corpo)[0], 200)
        self.assertTrue(self.thumb_da_galeria())

    def test_marca_novo_da_criacao_nao_muda_a_impressao(self):
        # a página manda "novo": true ao criar e o editor tira ao abrir: a miniatura da criação sumia por ~4 s
        quadro = {"title": "Q", "items": [{"id": "a", "type": "text", "x": 1, "y": 2, "text": "x"}]}
        self.assertEqual(self.s.impressao_conteudo({**quadro, "novo": True}), self.s.impressao_conteudo(quadro))

    def test_miniatura_de_versao_anterior_segue_a_regra_da_hora(self):
        d = self.novo_lugar()
        self.salvar("x", 0, criar=True)
        (d / "q.png").write_bytes(self.R0)   # sem a impressão do conteúdo, como as de antes da 1.16.2
        self.assertTrue(self.thumb_da_galeria())
        self.envelhecer(d / "q.png", 30)
        self.assertFalse(self.thumb_da_galeria())

    def test_miniatura_de_pacote_do_outro_pc_vale_aqui(self):
        import io
        import zipfile
        d = self.novo_lugar()
        quadro = {"title": "Do outro PC", "items": []}
        marcada = self.s.marcar_miniatura(self.R1, self.s.impressao_conteudo(quadro))
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("manifesto.json", json.dumps({"formato": 1}))
            z.writestr("quadros/q.json", json.dumps(quadro))
            z.writestr("quadros/q.png", marcada)
        buf.seek(0)
        self.assertEqual(self.s.trazer_pacote(buf)["trazidos"], 1)
        self.assertTrue(self.thumb_da_galeria())

    def test_trazer_pacote_com_miniatura(self):
        import io
        import zipfile

        def pacote():
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w") as z:
                z.writestr("manifesto.json", json.dumps({"formato": 1}))
                z.writestr("quadros/q.json", json.dumps({"title": "Do outro PC", "items": []}))
                z.writestr("quadros/q.png", self.P1)
            buf.seek(0)
            return buf

        def rodar(d, falha, ocupado=False):
            if ocupado:
                (d / "q.json").write_bytes(self.J0)
            with falha:
                r = self.s.trazer_pacote(pacote())
            vieram = [p for p in d.glob("*.json") if json.loads(p.read_bytes())["title"].startswith("Do outro PC")]
            self.assertEqual(len(vieram), r["trazidos"] + r["copias"])
            self.assertEqual(len(vieram) == 0, bool(r["falhas"]), r)   # o resumo diz a verdade
            for p in vieram:
                self.assertIn(sha(p.with_suffix(".png")), (sha_p1, None))
            if ocupado:
                self.assertEqual((d / "q.json").read_bytes(), self.J0)
            r = self.s.trazer_pacote(pacote())   # disco de volta: chega ao quadro, sem cópia a mais
            self.assertEqual(r["falhas"], [])
            vieram = [p for p in d.glob("*.json") if json.loads(p.read_bytes())["title"].startswith("Do outro PC")]
            self.assertEqual(len(vieram), 1)
            soltas = [p for p in d.glob("*.png") if not p.with_suffix(".json").is_file()]
            self.assertEqual(soltas, [])
        sha_p1 = __import__("hashlib").sha256(self.P1).hexdigest()
        self.casos(rodar)
        self.casos(lambda d, falha: rodar(d, falha, ocupado=True))


# V1 do pacote 1.18: o agente importa PDF ou PowerPoint e vê a página. O conversor do PowerPoint é simulado (o teste não
# abre o PowerPoint do computador); o servidor é importado como módulo, com uma pasta de dados temporária.
class AbrirEscondidoTests(unittest.TestCase):
    """F6, parte 7 (30/11/2026): o conector abre o Giz Livre escondido (servidor sem janela, só para o agente) quando ele
    está fechado e o agente está permitido; o servidor fecha sozinho depois de um tempo parado (aqui, 3 s)."""

    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("conector_escondido", ROOT / "mcp" / "giz_livre_mcp.py")
        cls.m = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.m)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="giz-escondido-")
        self.dados = Path(self.temp.name)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.porta = sock.getsockname()[1]
        self.env = patch.dict(os.environ, {"GIZ_PYTHON": sys.executable, "GIZ_SERVIDOR": str(ROOT / "server.py"),
                                           "GIZ_SO_AGENTE_PARADO_S": "3", "GIZ_SEM_DIARIO": "1"})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        try:   # o servidor escondido, se ainda estiver no ar
            pid = json.loads((self.dados / ".agente" / "conexao.json").read_text(encoding="utf-8")).get("pid")
            if pid:
                subprocess.run(["taskkill", "/F", "/PID", str(pid)], capture_output=True) if os.name == "nt" else os.kill(pid, 9)
        except (OSError, ValueError):
            pass
        time.sleep(0.5)
        self.temp.cleanup()

    def permitir(self, nivel=2):
        ag = self.dados / ".agente"
        ag.mkdir(exist_ok=True)
        (ag / "token").write_text("ab" * 32, encoding="ascii")
        (ag / "ligado").write_text(str(nivel), encoding="ascii")

    def no_ar(self):
        try:
            with socket.create_connection(("127.0.0.1", self.porta), timeout=0.5):
                return True
        except OSError:
            return False

    def test_fechado_e_permitido_abre_escondido_e_fecha_sozinho(self):
        self.permitir()
        cli = self.m.Cliente(str(self.dados), self.porta)
        self.assertFalse(self.no_ar())
        r = cli.pedir("GET", "estado")
        self.assertEqual(r["nivel"], 2)
        self.assertTrue(self.no_ar())
        con = json.loads((self.dados / ".agente" / "conexao.json").read_text(encoding="utf-8"))
        self.assertEqual(con["porta"], self.porta)
        # sem pedido nenhum, fecha sozinho (aqui 3 s; no programa, 10 min) e apaga o arquivo de conexão
        for _ in range(60):
            if not self.no_ar():
                break
            time.sleep(0.5)
        self.assertFalse(self.no_ar())
        for _ in range(20):
            if not (self.dados / ".agente" / "conexao.json").exists():
                break
            time.sleep(0.25)
        self.assertFalse((self.dados / ".agente" / "conexao.json").exists())

    def test_desligado_nao_abre(self):
        cli = self.m.Cliente(str(self.dados), self.porta)
        with self.assertRaises(self.m.Falha) as e:
            cli.pedir("GET", "estado")
        self.assertIn("desligados", str(e.exception))
        time.sleep(1)
        self.assertFalse(self.no_ar())

    def test_o_servidor_escondido_recusa_sem_o_agente_permitido(self):
        r = subprocess.run([sys.executable, str(ROOT / "server.py"), "--so-agente", "--dados", str(self.dados),
                            "--porta", str(self.porta)], capture_output=True, timeout=30)
        self.assertEqual(r.returncode, 3)
        self.assertFalse(self.no_ar())


class LerParaImportarMcpTests(unittest.TestCase):
    """F4 (26/11/2026): o conector MCP lê imagens do computador antes de mandar ao Giz Livre."""

    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("conector_mcp", ROOT / "mcp" / "giz_livre_mcp.py")
        cls.m = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.m)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="giz-mcp-ler-")
        self.pasta = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def arquivo(self, nome, dados):
        p = self.pasta / nome
        p.write_bytes(dados)
        return str(p)

    def test_aceita_as_imagens_e_confere_o_comeco(self):
        bons = {"a.png": bytes.fromhex("89504e470d0a1a0a") + b"x", "a.jpg": b"\xff\xd8\xff\xe0x", "a.jpeg": b"\xff\xd8\xff\xdbx",
                "a.webp": b"RIFF\x00\x00\x00\x00WEBP", "a.gif": b"GIF89a\x01", "a.bmp": b"BM\x00\x00"}
        for nome, dados in bons.items():
            with self.subTest(nome=nome):
                self.assertEqual(self.m.ler_para_importar(self.arquivo(nome, dados)), (nome, dados))
        for nome, dados in {"b.png": b"\xff\xd8\xff", "b.gif": b"BMxx", "b.tif": b"II*\x00"}.items():
            with self.subTest(nome=nome), self.assertRaises(self.m.Falha):
                self.m.ler_para_importar(self.arquivo(nome, dados))

    def test_imagem_maior_que_50_mb_nem_e_lida(self):
        p = self.pasta / "grande.png"
        with open(p, "wb") as f:
            f.write(bytes.fromhex("89504e470d0a1a0a"))
            f.seek(50 * 1024 * 1024 + 10)
            f.write(b"\x00")
        with self.assertRaises(self.m.Falha) as e:
            self.m.ler_para_importar(str(p))
        self.assertIn("50 MB", str(e.exception))


class ImportarAgenteTests(unittest.TestCase):
    PNG = bytes.fromhex("89504e470d0a1a0a0000000d4948445200000001000000010806000000"
                        "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082")

    def setUp(self):
        spec = importlib.util.spec_from_file_location("servidor_importar", ROOT / "server.py")
        self.s = s = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(s)
        s.registrar = s.diario = lambda *a, **kw: None
        self.temp = tempfile.TemporaryDirectory(prefix="giz-importar-")
        s.DADOS = Path(self.temp.name)
        s.LIXEIRA = s.DADOS / "lixeira"
        s.LIXEIRA.mkdir()
        (s.DADOS / "assets").mkdir()
        s.quadros_abertos = lambda: set(self.abertos)
        self.abertos = []
        self.cfg = {"nivel": 2}
        self.slides = [s.guardar_asset(self.PNG + bytes([k])) for k in range(4)]
        s.converter_pptx = lambda conteudo, nome="": {"width": 960.0, "height": 540.0, "slides": list(self.slides), "info": {}}

    def tearDown(self):
        self.temp.cleanup()

    def pptx(self):
        import io, zipfile
        b = io.BytesIO()
        with zipfile.ZipFile(b, "w") as z:
            z.writestr("[Content_Types].xml", "<Types/>")
            z.writestr("ppt/presentation.xml", "<p:presentation/>")
            z.writestr("ppt/slides/slide1.xml", "<p:sld/>")
        return b.getvalue()

    def ler(self, bid):
        return json.loads((self.s.DADOS / f"{bid}.json").read_text(encoding="utf-8"))

    def test_pptx_vira_quadro_novo_de_slides(self):
        r = self.s.importar_para_agente(self.pptx(), "Aula 3.pptx", "", "", "", "Hidráulica", self.cfg)
        b = self.ler(r["quadro"])
        self.assertEqual((r["tipo"], r["paginas_importadas"]), ("pptx", 4))
        self.assertEqual((b["title"], b["folder"], b["criado_por"]), ("Aula 3", "Hidráulica", "agente"))
        self.assertEqual((b["layout"]["kind"], b["layout"]["count"], b["layout"]["w"], b["layout"]["h"]), ("custom", 4, 1280.0, 720))
        self.assertEqual([i["src"] for i in b["items"]], self.slides)
        self.assertTrue(all(i["locked"] and i["type"] == "image" for i in b["items"]))

    def test_pptx_so_as_paginas_pedidas_e_no_fim_de_um_quadro_do_agente(self):
        r1 = self.s.importar_para_agente(self.pptx(), "a.pptx", "", "", "1", "", self.cfg)
        r2 = self.s.importar_para_agente(self.pptx(), "b.pptx", r1["quadro"], "", "2-3,9", "", self.cfg)
        b = self.ler(r1["quadro"])
        self.assertEqual((r2["paginas_importadas"], b["layout"]["count"]), (2, 3))
        self.assertEqual([i["src"] for i in b["items"]], [self.slides[0], self.slides[1], self.slides[2]])
        passo = b["layout"]["h"] + b["layout"]["gap"]
        self.assertEqual([round(i["y"] // passo) for i in b["items"]], [0, 1, 2])

    def test_recusas(self):
        s, R = self.s, self.s.RecusaAgente
        casos = [(b"%PDF-1.4", "aula.txt", "só arquivos"), (b"nada disso", "aula.pdf", "não é um PDF"),
                 (b"%PDF-1.4", "aula.pptx", "não é um arquivo .pptx"), (self.pptx(), "aula.ppt", "não é um arquivo .ppt"),
                 (b"", "aula.pdf", "vazio"), (b"%PDF-1.4", "aula.pdf", "")]
        for conteudo, nome, msg in casos[:-1]:
            with self.subTest(nome=nome, msg=msg), self.assertRaises(R) as e:
                s.importar_para_agente(conteudo, nome, "", "", "", "", self.cfg)
            self.assertIn(msg, str(e.exception))
        with self.assertRaises(R):
            s.importar_para_agente(b"%PDF-1.4", "a.pdf", "", "", "1-x", "", self.cfg)
        # quadro do professor (não do agente) no nível 2; quadro aberto na tela
        (s.DADOS / "prof.json").write_text(json.dumps({"title": "P", "items": [], "layout": {"mode": "pages", "kind": "s169", "w": 1280, "h": 720, "gap": 48, "count": 2}}), encoding="utf-8")
        with self.assertRaises(R) as e:
            s.importar_para_agente(self.pptx(), "a.pptx", "prof", "", "", "", self.cfg)
        self.assertEqual(e.exception.status, 403)
        self.abertos = ["prof"]
        with self.assertRaises(R) as e:
            s.importar_para_agente(self.pptx(), "a.pptx", "prof", "", "", "", {"nivel": 3})
        self.assertEqual(e.exception.status, 409)
        self.assertEqual(self.ler("prof")["layout"]["count"], 2)   # nada mudou

    def test_pdf_fica_pendente_e_o_arquivo_guardado(self):
        pdf = b"%PDF-1.4\n1 0 obj<</Type/Pages/Kids[]/Count 3>>endobj\n%%EOF"
        r = self.s.importar_para_agente(pdf, "lista.pdf", "", "Lista 2", "", "", self.cfg)
        b = self.ler(r["quadro"])
        self.assertEqual((r["tipo"], r["paginas_importadas"], b["title"]), ("pdf", 3, "Lista 2"))
        [p] = b["items"]
        self.assertEqual((p["type"], p["gera"], p["modo"]), ("pendente", "pdf", "novo"))
        arq = self.s.arquivo_pdf_pendente(p["pdf"])
        self.assertEqual(arq.read_bytes(), pdf)
        # a página só apaga o PDF depois que nenhum quadro o espera
        self.assertFalse(self.s.apagar_pdf_pendente(p["pdf"]))
        (self.s.DADOS / f"{r['quadro']}.json").write_text(json.dumps({**b, "items": []}), encoding="utf-8")
        self.assertTrue(self.s.apagar_pdf_pendente(p["pdf"]))
        self.assertFalse(arq.exists())
        self.assertIsNone(self.s.arquivo_pdf_pendente("../x"))

    def test_powerpoint_convertido_em_pdf_pelo_libreoffice_tambem_fica_pendente(self):
        import base64
        self.s.converter_pptx = lambda c, n="": {"pdf": base64.b64encode(b"%PDF-1.4 x").decode(), "info": {}}
        r = self.s.importar_para_agente(self.pptx(), "a.pptx", "", "", "2", "", self.cfg)
        p = self.ler(r["quadro"])["items"][0]
        self.assertEqual((r["tipo"], p["gera"], p["paginas"]), ("pdf", "pdf", [2]))

    def test_ver_pagina_devolve_a_imagem_e_o_que_esta_por_cima(self):
        r = self.s.importar_para_agente(self.pptx(), "a.pptx", "", "", "", "", self.cfg)
        b = self.ler(r["quadro"])
        b["items"].append({"id": "t1", "type": "text", "text": "Exemplo", "x": 100, "y": 768 + 100, "w": 200, "h": 40})
        v = self.s.pagina_para_agente(r["quadro"], b, 2)
        self.assertEqual(v["imagem"]["tipo"], "image/png")
        self.assertEqual(__import__("base64").b64decode(v["imagem"]["base64"]), self.PNG + bytes([1]))
        self.assertEqual([i["id"] for i in v["itens"] if i["type"] == "text"], ["t1"])
        with self.assertRaises(self.s.RecusaAgente):
            self.s.pagina_para_agente(r["quadro"], b, 9)

    # F4 (26/11/2026): imagens pelo conector
    @staticmethod
    def jpeg(w, h):
        """Um JPEG mínimo só com os marcadores que importam para o tamanho (SOI, APP0, SOF0, EOI)."""
        app0 = b"\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
        sof0 = b"\xff\xc0\x00\x11\x08" + h.to_bytes(2, "big") + w.to_bytes(2, "big") + b"\x03\x01\x22\x00\x02\x11\x01\x03\x11\x01"
        return b"\xff\xd8" + app0 + sof0 + b"\xff\xd9"

    def png_de(self, w, h):
        return self.PNG[:16] + w.to_bytes(4, "big") + h.to_bytes(4, "big") + self.PNG[24:]

    def test_png_e_jpeg_viram_pagina_na_hora_com_a_proporcao_da_imagem(self):
        s = self.s
        self.assertEqual(s.dimensoes_imagem(self.png_de(800, 1600)), (800, 1600))
        self.assertEqual(s.dimensoes_imagem(self.jpeg(1920, 1080)), (1920, 1080))
        r = s.importar_para_agente(self.png_de(800, 1600), "Mapa.png", "", "", "", "Geografia", self.cfg)
        b = self.ler(r["quadro"])
        self.assertEqual((r["tipo"], r["paginas_importadas"], b["title"], b["folder"]), ("imagem", 1, "Mapa", "Geografia"))
        self.assertEqual((b["layout"]["w"], b["layout"]["h"], b["layout"]["count"]), (640.0, 1280.0, 1))   # lado maior 1280
        [i] = b["items"]
        self.assertTrue(i["src"].startswith("/assets/") and i["src"].endswith(".png") and i["locked"])
        self.assertTrue((s.DADOS / "assets" / i["src"].rsplit("/", 1)[1]).is_file())
        # JPEG no fim de um quadro de páginas do agente: uma página nova, a imagem inteira dentro dela
        r2 = s.importar_para_agente(self.jpeg(1920, 1080), "foto.jpeg", r["quadro"], "", "", "", self.cfg)
        b = self.ler(r["quadro"])
        self.assertEqual((r2["tipo"], b["layout"]["count"]), ("imagem", 2))
        nova = b["items"][1]
        self.assertTrue(nova["src"].endswith(".jpg"))
        self.assertLessEqual(nova["w"], 640.0 + 1e-6)
        self.assertAlmostEqual(nova["w"] / nova["h"], 1920 / 1080, places=3)

    def test_webp_gif_e_bmp_ficam_pendentes_e_a_pagina_converte(self):
        s = self.s
        casos = {"webp": b"RIFF\x24\x00\x00\x00WEBPVP8L" + b"\x00" * 30, "gif": b"GIF89a" + b"\x01\x00\x01\x00" + b"\x00" * 20,
                 "bmp": b"BM" + b"\x00" * 60}
        for ext, dados in casos.items():
            with self.subTest(ext=ext):
                r = s.importar_para_agente(dados, f"figura.{ext}", "", "", "", "", self.cfg)
                [p] = self.ler(r["quadro"])["items"]
                self.assertEqual((r["tipo"], p["type"], p["gera"], p["imagem"], r["paginas_importadas"]), ("imagem", "pendente", "pdf", ext, 1))
                self.assertIn(ext.upper(), r["observacao"])
                nome = f"{p['pdf']}.{ext}"
                arq = s.arquivo_pdf_pendente(nome)
                self.assertEqual((arq.name, arq.read_bytes()), (nome, dados))
                self.assertEqual(s.TIPO_PENDENTE[s.PDF_PENDENTE_OK.match(nome).group(1)], f"image/{ext}")
                self.assertFalse(s.apagar_pdf_pendente(nome))   # o quadro ainda espera
                (s.DADOS / f"{r['quadro']}.json").write_text(json.dumps({"title": "x", "items": []}), encoding="utf-8")
                self.assertTrue(s.apagar_pdf_pendente(nome))
        for mau in ["a" * 40 + ".exe", "a" * 40 + ".pdf", "a" * 40 + ".webp/../x", "../" + "a" * 40 + ".gif", "a" * 39 + ".bmp"]:
            with self.subTest(mau=mau):
                self.assertIsNone(s.arquivo_pdf_pendente(mau))

    def test_recusas_de_imagem(self):
        s, R = self.s, self.s.RecusaAgente
        casos = [(self.jpeg(10, 10), "a.png", "não é uma imagem .png"), (self.PNG, "a.jpg", "não é uma imagem .jpg"),
                 (b"RIFF\x00\x00\x00\x00AVI ", "a.webp", "não é uma imagem .webp"), (b"nada", "a.gif", "não é uma imagem .gif"),
                 (self.PNG, "a.tiff", "só arquivos"), (self.PNG[:12] + b"xxxx" + self.PNG[16:], "a.png", "tamanho da imagem")]
        for conteudo, nome, msg in casos:
            with self.subTest(nome=nome, msg=msg), self.assertRaises(R) as e:
                s.importar_para_agente(conteudo, nome, "", "", "", "", self.cfg)
            self.assertIn(msg, str(e.exception))
        with self.assertRaises(R) as e:
            s.importar_para_agente(self.PNG, "a.png", "", "", "1-2", "", self.cfg)
        self.assertIn("só vale para PDF e PowerPoint", str(e.exception))
        with self.assertRaises(R) as e:
            s.importar_para_agente(self.PNG + b"\x00" * (s.IMAGEM_MAX_MB * s.MB), "a.png", "", "", "", "", self.cfg)
        self.assertIn("mais de 50 MB", str(e.exception))
        self.assertEqual(list(s.DADOS.glob("*.json")), [])   # nenhum quadro criado

    def test_paginas_pedidas(self):
        f = self.s.paginas_pedidas
        self.assertEqual(f("1-3, 5,3"), [1, 2, 3, 5])
        self.assertIsNone(f(""))
        self.assertEqual(len(f("1-100000")), self.s.MAX_PAGINAS)
        for ruim in ("0", "3-1", "a", "1,,2"):
            with self.subTest(ruim=ruim), self.assertRaises(self.s.RecusaAgente):
                f(ruim)


# D9 (19/11/2026): com a pasta dos quadros no OneDrive, o os.replace dava PermissionError [WinError 5] por um instante.
class ArquivoPresoTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location("servidor_preso", ROOT / "server.py")
        self.s = s = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(s)
        self.diario = []
        s.diario = self.diario.append
        s.registrar = lambda *a, **kw: None
        s.ESPERAS_PRESO = (0.001,) * 5
        self.temp = tempfile.TemporaryDirectory(prefix="giz-preso-")
        s.DADOS = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def preso(self, vezes):
        real, cont = os.replace, {"n": 0}

        def falso(a, b):
            cont["n"] += 1
            if cont["n"] <= vezes:
                raise PermissionError(13, "Acesso negado (WinError 5)")
            return real(a, b)
        return patch.object(self.s.os, "replace", falso), cont

    def test_quadro_preso_por_um_instante_grava_e_anota(self):
        alvo = self.s.DADOS / "q.json"
        p, cont = self.preso(2)
        with p:
            self.s.gravar_atomico(alvo, b'{"items": []}')
        self.assertEqual(alvo.read_bytes(), b'{"items": []}')
        self.assertEqual(cont["n"], 3)
        self.assertTrue(any("tentativa 3" in m for m in self.diario), self.diario)
        self.assertFalse(list(self.s.DADOS.glob("*.tmp")))

    def test_miniatura_presa_tambem_tenta_de_novo(self):
        p, cont = self.preso(4)
        with p:
            self.s.gravar_atomico(self.s.DADOS / "q.png", b"png")
        self.assertEqual((self.s.DADOS / "q.png").read_bytes(), b"png")

    def test_preso_demais_desiste_sem_sobrar_temporario(self):
        p, cont = self.preso(99)
        with p, self.assertRaises(PermissionError):
            self.s.gravar_atomico(self.s.DADOS / "q.json", b"x")
        self.assertEqual(cont["n"], 6)
        self.assertTrue(any("continuou preso" in m for m in self.diario), self.diario)
        self.assertFalse(list(self.s.DADOS.glob("*.tmp")))

    def test_outros_arquivos_uma_tentativa_so(self):
        (self.s.DADOS / "sub").mkdir()
        p, cont = self.preso(1)
        with p, self.assertRaises(PermissionError):
            self.s.gravar_atomico(self.s.DADOS / "sub" / "x.json", b"x")
        self.assertEqual(cont["n"], 1)


@unittest.skipUnless(os.name == "nt", "arquivo preso pelo OneDrive ou antivírus: comportamento do Windows")
class PdfDoAgentePresoTests(unittest.TestCase):
    """01/12/2026: no PC do professor, abrir um quadro com o PDF do agente deu "Failed to fetch". Com o arquivo preso (o
    OneDrive ou o antivírus segurando o PDF recém-gravado), a leitura dava PermissionError sem tratamento e o servidor
    fechava a conexão sem resposta. Agora tenta de novo e, se continuar preso, responde 503 em JSON."""
    SHA = "b" * 40

    @classmethod
    def setUpClass(cls):
        import ctypes
        from ctypes import wintypes
        cls.k = ctypes.WinDLL("kernel32", use_last_error=True)
        cls.k.CreateFileW.restype = wintypes.HANDLE
        cls.k.CloseHandle.argtypes = [wintypes.HANDLE]
        cls.temp = tempfile.TemporaryDirectory(prefix="giz-preso-")
        cls.dados = Path(cls.temp.name)
        (cls.dados / "agente-pdf").mkdir()
        cls.pdf = cls.dados / "agente-pdf" / (cls.SHA + ".pdf")
        cls.pdf.write_bytes(b"%PDF-1.4 sintetico")
        (cls.dados / "q1.json").write_text(json.dumps({"title": "q", "items": [{"id": "p", "type": "pendente", "gera": "pdf",
                                                      "pdf": cls.SHA, "x": 0, "y": 0, "w": 10, "h": 10}]}), encoding="utf-8")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        cls.base = f"http://127.0.0.1:{port}"
        cls.proc = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--sem-janela", "--porta", str(port),
                                     "--dados", cls.temp.name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                cls.token = json.loads((cls.dados / ".agente" / "conexao.json").read_text(encoding="utf-8"))["token"]
                urllib.request.urlopen(cls.base + "/api/info", timeout=1).read()
                return
            except (OSError, ValueError):
                time.sleep(.1)
        cls.proc.terminate(); cls.proc.wait(); cls.temp.cleanup()
        raise RuntimeError("Servidor temporário não abriu")

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate(); cls.proc.wait()
        cls.temp.cleanup()

    def prender(self, arq=None):   # como o antivírus: abre o arquivo sem deixar ninguém mais ler
        h = self.k.CreateFileW(str(arq or self.pdf), 0x80000000, 0, None, 3, 0x80, None)
        self.assertNotEqual(h, (1 << 64) - 1)   # INVALID_HANDLE_VALUE
        return h

    def pedir(self):
        req = urllib.request.Request(self.base + "/api/pdf-pendente/" + self.SHA, headers={"X-Lousa": self.token})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.loads(e.read())

    def test_preso_o_tempo_todo_responde_503_em_vez_de_fechar_a_conexao(self):
        h = self.prender()
        try:
            code, corpo = self.pedir()   # antes: http.client.RemoteDisconnected (no navegador, "Failed to fetch")
        finally:
            self.k.CloseHandle(h)
        self.assertEqual(code, 503)
        self.assertTrue(corpo["preso"])

    def test_preso_por_um_instante_a_leitura_espera_e_entrega(self):
        h = self.prender()
        solta = threading.Timer(0.5, self.k.CloseHandle, (h,))
        solta.start()
        code, corpo = self.pedir()
        solta.join()
        self.assertEqual((code, corpo), (200, b"%PDF-1.4 sintetico"))

    def test_erro_sem_tratamento_em_outra_rota_tambem_responde(self):
        # a rede de proteção geral: um erro que escapa de qualquer rota vira resposta em JSON, nunca conexão fechada
        (self.dados / "assets").mkdir(exist_ok=True)
        img = self.dados / "assets" / ("c" * 40 + ".png")
        img.write_bytes(b"PNG sintetico")
        h = self.prender(img)
        try:
            req = urllib.request.Request(self.base + "/assets/" + img.name, headers={"X-Lousa": self.token})
            with self.assertRaises(urllib.error.HTTPError) as erro:
                urllib.request.urlopen(req, timeout=10).close()
        finally:
            self.k.CloseHandle(h)
        with erro.exception as e:
            self.assertEqual(e.code, 503)
            self.assertTrue(json.loads(e.read())["preso"])


class SaidaComIaEsperandoTests(unittest.TestCase):
    """01/12/2026: o diário do PC do professor mostrou "saindo com 1 gravação(ões) ainda em andamento depois de 15 s"
    ao fechar o Giz. Era o laço em que a página espera comandos da IA (POST /api/agente-vivo/fila, aberto até 25 s),
    contado como gravação. Fechar não espera mais por ele, reabrir logo acha o servidor novo, e uma gravação de verdade
    em andamento continua sendo esperada."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="giz-saida-")
        self.dados = Path(self.temp.name) / "quadros"
        self.dados.mkdir()
        self.log = Path(self.temp.name) / "giz-livre.log"   # o diário fica ao lado da pasta dos quadros
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.procs = []

    def tearDown(self):
        for p in self.procs:
            if p.poll() is None:
                p.terminate(); p.wait()
        self.temp.cleanup()

    def abrir(self):
        env = {k: v for k, v in os.environ.items() if k != "GIZ_SEM_DIARIO"}   # este teste lê o diário (o da pasta temporária)
        con = self.dados / ".agente" / "conexao.json"
        antes = con.read_text(encoding="utf-8") if con.exists() else None
        p = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--sem-janela", "--porta", str(self.port),
                              "--dados", str(self.dados)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
        self.procs.append(p)
        for _ in range(150):
            try:
                txt = con.read_text(encoding="utf-8")
                if txt != antes:
                    token = json.loads(txt)["token"]
                    info = json.loads(urllib.request.urlopen(self.base + "/api/info", timeout=1).read())
                    return p, token, info
            except (OSError, ValueError):
                pass
            time.sleep(.1)
        raise RuntimeError("Servidor temporário não abriu")

    def post(self, rota, corpo, token, timeout=40):
        req = urllib.request.Request(self.base + rota, data=json.dumps(corpo).encode(), method="POST",
                                     headers={"X-Lousa": token, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.loads(e.read())

    def test_fechar_com_a_ia_esperando_nao_segura_a_saida_e_reabrir_acha_o_novo(self):
        p, token, _ = self.abrir()
        req = urllib.request.Request(self.base + "/api/agentes", data=json.dumps({"ligado": True, "nivel": 4}).encode(),
                                     method="PUT", headers={"X-Lousa": token, "Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=10).read()
        resposta = {}
        laco = threading.Thread(target=lambda: resposta.update(r=self.post("/api/agente-vivo/fila", {"janela": "janelaTeste"}, token)))
        laco.start()
        time.sleep(1.0)   # a página está esperando comandos da IA
        self.assertTrue(laco.is_alive())
        t0 = time.time()
        self.post("/api/sair", {}, token, timeout=10)
        p.wait(timeout=20)
        saiu_em = time.time() - t0
        laco.join(timeout=10)
        self.assertLess(saiu_em, 5, f"a saída esperou {saiu_em:.1f} s")
        self.assertEqual(resposta.get("r", (None, {}))[1].get("comando", "x"), None, resposta)   # liberada com "nada"
        diario = self.log.read_text(encoding="utf-8") if self.log.exists() else ""
        self.assertNotIn("saindo com", diario)
        # reabrir logo: a porta está livre e quem responde é o servidor novo (outro código de acesso)
        p2, token2, info = self.abrir()
        self.assertNotEqual(token2, token)
        self.assertEqual(self.post("/api/agentes-teste-inexistente", {}, token2)[0], 404)   # o novo aceita o código novo
        self.post("/api/sair", {}, token2, timeout=10)
        p2.wait(timeout=20)

    def test_gravacao_de_verdade_em_andamento_continua_sendo_esperada(self):
        p, token, _ = self.abrir()
        corpo = json.dumps({"board": {"title": "Gravado na saída", "items": []}}).encode()
        s = socket.create_connection(("127.0.0.1", self.port))
        s.sendall((f"PUT /api/boards/nasaida HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\nX-Lousa: {token}\r\n"
                   f"Content-Type: application/json\r\nContent-Length: {len(corpo)}\r\n\r\n").encode() + corpo[:10])
        time.sleep(0.5)   # a gravação começou e o corpo ainda está chegando
        self.post("/api/sair", {}, token, timeout=10)
        time.sleep(2)
        self.assertIsNone(p.poll(), "o servidor saiu no meio de uma gravação de verdade")
        s.sendall(corpo[10:])
        resposta = s.recv(4096)
        s.close()
        p.wait(timeout=20)
        self.assertIn(b" 200 ", resposta.split(b"\r\n", 1)[0] + b" ")
        self.assertEqual(json.loads((self.dados / "nasaida.json").read_text(encoding="utf-8"))["title"], "Gravado na saída")


class KeepAliveTests(unittest.TestCase):
    """01/12/2026: o servidor fala HTTP/1.1 com keep-alive (em HTTP/1.0, centenas de conexões fechadas pelo servidor
    deixavam portas em TIME_WAIT e uma conexão nova falhava: o "Failed to fetch" do PDF do agente). Garantias: a
    conexão é reaproveitada; toda resposta diz o tamanho ou fecha; corpo recusado antes de ser lido fecha a conexão
    (os bytes que sobraram não viram o pedido seguinte); conexão ociosa fecha sozinha; a saída não espera por ela."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="giz-keepalive-")
        self.dados = Path(self.temp.name) / "quadros"
        self.dados.mkdir()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.proc = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--sem-janela", "--porta", str(self.port),
                                      "--dados", str(self.dados)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                     env={**os.environ, "GIZ_OCIOSA_S": "60" if "saida" in self._testMethodName else "1.5"})   # a saída: ociosa de verdade
        for _ in range(150):
            try:
                self.token = json.loads((self.dados / ".agente" / "conexao.json").read_text(encoding="utf-8"))["token"]
                urllib.request.urlopen(f"http://127.0.0.1:{self.port}/api/info", timeout=1).read()
                return
            except (OSError, ValueError):
                time.sleep(.1)
        raise RuntimeError("Servidor temporário não abriu")

    def tearDown(self):
        if self.proc.poll() is None:
            self.proc.terminate(); self.proc.wait()
        self.temp.cleanup()

    def bruto(self, dados: bytes, ate_fechar=True, espera=5.0) -> bytes:
        """Manda bytes crus numa conexão só e junta a resposta até o servidor fechar (ou até `espera`)."""
        with socket.create_connection(("127.0.0.1", self.port), timeout=espera) as c:
            c.sendall(dados)
            out = b""
            fim = time.time() + espera
            while time.time() < fim:
                try:
                    pedaco = c.recv(65536)
                except socket.timeout:
                    break
                if not pedaco:
                    return out + b"<FECHOU>"
                out += pedaco
                if not ate_fechar:
                    break
            return out

    def test_a_conexao_e_reaproveitada(self):
        con = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        con.request("GET", "/api/info", headers={"X-Lousa": self.token})
        r1 = con.getresponse(); r1.read()
        sock1 = con.sock
        con.request("GET", "/api/boards", headers={"X-Lousa": self.token})
        r2 = con.getresponse(); r2.read()
        self.assertEqual((r1.status, r2.status, r1.version), (200, 200, 11))
        self.assertIs(con.sock, sock1, "abriu outra conexão em vez de reaproveitar")
        con.close()

    def test_corpo_recusado_antes_de_ler_fecha_a_conexao(self):
        # pedido 1: sem o código de acesso (recusado antes de ler o corpo); o corpo dele parece um pedido HTTP
        lixo = b"GET /api/boards HTTP/1.1\r\nHost: x\r\n\r\n"
        p1 = (f"PUT /api/boards/abc HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\nContent-Type: application/json\r\n"
              f"Content-Length: {len(lixo)}\r\n\r\n").encode() + lixo
        p2 = f"GET /api/info HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n\r\n".encode()
        out = self.bruto(p1 + p2)
        cab = out.split(b"\r\n\r\n", 1)[0].lower()
        self.assertIn(b"connection: close", cab)
        self.assertTrue(out.endswith(b"<FECHOU>"))
        self.assertEqual(out.count(b"HTTP/1."), 1, out[:400])   # o corpo sobrando não virou um segundo pedido

    def test_corpo_grande_demais_fecha_a_conexao(self):
        p1 = (f"POST /api/assets HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\nX-Lousa: {self.token}\r\n"
              f"Content-Type: image/png\r\nContent-Length: {500 * 1024 * 1024}\r\n\r\n").encode() + b"x" * 1000
        out = self.bruto(p1)
        self.assertIn(b" 413 ", out.split(b"\r\n", 1)[0] + b" ")
        self.assertIn(b"connection: close", out.lower())
        self.assertTrue(out.endswith(b"<FECHOU>"))

    def test_resposta_sem_tamanho_fecha_em_vez_de_travar(self):
        # imagem que não existe: o servidor responde 404 sem corpo nem tamanho; a página não pode ficar esperando
        t0 = time.time()
        out = self.bruto(f"GET /assets/{'d' * 40}.png HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\nX-Lousa: {self.token}\r\n\r\n".encode())
        self.assertIn(b" 404 ", out.split(b"\r\n", 1)[0] + b" ")
        self.assertTrue(out.endswith(b"<FECHOU>"))
        self.assertLess(time.time() - t0, 1.2)   # fechou logo, não por tempo da conexão ociosa
        # host estranho (403 sem corpo): idem
        out = self.bruto(b"GET /api/info HTTP/1.1\r\nHost: outro.exemplo\r\n\r\n")
        self.assertIn(b" 403 ", out.split(b"\r\n", 1)[0] + b" ")
        self.assertTrue(out.endswith(b"<FECHOU>"))

    def test_conexao_ociosa_fecha_sozinha(self):
        with socket.create_connection(("127.0.0.1", self.port), timeout=10) as c:
            c.sendall(f"GET /api/info HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n\r\n".encode())
            t0 = time.time()
            resto = b""
            while True:
                pedaco = c.recv(65536)
                if not pedaco:
                    break
                resto += pedaco
            self.assertIn(b"200", resto.split(b"\r\n", 1)[0])
            self.assertTrue(1.0 < time.time() - t0 < 6, time.time() - t0)   # GIZ_OCIOSA_S=1,5 no teste (60 s de verdade)

    def test_a_saida_nao_espera_conexao_ociosa(self):
        ociosa = socket.create_connection(("127.0.0.1", self.port), timeout=10)
        ociosa.sendall(f"GET /api/info HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n\r\n".encode())
        ociosa.recv(65536)   # a resposta veio; a conexão fica aberta e parada
        t0 = time.time()
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/api/sair", data=b"{}", method="POST",
                                     headers={"X-Lousa": self.token, "Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=5).read()
        self.proc.wait(timeout=20)
        self.assertLess(time.time() - t0, 5)
        ociosa.close()


class PastasAninhadasTests(unittest.TestCase):
    """Pastas dentro de pastas (01/12/2026): o `folder` do quadro é um caminho com "/". Quadros antigos abrem iguais (sem
    migração); renomear, mover e mandar para a lixeira levam tudo o que está dentro; a galeria e o agente não passam
    caminho com parte vazia, "." ou "..", nem mais de 5 níveis."""
    ANTIGOS = {"antigo1": "Disciplina antiga", "antigo2": "Física 1", "antigo3": "Com / barra", "antigo4": ""}

    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix="giz-pastas-")
        cls.dados = Path(cls.temp.name)
        # dados antigos sintéticos, gravados como uma versão anterior gravava (antes de o servidor abrir)
        for bid, pasta in cls.ANTIGOS.items():
            b = {"version": 2, "title": "Quadro " + bid, "items": [{"id": "t1", "type": "text", "x": 1, "y": 2, "text": "oi"}],
                 "updated": 1700000000000, "_rev": 3}
            if pasta:
                b["folder"] = pasta
            (cls.dados / f"{bid}.json").write_text(json.dumps(b, ensure_ascii=False), encoding="utf-8")
        cls.bytes_antigos = {bid: (cls.dados / f"{bid}.json").read_bytes() for bid in cls.ANTIGOS}
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        cls.base = f"http://127.0.0.1:{port}"
        cls.proc = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--sem-janela", "--porta", str(port),
                                     "--dados", cls.temp.name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                cls.token = json.loads((cls.dados / ".agente" / "conexao.json").read_text(encoding="utf-8"))["token"]
                urllib.request.urlopen(cls.base + "/api/info", timeout=1).read()
                break
            except (OSError, ValueError):
                time.sleep(.1)
        else:
            cls.proc.terminate(); cls.proc.wait(); cls.temp.cleanup()
            raise RuntimeError("Servidor temporário não abriu")

    @classmethod
    def tearDownClass(cls):
        try:
            cls.http("/api/sair", "POST", {}, {"X-Lousa": cls.token})
            cls.proc.wait(timeout=10)
        finally:
            if cls.proc.poll() is None:
                cls.proc.terminate(); cls.proc.wait()
            cls.temp.cleanup()

    @classmethod
    def http(cls, path, method="GET", data=None, headers=None):
        h = {"Content-Type": "application/json", **(headers or {})}
        body = json.dumps(data).encode() if data is not None else None
        req = urllib.request.Request(cls.base + path, data=body, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                raw = e.read()
                try: return e.code, json.loads(raw)
                except ValueError: return e.code, raw.decode("utf-8", errors="replace")

    def pagina(self, path, method="GET", data=None):
        return self.http(path, method, data, {"X-Lousa": self.token})

    def agente(self, path, method="GET", data=None):
        tok = (self.dados / ".agente" / "token").read_text(encoding="utf-8").strip()
        return self.http("/api/agente/" + path, method, data, {"X-Agente": tok})

    def criar(self, bid, pasta=""):
        b = {"title": "Q " + bid, "items": []}
        if pasta:
            b["folder"] = pasta
        code, r = self.pagina("/api/boards/" + bid, "PUT", {"board": b})
        self.assertEqual(code, 200, r)

    def pastas(self):
        return {b["id"]: b.get("folder", "") for b in self.pagina("/api/boards")[1]}

    def test_01_quadros_antigos_abrem_iguais_sem_migracao(self):
        lista = self.pastas()
        self.assertEqual(lista["antigo1"], "Disciplina antiga")
        self.assertEqual(lista["antigo2"], "Física 1")
        self.assertEqual(lista["antigo4"], "")
        # risco aceito pela gestão (D1): o nome antigo com "/" aparece aninhado; nada se perde
        self.assertEqual(lista["antigo3"], "Com/barra")
        for bid in self.ANTIGOS:   # listar não regrava nada
            self.assertEqual((self.dados / f"{bid}.json").read_bytes(), self.bytes_antigos[bid], bid)
        code, b = self.pagina("/api/boards/antigo1")
        self.assertEqual((code, b["folder"], b["title"], len(b["items"])), (200, "Disciplina antiga", "Quadro antigo1", 1))
        b["items"].append({"id": "t2", "type": "text", "x": 5, "y": 5, "text": "novo"})
        code, r = self.pagina("/api/boards/antigo1", "PUT", {"board": b})
        self.assertEqual((code, r["folder"]), (200, "Disciplina antiga"))

    def test_02_salvar_nunca_guarda_parte_vazia_ponto_ou_ponto_ponto(self):
        # quem salva o quadro inteiro (versão antiga, arquivo importado) não perde o quadro: a pasta é limpa
        self.criar("limpo", "A//B/./../C")
        self.assertEqual(self.pastas()["limpo"], "A/B/C")
        self.assertNotIn("..", json.loads((self.dados / "limpo.json").read_text(encoding="utf-8"))["folder"])

    def test_03_galeria_recusa_caminho_invalido(self):
        self.criar("ruim")
        for ruim in ("/A", "A/", "A//B", ".", "..", "A/../B", "A/./B", "1/2/3/4/5/6", "x" * 81):
            code, r = self.pagina("/api/folder/ruim", "PUT", {"folder": ruim})
            self.assertEqual(code, 400, (ruim, r))
        self.assertEqual(self.pastas()["ruim"], "")
        code, r = self.pagina("/api/folder/ruim", "PUT", {"folder": "1/2/3/4/5"})
        self.assertEqual((code, r["folder"]), (200, "1/2/3/4/5"))

    def test_04_mover_e_renomear_levam_tudo_que_esta_dentro(self):
        self.criar("m1", "Fis"); self.criar("m2", "Fis/2026"); self.criar("m3", "Fis/2026/Turma A"); self.criar("m4", "Fisica")
        code, r = self.pagina("/api/pasta/mover", "POST", {"de": "Fis", "para": "Cursos/Física"})
        self.assertEqual(code, 200, r)
        self.assertEqual(sorted(r["movidos"]), [["m1", "Fis"], ["m2", "Fis/2026"], ["m3", "Fis/2026/Turma A"]])
        p = self.pastas()
        self.assertEqual((p["m1"], p["m2"], p["m3"], p["m4"]),
                         ("Cursos/Física", "Cursos/Física/2026", "Cursos/Física/2026/Turma A", "Fisica"))   # "Fisica" não é filha de "Fis"
        # renomear: mesma mãe, nome novo
        code, r = self.pagina("/api/pasta/mover", "POST", {"de": "Cursos/Física/2026", "para": "Cursos/Física/Ano 2026"})
        self.assertEqual(code, 200, r)
        self.assertEqual(self.pastas()["m3"], "Cursos/Física/Ano 2026/Turma A")
        # nome repetido no destino: as duas se juntam (a galeria confirma antes)
        self.criar("m5", "Cursos/Química")
        self.assertEqual(self.pagina("/api/pasta/mover", "POST", {"de": "Cursos/Química", "para": "Cursos/Física"})[0], 200)
        self.assertEqual(self.pastas()["m5"], "Cursos/Física")

    def test_05_pasta_nao_vai_para_dentro_dela_nem_estoura_os_niveis(self):
        self.criar("n1", "P/Q/R")
        code, r = self.pagina("/api/pasta/mover", "POST", {"de": "P", "para": "P/Q/P"})
        self.assertEqual(code, 400, r)
        self.assertIn("dentro dela mesma", r["erro"])
        self.criar("n2", "Z1/Z2/Z3")
        # P tem 3 níveis (P/Q/R); dentro de Z1/Z2/Z3 só sobram 2: não cabe, e nada muda
        code, r = self.pagina("/api/pasta/mover", "POST", {"de": "P", "para": "Z1/Z2/Z3/P"})
        self.assertEqual(code, 400, r)
        self.assertIn("só sobram 2", r["erro"])
        self.assertIn("Nada foi mudado", r["erro"])
        self.assertEqual(self.pastas()["n1"], "P/Q/R")
        # a pasta vazia de dentro que a galeria conhece também conta
        self.criar("n3", "V")
        code, r = self.pagina("/api/pasta/mover", "POST", {"de": "V", "para": "Z1/Z2/Z3/V", "vazias": ["V/a/b"]})
        self.assertEqual(code, 400, r)
        self.assertEqual(self.pagina("/api/pasta/mover", "POST", {"de": "V", "para": "Z1/Z2/Z3/V"})[0], 200)

    def test_06_pasta_para_a_lixeira_e_volta_inteira(self):
        self.criar("l1", "Lixo"); self.criar("l2", "Lixo/Sub"); self.criar("l3", "Lixeira não")
        code, r = self.pagina("/api/pasta/lixeira", "POST", {"caminho": "Lixo", "vazias": ["Lixo/Vazia", "Outra"],
                                                            "aparencia": {"Lixo": {"cor": "#c50f1f"}, "Outra": {"cor": "#107c10"}}})
        self.assertEqual((code, r["quadros"]), (200, 2), r)
        p = self.pastas()
        self.assertNotIn("l1", p); self.assertNotIn("l2", p); self.assertEqual(p["l3"], "Lixeira não")
        grupos = self.pagina("/api/lixeira/pastas")[1]
        g = next(x for x in grupos if x["grupo"] == r["grupo"])
        self.assertEqual((g["caminho"], len(g["nomes"]), g["vazias"]), ("Lixo", 2, ["Lixo/Vazia"]))
        self.assertEqual(g["aparencia"], {"Lixo": {"cor": "#c50f1f"}})
        # nada se apaga de vez: os dois estão na lixeira comum também
        self.assertEqual({t["id"] for t in self.pagina("/api/lixeira")[1]} >= {"l1", "l2"}, True)
        code, r2 = self.pagina("/api/lixeira/restaurar-pasta", "POST", {"grupo": r["grupo"]})
        self.assertEqual(code, 200, r2)
        self.assertEqual((sorted(r2["quadros"]), r2["vazias"]), (["l1", "l2"], ["Lixo/Vazia"]))
        p = self.pastas()
        self.assertEqual((p["l1"], p["l2"]), ("Lixo", "Lixo/Sub"))
        self.assertFalse(any(x["grupo"] == r["grupo"] for x in self.pagina("/api/lixeira/pastas")[1]))

    def test_07_restaurar_a_pasta_num_caminho_recriado_pede_para_juntar(self):
        self.criar("r1", "Rec")
        g = self.pagina("/api/pasta/lixeira", "POST", {"caminho": "Rec"})[1]["grupo"]
        self.criar("r2", "Rec")   # o professor recriou a pasta nesse meio-tempo
        code, r = self.pagina("/api/lixeira/restaurar-pasta", "POST", {"grupo": g})
        self.assertEqual((code, r.get("existe")), (409, True), r)
        self.assertNotIn("r1", self.pastas())   # nada mudou sem a confirmação
        # a pasta vazia recriada (só a galeria sabe dela) também pede confirmação
        self.criar("r3", "Vaz")
        g2 = self.pagina("/api/pasta/lixeira", "POST", {"caminho": "Vaz"})[1]["grupo"]
        self.assertEqual(self.pagina("/api/lixeira/restaurar-pasta", "POST", {"grupo": g2, "existe_na_galeria": True})[0], 409)
        code, r = self.pagina("/api/lixeira/restaurar-pasta", "POST", {"grupo": g, "juntar": True})
        self.assertEqual(code, 200, r)
        p = self.pastas()
        self.assertEqual((p["r1"], p["r2"]), ("Rec", "Rec"))
        # um quadro de uma pasta na lixeira também volta sozinho, e o cartão da pasta some quando nada mais resta
        nome = next(t["nome"] for t in self.pagina("/api/lixeira")[1] if t["id"] == "r3")
        self.assertEqual(self.pagina("/api/lixeira/restaurar", "POST", {"nome": nome})[0], 200)
        self.assertEqual(self.pastas()["r3"], "Vaz")
        self.assertFalse(any(x["grupo"] == g2 for x in self.pagina("/api/lixeira/pastas")[1]))
        self.assertEqual(self.pagina("/api/lixeira/restaurar-pasta", "POST", {"grupo": "../x"})[0], 400)

    def test_08_agente_usa_o_caminho_e_nao_escapa(self):
        self.assertEqual(self.pagina("/api/agentes", "PUT", {"ligado": True, "nivel": 4})[0], 200)
        code, q = self.agente("quadros", "POST", {"titulo": "Do agente", "pasta": "IA/Aulas"})
        self.assertEqual(code, 200, q)
        bid = q["quadro"]
        self.assertEqual(self.pastas()[bid], "IA/Aulas")
        for ruim in ("/A", "A/", "A//B", ".", "..", "IA/../x", "../../etc", "1/2/3/4/5/6"):
            code, r = self.agente(f"quadros/{bid}/pasta", "POST", {"pasta": ruim})
            self.assertEqual(code, 400, (ruim, r))
            code, r = self.agente("quadros", "POST", {"titulo": "x", "pasta": ruim})
            self.assertEqual(code, 400, (ruim, r))
            code, r = self.agente("quadros?pasta=" + urllib.request.quote(ruim))
            self.assertEqual(code, 400, (ruim, r))
        code, r = self.agente(f"quadros/{bid}/pasta", "POST", {"pasta": "IA/Aulas/Semana 1"})
        self.assertEqual((code, r["pasta"]), (200, "IA/Aulas/Semana 1"))
        self.assertEqual(self.agente("quadros?pasta=IA/Aulas")[1]["total"], 0)   # só a pasta exata
        lista = self.agente("quadros?pasta=IA/Aulas&subpastas=1")[1]
        self.assertEqual([x["quadro"] for x in lista["quadros"]], [bid])
        self.assertEqual(lista["quadros"][0]["pasta"], "IA/Aulas/Semana 1")
        code, r = self.agente(f"quadros/{bid}/duplicar", "POST", {"pasta": "A//B"})
        self.assertEqual(code, 400, r)
        self.assertEqual(self.pagina("/api/agentes", "PUT", {"ligado": False})[0], 200)


class PastaDoPacoteTests(unittest.TestCase):
    """Pastas aninhadas: o quadro trazido de um pacote (.zip de "Levar quadros") ou importado não passa caminho com parte
    vazia, "." ou ".."; o quadro entra sem pasta, nada se perde."""

    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("servidor_pasta_pacote", ROOT / "server.py")
        cls.s = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.s)

    def test_caminho_do_pacote(self):
        for ruim in ("../fora", "A//B", "/A", ".", "A/..", "1/2/3/4/5/6"):
            b = self.s.quadro_do_pacote(json.dumps({"title": "Q", "items": [], "folder": ruim}).encode(), "q")
            self.assertNotIn("folder", b, ruim)
        b = self.s.quadro_do_pacote(json.dumps({"title": "Q", "items": [], "folder": "Física/2026"}).encode(), "q")
        self.assertEqual(b["folder"], "Física/2026")

    def test_regras_do_caminho(self):
        c, n = self.s.caminho_pasta, self.s.nome_pasta
        self.assertEqual(c(" Física / 2026 "), "Física/2026")
        self.assertEqual(c(""), "")
        for ruim in ("A//B", "/A", "A/", ".", "..", "A/../B", "1/2/3/4/5/6", "x" * 81, None, 5):
            with self.assertRaises(ValueError, msg=repr(ruim)):
                c(ruim)
        self.assertEqual(n("A//B/./../C"), "A/B/C")
        self.assertEqual(n("Disciplina antiga"), "Disciplina antiga")
        self.assertEqual(n(None), "")
        self.assertTrue(self.s.pasta_dentro("A/B", "A") and not self.s.pasta_dentro("AB", "A") and not self.s.pasta_dentro("A", ""))



class AtualizacaoComAndamentoTests(unittest.TestCase):
    """F8 (01/12/2026): o download em blocos com o andamento, o Cancelar antes do instalador e as etapas na ordem."""

    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("servidor_atu_f8", ROOT / "server.py")
        cls.srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.srv)

    def setUp(self):
        pasta = tempfile.TemporaryDirectory(prefix="giz-atu-f8-", ignore_cleanup_errors=True)
        self.addCleanup(pasta.cleanup)
        self.tmp = Path(pasta.name)
        tempdir = patch.object(tempfile, "tempdir", pasta.name)
        tempdir.start()
        self.addCleanup(tempdir.stop)

    def abridor(self, corpo: bytes, tamanho=True):
        """Um urllib falso: responde `corpo`, com ou sem Content-Length."""
        import io

        class Resposta(io.BytesIO):
            headers = {"Content-Length": str(len(corpo))} if tamanho else {}

        class Abridor:
            def open(self, pedido, timeout=0):
                return Resposta(corpo)
        return patch("urllib.request.build_opener", return_value=Abridor())

    def test_baixa_em_blocos_contando_ate_o_total(self):
        corpo = bytes(range(256)) * 4000   # ~1 MB: 4 blocos de 256 KB
        vistos = []
        with self.abridor(corpo):
            dados = self.srv.baixar_https("https://github.com/x/y.zip", 2_000_000, progresso=lambda n, t: vistos.append((n, t)))
        self.assertEqual(dados, corpo)
        self.assertGreaterEqual(len(vistos), 4)
        self.assertEqual(vistos[-1], (len(corpo), len(corpo)))
        self.assertTrue(all(a[0] < b[0] for a, b in zip(vistos, vistos[1:])))
        vistos.clear()
        with self.abridor(corpo, tamanho=False):   # o GitHub não disse o tamanho: total None, sem % inventado
            self.srv.baixar_https("https://github.com/x/y.zip", 2_000_000, progresso=lambda n, t: vistos.append((n, t)))
        self.assertTrue(vistos and all(t is None for _, t in vistos))
        with self.abridor(corpo), self.assertRaises(ValueError):
            self.srv.baixar_https("https://github.com/x/y.zip", 1000)   # maior que o limite: recusa antes de baixar

    def test_cancelar_no_meio_do_download_para_sem_baixar_o_resto(self):
        corpo = b"x" * (2 << 20)
        vistos = []
        with self.abridor(corpo), self.assertRaises(self.srv.AtualizacaoCancelada):
            self.srv.baixar_https("https://github.com/x/y.zip", 5_000_000, progresso=lambda n, t: vistos.append(n),
                                  cancelado=lambda: len(vistos) >= 2)
        self.assertEqual(len(vistos), 2)

    def pacote(self, versao="1.99.0"):
        import io
        b = io.BytesIO()
        with zipfile.ZipFile(b, "w") as z:
            z.writestr(f"GizLivre-{versao}/GizLivre.exe", b"exe" * 1000)
            z.writestr(f"GizLivre-{versao}/instalar.txt", "marca")
            for i in range(5):
                z.writestr(f"GizLivre-{versao}/python/arq{i}.bin", bytes([i]) * 50000)
        return b.getvalue()

    def preparar(self, pacote, versao="1.99.0"):
        import hashlib
        s = self.srv
        base = f"https://github.com/HeraldoAntunes/giz-livre/releases/download/v{versao}/"
        rel = {"tag_name": "v" + versao, "body": "", "html_url": "https://github.com/HeraldoAntunes/giz-livre/releases/tag/v" + versao,
               "assets": [{"name": n, "browser_download_url": base + n} for n in (f"Instalar-GizLivre-{versao}.zip", "SHA256SUMS.txt")]}

        def falso(url, limite, timeout=30, aceita="", progresso=None, cancelado=None):
            if url.endswith("SHA256SUMS.txt"):
                return (hashlib.sha256(pacote).hexdigest() + f"  Instalar-GizLivre-{versao}.zip\n").encode()
            for n in (len(pacote) // 3, 2 * len(pacote) // 3, len(pacote)):
                if cancelado and cancelado():
                    raise s.AtualizacaoCancelada()
                if progresso:
                    progresso(n, len(pacote))
            return pacote
        real = s.info_atualizacao
        return [patch.object(s, "DADOS", self.tmp / "Giz Livre" / "quadros"), patch.object(s, "VERSAO", "1.21.1"),
                patch.object(s, "JANELA_PROPRIA", True), patch.object(s, "pode_instalar_sozinho", return_value=True),
                patch.object(s, "info_atualizacao", side_effect=lambda: real(rel)), patch.object(s, "baixar_https", side_effect=falso),
                patch.object(s, "esperar_janela_do_instalador", return_value=True)]

    def sobras(self):
        return [p.name for p in self.tmp.iterdir() if p.name.startswith("gizlivre-atualizacao-")]

    def test_etapas_na_ordem_e_o_instalador_so_depois_de_tudo(self):
        s = self.srv
        etapas = []
        with contextlib.ExitStack() as pilha:
            for c in self.preparar(self.pacote()):
                pilha.enter_context(c)
            roda = pilha.enter_context(patch.object(s.subprocess, "Popen"))
            r = s.instalar_atualizacao(lambda e, **x: etapas.append((e, x.get("feito"), x.get("total"))))
        nomes = [e for e, *_ in etapas]
        self.assertEqual(sorted(set(nomes), key=nomes.index), ["procurando", "baixando", "conferindo", "preparando", "abrindo"])
        baixou = [(f, t) for e, f, t in etapas if e == "baixando" and f]
        self.assertEqual(baixou[-1][0], baixou[-1][1])   # o download chega a 100%
        preparou = [(f, t) for e, f, t in etapas if e == "preparando" and f]
        self.assertEqual(preparou[-1][0], preparou[-1][1])
        self.assertTrue(r["janela"])
        self.assertIn("/SILENT", roda.call_args[0][0])   # o /SILENT mostra a janela de progresso (D2)
        self.assertNotIn("/VERYSILENT", roda.call_args[0][0])

    def test_cancelar_antes_do_instalador_nao_roda_nada_e_nao_deixa_pasta(self):
        s = self.srv
        for parar_em in ("baixando", "preparando"):
            with self.subTest(parar_em=parar_em):
                visto = []
                with contextlib.ExitStack() as pilha:
                    for c in self.preparar(self.pacote()):
                        pilha.enter_context(c)
                    roda = pilha.enter_context(patch.object(s.subprocess, "Popen"))
                    with self.assertRaises(s.AtualizacaoCancelada):
                        s.instalar_atualizacao(lambda e, **x: visto.append(e), cancelado=lambda: parar_em in visto)
                    roda.assert_not_called()
                self.assertEqual(self.sobras(), [])   # a pasta da %TEMP% saiu

    def test_soma_errada_nao_roda_o_instalador_nem_deixa_pasta(self):
        s = self.srv
        pacote = self.pacote()
        with contextlib.ExitStack() as pilha:
            for c in self.preparar(pacote):
                pilha.enter_context(c)
            real = s.baixar_https
            pilha.enter_context(patch.object(s, "baixar_https", side_effect=lambda url, *a, **k:
                                             (b"0" * 64 + b"  Instalar-GizLivre-1.99.0.zip\n") if url.endswith("SUMS.txt") else real(url, *a, **k)))
            roda = pilha.enter_context(patch.object(s.subprocess, "Popen"))
            with self.assertRaises(ValueError) as e:
                s.instalar_atualizacao()
            self.assertIn("não confere", str(e.exception))
            roda.assert_not_called()
        self.assertEqual(self.sobras(), [])

    def test_sem_a_janela_do_instalador_segue_como_antes(self):
        # o instalador saiu antes de mostrar a janela (ou é de uma versão sem ela): o Sobre não espera à toa
        class Saiu:
            def poll(self):
                return 0
        inicio = time.monotonic()
        self.assertFalse(self.srv.esperar_janela_do_instalador(Saiu(), espera_s=5))
        self.assertLess(time.monotonic() - inicio, 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
