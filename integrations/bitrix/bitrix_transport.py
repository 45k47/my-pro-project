"""Shared Bitrix24 webhook transport, using only the Python standard library."""

import copy
import http.client
import json
import os
from pathlib import Path
import re
import socket
import time
from urllib import error, parse, request


class BitrixError(Exception):
    """A deliberately sanitized error suitable for terminal output."""


def find_env_file(cwd=None):
    """Look only at conventional bot folders in this project/its ancestors."""
    here = Path.cwd() if cwd is None else Path(cwd)
    here = here.resolve()
    for directory in (here, *here.parents):
        candidates = [directory / "bot_administrator" / ".env",
                      directory / "project" / "bot_administrator" / ".env"]
        if directory.name == "bot_administrator":
            candidates.insert(0, directory / ".env")
        found = [p for p in candidates if p.is_file()]
        if len(found) > 1:
            raise BitrixError("Найдено несколько .env проекта; укажите нужный через --env-file.")
        if found:
            return found[0]
        # Do not continue beyond an explicit project boundary into sibling projects.
        if (directory / ".git").exists() or (directory / "AGENTS.md").is_file():
            break
    return None


def load_webhook(env_file=None, cwd=None):
    if env_file is not None:
        if not str(env_file).strip():
            raise BitrixError("Укажите непустой путь --env-file.")
        path = Path(env_file)
    else:
        value = os.environ.get("BITRIX_WEBHOOK_URL", "").strip()
        if value:
            return value
        path = find_env_file(cwd)
    if path is None:
        raise BitrixError("Задайте BITRIX_WEBHOOK_URL в окружении или проектном bot_administrator/.env; можно указать --env-file.")
    try:
        lines = path.read_text(encoding="utf-8-sig").splitlines()
    except OSError:
        raise BitrixError("Не удалось прочитать указанный .env.") from None
    for line in lines:
        line = line.strip()
        if line.startswith("export "):
            line = line[7:].strip()
        key, separator, candidate = line.partition("=")
        if separator and key.strip() == "BITRIX_WEBHOOK_URL":
            candidate = candidate.strip()
            if candidate[:1] in ("'", '"'):
                quote = candidate[0]
                if len(candidate) < 2 or not candidate.endswith(quote):
                    raise BitrixError("Некорректная строка BITRIX_WEBHOOK_URL в .env.")
                candidate = candidate[1:-1]
            else:
                candidate = candidate.split(" #", 1)[0].strip()
            if candidate:
                return candidate
    raise BitrixError("В выбранном .env не задан BITRIX_WEBHOOK_URL.")


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # A webhook contains credentials: never forward it to a redirect target.
        return None


def is_read_method(method):
    return method == "profile" or method.rsplit(".", 1)[-1] in {
        "get", "list", "fields", "types", "mode", "current", "info"
    }


