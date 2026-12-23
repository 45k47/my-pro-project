"""Lead operations shared with the TypeScript bot adapter through the bridge."""

import re

from bitrix_transport import (
    BitrixError, crm_is_classic, get_directory, initial_lead_stage, page_rows,
    stage_semantics, stage_sort,
)


LEAD_TYPE = 1
WRITABLE_FIELDS = {"title", "name", "lastName", "comments", "stageId", "phone", "sourceDescription"}
LEAD_FIELDS = (
    "title", "stageId", "stageSemanticId", "name", "lastName", "comments", "originatorId", "originId",
    "sourceDescription",
)


class BitrixWriteUnconfirmed(BitrixError):
    """A mutation was attempted and its complete result could not be verified."""


def positive_id(value, label):
    value = str(value)
    if re.fullmatch(r"[1-9][0-9]{0,18}", value) is None or int(value) > 2**63 - 1:
        raise BitrixError(f"{label}: ожидается положительный целочисленный ID.")
    return value


def normalize_phone(value):
    if not isinstance(value, str):
        return None
    phone = re.sub(r"[\s().-]+", "", value)
    return phone if re.fullmatch(r"(?:\+[1-9][0-9]{6,14}|[0-9]{7,15})", phone) else None


def lead_phones(item):
    rows = item.get("fm") or []
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise BitrixError("Bitrix24 вернул мультиполя лида в неожиданном формате.")
    phones = [normalize_phone(row.get("value")) for row in rows if row.get("typeId") == "PHONE"]
    # Some method responses return the first phone separately, without the full multifield array.
    first_phone = normalize_phone(item.get("phone"))
    return list(dict.fromkeys(phone for phone in [*phones, first_phone] if phone))


def lead_record(item):
    if not isinstance(item, dict) or not isinstance(item.get("title"), str):
        raise BitrixError("Bitrix24 не вернул карточку лида.")
    if not isinstance(item.get("stageId"), str):
        raise BitrixError("Bitrix24 не вернул стадию лида.")
    fields = {name: item.get(name) for name in LEAD_FIELDS}
    if any(value is not None and not isinstance(value, str) for value in fields.values()):
        raise BitrixError("Bitrix24 вернул поля лида в неожиданном формате.")
    return {"id": positive_id(item.get("id"), "Лид"), **fields, "phones": lead_phones(item)}


def get_lead(client, lead_id):
    lead_id = positive_id(lead_id, "Лид")
    payload = client.call("crm.item.get", {"entityTypeId": LEAD_TYPE, "id": int(lead_id)})
    lead = lead_record(payload["result"]["item"])
    if lead["id"] != lead_id:
        raise BitrixError("Bitrix24 вернул карточку с другим ID.")
    return lead


def telegram_fields(telegram):
    bot_id = positive_id(telegram["botId"], "Бот Telegram")
    user_id = positive_id(telegram["userId"], "Пользователь Telegram")
    return {"originatorId": f"telegram-bot-{bot_id}", "originId": user_id}


def find_telegram_leads(client, telegram):
    identity = telegram_fields(telegram)
    payload = client.call_all_pages("crm.item.list", {
        "entityTypeId": LEAD_TYPE,
        "filter": {f"={name}": value for name, value in identity.items()},
        "select": ["id", *LEAD_FIELDS, "fm", "phone"],
        "order": {"id": "DESC"},
    })
    rows, _ = page_rows(payload)
    leads = [lead_record(row) for row in rows]
    if any(any(lead[name] != value for name, value in identity.items()) for lead in leads):
        raise BitrixError("Ответ CRM не соответствует внешним ID Telegram.")
    if len({lead["id"] for lead in leads}) != len(leads):
        raise BitrixError("При поиске лидов CRM вернула повторный ID.")
    return leads


