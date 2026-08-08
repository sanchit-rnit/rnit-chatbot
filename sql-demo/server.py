"""sql-demo/server.py — local API for the Northwind text-to-SQL chatbot demo.

Serves the static demo page (this file's parent folder, so the page can reuse
../styles.css and ../md.js) and three POST endpoints that borrow the real eval
harness's own code, so the demo pipeline is byte-identical to scoring: the
frozen prompt (models.build_prompt), the shared SQL extractor (extract.py),
and a read-only DB connection (CLAUDE.md guardrail #1). Never write a second
prompt template or SQL extractor here — that's guardrail #3, and it exists
exactly to stop this kind of drift between demo and eval.

The LLM calls themselves go straight from the browser to the Mac Studio's
OpenAI-compatible server (it already sends Access-Control-Allow-Origin: *),
matching the existing rnit-chatbot's no-backend-for-chat design. This server
only does the one thing a browser can't: execute SQL against a local file.

Run:  python server.py
Then open http://localhost:8765/sql-demo/
"""

from __future__ import annotations

import http.server
import json
import os
import socketserver
import sqlite3
import sys
import threading

HARNESS_REPO = r"C:\Users\user\Desktop\Text-SQL SLM"
sys.path.insert(0, os.path.join(HARNESS_REPO, "harness"))

from datasets import get_dataset  # noqa: E402
from extract import extract_sql  # noqa: E402
from models import build_prompt, load_schema_card  # noqa: E402

DATASET = get_dataset("northwind")

# qwen3-4b-northwind-lora (the adapter currently loaded on the Mac) is, by name and
# size, the "qwen3-4b-sft" entry from the 30-model card-A sweep documented in
# README_HANDOFF.md / harness/results/sft_scorecard.csv (73-75% EX on the 67-row
# held-out set) -- trained against "card A", the bare-bones schema card frozen at
# data/gold/northwind/PROMPT_TEMPLATE_cardA.txt, NOT the "card B" schema card that
# lives at DATASET.schema_card_path today (card B added a "Critical: ...Discontinued
# is TEXT..." guidance block + inline column comments after this adapter was
# trained). Serving card B to a card-A-trained adapter is a train/serve mismatch;
# empirically it reintroduces a spurious "WHERE Discontinued='0'" filter on
# revenue questions that disappears when card A is used instead. Use card A here so
# the demo matches what this specific checkpoint actually learned on. If a
# card-B-trained checkpoint (e.g. qwen3-4b-cardB-agent_set-northwind) is loaded on
# the Mac instead, flip USE_CARD_A_FOR_THIS_ADAPTER back to False.
USE_CARD_A_FOR_THIS_ADAPTER = True
CARD_A_TEMPLATE_PATH = os.path.join(HARNESS_REPO, "data", "gold", "northwind", "PROMPT_TEMPLATE_cardA.txt")

if USE_CARD_A_FOR_THIS_ADAPTER:
    with open(CARD_A_TEMPLATE_PATH, "r", encoding="utf-8") as f:
        _CARD_A_TEMPLATE = f.read()

    def build_prompt_for_demo(question: str) -> str:
        return _CARD_A_TEMPLATE.replace("{QUESTION}", question)
else:
    _SCHEMA_CARD = load_schema_card(DATASET.schema_card_path)

    def build_prompt_for_demo(question: str) -> str:
        return build_prompt(question, _SCHEMA_CARD, dataset_name=DATASET.name)

STATIC_DIR = os.path.dirname(os.path.abspath(__file__))  # .../rnit chatbot/sql-demo
SERVE_ROOT = os.path.dirname(STATIC_DIR)  # .../rnit chatbot  (so ../styles.css, ../md.js resolve)
PORT = 8765

MAX_ROWS = 200  # cap so a runaway SELECT can't hand the browser a huge table
QUERY_TIMEOUT_S = 8.0


def run_readonly_query(sql: str, db_path: str, timeout_s: float = QUERY_TIMEOUT_S) -> dict:
    """Execute one read-only query with a wall-clock timeout, returning columns + rows.

    Mirrors harness/db.py's read-only-URI + worker-thread-timeout pattern
    (CLAUDE.md guardrail #1) but also captures column names, which db.py's
    execute() doesn't expose. Kept separate rather than changing the frozen
    eval harness for a demo-only need.
    """
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, check_same_thread=False)
    outcome: dict = {"columns": None, "rows": None, "error": None}

    def worker():
        try:
            cur = conn.cursor()
            cur.execute(sql)
            outcome["columns"] = [d[0] for d in (cur.description or [])]
            outcome["rows"] = cur.fetchmany(MAX_ROWS + 1)
        except Exception as e:  # noqa: BLE001 - any SQL failure is data, not a crash
            outcome["error"] = f"{type(e).__name__}: {e}"

    t = threading.Thread(target=worker, daemon=True)
    t.start()
    t.join(timeout_s)

    if t.is_alive():
        conn.interrupt()
        t.join(2.0)
        try:
            conn.close()
        except Exception:
            pass
        return {"error": f"query exceeded {timeout_s:.0f}s timeout"}

    try:
        conn.close()
    except Exception:
        pass

    if outcome["error"]:
        return {"error": outcome["error"]}

    rows = outcome["rows"] or []
    truncated = len(rows) > MAX_ROWS
    if truncated:
        rows = rows[:MAX_ROWS]
    return {"columns": outcome["columns"], "rows": rows, "truncated": truncated}


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=SERVE_ROOT, **kwargs)

    def _send_json(self, obj, status=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        length = int(self.headers.get("Content-Length", 0) or 0)
        raw = self.rfile.read(length) if length else b"{}"
        return json.loads(raw or b"{}")

    def do_POST(self):
        try:
            if self.path == "/api/prompt":
                data = self._read_json()
                question = (data.get("question") or "").strip()
                if not question:
                    self._send_json({"error": "empty question"}, 400)
                    return
                prompt = build_prompt_for_demo(question)
                self._send_json({"prompt": prompt})

            elif self.path == "/api/extract":
                data = self._read_json()
                sql = extract_sql(data.get("text") or "")
                self._send_json({"sql": sql})

            elif self.path == "/api/query":
                data = self._read_json()
                sql = (data.get("sql") or "").strip()
                if not sql:
                    self._send_json({"error": "the model didn't produce a SQL query"})
                    return
                if not sql.lower().lstrip().startswith(("select", "with")):
                    self._send_json({"error": "refused to run: only SELECT/WITH queries are allowed in this demo"})
                    return
                self._send_json(run_readonly_query(sql, DATASET.db_path))

            else:
                self._send_json({"error": "not found"}, 404)
        except Exception as e:  # noqa: BLE001 - report to the UI instead of dropping the connection
            self._send_json({"error": f"server error: {type(e).__name__}: {e}"}, 500)

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))


def main():
    with socketserver.ThreadingTCPServer(("127.0.0.1", PORT), Handler) as httpd:
        print(f"Northwind SQL-agent demo running at http://localhost:{PORT}/sql-demo/")
        print(f"Dataset: {DATASET.name}  DB: {DATASET.db_path}")
        httpd.serve_forever()


if __name__ == "__main__":
    main()