class BitrixClient:
    def __init__(self, webhook_url, *, opener=None, clock=None, sleeper=None, timeout=30):
        try:
            parsed = parse.urlsplit(webhook_url)
            valid = (parsed.scheme == "https" and parsed.hostname
                     and not parsed.username and not parsed.password
                     and not parsed.query and not parsed.fragment
                     and re.fullmatch(r"/rest/[0-9]+/[A-Za-z0-9_-]+/?", parsed.path))
            parsed.port  # Validate a malformed port without exposing its value.
        except (TypeError, ValueError):
            valid = False
        if not valid:
            raise BitrixError("Нужен HTTPS URL входящего вебхука вида /rest/USER_ID/SECRET/.")
        self._url = webhook_url.rstrip("/") + "/"
        self._token = parsed.path.strip("/").split("/")[-1]
        self._opener = opener if opener is not None else request.build_opener(NoRedirect())
        self._clock = clock if clock is not None else time.monotonic
        self._sleep = sleeper if sleeper is not None else time.sleep
        self._last_request = None
        self._timeout = timeout

    def sanitize(self, value):
        if isinstance(value, dict):
            return {self.sanitize(k): self.sanitize(v) for k, v in value.items()}
        if isinstance(value, list):
            return [self.sanitize(v) for v in value]
        if isinstance(value, str):
            value = value.replace(self._url, "[webhook скрыт]/")
            value = value.replace(self._token, "[секрет скрыт]")
            return re.sub(r"https?://[^\s\"'<>]+/rest/[^\s\"'<>]+", "[webhook скрыт]", value)
        return value

    def wait_until_available(self):
        if self._last_request is not None:
            pause = 0.5 - (self._clock() - self._last_request)
            if pause > 0:
                self._sleep(pause)

    def call(self, method, params=None):
        if not isinstance(method, str) or not re.fullmatch(r"[a-z][a-zA-Z0-9]*(?:\.[a-zA-Z][a-zA-Z0-9]*)*", method):
            raise BitrixError("Некорректное имя REST-метода.")
        if params is None:
            params = {}
        if not isinstance(params, dict):
            raise BitrixError("Параметры REST должны быть JSON-объектом.")
        try:
            data = json.dumps(params, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except (TypeError, ValueError):
            raise BitrixError("Параметры REST не являются корректным JSON.") from None
        self.wait_until_available()
        self._last_request = self._clock()
        req = request.Request(self._url + method + ".json", data=data,
                              headers={"Content-Type": "application/json; charset=utf-8"}, method="POST")
        try:
            with self._opener.open(req, timeout=self._timeout) as response:
                raw = response.read()
        except error.HTTPError as exc:
            # Do not print exception text, response bodies or Location headers.
            raise BitrixError(f"{method}: HTTP {exc.code}; запрос автоматически не повторялся.") from None
        except (error.URLError, TimeoutError, socket.timeout, OSError, http.client.HTTPException):
            outcome = ("Проверьте доступ и повторите чтение вручную."
                       if is_read_method(method) else
                       "Результат изменения неизвестен. Сначала проверьте карточку/список; не повторяйте создание вслепую.")
            raise BitrixError(f"{method}: сетевая ошибка или таймаут. {outcome}") from None
        try:
            payload = json.loads(raw.decode("utf-8-sig"))
        except (ValueError, UnicodeError):
            raise BitrixError(f"{method}: сервер вернул некорректный JSON; запрос не повторялся.") from None
        if not isinstance(payload, dict):
            raise BitrixError(f"{method}: неожиданный формат ответа.")
        if payload.get("error"):
            code = str(payload["error"])
            if not re.fullmatch(r"[A-Za-z0-9_]{1,80}", code) or self._token in code:
                code = "REST_ERROR"
            raise BitrixError(f"{method}: ошибка REST {code}. Проверьте права и параметры; запрос не повторялся.")
        if "result" not in payload:
            raise BitrixError(f"{method}: в ответе отсутствует result.")
        return payload

    def call_all_pages(self, method, params=None):
        if not is_read_method(method):
            raise BitrixError("--all-pages разрешён только для методов чтения.")
        arguments = copy.deepcopy(params or {})
        first = None
        combined = []
        result_key = None
        seen_starts = {str(arguments.get("start", 0))}
        for _ in range(10000):
            page = self.call(method, arguments)
            rows, key = page_rows(page)
            if first is None:
                first = copy.deepcopy(page)
                result_key = key
            elif key != result_key:
                raise BitrixError("Во время пагинации изменился формат result.")
            combined.extend(rows)
            if "next" not in page or page["next"] is None:
                if result_key is None:
                    first["result"] = combined
                else:
                    first["result"][result_key] = combined
                first.pop("next", None)
                first["loaded"] = len(combined)
                return first
            cursor = page["next"]
            if not isinstance(cursor, (int, str)) or not str(cursor).isdigit() or str(cursor) in seen_starts:
                raise BitrixError("Сервер вернул некорректный или повторный курсор пагинации; выгрузка неполна.")
            seen_starts.add(str(cursor))
            arguments["start"] = cursor
        raise BitrixError("Превышено ограничение страниц; выгрузка неполна.")


def page_rows(payload):
    result = payload.get("result")
    if isinstance(result, list):
        return result, None
    if isinstance(result, dict):
        for key in ("items", "tasks", "events", "files", "comments"):
            if isinstance(result.get(key), list):
                return result[key], key
    raise BitrixError("В result не найден поддерживаемый список для пагинации.")


def get_directory(client, entity_id):
    payload = client.call_all_pages("crm.status.list", {
        "filter": {"ENTITY_ID": entity_id}, "order": {"SORT": "ASC"}})
    rows, _ = page_rows(payload)
    if not all(isinstance(row, dict) for row in rows):
        raise BitrixError("Неожиданный формат CRM-справочника.")
    return rows


def crm_is_classic(client):
    return str(client.call("crm.settings.mode.get")["result"]) == "1"


def stage_semantics(row):
    return str(row.get("SEMANTICS") or "P").upper()


def stage_sort(row):
    try:
        return int(row.get("SORT", 0))
    except (TypeError, ValueError):
        return 0


def initial_lead_stage(rows):
    ongoing = [row for row in rows
               if row.get("STATUS_ID") and stage_semantics(row) not in ("S", "F")]
    if not ongoing:
        raise BitrixError("Не найдена начальная стадия лида в справочнике STATUS.")
    return min(ongoing, key=stage_sort)["STATUS_ID"]