def list_lead_stages(client):
    stages = []
    for row in get_directory(client, "STATUS"):
        stage_id, name = row.get("STATUS_ID"), row.get("NAME")
        semantics = stage_semantics(row)
        if not isinstance(stage_id, str) or not stage_id or not isinstance(name, str):
            raise BitrixError("Неполные данные в справочнике стадий лидов.")
        if semantics not in ("P", "S", "F"):
            raise BitrixError("Неизвестная группа стадии лида.")
        stages.append({"id": stage_id, "name": name, "semantics": semantics, "sort": stage_sort(row)})
    return sorted(stages, key=lambda stage: stage["sort"])


def validate_fields(fields):
    if not isinstance(fields, dict) or not fields or fields.keys() - WRITABLE_FIELDS:
        raise BitrixError("Передайте разрешённые поля лида.")
    if any(not isinstance(value, str) for value in fields.values()):
        raise BitrixError("Поля лида должны быть строками.")
    if any(name in fields and not fields[name].strip() for name in ("title", "stageId")):
        raise BitrixError("Название и стадия лида должны быть непустыми.")
    normalized = dict(fields)
    if "phone" in normalized:
        phone = normalize_phone(normalized["phone"])
        if not phone:
            raise BitrixError("Передайте корректный телефон с исходным кодом страны, если он указан.")
        normalized["phone"] = phone
    return normalized


def require_classic(client):
    if not crm_is_classic(client):
        raise BitrixError("Для записи лида требуется классический режим CRM.")


def validate_stage(stages, stage_id, working_only=False):
    stage = next((row for row in stages if row.get("STATUS_ID") == stage_id), None)
    if stage is None:
        raise BitrixError("Указанная стадия отсутствует в справочнике лидов.")
    if working_only and stage_semantics(stage) != "P":
        raise BitrixError("Для обновления Telegram-лида нужна рабочая стадия.")


def write_and_read(client, method, fields, lead_id=None, phone=None, append_phone=False):
    submitted = dict(fields)
    if phone and append_phone:
        multifield = {"typeId": "PHONE", "valueType": "MOBILE", "value": phone}
        submitted["fm"] = [multifield] if lead_id is None else {"n0": multifield}
    params = {"entityTypeId": LEAD_TYPE, "fields": submitted}
    if lead_id is not None:
        params["id"] = int(lead_id)
    try:
        result = client.call(method, params)["result"]
        saved_id = positive_id(result["item"]["id"], "Сохранённый лид")
        if lead_id is not None and saved_id != lead_id:
            raise BitrixError("Bitrix24 вернул другой ID после обновления.")
        lead = get_lead(client, saved_id)
        if (any((lead[name] or "") != value for name, value in fields.items())
                or (phone is not None and phone not in lead["phones"])):
            raise BitrixError("Прочитанные поля отличаются от отправленных.")
        return lead
    except (BitrixError, KeyError, TypeError) as exc:
        detail = f" {exc}" if isinstance(exc, BitrixError) else ""
        raise BitrixWriteUnconfirmed(f"Запись не подтверждена. Сначала проверьте лид в CRM.{detail}") from None


def create_lead(client, telegram, fields):
    fields = validate_fields(fields)
    phone = fields.pop("phone", None)
    if "title" not in fields:
        raise BitrixError("Для нового лида требуется название.")
    fields.update(telegram_fields(telegram))
    require_classic(client)
    stages = get_directory(client, "STATUS")
    if "stageId" in fields:
        validate_stage(stages, fields["stageId"])
    else:
        fields["stageId"] = initial_lead_stage(stages)
    return write_and_read(client, "crm.item.add", fields, phone=phone, append_phone=phone is not None)


def update_lead(client, lead_id, fields, working_only=False):
    lead_id = positive_id(lead_id, "Лид")
    fields = validate_fields(fields)
    phone = fields.pop("phone", None)
    require_classic(client)
    lead = get_lead(client, lead_id) if working_only or phone else None
    stages = get_directory(client, "STATUS") if working_only or "stageId" in fields else []
    if working_only:
        validate_stage(stages, lead["stageId"], working_only=True)
    if "stageId" in fields:
        validate_stage(stages, fields["stageId"], working_only)
    append_phone = phone is not None and phone not in lead["phones"]
    if not fields and not append_phone:
        return lead
    return write_and_read(client, "crm.item.update", fields, lead_id, phone, append_phone)
